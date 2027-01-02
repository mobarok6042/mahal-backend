import type { Db, ObjectId } from "mongodb";
import { productsCollection, stockKey, type ProductDoc } from "./stock.js";
import { needsBoxSize, UNIT_BASES, type Unit } from "./units.js";

/** Days shown in the revenue chart, ending today. */
export const REVENUE_DAYS = 7;
const RECENT_SALES = 5;
const RECENT_EXPENSES = 5;
const LOW_STOCK = 5;
/**
 * Products named one by one in the sales mix. Everything past this is added up as "Other". The cap is
 * high because the page decides what to show: it ranks by money in one view and by quantity in
 * another, and a product that earns little can still be the one that moves most.
 */
const MIX_PRODUCTS = 50;

export type DashboardSummary = {
  currency: string;
  asOf: string;
  today: { salesCount: number; revenueMinor: number };
  month: {
    salesCount: number;
    revenueMinor: number;
    costMinor: number;
    grossProfitMinor: number;
    expensesMinor: number;
    /** Gross profit minus expenses. An estimate: stock adjustments and other costs are not yet included. */
    netProfitEstimateMinor: number;
  };
  stock: { valueMinor: number; productCount: number; lowStockCount: number };
  /**
   * What sold this month, biggest earner first. The rows always sum to the month's revenue: anything
   * past the first fifty products is added up as one "Other" row.
   */
  productMix: ProductMixRow[];
  lowStock: { id: string; name: string; unit: string; qtyMilli: number; reorderLevelMilli: number }[];
  recentSales: { id: string; invoiceNo: string; customerName: string | null; totalMinor: number; createdAt: string }[];
  recentExpenses: { id: string; title: string; category: string; amountMinor: number; businessDate: string }[];
  purchases: { openOrders: number };
  revenueByDay: { date: string; revenueMinor: number }[];
};

/** Business-local day as YYYY-MM-DD. Uses UTC until a business timezone is stored. */
export function businessDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** The date keys the dashboard needs, derived from "now". */
export function dashboardWindow(now: Date) {
  const today = businessDateKey(now);
  const monthStart = `${today.slice(0, 7)}-01`;
  const days: string[] = [];
  for (let back = REVENUE_DAYS - 1; back >= 0; back--) {
    days.push(
      businessDateKey(
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - back)),
      ),
    );
  }
  const from = days[0] !== undefined && days[0] < monthStart ? days[0] : monthStart;
  return { today, monthStart, from, days };
}

/** One product's sales this month. Quantity is in the unit the good's stock is kept in. */
export type ProductMixRow = {
  name: string;
  revenueMinor: number;
  /** Quantity sold, in thousandths of `unit`. Null where it cannot be added up in one unit. */
  quantityMilli: number | null;
  unit: string | null;
};

type SalesDayRow = { _id: string; revenueMinor: number; costMinor: number; salesCount: number };
type MixRow = { _id: { key: string; unit: string }; name: string; revenueMinor: number; quantityMilli: number };
type ExpenseDayRow = { _id: string; expensesMinor: number };
type ProductTotalsRow = { _id: null; valueMinor: number; productCount: number };

/**
 * One sold line in the unit the good's stock is kept in, so a sale in dozens and one in pieces add up.
 * Null when a box was sold but no box size was ever recorded. A unit from before the unit list is kept
 * as it was entered.
 */
function soldInBaseUnit(
  unit: string,
  quantityMilli: number,
  docs: ProductDoc[],
): { unit: string; quantityMilli: number } | null {
  if (!Object.hasOwn(UNIT_BASES, unit)) return { unit, quantityMilli };
  const { base, factor } = UNIT_BASES[unit as Unit];
  const perUnit = factor ?? docs.find((doc) => doc.piecesPerBox)?.piecesPerBox;
  return perUnit ? { unit: base, quantityMilli: quantityMilli * perUnit } : null;
}

/**
 * What each product earned this month, biggest earner first. Revenue is the line totals, before VAT,
 * so the rows add up to the month's revenue. Everything past the first few products becomes one
 * "Other" row, which carries no quantity because it mixes units.
 */
