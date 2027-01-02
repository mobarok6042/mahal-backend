import { Router, type Request, type Response } from "express";
import { fromNodeHeaders } from "better-auth/node";
import type { Collection, Db, ObjectId } from "mongodb";
import { z } from "zod";
import type { Auth } from "../auth/auth.js";
import { businessCollection } from "./business.js";
import { toPurchaseAmounts } from "./purchases.js";
import { findShortfalls, restoreStock, takeStock, type StockLine, type StockShortfall, type TakenStock } from "./stock.js";
import { unitSchema } from "./units.js";

/** Most products one sale can list. */
export const MAX_SALE_LINES = 50;
/** A sale may not be dated more than this far in the future (clock drift allowance). */
const MAX_FUTURE_MS = 5 * 60 * 1000;
const PHONE_PATTERN = /^\+?[\d\s()-]{6,25}$/;
/** VAT rate as a percentage, up to two decimal places (for example 15 or 7.5). */
const VAT_PATTERN = /^\d{1,3}(\.\d{1,2})?$/;

const saleLineSchema = z.object({
  name: z.string().trim().min(1, "Enter the product name.").max(120, "Product name must be 120 characters or fewer."),
  quantity: z
    .string()
    .trim()
    .regex(/^\d{1,9}(\.\d{1,3})?$/, "Enter a quantity, up to 3 decimal places.")
    .refine((value) => Number(value) > 0, "Quantity must be more than zero."),
  unit: unitSchema,
  unitPrice: z
    .string()
    .trim()
    .regex(/^\d{1,9}(\.\d{1,2})?$/, "Enter a price with up to 2 decimal places."),
});

export const saleSchema = z.object({
  customerName: z.string().trim().max(120, "Customer name must be 120 characters or fewer.").optional(),
  customerPhone: z
    .string()
    .trim()
    .refine((value) => value === "" || PHONE_PATTERN.test(value), "Enter a valid phone number.")
    .optional(),
  sellerName: z.string().trim().min(1, "Enter the seller's name.").max(120, "Seller name must be 120 characters or fewer."),
  soldAt: z.iso.datetime({ offset: true, message: "Enter a valid date and time." }),
  vatPercent: z
    .string()
    .trim()
    .regex(VAT_PATTERN, "Enter a VAT rate from 0 to 100, up to 2 decimal places.")
    .refine((value) => Number(value) <= 100, "VAT cannot be more than 100%.")
    .optional(),
  items: z
    .array(saleLineSchema)
    .min(1, "Add at least one product.")
    .max(MAX_SALE_LINES, `A sale can have up to ${MAX_SALE_LINES} products.`),
});

type SaleLineDoc = {
  name: string;
  quantityMilli: number;
  unit: string;
  unitPriceMinor: number;
  lineTotalMinor: number;
};

type SaleDoc = {
  _id?: ObjectId;
  businessId: ObjectId;
  invoiceNo: string;
  status: "completed";
  businessDate: string;
  soldAt: Date;
  customerName: string;
  customerPhone: string | null;
  sellerName: string;
  items: SaleLineDoc[];
  /** Sum of the line totals, before VAT. Revenue is counted on this amount. */
  subtotalMinor: number;
  /** VAT rate in hundredths of a percent (15% = 1500). */
  vatBasisPoints: number;
  vatMinor: number;
  /** What the customer pays: subtotal plus VAT. */
  totalMinor: number;
  /** Cost of the goods sold, at the average purchase cost when the sale was made. */
  costMinor: number;
  createdBy: string;
  createdAt: Date;
};

type CounterDoc = { _id: string; seq: number };

export const WALK_IN_CUSTOMER = "Walk-in customer";

export function salesCollection(db: Db): Collection<SaleDoc> {
  return db.collection<SaleDoc>("sales");
}

/** Invoice numbers are unique per business. Indexes are created at startup. */
export async function ensureSaleIndexes(db: Db): Promise<void> {
  await salesCollection(db).createIndex({ businessId: 1, invoiceNo: 1 }, { unique: true });
  // Every dashboard figure and the day's report read one business's sales over a range of days.
  await salesCollection(db).createIndex({ businessId: 1, businessDate: 1 });
}

