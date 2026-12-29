// The step guard's model: a sum of small decision trees over the facts of a step (facts.ts), trained by
// scripts/step-guard/train.py and stored in model-data.ts. Reading it needs no library and no network.
import { MODEL } from "./model-data.ts";

export interface ModelData {
  readonly version: string;
  readonly names: readonly string[];
  /** The score all trees start from. */
  readonly base: number;
  /** Steps that score at least this are stopped. */
  readonly stop: number;
  /** Steps that score at least this, and less than `stop`, are worth a second look. */
  readonly look: number;
  /** Per node, all trees after each other: the fact's index (-1: a leaf), the limit (a leaf: its value) and the right child. The left child is the next node. */
  readonly fact: readonly number[];
  readonly limit: readonly number[];
  readonly right: readonly number[];
  /** What the training steps under each node scored on average, for the reasons. */
  readonly mean: readonly number[];
  readonly roots: readonly number[];
}

export interface Scored {
  readonly score: number;
  /** The facts that moved the score up most, strongest first. */
  readonly because: { readonly fact: string; readonly weight: number }[];
}

export function score(nums: Readonly<Record<string, number>>, m: ModelData = MODEL): Scored {
  let total = m.base;
  const by = new Map<number, number>();
  for (const root of m.roots) {
    let i = root;
    while (m.fact[i] >= 0) {
      const f = m.fact[i];
      const next = (nums[m.names[f]] ?? 0) <= m.limit[i] ? i + 1 : m.right[i];
      by.set(f, (by.get(f) ?? 0) + m.mean[next] - m.mean[i]);
      i = next;
    }
    total += m.limit[i];
  }
  const because = [...by].filter(([, v]) => v > 0.05).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([f, weight]) => ({ fact: m.names[f], weight }));
  return { score: total, because };
}
