import { createHash, verify, type KeyObject } from "node:crypto";
import type { FixtureProvider, PolicyRevision, ReviewLimits } from "../types/harness-v3-contract.ts";
import { counters, fields, fixtureId, positive, provider, sha256, uint, workspace, ceilings } from "./fixture-fields.ts";

export interface FixturePolicyRules {
  readonly ceiling: Omit<ReviewLimits, "expiresAtMs"> & { readonly maxLeaseTtlMs: number };
  /** A permitted destination to disclose in a decision, never egress authority. */
  readonly proposedProvider: FixtureProvider | null;
}

export interface ActivatedFixturePolicy {
  readonly revision: PolicyRevision;
  readonly rules: FixturePolicyRules;
}

export function readFixturePolicyRules(value: unknown): FixturePolicyRules | null {
  const o = fields(value, "ceiling", "proposedProvider");
  const keys = ["maxLeaseTtlMs", ...counters] as const;
  const ceiling = o && fields(o.ceiling, ...keys);
  if (!o || !ceiling || !keys.every(key => positive(ceiling[key]) && ceiling[key] <= ceilings[key])) return null;
  const p = o.proposedProvider === null ? null : provider(o.proposedProvider);
  if (o.proposedProvider !== null && p === null) return null;
  return Object.freeze({ ceiling: Object.freeze(ceiling) as FixturePolicyRules["ceiling"], proposedProvider: p });
}

export function fixturePolicyDigest(value: FixturePolicyRules): string {
  const rules = readFixturePolicyRules(value);
  if (!rules) throw new TypeError("Invalid fixture policy rules");
  return createHash("sha256").update(JSON.stringify(["align.fixture.review-rules.v1", rules])).digest("hex");
}

export function fixturePolicyStatement(revision: Omit<PolicyRevision, "fixtureProof">): Buffer {
  return Buffer.from(JSON.stringify(["align.fixture.activated-policy.v1", revision.workspaceId,
    revision.revision, revision.policyDigest, revision.activatedAtMs, revision.issuerId]));
}

/** One in-memory workspace, one explicitly injected fixture public key, no trust or persistence on restart. */
export class FixturePolicyRevisions {
  readonly #trust: { readonly issuerId: string; readonly publicKey: KeyObject; readonly workspaceId: string | null };
  #current: ActivatedFixturePolicy | null = null;

  constructor(trust: { readonly issuerId: string; readonly publicKey: KeyObject; readonly workspaceId: string | null }) {
    if (!fixtureId(trust.issuerId) || !workspace(trust.workspaceId) ||
        trust.publicKey.type !== "public" || trust.publicKey.asymmetricKeyType !== "ed25519") {
      throw new TypeError("Fixture policy trust requires an explicit Ed25519 public key and fixture identity");
    }
    this.#trust = Object.freeze({ issuerId: trust.issuerId, publicKey: trust.publicKey, workspaceId: trust.workspaceId });
  }

  get current(): ActivatedFixturePolicy | null { return this.#current; }

  activate(candidate: unknown, rulesValue: unknown, nowMs: number): boolean {
    const r = fields(candidate, "workspaceId", "revision", "policyDigest", "activatedAtMs", "issuerId", "fixtureProof");
    const rules = readFixturePolicyRules(rulesValue);
    const prev = this.#current?.revision;
    if (!r || !rules || !uint(nowMs) || r.workspaceId !== this.#trust.workspaceId ||
        !positive(r.revision) || !sha256(r.policyDigest) || !uint(r.activatedAtMs) || r.activatedAtMs > nowMs ||
        (prev && (r.revision <= prev.revision || r.activatedAtMs < prev.activatedAtMs)) ||
        r.issuerId !== this.#trust.issuerId || typeof r.fixtureProof !== "string" ||
        !/^[0-9a-f]{128}$(?![\s\S])/.test(r.fixtureProof) || r.policyDigest !== fixturePolicyDigest(rules)) return false;
    const revision: PolicyRevision = Object.freeze({ workspaceId: this.#trust.workspaceId, revision: r.revision,
      policyDigest: r.policyDigest, activatedAtMs: r.activatedAtMs, issuerId: this.#trust.issuerId, fixtureProof: r.fixtureProof });
    if (!verify(null, fixturePolicyStatement(revision), this.#trust.publicKey, Buffer.from(r.fixtureProof, "hex"))) return false;
    this.#current = Object.freeze({ revision, rules });
    return true;
  }
}
