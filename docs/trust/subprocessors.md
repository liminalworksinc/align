# Subprocessors

> Draft for counsel review, prepared 2026-10-30. It lists the services hosted Align uses to process personal data, as
> the code and configuration in this repository set them up. Liminal Works, Inc. publishes it; questions go to
> [ops@theliminalspace.io](mailto:ops@theliminalspace.io).

A subprocessor is a company that processes personal data for Align when Align processes data for a customer. This page
covers hosted Align only. Align in local mode (Mode L) runs on your own machine. The proposed decision choices apply to the local CLI in either mode (see "Local mode" below).

## Subprocessors

| Subprocessor | What it does for Align | Personal data it processes | Location | When it is used |
| --- | --- | --- | --- | --- |
| Fly.io, Inc. | Hosting: runs Align's one server, stores its database on an encrypted volume with daily snapshots kept 7 days, terminates HTTPS at its edge, and keeps the machine's log output | Everything hosted Align stores (see the privacy policy) | United States: region `sjc`, San Jose, California | Always, when hosted <!-- fly.toml: primary_region = "sjc", [[mounts]] snapshot_retention = 7 --> |
| The configured email API: Resend in the default configuration | Sends sign-in codes and creation-code messages | The recipient's email address and the message: a sign-in code and link, or a creation code with the recipient's name | United States | When the email settings are set (`ALIGN_EMAIL_API_URL`, `ALIGN_EMAIL_API_KEY`, `ALIGN_EMAIL_FROM`); the default configuration points at `https://api.resend.com/emails` <!-- fly.toml; lib/v2/core.mts postEmail --> |
| Cloudflare, Inc. (Turnstile) | The check that a visitor is a person, on email-code sign-in, access requests and workspace creation | What the Turnstile widget collects in the browser, the token it issues, and the visitor's IP address, which Align passes with the token | Global network; Cloudflare, Inc. is in the United States | Only when both `ALIGN_TURNSTILE_SITE_KEY` and `ALIGN_TURNSTILE_SECRET_KEY` are set <!-- lib/v2/config.ts turnstile(); lib/v2/captcha.ts sends remoteip from Fly-Client-IP --> |

## Proposed decision subprocessors

These proposed recipients are subject to founder and counsel review. The Align server makes no model requests.
For each service, the device sends the first
prompt, branch when known, saved repository alias and eligible goal ids and titles directly to the selected endpoint only when
the person turns that choice on and the workspace allows it. The provider key stays in the local worker's environment.

| Proposed subprocessor | Service |
| --- | --- |
| TypeSafe | Jev |
| OpenAI | Decisions API |
| Google | Gemini Decisions API |

A person can choose the workspace owner's configured address for the same fields. Changing the address expires
that permission on each machine. A session question requires the original provider and account under the person's
or workspace's agreement with that provider. The current integrations abstain.

## Authentication providers

