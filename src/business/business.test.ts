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
import { ensureProductIndexes } from "./stock.js";
import type { ImageStorage } from "../media/images.js";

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
let auth: ReturnType<typeof createAuth>;

/** Fake photo storage: records uploads and can be made to fail. */
const uploads: { folder: string; dataUrl: string }[] = [];
let failUploads = false;
const fakeMedia: ImageStorage = {
  async uploadImage(dataUrl, folder) {
    if (failUploads) throw new Error("storage unavailable");
    uploads.push({ folder, dataUrl });
    return { url: `https://images.example.test/${uploads.length}.webp`, publicId: `test/${uploads.length}` };
  },
};

/** Signs up, verifies and signs in a fresh user. Returns an agent that carries the session cookie. */
async function signedInAgent(target: ReturnType<typeof createApp> = app) {
  const email = `biz.${Date.now()}.${Math.random().toString(36).slice(2)}@example.com`;
  const agent = request.agent(target);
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
  await Promise.all([ensureAuthIndexes(db), ensureBusinessIndexes(db), ensureProductIndexes(db)]);
  auth = createAuth({ env, db, client, mailer });
  app = createApp({ auth, db, appOrigin: env.APP_ORIGIN, media: fakeMedia });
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

describe("purchases", () => {
  const validPurchase = {
    name: "Basmati rice",
    quantity: "2.5",
    unit: "kgs",
    unitPrice: "12.50",
    date: "2026-12-10",
  };
  const PNG = "data:image/png;base64,iVBORw0KGgo=";

  it("requires a session and a business", async () => {
    const anonymous = await request(app).post("/api/business/purchases").send(validPurchase);
    expect(anonymous.status).toBe(401);

    const agent = await signedInAgent();
    const noBusiness = await agent.post("/api/business/purchases").send(validPurchase);
    expect(noBusiness.status).toBe(404);
    expect(noBusiness.body.error.code).toBe("BUSINESS_NOT_FOUND");
  });

  it("rejects invalid goods details and names the fields", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);

    const res = await agent.post("/api/business/purchases").send({
      name: "",
      quantity: "0",
      unit: "",
      unitPrice: "1.234",
      date: "2026-13-45",
      photo: "data:text/html;base64,AAAA",
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    expect(Object.keys(res.body.error.fields).sort()).toEqual(["date", "name", "photo", "quantity", "unit", "unitPrice"]);
  });

  it("keeps the unit and the product type in step", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);

    // A grain is weighed, so liters is not one of its units.
    const mismatch = await agent
      .post("/api/business/purchases")
      .send({ ...validPurchase, kind: "grain", unit: "liters" });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.fields.unit[0]).toBe("A grain is counted in kgs, tons.");

    await agent.post("/api/business/purchases").send({ ...validPurchase, kind: "grain", unit: "tons" }).expect(201);
    const goods = (await agent.get("/api/business/goods").expect(200)).body.data.goods;
    expect(goods[0]).toMatchObject({ name: "Basmati rice", unit: "kgs", leftMilli: 2_500_000 });
  });

  it("counts a box as the pieces it holds, and sells it either way", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    const byTheBox = {
      name: "Soap carton",
      kind: "package",
      quantity: "4",
      unit: "boxes",
      unitPrice: "300.00",
      date: validPurchase.date,
    };

    // A quantity in boxes means nothing until the box size is known.
    const noSize = await agent.post("/api/business/purchases").send(byTheBox);
    expect(noSize.status).toBe(400);
    expect(noSize.body.error.fields.piecesPerBox[0]).toBe("Enter how many pieces are in a box.");

    await agent.post("/api/business/purchases").send({ ...byTheBox, piecesPerBox: "50" }).expect(201);

    // 4 boxes of 50 are 200 pieces of stock, and the box size is kept for selling.
    const bought = (await agent.get("/api/business/goods").expect(200)).body.data.goods;
    expect(bought[0]).toMatchObject({ name: "Soap carton", unit: "pieces", leftMilli: 200_000, piecesPerBox: 50 });

    const sell = (quantity: string, unit: string) =>
      agent
        .post("/api/business/sales")
        .send({
          sellerName: "Karim",
          soldAt: new Date().toISOString(),
          items: [{ name: "Soap carton", quantity, unitPrice: "10.00", unit }],
        });

    await sell("1", "boxes").expect(201);
    await sell("1", "dozens").expect(201);
    await sell("8", "pieces").expect(201);

    // 200 pieces less one box of 50, a dozen and 8 pieces.
    const left = (await agent.get("/api/business/goods").expect(200)).body.data.goods;
    expect(left[0].leftMilli).toBe(130_000);

    // Only what is on hand can be sold, counted in whichever unit.
    const tooMany = await sell("3", "boxes");
    expect(tooMany.status).toBe(409);
    expect(tooMany.body.error.stock[0]).toMatchObject({
      reason: "insufficient",
      unit: "pieces",
      requestedMilli: 150_000,
      availableMilli: 130_000,
    });
  });

  it("refuses a sale by the box for a good that was never bought by the box", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    await agent
      .post("/api/business/purchases")
      .send({ name: "Eggs", kind: "package", quantity: "10", unit: "dozens", unitPrice: "60.00", date: validPurchase.date })
      .expect(201);

    const res = await agent
      .post("/api/business/sales")
      .send({
        sellerName: "Karim",
        soldAt: new Date().toISOString(),
        items: [{ name: "Eggs", quantity: "1", unit: "boxes", unitPrice: "100.00" }],
      });
    expect(res.status).toBe(409);
    expect(res.body.error.stock[0]).toMatchObject({ reason: "other_unit", keptIn: "pieces" });

    // The stock is untouched: 10 dozens are still 120 pieces.
    const goods = (await agent.get("/api/business/goods").expect(200)).body.data.goods;
    expect(goods[0].leftMilli).toBe(120_000);
  });

  it("rejects a photo over 500 KB", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    const res = await agent
      .post("/api/business/purchases")
      .send({ ...validPurchase, photo: `data:image/png;base64,${"A".repeat(700_001)}` });
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.error.fields)).toEqual(["photo"]);
  });

  it("records a purchase with integer amounts and lists it without the photo", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);

    const created = await agent
      .post("/api/business/purchases")
      .send({ ...validPurchase, photo: PNG })
      .expect(201);
    expect(created.body.data.purchase).toMatchObject({
      name: "Basmati rice",
      quantityMilli: 2500,
      unit: "kgs",
      unitPriceMinor: 1250,
      totalMinor: 3125,
      businessDate: "2026-12-10",
      hasPhoto: true,
    });

    const list = await agent.get("/api/business/purchases").expect(200);
    expect(list.body.data.purchases).toHaveLength(1);
    expect(list.body.data.purchases[0]).not.toHaveProperty("photo");
    expect(list.body.data.purchases[0].totalMinor).toBe(3125);
    expect(list.body.data.purchases[0].photoUrl).toBe(created.body.data.purchase.photoUrl);
    expect(list.body.data.purchases[0].photoUrl).toMatch(/^https:\/\/images\.example\.test\//);

    // The photo went to this business's own folder.
    const businessId = (await agent.get("/api/business")).body.data.business.id;
    expect(uploads.at(-1)?.folder).toBe(`mahal/${businessId}/purchases`);
  });

  it("saves nothing when the photo upload fails", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);

    failUploads = true;
    try {
      const res = await agent.post("/api/business/purchases").send({ ...validPurchase, photo: PNG });
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe("PHOTO_UPLOAD_FAILED");
    } finally {
      failUploads = false;
    }

    const list = await agent.get("/api/business/purchases").expect(200);
    expect(list.body.data.purchases).toHaveLength(0);
  });

  it("refuses a photo when storage is not configured, and still accepts purchases without one", async () => {
    const noStorage = createApp({ auth, db: client.db(env.MONGODB_DB_NAME), appOrigin: env.APP_ORIGIN, media: null });
    const agent = await signedInAgent(noStorage);
    await agent.post("/api/business").send(validBusiness).expect(201);

    const withPhoto = await agent.post("/api/business/purchases").send({ ...validPurchase, photo: PNG });
    expect(withPhoto.status).toBe(503);
    expect(withPhoto.body.error.code).toBe("PHOTO_STORAGE_UNAVAILABLE");

    await agent.post("/api/business/purchases").send(validPurchase).expect(201);
  });
});

