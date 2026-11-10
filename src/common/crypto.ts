import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";

/** 32-byte key parsed from hex or base64 env values. */
export function parseKey(envValue: string, name: string): Buffer {
  const key = Buffer.from(envValue, envValue.length === 64 ? "hex" : "base64");
  if (key.length !== 32) {
    throw new Error(`${name} must encode a 32-byte key (hex or base64)`);
  }
  return key;
}

/** AES-256-GCM: iv(12) + tag(16) + ciphertext, base64. */
export function encrypt(plaintext: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

export function decrypt(payload: string, key: Buffer): string {
  const raw = Buffer.from(payload, "base64");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

/** Fixed-length numeric code from a CSPRNG (no modulo bias: rejection sampling). */
export function generateNumericCode(length: number): string {
  let code = "";
  while (code.length < length) {
    code += randomInt(0, 10).toString();
  }
  return code;
}

export function hmacHex(value: string, key: Buffer): string {
  return createHmac("sha256", key).update(value, "utf8").digest("hex");
}

/** Constant-time comparison of two hex strings. */
export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

export function generatePairingCode(): string {
  return generateNumericCode(6);
}
