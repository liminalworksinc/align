import { headers } from "next/headers";
import Link from "next/link";
import { connection } from "next/server";
import { ThemeSettingCompact } from "@/app/app/_ui/ds";
import { AGENT_REPO } from "@/lib/paste-lines";
import { currentUser, signInOptions, type Me, type SignInOptions } from "@/app/app/_ui/server";

async function readLandingContext(): Promise<{ me: Me | null; options: SignInOptions }> {
  const h = await headers();
  await connection();
  const options = signInOptions();
  // Avoid touching Better Auth or SQLite on anonymous GET /: zero DB writes and zero cookies.
  const hasSessionCookie = (h.get("cookie") ?? "").includes("align_v2");
  const me = hasSessionCookie ? await currentUser() : null;
  return { me, options };
}

const navItem =
  "inline-flex min-h-[36px] items-center rounded-(--radius-s) px-2.5 text-[14px] text-(--text-2) transition-[color,background-color] hover:bg-(--bg-raised) hover:text-(--text-1) max-sm:min-h-[44px]";
const primaryCta =
  "inline-flex min-h-[38px] items-center justify-center rounded-(--radius-s) border border-(--accent) bg-(--accent) px-4 text-[14px] font-medium text-(--text-on-accent) transition-[background-color,border-color] hover:border-(--accent-hover) hover:bg-(--accent-hover) max-sm:min-h-[44px]";
const secondaryCta =
  "inline-flex min-h-[38px] items-center justify-center rounded-(--radius-s) border border-(--edge) bg-(--bg-raised) px-4 text-[14px] font-medium text-(--text-1) transition-[background-color,border-color] hover:bg-(--bg-overlay) max-sm:min-h-[44px]";

function HeaderShell({ signedIn, requestAccess }: { signedIn: boolean; requestAccess: boolean }) {
  return (
    <header className="sticky top-0 z-20 border-b border-(--line) bg-(--bg-page)/95 backdrop-blur-xs">
      <div className="mx-auto flex max-w-[1140px] flex-wrap items-center justify-between gap-x-4 gap-y-2 px-6 py-3 max-sm:px-4">
        <Link href="/" className="font-display text-[26px] leading-none text-(--text-1)">
          Align
        </Link>
        <nav aria-label="Site" className="flex flex-wrap items-center gap-1.5">
          {/* These two only where the header still fits on one row: a second or third row would cover the top of the
              preview. The buttons under the headline have both at every width. */}
          <a href="#demo" className={`${navItem} max-lg:hidden`}>
            Try the preview
          </a>
          <Link href="/trust" className={navItem}>
            Trust
          </Link>
          <Link href="/privacy" className={navItem}>
            Privacy
          </Link>
          {!signedIn && requestAccess && (
            <Link href="/app/request-access" className={`${navItem} max-md:hidden`}>
              Request access
            </Link>
          )}
          <div className="hidden sm:block">
            <ThemeSettingCompact />
          </div>
          {signedIn ? (
            <Link href="/app" className={primaryCta}>
              <span className="sm:hidden">Workspaces</span>
              <span className="max-sm:hidden">Open your workspaces</span>
            </Link>
          ) : (
            <Link href="/app/sign-in" className={primaryCta}>
              Sign in
            </Link>
          )}
        </nav>
      </div>
    </header>
  );
}

export function LandingHeaderFallback() {
  return <HeaderShell signedIn={false} requestAccess={false} />;
}

export async function LandingHeader() {
  const { me, options } = await readLandingContext();
  return <HeaderShell signedIn={!!me} requestAccess={options.requestAccess} />;
}

export function LandingHeroActionsFallback() {
  return (
    <div className="mt-7 flex flex-wrap items-center gap-3">
      <a href="#demo" className={primaryCta}>
        Try the preview
      </a>
      <Link href="/app/sign-in" className={secondaryCta}>
        Sign in
      </Link>
    </div>
  );
}

export async function LandingHeroActions() {
  const { me, options } = await readLandingContext();
  return (
    <div className="mt-7 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <a href="#demo" className={primaryCta}>
          Try the preview
        </a>
        {me ? (
          <Link href="/app" className={secondaryCta}>
            Open your workspaces
          </Link>
        ) : options.requestAccess ? (
          <>
            <Link href="/app/request-access" className={secondaryCta}>
              Request access
            </Link>
            <Link href="/app/sign-in" className={navItem}>
              Sign in
            </Link>
          </>
        ) : (
          <Link href="/app/sign-in" className={secondaryCta}>
            {options.local ? "Open local workspace" : "Sign in"}
          </Link>
        )}
      </div>
      {options.local && !me && (
        <p className="max-w-prose text-[13px] text-(--text-3)">
          Running locally on this machine: use{" "}
          <code className="whitespace-nowrap rounded-[6px] border border-(--line) bg-(--bg-inset) px-1.5 py-0.5 font-mono text-[12px] text-(--text-2)">npm run sign-in-link</code>{" "}
          for a fresh sign-in link (it appears in the server&apos;s terminal and in{" "}
          <code className="whitespace-nowrap rounded-[6px] border border-(--line) bg-(--bg-inset) px-1.5 py-0.5 font-mono text-[12px] text-(--text-2)">data/v2/sign-in.txt</code>), or click <strong className="font-medium text-(--text-2)">Fill local owner</strong> on the sign-in page.
        </p>
      )}
    </div>
  );
}

export function LandingDemoFooterFallback() {
  return (
    <p className="text-[13px] text-(--text-3)">
      Ready to use it with your own agents?{" "}
      <Link href="/app/sign-in" className="font-medium text-(--accent-text) underline underline-offset-2">
        Sign in
      </Link>
      .
    </p>
  );
}

export async function LandingDemoFooter() {
  const { me, options } = await readLandingContext();
  if (me) {
    return (
      <p className="text-[13px] text-(--text-3)">
        Signed in as <span className="font-medium text-(--text-2)">{me.name}</span>.{" "}
        <Link href="/app" className="font-medium text-(--accent-text) underline underline-offset-2">
          Open your workspaces
        </Link>{" "}
        to use Align with your own agents.
      </p>
    );
  }
  if (options.local) {
    return (
      <p className="text-[13px] text-(--text-3)">
        Want these steps in the real app?{" "}
        <Link href="/app/sign-in?next=%2Fapp%3Fsample%3D1" className="font-medium text-(--accent-text) underline underline-offset-2">
          Sign in locally
        </Link>{" "}
        and click <strong className="font-medium text-(--text-2)">Create the Northstar sample</strong>.
      </p>
    );
  }
  return (
    <p className="text-[13px] text-(--text-3)">
      <a href={AGENT_REPO} className="font-medium text-(--accent-text) underline underline-offset-2">
        Run Align yourself
      </a>{" "}
      (open source), or{" "}
      {options.requestAccess ? (
        <Link href="/app/request-access" className="font-medium text-(--accent-text) underline underline-offset-2">
          request hosted access
        </Link>
      ) : (
        <Link href="/app/sign-in" className="font-medium text-(--accent-text) underline underline-offset-2">
          sign in
        </Link>
      )}
      .
    </p>
  );
}