describe("sales", () => {
  const saleBody = (overrides: Record<string, unknown> = {}) => ({
    customerName: "Rahim Uddin",
    customerPhone: "+880 1700-000000",
    sellerName: "Karim",
    soldAt: new Date().toISOString(),
    items: [
      { name: "Milk", quantity: "2", unit: "liters", unitPrice: "10.00" },
      { name: "Rice", quantity: "1.5", unit: "kgs", unitPrice: "3.25" },
    ],
    ...overrides,
  });

  /** Records a purchase, so the business has stock to sell. */
  async function buyStock(
    agent: Awaited<ReturnType<typeof signedInAgent>>,
    name: string,
    unit: string,
    quantity: string,
    unitPrice: string,
  ) {
    await agent
      .post("/api/business/purchases")
      .send({ name, quantity, unit, unitPrice, date: businessDateKey(new Date()) })
      .expect(201);
  }

  const milkSale = (quantity: string) =>
    saleBody({ items: [{ name: "Milk", quantity, unit: "liters", unitPrice: "10.00" }] });

  it("requires a session and a business", async () => {
    const anonymous = await request(app).post("/api/business/sales").send(saleBody());
    expect(anonymous.status).toBe(401);

    const agent = await signedInAgent();
    const noBusiness = await agent.post("/api/business/sales").send(saleBody());
    expect(noBusiness.status).toBe(404);
    expect(noBusiness.body.error.code).toBe("BUSINESS_NOT_FOUND");
  });

  it("rejects invalid sales and names the fields", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);

    const res = await agent.post("/api/business/sales").send({
      customerPhone: "call me",
      sellerName: "",
      soldAt: "tomorrow",
      items: [],
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    expect(Object.keys(res.body.error.fields).sort()).toEqual(["customerPhone", "items", "sellerName", "soldAt"]);

    const badLine = await agent.post("/api/business/sales").send(
      saleBody({ items: [{ name: "Milk", quantity: "0", unit: "liters", unitPrice: "1" }] }),
    );
    expect(badLine.status).toBe(400);
    expect(Object.keys(badLine.body.error.fields)).toEqual(["items"]);
  });

  it("refuses a sale dated in the future", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const res = await agent.post("/api/business/sales").send(saleBody({ soldAt: later }));
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.error.fields)).toEqual(["soldAt"]);
  });

  it("records sales with integer totals and sequential invoice numbers", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    await buyStock(agent, "Milk", "liters", "10", "5.00");
    await buyStock(agent, "Rice", "kgs", "5", "2.00");

    const first = await agent.post("/api/business/sales").send(saleBody()).expect(201);
    expect(first.body.data.sale).toMatchObject({
      invoiceNo: "INV-000001",
      customerName: "Rahim Uddin",
      customerPhone: "+880 1700-000000",
      sellerName: "Karim",
      totalMinor: 2488, // 2 x 10.00 + 1.5 x 3.25 = 24.88
    });
    expect(first.body.data.sale.items).toEqual([
      { name: "Milk", quantityMilli: 2000, unit: "liters", unitPriceMinor: 1000, lineTotalMinor: 2000 },
      { name: "Rice", quantityMilli: 1500, unit: "kgs", unitPriceMinor: 325, lineTotalMinor: 488 },
    ]);

    const walkIn = await agent
      .post("/api/business/sales")
      .send(saleBody({ customerName: "", customerPhone: "" }))
      .expect(201);
    expect(walkIn.body.data.sale).toMatchObject({
      invoiceNo: "INV-000002",
      customerName: "Walk-in customer",
      customerPhone: null,
    });
  });

  it("lists recent sales and includes them in the dashboard", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    await buyStock(agent, "Milk", "liters", "10", "5.00");
    await buyStock(agent, "Rice", "kgs", "5", "2.00");
    await agent.post("/api/business/sales").send(saleBody()).expect(201);
    await agent.post("/api/business/sales").send(saleBody()).expect(201);

    const list = await agent.get("/api/business/sales").expect(200);
    expect(list.body.data.sales.map((s: { invoiceNo: string }) => s.invoiceNo).sort()).toEqual([
      "INV-000001",
      "INV-000002",
    ]);
    expect(list.body.data.sales[0].items).toHaveLength(2);

    const dashboard = await agent.get("/api/business/dashboard").expect(200);
    expect(dashboard.body.data.summary.today).toEqual({ salesCount: 2, revenueMinor: 4976 });
  });

  it("refuses goods that are not in stock, names each shortfall and saves nothing", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    await buyStock(agent, "Milk", "liters", "3", "10.00");

    const res = await agent.post("/api/business/sales").send(
      saleBody({
        items: [
          { name: "Milk", quantity: "2", unit: "liters", unitPrice: "10.00" },
          { name: "Eggs", quantity: "3", unit: "pieces", unitPrice: "5.00" },
          { name: "Rice", quantity: "1", unit: "kgs", unitPrice: "3.25" },
        ],
      }),
    );
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("INSUFFICIENT_STOCK");
    expect(res.body.error.stock).toEqual([
      { name: "Eggs", unit: "pieces", requestedMilli: 3000, availableMilli: 0, reason: "not_in_stock" },
      { name: "Rice", unit: "kgs", requestedMilli: 1000, availableMilli: 0, reason: "not_in_stock" },
    ]);

    // Nothing was saved and no invoice number was used, so the next sale is INV-000001.
    const list = await agent.get("/api/business/sales").expect(200);
    expect(list.body.data.sales).toEqual([]);
    const ok = await agent.post("/api/business/sales").send(milkSale("3")).expect(201);
    expect(ok.body.data.sale.invoiceNo).toBe("INV-000001");
  });

  it("takes sold goods out of stock and refuses a sale that asks for more than is left", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    await buyStock(agent, "Milk", "liters", "3", "10.00");

    await agent.post("/api/business/sales").send(milkSale("2")).expect(201);

    const short = await agent.post("/api/business/sales").send(milkSale("2")).expect(409);
    expect(short.body.error.stock).toEqual([
      { name: "Milk", unit: "liters", requestedMilli: 2000, availableMilli: 1000, reason: "insufficient" },
    ]);

    // The refused sale took nothing, so the last litre can still be sold.
    await agent.post("/api/business/sales").send(milkSale("1")).expect(201);

    // Two lines for the same product are checked together, not one at a time.
    const twoLines = await agent
      .post("/api/business/sales")
      .send(
        saleBody({
          items: [
            { name: "Milk", quantity: "1", unit: "liters", unitPrice: "10.00" },
            { name: "Milk", quantity: "1", unit: "liters", unitPrice: "10.00" },
          ],
        }),
      )
      .expect(409);
    expect(twoLines.body.error.stock).toEqual([
      { name: "Milk", unit: "liters", requestedMilli: 2000, availableMilli: 0, reason: "insufficient" },
    ]);
  });

  it("records the cost of the goods sold at the average purchase cost", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    // 4 litres for 40.00 in total: an average cost of 10.00 a litre.
    await buyStock(agent, "Milk", "liters", "4", "10.00");

    const first = await agent.post("/api/business/sales").send(milkSale("1")).expect(201);
    const second = await agent.post("/api/business/sales").send(milkSale("2")).expect(201);

    const sales = client.db(env.MONGODB_DB_NAME).collection("sales");
    const firstSaved = await sales.findOne({ _id: new ObjectId(first.body.data.sale.id) });
    const secondSaved = await sales.findOne({ _id: new ObjectId(second.body.data.sale.id) });
    expect(firstSaved?.costMinor).toBe(1000); // 1 litre at 10.00
    expect(secondSaved?.costMinor).toBe(2000); // 2 litres from the 30.00 left, at 10.00 each
  });

  it("counts goods bought in tons against stock sold in kgs", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    // 2 tons for 2000.00 in total: stock is 2000 kgs, worth 2000.00.
    await buyStock(agent, "Rice", "tons", "2", "1000.00");

    const kgSale = (quantity: string, unit: string) =>
      saleBody({ items: [{ name: "Rice", quantity, unit, unitPrice: "3.00" }] });
    const first = await agent.post("/api/business/sales").send(kgSale("500", "kgs")).expect(201);
    await agent.post("/api/business/sales").send(kgSale("1.5", "tons")).expect(201); // 1500 kgs: exactly what is left

    // The first sale of 500 kgs cost 500.00 (a quarter of the 2000.00 stock).
    const saved = await client
      .db(env.MONGODB_DB_NAME)
      .collection("sales")
      .findOne({ _id: new ObjectId(first.body.data.sale.id) });
    expect(saved?.costMinor).toBe(50000);

    const short = await agent.post("/api/business/sales").send(kgSale("1", "kgs")).expect(409);
    expect(short.body.error.stock).toEqual([
      { name: "Rice", unit: "kgs", requestedMilli: 1000, availableMilli: 0, reason: "insufficient" },
    ]);
  });

  it("sells goods bought in dozens by the piece", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    // 2 dozen for 120.00 in total: 24 pieces at 5.00 each.
    await buyStock(agent, "Eggs", "dozens", "2", "60.00");

    const pieces = (quantity: string) =>
      saleBody({ items: [{ name: "Eggs", quantity, unit: "pieces", unitPrice: "1.00" }] });
    const dozen = (quantity: string) =>
      saleBody({ items: [{ name: "Eggs", quantity, unit: "dozens", unitPrice: "60.00" }] });

    const five = await agent.post("/api/business/sales").send(pieces("5")).expect(201);
    const oneDozen = await agent.post("/api/business/sales").send(dozen("1")).expect(201);
    // 24 - 5 - 12 = 7 pieces left.
    const sales = client.db(env.MONGODB_DB_NAME).collection("sales");
    expect((await sales.findOne({ _id: new ObjectId(five.body.data.sale.id) }))?.costMinor).toBe(2500);
    expect((await sales.findOne({ _id: new ObjectId(oneDozen.body.data.sale.id) }))?.costMinor).toBe(6000);

    const short = await agent.post("/api/business/sales").send(pieces("8")).expect(409);
    expect(short.body.error.stock).toEqual([
      { name: "Eggs", unit: "pieces", requestedMilli: 8000, availableMilli: 7000, reason: "insufficient" },
    ]);
  });

  it("says when a product is kept in another kind of unit, and refuses units outside the list", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    await buyStock(agent, "Rice", "kgs", "5", "2.00");

    const litres = await agent
      .post("/api/business/sales")
      .send(saleBody({ items: [{ name: "Rice", quantity: "1", unit: "liters", unitPrice: "2.00" }] }))
      .expect(409);
    expect(litres.body.error.stock).toEqual([
      { name: "Rice", unit: "liters", requestedMilli: 1000, availableMilli: 0, reason: "other_unit", keptIn: "kgs" },
    ]);

    const oldUnit = await agent
      .post("/api/business/sales")
      .send(saleBody({ items: [{ name: "Rice", quantity: "1", unit: "L", unitPrice: "2.00" }] }))
      .expect(400);
    expect(Object.keys(oldUnit.body.error.fields)).toEqual(["items"]);
  });
});

