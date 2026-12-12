import { Router, type Request, type Response } from "express";
import { fromNodeHeaders } from "better-auth/node";
import { MongoServerError, type Collection, type Db, type ObjectId } from "mongodb";
import { z } from "zod";
import type { Auth } from "../auth/auth.js";
import { getDashboardSummary } from "./dashboard.js";

export const BUSINESS_TYPES = [
  "retail",
  "grocery",
  "pharmacy",
  "restaurant",
  "wholesale",
  "electronics",
  "clothing",
  "other",
] as const;

export const CURRENCIES = ["BDT", "USD", "INR", "EUR", "GBP"] as const;

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => (value ? value : undefined));

export const createBusinessSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters.").max(120),
  type: z.enum(BUSINESS_TYPES),
  currency: z.enum(CURRENCIES),
  phone: optionalText(30),
  address: optionalText(300),
});

type BusinessDoc = {
  _id?: ObjectId;
  ownerId: string;
  name: string;
  type: (typeof BUSINESS_TYPES)[number];
  currency: (typeof CURRENCIES)[number];
  phone?: string;
  address?: string;
  createdAt: Date;
  updatedAt: Date;
};

function toPublic(doc: BusinessDoc & { _id: ObjectId }) {
  return {
    id: doc._id.toHexString(),
    name: doc.name,
    type: doc.type,
    currency: doc.currency,
    phone: doc.phone ?? null,
    address: doc.address ?? null,
    createdAt: doc.createdAt.toISOString(),
  };
}

export function businessCollection(db: Db): Collection<BusinessDoc> {
  return db.collection<BusinessDoc>("business");
}

/** One business per owner for now. */
export async function ensureBusinessIndexes(db: Db): Promise<void> {
  await businessCollection(db).createIndex({ ownerId: 1 }, { unique: true });
}

/** Routes for the signed-in user's business: read it, or create it the first time. */
export function businessRouter({ auth, db }: { auth: Auth; db: Db }) {
  const router = Router();
  const businesses = businessCollection(db);

  async function requireUserId(req: Request, res: Response): Promise<string | null> {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) {
      res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Sign in required." } });
      return null;
    }
    return session.user.id;
  }

  // The current user's business, or null when they have not created one yet.
  router.get("/", async (req, res) => {
    const userId = await requireUserId(req, res);
    if (!userId) return;
    const doc = await businesses.findOne({ ownerId: userId });
    res.json({ data: { business: doc ? toPublic(doc) : null } });
  });

  // Essential figures for the signed-in user's business (see dashboard.ts).
  router.get("/dashboard", async (req, res) => {
    const userId = await requireUserId(req, res);
    if (!userId) return;
    const business = await businesses.findOne({ ownerId: userId });
    if (!business?._id) {
      res.status(404).json({
        error: { code: "BUSINESS_NOT_FOUND", message: "Create your business first." },
      });
      return;
    }
    const summary = await getDashboardSummary(db, business._id, business.currency, new Date());
    res.json({ data: { summary } });
  });

  router.post("/", async (req, res) => {
    const userId = await requireUserId(req, res);
    if (!userId) return;

    const parsed = createBusinessSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: {
          code: "VALIDATION_FAILED",
          message: "Check the highlighted fields.",
          fields: z.flattenError(parsed.error).fieldErrors,
        },
      });
      return;
    }

    const now = new Date();
    const doc: BusinessDoc = { ownerId: userId, ...parsed.data, createdAt: now, updatedAt: now };
    try {
      const { insertedId } = await businesses.insertOne(doc);
      res.status(201).json({ data: { business: toPublic({ ...doc, _id: insertedId }) } });
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) {
        res.status(409).json({
          error: { code: "BUSINESS_EXISTS", message: "You already have a business." },
        });
        return;
      }
      throw err;
    }
  });

  return router;
}
