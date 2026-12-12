import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import type { Db, MongoClient } from "mongodb";
import type { Env } from "../config/env.js";
import type { Mailer } from "./mailer.js";

export type AuthDependencies = {
  env: Env;
  db: Db;
  client: MongoClient;
  mailer: Mailer;
};

const ONE_HOUR = 60 * 60;
const ONE_DAY = 24 * ONE_HOUR;

/**
 * Authentication: email and password, plus Google sign-in.
 * Users, sessions, linked accounts and tokens are stored in MongoDB.
 */
export function createAuth({ env, db, client, mailer }: AuthDependencies) {
  return betterAuth({
    appName: "Mahal",
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: [env.APP_ORIGIN],

    database: mongodbAdapter(db, { client }),

    emailAndPassword: {
      enabled: true,
      // PRD FR-AUTH-01: unverified users cannot reach business data.
      requireEmailVerification: true,
      minPasswordLength: 10,
      resetPasswordTokenExpiresIn: ONE_HOUR,
      sendResetPassword: async ({ user, url }) => {
        await mailer.send({
          to: user.email,
          subject: "Reset your Mahal password",
          text: `Reset your password using this link:\n${url}\n\nIf you did not ask for this, you can ignore this email.`,
        });
      },
    },

    emailVerification: {
      sendOnSignUp: true,
      expiresIn: ONE_DAY,
      sendVerificationEmail: async ({ user, url }) => {
        await mailer.send({
          to: user.email,
          subject: "Verify your Mahal email",
          text: `Verify your email address using this link:\n${url}`,
        });
      },
    },

    socialProviders: {
      google: {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
      },
    },

    session: {
      // Matches the 30-day refresh lifetime in the design (ADR-004).
      expiresIn: 30 * 24 * ONE_HOUR,
      updateAge: ONE_DAY,
    },

    advanced: {
      useSecureCookies: env.NODE_ENV === "production",
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