describe("expenses", () => {
  const expenseBody = (overrides: Record<string, unknown> = {}) => ({
    title: "Shop rent",
    category: "rent",
    amount: "250.00",
    date: businessDateKey(new Date()),
    note: "",
    ...overrides,
  });

  it("requires a session and a business", async () => {
    const anonymous = await request(app).post("/api/business/expenses").send(expenseBody());
    expect(anonymous.status).toBe(401);

    const agent = await signedInAgent();
    const noBusiness = await agent.post("/api/business/expenses").send(expenseBody());
    expect(noBusiness.status).toBe(404);
  });

  it("rejects invalid expenses and names the fields", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);

    const res = await agent
      .post("/api/business/expenses")
      .send(expenseBody({ title: "", category: "snacks", amount: "0", date: "not-a-date" }))
      .expect(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    expect(Object.keys(res.body.error.fields).sort()).toEqual(["amount", "category", "date", "title"]);
  });

  it("records expenses in cents, lists them, and counts them on the dashboard", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);

    const rent = await agent.post("/api/business/expenses").send(expenseBody()).expect(201);
    expect(rent.body.data.expense).toMatchObject({
      title: "Shop rent",
      category: "rent",
      amountMinor: 25000,
      businessDate: businessDateKey(new Date()),
      note: null,
    });
    await agent
      .post("/api/business/expenses")
      .send(expenseBody({ title: "Electricity", category: "utilities", amount: "12.50", note: "March bill" }))
      .expect(201);

    const list = await agent.get("/api/business/expenses").expect(200);
    expect(list.body.data.expenses).toHaveLength(2);

    const dashboard = await agent.get("/api/business/dashboard").expect(200);
    const summary = dashboard.body.data.summary;
    expect(summary.month.expensesMinor).toBe(26250);
    expect(summary.month.netProfitEstimateMinor).toBe(summary.month.grossProfitMinor - 26250);
    expect(summary.recentExpenses.map((e: { title: string }) => e.title)).toEqual(["Electricity", "Shop rent"]);
  });
});

