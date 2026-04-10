import { CopilotClient } from "@github/copilot-sdk";

async function main() {
  const client = new CopilotClient({
    githubToken: process.env.GITHUB_TOKEN!,
  });

  await client.start();

  const models = await client.listModels();
  console.log("Available models:");
  for (const model of models) {
    console.log(`- ${model.name} : ${model.id} : ${model.billing?.multiplier ?? "0"}`);
  }

  await client.stop();
}

await main().catch((error) => {
  console.error(error);
  process.exit(1);
});

process.exit(0);
