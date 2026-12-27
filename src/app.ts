import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import type { Db } from "mongodb";
import type { Auth } from "./auth/auth.js";
import { businessRouter } from "./business/business.js";
import { expensesRouter } from "./business/expenses.js";
import { goodsRouter } from "./business/goods.js";
import { purchasesRouter } from "./business/purchases.js";
import { salesRouter } from "./business/sales.js";
import type { ImageStorage } from "./media/images.js";

export type AppDependencies = {
  auth: Auth;
  db: Db;
  appOrigin: string;
  /** Photo storage; null when Cloudinary is not configured. */
  media: ImageStorage | null;
};

export function createApp({ auth, db, appOrigin, media }: AppDependencies) {
  const app = express();
  app.disable("x-powered-by");

  app.use(cors({ origin: appOrigin, credentials: true }));

  // Better Auth reads its own request bodies, so it is mounted before express.json().
  app.all("/api/auth/*splat", toNodeHandler(auth));

  // Purchases can carry a photo, so that route accepts a larger body (see purchases.ts).
  app.use("/api/business/purchases", express.json({ limit: "1mb" }));
  app.use(express.json({ limit: "100kb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  // Returns the signed-in user, or 401 with no details.
  app.get("/api/me", async (req, res) => {
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });
    if (!session) {
      res.status(401).json({
        error: { code: "AUTH_REQUIRED", message: "Sign in required." },
      });
      return;
    }
    res.json({
      data: {
        user: {
          id: session.user.id,
          name: session.user.name,
          email: session.user.email,
          emailVerified: session.user.emailVerified,
        },
      },
    });
  });

  app.use("/api/business/purchases", purchasesRouter({ auth, db, media }));
  app.use("/api/business/sales", salesRouter({ auth, db }));
  app.use("/api/business/expenses", expensesRouter({ auth, db }));
  app.use("/api/business/goods", goodsRouter({ auth, db }));
  app.use("/api/business", businessRouter({ auth, db }));

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found." } });
  });

  // Last-resort handler: log the detail on the server, return nothing sensitive.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error("Unhandled error:", err instanceof Error ? err.message : err);
    res.status(500).json({
      error: { code: "INTERNAL_ERROR", message: "Something went wrong." },
    });
  });

  return app;
}