describe("goods", () => {
  it("lists every good with its latest buying date, price and photo, and bought and left quantities", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    const today = businessDateKey(new Date());

    await agent
      .post("/api/business/purchases")
      .send({ name: "Milk", quantity: "10", unit: "liters", unitPrice: "5.00", date: today })
      .expect(201);
    await agent
      .post("/api/business/purchases")
      .send({
        name: "Milk",
        quantity: "2",
        unit: "liters",
        unitPrice: "6.00",
        date: today,
        photo: "data:image/png;base64,iVBORw0KGgo=",
      })
      .expect(201);
    await agent
      .post("/api/business/purchases")
      .send({ name: "Rice", quantity: "2", unit: "tons", unitPrice: "1000.00", date: "2026-01-02" })
      .expect(201);

    const sell = (name: string, quantity: string, unit: string, unitPrice: string) =>
      agent
        .post("/api/business/sales")
        .send({
          sellerName: "Karim",
          soldAt: new Date().toISOString(),
          items: [{ name, quantity, unit, unitPrice }],
        })
        .expect(201);
    await sell("Milk", "3", "liters", "9.00");
    await sell("Rice", "500", "kgs", "3.00");

    const res = await agent.get("/api/business/goods").expect(200);
    const goods = res.body.data.goods;
    expect(goods.map((g: { name: string }) => g.name)).toEqual(["Milk", "Rice"]);
    expect(goods[0]).toMatchObject({
      name: "Milk",
      unit: "liters",
      boughtMilli: 12000,
      leftMilli: 9000,
      lastBoughtOn: today,
      lastUnitPriceMinor: 600,
      lastPurchaseUnit: "liters",
    });
    expect(goods[0].photoUrl).toMatch(/^https:\/\/images\.example\.test\//);
    expect(goods[1]).toMatchObject({
      name: "Rice",
      unit: "kgs",
      boughtMilli: 2000000, // 2 tons
      leftMilli: 1500000, // 500 kgs sold
      lastBoughtOn: "2026-01-02",
      lastUnitPriceMinor: 100000,
      lastPurchaseUnit: "tons",
      photoUrl: null,
    });
  });
});

