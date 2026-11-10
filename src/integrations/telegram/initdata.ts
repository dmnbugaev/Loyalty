import { createHmac, timingSafeEqual } from "node:crypto";

export interface TelegramWebAppUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export type InitDataReject =
  | "empty"
  | "parse"
  | "no-hash"
  | "hash-mismatch"
  | "no-user"
  | "expired";

export interface InitDataResult {
  user: TelegramWebAppUser | null;
  authDate: number;
  reject?: InitDataReject;
}

/**
 * Official Telegram Mini App initData validation:
 * secret = HMAC_SHA256(botToken, "WebAppData"),
 * hash  = HMAC_SHA256(secret, dataCheckString), fields sorted by key, "\n"-joined.
 * initDataUnsafe from the browser is never trusted on its own.
 */
export function parseInitData(
  initData: string,
  botToken: string,
  maxAgeSeconds: number,
): InitDataResult {
  if (!initData || !botToken) return { user: null, authDate: 0, reject: "empty" };

  let params: URLSearchParams;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return { user: null, authDate: 0, reject: "parse" };
  }

  const hash = params.get("hash");
  if (!hash) return { user: null, authDate: 0, reject: "no-hash" };

  const pairs: string[] = [];
  for (const [key, value] of params.entries()) {
    if (key === "hash") continue;
    pairs.push(`${key}=${value}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join("\n");

  const secret = createHmac("sha256", botToken).update("WebAppData").digest();
  const computed = createHmac("sha256", secret).update(dataCheckString).digest("hex");

  const a = Buffer.from(computed, "hex");
  const b = Buffer.from(hash, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { user: null, authDate: 0, reject: "hash-mismatch" };
  }

  const rawUser = params.get("user");
  if (!rawUser) return { user: null, authDate: 0, reject: "no-user" };
  let user: TelegramWebAppUser;
  try {
    const parsed = JSON.parse(rawUser) as TelegramWebAppUser;
    if (typeof parsed.id !== "number") throw new Error("bad id");
    user = parsed;
  } catch {
    return { user: null, authDate: 0, reject: "no-user" };
  }

  const authDate = Number.parseInt(params.get("auth_date") ?? "0", 10);
  if (!authDate) return { user: null, authDate: 0, reject: "expired" };
  if (Date.now() / 1000 - authDate > maxAgeSeconds) {
    return { user: null, authDate, reject: "expired" };
  }

  return { user, authDate };
}

/** Builds a correctly signed initData (tests and dev tools only). */
export function signInitData(
  fields: Record<string, string>,
  botToken: string,
): string {
  const params = new URLSearchParams(fields);
  const pairs: string[] = [];
  for (const [key, value] of params.entries()) pairs.push(`${key}=${value}`);
  pairs.sort();
  const secret = createHmac("sha256", botToken).update("WebAppData").digest();
  const hash = createHmac("sha256", secret).update(pairs.join("\n")).digest("hex");
  params.set("hash", hash);
  return params.toString();
}
