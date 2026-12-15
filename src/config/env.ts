import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),

  APP_ORIGIN: z.url(),
  BETTER_AUTH_URL: z.url(),
  BETTER_AUTH_SECRET: z
    .string()
    .min(32, "BETTER_AUTH_SECRET must be at least 32 characters"),

  MONGODB_URI: z.string().startsWith("mongodb", "MONGODB_URI must be a MongoDB connection string"),
  MONGODB_DB_NAME: z.string().min(1).default("mahal"),

  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),

  // Temporary: lets production write emails to the log until a provider is chosen (PRD Q-17).
  ALLOW_CONSOLE_MAILER: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),

  // Photo storage. Optional: without these, photo uploads are refused. All three or none.
  CLOUDINARY_CLOUD_NAME: z.string().min(1).optional(),
  CLOUDINARY_API_KEY: z.string().min(1).optional(),
  CLOUDINARY_API_SECRET: z.string().min(1).optional(),
}).superRefine((env, ctx) => {
  const cloudinaryVars = ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"] as const;
  const missing = cloudinaryVars.filter((name) => !env[name]);
  if (missing.length > 0 && missing.length < cloudinaryVars.length) {
    ctx.addIssue({
      code: "custom",
      path: missing,
      message: "Set all three Cloudinary variables, or none of them.",
    });
  }
});

export type Env = z.infer<typeof envSchema>;

/**
 * Validates environment variables once at startup.
 * Error messages name the variable but never print its value, so secrets stay out of logs.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return parsed.data;
}