describe("removing a good", () => {
  it("takes it off the list, keeps the history, and brings it back when it is bought again", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    const today = businessDateKey(new Date());
    const buy = (name: string, quantity: string, unit: string, unitPrice: string) =>
      agent.post("/api/business/purchases").send({ name, quantity, unit, unitPrice, date: today }).expect(201);

    await buy("Milk", "10", "liters", "5.00");
    await buy("Rice", "100", "kgs", "2.00");

    const removed = await agent.delete("/api/business/goods/rice:kgs").expect(200);
    expect(removed.body.data.removed).toBe("rice:kgs");

    // Gone from the goods list, and its stock no longer counts towards the stock value.
    const goods = (await agent.get("/api/business/goods").expect(200)).body.data.goods;
    expect(goods.map((g: { name: string }) => g.name)).toEqual(["Milk"]);
    const summary = (await agent.get("/api/business/dashboard").expect(200)).body.data.summary;
    expect(summary.stock.productCount).toBe(1);
    expect(summary.stock.valueMinor).toBe(5000);

    // The purchase itself is untouched, so the month's spending still shows it.
    const purchases = (await agent.get("/api/business/purchases").expect(200)).body.data.purchases;
    expect(purchases).toHaveLength(2);

    // It cannot be sold while it is off the list.
    const sale = await agent
      .post("/api/business/sales")
      .send({
        sellerName: "Karim",
        soldAt: new Date().toISOString(),
        items: [{ name: "Rice", quantity: "1", unit: "kgs", unitPrice: "3.00" }],
      });
    expect(sale.status).toBe(409);

    // Buying it again puts it back, starting from the new batch.
    await buy("Rice", "20", "kgs", "2.50");
    const back = (await agent.get("/api/business/goods").expect(200)).body.data.goods;
    expect(back.map((g: { name: string; leftMilli: number }) => [g.name, g.leftMilli])).toEqual([
      ["Milk", 10000],
      ["Rice", 20000],
    ]);
  });

  it("needs a session, a business and a good that exists", async () => {
    const anonymous = await request(app).delete("/api/business/goods/rice:kgs");
    expect(anonymous.status).toBe(401);

    const agent = await signedInAgent();
    expect((await agent.delete("/api/business/goods/rice:kgs")).status).toBe(404);

    await agent.post("/api/business").send(validBusiness).expect(201);
    const missing = await agent.delete("/api/business/goods/rice:kgs");
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("GOOD_NOT_FOUND");
  });
});