function formatInvoiceNo(seq: number): string {
  return `INV-${String(seq).padStart(6, "0")}`;
}

/** Next invoice number for the business: one atomic counter per business. */
async function nextInvoiceNo(db: Db, businessId: ObjectId): Promise<string> {
  const counters = db.collection<CounterDoc>("counters");
  const counter = await counters.findOneAndUpdate(
    { _id: `invoice:${businessId.toHexString()}` },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after" },
  );
  if (!counter) throw new Error("Invoice counter was not returned");
  return formatInvoiceNo(counter.seq);
}

function toPublic(doc: SaleDoc & { _id: ObjectId }) {
  return {
    id: doc._id.toHexString(),
    invoiceNo: doc.invoiceNo,
    soldAt: doc.soldAt.toISOString(),
    businessDate: doc.businessDate,
    customerName: doc.customerName,
    customerPhone: doc.customerPhone,
    sellerName: doc.sellerName,
    items: doc.items.map((item) => ({
      name: item.name,
      quantityMilli: item.quantityMilli,
      unit: item.unit,
      unitPriceMinor: item.unitPriceMinor,
      lineTotalMinor: item.lineTotalMinor,
    })),
    subtotalMinor: doc.subtotalMinor,
    vatPercent: doc.vatBasisPoints / 100,
    vatMinor: doc.vatMinor,
    totalMinor: doc.totalMinor,
  };
}

/** A day's sales report is asked for by its business date. */
const reportQuerySchema = z.object({
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Enter a date as YYYY-MM-DD.")
    .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), "Enter a real date."),
});

/** What the owner is shown for a day: every sale, and the day added up. */
function reportTotals(docs: SaleDoc[]) {
  const totals = docs.reduce(
    (sum, doc) => ({
      salesCount: sum.salesCount + 1,
      productCount: sum.productCount + doc.items.length,
      subtotalMinor: sum.subtotalMinor + doc.subtotalMinor,
      vatMinor: sum.vatMinor + doc.vatMinor,
      totalMinor: sum.totalMinor + doc.totalMinor,
      costMinor: sum.costMinor + doc.costMinor,
    }),
    { salesCount: 0, productCount: 0, subtotalMinor: 0, vatMinor: 0, totalMinor: 0, costMinor: 0 },
  );
  // Profit is on the goods sold: VAT is the tax authority's, not the shop's.
  return { ...totals, grossProfitMinor: totals.subtotalMinor - totals.costMinor };
}

/** Error body for a sale that asks for goods that are not in stock, or more than is in stock. */
function stockError(stock: StockShortfall[]) {
  return {
    code: "INSUFFICIENT_STOCK",
    message: "Some products are not in stock or do not have enough quantity.",
    stock,
  };
}

