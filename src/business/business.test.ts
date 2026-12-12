import { MongoClient } from "mongodb";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createAuth } from "../auth/auth.js";
import type { MailMessage, Mailer } from "../auth/mailer.js";
import { loadEnv, type Env } from "../config/env.js";
import { ensureAuthIndexes } from "../db/mongo.js";
import { ensureBusinessIndexes } from "./business.js";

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
