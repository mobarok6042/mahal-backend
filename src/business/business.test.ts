import { MongoClient, ObjectId } from "mongodb";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createAuth } from "../auth/auth.js";
import type { MailMessage, Mailer } from "../auth/mailer.js";
import { loadEnv, type Env } from "../config/env.js";
import { ensureAuthIndexes } from "../db/mongo.js";
import { ensureBusinessIndexes } from "./business.js";
import { businessDateKey } from "./dashboard.js";

/** Integration tests against a real MongoDB database (mahal_test_business, dropped afterwards). */
const env: Env = loadEnv({
  ...process.env,
  NODE_ENV: "test",
  MONGODB_DB_NAME: "mahal_test_business",
});

const PASSWORD = "correct-horse-battery-1";
const sent: MailMessage[] = [];
const mailer: Mailer = {
  async send(message) {
    sent.push(message);
  },
};

let client: MongoClient;
let app: ReturnType<typeof createApp>;

/** Signs up, verifies and signs in a fresh user. Returns an agent that carries the session cookie. */
async function signedInAgent() {
  const email = `biz.${Date.now()}.${Math.random().toString(36).slice(2)}@example.com`;
  const agent = request.agent(app);
  await agent
    .post("/api/auth/sign-up/email")
    .set("Origin", env.APP_ORIGIN)
    .send({ name: "Shop Owner", email, password: PASSWORD })
    .expect(200);
  const token = [...sent].reverse().find((m) => m.to === email)?.text.match(/token=([^&\s]+)/)?.[1];
  if (!token) throw new Error("No verification email");
  await agent.get(`/api/auth/verify-email?token=${encodeURIComponent(token)}&callbackURL=%2F`);
  await agent
    .post("/api/auth/sign-in/email")
    .set("Origin", env.APP_ORIGIN)
    .send({ email, password: PASSWORD })
    .expect(200);
  return agent;
}

const validBusiness = {
  name: "Rahim Store",
  type: "grocery",
  currency: "BDT",
  phone: "+8801700000000",
  address: "",
};

beforeAll(async () => {
  client = new MongoClient(env.MONGODB_URI, { appName: "mahal-backend-tests" });
  await client.connect();
  const db = client.db(env.MONGODB_DB_NAME);
  await Promise.all([ensureAuthIndexes(db), ensureBusinessIndexes(db)]);
  const auth = createAuth({ env, db, client, mailer });
  app = createApp({ auth, db, appOrigin: env.APP_ORIGIN });
});

afterAll(async () => {
  if (client) {
    await client.db(env.MONGODB_DB_NAME).dropDatabase();
    await client.close();
  }
});

