import type { Db, ObjectId } from "mongodb";

/** Days shown in the revenue chart, ending today. */
export const REVENUE_DAYS = 7;
const RECENT_SALES = 5;
const RECENT_EXPENSES = 5;
const LOW_STOCK = 5;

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

type SalesDayRow = { _id: string; revenueMinor: number; costMinor: number; salesCount: number };
type ExpenseDayRow = { _id: string; expensesMinor: number };
type ProductTotalsRow = { _id: null; valueMinor: number; productCount: number };

/** Builds the dashboard numbers for one business. Every query is scoped to businessId. */
export async function getDashboardSummary(
  db: Db,
  businessId: ObjectId,
  currency: string,
  now: Date,
): Promise<DashboardSummary> {
  const { today, monthStart, from, days } = dashboardWindow(now);
  const dateRange = { $gte: from, $lte: today };

  const [salesByDay, expensesByDay, totals, lowStockCount, lowStockDocs, recentDocs, openOrders] =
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
