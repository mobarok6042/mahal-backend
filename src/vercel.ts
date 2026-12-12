import type { IncomingMessage, ServerResponse } from "node:http";
import { bootstrap } from "./bootstrap.js";

type App = Awaited<ReturnType<typeof bootstrap>>["app"];

// One app and one MongoDB client per warm function instance.
let appPromise: Promise<App> | undefined;

function getApp(): Promise<App> {
  appPromise ??= bootstrap()
    .then(({ app }) => app)
    .catch((err: unknown) => {
      appPromise = undefined; // retry on the next request
      throw err;
    });
  return appPromise;
}

/** Vercel serverless entry: every request is routed here (see vercel.json). */
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const app = await getApp();
    app(req, res);
  } catch (err) {
    console.error("Failed to start:", err instanceof Error ? err.message : err);
    res.statusCode = 500;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "Something went wrong." } }));
  }
}
