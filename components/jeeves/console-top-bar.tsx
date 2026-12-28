import { unstable_rethrow } from "next/navigation";
import { getAppProvider, getCurrentWorkspaceId } from "@/app/_lib/data-provider";
import { logUnexpectedError } from "@/lib/http/log-error";
import { isProductionMode } from "@/lib/config/deployment-mode";
import { requireViewer } from "@/lib/services/require-viewer";
import { AppTopBar } from "./app-topbar";

// Async server wrapper that loads the ⌘K palette's search index and hands it
// to the (client) top bar.
//
// This is a separate component rather than a fetch inside
// app/(console)/layout.tsx on purpose. Making the LAYOUT async turned the
// console shell into something @testing-library/react cannot render —
// "<ConsoleLayout> is an async Client Component" — which broke
// tests/ui/skip-link.test.tsx, whose whole job is asserting that <main>
// carries the skip link's target id. The shell is worth keeping
// synchronously renderable; only this slot needs to await anything, and the
// layout wraps it in <Suspense> so the rest of the chrome paints immediately
// and the index streams in.
//
// The index is workspace-scoped like every other read, so a live session's
// palette never surfaces the seeded workspace's initiatives or vice versa.
//
// A throw here would escape to Next's stock error page: app/(console)/error.tsx
// wraps the segment's page, not its own layout. So this slot catches its own
// data failures (DB outage, boot failure) and renders the bar without the
// palette index; the page below shows its own error boundary if it also fails.
// Next control-flow errors (redirect, notFound) are rethrown.
export async function ConsoleTopBar() {
  let initiatives: Array<{ slug: string; title: string }> = [];
  // Production shows who is signed in and a way out. requireViewer is
  // memoized per render, so this is the same lookup the workspace read makes.
  let signedInAs: string | null = null;
  try {
    const viewerWorkspaceId = await getCurrentWorkspaceId();
    if (isProductionMode()) {
      const { actor } = await requireViewer();
      signedInAs = actor?.name ?? null;
    }
    initiatives = await getAppProvider().listInitiativeIndex({ viewerWorkspaceId });
  } catch (error) {
    unstable_rethrow(error);
    logUnexpectedError("Console top bar index unavailable", error);
  }
  return <AppTopBar initiatives={initiatives} signedInAs={signedInAs} />;
}
