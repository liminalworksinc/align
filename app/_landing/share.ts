import type { Metadata } from "next";
import { headers } from "next/headers";
import { hostAllowed } from "@/lib/config";
import { publicOrigin } from "@/lib/v2/config";
import image from "./share.png";

// The tags a chat or social app reads to show a card for a link to Align, for every page from this one place. Next
// copies the page's own title and description into the card. Those are fixed words, so a card never carries a goal,
// person or workspace name. A page must not set openGraph or twitter itself: that would replace all of this.

/** This server's own address, built as sign-in links are (lib/v2/auth.ts linkOrigin): a card's picture needs a full one. */
async function ownOrigin(): Promise<string> {
  const host = (await headers()).get("host");
  return publicOrigin() ?? `http://${hostAllowed(host) ? host : `127.0.0.1:${process.env.PORT || "3100"}`}`;
}

export async function shareTags(): Promise<Metadata> {
  return {
    metadataBase: new URL(await ownOrigin()),
    openGraph: {
      type: "website",
      siteName: "Align",
      images: [{ url: image.src, width: image.width, height: image.height, alt: "Align: Keep every coding agent on the approved plan." }],
    },
  };
}