export async function getProductMix(
  db: Db,
  businessId: ObjectId,
  monthStart: string,
  today: string,
): Promise<ProductMixRow[]> {
  const rows = await db
    .collection("sales")
    .aggregate<MixRow>([
      { $match: { businessId, status: "completed", businessDate: { $gte: monthStart, $lte: today } } },
      { $unwind: "$items" },
      {
        $group: {
          _id: { key: { $toLower: { $trim: { input: "$items.name" } } }, unit: "$items.unit" },
          name: { $first: "$items.name" },
          revenueMinor: { $sum: "$items.lineTotalMinor" },
          quantityMilli: { $sum: "$items.quantityMilli" },
        },
      },
    ])
    .toArray();
  if (rows.length === 0) return [];

  // Box sizes live on the product, so a sale by the box can be counted in pieces. Nothing else needs
  // them, so the shops that never sell by the box do not pay for the lookup.
  const products = rows.some((row) => needsBoxSize(row._id.unit))
    ? await productsCollection(db)
        .find({ businessId, nameKey: { $in: [...new Set(rows.map((row) => stockKey(row.name)))] } })
        .toArray()
    : [];

  const byProduct = new Map<string, ProductMixRow>();
  for (const row of rows) {
    const entry = byProduct.get(row._id.key) ?? { name: row.name, revenueMinor: 0, quantityMilli: 0, unit: null };
    entry.revenueMinor += row.revenueMinor;
    const nameKey = stockKey(row.name);
    const sold = soldInBaseUnit(
      row._id.unit,
      row.quantityMilli,
      products.filter((product) => product.nameKey === nameKey),
    );
    // Two units that do not meet in one base cannot be added up, so the quantity is dropped.
    if (entry.quantityMilli === null || !sold || (entry.unit !== null && entry.unit !== sold.unit)) {
      entry.quantityMilli = null;
      entry.unit = null;
    } else {
      entry.quantityMilli += sold.quantityMilli;
      entry.unit = sold.unit;
    }
    byProduct.set(row._id.key, entry);
  }

  const sorted = [...byProduct.values()].sort((a, b) => b.revenueMinor - a.revenueMinor || a.name.localeCompare(b.name));
  if (sorted.length <= MIX_PRODUCTS + 1) return sorted;

  const named = sorted.slice(0, MIX_PRODUCTS);
  const rest = sorted.slice(MIX_PRODUCTS);
  return [
    ...named,
    {
      name: `Other (${rest.length} products)`,
      revenueMinor: rest.reduce((sum, row) => sum + row.revenueMinor, 0),
      quantityMilli: null,
      unit: null,
    },
  ];
}

