// @vitest-environment node
import { describe, expect, it } from "vitest";
import { decodeOidcFlow, encodeOidcFlow, type OidcFlow } from "./oidc-flow-cookie";

const SECRET = "flow-cookie-secret-0123456789abcdef";
const NOW = 1_800_000_000_000;
const FLOW: OidcFlow = { state: "s", nonce: "n", codeVerifier: "v", expiresAt: NOW + 1000 };

describe("oidc flow cookie", () => {
  it("round-trips", () => {
    expect(decodeOidcFlow(encodeOidcFlow(FLOW, SECRET), SECRET, NOW)).toEqual(FLOW);
  });

  it("refuses another secret, a changed payload, an expired flow and junk", () => {
    const value = encodeOidcFlow(FLOW, SECRET);
    const [payload, sig] = value.split(".");
    const forged = Buffer.from(JSON.stringify({ ...FLOW, state: "attacker" })).toString("base64url");
    expect(decodeOidcFlow(value, "another-secret", NOW)).toBeNull();
    expect(decodeOidcFlow(`${forged}.${sig}`, SECRET, NOW)).toBeNull();
    expect(decodeOidcFlow(value, SECRET, FLOW.expiresAt)).toBeNull();
    for (const junk of [null, "", ".", "a.b.c", `${payload}.`, payload!]) expect(decodeOidcFlow(junk, SECRET, NOW)).toBeNull();
  });

  it("refuses a signed payload missing a field", () => {
    const { nonce: _nonce, ...partial } = FLOW;
    void _nonce;
    expect(decodeOidcFlow(encodeOidcFlow(partial as OidcFlow, SECRET), SECRET, NOW)).toBeNull();
  });
});