describe("the low stock alert", () => {
  it("warns before a good runs out, using a level taken from the last delivery", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    const today = businessDateKey(new Date());
    const sell = (quantity: string) =>
      agent
        .post("/api/business/sales")
        .send({
          sellerName: "Karim",
          soldAt: new Date().toISOString(),
          items: [{ name: "Rice", quantity, unit: "kgs", unitPrice: "3.00" }],
        })
        .expect(201);
    const summary = async () => (await agent.get("/api/business/dashboard").expect(200)).body.data.summary;

    await agent
      .post("/api/business/purchases")
      .send({ name: "Rice", quantity: "100", unit: "kgs", unitPrice: "2.00", date: today })
      .expect(201);

    // A fifth of the delivery, until the owner says otherwise.
    const goods = (await agent.get("/api/business/goods").expect(200)).body.data.goods;
    expect(goods[0]).toMatchObject({ name: "Rice", reorderLevelMilli: 20000, reorderLevelSetByOwner: false });
    expect((await summary()).stock.lowStockCount).toBe(0);

    await sell("85");
    const low = await summary();
    expect(low.stock.lowStockCount).toBe(1);
    expect(low.lowStock[0]).toMatchObject({
      name: "Rice",
      unit: "kgs",
      qtyMilli: 15000,
      reorderLevelMilli: 20000,
    });

    // Once it has finished it is out of stock, which is its own alert, so it stops counting as low.
    await sell("15");
    const empty = await summary();
    expect(empty.stock.lowStockCount).toBe(0);
    expect(empty.lowStock).toEqual([]);
  });

  it("keeps the level the owner sets, and turns the alert off at zero", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    const today = businessDateKey(new Date());
    const buy = (quantity: string) =>
      agent
        .post("/api/business/purchases")
        .send({ name: "Milk", quantity, unit: "liters", unitPrice: "5.00", date: today })
        .expect(201);
    const summary = async () => (await agent.get("/api/business/dashboard").expect(200)).body.data.summary;

    await buy("10");
    const set = await agent.put("/api/business/goods/milk:liters/alert").send({ level: "4" }).expect(200);
    expect(set.body.data.good).toMatchObject({ reorderLevelMilli: 4000, reorderLevelSetByOwner: true });

    // A bigger delivery would have raised the automatic level, but the owner's choice stands.
    await buy("50");
    const goods = (await agent.get("/api/business/goods").expect(200)).body.data.goods;
    expect(goods[0]).toMatchObject({ leftMilli: 60000, reorderLevelMilli: 4000, reorderLevelSetByOwner: true });
    expect((await summary()).stock.lowStockCount).toBe(0);

    await agent
      .post("/api/business/sales")
      .send({
        sellerName: "Karim",
        soldAt: new Date().toISOString(),
        items: [{ name: "Milk", quantity: "57", unit: "liters", unitPrice: "9.00" }],
      })
      .expect(201);
    expect((await summary()).stock.lowStockCount).toBe(1);

    await agent.put("/api/business/goods/milk:liters/alert").send({ level: "0" }).expect(200);
    expect((await summary()).stock.lowStockCount).toBe(0);
  });

  it("needs a session, a business, a good that exists and a sensible level", async () => {
    const anonymous = await request(app).put("/api/business/goods/rice:kgs/alert").send({ level: "5" });
    expect(anonymous.status).toBe(401);

    const agent = await signedInAgent();
    expect((await agent.put("/api/business/goods/rice:kgs/alert").send({ level: "5" })).status).toBe(404);

    await agent.post("/api/business").send(validBusiness).expect(201);
    const missing = await agent.put("/api/business/goods/rice:kgs/alert").send({ level: "5" });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("GOOD_NOT_FOUND");

    await agent
      .post("/api/business/purchases")
      .send({ name: "Rice", quantity: "100", unit: "kgs", unitPrice: "2.00", date: businessDateKey(new Date()) })
      .expect(201);
    const bad = await agent.put("/api/business/goods/rice:kgs/alert").send({ level: "a lot" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields.level[0]).toBe("Enter a quantity, up to 3 decimal places.");
  });
});

