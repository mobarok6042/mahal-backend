import { Router, type Request, type Response } from "express";
import { fromNodeHeaders } from "better-auth/node";
import type { Collection, Db, ObjectId } from "mongodb";
import { z } from "zod";
import type { Auth } from "../auth/auth.js";
import { businessCollection } from "./business.js";
import type { ImageStorage } from "../media/images.js";
import { addStock } from "./stock.js";
import { needsBoxSize, productKindSchema, unitsForKind, unitSchema } from "./units.js";

/** Largest accepted photo, as a base64 data URL (about 500 KB of image). */
export const MAX_PHOTO_CHARS = 700_000;
const PHOTO_PATTERN = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

const decimalText = (pattern: RegExp, message: string) =>
  z.string().trim().regex(pattern, message);

export const purchaseSchema = z
  .object({
    name: z.string().trim().min(1, "Enter the item name.").max(120, "Name must be 120 characters or fewer."),
    /** What the product is. The unit already implies it, but when sent the two must agree. */
    kind: productKindSchema.optional(),
    quantity: decimalText(/^\d{1,9}(\.\d{1,3})?$/, "Enter a quantity, up to 3 decimal places.").refine(
      (value) => Number(value) > 0,
      "Quantity must be more than zero.",
    ),
    unit: unitSchema,
    /** How many pieces one box holds. Asked for, and kept, only when buying by the box. */
    piecesPerBox: decimalText(/^\d{1,5}$/, "Enter how many pieces are in a box.")
      .refine((value) => Number(value) > 0, "A box must hold at least one piece.")
      .optional()
      .or(z.literal("").transform(() => undefined)),
    unitPrice: decimalText(/^\d{1,9}(\.\d{1,2})?$/, "Enter a price with up to 2 decimal places.").refine(
      (value) => Number(value) >= 0,
      "Price cannot be negative.",
    ),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Enter a valid date.")
      .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), "Enter a valid date."),
    photo: z
      .string()
      .max(MAX_PHOTO_CHARS, "Photo is too large. Use an image under 500 KB.")
      .regex(PHOTO_PATTERN, "Photo must be a JPEG, PNG or WebP image.")
      .optional()
      .or(z.literal("").transform(() => undefined)),
  })
  .superRefine((value, ctx) => {
    if (value.kind && !unitsForKind(value.kind).includes(value.unit)) {
      ctx.addIssue({
        code: "custom",
        path: ["unit"],
        message: `A ${value.kind} is counted in ${unitsForKind(value.kind).join(", ")}.`,
      });
    }
    // A quantity in boxes means nothing on its own, so the pieces in a box come with it.
    if (needsBoxSize(value.unit) && !value.piecesPerBox) {
      ctx.addIssue({ code: "custom", path: ["piecesPerBox"], message: "Enter how many pieces are in a box." });
    }
  });

type PurchaseDoc = {
  _id?: ObjectId;
  businessId: ObjectId;
  name: string;
  quantityMilli: number;
  unit: string;
  /** Pieces in one box, for a purchase bought by the box. */
  piecesPerBox?: number;
  unitPriceMinor: number;
  totalMinor: number;
  businessDate: string;
  /** Stored image in Cloudinary. The purchase keeps only the link, never the image bytes. */
  photo?: { url: string; publicId: string };
  createdBy: string;
  createdAt: Date;
};

/** Quantity in thousandths and price in cents, both integers. Total rounds half up. */
export function toPurchaseAmounts(quantity: string, unitPrice: string) {
  const quantityMilli = Math.round(Number(quantity) * 1000);
  const unitPriceMinor = Math.round(Number(unitPrice) * 100);
  const totalMinor = Math.round((quantityMilli * unitPriceMinor) / 1000);
  return { quantityMilli, unitPriceMinor, totalMinor };
}

export function purchasesCollection(db: Db): Collection<PurchaseDoc> {
  return db.collection<PurchaseDoc>("purchases");
}

/** Newest purchases first, for the business. */
export async function ensurePurchaseIndexes(db: Db): Promise<void> {
  await purchasesCollection(db).createIndex({ businessId: 1, businessDate: -1 });
}

