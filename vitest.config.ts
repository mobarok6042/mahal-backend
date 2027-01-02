import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // These are integration tests: each one starts a database, signs in, and makes a dozen HTTP
    // round trips. The default 5s is not a correctness bound for that, and a loaded machine trips
    // it at random, so give them room. A genuinely stuck test still fails, just later.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
