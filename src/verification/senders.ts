import { Inject, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { telegramPost } from "./telegram-transport.js";
import { EXOLVE_FETCH, makeVoiceCall, type ExolveFetchLike } from "./exolve-transport.js";

export type Channel = "telegram" | "max" | "voice";

/** What the code protects — drives the message wording per channel. */
export type OtpContext =
  | { kind: "redemption"; pointsRequested: number }
  | { kind: "registration" };

export interface SendCodeInput {
  tenantSlug: string;
  tenantName: string;
  channel: Channel;
  /** Messenger user id — set for telegram/max, null for voice. */
  providerUserId?: string;
  /** Member phone (7XXXXXXXXXX) — set for voice, null for messengers. */
  phone?: string;
  code: string;
  ttlSeconds: number;
  context: OtpContext;
}

export interface VerificationSender {
  readonly channel: Channel;
  /**
   * Delivers the code; resolves to the provider message id (e.g. the Exolve
   * call_id) when the provider returns one, or null. Throws on failure —
   * the outbox retries and the challenge records the deliveryError.
   */
  send(input: SendCodeInput): Promise<string | null>;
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
  const lines = [
    input.context.kind === "redemption"
      ? `${input.tenantName}: запрос на списание ${input.context.pointsRequested} б.`
      : `${input.tenantName}: подтверждение регистрации`,
    `Код подтверждения: ${input.code}`,
    `Действует ${minutes} мин.`,
    "Если вы не запрашивали код — никому не сообщайте его.",
  ];
  return lines.join("\n");
}

/**
 * Spoken text for the voice channel: digits separated by pauses so TTS does
 * not merge them into larger numbers, the code repeated twice (ADR 0024).
 */
export function spokenOtpText(input: SendCodeInput): string {
  const digits = input.code.split("").join(", ");
  const intro =
    input.context.kind === "redemption"
      ? `Запрос на списание ${input.context.pointsRequested} баллов в программе лояльности ${input.tenantName}.`
      : `Регистрация в программе лояльности ${input.tenantName}.`;
  return `${intro} Ваш код: ${digits}. Повторяю: ${digits}.`;
}

@Injectable()
export class TelegramVerificationSender implements VerificationSender {
  readonly channel = "telegram" as const;
  private readonly logger = new Logger(TelegramVerificationSender.name);

  async send(input: SendCodeInput): Promise<string | null> {
    const token = envToken("TELEGRAM_BOT_TOKEN_", input.tenantSlug);
    if (!token) {
      throw new Error(`Telegram bot token is not configured for ${input.tenantSlug}`);
    }
    const response = await telegramPost(
      `/bot${token}/sendMessage`,
      JSON.stringify({
        chat_id: input.providerUserId,
        text: otpMessage(input),
      }),
    );
    if (!response.ok) {
      throw new Error(
        `Telegram sendMessage failed: HTTP ${response.status} ${response.body.slice(0, 200)}`,
      );
    }
    this.logger.debug(`otp sent via telegram to user ${input.providerUserId}`);
    return null;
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

  async send(input: SendCodeInput): Promise<string | null> {
    const token = envToken("MAX_BOT_TOKEN_", input.tenantSlug);
    if (!token) {
      throw new Error(`MAX bot token is not configured for ${input.tenantSlug} (external blocker)`);
    }
    const url = new URL("https://platform-api2.max.ru/messages");
    url.searchParams.set("user_id", input.providerUserId ?? "");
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
    return null;
  }
}

/**
 * Voice OTP via МТС Exolve: an outbound call to the member's phone with the
 * code spoken through online text-to-speech (ADR 0024). Calls are paid, so
 * the delivery worker guards them with a per-phone hourly limit.
 */
@Injectable()
export class ExolveVoiceVerificationSender implements VerificationSender {
  readonly channel = "voice" as const;
  private readonly logger = new Logger(ExolveVoiceVerificationSender.name);

  constructor(
    @Inject(EXOLVE_FETCH) private readonly fetchImpl: ExolveFetchLike,
    private readonly config: ConfigService,
  ) {}

  async send(input: SendCodeInput): Promise<string | null> {
    if (!input.phone) {
      throw new Error("Voice sender requires the member phone");
    }
    const result = await makeVoiceCall(
      this.fetchImpl,
      {
        apiKey: this.config.get<string>("exolve.apiKey") ?? "",
        sourceNumber: this.config.get<string>("exolve.sourceNumber") ?? "",
      },
      {
        voice: this.config.get<number>("exolve.voice") ?? 1,
        speed: this.config.get<number>("exolve.speed") ?? 1,
      },
      { destination: input.phone, text: spokenOtpText(input) },
    );
    this.logger.debug(`otp call placed via exolve to ${input.phone}: ${result.callId}`);
    return result.callId;
  }
}

/** Dev-only fallback: prints the code to the server log. */
@Injectable()
export class ConsoleVerificationSender implements VerificationSender {
  readonly channel = "telegram" as const;
  private readonly logger = new Logger(ConsoleVerificationSender.name);

  async send(input: SendCodeInput): Promise<string | null> {
    if (process.env.NODE_ENV === "production" && process.env.DEV_VERIFICATION_CONSOLE !== "true") {
      throw new Error("Console sender is not allowed in production");
    }
    const target = input.phone ?? input.providerUserId;
    this.logger.warn(`[DEV OTP] tenant=${input.tenantSlug} channel=${input.channel} target=${target} code=${input.code}`);
    return null;
  }
}
