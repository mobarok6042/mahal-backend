import type { Collection, Db, ObjectId } from "mongodb";
import { toBaseQuantity, type Unit } from "./units.js";

/**
 * Stock on hand for one product. A product is identified by its name (ignoring case and extra spaces) and its
 * base unit, so "Rice" bought in tons and sold in kgs is one stock line kept in kgs.
 */
export type ProductDoc = {
  _id?: ObjectId;
  businessId: ObjectId;
  nameKey: string;
  name: string;
  /** The base unit the stock is kept in: pieces, kgs or liters. */
  unit: string;
  active: boolean;
  /** Quantity on hand, in thousandths of the base unit. */
  stockQtyMilli: number;
  /** Value of the stock on hand in cents, at the average purchase cost. */
  stockValueMinor: number;
  reorderLevelMilli: number;
  createdAt: Date;
  updatedAt: Date;
};

/** One product a sale asked for that cannot be sold in full. Quantities are in the base unit. */
export type StockShortfall = {
  name: string;
  /** The base unit the stock is kept in. The quantities below are in this unit. */
  unit: string;
  requestedMilli: number;
  availableMilli: number;
  /**
   * not_in_stock: no such product. insufficient: not enough left. other_unit: the product is kept
   * in a different kind of unit (for example kgs when the sale is in pieces).
   */
  reason: "not_in_stock" | "insufficient" | "other_unit";
  /** For other_unit: the base unit the product is kept in. */
  keptIn?: string;
};

/** A line of a sale, in the unit it was entered in. */
export type StockLine = { name: string; unit: Unit; quantityMilli: number };

export function stockKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

export function productsCollection(db: Db): Collection<ProductDoc> {
  return db.collection<ProductDoc>("products");
}

/**
 * One stock line per product and base unit. Partial, so older product records without a name key do not clash.
 * Indexes are created at startup.
 */
export async function ensureProductIndexes(db: Db): Promise<void> {
  await productsCollection(db).createIndex(
    { businessId: 1, nameKey: 1, unit: 1 },
    { unique: true, partialFilterExpression: { nameKey: { $exists: true } } },
  );
}

function isDuplicateKey(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === 11000;
}

/**
 * Adds bought goods to stock, converted to the base unit, and creates the product the first time it is bought.
 * The price is the total paid, so the stock's value grows by exactly what was paid.
 */
export async function addStock(
  db: Db,
  businessId: ObjectId,
  purchase: { name: string; unit: Unit; quantityMilli: number; totalMinor: number },
): Promise<void> {
  const products = productsCollection(db);
  const { baseUnit, baseQuantityMilli } = toBaseQuantity(purchase.quantityMilli, purchase.unit);
  const now = new Date();
  const filter = { businessId, nameKey: stockKey(purchase.name), unit: baseUnit };
  const update = {
    $inc: { stockQtyMilli: baseQuantityMilli, stockValueMinor: purchase.totalMinor },
    $set: { active: true, updatedAt: now },
    $setOnInsert: { name: purchase.name.trim(), reorderLevelMilli: 0, createdAt: now },
  };
  try {
    await products.updateOne(filter, update, { upsert: true });
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    // Another request created this product at the same moment, so add to that one.
    await products.updateOne(filter, update);
  }
}

/**
 * Compares what a sale asks for with the stock. Lines are converted to the base unit and grouped per product,
 * so two lines for the same product are checked together.
 */
export async function findShortfalls(db: Db, businessId: ObjectId, lines: StockLine[]): Promise<StockShortfall[]> {
  const needed = new Map<string, { name: string; unit: string; nameKey: string; requestedMilli: number }>();
  for (const line of lines) {
    const nameKey = stockKey(line.name);
    const { baseUnit, baseQuantityMilli } = toBaseQuantity(line.quantityMilli, line.unit);
    const key = `${nameKey}\u0000${baseUnit}`;
    const entry = needed.get(key);
    if (entry) entry.requestedMilli += baseQuantityMilli;
    else needed.set(key, { name: line.name, unit: baseUnit, nameKey, requestedMilli: baseQuantityMilli });
  }
  if (needed.size === 0) return [];

  const entries = [...needed.values()];
  const docs = await productsCollection(db)
    .find({
      businessId,
      active: true,
      nameKey: { $in: [...new Set(entries.map((entry) => entry.nameKey))] },
    })
    .toArray();
  const onHand = new Map(docs.map((doc) => [`${doc.nameKey}\u0000${doc.unit}`, doc.stockQtyMilli]));

  const shortfalls: StockShortfall[] = [];
  for (const entry of entries) {
    const available = onHand.get(`${entry.nameKey}\u0000${entry.unit}`);
    if (available === undefined) {
      const keptElsewhere = docs.find((doc) => doc.nameKey === entry.nameKey);
      shortfalls.push(
        keptElsewhere
          ? {
              name: entry.name,
              unit: entry.unit,
              requestedMilli: entry.requestedMilli,
              availableMilli: 0,
              reason: "other_unit",
              keptIn: keptElsewhere.unit,
            }
          : {
              name: entry.name,
              unit: entry.unit,
              requestedMilli: entry.requestedMilli,
              availableMilli: 0,
              reason: "not_in_stock",
            },
      );
    } else if (available < entry.requestedMilli) {
      shortfalls.push({
        name: entry.name,
        unit: entry.unit,
        requestedMilli: entry.requestedMilli,
        availableMilli: available,
        reason: "insufficient",
      });
    }
  }
  return shortfalls;
}

/** A line of stock that has been taken for a sale, kept so it can be put back if the sale fails. */
export type TakenStock = { productId: ObjectId; quantityMilli: number; costMinor: number };

/**
 * Takes one sold line out of stock if there is enough. Returns what it cost, or null if stock is short.
 * The quantity check and the decrement happen in one atomic update, so two sales cannot both take the last item.
 */
export async function takeStock(db: Db, businessId: ObjectId, line: StockLine): Promise<TakenStock | null> {
  const products = productsCollection(db);
  const { baseUnit, baseQuantityMilli } = toBaseQuantity(line.quantityMilli, line.unit);
  const before = await products.findOneAndUpdate(
    {
      businessId,
      nameKey: stockKey(line.name),
      unit: baseUnit,
      active: true,
      stockQtyMilli: { $gte: baseQuantityMilli },
    },
    { $inc: { stockQtyMilli: -baseQuantityMilli }, $set: { updatedAt: new Date() } },
    { returnDocument: "before" },
  );
  if (!before) return null;

  // The cost leaves stock at the average cost of what is on hand before this sale.
  const costMinor = Math.round((before.stockValueMinor * baseQuantityMilli) / before.stockQtyMilli);
  if (costMinor !== 0) {
    await products.updateOne({ _id: before._id }, { $inc: { stockValueMinor: -costMinor } });
  }
  return { productId: before._id, quantityMilli: baseQuantityMilli, costMinor };
}

/** Puts back stock taken for a sale that did not complete. */
export async function restoreStock(db: Db, taken: TakenStock[]): Promise<void> {
  const products = productsCollection(db);
  for (const item of taken) {
    await products.updateOne(
      { _id: item.productId },
      { $inc: { stockQtyMilli: item.quantityMilli, stockValueMinor: item.costMinor } },
    );
  }
}
