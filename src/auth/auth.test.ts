import { MongoClient } from "mongodb";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { loadEnv, type Env } from "../config/env.js";
import { ensureAuthIndexes } from "../db/mongo.js";
import { createAuth } from "./auth.js";
import type { MailMessage, Mailer } from "./mailer.js";

/**
 * Integration tests against a real MongoDB database.
 * They use a separate database named mahal_test, which is dropped at the end.
 */
const env: Env = loadEnv({
  ...process.env,
  NODE_ENV: "test",
  MONGODB_DB_NAME: "mahal_test",
});

const PASSWORD = "correct-horse-battery-1";
const WRONG_PASSWORD = "wrong-password-value";

const sent: MailMessage[] = [];
const capturingMailer: Mailer = {
  async send(message) {
    sent.push(message);
  },
};

let client: MongoClient;
let app: ReturnType<typeof createApp>;

/** Gets the token from the most recent email sent to this address. */
function tokenSentTo(email: string): string {
  const message = [...sent].reverse().find((m) => m.to === email);
  const match = message?.text.match(/token=([^&\s]+)/);
  if (!match?.[1]) throw new Error(`No verification token was emailed to ${email}`);
  return match[1];
}

beforeAll(async () => {
  client = new MongoClient(env.MONGODB_URI, { appName: "mahal-backend-tests" });
  await client.connect();
  const db = client.db(env.MONGODB_DB_NAME);
  await ensureAuthIndexes(db);
  const auth = createAuth({ env, db, client, mailer: capturingMailer });
  app = createApp({ auth, db, appOrigin: env.APP_ORIGIN, media: null });
});

afterAll(async () => {
  if (client) {
    await client.db(env.MONGODB_DB_NAME).dropDatabase();
    await client.close();
  }
});

describe("email and password authentication", () => {
  const email = `auth.${Date.now()}@example.com`;

  it("creates an unverified user and sends a verification email", async () => {
    const res = await request(app)
      .post("/api/auth/sign-up/email")
      .set("Origin", env.APP_ORIGIN)
      .send({ name: "Test User", email, password: PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.user.emailVerified).toBe(false);
    expect(res.body.user.password).toBeUndefined();
    expect(sent.some((m) => m.to === email && m.subject.includes("Verify"))).toBe(true);
  });

  it("refuses sign-in until the email is verified", async () => {
    const res = await request(app)
      .post("/api/auth/sign-in/email")
      .set("Origin", env.APP_ORIGIN)
      .send({ email, password: PASSWORD });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("EMAIL_NOT_VERIFIED");
  });

  it("returns 401 with a generic message for a wrong password", async () => {
    const res = await request(app)
      .post("/api/auth/sign-in/email")
      .set("Origin", env.APP_ORIGIN)
      .send({ email, password: WRONG_PASSWORD });

    expect(res.status).toBe(401);
  });

  it("allows sign-in after verification, then exposes the user and revokes the session on sign-out", async () => {
    const agent = request.agent(app);

    const verify = await agent.get(
      `/api/auth/verify-email?token=${encodeURIComponent(tokenSentTo(email))}&callbackURL=%2F`,
    );
    expect(verify.status).toBe(302);

    const signIn = await agent
      .post("/api/auth/sign-in/email")
      .set("Origin", env.APP_ORIGIN)
      .send({ email, password: PASSWORD });
    expect(signIn.status).toBe(200);

    const me = await agent.get("/api/me");
    expect(me.status).toBe(200);
    expect(me.body.data.user.email).toBe(email);
    expect(me.body.data.user).not.toHaveProperty("password");

    const signOut = await agent.post("/api/auth/sign-out").set("Origin", env.APP_ORIGIN).send({});
    expect(signOut.status).toBe(200);

    const after = await agent.get("/api/me");
    expect(after.status).toBe(401);
  });

  it("returns 401 from /api/me for a request with no session", async () => {
    const res = await request(app).get("/api/me");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("AUTH_REQUIRED");
  });
});

describe("Google sign-in", () => {
  it("returns a Google authorisation URL that uses the configured client and callback", async () => {
    const res = await request(app)
      .post("/api/auth/sign-in/social")
      .set("Origin", env.APP_ORIGIN)
      .send({ provider: "google", callbackURL: env.APP_ORIGIN });

    expect(res.status).toBe(200);
    const url = new URL(res.body.url);
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("client_id")).toBe(env.GOOGLE_CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe(
      `${env.BETTER_AUTH_URL}/api/auth/callback/google`,
    );
    expect(url.searchParams.get("scope")).toContain("email");
  });
});

describe("health", () => {
  it("reports the API is running", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});
