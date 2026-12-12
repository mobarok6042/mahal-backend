import { createApp } from "./app.js";
import { createAuth } from "./auth/auth.js";
import { createMailer } from "./auth/mailer.js";
import { loadEnv } from "./config/env.js";
import { connectMongo, ensureAuthIndexes } from "./db/mongo.js";

async function main(): Promise<void> {
  const env = loadEnv();
  const mailer = createMailer(env);

  const { client, db } = await connectMongo(env.MONGODB_URI, env.MONGODB_DB_NAME);
  await ensureAuthIndexes(db);

  const auth = createAuth({ env, db, client, mailer });
  const app = createApp({ auth, appOrigin: env.APP_ORIGIN });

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