describe("the product sales mix", () => {
  it("gives each product's share of the month, adding units up and folding the rest into Other", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    const today = businessDateKey(new Date());
    const buy = (name: string, quantity: string, unit: string, unitPrice: string, extra = {}) =>
      agent
        .post("/api/business/purchases")
        .send({ name, quantity, unit, unitPrice, date: today, ...extra })
        .expect(201);
    const sell = (items: { name: string; quantity: string; unit: string; unitPrice: string }[]) =>
      agent
        .post("/api/business/sales")
        .send({ sellerName: "Karim", soldAt: new Date().toISOString(), items })
        .expect(201);

    await buy("Rice", "2", "tons", "1000.00");
    await buy("Eggs", "20", "dozens", "60.00");

    // Rice earns 3,000; Eggs earns 1,000 across two units that meet in pieces.
    await sell([{ name: "Rice", quantity: "1000", unit: "kgs", unitPrice: "3.00" }]);
    await sell([
      { name: "Eggs", quantity: "5", unit: "dozens", unitPrice: "100.00" },
      { name: "Eggs", quantity: "50", unit: "pieces", unitPrice: "10.00" },
    ]);

    const mix = (await agent.get("/api/business/dashboard").expect(200)).body.data.summary.productMix;
    expect(mix).toEqual([
      { name: "Rice", revenueMinor: 300000, quantityMilli: 1000000, unit: "kgs" },
      { name: "Eggs", revenueMinor: 100000, quantityMilli: 110000, unit: "pieces" },
    ]);

    // The shares are worked out from the same revenue the month is counted on.
    const summary = (await agent.get("/api/business/dashboard").expect(200)).body.data.summary;
    expect(mix.reduce((sum: number, row: { revenueMinor: number }) => sum + row.revenueMinor, 0)).toBe(
      summary.month.revenueMinor,
    );
  });

  it("counts a sale by the box in pieces, and is empty before anything is sold", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    const today = businessDateKey(new Date());

    expect((await agent.get("/api/business/dashboard").expect(200)).body.data.summary.productMix).toEqual([]);

    await agent
      .post("/api/business/purchases")
      .send({ name: "Soap", quantity: "4", unit: "boxes", piecesPerBox: "50", unitPrice: "300.00", date: today })
      .expect(201);
    await agent
      .post("/api/business/sales")
      .send({
        sellerName: "Karim",
        soldAt: new Date().toISOString(),
        items: [{ name: "Soap", quantity: "2", unit: "boxes", unitPrice: "400.00" }],
      })
      .expect(201);

    const mix = (await agent.get("/api/business/dashboard").expect(200)).body.data.summary.productMix;
    expect(mix).toEqual([{ name: "Soap", revenueMinor: 80000, quantityMilli: 100000, unit: "pieces" }]);
  });
});