describe("business", () => {
  it("requires a session", async () => {
    const res = await request(app).get("/api/business");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("AUTH_REQUIRED");
    const create = await request(app).post("/api/business").send(validBusiness);
    expect(create.status).toBe(401);
  });

  it("returns null before a business exists, then creates exactly one", async () => {
    const agent = await signedInAgent();

    const empty = await agent.get("/api/business");
    expect(empty.status).toBe(200);
    expect(empty.body.data.business).toBeNull();

    const created = await agent.post("/api/business").send(validBusiness);
    expect(created.status).toBe(201);
    expect(created.body.data.business).toMatchObject({
      name: "Rahim Store",
      type: "grocery",
      currency: "BDT",
      phone: "+8801700000000",
      address: null,
    });
    expect(created.body.data.business).not.toHaveProperty("ownerId");

    const fetched = await agent.get("/api/business");
    expect(fetched.body.data.business.id).toBe(created.body.data.business.id);

    const again = await agent.post("/api/business").send({ ...validBusiness, name: "Second" });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("BUSINESS_EXISTS");
  });

  it("keeps each user's business separate", async () => {
    const other = await signedInAgent();
    const res = await other.get("/api/business");
    expect(res.body.data.business).toBeNull();
  });

  it("rejects invalid input and names the fields", async () => {
    const agent = await signedInAgent();
    const res = await agent.post("/api/business").send({ name: "A", type: "casino", currency: "BTC" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    expect(Object.keys(res.body.error.fields).sort()).toEqual(["currency", "name", "type"]);
  });
});

describe("dashboard", () => {
  it("requires a session and a business", async () => {
    const anonymous = await request(app).get("/api/business/dashboard");
    expect(anonymous.status).toBe(401);

    const agent = await signedInAgent();
    const noBusiness = await agent.get("/api/business/dashboard");
    expect(noBusiness.status).toBe(404);
    expect(noBusiness.body.error.code).toBe("BUSINESS_NOT_FOUND");
  });

  it("reports zeros for a new business, then figures from its own records only", async () => {
    const agent = await signedInAgent();
    const created = await agent.post("/api/business").send(validBusiness).expect(201);
    const businessId = new ObjectId(created.body.data.business.id);

    const empty = await agent.get("/api/business/dashboard").expect(200);
    expect(empty.body.data.summary.today).toEqual({ salesCount: 0, revenueMinor: 0 });
    expect(empty.body.data.summary.revenueByDay).toHaveLength(7);
    expect(empty.body.data.summary.recentSales).toEqual([]);

    const db = client.db(env.MONGODB_DB_NAME);
    const now = new Date();
    const todayKey = businessDateKey(now);
    const yesterday = new Date(now.getTime() - 86_400_000);
    const yesterdayKey = businessDateKey(yesterday);
    const longAgo = new Date(now.getTime() - 40 * 86_400_000);
    const otherBusinessId = new ObjectId();

    await db.collection("sales").insertMany([
      { businessId, invoiceNo: "INV-1", status: "completed", businessDate: todayKey, customerName: "Walk-in", totalMinor: 1500, costMinor: 900, createdAt: now },
      { businessId, invoiceNo: "INV-2", status: "completed", businessDate: yesterdayKey, totalMinor: 2000, costMinor: 1200, createdAt: yesterday },
      { businessId, invoiceNo: "INV-VOID", status: "voided", businessDate: todayKey, totalMinor: 9999, costMinor: 1, createdAt: now },
      { businessId, invoiceNo: "INV-OLD", status: "completed", businessDate: businessDateKey(longAgo), totalMinor: 5000, costMinor: 1, createdAt: longAgo },
      { businessId: otherBusinessId, invoiceNo: "OTHER", status: "completed", businessDate: todayKey, totalMinor: 70000, costMinor: 1, createdAt: now },
    ]);
    await db.collection("expenses").insertOne({ businessId, businessDate: todayKey, amountMinor: 300 });
    await db.collection("products").insertMany([
      { businessId, name: "Rice", unit: "kg", active: true, stockQtyMilli: 2000, reorderLevelMilli: 5000, stockValueMinor: 800 },
      { businessId, name: "Eggs", unit: "pcs", active: true, stockQtyMilli: 10000, reorderLevelMilli: 1000, stockValueMinor: 3000 },
      { businessId, name: "Retired", unit: "pcs", active: false, stockQtyMilli: 0, reorderLevelMilli: 5000, stockValueMinor: 500 },
    ]);
    await db.collection("purchase_orders").insertMany([
      { businessId, status: "open" },
      { businessId, status: "received" },
    ]);

    const res = await agent.get("/api/business/dashboard").expect(200);
    const s = res.body.data.summary;
    // Yesterday only counts toward the month when it falls in the same calendar month.
    const yesterdayInMonth = yesterdayKey.startsWith(todayKey.slice(0, 7));

    expect(s.currency).toBe("BDT");
    expect(s.today).toEqual({ salesCount: 1, revenueMinor: 1500 });
    expect(s.month.revenueMinor).toBe(1500 + (yesterdayInMonth ? 2000 : 0));
    expect(s.month.costMinor).toBe(900 + (yesterdayInMonth ? 1200 : 0));
    expect(s.month.grossProfitMinor).toBe(s.month.revenueMinor - s.month.costMinor);
    expect(s.month.expensesMinor).toBe(300);
    expect(s.month.netProfitEstimateMinor).toBe(s.month.grossProfitMinor - 300);
    expect(s.month.salesCount).toBe(yesterdayInMonth ? 2 : 1);

    expect(s.revenueByDay).toHaveLength(7);
    expect(s.revenueByDay.at(-1)).toEqual({ date: todayKey, revenueMinor: 1500 });
    expect(s.revenueByDay.at(-2)).toEqual({ date: yesterdayKey, revenueMinor: 2000 });

    expect(s.stock).toEqual({ valueMinor: 3800, productCount: 2, lowStockCount: 1 });
    expect(s.lowStock).toHaveLength(1);
    expect(s.lowStock[0]).toMatchObject({ name: "Rice", unit: "kg", qtyMilli: 2000, reorderLevelMilli: 5000 });

    expect(s.purchases).toEqual({ openOrders: 1 });
    // Latest completed sales first. The voided and other-tenant sales are excluded; INV-OLD is a real completed sale, just older.
    expect(s.recentSales.map((sale: { invoiceNo: string }) => sale.invoiceNo)).toEqual(["INV-1", "INV-2", "INV-OLD"]);
    expect(s.recentSales[0]).not.toHaveProperty("costMinor");
  });

  it("keeps another user's dashboard separate", async () => {
    const other = await signedInAgent();
    await other.post("/api/business").send({ ...validBusiness, name: "Other Shop" }).expect(201);
    const res = await other.get("/api/business/dashboard").expect(200);
    expect(res.body.data.summary.today.revenueMinor).toBe(0);
    expect(res.body.data.summary.recentSales).toEqual([]);
  });
});