/** Builds the dashboard numbers for one business. Every query is scoped to businessId. */
export async function getDashboardSummary(
  db: Db,
  businessId: ObjectId,
  currency: string,
  now: Date,
): Promise<DashboardSummary> {
  const { today, monthStart, from, days } = dashboardWindow(now);
  const dateRange = { $gte: from, $lte: today };

  const [salesByDay, expensesByDay, totals, lowStockCount, lowStockDocs, recentDocs, openOrders, productMix] =
    await Promise.all([
      db
        .collection("sales")
        .aggregate<SalesDayRow>([
          { $match: { businessId, status: "completed", businessDate: dateRange } },
          {
            $group: {
              _id: "$businessDate",
              // Revenue excludes VAT. Sales made before VAT was stored have no subtotal, so use their total.
              revenueMinor: { $sum: { $ifNull: ["$subtotalMinor", "$totalMinor"] } },
              costMinor: { $sum: "$costMinor" },
              salesCount: { $sum: 1 },
            },
          },
        ])
        .toArray(),
      db
        .collection("expenses")
        .aggregate<ExpenseDayRow>([
          { $match: { businessId, businessDate: dateRange } },
          { $group: { _id: "$businessDate", expensesMinor: { $sum: "$amountMinor" } } },
        ])
        .toArray(),
      db
        .collection("products")
        .aggregate<ProductTotalsRow>([
          { $match: { businessId, active: true } },
          {
            $group: {
              _id: null,
              valueMinor: { $sum: "$stockValueMinor" },
              productCount: { $sum: 1 },
            },
          },
        ])
        .toArray(),
      db.collection("products").countDocuments({
        businessId,
        active: true,
        reorderLevelMilli: { $gt: 0 },
        // A good that has finished is out of stock, which is its own alert; this list is what is about to finish.
        stockQtyMilli: { $gt: 0 },
        $expr: { $lte: ["$stockQtyMilli", "$reorderLevelMilli"] },
      }),
      db
        .collection("products")
        .find({
          businessId,
          active: true,
          reorderLevelMilli: { $gt: 0 },
          stockQtyMilli: { $gt: 0 },
          $expr: { $lte: ["$stockQtyMilli", "$reorderLevelMilli"] },
        })
        .sort({ stockQtyMilli: 1 })
        .limit(LOW_STOCK)
        .toArray(),
      db
        .collection("sales")
        .find({ businessId, status: "completed" })
        .sort({ createdAt: -1 })
        .limit(RECENT_SALES)
        .toArray(),
      db.collection("purchase_orders").countDocuments({ businessId, status: "open" }),
      getProductMix(db, businessId, monthStart, today),
    ]);

  const recentExpenseDocs = await db
    .collection<{ _id: ObjectId; title: string; category: string; amountMinor: number; businessDate: string }>("expenses")
    .find({ businessId })
    .sort({ businessDate: -1, createdAt: -1 })
    .limit(RECENT_EXPENSES)
    .toArray();

  const salesMap = new Map(salesByDay.map((row) => [row._id, row]));
  const expensesMap = new Map(expensesByDay.map((row) => [row._id, row.expensesMinor]));

  const todayRow = salesMap.get(today);
  const month = { salesCount: 0, revenueMinor: 0, costMinor: 0, expensesMinor: 0 };
  for (const row of salesByDay) {
    if (row._id >= monthStart && row._id <= today) {
      month.salesCount += row.salesCount;
      month.revenueMinor += row.revenueMinor;
      month.costMinor += row.costMinor;
    }
  }
  for (const row of expensesByDay) {
    if (row._id >= monthStart && row._id <= today) month.expensesMinor += row.expensesMinor;
  }
  const grossProfitMinor = month.revenueMinor - month.costMinor;

  const stockTotals = totals[0];

  return {
    currency,
    asOf: now.toISOString(),
    today: {
      salesCount: todayRow?.salesCount ?? 0,
      revenueMinor: todayRow?.revenueMinor ?? 0,
    },
    month: {
      ...month,
      grossProfitMinor,
      netProfitEstimateMinor: grossProfitMinor - month.expensesMinor,
    },
    stock: {
      valueMinor: stockTotals?.valueMinor ?? 0,
      productCount: stockTotals?.productCount ?? 0,
      lowStockCount,
    },
    productMix,
    lowStock: lowStockDocs.map((doc) => ({
      id: doc._id.toHexString(),
      name: doc.name,
      unit: doc.unit,
      qtyMilli: doc.stockQtyMilli,
      reorderLevelMilli: doc.reorderLevelMilli,
    })),
    recentSales: recentDocs.map((doc) => ({
      id: doc._id.toHexString(),
      invoiceNo: doc.invoiceNo,
      customerName: doc.customerName ?? null,
      totalMinor: doc.totalMinor,
      createdAt: doc.createdAt.toISOString(),
    })),
    recentExpenses: recentExpenseDocs.map((doc) => ({
      id: doc._id.toHexString(),
      title: doc.title,
      category: doc.category,
      amountMinor: doc.amountMinor,
      businessDate: doc.businessDate,
    })),
    purchases: { openOrders },
    revenueByDay: days.map((date) => ({
      date,
      revenueMinor: salesMap.get(date)?.revenueMinor ?? 0,
    })),
  };
}

/** Indexes for the collections the dashboard reads. */
export async function ensureDashboardIndexes(db: Db): Promise<void> {
  await Promise.all([
    db.collection("sales").createIndex({ businessId: 1, businessDate: 1 }),
    db.collection("sales").createIndex({ businessId: 1, createdAt: -1 }),
    db.collection("expenses").createIndex({ businessId: 1, businessDate: 1 }),
    db.collection("products").createIndex({ businessId: 1, active: 1 }),
    db.collection("purchase_orders").createIndex({ businessId: 1, status: 1 }),
  ]);
}