describe("sales report", () => {
  it("gives every sale of a day, with the day added up", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);
    const today = businessDateKey(new Date());

    await agent
      .post("/api/business/purchases")
      .send({ name: "Milk", quantity: "20", unit: "liters", unitPrice: "5.00", date: today })
      .expect(201);

    const sell = (customerName: string, quantity: string) =>
      agent
        .post("/api/business/sales")
        .send({
          customerName,
          sellerName: "Karim",
          soldAt: new Date().toISOString(),
          vatPercent: "10",
          items: [{ name: "Milk", quantity, unit: "liters", unitPrice: "10.00" }],
        })
        .expect(201);
    await sell("Rahim Uddin", "2");
    await sell("Nadia Islam", "3");

    const res = await agent.get(`/api/business/sales/report?date=${today}`).expect(200);
    const report = res.body.data.report;
    expect(report.date).toBe(today);
    expect(report.sales.map((sale: { customerName: string }) => sale.customerName)).toEqual([
      "Rahim Uddin",
      "Nadia Islam",
    ]);
    expect(report.sales[0].items).toEqual([
      { name: "Milk", quantityMilli: 2000, unit: "liters", unitPriceMinor: 1000, lineTotalMinor: 2000 },
    ]);
    expect(report.sales[0].customerPhone).toBeNull();
    expect(report.totals).toEqual({
      salesCount: 2,
      productCount: 2,
      subtotalMinor: 5000, // 20.00 + 30.00
      vatMinor: 500, // 10% of each
      totalMinor: 5500,
      costMinor: 2500, // 5 litres at 5.00
      grossProfitMinor: 2500,
    });
  });

  it("gives an empty report for a day with no sales, and refuses a bad date", async () => {
    const agent = await signedInAgent();
    await agent.post("/api/business").send(validBusiness).expect(201);

    const empty = await agent.get("/api/business/sales/report?date=2026-03-04").expect(200);
    expect(empty.body.data.report.sales).toEqual([]);
    expect(empty.body.data.report.totals.salesCount).toBe(0);

    const bad = await agent.get("/api/business/sales/report?date=04-03-2026").expect(400);
    expect(bad.body.error.fields.date[0]).toBe("Enter a date as YYYY-MM-DD.");
  });
});
