import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  devIndicators: false,
  // `next dev` would append its own block to AGENTS.md, and the installer does not update an edited checkout.
  agentRules: false,
  allowedDevOrigins: ["127.0.0.1"],
  // Sensitive consent and approval pages (OAuth consent, approval-key confirmation, and live relay inbox): never
  // framed (clickjacking), cached, or leaked in a Referer header.
  async headers() {
    const sensitiveHeaders = [
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "Cache-Control", value: "no-store" },
    ];
    return [
      { source: "/oauth/authorize", headers: sensitiveHeaders },
      { source: "/app/approval-key", headers: sensitiveHeaders },
      { source: "/app/relay", headers: sensitiveHeaders },
      { source: "/app/inbox", headers: sensitiveHeaders },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
      // The trust documents (docs/trust/*.md, docs/RETENTION.md) are imported as plain strings by lib/trust/docs.ts,
      // so /privacy and /trust are built from them and the server never reads them at run time.
      "*.md": { type: "raw" },
    },
  },
};

export default nextConfig;
