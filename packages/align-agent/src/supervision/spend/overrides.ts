// Loads <ALIGN_HOME>/prices.json into the price table at daemon start and whenever the file changes, then prices
// earlier rows that were unpriced only because their model was unknown.
import crypto from "node:crypto";
import fs from "node:fs";
import type { Db } from "../db/open.ts";
import { parsePriceFile, priceRow, setPriceOverrides } from "./prices.ts";
import { repriceUnknown } from "./record.ts";

/** What a person can do about models Align has no list price for. */
export const NO_PRICE_HELP =
  "Align has no list price for these models: their requests keep exact tokens and are left out of dollar totals. To price one here, add its exact name to prices.json in the background service's home (~/.align-local unless ALIGN_SUPERVISION_HOME is set). This does not change the estimates sent to a workspace.";

export interface OverrideState {
  file: string;
  loaded: boolean;
  version: string | null;
  models: string[];
  errors: string[];
  repriced: number;
  mtimeMs: number | null;
}

export function loadPriceOverrides(db: Db | null, file: string, prev?: OverrideState): OverrideState {
  let st: fs.Stats | null = null;
  try {
    st = fs.statSync(file);
  } catch {
    /* no file */
  }
  if (!st) {
    setPriceOverrides({}, null);
    const repriced = db && !prev ? repriceUnknown(db, pricedUnknownModels(db, [])) : 0;
    return { file, loaded: false, version: null, models: [], errors: [], repriced, mtimeMs: null };
  }
  if (prev && prev.mtimeMs === st.mtimeMs) return prev;
  const text = fs.readFileSync(file, "utf8");
  const { rows, errors } = parsePriceFile(text);
  const version = `operator:${crypto.createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
  setPriceOverrides(rows, version);
  const models = Object.keys(rows);
  const repriced = db ? repriceUnknown(db, pricedUnknownModels(db, models)) : 0;
  return { file, loaded: true, version, models, errors, repriced: (prev?.repriced ?? 0) + repriced, mtimeMs: st.mtimeMs };
}

/**
 * The models to reprice: the cards just loaded, plus every model already stored as unknown that now resolves to a card
 * (a thinking-level variant such as gemini-4-neon-xhigh of a priced base model).
 */
function pricedUnknownModels(db: Db, models: string[]): string[] {
  const stored = (db.prepare("SELECT DISTINCT model FROM spend_events WHERE pricing_basis = 'unpriced' AND unpriced_reason IN ('unknown_model','long_context_unmodeled')").all() as { model: string }[]).map((r) => r.model);
  return [...new Set([...models, ...stored.filter((m) => priceRow(m))])];
}
