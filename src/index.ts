import { CopilotClient, approveAll, defineTool } from "@github/copilot-sdk";
import { z } from "zod";
import { spawnSync } from "child_process";
import { existsSync } from "fs";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { stdout } from "process";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const GITLAB_URL = (process.env.GITLAB_URL ?? "https://gitlab.com").replace(
  /\/$/,
  ""
);
const GITLAB_TOKEN = process.env.GITLAB_TOKEN;
const RAW_PROJECT_ID = process.env.GITLAB_PROJECT_ID ?? "";
const PROJECT_ID = encodeURIComponent(RAW_PROJECT_ID);
const MR_IID = process.env.GITLAB_MR_IID;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const PROJECT_DIR = process.env.PROJECT_DIR;
// Authenticated clone URL (e.g. https://oauth2:<token>@gitlab.example.com/group/project.git)
const REPOSITORY_URL = process.env.REPOSITORY_URL;
// Fallback: construct from GITLAB_URL + project path
const GITLAB_PROJECT_PATH = process.env.GITLAB_PROJECT_PATH;
const MODEL = process.env.REVIEW_MODEL ?? "gpt-5-mini";
// Language for review comments (e.g. "Japanese", "English", "Chinese").
// Defaults to English when not set.
const REVIEW_LANG = process.env.REVIEW_LANG ?? "English";

const REVIEW_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const MAX_DIFF_CHARS = 80_000;

// Non-destructive (read-only) tools permitted during review.
// Any tool not in this list will be denied by the onPreToolUse hook.
const ALLOWED_TOOLS = [
  "read_file",
  "glob",
  "grep",
  "view",
  "list_directory",
  "search_files",
  "post_review_comment",
  "web_fetch",
  "report_intent",
];

// ---------------------------------------------------------------------------
// Repository clone helper
// ---------------------------------------------------------------------------

/**
 * Ensures a local clone of the target repository exists and returns its path.
 *
 * Priority:
 *  1. PROJECT_DIR already contains a git repo
 *  2. REPOSITORY_URL is set → clone to a temp directory
 *  3. Construct authenticated URL from GITLAB_URL + GITLAB_TOKEN + GITLAB_PROJECT_PATH
 */
function ensureRepoCloned(): string {
  // 1. Use provided directory when available
  if (PROJECT_DIR && existsSync(path.join(PROJECT_DIR, ".git"))) {
    console.log(`[review] Using existing repo at ${PROJECT_DIR}`);
    return PROJECT_DIR;
  }

  // Determine clone URL
  let cloneUrl: string;
  if (REPOSITORY_URL) {
    cloneUrl = REPOSITORY_URL;
  } else if (GITLAB_TOKEN && GITLAB_PROJECT_PATH) {
    // Construct authenticated HTTPS URL
    const origin = new URL(GITLAB_URL);
    cloneUrl = `${origin.protocol}//oauth2:${GITLAB_TOKEN}@${origin.host}/${GITLAB_PROJECT_PATH}.git`;
  } else {
    throw new Error(
      "Cannot determine repository clone URL. " +
        "Set REPOSITORY_URL or both GITLAB_TOKEN and GITLAB_PROJECT_PATH."
    );
  }

  // Clone into a temporary directory
  const targetDir = PROJECT_DIR ?? mkdtempSync(path.join(tmpdir(), "gitlab-review-"));

  console.log(`[review] Cloning repository into ${targetDir} ...`);
  // Use spawnSync (no shell) to avoid shell injection via cloneUrl
  const result = spawnSync(
    "git",
    ["clone", "--depth=50", "--no-tags", "--", cloneUrl, targetDir],
    { stdio: "inherit" }
  );
  if (result.status !== 0) {
    throw new Error(`git clone failed with exit code ${result.status ?? "unknown"}`);
  }

  console.log(`[review] Repository cloned.`);
  return targetDir;
}

// ---------------------------------------------------------------------------
// GitLab API types
// ---------------------------------------------------------------------------

interface GitLabChange {
  old_path: string;
  new_path: string;
  diff: string;
  new_file: boolean;
  deleted_file: boolean;
  renamed_file: boolean;
}

