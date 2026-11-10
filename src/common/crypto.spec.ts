import {
  decrypt,
  encrypt,
  generateNumericCode,
  hmacHex,
  parseKey,
  safeEqualHex,
} from "./crypto.js";

const KEY = Buffer.alloc(32, 7);

describe("crypto helpers", () => {
  it("AES-256-GCM roundtrip", () => {
    const payload = encrypt("123456", KEY);
    expect(payload).not.toContain("123456");
    expect(decrypt(payload, KEY)).toBe("123456");
  });

  it("tampered ciphertext fails authentication", () => {
    const payload = encrypt("123456", KEY);
    const raw = Buffer.from(payload, "base64");
    raw[raw.length - 1] ^= 0xff;
    expect(() => decrypt(raw.toString("base64"), KEY)).toThrow();
  });

  it("keys parse from hex and base64, wrong length rejected", () => {
    expect(parseKey(KEY.toString("hex"), "K")).toEqual(KEY);
    expect(() => parseKey("abcd", "K")).toThrow(/32-byte/);
  });

  it("numeric codes have the requested length and digits only", () => {
    const code = generateNumericCode(6);
    expect(code).toMatch(/^\d{6}$/);
  });

  it("hmac is deterministic; safeEqualHex is constant-shape", () => {
    const a = hmacHex("123456", KEY);
    expect(a).toBe(hmacHex("123456", KEY));
    expect(safeEqualHex(a, hmacHex("123456", KEY))).toBe(true);
    expect(safeEqualHex(a, hmacHex("654321", KEY))).toBe(false);
    expect(safeEqualHex("", "")).toBe(false);
  });
});
