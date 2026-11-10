import { Injectable, Logger } from "@nestjs/common";

export type Channel = "telegram" | "max";

export interface SendCodeInput {
  tenantSlug: string;
  tenantName: string;
  channel: Channel;
  providerUserId: string;
  code: string;
  pointsRequested: number;
  ttlSeconds: number;
}

export interface VerificationSender {
  readonly channel: Channel;
  send(input: SendCodeInput): Promise<void>;
}

export const VERIFICATION_SENDERS = Symbol("VERIFICATION_SENDERS");
export type SenderRegistry = Record<Channel, VerificationSender>;

function envToken(prefix: string, slug: string): string | undefined {
  const name = `${prefix}${slug.toUpperCase().replace(/-/g, "_")}`;
  const value = process.env[name];
  return value && value.trim() ? value.trim() : undefined;
}

export function otpMessage(input: SendCodeInput): string {
  const minutes = Math.max(1, Math.round(input.ttlSeconds / 60));
  return [
    `${input.tenantName}: запрос на списание ${input.pointsRequested} б.`,
    `Код подтверждения: ${input.code}`,
    `Действует ${minutes} мин.`,
    "Если вы не запрашивали списание — никому не сообщайте код.",
  ].join("\n");
}

@Injectable()
export class TelegramVerificationSender implements VerificationSender {
  readonly channel = "telegram" as const;
  private readonly logger = new Logger(TelegramVerificationSender.name);

  async send(input: SendCodeInput): Promise<void> {
    const token = envToken("TELEGRAM_BOT_TOKEN_", input.tenantSlug);
    if (!token) {
      throw new Error(`Telegram bot token is not configured for ${input.tenantSlug}`);
    }
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: input.providerUserId,
        text: otpMessage(input),
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Telegram sendMessage failed: HTTP ${response.status} ${body.slice(0, 200)}`);
    }
    this.logger.debug(`otp sent via telegram to user ${input.providerUserId}`);
  }
}

/**
 * MAX Bot API: POST https://platform-api2.max.ru/messages?user_id=…
 * Authorization header carries the bot access token. Blocked until the
 * customer creates and moderates a bot (see EXISTING_SYSTEM_AUDIT §11).
 */
@Injectable()
export class MaxVerificationSender implements VerificationSender {
  readonly channel = "max" as const;
  private readonly logger = new Logger(MaxVerificationSender.name);

  async send(input: SendCodeInput): Promise<void> {
    const token = envToken("MAX_BOT_TOKEN_", input.tenantSlug);
    if (!token) {
      throw new Error(`MAX bot token is not configured for ${input.tenantSlug} (external blocker)`);
    }
    const url = new URL("https://platform-api2.max.ru/messages");
    url.searchParams.set("user_id", input.providerUserId);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: otpMessage(input), notify: true }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`MAX messages failed: HTTP ${response.status} ${body.slice(0, 200)}`);
    }
    this.logger.debug(`otp sent via max to user ${input.providerUserId}`);
  }
}

/** Dev-only fallback: prints the code to the server log. */
@Injectable()
export class ConsoleVerificationSender implements VerificationSender {
  readonly channel = "telegram" as const;
  private readonly logger = new Logger(ConsoleVerificationSender.name);

  async send(input: SendCodeInput): Promise<void> {
    if (process.env.NODE_ENV === "production" && process.env.DEV_VERIFICATION_CONSOLE !== "true") {
      throw new Error("Console sender is not allowed in production");
    }
    this.logger.warn(`[DEV OTP] tenant=${input.tenantSlug} user=${input.providerUserId} code=${input.code}`);
  }
}
