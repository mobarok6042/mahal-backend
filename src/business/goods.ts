import { Router } from "express";
import { fromNodeHeaders } from "better-auth/node";
import type { Db, ObjectId } from "mongodb";
import type { Auth } from "../auth/auth.js";
import { businessCollection } from "./business.js";
import { purchasesCollection } from "./purchases.js";
import { productsCollection, stockKey } from "./stock.js";
import { UNIT_BASES, type Unit } from "./units.js";

/** One good the business has bought, with what has been bought and what is left. Quantities are in thousandths of `unit`. */
export type GoodsItem = {
  id: string;
  name: string;
  /** The base unit the stock is kept in (pieces, kgs or liters). */
  unit: string;
  /** Everything bought so far, converted to the base unit. */
  boughtMilli: number;
  /** Stock on hand. Null when the good was bought before stock was tracked. */
  leftMilli: number | null;
  /** Pieces in a box, from the latest purchase by the box. Null when it was never bought that way. */
  piecesPerBox: number | null;
  /** Date of the latest purchase (YYYY-MM-DD). */
  lastBoughtOn: string | null;
  /** Price per unit of the latest purchase, in cents, in the unit it was bought in. */
  lastUnitPriceMinor: number | null;
  lastPurchaseUnit: string | null;
  /** Photo from the latest purchase that has one. */
  photoUrl: string | null;
};

type Row = Omit<GoodsItem, "id">;

/**
 * Converts a purchase quantity to its base unit. A purchase in boxes converts with the box size it was
 * saved with. Quantities with no conversion — a unit from before the unit list, or a box bought before
 * box sizes were asked for — are kept as they were entered.
 */
function inBaseUnit(
  quantityMilli: number,
  unit: string,
  piecesPerBox?: number,
): { baseUnit: string; baseQuantityMilli: number } {
  if (Object.hasOwn(UNIT_BASES, unit)) {
    const { base, factor } = UNIT_BASES[unit as Unit];
    const perUnit = factor ?? piecesPerBox;
    if (perUnit) return { baseUnit: base, baseQuantityMilli: quantityMilli * perUnit };
  }
  return { baseUnit: unit, baseQuantityMilli: quantityMilli };
}

/** The key a goods row is listed under: its name and the unit its stock is kept in. */
function goodsKey(nameKey: string, unit: string): string {
  return `${nameKey}\u0000${unit}`;
}

/** Every good the business has bought (and any stock record without purchases), sorted by name. Removed goods are left out. */
export async function listGoods(db: Db, businessId: ObjectId): Promise<GoodsItem[]> {
  const purchases = await purchasesCollection(db)
    .find({ businessId })
    .sort({ businessDate: -1, createdAt: -1 })
    .toArray();
  const products = await productsCollection(db).find({ businessId }).toArray();

  // Purchases are newest first, so the first purchase seen for a good sets its date, price and photo.
  const rows = new Map<string, Row>();
  for (const purchase of purchases) {
    const { baseUnit, baseQuantityMilli } = inBaseUnit(purchase.quantityMilli, purchase.unit, purchase.piecesPerBox);
    const key = goodsKey(stockKey(purchase.name), baseUnit);
    let row = rows.get(key);
    if (!row) {
      row = {
        name: purchase.name,
        unit: baseUnit,
        boughtMilli: 0,
        leftMilli: null,
        piecesPerBox: null,
        lastBoughtOn: purchase.businessDate,
        lastUnitPriceMinor: purchase.unitPriceMinor,
        lastPurchaseUnit: purchase.unit,
        photoUrl: null,
      };
      rows.set(key, row);
    }
    row.boughtMilli += baseQuantityMilli;
    if (!row.photoUrl && purchase.photo) row.photoUrl = purchase.photo.url;
  }

  // A good the owner removed stays out of the list, however much of it was bought in the past.
  const removed = new Set(
    products.filter((product) => product.active === false).map((product) => goodsKey(product.nameKey, product.unit)),
  );

  for (const product of products) {
    const key = goodsKey(product.nameKey, product.unit);
    const row = rows.get(key);
    if (row) {
      row.leftMilli = product.stockQtyMilli;
      row.piecesPerBox = product.piecesPerBox ?? null;
    } else {
      rows.set(key, {
        name: product.name,
        unit: product.unit,
        boughtMilli: 0,
        leftMilli: product.stockQtyMilli,
        piecesPerBox: product.piecesPerBox ?? null,
        lastBoughtOn: null,
        lastUnitPriceMinor: null,
        lastPurchaseUnit: null,
        photoUrl: null,
      });
    }
  }

  return [...rows.entries()]
    .filter(([key]) => !removed.has(key))
    .map(([key, row]) => ({ id: key.replace("\u0000", ":"), ...row }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Routes for the goods list: every good with its photo, latest buying date and price, and quantities. */
export function goodsRouter({ auth, db }: { auth: Auth; db: Db }) {
  const router = Router();
  const businesses = businessCollection(db);

  router.get("/", async (req, res) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) {
      res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Sign in required." } });
      return;
    }
    const business = await businesses.findOne({ ownerId: session.user.id });
    if (!business?._id) {
      res.status(404).json({ error: { code: "BUSINESS_NOT_FOUND", message: "Create your business first." } });
      return;
    }
    res.json({ data: { goods: await listGoods(db, business._id) } });
  });

  /**
   * Takes a good off the goods list. Purchases and sales already recorded are kept, and so is the
   * product record, marked inactive, so the figures for past months do not change. What is left on
   * hand is written off, because the owner is saying they no longer carry it.
   */
  router.delete("/:id", async (req, res) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) {
      res.status(401).json({ error: { code: "AUTH_REQUIRED", message: "Sign in required." } });
      return;
    }
    const business = await businesses.findOne({ ownerId: session.user.id });
    if (!business?._id) {
      res.status(404).json({ error: { code: "BUSINESS_NOT_FOUND", message: "Create your business first." } });
      return;
    }

    const good = (await listGoods(db, business._id)).find((item) => item.id === req.params.id);
    if (!good) {
      res.status(404).json({ error: { code: "GOOD_NOT_FOUND", message: "That product is not on your goods list." } });
      return;
    }

    const now = new Date();
    await productsCollection(db).updateOne(
      { businessId: business._id, nameKey: stockKey(good.name), unit: good.unit },
      {
        $set: { active: false, name: good.name, stockQtyMilli: 0, stockValueMinor: 0, updatedAt: now },
        $setOnInsert: { reorderLevelMilli: 0, createdAt: now },
      },
      { upsert: true },
    );
    res.json({ data: { removed: good.id } });
  });

  return router;
}