/** Routes for recording sales and listing the latest ones. */
export function salesRouter({ auth, db }: { auth: Auth; db: Db }) {
  const router = Router();
  const sales = salesCollection(db);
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

  // The latest sales for the business, newest first.
  router.get("/", async (req, res) => {
    const scope = await requireBusiness(req, res);
    if (!scope) return;
    const docs = await sales
      .find({ businessId: scope.businessId, status: "completed" })
      .sort({ soldAt: -1, createdAt: -1 })
      .limit(20)
      .toArray();
    res.json({ data: { sales: docs.map((doc) => toPublic(doc as SaleDoc & { _id: ObjectId })) } });
  });

  // Every sale of one business day, oldest first, with the day's totals.
  router.get("/report", async (req, res) => {
    const scope = await requireBusiness(req, res);
    if (!scope) return;

    const parsed = reportQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        error: {
          code: "VALIDATION_FAILED",
          message: "Check the date.",
          fields: z.flattenError(parsed.error).fieldErrors,
        },
      });
      return;
    }

    const { date } = parsed.data;
    const docs = (await sales
      .find({ businessId: scope.businessId, status: "completed", businessDate: date })
      .sort({ soldAt: 1, createdAt: 1 })
      .toArray()) as (SaleDoc & { _id: ObjectId })[];

    res.json({
      data: { report: { date, sales: docs.map(toPublic), totals: reportTotals(docs) } },
    });
  });

  router.post("/", async (req, res) => {
    const scope = await requireBusiness(req, res);
    if (!scope) return;

    const parsed = saleSchema.safeParse(req.body);
    const fields: Record<string, string[]> = parsed.success ? {} : z.flattenError(parsed.error).fieldErrors;

    const soldAt = parsed.success ? new Date(parsed.data.soldAt) : null;
    if (soldAt && soldAt.getTime() > Date.now() + MAX_FUTURE_MS) {
      fields.soldAt = ["The sale cannot be dated in the future."];
    }
    if (!parsed.success || Object.keys(fields).length > 0 || !soldAt) {
      res.status(400).json({
        error: { code: "VALIDATION_FAILED", message: "Check the highlighted fields.", fields },
      });
      return;
    }

    const { customerName, customerPhone, sellerName, items } = parsed.data;
    const lines: SaleLineDoc[] = items.map((item) => {
      const amounts = toPurchaseAmounts(item.quantity, item.unitPrice);
      return {
        name: item.name,
        quantityMilli: amounts.quantityMilli,
        unit: item.unit,
        unitPriceMinor: amounts.unitPriceMinor,
        lineTotalMinor: amounts.totalMinor,
      };
    });
    const subtotalMinor = lines.reduce((sum, line) => sum + line.lineTotalMinor, 0);
    // VAT is a rate in hundredths of a percent, rounded half up to the nearest cent.
    const vatBasisPoints = Math.round(Number(parsed.data.vatPercent ?? "0") * 100);
    const vatMinor = Math.round((subtotalMinor * vatBasisPoints) / 10000);
    const totalMinor = subtotalMinor + vatMinor;
    // Check every line before taking any stock, so the seller sees all the shortages at once.
    // Stock is checked in each product's own unit, so a sale in tons or dozens is converted there.
    const stockLines: StockLine[] = items.map((item) => ({
      name: item.name,
      unit: item.unit,
      quantityMilli: toPurchaseAmounts(item.quantity, item.unitPrice).quantityMilli,
    }));
    const shortfalls = await findShortfalls(db, scope.businessId, stockLines);
    if (shortfalls.length > 0) {
      res.status(409).json({ error: stockError(shortfalls) });
      return;
    }

    // Take the stock line by line. If a line fails because another sale took it first, put back what was taken.
    const taken: TakenStock[] = [];
    for (const line of stockLines) {
      const result = await takeStock(db, scope.businessId, line);
      if (!result) {
        await restoreStock(db, taken);
        res.status(409).json({ error: stockError(await findShortfalls(db, scope.businessId, [line])) });
        return;
      }
      taken.push(result);
    }

    const now = new Date();
    try {
      const invoiceNo = await nextInvoiceNo(db, scope.businessId);
      const doc: SaleDoc = {
        businessId: scope.businessId,
        invoiceNo,
        status: "completed",
        businessDate: soldAt.toISOString().slice(0, 10),
        soldAt,
        customerName: customerName || WALK_IN_CUSTOMER,
        customerPhone: customerPhone || null,
        sellerName,
        items: lines,
        subtotalMinor,
        vatBasisPoints,
        vatMinor,
        totalMinor,
        costMinor: taken.reduce((sum, item) => sum + item.costMinor, 0),
        createdBy: scope.userId,
        createdAt: now,
      };
      const { insertedId } = await sales.insertOne(doc);
      res.status(201).json({ data: { sale: toPublic({ ...doc, _id: insertedId }) } });
    } catch (err) {
      // The sale was not saved, so the stock it took goes back.
      await restoreStock(db, taken);
      throw err;
    }
  });

  return router;
}
