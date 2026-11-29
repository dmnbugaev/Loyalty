import { request as httpsRequest } from "node:https";
import { checkServerIdentity } from "node:tls";

export interface TelegramPostResult {
  ok: boolean;
  status: number;
  body: string;
}

/**
 * TELEGRAM_API_URL overrides the Bot API TCP destination (e.g. a local SSH
 * tunnel end https://127.0.0.1:9443 when the hoster blocks api.telegram.org —
 * REG.RU did in 11.2026, see prohook-telegram-relay.service). TLS SNI and
 * certificate stay pinned to api.telegram.org, so the tunnel is transparent.
 */
export function telegramApiTarget(): URL | null {
  const raw = process.env.TELEGRAM_API_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * POSTs a JSON payload to the Bot API, direct or via TELEGRAM_API_URL.
 * Network failures resolve (not throw) with ok:false and a description —
 * the outbox decides on retries.
 */
export async function telegramPost(
  apiPath: string,
  jsonBody: string,
  timeoutMs = 8000,
): Promise<TelegramPostResult> {
  const target = telegramApiTarget();
  if (!target) {
    try {
      const response = await fetch(`https://api.telegram.org${apiPath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: jsonBody,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await response.text().catch(() => "");
      return { ok: response.ok, status: response.status, body };
    } catch (error: unknown) {
      return { ok: false, status: 0, body: `network: ${errorText(error)}` };
    }
  }
  return new Promise((resolve) => {
    const request = httpsRequest(
      {
        host: target.hostname,
        port: Number(target.port) || 443,
        // SNI и проверка сертификата — против настоящего api.telegram.org:
        // туннель прозрачен, как и в MiniApp-клиенте.
        servername: "api.telegram.org",
        checkServerIdentity: (host, cert) => checkServerIdentity("api.telegram.org", cert),
        path: apiPath,
        method: "POST",
        headers: {
          Host: "api.telegram.org",
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(jsonBody),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            ok: (response.statusCode ?? 500) < 400,
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    request.setTimeout(timeoutMs, () => request.destroy(new Error("TimeoutError")));
    request.on("error", (error: NodeJS.ErrnoException) => {
      resolve({ ok: false, status: 0, body: `network: ${errorText(error)}` });
    });
    request.end(jsonBody);
  });
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}