interface MRChangesResponse {
  source_branch: string;
  target_branch: string;
  changes: GitLabChange[];
}

interface MRVersion {
  id: number;
  head_commit_sha: string;
  base_commit_sha: string;
  start_commit_sha: string;
}

// ---------------------------------------------------------------------------
// GitLab API helpers
// ---------------------------------------------------------------------------

async function gitlabRequest<T>(
  path: string,
  options?: RequestInit
): Promise<T> {
  const url = `${GITLAB_URL}/api/v4${path}`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...((options?.headers as Record<string, string>) ?? {}),
  };

  if (GITLAB_TOKEN) {
    headers["PRIVATE-TOKEN"] = GITLAB_TOKEN;
  }

  const response = await fetch(url, { ...options, headers });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `GitLab API ${response.status} ${response.statusText} at ${path}: ${body}`
    );
  }
  return response.json() as Promise<T>;
}

async function getMRVersions(): Promise<MRVersion[]> {
  return gitlabRequest<MRVersion[]>(
    `/projects/${PROJECT_ID}/merge_requests/${MR_IID}/versions`
  );
}

async function getMRChanges(): Promise<MRChangesResponse> {
  return gitlabRequest<MRChangesResponse>(
    `/projects/${PROJECT_ID}/merge_requests/${MR_IID}/changes`
  );
}

async function createDiscussion(
  body: string,
  position?: {
    base_sha: string;
    head_sha: string;
    start_sha: string;
    old_path: string;
    new_path: string;
    new_line?: number;
    old_line?: number;
  }
): Promise<void> {
  const payload: Record<string, unknown> = { body };
  if (position) {
    payload["position"] = { position_type: "text", ...position };
  }
  await gitlabRequest(
    `/projects/${PROJECT_ID}/merge_requests/${MR_IID}/discussions`,
    { method: "POST", body: JSON.stringify(payload) }
  );
}

// ---------------------------------------------------------------------------
// Diff line parser
// ---------------------------------------------------------------------------

type DiffLineType = "added" | "removed" | "context";

interface DiffLineInfo {
  type: DiffLineType;
  old_line: number | null;
  new_line: number | null;
}

/**
 * Parses a unified diff string and returns a map from new-file line numbers
 * to their diff position information (old_line / new_line).
 *
 * GitLab internally computes `line_code` from old_line + new_line.
 * Context lines require BOTH values; added lines only need new_line.
 */
function parseDiffLines(diff: string): Map<number, DiffLineInfo> {
  const map = new Map<number, DiffLineInfo>();
  let oldLine = 0;
  let newLine = 0;

  for (const raw of diff.split("\n")) {
    const hunk = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldLine = parseInt(hunk[1], 10);
      newLine = parseInt(hunk[2], 10);
      continue;
    }

    if (raw.startsWith("+") && !raw.startsWith("+++")) {
      map.set(newLine, { type: "added", old_line: null, new_line: newLine });
      newLine++;
    } else if (raw.startsWith("-") && !raw.startsWith("---")) {
      // Removed lines have no new_line — skip mapping by new line number
      oldLine++;
    } else if (
      raw.length > 0 &&
      !raw.startsWith("\\") &&
      !raw.startsWith("@@") &&
      !raw.startsWith("diff") &&
      !raw.startsWith("index") &&
      !raw.startsWith("---") &&
      !raw.startsWith("+++")
    ) {
      // Context line — both positions required by GitLab's line_code
      map.set(newLine, { type: "context", old_line: oldLine, new_line: newLine });
      oldLine++;
      newLine++;
    }
  }

  return map;
}

// ---------------------------------------------------------------------------
// Diff builder
// ---------------------------------------------------------------------------

