# syntax=docker/dockerfile:1

# ---- build stage ----
FROM node:22-slim AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/

RUN npm run build

# ---- runtime stage ----
FROM node:22-slim AS runtime

WORKDIR /app

# Install git so the reviewer can clone the target repository
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Copy package files and install production dependencies only
COPY package*.json ./
RUN npm ci --omit=dev

# Copy compiled output from builder
COPY --from=builder /app/dist ./dist

# The Copilot SDK bundles its own CLI binary; no extra installs needed.
# Environment variables expected at runtime:
#   GITHUB_TOKEN         – GitHub personal access token with Copilot access
#   GITLAB_TOKEN         – GitLab personal/project access token
#   GITLAB_URL           – GitLab instance URL (default: https://gitlab.com)
#   GITLAB_PROJECT_ID    – GitLab project ID (numeric or URL-encoded path)
#   GITLAB_PROJECT_PATH  – GitLab project path (e.g. namespace/project)
#   GITLAB_MR_IID        – Merge request IID to review
#   REPOSITORY_URL       – Authenticated clone URL (optional)
#   PROJECT_DIR          – Local path to an already-cloned repository (optional)
#   REVIEW_MODEL         – Copilot model to use (default: gpt-5-mini)

CMD ["node", "dist/index.js"]
