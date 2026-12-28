// @vitest-environment node
import { describe, expect, it } from "vitest";
import { oidcProblems, oidcSettings } from "./oidc-settings";
import { ProductionConfigError, assertProductionConfig } from "../config/deployment-mode";

const FULL = {
  APP_BASE_URL: "https://jeeves.example.com/",
  JEEVES_OIDC_ISSUER: "https://login.example.com/tenant/v2.0",
  JEEVES_OIDC_CLIENT_ID: "client",
  JEEVES_OIDC_CLIENT_SECRET: "secret-value",
};

describe("oidc settings", () => {
  it("are off, with no problem, when none of the variables is set", () => {
    expect(oidcProblems({})).toEqual([]);
    expect(oidcSettings({ APP_BASE_URL: FULL.APP_BASE_URL })).toBeNull();
  });

  it("derive the callback from APP_BASE_URL", () => {
    expect(oidcSettings(FULL)).toEqual({
      issuer: FULL.JEEVES_OIDC_ISSUER,
      clientId: "client",
      clientSecret: "secret-value",
      redirectUri: "https://jeeves.example.com/api/auth/callback",
      trustUnverifiedEmail: false,
    });
    expect(oidcSettings({ ...FULL, JEEVES_OIDC_TRUST_UNVERIFIED_EMAIL: "1" })?.trustUnverifiedEmail).toBe(true);
  });

  it("name every missing variable of a partial set, and never a value", () => {
    const problems = oidcProblems({ JEEVES_OIDC_ISSUER: FULL.JEEVES_OIDC_ISSUER });
    expect(problems.join("\n")).toMatch(/JEEVES_OIDC_CLIENT_ID and JEEVES_OIDC_CLIENT_SECRET/);
    expect(problems.join("\n")).not.toContain(FULL.JEEVES_OIDC_ISSUER);
    expect(oidcSettings({ ...FULL, JEEVES_OIDC_CLIENT_SECRET: "" })).toBeNull();
  });

  it.each(["http://login.example.com", "https://user:pw@login.example.com", "https://login.example.com/?x=1", "not a url"])(
    "refuse the issuer %s",
    (issuer) => {
      expect(oidcProblems({ ...FULL, JEEVES_OIDC_ISSUER: issuer })).toEqual([expect.stringMatching(/JEEVES_OIDC_ISSUER must be/)]);
      expect(oidcSettings({ ...FULL, JEEVES_OIDC_ISSUER: issuer })).toBeNull();
    },
  );

  it("refuse a trust flag other than 1 or 0", () => {
    expect(oidcProblems({ ...FULL, JEEVES_OIDC_TRUST_UNVERIFIED_EMAIL: "yes" })).toEqual([expect.stringMatching(/must be 1, 0 or unset/)]);
  });

  it("fail the production boot check when partial", () => {
    const env = {
      DATABASE_URL: "postgresql://jeeves@127.0.0.1:5432/jeeves",
      JEEVES_COOKIE_SECRET: "x".repeat(32),
      APP_BASE_URL: FULL.APP_BASE_URL,
      JEEVES_TENANT_ID: "acme",
      JEEVES_TRUSTED_PROXY_HOPS: "1",
      JEEVES_OIDC_CLIENT_ID: "client",
    };
    const error = (() => { try { assertProductionConfig(env); } catch (e) { return e; } })();
    expect(error).toBeInstanceOf(ProductionConfigError);
    expect((error as ProductionConfigError).problems.join("\n")).toMatch(/single sign-on is partly configured/);
    expect(() => assertProductionConfig({ ...env, ...FULL })).not.toThrow();
  });
});