For sign-in, Google and GitHub are used when a person chooses them. Align asks each for the person's
identity and nothing more: Google for `openid`, `email` and `profile`; GitHub for `read:user` and `user:email`
(Better Auth's default scopes). Align receives a name, an email address, a profile picture address and the
provider's account id. It reads no other data from either service.

| Provider | Used for | Hosts the server calls | When it is used |
| --- | --- | --- | --- |
| Google LLC | "Continue with Google" | `accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com` | Only when `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set <!-- lib/v2/config.ts googleConfigured; @better-auth/core social-providers/google --> |
| Google LLC (Firebase) | "Continue with Google" through the operator's own Firebase project, and the goals and sessions people choose to share through it: their own goals that are not private, their shared sessions' titles, agents, repository names, goals and times, workspace names, and their name and email | `www.googleapis.com`, `securetoken.googleapis.com`, `firestore.googleapis.com`. The browser also loads Google's sign-in page from the project's `firebaseapp.com` address and calls `identitytoolkit.googleapis.com` and `apis.google.com`. `securetoken.google.com` appears only as the issuer's name in a token | Only when the three `ALIGN_FIREBASE_*` settings are set. Records are sent only for a workspace a person turns on <!-- lib/v2/firebase.ts; lib/v2/firebase-share.ts; docs/v2/FIREBASE.md --> |
| GitHub, Inc. | "Continue with GitHub" | `github.com`, `api.github.com` | Only when `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are set <!-- lib/v2/config.ts githubConfigured; @better-auth/core social-providers/github --> |

## Not subprocessors

- **AI apps you connect.** When a person connects an AI app (Claude, ChatGPT, Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode) to Align, the app
  reads one workspace through Align's MCP endpoint, as that person and with their permissions. The app is that
  person's or their organization's own tool, under their own agreement with its maker, not a service Align uses.
  To learn an app's name and its allowed return addresses, Align fetches the app's public client document from the
  address the app gives (for Claude, an address on `claude.ai`). That request carries no personal data.
  <!-- lib/oauth/clients.ts CIMD; specs/align/mcp.md -->
- **Font hosting.** Align's fonts are downloaded when the app is built and served from Align's own address, so a
  page view sends nothing to a font service. <!-- app/layout.tsx next/font/google self-hosts at build -->
- **Analytics.** Align uses no third-party analytics, tracking or advertising service. Its product funnel events are
  counted in its own database.

## Proposed model limit checks

Align does not provide a default model recipient. The workspace owner sets the service address. Before enabling checks, a machine
owner sees the address and what it will receive. A new address revision requires fresh consent. The CLI sends the limited input directly under the agreement covering that endpoint.
Any recipient that processes data on Align's behalf must be approved, added to this list and disclosed before use.

## Every external host the hosted server can call

| Host | Who | Why |
| --- | --- | --- |
| `api.resend.com` | Resend | Sending email, in the default configuration (any https email API can be configured instead) |
| `challenges.cloudflare.com` | Cloudflare | Checking a Turnstile token (the browser also loads the widget from here) |
| `accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com` | Google | Google sign-in |
| `www.googleapis.com`, `securetoken.googleapis.com`, `firestore.googleapis.com` | Google (Firebase) | Google sign-in and shared records through the operator's Firebase project, when it is configured |
| `github.com`, `api.github.com` | GitHub | GitHub sign-in |
| The address an AI app names as its client document | The app's maker | Reading the app's public name and return addresses, never sending personal data |

## Local mode

In local mode the database stays in `data/v2/align.sqlite` on the person's own machine. Sign-in codes are printed on
that machine, not emailed, and the bot check is off. The local server reaches the internet only to sign in with
Google or GitHub, if the person configured them, to share the goals and sessions the person chooses through a Firebase
project they configured, and to read the client document of an AI app the person connects.
Setting it up downloads npm packages, and its fonts from Google (`fonts.googleapis.com`, `fonts.gstatic.com`) when the
pages are first built. The usage reports that Next.js, the framework, sends to its maker by default are turned off in
every script Align ships after version 0.5.0; in 0.5.0 and earlier, set `NEXT_TELEMETRY_DISABLED=1` to turn them off. <!-- package.json; scripts/next.mjs; scripts/quickstart.mjs -->
Liminal Works, Inc. receives nothing from a local server. <!-- lib/v2/mail.ts; lib/v2/config.ts turnstile() is hosted only -->

For local BYOK supervision (`align on`), the CLI sends requests the person approved, with known secret formats removed on
this computer, directly to the provider they configure: OpenAI (`api.openai.com`), Anthropic (`api.anthropic.com`), or a
user-configured OpenAI-compatible HTTPS or loopback endpoint (such as Ollama, vLLM, or LM Studio). Those providers are
used under the person's own API key and agreement, not as Align subprocessors. Once a person turns on the step guard's
second look (`align guard look on`), questions about suspicious steps go to the same provider without an approval for
each one, up to a daily limit. They hold the person's last request, the step, recent steps and parts of files, with known
secret formats removed. <!-- packages/align-agent/src/supervision/step-guard/look-service.ts -->

For watches and phone approvals (`align watch`, `align remote slack`), once the person has turned Mission Control on
(`align mission enable`), Align's background service on the person's
machine connects to Slack with a Slack app the person creates: it calls `slack.com` over HTTPS and holds a Socket Mode
connection to the host under `slack.com` that Slack names. The app's two tokens are kept in a private file on that
machine and are sent only to Slack. A card for a held send shows its channel, a masked recipient, its subject line and
which checks held it; an alert shows a short title and summary. Known secret formats and email addresses are removed from
that text and home folder paths are masked. A card or alert never carries the body of a held send, text from a watched
file, or a CI log. Slack is used under the person's own workspace and agreement, not as an Align subprocessor. Watches
on pull requests and CI runs read GitHub through the person's own `gh` login, and lease checks on cloud virtual
machines read Google Cloud through the person's own `gcloud` login; Align stores no GitHub or Google Cloud credential
and changes nothing on either. The hosted server calls no new host for any of this.
<!-- packages/align-agent/src/supervision/remote/slack.ts, remote/remote-text.ts, platform/gh.ts, platform/gcloud.ts -->

Pull request receipts (`align update --post-pr`, `align audit --post-pr`) are posted only when the person runs the
command and confirms the exact text with their approval key. The CLI then posts one comment on that pull request on
`github.com`, and updates the same comment on the next post, through the person's own GitHub CLI (`gh`) login, from
the person's machine. The text holds what Align recorded about the mission or repository, with known secret formats, email
addresses and home folder paths removed or masked, and a term the person blocked stops it. The Slack remote likewise connects from the person's
machine. Neither GitHub nor Slack is an Align subprocessor for this, and the hosted server calls no new host for either.
<!-- packages/align-agent/src/supervision/engine/gh-comment.ts, update-cli.ts, audit-cli.ts, remote/slack.ts -->

## Changes to this list

Liminal Works, Inc. will update this page at least 30 days before a new subprocessor starts processing personal data, and
will email customers who have signed the DPA, or who ask for notice at [ops@theliminalspace.io](mailto:ops@theliminalspace.io). A customer may object
within those 30 days, as the DPA describes. In an emergency (for example, to keep the service running when a
provider fails), a replacement may start sooner; customers are then told as soon as possible, with the same right to
object.
