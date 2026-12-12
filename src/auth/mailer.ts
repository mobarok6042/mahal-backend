import type { Env } from "../config/env.js";

export type MailMessage = {
  to: string;
  subject: string;
  text: string;
};

export type Mailer = {
  send(message: MailMessage): Promise<void>;
};

/**
 * Development mailer: writes the message to the server log.
 * Links in these messages are single-use tokens, so this is for local testing only.
 */
export function createConsoleMailer(): Mailer {
  return {
    async send(message) {
      console.info(
        `[mail:dev] to=${message.to} subject="${message.subject}"\n${message.text}\n`,
      );
    },
  };
}

/**
 * Chooses the mailer for the environment.
 * Production needs a real email provider, which is chosen in Phase 6 (Q-17).
 * Until then the server refuses to start in production rather than silently dropping emails,
 * unless ALLOW_CONSOLE_MAILER=true opts in to logging them.
 */
export function createMailer(env: Env): Mailer {
  if (env.NODE_ENV === "production" && !env.ALLOW_CONSOLE_MAILER) {
    throw new Error("No email provider is configured for production yet (see PRD Q-17).");
  }
  return createConsoleMailer();
}
