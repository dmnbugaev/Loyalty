import { parseInitData, signInitData } from "./initdata.js";

const TOKEN = "7000000001:TEST-token-for-unit-tests";
const NOW = Math.floor(Date.now() / 1000);

function signed(fields: Record<string, string>): string {
  return signInitData(fields, TOKEN);
}

describe("Telegram initData validation", () => {
  const user = JSON.stringify({ id: 42, first_name: "Test", username: "tester" });

  it("accepts correctly signed fresh data and returns the user", () => {
    const result = parseInitData(signed({ user, auth_date: String(NOW - 10) }), TOKEN, 3600);
    expect(result.reject).toBeUndefined();
    expect(result.user?.id).toBe(42);
  });

  it("rejects a forged signature", () => {
    const data = signed({ user, auth_date: String(NOW) });
    const result = parseInitData(data, "different-bot-token", 3600);
    expect(result.reject).toBe("hash-mismatch");
  });

  it("rejects tampered payload fields", () => {
    const data = signed({ user, auth_date: String(NOW) });
    const params = new URLSearchParams(data);
    params.set("user", JSON.stringify({ id: 999, first_name: "Evil" }));
    const result = parseInitData(params.toString(), TOKEN, 3600);
    expect(result.reject).toBe("hash-mismatch");
  });

  it("rejects stale auth_date", () => {
    const result = parseInitData(
      signed({ user, auth_date: String(NOW - 7200) }),
      TOKEN,
      3600,
    );
    expect(result.reject).toBe("expired");
  });

  it("rejects garbage input", () => {
    expect(parseInitData("", TOKEN, 10).reject).toBe("empty");
    expect(parseInitData("no=hash", TOKEN, 10).reject).toBe("no-hash");
    expect(parseInitData(signed({ auth_date: String(NOW) }), TOKEN, 10).reject).toBe("no-user");
  });
});
