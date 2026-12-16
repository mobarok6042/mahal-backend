import { Router, type Request, type Response } from "express";
import { fromNodeHeaders } from "better-auth/node";
import type { Collection, Db, ObjectId } from "mongodb";
import { z } from "zod";
import type { Auth } from "../auth/auth.js";
import { businessCollection } from "./business.js";

/** What a shop spends money on. Stored as these keys; the app shows the labels. */
export const EXPENSE_CATEGORIES = ["rent", "salaries", "utilities", "transport", "repairs", "other"] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

const expenseSchema = z.object({
  title: z.string().trim().min(1, "Enter what the expense was for.").max(120, "Title must be 120 characters or fewer."),
  category: z.enum(EXPENSE_CATEGORIES, { error: "Choose a category." }),
  amount: z
    .string()
    .trim()
    .regex(/^\d{1,9}(\.\d{1,2})?$/, "Enter an amount with up to 2 decimal places.")
    .refine((value) => Number(value) > 0, "Amount must be more than zero."),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Enter a valid date.")
    .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), "Enter a valid date."),
  note: z.string().trim().max(300, "Note must be 300 characters or fewer.").optional(),
});

type ExpenseDoc = {
  _id?: ObjectId;
  businessId: ObjectId;
  title: string;
  category: ExpenseCategory;
  /** Amount in cents. */
  amountMinor: number;
  /** The day the expense is counted on (YYYY-MM-DD), the same key the dashboard uses. */
  businessDate: string;
  note: string | null;
  createdBy: string;
  createdAt: Date;
};

export function expensesCollection(db: Db): Collection<ExpenseDoc> {
  return db.collection<ExpenseDoc>("expenses");
}

function toPublic(doc: ExpenseDoc & { _id: ObjectId }) {
  return {
    id: doc._id.toHexString(),
    title: doc.title,
    category: doc.category,
    amountMinor: doc.amountMinor,
    businessDate: doc.businessDate,
    note: doc.note,
    createdAt: doc.createdAt.toISOString(),
  };
}

/** Routes for recording shop expenses and listing the latest ones. */
export function expensesRouter({ auth, db }: { auth: Auth; db: Db }) {
  const router = Router();
  const expenses = expensesCollection(db);
  const businesses = businessCollection(db);

  async function requireBusiness(req: Request, res: Response) {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) {
      res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Sign in required." } });
      return null;
    }
    const business = await businesses.findOne({ ownerId: session.user.id });
    if (!business?._id) {
      res.status(404).json({ error: { code: "BUSINESS_NOT_FOUND", message: "Create your business first." } });
      return null;
    }
    return { userId: session.user.id, businessId: business._id };
  }

  // The latest expenses for the business, newest day first.
  router.get("/", async (req, res) => {
    const scope = await requireBusiness(req, res);
    if (!scope) return;
    const docs = await expenses
      .find({ businessId: scope.businessId })
      .sort({ businessDate: -1, createdAt: -1 })
      .limit(20)
      .toArray();
    res.json({ data: { expenses: docs.map((doc) => toPublic(doc as ExpenseDoc & { _id: ObjectId })) } });
  });

  router.post("/", async (req, res) => {
    const scope = await requireBusiness(req, res);
    if (!scope) return;

    const parsed = expenseSchema.safeParse(req.body);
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

    const { title, category, amount, date, note } = parsed.data;
    const doc: ExpenseDoc = {
      businessId: scope.businessId,
      title,
      category,
      amountMinor: Math.round(Number(amount) * 100),
      businessDate: date,
      note: note ? note : null,
      createdBy: scope.userId,
      createdAt: new Date(),
    };
    const { insertedId } = await expenses.insertOne(doc);
    res.status(201).json({ data: { expense: toPublic({ ...doc, _id: insertedId }) } });
  });

  return router;
}
