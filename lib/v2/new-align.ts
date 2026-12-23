import { config } from "../config";
import { creationMode, publicOrigin } from "./config";
import { dbFile, get } from "./db";

// A server with no account: a new Align, or one whose data is missing, such as an empty volume where the data was.
// Both start and answer like any other, so the server says it (docs/HOSTING.md).

/** Someone has an account here. The table is made after the database is first opened. */
export const hasAccount = () => !!get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'ba_user'") && !!get("SELECT 1 AS x FROM ba_user LIMIT 1");

/** Hosted, nobody has paired a computer here, and nobody has had an account for a day. A computer this server does not
 *  know may then belong to data that is missing, also after an operator signed in to look. */
export const isNew = () => config().hosted && !get("SELECT 1 AS x FROM v2_devices UNION ALL SELECT 1 FROM ba_user WHERE createdAt < ? LIMIT 1", new Date(Date.now() - 86_400_000).toISOString());

/** Hosted, ALIGN_REQUIRE_DATA=1: refuse to start when the data is not `there` (lib/v2/init.ts). */
export function requireData(there: boolean) {
  if (there || !config().hosted || process.env.ALIGN_REQUIRE_DATA !== "1") return;
  throw new Error(`ALIGN_REQUIRE_DATA=1, and there is no Align data in ${dbFile()}, so the server did not start. Check which volume is mounted at ${config().dataDir}. For a new Align, start once without ALIGN_REQUIRE_DATA.`);
}

/** Hosted, at start-up. In Mode L the server makes the first account itself and prints its code (local-owner.ts). */
export function warnIfEmpty() {
  if (!config().hosted || hasAccount()) return;
  const first = process.env.ALIGN_FIRST_OWNER_EMAIL
    ? `the address in ALIGN_FIRST_OWNER_EMAIL signs in first, at ${publicOrigin()}/app.`
    : creationMode() === "open"
      ? `anyone can sign in at ${publicOrigin()}/app and make a workspace (ALIGN_CREATION=open).`
      : "nobody can make the first workspace yet. Set ALIGN_FIRST_OWNER_EMAIL to that person's address and start again, or run: node scripts/align-admin.mjs codes create --email <address>";
  console.warn(
    [
      `WARNING: THIS IS A NEW, EMPTY ALIGN. There is no account in ${dbFile()}.`,
      `  If this server had data, stop it now and check which volume is mounted at ${config().dataDir}.`,
      `  If it is new: ${first}`,
    ].join("\n"),
  );
}
