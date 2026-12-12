import { bootstrap } from "./bootstrap.js";

async function main(): Promise<void> {
  const { app, client, env } = await bootstrap();

  const server = app.listen(env.PORT, () => {
    console.info(`Mahal API listening on http://localhost:${env.PORT}`);
  });

  const shutdown = async () => {
    server.close();
    await client.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err: unknown) => {
  console.error("Failed to start:", err instanceof Error ? err.message : err);
  process.exit(1);
});
