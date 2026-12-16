/**
 * МТС Exolve Voice API transport — outbound calls with online speech
 * synthesis (ADR 0024). One API call per OTP delivery:
 * POST https://api.exolve.ru/call/v1/MakeVoiceMessage with a `tts` payload
 * makes the platform call the member's phone and speak the code aloud.
 */

/** Injectable fetch so tests can stub the Exolve API. */
export const EXOLVE_FETCH = Symbol("EXOLVE_FETCH");
export type ExolveFetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

export interface ExolveCredentials {
  /** Application API key from the Exolve personal cabinet (Bearer token). */
  apiKey: string;
  /** Rented sender number, 7XXXXXXXXXX. */
  sourceNumber: string;
}

export interface ExolveVoiceSettings {
  /** Voice id per SynthesisSettings (1 = Алёна by default). */
  voice: number;
  /** Speech speed 0.1–3.0 (default 1.0). */
  speed: number;
}

export interface MakeVoiceCallInput {
  destination: string;
  text: string;
}

export interface VoiceCallResult {
  /** Exolve call id, kept on the challenge for delivery audit. */
  callId: string;
}

const MAKE_VOICE_MESSAGE_URL = "https://api.exolve.ru/call/v1/MakeVoiceMessage";
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Places the call. Throws on missing config, network errors and non-2xx
 * responses so the outbox retry policy (and the challenge deliveryError)
 * see one consistent failure shape.
 */
export async function makeVoiceCall(
  fetchImpl: ExolveFetchLike,
  credentials: ExolveCredentials,
  settings: ExolveVoiceSettings,
  input: MakeVoiceCallInput,
): Promise<VoiceCallResult> {
  if (!credentials.apiKey || !credentials.sourceNumber) {
    throw new Error(
      "Exolve voice channel is not configured (EXOLVE_API_KEY / EXOLVE_SOURCE_NUMBER)",
    );
  }
  let response: Awaited<ReturnType<ExolveFetchLike>>;
  try {
    response = await fetchImpl(MAKE_VOICE_MESSAGE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credentials.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        source: credentials.sourceNumber,
        destination: input.destination,
        tts: {
          text: input.text,
          voice: settings.voice,
          lang: 1,
          volume: -19,
          speed: settings.speed,
          emotion: 1,
        },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(
      `Exolve call failed: ${error instanceof Error ? error.message : "network error"}`,
    );
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Exolve call failed: HTTP ${response.status} ${body.slice(0, 200)}`,
    );
  }
  const rawBody = await response.text().catch(() => "");
  let payload: { call_id?: string } | null = null;
  try {
    payload = JSON.parse(rawBody) as { call_id?: string };
  } catch {
    payload = null;
  }
  if (!payload?.call_id) {
    throw new Error("Exolve call failed: response has no call_id");
  }
  return { callId: payload.call_id };
}

/** Real fetch adapter with a timeout, used in production wiring. */
export const exolveFetch: ExolveFetchLike = async (url, init) => {
  const { signal, ...requestInit } = init;
  const response = await fetch(url, { ...requestInit, signal });
  return { ok: response.ok, status: response.status, text: () => response.text() };
};