function buildDiffPrompt(
  changes: GitLabChange[],
  sourceBranch: string,
  targetBranch: string
): string {
  let out =
    `# Merge Request Diff\n\n` +
    `- **Source branch**: \`${sourceBranch}\`\n` +
    `- **Target branch**: \`${targetBranch}\`\n` +
    `- **Changed files**: ${changes.length}\n\n`;

  let usedChars = out.length;

  for (const change of changes) {
    const label = change.new_file
      ? " [new file]"
      : change.deleted_file
        ? " [deleted]"
        : change.renamed_file
          ? ` [renamed from ${change.old_path}]`
          : "";

    const header = `## ${change.new_path}${label}\n\`\`\`diff\n`;
    const footer = "\n```\n\n";
    const diffContent = change.diff ?? "";

    const blockSize = header.length + diffContent.length + footer.length;

    if (usedChars + blockSize > MAX_DIFF_CHARS) {
      out += `## ${change.new_path}${label}\n[diff omitted — total diff too large]\n\n`;
      usedChars += 60;
      // continue to list remaining files without diff
      continue;
    }

    out += header + diffContent + footer;
    usedChars += blockSize;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // --- Validate environment ------------------------------------------------
  const missing: string[] = [];
  if (!GITLAB_TOKEN) missing.push("GITLAB_TOKEN");
  if (!RAW_PROJECT_ID) missing.push("GITLAB_PROJECT_ID");
  if (!MR_IID) missing.push("GITLAB_MR_IID");
  if (!GITHUB_TOKEN) missing.push("GITHUB_TOKEN");
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}`
    );
  }

  // --- Ensure the repository is cloned and change into it ------------------
  const repoDir = ensureRepoCloned();
  process.chdir(repoDir);
  console.log(`[review] Working directory: ${repoDir}`);

  console.log(
    `[review] Reviewing MR !${MR_IID} in project ${RAW_PROJECT_ID} ...`
  );

  // --- Fetch MR data -------------------------------------------------------
  const [versions, mrData] = await Promise.all([getMRVersions(), getMRChanges()]);

  if (versions.length === 0) {
    throw new Error("No MR diff versions found — is the MR open?");
  }

  const latestVersion = versions[0];
  const {
    head_commit_sha: headSha,
    base_commit_sha: baseSha,
    start_commit_sha: startSha,
  } = latestVersion;
  const { changes, source_branch: sourceBranch, target_branch: targetBranch } =
    mrData;

  console.log(
    `[review] ${changes.length} changed files. base=${baseSha.slice(0, 8)} head=${headSha.slice(0, 8)}`
  );

  const diffPrompt = buildDiffPrompt(changes, sourceBranch, targetBranch);

  // --- Define the review-comment tool -------------------------------------
  const postReviewComment = defineTool("post_review_comment", {
    description:
      "Post a code review comment on the GitLab merge request. " +
      "When `file_path` and `line_number` are supplied, the comment appears as an inline diff thread on that exact line. " +
      "When they are omitted, the comment is posted as a general MR-level discussion (use this for a final summary). " +
      "Call this tool for every concern you find — one call per issue.",
    parameters: z.object({
      file_path: z
        .string()
        .optional()
        .describe(
          "Repository-relative path of the file (new_path from the diff). Omit for general comments."
        ),
      line_number: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Line number in the new version of the file. Omit for general comments."
        ),
      comment: z
        .string()
        .describe(
          "Concise review comment explaining the concern and how to resolve it."
        ),
    }),
    skipPermission: true,
    handler: async ({ file_path, line_number, comment }) => {
      const isInline = file_path !== undefined && line_number !== undefined;

      if (isInline) {
        const change = changes.find(
          (c) => c.new_path === file_path || c.old_path === file_path
        );

        // Parse the diff to determine correct old_line/new_line for the position.
        // GitLab needs old_line for context lines to generate a valid line_code.
        const diffLineMap = change
          ? parseDiffLines(change.diff)
          : new Map<number, DiffLineInfo>();
        const diffLine = diffLineMap.get(line_number);

        const positionLines: { new_line?: number; old_line?: number } = {};
        if (diffLine?.type === "added") {
          positionLines.new_line = diffLine.new_line ?? undefined;
        } else if (diffLine?.type === "context") {
          positionLines.new_line = diffLine.new_line ?? undefined;
          positionLines.old_line = diffLine.old_line ?? undefined;
        } else {
          // Line not found in diff hunks — best effort with new_line only
          positionLines.new_line = line_number;
        }

        try {
          await createDiscussion(comment, {
            base_sha: baseSha,
            head_sha: headSha,
            start_sha: startSha,
            old_path: change?.old_path ?? file_path,
            new_path: change?.new_path ?? file_path,
            ...positionLines,
          });
          console.log(`[review] Inline comment posted: ${file_path}:${line_number}`);
          return `Inline comment posted on ${file_path}:${line_number}`;
        } catch (err) {
          // Fallback: post as general comment so feedback is not lost
          const fallback = `**${file_path}:${line_number}**\n\n${comment}`;
          try {
            await createDiscussion(fallback);
            console.warn(
              `[review] Inline comment failed (${err}), posted as general comment.`
            );
            return "Posted as general comment (inline position unavailable).";
          } catch (fallbackErr) {
            console.error("[review] Failed to post comment:", fallbackErr);
            return `Error posting comment: ${fallbackErr}`;
          }
        }
      } else {
        try {
          await createDiscussion(comment);
          console.log("[review] General comment posted.");
          return "General comment posted.";
        } catch (err) {
          console.error("[review] Failed to post general comment:", err);
          return `Error posting comment: ${err}`;
        }
      }
    },
  });

  // --- Start Copilot session -----------------------------------------------
  const client = new CopilotClient({ githubToken: GITHUB_TOKEN! });

  const session = await client.createSession({
    model: MODEL,
    onPermissionRequest: approveAll,
    tools: [postReviewComment],
    streaming: true,
    hooks: {
      onPreToolUse: async (input) => {
        if (!ALLOWED_TOOLS.includes(input.toolName)) {
          console.warn(`[review] Tool blocked by policy: ${input.toolName}`);
          return {
            permissionDecision: "deny",
            permissionDecisionReason:
              `Only non-destructive tools are allowed during review. "${input.toolName}" was blocked.`,
          };
        }
        return { permissionDecision: "allow" };
      },
    },
    systemMessage: {
      content: `\
You are a senior software engineer performing a thorough code review for a GitLab merge request.

## Your responsibilities
1. Read the diff provided by the user — understand what changed and why.
2. When additional context is needed, use your built-in file-reading tools to inspect existing files in the repository.
3. For every concern you find, call \`post_review_comment\` with the exact file and line number.
4. After reviewing all changes, post one final **summary comment** (no file_path / line_number) with an overall assessment.

## Review checklist
- **Security**: injection, improper auth/authz, sensitive data exposure, insecure dependencies
- **Correctness**: logic errors, unhandled edge cases, incorrect assumptions, missing input validation
- **Reliability**: missing error handling, potential panics/crashes, resource leaks
- **Performance**: N+1 queries, unnecessary work in hot paths, unbounded loops
- **Maintainability**: overly complex logic, dead code, misleading naming
- **Breaking changes**: API signature changes, schema migrations, removed functionality

## Guidelines
- Only report genuine issues — skip pure stylistic comments unless they cause bugs.
- Be concise and actionable: one sentence problem description + one or two sentences on how to fix it.
- Do not invent issues; if the code looks correct, say so in the summary.
- **All comments and the summary must be written in ${REVIEW_LANG}.**
`,
    },
  });

  session.on("assistant.reasoning_delta", (message) => {
    stdout.write(message.data.deltaContent);
  });

  session.on("assistant.message_delta", (message) => {
    stdout.write(message.data.deltaContent);
  });

  console.log("[review] Copilot session started. Running review ...");

  const result = await session.sendAndWait(
    {
      prompt:
        `Review the following merge request. Post inline comments for every concern you find, ` +
        `then post a final summary comment.\n\n${diffPrompt}`,
    },
    REVIEW_TIMEOUT_MS
  );

  if (result) {
    console.log("[review] Copilot response:", result.data.content);
  }

  await session.disconnect();
  await client.stop();

  console.log("[review] Done.");
}

main().catch((err) => {
  console.error("[review] Fatal error:", err instanceof Error ? err.message : err);
  process.exit(1);
}).then(() => {
  process.exit(0);
});
