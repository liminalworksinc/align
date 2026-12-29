# Security questionnaire answers

> Prepared 2026-10-30, for review before it is sent or published. These answer common questions from CAIQ-Lite and
> VSA Core style questionnaires about hosted Align, each with a pointer to where it is shown. "No" means no.
> Liminal Works, Inc. publishes these answers; questions go to [ops@theliminalspace.io](mailto:ops@theliminalspace.io).

The pointers name sections of the [security overview](security-overview.md), the [privacy policy](privacy-policy.md),
the [subprocessor list](subprocessors.md), the [retention schedule](../RETENTION.md) and the [DPA note](dpa.md).

## Governance and assurance

| # | Question | Answer | Detail |
| --- | --- | --- | --- |
| 1 | Do you hold a SOC 2 report or ISO 27001 certification? | No | Neither yet. A SOC 2 Type I would start when a customer requires it. Security overview, "Not yet". |
| 2 | Has an independent penetration test been performed? | No | Not yet. Security overview, "Not yet". |
| 3 | Do you have documented security policies? | Partial | This answer set, the security overview, the retention schedule, the privacy policy and the DPA. No separate policy set. |
| 4 | Is someone accountable for security? | Yes | Liminal Works, Inc.; security reports go to [ops@theliminalspace.io](mailto:ops@theliminalspace.io). |
| 5 | Do staff have background checks and security training? | Partial | No background checks. Security work is led by our Security Advisor, who holds OSCE3, OSCP and CISSP. |
| 6 | Do you have a vulnerability disclosure process? | Yes | `SECURITY.md` and [ops@theliminalspace.io](mailto:ops@theliminalspace.io). No bug bounty. |

## Data

| # | Question | Answer | Detail |
| --- | --- | --- | --- |
| 7 | Do you have an inventory of the customer data you hold? | Yes | Privacy policy, "What we collect"; security overview, "What Align stores". |
| 8 | Do you store customer source code, prompts or AI conversations? | Only selected excerpts and opt-in teammate requests | By default, transcript text and code stay on the machine. Hosted Align accepts no excerpts. A local server stores a passage only when its operator switched excerpts on and the sharer confirms one for named readers. A server also holds, when `ALIGN_V3_RELAY=1`, a user-initiated redacted review or change payload (`v3_handoffs`, up to 256 KiB) transiently for up to 72 hours while `deliverable` before clearing it on claim, denial, withdrawal, or expiry (plus up to 7 days in Fly volume snapshots when hosted). A shareable link for a person (`/app/h/<token>`, `v3_handoff_invites`) holds the sender's summary, up to 200 characters, from the start: for a message that is the whole text, and anyone who has the link can read it. The files are not on the server until that person accepts; from then on the full text with them is such a payload. <!-- docs/RETENTION.md; lib/v2/db.ts --> |
| 9 | Do you process special categories of personal data? | No | Not by design. Align holds account details, workspace structure and usage metadata. |
| 10 | Is customer data used to train AI models? | No | Align's server calls no AI model provider and trains no model. Subprocessors, "Not subprocessors". |
| 11 | Is there a published retention schedule? | Yes | [RETENTION.md](../RETENTION.md), applied by a daily job. |
| 12 | Can customers delete their data? | Yes | People delete their accounts in the app; owners delete workspaces (30-day restore, then purged; gone from snapshots within 38 days). The operator can purge a workspace at once on request. |
| 13 | Is customer data logically separated between customers? | Yes | Workspace data is keyed by workspace, and every request is authorized against the caller's membership in one policy module; a workspace the caller can't see answers 404. <!-- lib/v2/policy.ts --> |
| 14 | Is customer data stored in a known location? | Yes | United States: one Fly.io machine and volume in region `sjc` (San Jose, California). No choice of region yet. |

## Identity and access

| # | Question | Answer | Detail |
| --- | --- | --- | --- |
| 15 | Does the product support SSO (SAML or OIDC)? | No | Google and GitHub sign-in are supported; enterprise SSO is available on request. |
| 16 | Does the product support SCIM provisioning? | No | Available on request. |
| 17 | Does the product support MFA or phishing-resistant sign-in? | Partial | Passkeys (WebAuthn) are supported and phishing-resistant. MFA cannot be required per workspace yet. |
| 18 | Does the product store passwords? | No | Sign-in is by email code, Google, GitHub or passkey. |
| 19 | Are sessions limited in time? | Yes | 7 days from last use, never more than 30 days from sign-in; sign out everywhere. Security overview, "Signing in". |
| 20 | Do sensitive actions require re-authentication? | Yes | A sign-in from the last 15 minutes for holding and releasing agents, device and app approval, turning on sharing, role changes, removal, deletion, passkeys and more. |
| 21 | Is access role-based with least privilege? | Yes | Workspace roles (owner, member, viewer), team roles (lead, member) and goal visibility (private, team, workspace). |
| 22 | Is access removed promptly when someone leaves? | Yes | Removal ends workspace access, team places, device access and connected apps at once. <!-- lib/v2/lifecycle.ts --> |
| 23 | Is production access restricted and protected by MFA? | Yes | Production is reached only through the Fly.io account. Fly.io sign-in uses Google accounts with 2-Step Verification, and the GitHub accounts have two-factor enabled. |

