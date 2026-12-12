import { describe, expect, it } from "vitest";
import { loadEnv } from "./env.js";

const valid = {
  APP_ORIGIN: "http://localhost:3000",
  BETTER_AUTH_URL: "http://localhost:4000",
  BETTER_AUTH_SECRET: "x".repeat(32),
  MONGODB_URI: "mongodb+srv://user:pass@cluster.example.net/?retryWrites=true",
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
};

describe("loadEnv", () => {
  it("accepts a complete configuration and applies defaults", () => {
    const env = loadEnv(valid);
    expect(env.PORT).toBe(4000);
    expect(env.MONGODB_DB_NAME).toBe("mahal");
    expect(env.NODE_ENV).toBe("development");
  });

  it("rejects a short auth secret", () => {
    expect(() => loadEnv({ ...valid, BETTER_AUTH_SECRET: "too-short" })).toThrow(
      /BETTER_AUTH_SECRET/,
    );
  });

  it("names the missing variable without printing any secret value", () => {
    const { GOOGLE_CLIENT_SECRET: _omit, ...withoutSecret } = valid;
    let message = "";
    try {
      loadEnv(withoutSecret);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("GOOGLE_CLIENT_SECRET");
    expect(message).not.toContain(valid.BETTER_AUTH_SECRET);
    expect(message).not.toContain(valid.MONGODB_URI);
  });

  it("rejects a MongoDB URI that is not a connection string", () => {
    expect(() => loadEnv({ ...valid, MONGODB_URI: "postgres://example" })).toThrow(
      /MONGODB_URI/,
    );
  });
});
