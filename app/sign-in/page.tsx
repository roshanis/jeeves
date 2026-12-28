import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { isDemoMode } from "@/lib/config/deployment-mode";
import { oidcSettings } from "@/lib/auth/oidc-settings";
import type { SignInErrorCode } from "@/lib/auth/http";

// Where a production visitor with no session lands (lib/services/require-viewer.ts
// redirects here), and where single sign-on sends them back when it refuses.
// With single sign-on configured it offers one button, a plain link to
// /api/auth/sign-in; without it, the honest page says so and who can fix it.
//
// Demo has no sign-in: personas are passwordless and the playground needs
// nothing from this page, so it forwards to the site root. Outside both route
// groups on purpose, like app/operator/page.tsx: it is neither console chrome
// nor marketing content, and it must render for a visitor the console would
// turn away.
export const metadata: Metadata = {
  title: "Sign in",
  description: "Sign in to this Jeeves installation.",
  robots: { index: false, follow: false },
};

// Each message is safe to show anyone: none says whether an address has an
// account, and "not_allowed" covers unknown, disabled and mismatched users alike.
const ERRORS: Record<SignInErrorCode, string> = {
  not_configured: "Single sign-on is not configured for this installation.",
  expired: "That sign-in took too long or was started in another tab. Try again.",
  failed: "Your identity provider did not complete the sign-in. Try again.",
  not_allowed: "Your account does not have access to this installation. Ask your administrator to add you.",
  email_unverified: "Your identity provider did not confirm your e-mail address, so this first sign-in cannot be matched to an account. Ask your administrator.",
  unavailable: "Sign-in is unavailable right now. Try again in a few minutes.",
};

function errorMessage(code: string | string[] | undefined): string | null {
  const value = Array.isArray(code) ? code[0] : code;
  return value && Object.prototype.hasOwnProperty.call(ERRORS, value) ? ERRORS[value as SignInErrorCode] : null;
}

export default async function SignInPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (isDemoMode()) redirect("/");
  const configured = oidcSettings() !== null;
  const error = configured ? errorMessage((await searchParams)?.error) : null;

  return (
    <main id="main-content" tabIndex={-1} className="mx-auto flex w-full max-w-xl flex-col gap-6 px-4 py-16">
      <div className="flex flex-col gap-1.5">
        <span className="kicker">Jeeves</span>
        <h1 className="text-2xl font-semibold tracking-tight">Sign in</h1>
      </div>
      {configured ? (
        <>
          {error ? (
            <div role="alert" className="rounded-lg border border-status-critical-fg/30 bg-status-critical-bg px-4 py-3 text-sm text-status-critical-fg">
              {error}
            </div>
          ) : null}
          <a
            href="/api/auth/sign-in"
            className="inline-flex h-10 w-fit items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            Sign in with your organization
          </a>
          <p className="text-sm text-muted-foreground">
            You will be sent to your organization&apos;s sign-in page and brought back here.
          </p>
        </>
      ) : (
        <div role="status" className="rounded-lg border bg-muted/40 px-4 py-3 text-sm">
          <p className="font-medium">Single sign-on is not yet configured for this installation.</p>
          <p className="mt-1 text-muted-foreground">
            Nobody can sign in until it is. Contact your administrator to finish
            setting it up.
          </p>
        </div>
      )}
    </main>
  );
}