## Encryption and secrets

| # | Question | Answer | Detail |
| --- | --- | --- | --- |
| 24 | Is data encrypted in transit? | Yes | HTTPS at Fly's edge, with plain HTTP redirected; calls to the email API and Turnstile are HTTPS. When hosted, `proxy.ts` sets `Strict-Transport-Security: max-age=31536000`, `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, and `X-Content-Type-Options: nosniff` (a full `script-src`/`default-src` CSP is still planned). |
| 25 | Is data encrypted at rest? | Yes | By Fly.io: volumes are encrypted at rest by default (Fly's control). In the application, Google and GitHub access and refresh tokens are also encrypted (XChaCha20-Poly1305); nothing else is encrypted at the application level. |
| 26 | Are credentials and tokens stored hashed? | Partial | Email codes, device tokens, refresh tokens, invite links and creation codes are stored only as hashes. Google and GitHub access and refresh tokens from sign-in are stored encrypted, though Align does not use them. Browser session tokens are stored as issued (Better Auth's default), and so is a Google ID token. |
| 27 | Are secrets kept out of source code? | Yes | Set with `fly secrets`; the image is built from an allowlisted context. |
| 28 | Are customer-managed encryption keys supported? | No | |

## Application security

| # | Question | Answer | Detail |
| --- | --- | --- | --- |
| 29 | Are requests protected against cross-site request forgery? | Yes | Cookie-authenticated writes must carry the server's exact `Origin`; cookies are `SameSite=Lax`. |
| 30 | Is there rate limiting and abuse protection? | Yes | Durable limits on sign-in codes, limits on creation, invites and pairing, caps, a disposable-domain block, and Cloudflare Turnstile when enabled. |
| 31 | Are dependencies locked and tracked? | Partial | `package-lock.json`, with the sign-in library pinned exactly. Dependabot opens weekly update pull requests for npm packages, GitHub Actions and the base image. Known-vulnerability alerts are not turned on. |
| 32 | Is code tested before release? | Yes | Integration tests start real servers and cover sign-in, authorization, the hosted edge, connected apps, budgets, and teammate requests. GitHub Actions (`app-tests.yml`) runs them on every pull request and push to `main`. Not run there: the sealed container tests of local review, and tests against real model providers. |
| 33 | Is the access of connected AI apps limited? | Yes | Read one workspace, as the person who connected them, through nine read-only tools. With the separate `changes:evidence` scope an app may also add agent-reported evidence links. |
| 34 | Are AI-agent prompt-injection risks addressed? | Partial | Text written by people is marked untrusted for AI apps. A shared session gets people's words too: the goal, the asks a team accepted, the reason of a hold and the note on a request, cut to a length, with fixed sentences that say who wrote them. The Align server wakes no agent; features a person turns on for their own computer can wake one or start one. Security overview, "Requests from browsers and AI apps". |

## Operations, logging and resilience

| # | Question | Answer | Detail |
| --- | --- | --- | --- |
| 35 | Are security events logged? | Yes | A per-workspace audit log (who, what, when), kept 1 year and readable by owners; it records approvals made without evidence. |
| 36 | Do logs avoid personal and secret data? | Yes | When hosted, the server logs no request body, address, email or code. An unexpected error logs its name and code, the route's shape without its ids, and the built file and line, never its message. |
| 37 | Are there backups? | Yes | Daily Fly.io volume snapshots, kept 7 days. No off-site backups. |
| 38 | Is there high availability or a disaster recovery plan? | No | One machine in one region, no standby; recovery is a restore from the latest snapshot, with written steps that have not been rehearsed yet. |
| 39 | Is there monitoring and alerting? | Partial | Fly checks the server's health, including that its database can be written, every 30 seconds. No alerting on top of it yet. |

## Incidents, vendors and privacy

| # | Question | Answer | Detail |
| --- | --- | --- | --- |
| 40 | Do you notify customers of a personal data breach? | Yes | Within 72 hours of becoming aware, under the DPA. No written incident runbook yet. |
| 41 | Do you publish your subprocessors and give notice of changes? | Yes | [Subprocessors](subprocessors.md); 30 days' notice with a right to object. |
| 42 | Do you offer a DPA with Standard Contractual Clauses? | Not yet | A draft is prepared and is not yet offered for signature: the Common Paper DPA with the 2021 EU SCCs and the UK Addendum. [DPA note](dpa.md). |
| 43 | Do you use third-party analytics or advertising trackers? | No | Product events are content-free and kept in Align's own database for 13 months, for the operator only. |
| 44 | Can the product run without sending data to you? | Yes | Local mode runs the Align server on the person's machine. A separately enabled decision check can send the final reply to the configured service. Local supervision and Mission Control (`align supervise`, `align top`, `align open`) run entirely on the person's machine and send nothing to Align; Mission Control's watches, cloud checks, notices and agent tools are off until the person turns them on (`align mission enable`); the optional Slack remote and pull request receipts go from that machine under the person's own accounts, and so does the optional second look of the step guard (`align guard look on`), which sends text about suspicious steps to the person's own model provider. <!-- packages/align-agent/src/supervision/paths.ts; packages/align-agent/src/supervision/ui/server.ts --> |
