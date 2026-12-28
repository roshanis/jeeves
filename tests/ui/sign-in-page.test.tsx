// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * /sign-in is where production sends a visitor with no session. Until single
 * sign-on lands it can only say so honestly; in demo there is nothing to sign
 * in to (personas are passwordless), so it forwards to the site root.
 */
const nav = vi.hoisted(() => {
  class Redirected extends Error {
    constructor(readonly url: string) {
      super(`redirect:${url}`);
    }
  }
  return { Redirected };
});
vi.mock("next/navigation", () => ({
  redirect: (url: string): never => {
    throw new nav.Redirected(url);
  },
}));

import SignInPage, { metadata } from "@/app/sign-in/page";

afterEach(() => vi.unstubAllEnvs());

describe("/sign-in", () => {
  it("in production says single sign-on is not configured and who to ask", async () => {
    vi.stubEnv("JEEVES_MODE", undefined);
    const html = renderToStaticMarkup(await SignInPage({}));
    expect(html).toMatch(/single sign-on/i);
    expect(html).toMatch(/not (yet )?configured/i);
    expect(html).toMatch(/administrator/i);
    expect(html).toMatch(/<h1[^>]*>[^<]*sign in/i);
  });

  it("in production offers no way to continue as a demo persona", async () => {
    vi.stubEnv("JEEVES_MODE", undefined);
    const html = renderToStaticMarkup(await SignInPage({}));
    expect(html).not.toMatch(/demo|persona|passcode|password/i);
    expect(html).not.toMatch(/<form|<input|<button/i);
  });

  it("is a main landmark that the layout's skip link can focus", async () => {
    vi.stubEnv("JEEVES_MODE", undefined);
    const html = renderToStaticMarkup(await SignInPage({}));
    expect(html).toMatch(/<main[^>]*\bid="main-content"[^>]*\btabindex="-1"/i);
  });

  it("in demo forwards to the site root", async () => {
    vi.stubEnv("JEEVES_MODE", "demo");
    await expect(SignInPage({})).rejects.toThrowError(expect.objectContaining({ url: "/" }));
  });

  describe("with single sign-on configured", () => {
    function configure(): void {
      vi.stubEnv("JEEVES_MODE", undefined);
      vi.stubEnv("APP_BASE_URL", "https://jeeves.example.com");
      vi.stubEnv("JEEVES_OIDC_ISSUER", "https://idp.example.com");
      vi.stubEnv("JEEVES_OIDC_CLIENT_ID", "jeeves");
      vi.stubEnv("JEEVES_OIDC_CLIENT_SECRET", "client-secret");
    }

    it("offers one sign-in link to the start route and no form", async () => {
      configure();
      const html = renderToStaticMarkup(await SignInPage({}));
      expect(html).toMatch(/<a[^>]*href="\/api\/auth\/sign-in"[^>]*>Sign in with your organization<\/a>/);
      expect(html).not.toMatch(/not (yet )?configured/i);
      expect(html).not.toMatch(/demo|persona|passcode|password|<form|<input/i);
    });

    it.each([
      ["not_allowed", /does not have access/],
      ["expired", /took too long/],
      ["failed", /did not complete/],
      ["email_unverified", /did not confirm your e-mail/],
      ["unavailable", /unavailable right now/],
    ])("explains the refusal %s", async (code, message) => {
      configure();
      const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ error: code }) }));
      expect(html).toMatch(/role="alert"/);
      expect(html).toMatch(message);
    });

    it("ignores an unknown error code rather than echoing it", async () => {
      configure();
      const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ error: "<script>x</script>" }) }));
      expect(html).not.toMatch(/role="alert"/);
      expect(html).not.toContain("script");
    });
  });

  it("is kept out of search engines", () => {
    expect(metadata).toMatchObject({ title: "Sign in", robots: { index: false, follow: false } });
  });
});