/** Routes for recording and listing the business's goods purchases. */
export function purchasesRouter({
  auth,
  db,
  media,
}: {
  auth: Auth;
  db: Db;
  /** Null when Cloudinary is not configured; photos are then refused. */
  media: ImageStorage | null;
}) {
  const router = Router();
  const purchases = purchasesCollection(db);
  const businesses = businessCollection(db);

  async function requireBusiness(req: Request, res: Response) {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) {
      res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Sign in required." } });
      return null;
    }
    const business = await businesses.findOne({ ownerId: session.user.id });
    if (!business?._id) {
      res.status(404).json({
        error: { code: "BUSINESS_NOT_FOUND", message: "Create your business first." },
      });
      return null;
    }
    return { userId: session.user.id, businessId: business._id };
  }

  // The latest purchases, with the photo link when there is one.
  router.get("/", async (req, res) => {
    const scope = await requireBusiness(req, res);
    if (!scope) return;
    const docs = await purchases
      .find({ businessId: scope.businessId })
      .sort({ businessDate: -1, createdAt: -1 })
      .limit(20)
      .toArray();
    res.json({
      data: {
        purchases: docs.map((doc) => ({
          id: doc._id?.toHexString(),
          name: doc.name,
          quantityMilli: doc.quantityMilli,
          unit: doc.unit,
          piecesPerBox: doc.piecesPerBox ?? null,
          unitPriceMinor: doc.unitPriceMinor,
          totalMinor: doc.totalMinor,
          businessDate: doc.businessDate,
          photoUrl: doc.photo?.url ?? null,
          createdAt: doc.createdAt.toISOString(),
        })),
      },
    });
  });

  router.post("/", async (req, res) => {
    const scope = await requireBusiness(req, res);
    if (!scope) return;

    const parsed = purchaseSchema.safeParse(req.body);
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

    const { name, quantity, unit, unitPrice, date, photo } = parsed.data;
    // Kept only where it means something: a box size on a sack of rice would be noise.
    const piecesPerBox = needsBoxSize(unit) ? Number(parsed.data.piecesPerBox) : undefined;

    // Upload first, so a failed upload leaves no half-saved purchase behind.
    let storedPhoto: PurchaseDoc["photo"];
    if (photo) {
      if (!media) {
        res.status(503).json({
          error: {
            code: "PHOTO_STORAGE_UNAVAILABLE",
            message: "Photo storage is not set up yet. Save the purchase without a photo.",
          },
        });
        return;
      }
      try {
        storedPhoto = await media.uploadImage(photo, `mahal/${scope.businessId.toHexString()}/purchases`);
      } catch (err) {
        console.error("Photo upload failed:", err instanceof Error ? err.message : err);
        res.status(502).json({
          error: {
            code: "PHOTO_UPLOAD_FAILED",
            message: "The photo could not be uploaded. Try again, or save without a photo.",
          },
        });
        return;
      }
    }

    const amounts = toPurchaseAmounts(quantity, unitPrice);
    const now = new Date();
    const doc: PurchaseDoc = {
      businessId: scope.businessId,
      name,
      unit,
      ...(piecesPerBox ? { piecesPerBox } : {}),
      businessDate: date,
      ...amounts,
      ...(storedPhoto ? { photo: storedPhoto } : {}),
      createdBy: scope.userId,
      createdAt: now,
    };
    const { insertedId } = await purchases.insertOne(doc);
    try {
      await addStock(db, scope.businessId, {
        name,
        unit,
        quantityMilli: amounts.quantityMilli,
        totalMinor: amounts.totalMinor,
        piecesPerBox,
      });
    } catch (err) {
      // Keep the purchase and the stock in step: if the stock could not be added, drop the purchase.
      await purchases.deleteOne({ _id: insertedId });
      throw err;
    }
    res.status(201).json({
      data: {
        purchase: {
          id: insertedId.toHexString(),
          name,
          quantityMilli: amounts.quantityMilli,
          unit,
          piecesPerBox: piecesPerBox ?? null,
          unitPriceMinor: amounts.unitPriceMinor,
          totalMinor: amounts.totalMinor,
          businessDate: date,
          hasPhoto: Boolean(storedPhoto),
          photoUrl: storedPhoto?.url ?? null,
          createdAt: now.toISOString(),
        },
      },
    });
  });

  return router;
}
