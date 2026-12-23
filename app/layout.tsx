import type { Metadata } from "next";
import { Space_Grotesk, Space_Mono } from "next/font/google";
import { connection } from "next/server";
import { Suspense } from "react";
import { shareTags } from "./_landing/share";
import { FOR_WHOM, WHAT_IT_DOES } from "./_landing/words";
import { THEME_SCRIPT } from "./app/_ui/ds/theme-script";
import { NOSCRIPT } from "./app/_ui/words";
import "./globals.css";

const spaceGrotesk = Space_Grotesk({ variable: "--font-space-grotesk", subsets: ["latin"] });
const spaceMono = Space_Mono({ variable: "--font-space-mono", subsets: ["latin"], weight: ["400", "700"] });

export async function generateMetadata(): Promise<Metadata> {
  return {
    // Each page names itself ("Goals · Align"), so tabs, history and a screen reader can tell pages apart. The titles are
    // fixed words: never a goal, person or workspace name, which would land in browser history, shared screens and the
    // cards chat apps show for a link.
    title: { default: "Align", template: "%s · Align" },
    description: `${FOR_WHOM} ${WHAT_IT_DOES}`,
    ...(await shareTags()),
  };
}

/** Renders nothing. The share tags name this server's own address, known only when a page is asked for, and Next
 *  refuses to build a page that is otherwise fixed (/trust, /privacy) around such tags without this mark beside them
 *  (next/dist/docs: generateMetadata, "With Cache Components"). The page itself is still built ahead. */
async function PerRequest() {
  await connection();
  return null;
}

// data-theme is set by THEME_SCRIPT before first paint, so the server's "dark" default is replaced in the DOM before
// React hydrates; suppressHydrationWarning keeps the DOM's value (next/dist/docs: preventing flash before hydration).
export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning className={`${spaceGrotesk.variable} ${spaceMono.variable} h-full antialiased`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="min-h-full font-sans">
        <noscript>
          <p className="p-10 text-[16px] text-zinc-900">{NOSCRIPT}</p>
        </noscript>
        {children}
        <Suspense>
          <PerRequest />
        </Suspense>
      </body>
    </html>
  );
}
