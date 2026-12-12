import { createApp } from "./app.js";
import { createAuth } from "./auth/auth.js";
import { createMailer } from "./auth/mailer.js";
import { loadEnv, type Env } from "./config/env.js";
import { connectMongo, ensureAuthIndexes } from "./db/mongo.js";
import { ensureBusinessIndexes } from "./business/business.js";
import { ensureDashboardIndexes } from "./business/dashboard.js";

/** Loads config, connects to MongoDB and builds the Express app. Shared by the server and the Vercel function. */
export async function bootstrap(env: Env = loadEnv()) {
  const mailer = createMailer(env);

  const { client, db } = await connectMongo(env.MONGODB_URI, env.MONGODB_DB_NAME);
  await Promise.all([ensureAuthIndexes(db), ensureBusinessIndexes(db), ensureDashboardIndexes(db)]);

  const auth = createAuth({ env, db, client, mailer });
  const app = createApp({ auth, db, appOrigin: env.APP_ORIGIN });
  return { app, client, env };
}
