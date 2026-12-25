---
name: Interface
summary: The screens people use in Align, what each role can see and do on them, and which endpoint each action calls.
kind: area
---

# Interface

Align's web interface is the public landing page and interactive Northstar control-loop preview at `/`, the web app under `/app`, plus the OAuth consent page that connected AI apps send people
to. Everyone signs in as a person (Google, GitHub, an email one-time code or a passkey); nothing is reached with a
shared passcode. `/` renders the public landing and interactive Northstar preview with zero cookies (200) and links to `/app/sign-in`, `/privacy`, and `/trust`. Every path under `/app` is served in Mode L and when hosted (the routes for teammate requests, `/app/h/<token>`, `/app/approval-key` and `/app/relay`, require `ALIGN_V3_RELAY=1`).

Each page reads the `/api/v2` endpoints it needs when it loads and reloads them after each of its own actions; pages
do not poll, except the Home: its first-run card checks the Apps endpoint while it is shown, and while the Home stays
open it reads again at most once a minute (see "Workspace Home"). A page shows only the controls the server would accept from the signed-in person: their workspace role
(`owner`, `member` or `viewer`), their team role (`lead` or `member`), whether they own a goal or are in its approval
set, and the `can` flags the server returns on alignments and change requests. "Pod" is stored data only: every
screen says "team".

Budget figures and records use readable UTC dates and read times as specified in `budgets`. Other screen times read the same way, in the person's locale: month, day and minute ("Nov 13, 4:25 PM"), with the
year only when it is not this year ("Oct 2, 2025, 9:05 AM"), never a numeric date and never seconds (LIM-2513 journey
pass: the goal page, Requests and the value card said "11/13/2026, 4:25:49 PM" while Home and the review drawer said
"Nov 13, 4:25 PM"). A duration ("18 seconds") is not a time and keeps its seconds.

| Route | Screen | Who uses it | Purpose |
| --- | --- | --- | --- |
| `/` | Public landing & preview | Anyone, signed in or not | Renders the public Align landing page and interactive Northstar control-loop preview (zero cookies) with links to `/app/sign-in`, `/privacy`, and `/trust` |
| `/app/sign-in` | Sign in | A signed-out person | Sign in with Google, GitHub, an email code or a passkey |
| `/app/request-access` | Request access | Anyone, signed in or not | Ask the operator for a creation code (hosted) |
| `/app` | Your workspaces | A signed-in person | List and create workspaces, restore a deleted one; first run offers the Northstar sample |
| `/app/inbox` | Teammate requests (a tab under Agents) | A signed-in person | View incoming and outgoing teammate code reviews and edit requests, approve once, save standing rules, or decline; see and take back one's own unanswered links; what is left to do on the person's computer before a request can reach it |
| `/app/h/<token>` | Shareable handoff invite | Anyone with a link (`ALIGN_V3_RELAY=1`) | See who sent what kind of request, its summary and where its text is, then accept (and join the workspace) or decline; after an accept, what is left to do on the person's computer |
| `/app/approval-key` | Approval-key confirmation | A signed-in person (recent sign-in, `ALIGN_V3_RELAY=1`) | Confirm the approval key a device made, with what approves with it: "Touch ID on this Mac", "Passkey" or "Passphrase" |
| `/app/account` | Your account | A signed-in person | See the account, link Google or GitHub, manage passkeys, sign out everywhere, delete the account |
| `/app/device` | Connect a device | A signed-in person (recent sign-in) | Approve the code that `align login` printed |
| `/app/devices` | Your devices | A signed-in person | List and revoke paired devices, and give one a workspace |
| `/app/invite/<token>` | Workspace invite | The invited person | Join a workspace (and team) from an invite link |
| `/app/w/<ws>` | Home | Workspace members | What needs the person, what waits on others and what is done; what changed since they last looked; the active goals |
| `/app/w/<ws>/goals` | Goals tab | Workspace members | Goals the person can read; create a goal |
| `/app/w/<ws>/goals/<goal>` | Goal page | Workspace members | One goal: versions, tree, new version, alignment request, proposals |
| `/app/w/<ws>/people` | People tab | Workspace members | Members and roles, invites, teams (rename, archive), what sharing is allowed, the workspace's name, leaving, deleting the workspace |
| `/app/w/<ws>/sessions` | Agents | Workspace members | The sessions the team shares: who runs each, its goal and which version it has, last heard, stop and resume; hold every agent on a goal |
| `/app/w/<ws>/alignments` | Alignments tab | Workspace members | Alignment requests the person is part of |
| `/app/w/<ws>/requests` | Proposals tab | Workspace members | Proposals (change requests): waiting on me, waiting on others, decided, all |
| `/app/w/<ws>/asks` | Asks tab | Workspace members | What teams were asked to do: waiting on me, my teams', mine, others; record and import asks |
| `/app/w/<ws>/spend` | Spend | Workspace members | Estimated cost and tokens of the last 30 days or all time, agent time against targets, the team's budget; by goal, team or session |
| `/app/w/<ws>/apps` | Apps tab | Workspace members | Connected AI apps and how to connect one |
| `/app/w/<ws>/work` | Work | Workspace members | What Align knows about the work behind a decision: its evidence, what Align sent, the agents on the goal and connected apps' goal reads (`?goal=<goal>&cr=<id>` leads with that decision, `?goal=<goal>` with the goal's open or latest one; bare, an index of goals) |
| `/app/w/<ws>/record` | History | Workspace members | What Align recorded, one sentence for each event, 50 at a time; with `?cr=<id>` it is titled "Proposal" and the review leads, its history follows (`?goal=<goal>` narrows it) |
| `/app/w/<ws>/decisions/<goal>/<id>` | Decision | Workspace members | One change request as a decision: where it is and who decides, its actions, the request, its change and evidence, and links to its record, its work and the goal dependencies |
| `/app/w/<ws>/dependencies` | Goal dependencies | Workspace members | Each goal under the goal it contributes to, with what it depends on; choose one for its details and to compare its versions |
| `/privacy` | Privacy policy | Anyone, signed in or not | Align's privacy policy (public, also when hosted) |
| `/trust` | Trust | Anyone, signed in or not | Security overview, subprocessors, retention, DPA, questionnaire answers and contact |
| `/oauth/authorize` | Connect <app> to Align | A person connecting an AI app (recent sign-in) | Grant an AI app read-only access to one workspace as themselves (or, when the app asks, read access plus agent-reported evidence links) |
| (any) | Error page | Anyone | Plain error with Try again |

Navigation: every `/app` page except sign-in has, at 1024 px and wider, a left rail with the **Align** mark (a link to
`/app`) and, at narrower widths, a top bar with the mark, the workspace's name and a **Menu** button that opens the same
navigation as a sheet (focus moves into it, Escape closes it and returns focus to **Menu**). It starts with the
workspace switcher and the person's role there ("You are an owner", "You are a member" or "You are a viewer"). Inside a
workspace the menu has three items, and each opens with its tabs above the page: **Home** (Home, Goals, Proposals,
Alignments, Asks; Work and Dependencies while one of them is open), **Agents** (Agents, Apps, Your computers, Teammate
requests) and **Spend** (Spend, and History for workspace owners). Below them is **Propose a change**, for anyone who is
not a viewer once there is a goal they can see, and at the foot are **People**, **Account**, **Sign out**, the person's
name (email on hover) and the appearance setting. The Work, Dependencies and decision pages are opened from a goal or a
decision, not from this navigation. "Menu numbers" below says what the numbers beside **Home** and **Teammate requests**
count. Above the page, a person with no passkey who has not dismissed the offer sees the add-a-passkey prompt. Opening a
workspace (from the list, the switcher, a new workspace, the sample or an invite) lands on its Home.

### Requirement: One menu with one name for each thing

The menu and the browser tab SHALL use the same name for the same page: Agents for `/sessions`, Spend for `/spend`,
Teammate requests for `/app/inbox`. Agents and Spend are also the titles on those pages. Your computers and Teammate requests live outside `/app/w/<ws>`; opened
from a workspace's tabs, their address names it (`?workspace_id=<ws>`) and the frame keeps that workspace's menu. Every
address used before SHALL keep working. On every page the first press of Tab SHALL offer **Skip to the page**, which
moves the keyboard past the menu.

#### Scenario: The menu, the page and the browser tab agree

- **WHEN** a person opens Agents, Spend and Teammate requests from the menu, and presses Tab once and Enter (`scripts/test-agents-pages.mjs`, part "the menu")
- **THEN** each browser tab and current menu item, and the title on Agents and on Spend, have one name, the address `/app/inbox` still opens, and the keyboard is in the page

### Requirement: Menu numbers

Beside **Home** the menu SHALL show how many things need this person: the number in Home's heading, less the declined
proposals they have opened in this browser, with "+" when some of it could not be read. Beside **Teammate requests** it
SHALL show how many requests wait for their answer; Home's number counts those too. Both come from
`GET /api/v2/workspaces/<ws>/menu`, which makes Home's reads and answers with the counts only, and are read when a page
opens, when the live stream says Home's list moved, and when the person comes back to the window. No number shows for zero, or while there is none to show.

#### Scenario: The number is the one Home shows

- **WHEN** a proposal waits for a goal's lead, who opens Home and then Goals, and it is withdrawn while Goals is open (`scripts/test-agents-pages.mjs`, part "the menu")
- **THEN** the menu's number beside Home equals the number in Home's heading on both pages, and falls by one on the open page

### Requirement: Every action says what it did

After an action the page SHALL say what happened in one line that is shown for about 8 seconds (longer
while the pointer or the keyboard is on it, with **Dismiss**) and read out by a screen reader: the words the action gives
("Budget saved."), or "Done: <the button's name>.". It outlives a change of page. When the control the person used goes
away or is replaced (Stop becomes Resume, a row goes), the keyboard SHALL keep a place: a notice the action left on the
page, else the control if it is still there, else that line, from which the next Tab continues where the person was. An action
that finishes by itself after a sign-in does the same, though nothing was pressed on that page. A
press that only shows more, and takes its own button away, keeps the place too: **Show more** under a long list goes on
at the first row it adds. What takes the control's place elsewhere on the page (the banner with **Release**, after a
**Hold**) comes into view. The line SHALL NOT cover what the person needs next: on a window of 1024 px and wider it is at
the bottom, and a control that Tab moves to is scrolled clear of it; on a smaller one, where the keyboard on the screen
covers the bottom, it is at the top. This is part of the shared action helper (`useAction`,
`app/app/_ui/action-status.tsx`), so every action that goes through it has it.

#### Scenario: The line is out of the way

- **WHEN** a setting is saved at 390 px and the next button is at the bottom of the window; and at 1440 px a person goes
  on with Tab to the end of the page while the line is shown (`scripts/test-agents-pages.mjs`, part "the line is out of
  the way")
- **THEN** a finger on that button presses it, and every control Tab reaches is above the line
- **WHEN** a person holds a goal in a window of 320 by 480 px, which has no room for the whole banner beside the line
- **THEN** the page moves to the banner, and its first words and **Release** are not under the line

#### Scenario: Release, and the button is gone

- **WHEN** a person presses **Release** with the keyboard (`scripts/test-agents-pages.mjs`, part "release")
- **THEN** the page says "Released: “<goal>”. ..." in its live region, and the keyboard is not at the top of the page

#### Scenario: Show more, by keyboard

- **WHEN** a person with 60 agents presses **Show more** under the first 50 (`scripts/test-agents-pages.mjs`, part "many agents")
- **THEN** all 60 are listed and the keyboard is on the 51st

### Requirement: The app asks in the page

Before something that cannot be taken back, or that takes something from another person, the page SHALL ask in the page,
never in the browser's own box: what will happen, the same action again, and **Cancel**. Escape cancels, and the keyboard
goes back to the button. For a deletion the keyboard starts on **Cancel**.

#### Scenario: Deleting a session's shared history

- **WHEN** a person presses **Delete shared history** on their session, then the same button in the question (`scripts/test-agents-pages.mjs`, part "no browser dialogs")
- **THEN** the page asks what the deletion does with the keyboard on **Cancel**, no browser box opens, and after the second press the row is gone and the keyboard keeps a place

### Requirement: Root path renders the public landing and Northstar preview

The server SHALL answer `/` with 200 and zero cookies, rendering the public Align landing page and interactive Northstar
control-loop preview with links to `/app/sign-in`, `/privacy`, and `/trust`. When hosted, `/new` SHALL redirect to `/app`,
so a v1 invite link leads to sign-in and the creation-code field. It SHALL serve no other page outside `/`, `/app`,
`/oauth/authorize`, and the public trust pages `/privacy` and `/trust`.

The first screen of `/` SHALL say who Align is for, why it matters now and what it does, and the page SHALL name what
Align does not do, with a link to the README's limits section, which wins wherever the two differ. The page's sticky
header SHALL never cover the preview: it leaves out **Try the preview** below 1024 pixels and **Request access** below
768, where they would take a second row; the buttons under the headline have both.

The preview SHALL follow the product's own rules: a change launches only after someone approves it, and only **Release
the hold** ends a hold. It SHALL show the plan version of each of its two sample agents (Claude Code and Codex), and
word a delivered version as "In the agent's context", which is what the `applied` receipt means (`docs/v2/WIRE.md`).
It SHALL say a version arrives when the `align` agent delivers it to those two apps
(`packages/align-agent/src/adapters/hot.ts`). The page SHALL name both ways a hold ends: a release, or
`align stop-sharing` run at that computer. **Stop sharing** on the web is not one: the hold stays until it is released.

#### Scenario: Opening the root

- **WHEN** anyone opens `/` in Mode L or hosted
- **THEN** the response is 200 with zero cookies and renders the public landing page and interactive Northstar preview with links to `/app/sign-in`, `/privacy`, and `/trust`

#### Scenario: The preview by keyboard

- **WHEN** a person moves through the Northstar preview's three steps with the keyboard (`scripts/test-v2.mjs` "tabs (Chrome): ...")
- **THEN** the steps are one tab stop; the left and right arrow keys, Home and End move to a step and show it, wrapping at the ends; the panel is named by its step; a decision in the preview is said once to a screen reader; and a **Next** button leaves the keyboard on the step it opens. The public site's install switcher (`site/`) works the same way

#### Scenario: The public site's preview

- **WHEN** a person presses the public site's three preview buttons (`site/`), in order or not (`scripts/test-v2.mjs` "public site (Chrome): ...")
- **THEN** sending before an approval is refused, and an approval alone leaves both sample agents on version 1; sending moves both to version 2, in the words of the delivery note; a hold blocks each agent's next edit in the words of the refusal, and only its release ends it; a version sent during a hold reaches both when the hold ends, ahead of the note that it ended; on a 390x844 phone the refusal is on the screen under the buttons, and on a shorter one the page moves just far enough to show it with its button; at 360, 375 and 390 pixels nothing on the page is cut off

#### Scenario: What the public site says of apps and releases

- **WHEN** an app's adapter or the release that `scripts/install.sh` installs changes (`scripts/test-v2.mjs` "public site: it says when ...")
- **THEN** the check fails until the page says again when a new version reaches each of its five apps, as their adapters do, and the page and `docs/roadmap/README.md` name no other release

#### Scenario: Launching a change nobody approved

- **WHEN** a person opens the preview's second step before approving the change (`scripts/test-v2.mjs` "landing preview (Chrome): a change nobody approved can't be launched ...")
- **THEN** the button is off and reads "Approve first, then launch", with a link back to the first step; pressing it changes nothing

#### Scenario: Ending a hold in the preview

- **WHEN** the sample goal is on hold and a person approves the change, launches it or presses the button that already launched it (`scripts/test-v2.mjs` "landing preview (Chrome): only Release the hold ends a hold ...")
- **THEN** both agents stay blocked until the person presses **Release the hold**

#### Scenario: What reaches the two sample agents

- **WHEN** a person approves the change, launches it and holds the goal (`scripts/test-v2.mjs` "landing preview (Chrome): both sample agents show their version ..." and "... word for word what the align agent gives a session ...")
- **THEN** approving leaves both agents on version 1, launching moves both to version 2, and the hold blocks their next edit; each result is said once to a screen reader; the note and the refusal are the words the `align` agent gives a real session; and the goal's limit always reads "Must not: ..."

#### Scenario: When a launched version arrives

- **WHEN** a person launches the change (`scripts/test-v2.mjs` "landing preview (Chrome): a launched version is said to reach both sample agents ...")
- **THEN** the page says both agents get it at their next prompt or tool call; if the goal is on hold, at their next prompt, because a refused tool call carries no note

#### Scenario: The cards under the preview

- **WHEN** a person reads the preview and the cards under it (`scripts/test-v2.mjs` "landing page (Chrome): the preview and the cards name both ways a hold ends ...")
- **THEN** they learn that a goal is the plan their agents work from, that its owner can save a version directly, that the app decides when an agent gets a version, and that a hold lasts until someone releases it or the person at that computer runs `align stop-sharing`

#### Scenario: The preview on a phone

- **WHEN** a person goes through the preview on a 390x844 phone (`scripts/test-v2.mjs` "landing preview (Chrome): on a phone, each press shows what it did ...")
- **THEN** each press brings both agents and what they were told, or what happens to the request, onto the screen under the header, with the next button to press; on a larger screen, where they already show, nothing moves

#### Scenario: The header and the preview

- **WHEN** a person presses **Try the preview**, signed in or signed out, on a screen 320 to 1280 pixels wide (`scripts/test-v2.mjs` "landing page (Chrome), signed in: ..." and "landing page (Chrome), hosted, signed out: ...")
- **THEN** no part of the preview is under the header

#### Scenario: A button that turns off

- **WHEN** a person presses **Approve the change**, **Launch version 2** or an answer to the request with the keyboard (`scripts/test-v2.mjs` "landing preview (Chrome): the keyboard stays on the button it pressed ..." and "... a button that is off does nothing when pressed ...")
- **THEN** the button turns off, the keyboard stays on it, and pressing it again, or another answer, changes nothing

#### Scenario: Answering the sample edit request

- **WHEN** a person presses **Allow once**, **Always allow edit requests** or **Decline** in the preview's third step (`scripts/test-v2.mjs` "landing preview (Chrome): a teammate's edit request allowed once ...")
- **THEN** the page says what that answer does in the product: allowed once, the request is delivered and changes no files; only a permission that stays mentions a draft branch, which the person turns on separately; declined, none of its contents left the sender's computer

#### Scenario: Retired pages

- **WHEN** someone opens `/setup` or `/w/<id>`, or `/new` in Mode L
- **THEN** the server answers 404; no page offers passcodes, role cards or **Switch team**

#### Scenario: A v1 invite link

- **WHEN** anyone opens exactly `/new` on a hosted server, with or without a query
- **THEN** the response redirects to `/app` with no query; `/new/x` and `/newx` stay 404

#### Scenario: Sign-in names the creation code

- **WHEN** anyone opens the sign-in page of a hosted server with `ALIGN_CREATION=codes`
- **THEN** it says "Have a creation code? Sign in first, then enter it to create a workspace."

#### Scenario: Someone opens an invite link signed out

- **WHEN** a signed-out visitor opens `/app/invite/<token>`
- **THEN** the sign-in page says "This link is an invite to a workspace on Align. Sign in with the email address the
  invite was made for.", names neither the workspace nor the address, leaves out the lines about creation codes and
  requesting access, and returns to the invite after sign-in

### Requirement: Signed-out visitors are sent to sign-in

Every `/app` page other than `/app/sign-in` and `/app/request-access` SHALL send a signed-out visitor to
`/app/sign-in?next=<page>`, and
`/oauth/authorize`, once the request itself is valid, SHALL show a signed-out visitor a **Sign in** link to
`/app/sign-in?next=<this /oauth/authorize URL>` (as the `mcp` part specifies); sign-in SHALL return only to an `/app`
path or an `/oauth/authorize` URL, falling back to `/app` for anything else.

#### Scenario: Deep link while signed out

- **WHEN** a signed-out person opens `/app/w/<ws>/requests`
- **THEN** they land on `/app/sign-in?next=%2Fapp%2Fw%2F<ws>%2Frequests` and, after signing in, on the Proposals tab

#### Scenario: Foreign next

- **WHEN** `next` is `https://evil.example/`, `//evil.example` or any path outside `/app` and `/oauth/authorize`
- **THEN** sign-in sends the person to `/app`

#### Scenario: Session ends while a page is open

- **WHEN** a read an open page makes by itself, or a form sent from it, is answered 401 (`scripts/test-agents-pages.mjs`, part "signed out while a page is open")
- **THEN** the page stays as it is, with what the person typed, and a line over it says "You are signed out. This page stays as it is, with what you typed." with **Sign in again in a new tab**; when they come back to it signed in, the line goes; when someone else has signed in meanwhile, the page is read anew for them
- **AND** a **Hold**, **Release**, **Stop agent**, **Resume agent** or request, which is kept through the sign-in, goes to `/app/sign-in?next=<current path>` ("Recent sign-in prompt"), and **Sign out**, **Sign out everywhere** and deleting the account take this browser's other tabs to `/app/sign-in`

### Requirement: Sign-in screen

The `/app/sign-in` page SHALL offer **Continue with Google** and **Continue with GitHub** only when that provider's
client id and secret are configured, and SHALL offer the email-code form whenever email sign-in is available (always
in Mode L; when hosted, whenever the email settings are set, as the `workspaces` part specifies); a person who is
already signed in SHALL be sent straight to `next`, unless the URL carries `reauth=1`, which shows the form anyway.
When hosted with `ALIGN_CREATION=codes` it SHALL link to `/app/request-access`, and when the bot check is on it SHALL
render one Turnstile widget for the email-code form, sending its token with each send and sign-in and asking for a new
one after each try.

In every mode the page SHALL say above the sign-in choices what Align does and for whom, and link below them to the
landing page (`/`, **See how Align works**) and to the source code on GitHub; `/app/request-access` SHALL do the same
around its form.

#### Scenario: A newcomer at the door

- **WHEN** someone who has never heard of Align opens `/app/sign-in` or `/app/request-access`, on a local or a hosted server (`scripts/test-v2.mjs` "... the sign-in and request-access pages say what Align does and for whom ...")
- **THEN** the card opens with "For engineering teams that run several coding agents at once. Align delivers the approved plan to the sessions your team shares, and can stop an agent before its next edit." and, below the form, links to `/` and to the source code

#### Scenario: Social sign-in

- **WHEN** a person presses **Continue with Google**
- **THEN** the page posts `{provider:"google", callbackURL:<next>, errorCallbackURL:"/app/sign-in"}` to `POST /api/v2/auth/sign-in/social` and follows the returned URL; an error is shown in red at the bottom of the sign-in card

#### Scenario: Neither provider configured

- **WHEN** neither Google nor GitHub is configured (in Mode L, or hosted with the email settings set)
- **THEN** the page shows only the email-code form; it never says that no sign-in method is configured

#### Scenario: Request access link and bot check

- **WHEN** a hosted server with `ALIGN_CREATION=codes` and both Turnstile keys serves `/app/sign-in`
- **THEN** below the form the card says "New to Align? **Request access**" (a link to `/app/request-access`), and the email-code form shows the Turnstile widget; **Send code** and **Sign in** stay disabled until it gives a token, and a refused check shows "Complete the check that you are a person, then try again." or "The check that you are a person didn't pass. Try it again."; Mode L shows neither

#### Scenario: Test identity provider

- **WHEN** the server runs with `ALIGN_TEST_IDP=1` (never when hosted)
- **THEN** the page also shows "Test sign-in (this machine only)" with **Sign in** and **Create a test account** (name, email, password of at least 8 characters), posting to `POST /api/v2/auth/sign-in/email` or `POST /api/v2/auth/sign-up/email`; without the flag that section is absent

### Requirement: Passkey sign-in

The sign-in page SHALL offer **Sign in with a passkey** and passkey suggestions in the email field (WebAuthn
conditional mediation, `autocomplete="email webauthn"`) whenever the page is served from the passkey relying party's
host, and on any other host SHALL say where passkeys work instead, after the sign-in form: signing in at the other
address is a second sign-in.

#### Scenario: Button

- **WHEN** a person presses **Sign in with a passkey** and picks a registered passkey
- **THEN** the page gets `/api/v2/auth/passkey/generate-authenticate-options`, asks the browser for the passkey, posts the answer to `/api/v2/auth/passkey/verify-authentication` and on success navigates to `next`; a cancelled request shows "Passkey sign-in was cancelled.", a passkey Align doesn't know shows "That passkey isn't registered with Align. Sign in another way, then add it from your account page."

#### Scenario: Autofill

- **WHEN** the email step is shown in a browser that supports conditional mediation and the person picks a passkey from the email field's suggestions
- **THEN** the page signs them in the same way and navigates to `next`; nothing happens until they pick one

#### Scenario: Mode L at 127.0.0.1

- **WHEN** the sign-in page is opened at `http://127.0.0.1:<port>` in Mode L
- **THEN** it has no passkey button and says, after the form, "Passkeys work only at http://localhost:<port> (a passkey needs a domain name, and this address is a number). You would sign in there separately.", with a link that takes the email, the code and `next` along (`scripts/test-v2.mjs` "sign-in page (ui): at 127.0.0.1 ...")

### Requirement: Email code sign-in form

The sign-in page SHALL sign a person in with a 6-digit email code in two steps, **Send code** and **Sign in**, and
SHALL sign in only on a POST that the person submits; opening a sign-in link SHALL only fill the form.

#### Scenario: Send a code

- **WHEN** a person types their email and presses **Send code**
- **THEN** the page posts `{email, type:"sign-in"}` to `POST /api/v2/auth/email-otp/send-verification-otp`, then shows "If this email can sign in to Align, a 6-digit code is on its way. It works for 5 minutes." (the same text whether or not an account exists), a 6-digit "Code" field, **Sign in**, **Send a new code** and **Use another email**

#### Scenario: Enter the code

- **WHEN** the person types the 6 digits and presses **Sign in**
- **THEN** the page posts `{email, otp}` to `POST /api/v2/auth/sign-in/email-otp` and on success navigates to `next`; **Sign in** is disabled until the field holds exactly 6 digits

#### Scenario: Code refused

- **WHEN** the code is wrong, expired, or has used up its 3 attempts
- **THEN** the page shows "That code didn't work. Check it and try again.", "That code has expired. Send a new one." or "Too many wrong tries. Send a new code." respectively, and stays on the code step

#### Scenario: Email that cannot sign in

- **WHEN** the server is hosted, the code's email has no account, no invite for it is pending, and it is not the
  `ALIGN_FIRST_OWNER_EMAIL` address while the server has no account yet
- **THEN** sign-in fails and the page shows "This email can't sign in here yet. Ask a workspace owner to invite you."

#### Scenario: Too many codes

- **WHEN** sending is refused with 429 (more than 3 sends for that email in 10 minutes, or, hosted, more than 10 from this client in an hour; see "Email code send limits")
- **THEN** the page shows the server's message, which says how long to wait ("Too many codes were sent. Try again in <n> minutes."), and sends nothing; for Better Auth's own per-minute limit it says the same from its retry header

#### Scenario: Link from the email

- **WHEN** a person opens `/app/sign-in?email=<email>&code=<code>` (with or without `next`)
- **THEN** the page shows the code step with both fields filled and does not sign in until the person presses **Sign in**; `email` alone fills only the email field

#### Scenario: Mode L hint

- **WHEN** the page is served in Mode L
- **THEN** the code step adds "On this machine the code is not emailed: it is printed in the terminal running Align and saved in `<data>/v2/sign-in.txt`. Run `npm run sign-in-link` to get a new one (with `PORT=<port>` in front when Align runs on a port other than 3100)." Being on loopback never signs the person in

### Requirement: Account screen and provider linking

The `/app/account` page SHALL show the signed-in person's name and email and the sign-in methods linked to the
account, and SHALL let the person link Google or GitHub explicitly; accounts are never linked implicitly.

#### Scenario: Link GitHub

- **WHEN** GitHub is configured, not yet linked, and the person presses **Link GitHub**
- **THEN** the page posts `{provider:"github", callbackURL:"/app/account", errorCallbackURL:"/app/account"}` to `POST /api/v2/auth/link-social`, follows the returned URL, and on return lists GitHub with a green "linked" pill under "Ways you can sign in"

#### Scenario: Linked methods

- **WHEN** the page loads
- **THEN** it reads `GET /api/v2/auth/list-accounts` and lists "Email code" (whenever email sign-in is available), each linked provider and, for a test account, "Test password (this machine only)"; a provider that is not configured on this server, or is already linked, has no **Link** button

#### Scenario: Provider account already in use

- **WHEN** linking fails because that Google or GitHub account belongs to another Align account
- **THEN** the provider sends the person back to `/app/account?error=<code>` and the page shows "That account is already linked to another Align account, so nothing was linked." (other link failures show "Linking didn't work (<code>). Nothing was linked."); nothing is linked

### Requirement: Account passkeys

The `/app/account` page SHALL list the person's passkeys under "Passkeys" with each one's name ("Unnamed passkey"
when it has none), when it was added and when it was last used ("not used yet" before its first sign-in), and SHALL
let the person add, rename and delete passkeys.

#### Scenario: Add a passkey

- **WHEN** the person, on the relying party's host, optionally types a name and presses **Add a passkey**
- **THEN** the page runs Better Auth's passkey registration (`/api/v2/auth/passkey/generate-register-options`, the browser's passkey dialog, `/verify-registration`), then names the new passkey with `PATCH /api/v2/account/passkeys/<id>` if a name was given (a name of only spaces or invisible characters is none), and lists it; a cancelled dialog shows "Adding a passkey was cancelled. Nothing was added."

#### Scenario: Naming a new passkey fails

- **WHEN** the person adds a passkey with a name of only invisible characters (U+200B U+2060), and, another time, adds one whose naming request fails (`scripts/test-v2.mjs` "c14 C14-2 and C14-3 (ui, E2E-WEB cycle 14): ...")
- **THEN** the first is added unnamed with no naming request and no error; for the second the card says "The passkey was added, but naming it didn't work. Rename it below." and the list is reloaded whatever the naming did, so it shows the new passkey ("Unnamed passkey") to rename, never "No passkeys yet." (E2E-WEB cycle 14 C14-3)

#### Scenario: Rename and delete

- **WHEN** the person presses **Rename**, edits the name and presses **Save**, or presses **Delete** and confirms "Delete the passkey "<name>"? It will no longer sign you in to Align."
- **THEN** the page calls `PATCH /api/v2/account/passkeys/<id> {name}` or `DELETE /api/v2/account/passkeys/<id>` and reloads the list

#### Scenario: Another host

- **WHEN** the page is opened at `http://127.0.0.1:<port>` in Mode L, or in a browser without WebAuthn
- **THEN** instead of the add form it says "Passkeys work only at http://localhost:<port>, because a passkey needs a domain name and this address is a number. Open Align there and sign in to add or use one." or "This browser can't use passkeys."

### Requirement: Add-a-passkey prompt

Every `/app` page with the top bar, except `/app/account`, SHALL show under it, to a person the server reports as due
for the prompt and only on the passkey host (Mode L: `localhost`, never `127.0.0.1`, where a passkey can't work), "Add a passkey to sign in with your fingerprint, face or device PIN instead of an email code. A passkey
can't be phished." with an **Add a passkey** link to `/app/account#passkeys` and **Not now**.

#### Scenario: No prompt where passkeys can't work

- **WHEN** a person due for the prompt opens `/app` at `http://127.0.0.1:<port>` in Mode L
- **THEN** no prompt is shown; at `http://localhost:<port>` it is

#### Scenario: Not during the first run

- **WHEN** a person signs in for the first time, creates a workspace and opens its pages, and later signs in again (`scripts/test-v2.mjs` "passkey prompt (ui): ...")
- **THEN** no prompt is shown until they have shared a session or signed in again (`workspaces` "Add-a-passkey prompt state")

#### Scenario: Not now

- **WHEN** the person presses **Not now**
- **THEN** the prompt disappears and the page calls `DELETE /api/v2/account/passkey-prompt`, so no page shows it to them again

### Requirement: Sign out everywhere button

The `/app/account` page SHALL offer **Sign out everywhere** with two unticked options, "Also unpair all my devices"
and "Also disconnect all my AI apps, in every workspace".

#### Scenario: Sign out everywhere

- **WHEN** the person ticks any options, presses **Sign out everywhere** and confirms "Sign out of Align on every browser, this one included[, and unpair all your devices][ and disconnect all your AI apps]?"
- **THEN** the page posts `{devices, apps}` to `POST /api/v2/account/sign-out-everywhere` and opens `/app/sign-in`

### Requirement: Account deletion screen

The `/app/account` page SHALL offer a "Delete your account" card that says what deletion does and keeps, enables
**Delete my account** only once the person has typed their email, and asks for a fresh sign-in first when their
sign-in is older than 15 minutes.

#### Scenario: Delete the account

- **WHEN** a person with a recent sign-in types their email into "Type <email> to confirm" and presses **Delete my account**
- **THEN** the page calls `DELETE /api/v2/me` with `{email}` and, on 204, opens `/app/sign-in`; until the typed text equals their email (in any case) the button stays disabled

#### Scenario: Old sign-in or refusal

- **WHEN** the person's sign-in is older than 15 minutes, or the server answers 403 `reauth_required`
- **THEN** the card is replaced by "Sign in again to delete your account. This needs a sign-in from the last 15 minutes." with **Sign in again** (coming back to `/app/account`); any other refusal, such as 409 `last_owner`, shows the server's message in red

### Requirement: Workspace list and first workspace

The `/app` page SHALL list the person's workspaces from `GET /api/v2/workspaces` with their role and teams, let them
create a workspace (with a "Creation code" field and a **Request access** link when the hosted creation gate needs a
code from them, the Turnstile widget when the bot check is on, and only a note when creation is closed). It SHALL NOT offer a
sample workspace.

A person in no workspace SHALL get one path of three steps, named at the top of each page with the current one marked
(`app/app/_ui/first-steps.tsx`: Workspace, First goal, Coding agent): a workspace's name on `/app`, then its first goal
and then a coding agent on `/app/w/<ws>/goals?first=1`. Each step SHALL ask for one thing, with its example as a hint at the
field, and SHALL have a way out that is not a dead end: an invite link, **Skip for now**, **Finish later**.

Step 3 (`app/app/w/[ws]/goals/connect-step.tsx`) SHALL be in the address (`&goal=<goal>`), so a reload keeps it. It SHALL show
two parts, marked from what the server received and never by a click: "Connect this computer", with the command, done
once a paired computer has the workspace; then "Share the folder and start a session", done once a session of this person
is shared toward a goal. It SHALL say what Align receives before the folder is shared, SHALL say what it is waiting for in
a status line, and SHALL read the computers and the sessions every 5 seconds while its tab is visible. A person whose computer was paired before gets the share command alone in the second part; one who paired it on this page gets it
under "Closed the terminal?". Then the page SHALL read "Your agent is connected", name the app, the computer and the goal,
and lead with **Open Home**.

#### Scenario: Workspaces listed

- **WHEN** a person with workspaces opens `/app`
- **THEN** each workspace is a link to `/app/w/<ws>` with a role pill and one pill per team (" (lead)" for a team they lead), followed by a "Create a workspace" card (Name, up to 100 characters, **Create**, posting `{name}` to `POST /api/v2/workspaces` and then opening the new workspace) and a "Connect a device" card with `align login --server '<this server>'` and a link to `/app/device`: a bare `align login` goes to the server the computer used last, or to the hosted one (`scripts/test-v2.mjs` "login lines (ui): ...")

#### Scenario: First run

- **WHEN** a person in no workspace opens `/app`
- **THEN** the page reads "Name your workspace" at step 1 with one field, focused, and **Create workspace**; creating it opens `/app/w/<ws>/goals?first=1`, "Set your first goal" at step 2, with the goal form alone (for a person alone in the workspace, who approves changes to it is under **More**); **Skip for now** leaves for Home; creating the goal turns the page to "Connect a coding agent" at step 3; no sample is offered on any of them (`scripts/test-v2.mjs` "ui (Chrome): first run is one path ...")

#### Scenario: Deleted workspaces

- **WHEN** the person owns workspaces deleted in the last 30 days
- **THEN** a "Deleted workspaces" card lists each with "Deleted <time>. You can restore it until <time>; then it is erased. Restoring brings back its members and history, but not its connected AI apps: each one has to connect again." and **Restore**, which posts to `POST /api/v2/workspaces/<ws>/restore` and reloads the list, where the workspace is back among the links; 403 `reauth_required` shows the server's "Sign in again to restore a workspace. This needs a sign-in from the last 15 minutes." with **Sign in again** (coming back to `/app`); a hosted restore that would pass a workspace cap (409 `workspace_cap` or `owned_workspace_cap`) shows the server's message in red; the card is absent when there is nothing to restore

#### Scenario: Create refused

- **WHEN** creating a workspace returns an error (for example 429 `rate_limited`, 403 `creation_code_invalid` or 403 `owned_workspace_cap`)
- **THEN** the card shows the server's message in red and stays on `/app`

#### Scenario: Creation code

- **WHEN** a hosted person who needs a code opens `/app`
- **THEN** "Create a workspace" has Name, "Creation code" (hint: each code creates one workspace and came in the email that answered the access request), "No code yet? **Request access**", the widget when the bot check is on, and **Create**, disabled until the name, the code and the check are filled, posting `{name, creation_code}`; a person in no workspace reads "You are not in a workspace yet. Create one with a creation code, or open an invite link someone sent you."

#### Scenario: Creation closed

- **WHEN** a hosted server runs with `ALIGN_CREATION=closed`
- **THEN** "Create a workspace" shows only "New workspaces can't be created on this server right now. Contact its operator.", and a person in no workspace reads "You are not in a workspace yet. Open an invite link someone sent you."

### Requirement: Request access page

The `/app/request-access` page SHALL, without sign-in, collect email, name, company (optional), team size (optional),
what the person wants to use Align for, and one interest, **Try Align** or **Evaluate Align on a real workflow** (a
follow-up about an evaluation and, if it fits, a non-binding letter of intent), post them to
`POST /api/v2/access-requests` with the Turnstile token when the bot check is on, and say plainly that the form is not
an agreement, commits neither the person nor their employer, and asks nobody to sign for their organization.

#### Scenario: Send a request

- **WHEN** someone fills the form and presses **Send request**
- **THEN** the page posts the fields and shows "Thanks. We got your request and will answer it by email at <email>, usually within a day." with a link back to sign-in; an error is shown in red under the form

#### Scenario: No agreement implied

- **WHEN** the page is read
- **THEN** it says "Sending this form only asks for access. It is not an agreement, and asking for a follow-up or a letter of intent doesn't commit you or your employer to anything. Nothing here asks you to sign for your organization."; in Mode L it also notes that anyone signed in on this machine can create a workspace without a code

#### Scenario: Opened from the value card

- **WHEN** the page is opened as `/app/request-access?interest=evaluate&via=value_card` (the decision value card's default follow-up link)
- **THEN** **Evaluate Align on a real workflow** is preselected and the request is posted with `via: "value_card"`, which the server keeps only on the `access_requested` product event (`metrics`); without those parameters, or with any other value, **Try Align** is preselected and `via` is `form`

### Requirement: Public trust pages

The server SHALL serve `/privacy` (the privacy policy, `docs/trust/privacy-policy.md`) and `/trust` (the security
overview, the subprocessor list, the retention schedule `docs/RETENTION.md`, the DPA cover note, the questionnaire
answers and a contact section, each from its file in `docs/trust`, with a link to `/privacy`) to anyone, signed in or
not, in Mode L and hosted; it SHALL build both pages from that Markdown when the app is built, show no HTML and no
comment from the documents, and keep a link's target only when it is https, http, mailto, an anchor or another trust
document; the sign-in and request-access cards SHALL end with links to both pages, and the request-access form SHALL
link to `/privacy`. Each document SHALL name the company that publishes it and its contact address in plain text, the
same as `lib/trust/entity.ts` holds for the app's own lines on `/trust` and with no bracketed placeholder, because the
same files are read on GitHub.

`/trust` SHALL open with a summary of at most five lines, taken from the documents below it: what a shared session sends
by default, what stays on the computer, where hosted Align runs, the reports it does not have and who to write to. While the
documents are drafts, the summary SHALL say so first.

The security overview SHALL identify the additional data tiers as proposed, say that metadata is the default,
and say that derived findings stay on the machine when using hosted Align.
The subprocessor list SHALL name only actual recipients in service.

Trust, Privacy and sharing settings SHALL say that metadata is the default in both hosted and local mode.
They SHALL describe the separate opt-ins and recipients, including a first prompt, branch, saved repository
alias and eligible goal ids and titles for model suggestions, the final reply and applicable limit types and
wording for model checks, and exact selected text, readers, purpose and expiry for excerpts. They SHALL explain
that derived findings can only be shared with a local Align server.
The public excerpt retention entry SHALL explain deletion and expiry using reader-facing terms.

#### Scenario: Reading the trust page

- **WHEN** anyone opens `/trust`
- **THEN** the page lists its sections (Security overview, Subprocessors, Retention, Data processing agreement, Questionnaire answers, Privacy policy, Contact) and shows each document below, its title one heading level down, with every link between documents pointing at `/trust#<section>` or `/privacy`

#### Scenario: The trust page in short

- **WHEN** anyone opens `/trust` (`scripts/test-v2.mjs` "local: /trust opens with ...")
- **THEN** "Draft, under review." and the five lines come before the list of sections, and each line's facts are still in the documents below

#### Scenario: Source notes stay out

- **WHEN** a trust document carries an HTML comment (a source note or a `PRESEED-…` marker) or raw HTML
- **THEN** the comment does not appear in the page, and the raw HTML is shown as text

#### Scenario: Links from sign-in

- **WHEN** someone opens `/app/sign-in` or `/app/request-access`
- **THEN** the card ends with **Privacy** (`/privacy`) and **Trust and security** (`/trust`)

### Requirement: Sharing restrictions in the workspace

A workspace owner's People page SHALL offer labelled controls to forbid the optional tiers, explain that people
choose what to share from their machines, and fit a 390 pixel screen. They SHALL stand below Members, Invite someone and
Teams, folded under one line that says what is allowed now, so that opening People starts with people. The limit editor
SHALL label optional `File paths`, `Example that crosses the limit` and `Example within the limit` fields. Validation SHALL
name those labels and preserve the person's input. The approval comparison SHALL show the approved and proposed
values of changed limit fields, including path anchors and both examples, with their own labels and a clear empty value
for a removal.

#### Scenario: Reading restrictions and examples at phone width

- **WHEN** the owner opens People at 390 pixels and an approver edits a limit
- **THEN** the owner can change each restriction without horizontal scrolling, and the approver can enter and correct each optional field by its own label


#### Scenario: Reviewing a limit with changed examples

- **WHEN** a request changes an anchor or an example while keeping the limit text
- **THEN** before approval, the comparison shows the actual old and proposed values on their respective sides at 390 pixels

### Requirement: Device approval screen

The `/app/device` page SHALL let a person with a recent sign-in look up the code that `align login` printed, choose
which of their workspaces the device may use, and approve or deny it. A code in the address (`?code=`, the link `align login`
prints) SHALL be looked up when the page opens, and the workspace of a person who has only one SHALL be ticked for them;
nothing is approved until they press **Approve**. **Approve** and **Deny** SHALL act on the device
whose panel is shown, by the code it was looked up by, never on what the code field holds now: editing the field to
another code SHALL close that panel and clear its ticks, as a new **Look up** does, so no device is approved or denied
that the person did not look up (E2E-WEB cycle 10 C10-1). A **Look up** still on its way when the field changes SHALL
be dropped when it answers unless the field still holds the code it looked up (case, spaces and dashes aside), and so
SHALL any but the latest **Look up**, so the panel never opens for a device whose code the field no longer shows
(E2E-WEB cycle 11 C11-1). An approval or denial with no code, or with a `user_code` that is not text (`null`, a number),
SHALL be 400 `Enter the code shown by align login.`, and one longer than 20 characters 400 `That code is too long. Enter
the code shown by align login.`, never a field name (E2E-WEB cycle 10 W4, cycle 11 W1). A device name, on this page (its
panel and the note after **Approve**) as on the Devices page, the invite page ("Your paired devices") and the Agents
page (the line naming a session's machine), SHALL wrap anywhere and clip what can't wrap inside its own box, and every box
that holds one SHALL be able to shrink below the name's width (a `fieldset` included, whose default minimum is its
widest content), so no name scrolls the page sideways at any width from 320 to 1280 px (E2E-WEB cycle 10 C10-3, cycle
11 C11-2). This rendering, not the device-name limits, is what keeps a name inside the page: the limits accept names
that draw one wide character, such as `ก` with 15 × `ำ`, 15 Malayalam dot rephs before `ക` or 16 Hangul initial jamo,
since none of their parts is a grapheme extender and the 16-part cap bounds them (`workspaces` "Device pairing flow";
E2E-WEB cycle 11 W4).

#### Scenario: The link from align login

- **WHEN** a person with one workspace and a recent sign-in opens `/app/device?code=<code>`; and a person with two workspaces does (`scripts/test-v2.mjs` "device page (ui): a code in the link ...")
- **THEN** the device's name shows without a press, with the only workspace ticked for the first person and none for the second, the device stays pending, and one press on **Approve** connects it

#### Scenario: A code edited after Look up

- **WHEN** a person looks up device C's code and ticks a workspace, then types device D's code into the field without pressing **Look up**; then looks D up and presses **Deny** (`scripts/test-v2.mjs` "C10-1 (ui, E2E-WEB cycle 10): ...")
- **THEN** C's panel (its name, the workspace boxes, **Approve** and **Deny**) closes as the code changes, D looked up is denied, and C stays pending

#### Scenario: A code edited while Look up is on its way

- **WHEN** a person presses **Look up** for device E's code and, before the answer arrives, types device F's code into the field; and, another time, types F's code and then E's again (lowercase, without the dash) before it arrives (`scripts/test-v2.mjs` "C11-1 (ui, E2E-WEB cycle 11): ...")
- **THEN** the first answer is dropped: no panel opens (no name, no workspace boxes, no **Approve** or **Deny**), the field keeps F's code and both devices stay pending; the second answer opens E's panel

#### Scenario: An empty code

- **WHEN** an approval or denial is posted with an empty or blank `user_code` (`scripts/test-v2.mjs` "W4 (E2E-WEB cycle 10): ..."), or with `null`, a number or a list (`scripts/test-v2.mjs` "c11 W1 (E2E-WEB cycle 11): ...")
- **THEN** it is 400 `Enter the code shown by align login.`, and a code of more than 20 characters is 400 `That code is too long. Enter the code shown by align login.`

#### Scenario: A device name too wide for the page

- **WHEN** the Devices page lists a device stored as `ｶ` with 150 half-width voiced sound marks (stored before the limit that now refuses it) and one named with a 100-letter word, at 320 and at 1280 px (`scripts/test-v2.mjs` "C10-3 (ui, E2E-WEB cycle 10): ...")
- **THEN** the page never scrolls sideways

#### Scenario: Every page that shows a device name

- **WHEN** a person's device names include `ｶ` with 150 × U+FF9E (stored before the limit), `ก` with 15 × `ำ`, 15 Malayalam dot rephs before `ക`, 16 Hangul initial jamo, a 100-letter word, 30 × `﷽` and twelve eight-woman families, and they open the approval page for each (its panel, and the "connected as “<name> (2)”" note), the Devices page, an invite to them and the Agents page naming the machine of a session that ended when they left, at 320, 390, 768 and 1280 px (`scripts/test-v2.mjs` "C11-2 and W4 (ui, E2E-WEB cycle 11): ...")
- **THEN** no page scrolls sideways

#### Scenario: Approve a device

- **WHEN** a person enters the code, presses **Look up**, ticks at least one workspace and presses **Approve**
- **THEN** the page calls `GET /api/v2/device/requests/<code>` (showing the device name and "Asked <n> seconds ago" or "Asked <n> minutes ago", with the count-and-noun helper `lib/v2/plural.mts`, so "Asked 1 minute ago" for a code 60 to 89 seconds old: `scripts/test-v2.mjs` "C6-4 (ui): ...") and then `POST /api/v2/device/approve` with `{user_code, workspace_ids}`, and says "<device> is connected. Go back to the terminal to finish. You can close this page." with the name the approval answers (`device_name`, decided at approval: `workspaces` "Device pairing flow"); when that is not the name the device asked for, because one of the person's devices already has it, it says why, naming the person's live devices of that name (the approval's `same_name`) as the machines a new align login on one of them keeps the name of: with one, "<asked> is connected as “<asked> (2)”: you already have a device named “<asked>”. If this is a new align login on that same machine, it keeps that device's name instead. Go back to the terminal to finish. You can close this page." (`scripts/test-v2.mjs` "W4 (ui): ..."); with several, "<asked> is connected as “<asked> (3)”: you already have devices named “<asked>” and “<asked> (2)”. If this is a new align login on one of those machines, it keeps that machine's name instead. Go back to the terminal to finish. You can close this page." (`scripts/test-v2.mjs` "C8-3 (ui, E2E-AGENT cycle 8): ...", where the re-login of `<asked> (2)` keeps `<asked> (2)`); and with none (another pairing approved a moment ago holds the name) "<asked> is connected as “<asked> (2)”: another device you approved a moment ago has the name “<asked>”. Go back to the terminal to finish. You can close this page."; never a name the device is not stored under, nor a name a re-login does not keep (a re-login on any machine it names keeps that machine's name, also when a lower number is free: `workspaces` "Device pairing flow"); **Approve** stays disabled until a workspace is ticked, and the workspaces of each device looked up start unticked (but for a person's only one): a new **Look up** clears the ticks made for the device looked up before, so a workspace ticked for one device is never approved for another (`scripts/test-v2.mjs` "C9-2 (ui, E2E-WEB cycle 9): ..."). A ticked workspace that is no longer the person's (deleted or left in another tab) is refused with "A workspace you ticked is not one of yours any more (it was deleted, or you left it or were removed from it), so nothing was approved. Tick your workspaces again.", and the page reads the workspace list again

#### Scenario: Unknown code or deny

- **WHEN** the code is unknown or expired, or the person presses **Deny**; in another case the code shown was approved (or denied) in another tab and the person presses **Approve** or **Deny** (`scripts/test-v2.mjs` "W1 (ui, E2E-WEB cycle 8): ...")
- **THEN** the page shows "No device is waiting for that code. Check it, or run `align login --server '<this server>'` again." (`scripts/test-v2.mjs` "login lines (ui): ..."), or calls `POST /api/v2/device/deny {user_code}` and says "Denied. That device was not connected."; in the other case it shows that refusal and the device's panel (its name, "Asked ...", the workspaces, **Approve** and **Deny**) closes, as after an approval, so nothing offers to decide a code nobody is waiting on; a new **Look up** also closes the panel of a device looked up before, whatever it finds, and editing the field to another code clears a refusal shown for the code before, so "No device is waiting for that code." never stays under a code it is not about (the same code written another way, in another letter case, with a space or without the hyphen, keeps it: `scripts/test-v2.mjs` "c12 W1 (ui, E2E-WEB cycle 12): ...")

#### Scenario: Nothing to grant

- **WHEN** the person is in no workspace
- **THEN** the looked-up device shows "You are not in any workspace yet, so there is nothing to grant." and **Approve** stays disabled

### Requirement: Recent sign-in prompt

The device approval page and the OAuth consent page SHALL ask a person whose sign-in is older than 15 minutes to
sign in again before they can approve, and SHALL show the same prompt when the server refuses an approval with 403
`reauth_required`; the account page, the workspace list and the People tab SHALL show it, with the server's message,
when an action there is refused with 403 `reauth_required`.

#### Scenario: Stale sign-in on the device page

- **WHEN** a person who signed in 40 minutes ago opens `/app/device`
- **THEN** instead of the code form the page shows "Sign in again to approve a device. Approving needs a sign-in from the last 15 minutes." with **Sign in again**; the consent page shows "Sign in again to connect an app. Connecting needs a sign-in from the last 15 minutes." with **Sign in again** and **Cancel**

#### Scenario: Signing in again

- **WHEN** the person presses **Sign in again**
- **THEN** the app posts to `POST /api/v2/auth/sign-out` and opens `/app/sign-in?next=<this page, with its query>&email=<their email>`, so after a fresh sign-in they return to the same device code or consent request

#### Scenario: Sign-in ages while the page is open

- **WHEN** the page was opened with a recent sign-in, but **Approve**, **Allow read-only access** or **Allow access** gets 403 `reauth_required`
- **THEN** the page replaces the form with the sign-in-again prompt and nothing is approved

On the goal page and the Agents page, a **Hold**, **Release**, **Stop agent**, **Resume agent** or request that needs a
new sign-in first SHALL be kept in this browser through it, with what was typed: for the same person, the same goal or
workspace, at most ten minutes, one at a time, and gone once read or once the page shows that somebody else has the goal
on hold. After the sign-in, whichever way it was done, the person
comes back to that page. A hold or a stop then finishes by itself and says so, as they had asked for it. A release, a
resume or a request SHALL never be pressed for them: the control comes back as they left it and says "Not released yet.
Press Release to finish." (or "Not resumed yet.", "Not sent yet."). When another person signs in, it is dropped.

#### Scenario: A hold that needed a new sign-in

- **WHEN** a person whose sign-in is older than 15 minutes presses **Hold** with a reason, then signs in again with the password of the test sign-in, an emailed code, a provider or a passkey (`scripts/test-agents-pages.mjs`, parts "hold", "hold by email code", "hold by provider" and "hold by passkey")
- **THEN** the page says "Not on hold yet." with **Sign in again**, **Cancel** and the reason still in its field; after the sign-in the goal is on hold with that reason, and its page says "On hold, as you asked before you signed in again", with the banner in the window, the keyboard on that line and **Release** one Tab further, also at 390 px

#### Scenario: Another person, or too late

- **WHEN** another person signs in on that computer, or the same person comes back after more than ten minutes, or someone else had put the goal on hold meanwhile and releases it later (`scripts/test-agents-pages.mjs`, part "a wish of someone else, or an old one")
- **THEN** nothing is held and nothing of it is left in the browser; with somebody else's hold the page says "<name> already has “<goal>” on hold. Your reason was not added."

#### Scenario: A sign-in that ended while the page was open

- **WHEN** a person presses **Stop agent** with a reason, **Resume agent**, or **Send** on a request, and their sign-in has ended (`scripts/test-agents-pages.mjs`, part "a sign-in that ended")
- **THEN** after the new sign-in the stop is sent with its reason and the page says so, with the agent's row in the window and the keyboard going on in it; the resume and the request are offered again as they were, with the keyboard on their button, and nothing is sent until it is pressed

#### Scenario: A release that needed a new sign-in

- **WHEN** a person whose sign-in is too old presses **Release** and signs in again (`scripts/test-agents-pages.mjs`, part "release")
- **THEN** the goal is still on hold, the page says "Not released yet. Press Release to finish." with the keyboard on **Release**, and that press releases it

#### Scenario: Account page, workspace list and People tab

- **WHEN** adding or deleting a passkey, linking a provider, signing out everywhere or deleting the account on `/app/account`, restoring a deleted workspace on `/app`, or changing a role, removing a member, inviting an owner or deleting the workspace on the People tab, gets 403 `reauth_required`
- **THEN** the page shows the server's message (for example "Sign in again to invite an owner. This needs a sign-in from the last 15 minutes.") with **Sign in again**, which signs out and opens `/app/sign-in?next=<that page>&email=<their email>`; nothing changed; on the People tab the remove panel stays open as it was, and the prompt for deleting the workspace shows just above the "Delete this workspace" card

### Requirement: Devices screen

The `/app/devices` page SHALL list the person's paired devices from `GET /api/v2/devices` and let them revoke an
active one. Each row SHALL name the device with the end of its id (`dv_…` and its last 6 characters, as `align login`
names devices), so two devices of one name are told apart. An active device that does not reach every workspace the
person is a member of SHALL offer those workspaces in a list with **Give this device the workspace**, which calls
`POST /api/v2/devices/<id>/workspaces` (`workspaces` "Giving a device a workspace later", an extension of owner decision
2026-11-01 in `docs/decisions/0003-owner-decisions-v2.md` section 6); a 403 `reauth_required` shows the server's message
with **Sign in again** (back to `/app/devices`), and a note says the device picks the workspace up at its next sync.
The devices SHALL be listed as the invite page lists them, by name (case-insensitive), the live ones first and then the
revoked ones. The button SHALL give the workspace the list shows: once one is given it leaves the list, and the next
press gives the one shown then. A refusal because the device is no longer the person's (revoked in another tab, say),
the workspace no longer theirs (deleted, left or removed from in another tab: 404, "This workspace is not one of yours
any more (it was deleted, or you left it or were removed from it), so the device was given nothing."), or the device
given that workspace meanwhile (409 `already_granted`, "This device already has this workspace") SHALL show the server's
message and read both lists again after any 404 or 409, so the row shows what is true now.
For a live device whose server has released them, the row SHALL show **Derived findings** and **Excerpts** with whether
each is on, what it shares, and a button that turns it on or off (`PUT /api/v2/devices/<id>/data-sharing`,
[transfer authorization](transfer-authorization.md) "A person turns consent on"). The page the CLI prints
(`?device=<id>&share=results|excerpts`) SHALL mark that choice and never turn it on by itself, and SHALL say so when the
server has not released it. Sign in again SHALL return to the same address.

#### Scenario: Give a device a workspace

- **WHEN** a person with a recent sign-in opens the page with a device that lacks one of their workspaces and presses **Give this device the workspace** (`scripts/test-v2.mjs` "ui (Chrome, E2E-AGENT cycle 5): the Devices page names each device ...")
- **THEN** the row showed the device's `dv_…` tag, now lists the workspace and offers it no more, the device has the grant on the server, and a device that has every workspace of theirs is offered none

#### Scenario: Two workspaces given one after the other

- **WHEN** a device lacks two of the person's workspaces, they choose the second in the list and press **Give this device the workspace**, then press it again without choosing (`scripts/test-v2.mjs` "C6-3 (ui): ...")
- **THEN** the first press gives the chosen workspace, the list then shows only the other, and the second press gives that one (never the one just given, which the server would refuse 409 `already_granted`)

#### Scenario: Order, and a device revoked in another tab

- **WHEN** the person opens the page, then a device is revoked in another tab and they press **Give this device the workspace** on its row (`scripts/test-v2.mjs` "Z1, Z2 (ui): ...")
- **THEN** the live devices were listed by name before the revoked ones, and after the press the page shows "This device is not one of your paired devices any more …", and the row reads "revoked" with nothing offered

#### Scenario: A workspace given or deleted in another tab

- **WHEN** a device lacks a workspace the person then gives it in another tab, and they press **Give this device the workspace** on its row; and again for a workspace they then delete in another tab (`scripts/test-v2.mjs` "W2 (ui): ..." and "W1 (ui): ...")
- **THEN** the first shows "This device already has this workspace" and the row lists that workspace and offers it no more; the second shows "This workspace is not one of yours any more (it was deleted, or you left it or were removed from it), so the device was given nothing." (never a bare "Not found") and the workspace is offered no more

#### Scenario: Revoke a device

- **WHEN** a person presses **Revoke** on an active device
- **THEN** the page calls `DELETE /api/v2/devices/<id>` and the device shows a red "revoked" pill instead of the green "active" one; each row shows when it was connected, when it was last seen and its workspaces

#### Scenario: No devices

- **WHEN** the person has no paired device
- **THEN** the page shows "No devices yet. To connect one, run `align login --server '<this server>'` in a terminal on it."

### Requirement: Invite acceptance page

The `/app/invite/<token>` page SHALL preview an invite with `GET /api/v2/invites/<token>` and let only the invited
email join with **Join workspace**. When the invitee has paired devices that are not revoked, it SHALL list them under
"Your paired devices" (each with a checkbox, its name and "(last seen <time>)", none ticked) with "Tick the devices
that should reach <workspace> too. Each one picks it up the next time it syncs, without signing in again; its other
workspaces stay as they are." (owner decision 2026-11-01; `workspaces` "Invites give paired devices the workspace").
The devices are listed by name (`last_seen_at` moves at most every 5 minutes, so an order by it could contradict what
the person just did). Ticking needs a sign-in from the last 15 minutes: with an older one the boxes are disabled and the
page says "Giving a device this workspace needs a sign-in from the last 15 minutes. **Sign in again** to choose
devices, or join without them."; **Sign in again** signs out and opens sign-in at once (one press), with the email
filled in and `next` the invite page, and **Join workspace** stays on the page; joining without devices needs no
recent sign-in. A refused Join SHALL say what happened, never a bare "Not found": a ticked device that is no longer one
of the person's paired devices (signed out in another tab) gives the server's message and "Your devices are listed
again: choose again, or join without them.", with the list read again and nothing ticked; an invite the person already
accepted in another tab gives "You already joined <workspace>, in another tab or window." with a link to it; an
invite that is gone otherwise gives "This invite can't be used any more: it was withdrawn, it expired, or it was
already used. You have not joined. …", and then only that: no invite text and no **Join workspace**. When the person
already joined in another tab with devices ticked here, it SHALL also say "The device you ticked was not given
<workspace>: give it to that device on your Devices page." ("The <n> devices you ticked were … give it to them …"),
with a link to `/app/devices`, since a refused Join grants nothing.

#### Scenario: Refused Join, invite gone or joined elsewhere

- **WHEN** the invitee presses Join after the invite was withdrawn, and, on another invite, presses Join with a device ticked after accepting it in another tab (`scripts/test-v2.mjs` "C6-5, Z6 (ui): ...")
- **THEN** the first page shows "This invite can't be used any more: …" alone, with no "You are invited …", no "This invite link is not valid" and no Join button; the second says "You already joined <workspace>, in another tab or window." and "The device you ticked was not given <workspace>: give it to that device on your Devices page." with links to `/app/devices` and the workspace, and the device has no new workspace

#### Scenario: Accept an invite

- **WHEN** the signed-in person's email matches the invite and they press **Join workspace**
- **THEN** the page shows "You are invited to <workspace> as <role>." (adding "and to the team <team> as <team role>." when the invite names a team), posts to `POST /api/v2/invites/<token>/accept` and opens `/app/w/<ws>`

#### Scenario: Accept and give a paired device the workspace

- **WHEN** an invitee with one paired device and one revoked device opens the page with a sign-in 20 minutes old, then with a fresh one ticks the device and presses **Join workspace and give it to this device** (`scripts/test-v2.mjs` "invite (ui, owner decision 2026-11-01) ...")
- **THEN** the first view lists only the live device, unticked and disabled, with the recent sign-in sentence; the second lists it unticked and enabled; the page posts `{device_ids:[<id>]}`, the device gains the workspace (audited `device.workspace_added`) and the workspace opens; when the server answers 403 `reauth_required` the page shows its message with "You have not joined yet." in place, unticks and disables the devices and keeps **Join workspace**, and one press of **Sign in again** opens sign-in, which comes back to the invite (`scripts/test-v2.mjs` "Y2 (ui): ...")

#### Scenario: A device signed out, or the invite used, in another tab

- **WHEN** an invitee ticks two devices, one is signed out in another tab, and they press Join; then they join in another tab and press Join here again (`scripts/test-v2.mjs` "Y1 (ui): ..." and "Y1: accepting an invite the same person already accepted ...")
- **THEN** the first press says "A device you chose is not one of your paired devices any more (it may have been signed out), so nothing was joined. Your devices are listed again: choose again, or join without them." with only the other device listed, unticked; the second says "You already joined <workspace>, in another tab or window." with a link to the workspace

#### Scenario: Wrong account or unusable link

- **WHEN** the signed-in email differs from the invited one, or the token is unknown, accepted, withdrawn or expired
- **THEN** the page says "<invited email> is invited to <workspace> as <role>." then "This invite is for <invited email>. You are signed in as <email>. Sign in with the invited address to join." with no **Join workspace** but **Sign out and use <invited email>**, which signs out and opens sign-in with that address filled in and `next` the invite page; or "This invite link is not valid. It may have been used, withdrawn or expired."

#### Scenario: Invitee without an account

- **WHEN** a signed-out invitee opens the invite link
- **THEN** sign-in opens with `next` set to the invite page; the email code for the invited address creates their account, because an invite for it is pending

### Requirement: Workspace Home

The Home at `/app/w/<ws>`, a workspace's landing view, SHALL show, in this order, a heading that states how many things
need the person, the first-run card (see "Home first-run card"), one Needs list, "Since you last looked" and "Goals".
It reads `GET /api/v2/workspaces/<ws>/home` (goals, apps, and what needs the person over every goal: target changes,
requests to agents a session declined, and launched versions an app was not sent), `GET .../change-requests` and
`GET .../goals`, and the Needs list makes its own reads: `GET .../change-requests`,
`GET .../asks?state=open,accepted,done,declined`, `GET .../alignments`, `GET .../home`, `GET .../goals` and
`GET /api/v2/workspaces`. No read is made for each goal, so nothing is left out however many goals a workspace has
(`scripts/test-v2.mjs` "web-plan 21: ..."). An app that was not sent several launched versions is one row, dated from the
oldest (`scripts/test-decision-inbox.mjs`). It SHALL show only what the server holds: a count or a source the server could not read SHALL be said to be
unknown, never zero, and nothing on the page SHALL infer what an agent is doing (no stuck, blocked or diverged state,
"working" only as the live presence line defines it under Requirement: Live workspace, and no claim that an app has the current goal version or is "on the current plan": Align knows only which
versions it sent an app, never which one the app uses; the decision value card names the apps Align sent a launched
version). The page reads when it opens and again after a decision in the review drawer or a request sent from the
"Propose a change" drawer, and again when the workspace's live stream says one of the person's views moved (Requirement:
Live workspace). It does not poll (only its first-run card checks the apps while it is shown, and its "Since you last
looked" section checks for new changes as below, the Needs-you list reading again with it).

The heading SHALL read "<n> things need you" ("1 thing needs you"), or "Nothing needs you"; when a source could not be
read, "At least <n> things need you" ("Some of this could not be read" for none); "Needs you" while the list reads and
"Home" until the Home read lands. In a workspace with no active goal the person can see it SHALL read "No goals here
yet" while nothing needs them; the Needs list is then hidden, and there is no "Since you last looked" and no "Goals".

"What needs you" on Home starts with the full Needs list. **Show the short list** displays the same authorized
rows in a read-only view. List all due outcomes, up to three other needs in their existing order, and every open
launch that was put off, including those waiting on someone else. Show the remaining count and waiting count separately.
Each entry opens the same source as the full list. Neither a launch put off nor a receipt establishes completion.
**Show the full list** restores the selected phase and search. No added polling, mutations or private chat import.

Within one workspace read, identical copies of a row key count once. Conflicting copies are withheld from both
views with a visible warning. A failed refresh excludes the affected source, including any previous successful
response. Failed, conflicting or capped reads yield lower-bound counts and no automatic next suggestion.

The Needs list SHALL be one ranked list with the filters "Needs you" (the default), "Waiting on others" and "Done", each
with its count ("Waiting" for "Waiting on others" below 400 px; with a source unread, a count reads "<n>+", or "?" for
none), and a search field ("Search") when the filter holds more than 8 rows. A row SHALL show its kind as a status
pill, the goal's title (a link to what the row opens), a line saying who asked or what caused it and, when it is
someone else's move, whose (such as "Waiting on <names>" or "<names> can launch it"), how long it has waited ("time not recorded" when Align has no time),
its evidence, and at most one outlined action. The kinds are "Approved, not yet launched" (**Launch v<n>**; "Approved,
launch put off" once someone chose **Not yet**, so the two states never share a label), "Proposal"
(**Review**, its line leading with what the proposal changes, then "<requester>'s proposal"), "Target change" and
"Target change, not yet launched" (its line gives each goal's target now and the one asked for; **Review** or **Launch**
opens it on Alignments), "Outcome due" (**Report outcome**), "Your proposal came back"
(**See the change**; **See the condition**, "It has a condition nobody has confirmed yet: “<condition>”"; or **Update to
v<n>**, "The goal moved on to v<n>"), "Declined" and "Out of date" (**Propose again**), "Target change out of date" (one
of the person's own: **See the target change**), "Agent declined" (a
request to agents that a session declined, **Open the requests**), "Ask" (the ask's own words under who asked whom,
**Accept or decline** or **Mark done**), "Budget request" (**Review budget request** for a decision, **Ask for a second look** for an eligible declined own request), "Teammate request" (a teammate's request that waits for this person's answer, "<name> asks you for a code review" with
its summary, **Answer**, which opens Teammate requests), "Alignment" (**Review** or **Accept the change**) and "Launched, not sent" ("Align has not sent v<n> to the
app <app>.", for a connected app the person can see that has read the goals but was not sent the goal's latest
launched version, with **See apps** when the person connected it; "Align has not sent <n> launched versions to the app
<app>", naming two of them, when there are several); a row waiting on others or done carries its own
word ("Change suggested", "Needs an update", "Launched v<n>", "Declined", "Withdrawn", "Out of date", "Approved, then
out of date", "Ask done", "Budget granted", "Budget declined", "Budget withdrawn", "Budget expired", and so on). Done rows SHALL carry no action. Budget requests SHALL rank after decisions and before returned requests in the approver order, and after decisions and before launches in the requester order; teams with no budget for the new month rank right after them. A change request's row opens it in the review drawer over the Home (`?review=<goal>.<id>`),
and closing the drawer returns to the same list; any other row opens the tab that holds it. A row's evidence SHALL be
its change request's evidence summary (a decision with no links says "No evidence attached", an approval recorded
without links "Approved without evidence"), or, for other kinds, chips by class ("Receipt", "Agent reported", "Not
observed", "Self-reported"). With two rows or more a line names the order, "Ranked for someone who approves: launches
and decisions first." or "Ranked for your own proposals first.", with **How it's ranked**. A source that could not be
read is named above the list: "Align couldn't read the <sources> just now, so this list may be missing items and its
counts are at least what you see. Reload to try again." A connected app Align has recorded no goal read from is not a
row: one muted line under the list says "Align has recorded no goal read from <app>" (with who connected it when that
isn't the person, and "or <n> other apps"), with **See apps**. A row the person decided in the drawer stays in place,
greyed, as "Decided" with "You decided this just now. It leaves Needs you when you change the filter." until the
filter changes. Empty, "Waiting on others" says "Nothing you're part of is waiting on someone else." and "Done" says
"Nothing decided yet."; "Needs you" says nothing, since the heading has the count.

"Goals" SHALL list one line per active goal from the Home read: its title (a link to the goal page), "v<n>" and
"Company" or its team, a **Work** link (`/app/w/<ws>/work?goal=<goal>`), and chips only where there is something to
say: the goal's latest approved change not launched yet (its state pill, which opens that change in the review
drawer), "On hold", the newest launch's delivery and agent time above zero, from the shared evidence summary. **All goals**
links to the Goals tab. When the proposals could not be read it says "Align couldn't read the proposals just
now, so what is waiting on each goal is unknown."; when the goals could not be read, "Align couldn't read the goals just
now."

Home's "Since you last looked" SHALL compare against the last time this person left this workspace's Home on this
device, in any tab; coming back to Home in the same tab, without a reload, compares against when they left it, and a
reload keeps the comparison the tab had. Only a reload of Home keeps it: leaving Home by any other full page load (a
plain link such as /trust, a typed URL, another site, the browser's back button) is leaving Home, so coming back
compares against when they left. While
Home stays open, it SHALL add new changes without a reload, checking at most once a minute, and the Needs-you list
reads again with it, so its count never trails what Since shows. With no earlier visit on
the device it SHALL say "From your next visit on this device, this lists what other people changed while you were away."
The time is kept in this browser only and is not stored on the server.

The list SHALL come from what Align recorded, read with `GET .../since?at=<time>` (see "What others did since a time" in
`workspaces`): what other people did on goals the person can see, in the sentences of History: a new goal and its owner,
versions, proposals and their decisions, target changes, holds and their release, agents stopped and resumed,
alignments, asks, and the budget decisions the person may see. Under the list one line SHALL say what it covers, and that
only the person's own agents are covered when that is so. "Nothing changed since your last visit." SHALL be shown only
when every source was read and holds nothing. More than the read returns is said ("There was more than this list holds: it
shows the newest."). Home SHALL receive `budget_crossings`, null on failure or a bounded list of
`{team: {id, name}, month, threshold, observed_at, as_of}` for this month's crossings that are still true, only for
current team leads and workspace owners. Between Needs and Since you last looked, one plain line per team SHALL give
its amounts on every visit, also the first (see `budgets`, "Crossing information during a turn and in the browser").
Since you last looked SHALL apply its existing visit and display rules to the crossings, naming the team,
threshold, list-price estimate and computation time. Crossings SHALL NOT enter Needs or its count. An absent budget
SHALL create no new crossing. Spend SHALL state current crossings with computation time. No polling is added.
What the reader did themselves gets no line.

The read SHALL return, for a workspace member or viewer (cookie only: an `Authorization` header gets `403
bearer_not_allowed`, a non-member `404`), `change_requests` (`waiting_on_me`, `waiting_on_others`, `declined`), `asks`
(`waiting_on_me`), `alignments` (`waiting_on_me`, `waiting_on_others`), `outcomes` (`waiting_on_me`), `goals` and `apps` (`everyone`, `items`),
`target_changes` (`waiting_on_me`, `waiting_on_others`: each `{id, state, launch, requester, goals: [{id, title, from, to}],
hidden_goals, reason, next, waiting_on, updated_at}`; and `out_of_date`, the reader's own that someone else's change put
out of date, each `{id, goals, hidden_goals, out_of_date, updated_at}`), `agent_requests` (`declined`: the reader's own requests to agents
that a session declined, with that session's app and folder) and `unsent` (each `{app, connected_by, goal, version,
current_version, launched_at}`: the newest launched version of a goal, for an app that has read some goal and was not sent
it), each `null` when the server could not read it. Every queue item SHALL carry `next` (what it needs) and `waiting_on`
(the people it waits on). An open change request waits on its approvers to decide (`waiting_on` is the effective
approval set, and empty when nobody can approve it yet); pending behind the goal's current version, on its requester to
update it (`rebase`); countered, on its requester to accept the change (`accept_counter`); pending with a dependency that
would now close a loop (`dependency_loop`), on its approval set to suggest a change without it or decline it
(`resolve_loop`: "Approving it would now make a dependency loop: suggest a change without that dependency, or decline
it." for the person, "Approving it would now make a dependency loop. Waiting on <names> to suggest a change or decline
it." for others). It is waiting on the person when their `waiting_on_me` flag is set or it is their own request to
update; otherwise it is listed under
waiting on others when the person asked for it, is in its approval set, or the goal is theirs, their team's, or (for a
workspace owner) a company goal. An ask waits on the person when its `waiting_on_me` is set (`accept` while open,
`done` once accepted). An alignment the person is part of waits on its requester when countered and, when pending, on
everyone who could satisfy a requirement nobody has satisfied yet; its item SHALL carry its `choice`, `source_goal` and
`sessions` (each `{label, started_at, key_end}` as the alignment view names them, never another person's key) and its
Needs row SHALL lead with them, "From <source goal>: <requester> asks to align with this goal" when there is a source
goal, else "<Contribution only or Work toward, usage moves> · session …<key end>: <requester> asks to align with this
goal" ("sessions …<key end>, …<key end>" for several), so two requests of one person on one goal never read alike
(e2e-reports/acycle1/cross.md A1-cross-9). Active goals are the readable active goals, the
person's own (owned, their team's, or a company goal for a workspace owner) first. An approved change request that is
not launched (`launch` `pending` or `not_yet`) SHALL be listed with `next: "launch"` as "Approved, not yet launched": waiting
on the person when their `can.launch` flag is set, otherwise under waiting on others, with `waiting_on` its `launchers`,
when the person asked for it or the goal is theirs, their team's, or (for a workspace owner) a company goal. A launched
or superseded request is on no Home, nor is an approved one that would now close a dependency loop (`dependency_loop`):
nobody can launch it as it stands.

The decide card tells an approver who declines that the requester sees their reason, so the requester's Home SHALL
show it (main #53): `change_requests.declined` lists, per active goal, the person's own latest change request there
when it is `rejected`, with the goal (its current version), `reason`, `rejected_by`, `rejection_reason` and
`decided_at`, newest decision first, and is on nobody else's read. On the Home, the person's newest request on an
active goal, when it was declined, SHALL come back to their Needs you (founder ruling, LIM-2472 eaa5cf92) as a
"Declined" row, "Declined by <approver>: “<reason>”", with **Propose again** (the goal page's full change form with the
old changes and reason filled in), and is counted in the heading. One that someone else put out of date comes back the
same way, as "Out of date" or "Approved, then out of date", with who did what ("<name> launched a target change first, as
version <n>. Your proposal never reached agents."), and so does a target change of theirs, as "Target change out of date"
("<name> launched a proposal on “<goal>” first, as version <n>. Your target change never reached agents."), unless they have
proposed new targets for one of its goals since. It leaves Needs you, into Done, once the person opens it (its review, or **Propose again**),
which is kept in this browser only, per workspace and person (with storage blocked it keeps coming back), or once they
send a newer request on that goal or the goal closes. It is on nobody else's Needs you.

Every agent-status item SHALL show exactly one evidence class, and the read SHALL return it as `evidence_class`:
`delivery_receipt` (a `received`, `applied` or `enforced` receipt, or a goal read Align served), `agent_reported` (the
agent's own claim or evidence link) or `not_observed` (Align has nothing). Each connected app the read returns carries
what the Apps tab has: its name, who connected it, when it was approved, `last_used_at` and `last_read_at` (the `mcp`
part's goal read); only an app with a `last_read_at` is a receipt. The Home lists no apps (the Apps tab does):
an app's goal read since the last visit is a line in "Since you last looked" ("<app> read the goals", with its evidence
class), and an app with no goal read is the muted line under the Needs list. A connection SHALL never be shown or
counted as a read. A workspace owner's read has every connected app and anyone else's their own, as on the Apps tab.

The existing Needs list SHALL also use `home.budget_requests` (`waiting_on_me`, `mine`, `next_cursor`). It SHALL deduplicate request ids and use the same rows for its heading and filter counts. Requests waiting on the person and their own declined requests for which `can.second_look` is true belong in Needs you; their other declined requests belong in Done; own waiting requests belong in Waiting on others; granted, withdrawn and expired requests belong in Done. It SHALL show no separate budget panel. A null budget source is unknown; a non-null `next_cursor` links to Requests for more. Rows link to their record on Spend. The list SHALL also show `home.missing_budgets` as "No budget yet" rows with **Set $<amount> for <month>** and, quieter, **No budget in <month>**, as `budgets` specifies ("A new month without a budget"); once answered, a row SHALL grey out in place and say what was decided.

#### Scenario: Budget requests in the one Needs list

- **WHEN** a budget request waits on the reader and another of their own was declined
- **THEN** both appear as rows in the existing Needs you filter and count, with links to the Spend record and no separate panel

#### Scenario: A declined budget request no longer needs you

- **WHEN** a person's declined budget request can no longer receive a second look, including after the month closes or after its second decision
- **THEN** it leaves Needs you and appears in Done without an action

#### Scenario: Needs you and waiting on others

- **WHEN** a member proposes a change to a team goal and the team's lead opens the Home
- **THEN** the lead's Needs you lists a "Proposal" row with the goal's title, "<what it changes> · <requester>'s proposal" and **Review**, which opens the request in the review drawer, and the requester's "Waiting on others" lists it with "Your proposal · Waiting on <lead>"; after a counter it is the requester's "Your proposal came back" row, "An approver suggested a change", with **See the change**, and after the goal's owner saves a newer version the requester's row reads "The goal moved on to v<n>" with **Update to v<n>**

#### Scenario: Asks and alignments

- **WHEN** an ask of the lead's team is open and an alignment request with a company goal is pending
- **THEN** the lead's Needs you lists an "Ask" row "<who asked> asked <team>" with the ask's words and **Accept or decline**, and the workspace owner's an "Alignment" row with **Review**; each opens its tab

#### Scenario: Two alignment requests on one goal

- **WHEN** Lena asks twice to align with Milo's goal, contribution only with one session and work toward with another, and Milo opens the Home (`scripts/test-v2.mjs` "A1-cross-9 (ui): ...")
- **THEN** the two rows read "Contribution only · session …<key end>: Lena asks to align with this goal" and "Work toward, usage moves · session …<other key end>: Lena asks to align with this goal"

#### Scenario: An app with no goal read

- **WHEN** a workspace owner opens the Home with no launched change, one app that has read the goals and one that has only connected (`initialize` and `tools/list`)
- **THEN** neither app is a row; one muted line under the list says "Align has recorded no goal read from <second app>" with **See apps**, nothing counts the connection as a read, and nothing on the page says "on the current plan"

#### Scenario: A failed read

- **WHEN** one of the Needs list's reads fails
- **THEN** the heading reads "At least <n> things need you" (or "Some of this could not be read"), each filter's count reads "<n>+" (or "?"), and the list says "Align couldn't read the <source> just now, so this list may be missing items and its counts are at least what you see. Reload to try again."; nothing shows zero in its place, and when every read is refused the list says only "Align couldn't read this workspace for you, so what needs you here is unknown. If you aren't a member, ask a workspace owner for an invite."

#### Scenario: Not in the workspace

- **WHEN** a signed-in person who is not a member opens `/app/w/<ws>` or any page under it: the workspace doesn't exist, was deleted, they were removed, or they were never in it
- **THEN** the page shows only the top bar and "This workspace doesn't exist or you're not in it" with a link to `/app` ("Go to your workspaces"): no workspace tabs, no Needs list, no "unknown" and no "Reload" (that is for a read that failed, not for a 404)

#### Scenario: A declined request on the requester's Home

- **WHEN** an approver declines a member's change request with a reason
- **THEN** the member's Needs you shows a "Declined" row with the goal's title, "Declined by <approver>: “<reason>”" and **Propose again**, counted in the heading; on the approver's, the workspace owner's and every other Home it is at most a "Declined" row under Done

#### Scenario: Opened, it moves to Done

- **WHEN** that member opens the declined request's review, or presses **Propose again**
- **THEN** it leaves their Needs you for Done and does not come back in that browser

#### Scenario: A newer request replaces the declined one

- **WHEN** that member instead sends a new request on the same goal, and later withdraws it
- **THEN** the declined request leaves their Needs you when the new one is sent and does not come back after the withdrawal

#### Scenario: First-run card above the list

- **WHEN** the first-run card is shown and something needs the person (`scripts/test-v2.mjs` "U3 (LIM-2472): ...")
- **THEN** the compact card comes above the Needs list

#### Scenario: A workspace with no goals

- **WHEN** a workspace has no active goal the person can see and nothing needs them
- **THEN** the heading reads "No goals here yet", the first-run card leads (see "Home first-run card"), and there is no Needs list, no "Since you last looked" and no "Goals"

#### Scenario: A teammate's request

- **WHEN** a teammate's request for a code review waits for this person's answer (`scripts/test-agents-pages.mjs`, part "a teammate's request")
- **THEN** Home lists it with who asks and its summary, the numbers of Home's heading and of the menu count it, its row opens Teammate requests, and nobody else's Home has it

#### Scenario: Goal lines

- **WHEN** the person opens the Home of a workspace with active goals
- **THEN** "Goals" has one line per goal: its title linking to the goal page, its version and team, chips only for an approved change not launched (which opens it in the review drawer), "On hold", the newest launch's delivery or agent time above zero, and **Work** linking to `/app/w/<ws>/work?goal=<goal>`

#### Scenario: Who created a goal

- **WHEN** another member creates a goal the person can read after the person's last visit, and later saves its version 2
- **THEN** "Since you last looked" says that they created the goal and that they saved version 2 of it, by name; a goal the person created themselves gets no line

#### Scenario: A colleague's hold

- **WHEN** a colleague puts a goal's agents on hold, releases them and records an ask of the person's team while the person is away (`scripts/test-v2.mjs` "web-plan 4: ...")
- **THEN** "Since you last looked" lists the hold, the release and the ask with the colleague's name, the goal and the ask's words, and never says that nothing changed

#### Scenario: A target change that waits on someone

- **WHEN** a person proposes a new share of agent time for a goal the reader decides on (`scripts/test-v2.mjs` "web-plan 3 (ui): ...")
- **THEN** the reader's Needs you has a "Target change" row with the goal's title, "Target of agent time: 20% → 35% · <requester>'s target change" and **Review**, which opens it on Alignments, and the requester's "Waiting on others" lists it

#### Scenario: Leaving Home by a full page load

- **WHEN** the person reads Home with lines in "Since you last looked", reloads it, then opens /trust in the same tab and comes back to Home by its URL
- **THEN** the reload shows the same lines, and coming back shows "Nothing changed since your last visit." (it compares against when they left Home, not the tab's earlier comparison); a reload after that keeps the new comparison

### Requirement: Live workspace

A workspace page SHALL show what others change there within about a second, without a reload, through one
Server-Sent Events stream per workspace and tab, `GET /api/v2/workspaces/<ws>/stream` (cookie only; members and
viewers; a non-member `404`, an `Authorization` header `403 bearer_not_allowed`; at most 4 streams of one person on one
workspace, and a cap per workspace and per server well under what the server takes in all, so streams never crowd out
ordinary requests; one more is `429 too_many_streams`). The stream SHALL carry no content of its own: after a write to the workspace
it reads the person's own views again (the Home, the change requests, the goals feed, the sessions, the alignments, the
asks, the holds and how far each got, presence, and for a workspace owner the record) and names the ones that moved for that person (`change`), and the page reads those again through the reads it
already makes, so the stream shows nobody anything their reads would not. A write to another workspace, or one the
person can't read, SHALL send them nothing, and no event id SHALL let them count such writes: an id is an opaque token
of their own stream, never a counter. A browser that reconnects with `Last-Event-ID` SHALL be told what moved meanwhile,
or to read everything again when the id is unknown (a restart). A keep-alive comment every
15 seconds keeps proxies from closing it; every 30 seconds the stream checks the sign-in and membership again and ends
with `gone` when either is lost. A page SHALL open its stream once its own reads have ended and it has come to rest, about
a second later (after 8 seconds at the latest), so the stream never competes with them; a change made in that second
shows with the next one. Only a tab on screen SHALL hold a stream. A browser opens at most six connections to one HTTP/1.1
address, all its tabs together, and an open stream keeps one: with six tabs open the next page would not load and a
pressed **Hold** would wait unsent. A hidden tab closes its stream; when the person comes back to it, it opens one with
the last event id it had, or reads everything again if it never had one. A page whose stream can't be opened or keeps
failing SHALL say so ("Updates when you act or reload"), Home in its header and every other page at its top, go on trying
and keep its reads as before; Home with a stream says "Live".

The Requests tab, the goal page (the goal, its hold, its change requests, its Agents on this goal card and its Agent
activity card), the Asks tab, the Agents page, the Goals tab, the Work and Dependencies pages and the record SHALL read
again when their views move, as the Home does (LIM-2516). A live read SHALL
never blank what is on screen or take away what the person is doing: a filter, a search, an open form and its text
stay. On the Asks tab a half-written "Came up again" note stays in its form when someone else decides or adds to that
ask, and the ask keeps its place on the tab until the form is closed. When that decision means the ask takes no more
notes (done, declined, withdrawn), the form SHALL stay open with its text editable and copyable, say why ("This ask was
<marked done, declined or withdrawn> by <name>, so Align won't record this note. Your text stays here to copy."), have
its Save off, and offer **Discard this note** (**Close** with nothing written); if the ask is reopened, Save is back. On the goal page, a New version form holding an edit SHALL stay on the version it opened on when a newer version
lands: it says "This goal is now version <n>. Your edit started from version <m>, so Align won't save it over the newer
one. Your text stays here to copy.", its Save is off, and **Start again from version <n>** opens it on the newer
version; an untouched form simply follows the goal. An answer to a request on someone else's agent session moves none
of the reader's views, so the Agents on this goal card shows it at its next read.

On Home's Needs list and the Proposals tab, a row that a live read added or changed SHALL be marked "New" or "Changed
just now" for about 8 seconds, each mark for its own 8 seconds, and the list SHALL say it once politely to a screen
reader ("1 new decision waits on you.", "1 proposal changed just now.", "1 new thing needs you."). Nothing is marked on
the first read, on a reload, without a stream, or for what the person did on that page: a read that follows the page's
own write within 3 seconds marks nothing, even if someone else's change arrived with it. With reduced motion the mark
appears without its fade. On the Proposals tab every row on screen when a live read is asked for stays in view, in its
new state, and the filter stays where it was, until the person changes the filter or the search.

An approval SHALL be seen travelling: on the review's lane map, the card the request moved to lights and the line it came
along draws itself; on Home's goal lines and the Work page's sessions panel, the live presence line shows a member or
owner, per active goal they can read, how many shared sessions bound to it by their current epoch Align heard from
(shared, bound, usage, activity, or a receipt an agent's own turn sends: applied, accepted, declined) in the last 15
minutes. What a computer confirms for all its sessions, finished ones too (received, enforced), and what is done to a
session on the web are not news from its agent (`lib/v2/plan-reach.ts` `heardSessions`): "<n> agents are working toward this goal
now", with "· <n> paused" for those whose agent is stopped or whose sharing is suspended, and "(<n> yours)". On a goal
on hold the line says "· <n> on hold", and a session counts there once its computer confirmed the hold, as in the hold's
banner: until then it is still working. Other people's sessions are counts only, with nothing per session. The person's
own sessions are a dot each, filled once the session confirmed the newest directive Align sent it (received, applied or enforced: a delivery receipt)
and hollow while it is only sent; a paused one shows two bars. When a directive reaches one of them its dot is ringed for
a moment and the line says what Align sent ("Align sent the new goal version to your 2 agents."). A viewer sees no
presence. Presence names no person, key or title. With reduced motion the states show without the movement.

After the count the line SHALL say which version of the goal those sessions have, as counts, so a launch answers "which
work is still on the old one": "All <n> have version <v>" ("It has version <v>" for one), or, in the pending colour, "<n>
have version <v> · <m> still have version <u> and get version <v> at their next prompt or tool call". Sessions on several older versions
read "<m> still have an older one (2 version 4, 1 version 3)", and one with no version recorded "none yet". A session has
a version when it was in its agent's context: the version it was bound at, or a newer one with an `applied` receipt
(`lib/v2/plan-reach.ts`). A receipt that only says the version is on the computer does not count. The words never say that
an agent follows a version, which Align cannot see. The goal page SHALL show the same line under its pills.

#### Scenario: The page rests before its stream opens

- **WHEN** a page's last read has ended and its computer then needs a second to draw it (`scripts/test-agents-pages.mjs`,
  part "a slow computer")
- **THEN** the page is at rest, with no request open for half a second, before it asks for its stream

#### Scenario: Which work is still on the old version

- **WHEN** a goal gets version 2 while a session shared toward it has version 1, then the session's computer receives it, then its agent has it (`scripts/test-v2.mjs` "which work is still on the old version (web): ...")
- **THEN** Home and the goal page say "1 still has version 1 and gets version 2 at its next prompt or tool call" until the agent has it, then "It has version 2", without a reload

#### Scenario: A finished session after a launch

- **WHEN** a goal gets version 2 and a computer confirms it for a session that finished hours ago (`scripts/test-server-load.mjs` "after a new version, presence, ...")
- **THEN** the session is not counted as working, nor listed as heard from in the last 15 minutes, and what the goal page says about the old version is about the other sessions

#### Scenario: Approve in one window, see it in another

- **WHEN** an approver approves a change request in one window while its requester has Home open in another (`scripts/test-v2.mjs` "live: ...")
- **THEN** the requester's stream sends `change` naming `home` and `changes` within about a second, and the Home's queue and goal lines read again

#### Scenario: Pages left open

- **WHEN** a person has Goals, Work, Dependencies and the record open while somebody creates a goal and puts another on hold (`scripts/test-agents-pages.mjs`, part "open pages stay current")
- **THEN** each of the four shows it without a reload

#### Scenario: Many tabs

- **WHEN** a person has seven tabs of two workspaces open in one window, comes back to the first and holds a goal, then comes back to another, and to one that was hidden before its stream opened (`scripts/test-agents-pages.mjs`, part "many tabs")
- **THEN** all seven open, one stream is open at a time, the hold goes through, and each tab shows what changed while it was hidden, without a reload

#### Scenario: No stream to be had

- **WHEN** four live views of a workspace are open for a person and they open one more in another window (`scripts/test-agents-pages.mjs`, part "a page that is not live")
- **THEN** it says "Updates when you act or reload" once, and stops saying so when there is room for its stream

#### Scenario: Another workspace

- **WHEN** someone acts in a workspace the person is not in, or on a private goal they can't read
- **THEN** the person's streams send nothing for it

#### Scenario: Reconnect

- **WHEN** a stream drops and the browser reconnects with the last event id after a change it missed
- **THEN** the new stream's `hello` names the views that moved; with an id the server doesn't know, `resync: true`

#### Scenario: Changed in another window (`scripts/test-v2.mjs` "live surfaces (LIM-2516, Requests): ...")

- **WHEN** an approver has the Proposals tab open on "Waiting on me", a request on it is withdrawn in another window, and another request is sent
- **THEN** the withdrawn request's row stays in view in its new state, marked "Changed just now", until the filter changes; the new request arrives marked "New" and the tab says "1 new decision waits on you."; each mark is gone after about 8 seconds; a request the approver approves from the row itself is never marked

#### Scenario: An edit and a newer version (`scripts/test-v2.mjs` "live surfaces (LIM-2516, goal page): ...")

- **WHEN** a goal's owner has the goal page open and a version of the goal is saved in another window, first with the New version form untouched, then while typing in it
- **THEN** the untouched form follows the new version; the edited form keeps the typed text, says the goal is now the newer version, won't save over it, and **Start again** opens it on the newer version; the heading follows both times

#### Scenario: An ask recorded elsewhere (`scripts/test-v2.mjs` "live surfaces (LIM-2516, Asks): ...")

- **WHEN** a workspace owner has the Asks tab open, a member records an ask in another window, and the ask is accepted elsewhere while the owner is writing "Came up again" on it
- **THEN** the ask shows without a reload, then shows as accepted, and the half-written note is still in its form

#### Scenario: An ask closed under a half-written note (`scripts/test-v2.mjs` "live surfaces (LIM-2516, Asks): when the person who recorded an ask withdraws it ...")

- **WHEN** the person who recorded an ask withdraws it while a workspace owner is writing "Came up again" on it
- **THEN** the card stays under its heading, the form keeps the words and the cursor and says who withdrew the ask, Save is off, and **Discard this note** closes the form, records nothing, leaves the keyboard on the ask's card and lets the card move to the section it now belongs to

#### Scenario: A paused session

- **WHEN** a workspace owner stops the agent of a session bound to a goal
- **THEN** presence for that goal counts the session paused instead of working: every open page of a member or owner who can read the goal shows "· 1 paused", and the session's own person also sees its dot as paused with the stop sent; a viewer's page shows no presence

#### Scenario: One of two computers has confirmed a hold

- **WHEN** a goal with two agents heard from lately is put on hold, and then one of their computers confirms it (`scripts/test-server-load.mjs` "on a goal on hold, presence counts a session as on hold once its computer confirmed it ..."; `scripts/test-agents-pages.mjs`, part "how far a hold got")
- **THEN** the live line counts both as working until then, and after it "1 agent session is working toward this goal now · 1 on hold", the same number as the hold's banner

### Requirement: Evidence class on every agent-status item

Every item in the web app that says what agents or their sessions did, received or reported SHALL carry exactly one
evidence class, and nothing SHALL be inferred past it (no working, stuck, blocked or diverged state). Every screen
shows it the same way, as one label with an icon, in one set of words: "Receipt" (Align delivered something and
recorded it), "Agent reported" (the agent's own words), "Self-reported" (a link a person added; Align does not check
it) or "Not observed" (Align has nothing; dashed), `app/app/_ui/ds/evidence-label.tsx` (founder ruling, LIM-2513, Nov
13: one evidence wording). That covers the Home's Needs list, the Apps tab, the Requests list, the review drawer, the
Work page, the goal page's Agent activity card ("Agent reported" from the align CLI's bindings, usage and work signals,
else "Not observed"), each session's answer on the Agents on this goal card ("Receipt" for a request received and not
answered, "Agent reported" for an answer, "Not observed" otherwise), the value card's "Agents on the new version" line
("Receipt" once any receipt for the launched version arrived, else "Not observed") and its "Apps" row
("Receipt" when Align sent the launched version to an app the reader can see, else "Not observed"), and the Agents
page's stop or resume progress (the same rule). Running text uses the same words in lower case ("shown as
self-reported", "labelled agent reported"), never another name for a class. Where an MCP
read returns the same item (`align_get_goal_activity`), it SHALL carry the same class as `evidence_class`.

#### Scenario: One class per item

- **WHEN** a goal has two bound sessions that reported activity, a checkpoint request one session's developer accepted and another declined, a launched change whose directive a session received, and a resumed session whose machine sent no receipt yet
- **THEN** the Agent activity card shows "Agent reported", each request answer "Agent reported", the value card's delivery line "Receipt" and the Agents page's "Resume sent, not yet received" "Not observed", one label each, the same label the Home and Apps use

### Requirement: Home shows outcomes due

Outcomes SHALL rank after budget requests in the approver order and after launches in the requester order.
The Home read SHALL return unanswered expectations
assigned to the caller with `due_on` no later than today in UTC, provided the caller can still read the request
and answer. Each row SHALL show the goal title, measure text
at launch, expected value, time due, "Self-reported", and the three outcome choices, with optional note and
evidence link. After an answer the row SHALL grey out in place. When the read fails, the count SHALL be partial
and Home SHALL show its read error. Home SHALL refresh outcomes with its other reads and when the window regains
focus.

#### Scenario: An expectation is due

- **WHEN** the launcher opens Home on or after the UTC due date with an unanswered expectation
- **THEN** it appears once under Needs you, below decisions and launches, and answering it greys the row in place

#### Scenario: Outcomes could not be read

- **WHEN** Home reads its other items but the outcomes read fails
- **THEN** the count is partial and Home identifies the read that failed

### Requirement: Home first-run card

The Home SHALL mount its first-run card ("Get started") once its read returned both the goals and the apps sections
(an unread Home shows no card), right under the heading and above the Needs list. The card ends by rule, never by a
dismiss: it has no **Hide** button and keeps nothing in browser storage. It takes one of these forms:

- In a workspace with no active goal the person can see, for an owner or member: "Start with a goal", "A goal comes
  first: it is what people decide on here, and what Align sends to agents." then "Set the first one, or connect one agent first." or "Set the first
  one.", with **Set the first goal** (the one filled action, a link to `/app/w/<ws>/goals?first=1`), and, until an app the person connected has made a request,
  **Connect one agent**, which opens the connect steps in place ("Hide the steps" closes them). This form shows whether or not the person has connected an agent. For
  a viewer it is one line, "This workspace has no goals yet. A workspace owner or member sets them."
- Once the person can read a goal, for an owner or member who has shared no session here, while no app they connected has
  a `last_used_at` or `last_read_at`: a compact card, "Connect your agent" and "Share a project folder toward a goal. New Claude
  Code and Codex sessions there open with it, and get the new version when it changes.", the share step below and **Connect another AI app**, which opens the
  connect steps in place ("Hide the steps" closes them).
- Once they have shared a session here, in the card's place, while one is shared: "Shared now: <repository> (<app>) on
  <computer>, toward “<goal>”. Its agent has version <v>, the newest.", or with where the newer version is, in the words of
  the Agents on this goal card, and how many more are shared.
- Otherwise (an app the person connected has made a request, or a viewer with goals to read) no card; on the sample's
  own Home the line "Northstar is fictional. Its company, teams, goals, proposal, agents and spend are made up so you can try
  each step." stays (it is also at the top of the compact card there).

A sample is a workspace that `GET /api/v2/workspaces` marks `is_sample`, or, from a server that does not say, one named
"Northstar (sample)". The web app SHALL NOT offer to create one; a sample made earlier, or through the API, keeps the line
above and the lesson below.

The share step (`app/app/w/[ws]/share-step.tsx`, also on the Goals tab after a workspace's first goal made outside the setup) SHALL show one
command, built by `lib/paste-lines.ts`, with **Copy**, to paste into a terminal in the folder of a project: it finds `align` (off this computer it installs it first, if it is
missing), pairs the computer with this server by address, adds Align to its coding apps, and shares the folder toward the goal. The workspace and the goal are named in it as they
are, or by id where the name would be read as something else. The goal is the one just made, else the newest one the person's
sessions can work toward, with a list to choose another; when there is none it says so and links to the form, and when the newest
active goal of somebody else has no team while the workspace has one, it names that goal and whom to ask to give it a team. For a person with a paired computer it SHALL name that computer and
show the share alone (pairing again would end the sharing of its sessions), with the line for another computer below, or, when the computer
was not given this workspace, first link to the Devices page. Under the command "What you will see" SHALL say what happens next: the
approval, the terminal's question whether to share the folder (and that it may ask about recording commits), and that a new session in that folder opens with the
goal, its measures and its limits. While shown, the card SHALL read the apps, the person's computers and their sessions here every 5 seconds, so
approving a computer changes the command and a shared session takes the card's place without a reload. The whole command SHALL show, also on a phone. A
command that may install `align` SHALL say that it needs Node 24 or later. The line for another computer SHALL be there only on a server that other
computers reach, and SHALL link to the Apps tab for the command that connects one.

In the sample, the newest shared session SHALL be followed by the sample's one lesson, by the version of its goal the session started
with, the one its agent has and the newest one. While a change to that goal waits for this person: "Now change the plan while the
session runs", with the presses that approve it. When the goal is newer than what the agent has: "Now ask the session". When the agent has a newer version
than the session started with, and only then: "The running session has the new plan", with a link to create a workspace. A session that started with the newest version,
with no change waiting, was reached by nothing: the owner of its goal is told so, and how to make a new version. For the change request the sample comes with, Home quotes the line Align adds to the
session's next message, word for word (`SAMPLE_UPDATE_NOTE`; test `hooks` "the sample's words: ..." makes it with the hook's own code), and for no other change. The card's last step names the change that waits only while one waits on the goal that is chosen.

The connect steps SHALL say that an app connected this way reads the goals when it asks, gets no update by itself and can't be stopped by Align, then "Paste this into a terminal (sh, bash or zsh), then choose this workspace and Allow on the
Align page that opens:", show the Claude Code line of the Apps tab (`lib/paste-lines.ts`, from the MCP URL that
`GET /api/v2/workspaces/<ws>/apps` returns) with **Copy** above it, say that it adds Align to Claude Code for the
person's user account (every folder) and starts the sign-in and writes no hooks and no settings in their folder, what to do when the terminal doesn't find `claude`, list
under "It can read, as you" what a connected agent can read, one line per read tool the server lists for a
`goals:read` token (`lib/mcp/read-tools.ts`, the activity line marked "(agent-reported, not observed by Align)"; in
the app's words, "Decision records: who approved or declined a change, and why", never "rejected": `scripts/test-v2.mjs`
"c9 W2: ..."), say that it can't propose, approve, launch or change anything here (and that, if allowed when
connecting, it can add evidence links to change requests, labelled agent reported), and link to the Apps tab ("Using
Codex or another app? See the Apps tab."). Its status line (a polite live region) SHALL say only what Align has seen:
"No AI app is connected to this workspace yet." (to a workspace owner) or "You haven't connected an AI app to this
workspace yet.", or for each app the person connected that is approved with no request "<app>: approved <time>, Align
hasn't seen it connect yet", or "Couldn't check connected AI apps just now. Align tries again in a few seconds."; it
explains that once an app connects, the Apps tab shows when it last connected (any request to Align) and, separately,
when it last read the goals, and that connecting is not a read. While mounted and the tab is visible, the card SHALL
read `GET /api/v2/workspaces/<ws>/apps` at once and then every 5 seconds until an app the person connected has a
`last_used_at` or `last_read_at`; when that happens after the card saw none, the Home reads again, and the compact
card goes (the empty-workspace card stays, without **Connect one agent**).

#### Scenario: An empty workspace

- **WHEN** an owner or member who has connected no agent opens the Home of a workspace with no goals
- **THEN** the card reads "Start with a goal" with **Set the first goal**, **Explore the sample** when the sample can be had, and **Connect one agent**; a viewer sees only "This workspace has no goals yet. A workspace owner or member sets them."

#### Scenario: Compact, above the list

- **WHEN** an owner or member who has connected no agent opens the Home of a workspace with goals, with the Northstar sample in another workspace
- **THEN** the card reads "Connect your agent" with **Explore the sample** linking to the sample's Home, the filled-in command with **Copy**, and **Connect another AI app**, above the Needs list

#### Scenario: Connect steps

- **WHEN** the person presses **Connect another AI app** (or, in an empty workspace, **Connect one agent**)
- **THEN** the steps show the Claude Code line with **Copy**, the read list with one line per read tool of the server's `tools/list`, what it can't do and "No AI app is connected to this workspace yet." to a workspace owner

#### Scenario: From a goal to a shared session

- **WHEN** a person with no paired computer creates a workspace's first goal, then pairs a computer without this workspace, gives it the workspace, and shares a session toward the goal (`scripts/test-v2.mjs` "next step after a goal (ui): ...")
- **THEN** the goal's card and Home show the same command with this server's address, the workspace and the goal; then Home names the computer, links to the Devices page, and shows the share alone; and once the session is shared Home names it, its computer and its version in the card's place, all without a reload

#### Scenario: A session that started after the change

- **WHEN** a person approves the sample's change first and then shares a session toward its goal, which starts with version 2 (`scripts/test-v2.mjs` "sample (ui): for a session that started after the change was launched, ...")
- **THEN** Home says "This session opened with version 2, the newest." and leads to the goal's form for version 3; only after that edit has reached the session does it say that the session has the new plan

#### Scenario: In the sample

- **WHEN** the person opens the sample's own Home
- **THEN** it says "Northstar is fictional. Its company, teams, goals, proposal, agents and spend are made up so you can try each step."

#### Scenario: Status follows what Align sees

- **WHEN** the person approves an app that has not made a request yet, and later the app makes one
- **THEN** the status first says "<app>: approved <time>, Align hasn't seen it connect yet", and after the request the Home reads again, the compact card is gone, and the Needs list's muted line says "Align has recorded no goal read from <app>" until the app reads the goals

### Requirement: Web app fits a phone

Every `/app` page SHALL fit a 390×844 screen with no sideways scrolling (`document.scrollingElement.scrollWidth` no
wider than the window): the top bar, the workspace tabs and the passkey prompt wrap, padding narrows below 640 px, a
word longer than its line (a link label, a URL, a host or a path) breaks instead of running off the side while button
labels break only between words, and the Spend and Apps tables show each row as lines labelled with their column
names. Below 640 px the chrome SHALL be compact: the top bar drops the person's name (the Account page has it), the
passkey prompt is one short sentence ("Sign in with a passkey instead of an email code."), and the workspace tab row
drops the workspace's name and role (the switcher shows the name), so a workspace page's heading starts above y=300 on
a 390×844 screen; and every action control SHALL be at least 44 px tall below 640 px (in px: the root font is 15 px,
so a rem height falls short): every button and select, the text-styled ones too (the top bar's **Sign out**, the
passkey prompt's **Not now** and **Add a passkey**, **Paste meeting notes**, **Remove** on the People tab). At 320 px
wide every page SHALL still not scroll sideways: a form row that holds several fields (a measure, its target and
**Remove**; a limit's meeting, date and **Remove limit**) puts its first field on its own line below 640 px, so no
field collapses. At every width from 500 to 1440 px the Home, Goals, goal, Requests and Apps pages SHALL not
scroll sideways (page or main column), and a long button label SHALL wrap inside its container. The workspace switcher
SHALL be the browser's own select, listing only the person's workspaces, so its list never runs off a narrow window.
The Apps tab SHALL read the connected apps once, through `GET .../apps`, and SHALL not poll; the Home reads them
through `GET .../home` twice when it opens (its own read and its Needs list's) and again at most once a minute while it
stays open, and its first-run card checks `GET .../apps` as "Home first-run card" says.

A title in a list SHALL be read in full or wrap, never cut to a few letters by what stands beside it. Titles, measures and
reasons SHALL read in the direction of their own script. A drawing whose words get too small on a phone (who decides, on the
decision page) SHALL be a list there.

Budget team and month controls, the CSV export month and download, all budget forms and request actions SHALL fit the same 390 pixel rule and have controls at least 44 pixels tall. Each panel SHALL have its own accessible labels so selecting the export month never changes the budget month.

#### Scenario: Two month controls on a phone

- **WHEN** a person uses the budget panel and the export panel at 390 pixels
- **THEN** each panel fits the page, every action control is at least 44 pixels tall and changing either month leaves the other selected month unchanged

#### Scenario: Home on a narrow desktop window

- **WHEN** a person who has several things to decide opens Home at 1024 px (`scripts/test-v2.mjs` "web-plan (ui, 1024): ...")
- **THEN** every title in the Needs list is shown in full, with what kind of thing it is above or below it; at 1440 px each row is one line, with its button beside its title (`scripts/test-v2.mjs` "web-plan (ui, 1440): ...")

#### Scenario: Other scripts and very long names

- **WHEN** a goal's title and measure are in Arabic, another goal's title is one word of 158 letters, and a person opens the goal and History, at 390 px too (`scripts/test-v2.mjs` "web-plan (ui): a goal's Arabic title ..." and "web-plan (ui, 390): History ...")
- **THEN** the Arabic title and measure read right to left, and no page scrolls sideways

#### Scenario: Compact phone chrome

- **WHEN** a signed-in person with the passkey prompt due opens a workspace's Home on a 390×844 screen
- **THEN** the heading starts above y=300, the top bar has no person's name, the prompt reads "Sign in with a passkey instead of an email code." and the tab row has no workspace name; at 1000 px the name and the workspace show again

#### Scenario: Tap targets and widths

- **WHEN** the person opens Goals, a goal, Requests, Apps, Agents, People, Account or Devices at 390 px, and the Home, Goals, a goal with its tree, Requests and Apps at 500, 600, 700, 768, 1100, 1268 and 1440 px
- **THEN** every button and select in the top bar, the passkey prompt and the page at 390 is at least 44 px tall, no page scrolls sideways, and at 700 px the workspace switcher is on screen and lists exactly the person's workspaces

#### Scenario: A 320 px phone

- **WHEN** the person opens the workspace list, Home, Goals (with the New goal form), a goal page (with its New version form), People, Requests, Asks, Spend, Apps and Account at 320×640
- **THEN** none scrolls sideways, and each measure field is as wide as the form

#### Scenario: Phone

- **WHEN** a signed-in person opens the workspace list, account, device, devices, request access, a workspace's Home (with its first-run card), Goals tab, a goal page, People, Agents, Alignments, Requests (an open request's decision and confirmation included), Asks, Spend or Apps on a 390 px wide screen
- **THEN** nothing scrolls sideways, approved now and proposed stack, and an Apps connection reads as its name, then "Sends you back to", "Connected by", "Approved", "Last connected" and "Last read the goals" lines, then **Disconnect**

### Requirement: Workspace Goals tab

The Goals tab at `/app/w/<ws>/goals` SHALL list the goals the person can read from `GET /api/v2/workspaces/<ws>/goals`,
and SHALL give everyone but viewers a "New goal" form that posts to `POST /api/v2/workspaces/<ws>/goals`.

The form SHALL open with one sentence on what a goal is for and one worked example, which **Use this example** puts into
the form while the form is empty. It SHALL then ask for three things only: the goal, what done looks like (one measure
with its target) and who approves changes to it ("Only you", one of the person's teams, naming its other leads, or, for a
workspace owner, "You or any workspace owner, as a company goal"). Everything else SHALL be under **More**, closed: where
the measure's value comes from, more measures, limits, who can see it, the share of agent time and "Repositories and
folders" ("Only for goals with code. …"). Closed, More SHALL say what it holds ("Filled in: 1 more measure, 1 limit"), and
nothing typed in the form SHALL be lost when it is opened or closed. A field under a closed More that keeps the form from
being sent SHALL open it. A target, or a place the value comes from, without what it measures SHALL stop the form at that
field with the reason beside it ("Say what you will measure. You gave it a target."), never be left out of the goal; the
change form and the New version form SHALL do the same ("Enter a label for Measure <n>."). Beside who approves, the form
SHALL say who can propose a change: "Members who can see it can propose a change.", and for a goal only its owner sees,
"Nobody else sees this goal."

To a person who is in no team, in a workspace with a team or a second person, the form SHALL say, before **Create goal**,
"You are in no team, so only your own agents could work toward this goal without asking you." and the way out: a workspace
owner gets **Join <team> as lead** for up to three teams (it joins, and the form's goal is then for that team) or, with no
team there, a link to create one on People; anyone else is told that an owner or a team's lead can add them. Alone in a
workspace without teams nothing is said. It never keeps the goal from being created.

#### Scenario: Goal list

- **WHEN** a member opens the tab
- **THEN** each goal links to its goal page and shows its status pill, a "company" pill for a company goal, its visibility ("Only me", "My team", "Everyone in the workspace"), its team, "your work can count here" (green) or "ask before your work counts here" (amber), "target <n>%" when it has a target share, "last 7 days <n>%" (amber when 10 or more points from its target) when it has a target or had shared agent time in the last 7 days, its owner ("Yours" for the person's own) and version, its measures, and one chip per limit ("Must", "Must not" or "Out of scope" and its text, at most 5); with none, "No goals you can see yet."

#### Scenario: Create a team goal

- **WHEN** a member fills Goal (up to 300 characters), "What done looks like" and its target, "Who approves changes to it", and under **More** whatever else they want (measures up to 10, limits, "Who can see it", the optional "Target share of agent time (%)" with the share other goals already take, repositories and folders), and presses **Create goal** (`scripts/test-v2.mjs` "web-plan, first-run 6 (ui): ...")
- **THEN** the page posts `{title, level:"team", visibility, team_id, measures, anchors, limits, target_share}` (the team is the approver chosen, `null` for "Only you"; limits from the limit editor, empty rows left out; a blank target is `null`), says that the goal is set with a link to it, moves the focus there and lists it, and **Set another goal** opens an empty form; a target that would put the workspace's targets over 100% shows the server's message; a goal only a team may see needs a team, which the form says beside **Create goal**

#### Scenario: Create a company goal

- **WHEN** a workspace owner chooses "You or any workspace owner, as a company goal" under "Who approves changes to it"
- **THEN** visibility is fixed to "Everyone in the workspace", and the page posts `{level:"company", visibility:"workspace", …}` with no `team_id`; members are not offered the choice, and viewers have no form

#### Scenario: Opening and closing More

- **WHEN** a person uses the example, adds a second measure and a limit under **More**, closes More and opens it again
- **THEN** everything typed is still there, the closed line said what it holds, and the goal is created with all of it

#### Scenario: A target without what it measures

- **WHEN** a person types a goal and a target, leaves the measure empty and presses **Create goal** (`scripts/test-v2.mjs` "web-plan (ui): a target typed without what it measures ...")
- **THEN** no goal is created, "Say what you will measure. You gave it a target." stands at the measure, which has the focus, and the target is still there; with the measure filled in, both are saved

### Requirement: Goal-list review on Goals and Home

The Goals tab SHALL offer workspace owners a "Review the goal list" section, once the workspace has a goal, with one
sentence on what it is for. When a review is due and the owner sees
an active goal, Home SHALL offer a quiet link outside the Needs you count. The review SHALL send no alert and stay
available on Goals when deferred or completed. Show the UTC month used for usage. Each question SHALL say why it came up and link to
the existing flow as appropriate. Use the goal page's **Propose a change** or **Save a new version**, the
existing **Hold agents** controls, and the **Drop this goal** confirmation for an owner who owns the goal.
An owner who cannot drop a goal can propose changing its status. An expectation question can link to its decision
record. A date-only deadline SHALL use the person's readable date format without shifting the UTC calendar date.
Goals that lack usage or a value for a measure SHALL say so, never zero. When creating a goal or saving a version,
goal authoring SHALL indicate where to add a reading after saving a new measure. The full proposal and counter editors
SHALL explain that new measures become available after launch. The live goal SHALL offer the reading control to
eligible readers once the measure exists.
The review SHALL offer **Remind me in a week**, **Mark reviewed**, and **Snooze for a week** on inactivity questions.
It SHALL fit at 390 px.

#### Scenario: An owner reviews the list on a phone

- **WHEN** an owner follows the Home link at 390 px and reads the questions or defers the review
- **THEN** questions and actions fit, each existing action opens its existing flow, and deferring shows the return date and clears the Home link

#### Scenario: The goal page loads after following a review link

- **WHEN** an owner follows **Save a new version**, **Hold agents** or another goal-section link from the review
- **THEN** the goal page brings the corresponding section into view when it renders

#### Scenario: A proposal adds a measure

- **WHEN** a person proposes a new measure and sends it for approval
- **THEN** the editor explains that the measure becomes available after launch, and the live goal offers a reading for it only once the change is launched

### Requirement: Limits from pasted meeting notes

The Goals tab and the goal page's "Limits" card SHALL give everyone but viewers **Paste meeting notes**, which sends
`{notes, source:{title, date}, prefer_goal_id?}` to `POST /api/v2/workspaces/<ws>/limits/suggest` (`prefer_goal_id`
is the goal page's goal) and shows the suggestions grouped by goal, each with a checkbox (ticked unless the goal
already has a limit like it), its kind and text, and the sentence it came from. Nothing is saved until the person acts
on a group: **Add to a new version** (only when the response says `can_edit`) opens that goal's page with the new-version
form filled in with the goal's limits plus the ticked ones, and **Propose these limits** (when `can_propose`) posts a
change request with `changes.limits` set to the goal's current limits plus the ticked ones and the reason
"Limits from <meeting>, <date>".

#### Scenario: Notes with no rule

- **WHEN** a member pastes notes in which no sentence reads like a rule
- **THEN** the page shows "No limits found. Write them as rules, like “The three models must not all fit on the GPU.”"

#### Scenario: Proposing suggested limits

- **WHEN** a member who does not own a suggested goal presses **Propose these limits**
- **THEN** the page reads the goal again, posts `{base_version, changes:{limits}, reason:"Limits from <meeting>, <date>"}` to its change requests, and says the request was proposed with a link to the Proposals tab; more than 5 limits in all shows "A goal keeps at most 5 limits …" and sends nothing

#### Scenario: Owner adds suggested limits

- **WHEN** the goal's owner presses **Add to a new version**
- **THEN** the goal page opens at its "New version" form with the limit editor filled in with the goal's limits and the ticked suggestions, and nothing is saved until they press **Save version <n+1>**

### Requirement: Goal page details and new version

The goal page at `/app/w/<ws>/goals/<goal>` SHALL show the goal from `GET /api/v2/workspaces/<ws>/goals/<goal>`, its
tree and every version, and SHALL give a person the server lets edit it (`can_edit`) a "New version" form. On an
active goal that person SHALL also get **Drop this goal**, its own action, whose confirmation ("Drop “<goal>”?") says
that it becomes version <n+1>, marked dropped, that agents that count toward it get that at their next prompt or tool
call, that no new agent can count toward it and nobody can propose changes to it, and that to bring it back they save a new version
marked active; **Confirm: drop the goal** saves the next version with status `dropped` and every other field as it is
(the same write as the New version form's Status), and **Cancel** closes it. The confirmation SHALL go away as soon as
the drop is recorded, so a second confirm is never offered on the version it replaced.

The goal page SHALL read top to bottom as the plan, then what is being decided about it, then the agents, then the
editing form: the hold banner while it is held, the heading and its pills, the live presence line while sessions work toward the goal,
**Edit this goal** and **Hold**, "Measures", "Limits", the goal tree, "Proposals"
(with each approved one's "What this decision gave you"), "Agent activity", "Agents on this goal", then the two forms,
"Align with this goal" and "New version", and "Versions". A person who comes to a goal to see what was asked or decided finds it right after
the plan, not below the New version form (LIM-2513 journey pass).

Under the title, a person who can edit an active goal SHALL get **Edit this goal**, which moves to the New version form
and focuses its first field, and a person who may hold it **Hold** ("Holding a goal's agents"): the control for an
emergency is in the first screen, and its form opens only when it is pressed. (Until Dec 2026 nothing that holds sat above
the goal's content, LIM-2513; a person looking for it had to pass most of the page.) **Drop this goal** SHALL sit at the
foot of the New version form, after **Save version <n+1>**, under "Or end this goal". "Measures", "Proposals", "Limits" and "Align with this goal" SHALL
each say in one plain sentence what the thing is, where a person first meets it.

On an active goal that not everybody may work toward without asking, the page SHALL say so under those buttons, and the way on. To the owner
of a goal without a team, in a workspace with a team or a second person: "This goal has no team, so only your own agents
can work toward it without asking you.", with **Give it to <team>** for a team the owner is in (a list when there are
several), or where to join or create one. The button SHALL first ask, naming who can then work toward the goal, that the
team's leads approve its changes too, that its spend counts as the team's, also until now, and that the team can't be taken
away again; then it posts `{team_id}` to `POST .../goals/<goal>/team`. To anyone else who is not a viewer: whose agents
can work toward it (the owner's, or a team's), whom to ask, and "For a single session, ask under “Align with this goal”
below."

#### Scenario: A goal without a team, and a colleague who wants to work on it

- **WHEN** a workspace owner made a goal without a team and a second person opens it (`scripts/test-v2.mjs` "web-plan, two people (ui): ...")
- **THEN** that person reads that the goal has no team and whom to ask; the owner, who leads a team with that person in it, presses **Give it to <team>**, reads the question and presses again; the lines are gone from both pages and the person's session can count toward the goal

#### Scenario: What the goal page leads with

- **WHEN** the owner opens an active goal that no shared session is on
- **THEN** under the title are **Edit this goal**, which moves to the New version form, and **Hold**; the measures come next; **Drop this goal** is under "Or end this goal" after **Save version <n+1>**

#### Scenario: Reading a goal

- **WHEN** a member opens a goal
- **THEN** the page shows its title, status, level, visibility, team, version, a "target <n>% of agent time" pill when it has a target share, owner ("you" for the person's own), measures with targets, "Repositories and folders" (the anchors), contributing goals, a "Limits" card with the version's limits (kind, text, and where and when each was said) or "No limits on this version.", and every version (title, status, its target when it had one, time and the first 12 characters of its content hash); a goal the server does not return shows "This goal does not exist or you can't see it."

#### Scenario: Save a new version

- **WHEN** the owner edits Goal, measures, limits (kind "Must", "Must not" or "Out of scope", text up to 160 characters, an optional meeting and date; at most 5), Status (Active, Achieved, Dropped), "Target share of agent time (%)" (blank for none), anchors and "Depends on" (other active goals, less those in the goal read's `version_loops`, which it counts: "<n> goals aren't offered: they already depend on this goal, so adding them would make a loop.") and presses **Save version <n+1>**
- **THEN** the page posts them with `version` to `POST .../goals/<goal>/versions`; a 409 `cycle` shows "That would make these goals depend on each other in a loop." and other errors show the server's message

#### Scenario: Drop this goal

- **WHEN** the owner presses **Drop this goal** on an active goal at version <n> and then **Confirm: drop the goal**
- **THEN** the page posts the goal's current title, measures, anchors, dependencies, limits and target share with `status: "dropped"` and `version: <n>` to `POST .../goals/<goal>/versions`, the confirmation is gone at once, and the goal reads again at version <n+1>, dropped, with no **Drop this goal**; an error shows the server's message under the confirmation

#### Scenario: Goal tree

- **WHEN** the goal contributes to goals or depends on goals
- **THEN** a "Goal tree" card links each parent with its version, a green "reviewed" or an amber "reviewed against version <n>" / "not reviewed yet" pill, and for an editor, on a parent not reviewed against
  its current version, **Still fits version <n>**, which posts `{parent_id}` to `POST .../goals/<goal>/review`; dependencies are listed as links with their versions. The review prompt ("A goal this one contributes to has a new version, and this goal hasn't changed. Check that it still fits: press Still fits, or save a new version.") is shown to the editor alone, and never says the sessions on the goal have the parent's new version

### Requirement: Ask to align from the goal page

The goal page SHALL offer an "Align with this goal" card on an active goal owned by someone else to every member who
is not a viewer, and SHALL send the request with `POST /api/v2/workspaces/<ws>/alignments`. It SHALL list each of the
person's shared sessions as the Alignments tab does, "<title, repo alias or harness session> · started <time> · …<the
key's last 6 characters> · now on <goal>" (or "no goal yet"), so two sessions of one person in one repository can be
told apart before one is ticked, and SHALL not offer a session already on this goal (following it through an alignment,
or bound to it), saying "1 of your sessions is already on this goal, so it isn't offered." ("<n> of your sessions are
already on this goal, so they aren't offered.") (e2e-reports/acycle1/cross.md A1-cross-4).

#### Scenario: Send an alignment request

- **WHEN** a member picks **Recognize contribution only** (optionally naming one of their own bindable goals) or **Work toward this goal and count future usage here**, ticks shared sessions (at least one for work toward), writes an optional note "never sent to agents" (up to 1000 characters) and presses **Send request**
- **THEN** the page posts `{target_goal_id, source_goal_id, choice, session_keys, note}` and says "Sent. Follow it on Alignments." with a link to the Alignments tab; **Send request** stays disabled until at least one session is ticked (for work toward) or a session or contributing goal is chosen (for contribution only)

#### Scenario: Sessions told apart

- **WHEN** Lena opens Milo's goal with several shared sessions in one repository, one of which already follows the goal (`scripts/test-v2.mjs` "A1-cross-4 (ui): ...")
- **THEN** each offered session reads "claude-code session · started <time> · …<key end> · now on <goal>", no two alike, and the one following the goal is not offered

#### Scenario: Refused request

- **WHEN** the server answers 409 `cycle`, `already_governed`, `sharing_stopped` or `goal_not_active`
- **THEN** the card shows the server's message and nothing is sent again automatically

### Requirement: Propose a change from the goal page

The goal page SHALL offer the **Full change form** on an `active` goal to every member who can read the goal, is not a
viewer and does not own it, as the goal read's `can_propose` says (the page never works the rule out itself), and SHALL
send the proposal with
`POST /api/v2/workspaces/<ws>/goals/<goal>/change-requests`. While the person has their own open request on the goal
(pending or countered; Align takes one per person and goal), the page SHALL say so before any form, "You already have
an open proposal on this goal, below. Align takes one open proposal per person and goal: add to it or withdraw it, then
propose again.", and SHALL not offer the form.

**Propose again**, on a closed proposal of the person's own (Home, the review drawer and its record), SHALL open that form
on the goal page (`?again=<id>`) filled in with the old proposal's reason and the goal as it is now with the old proposal's
own changes made on it, field by field (`changesOnto`, `lib/v2/change-words.mts`): what others changed since stays as they
have it, and a change to a measure or limit the goal no longer has is left out and said to be ("“<measure>” is no longer on
this goal, so your change to it is left out."). The form SHALL say when that proposal was made and which version it was
written for when the goal has moved on, and take the focus. It goes out as a new proposal. When the person can't propose any
more (they own the goal now, or it is closed) the page SHALL say so instead.

Once a proposal is sent from the goal page, its own card SHALL start with "Sent for approval. Nothing changes until someone
who decides on this goal approves it and it is launched.", and that line SHALL take the focus.

Every workspace page SHALL also offer **Propose a change** in the shell, to anyone but a viewer, while the workspace has
goals: a drawer ("Change the plan") with a short form. "Goal" offers the active goals the person does not own (the one
whose page or `?goal=` they are on is chosen), marking a goal with "· your proposal is open" when they have one; once
such a goal is chosen the drawer SHALL say so before any field, "You already have an open proposal on this goal." with
"It is waiting for a decision." (or "An approver suggested a change to it; accept it or withdraw it.") and "Align takes
one open proposal per person and goal: open yours to add to it or withdraw it, then propose again.", with **Open your
proposal** (its review on the Home) and **Not now**, and SHALL offer no form. When the person owns every active goal they
can read, there is nothing to propose: the drawer SHALL say "You own every active goal you can see here, so you change
one directly: save a new version on its page." and list each such goal, linked to its New version form
(`/app/w/<ws>/goals/<goal>#new-version`, which the goal page moves to and focuses once it is read), with "Edit v<n>"
(LIM-2513). Otherwise "What should change" offers the
title, each measure, "Add a measure" (under 10 measures), "Mark the goal achieved" and "Drop the goal", with "It should
say" or "The new measure" (up to 300 characters) and an optional "Target" for a measure; it links to "the goal page's
full change form" for limits and dependencies. "Why" is required (up to 2000 characters) and "A link" (an https link)
is optional. "Who decides" SHALL name the people in the goal read's `deciders` (the server's effective set for a
request from this person), "<names>. You can't decide your own proposal.", or say "Nobody can decide it yet. It stays
open until someone can, or until you withdraw it."; the drawer never works the set out itself. A missing or unchanged
field is said beside it and nothing is sent; **Send for approval** posts `{base_version, changes, reason}` and then
adds the link as the person's own evidence, and the drawer says "Sent for approval." with who can decide, **Open the
proposal** and **Close**. A refusal (`stale_version`, `already_open`, `own_goal`, `goal_not_active`) shows the server's
message beside "Goal".

#### Scenario: Propose a change

- **WHEN** a member presses **Full change form**, edits the pre-filled Goal, measures, limits, Status and "Depends on", writes "Why this change" (required, 1 to 2000 characters) and presses **Send for approval**
- **THEN** the page posts `{base_version:<current version>, changes:<only the fields that differ>, reason}` and the new request appears in the goal's "Proposals" list as "Waiting for approval"; **Send for approval** stays disabled while nothing differs or the reason is empty

#### Scenario: An open request is named first

- **WHEN** a member with a pending request on a goal opens that goal's page, or chooses that goal in the **Propose a change** drawer
- **THEN** the goal page says "You already have an open proposal on this goal, below. …" and offers no **Full change form**, and the drawer says "You already have an open proposal on this goal." with **Open your proposal**, before anything is typed

#### Scenario: Propose again from a declined or outdated proposal

- **WHEN** a person presses **Propose again** on their own proposal that was declined or went out of date (`scripts/test-v2.mjs` 'web-plan (ui): "Propose again" opens ...')
- **THEN** the goal page opens with the change form filled in with that proposal's fields and reason, the focus is in it, and nothing is sent until **Send for approval**

#### Scenario: Propose again after the goal changed another way

- **WHEN** a proposal that changes one measure's target went out of date because the owner changed another measure's target and removed a third, which it also changed, and its author presses **Propose again** and **Send for approval** (`scripts/test-v2.mjs` 'web-plan (ui): "Propose again" makes ...')
- **THEN** the new proposal asks for its own target only: the owner's target and the removal stay, the form said which change it left out, and the new proposal's card says that it was sent, in focus

#### Scenario: Propose from the drawer

- **WHEN** a member opens **Propose a change** on a goal's page, picks a measure, changes its words, writes why and presses **Send for approval**
- **THEN** "Who decides" named the goal read's `deciders` before sending, the request is posted, and the drawer says "Sent for approval." with the request's approvers and **Open the proposal**; a Home that is open reads its counts again

#### Scenario: Only dependencies the deciders can see are offered

- **WHEN** a member opens **Propose a change** on a goal whose effective approval set can't read some goals the member can (their private goal, another team's team-only goal)
- **THEN** "Depends on" offers as new dependencies only the goals in the goal read's `dependency_choices` (the goal's current dependencies stay listed), and says "<n> goals you can see aren't offered: someone who decides on this goal can't see them." ("1 goal you can see isn't offered" for one), and leaves out the goals in `dependency_loops` (they already depend on this goal), saying "<n> goals aren't offered: they already depend on this goal, so adding them would make a loop." ("1 goal isn't offered: it already depends on this goal, so adding it would make a loop." for one), so the form never offers what the server would refuse; dependencies on the goal the member can't see read "Also depends on a goal you can't see. Sending keeps it; only someone who can see it can remove it."

#### Scenario: Suggest a limit

- **WHEN** a member who can propose a change presses **Suggest a limit** in the goal's "Limits" card, adds a limit to the editor (pre-filled with the goal's limits), writes "Why this limit" and presses **Send for approval**
- **THEN** the page posts `{base_version, changes:{limits}, reason}` to the goal's change requests and the goal's "Proposals" list reloads with it; change request cards show a "Limits" row with the limits before and after

#### Scenario: Stale or duplicate proposal

- **WHEN** the server answers 409 `stale_version` or 409 `already_open`
- **THEN** the form shows "This goal changed while you were editing. Reload to start from version <n>." or "You already have an open proposal on this goal. See it below." with a link to the goal's "Proposals" list

#### Scenario: Who does not see it

- **WHEN** the goal's owner or a viewer opens the goal page, or anyone opens an achieved or dropped goal
- **THEN** there is no **Full change form**, and the **Propose a change** drawer doesn't offer that goal (a viewer has no **Propose a change** at all); the owner uses the "New version" form instead

### Requirement: Change request controls on the goal page

The goal page SHALL list the goal's change requests from `GET .../goals/<goal>/change-requests` to everyone who can
read the goal, and SHALL show on each request only the actions its `can` flags allow, posting them to
`POST .../goals/<goal>/change-requests/<id>/<action>`. A decided request (approved, declined, withdrawn or superseded)
SHALL be its record. An open request (pending or countered) SHALL be shown to be understood, then decided, in this
order: approved now beside proposed; what would change beside the evidence; the person's decision; a confirmation;
and a closed "Details" disclosure.

#### Scenario: Reading a request

- **WHEN** a member opens a request in "Proposals"
- **THEN** the card, built from the list response, shows the requester and a state pill ("Waiting for approval", "Needs an update", "Change suggested", "Approved, not yet launched", "Approved, launch put off", "Launched v<n>", "Declined", "Withdrawn", "Out of date" or "Approved, then out of date", the same words in every list, on the decision page and in the drawer: a request in state `rejected` reads "Declined", the app's word for what **Decline** did, as target changes and alignments say it, never "rejected"); a decided request shows the base version, the revision, the reason, a before and after view of each changed field, who approved or declined it ("Declined by <name>", "Declined by you" to the person who declined it) and when, an approver's note, and the decline reason only to the requester, the person who declined it and the request's approvers (every other reader, a viewer included, sees who declined it and when, without the reason), and every revision with its author and note under "Revisions" once there is more than one; a superseded request says who put it out of date and how ("<name> launched a target change first, as version <n>.", "<name> saved version <n> of the goal first.", "<name> marked the goal achieved first.") and that it never reached agents

#### Scenario: Understand an open request

- **WHEN** anyone who can read the goal opens a pending or countered request
- **THEN** "Approved now · version <base>" (or, when the goal moved on, "Request made against version <base> · goal now at <n>") and "Proposed · revision <r>" show each changed field side by side (stacked below 640 px), with the facts Version ("Goal at version <n>", and the request's base when the goal moved on), Requested by, Decides (who can approve, or "Nobody can approve this yet") and State; "What would change", tagged "the request's own text, not evidence", says field by field what the request would change (a dependency the reader can't read as "a goal you can't see", never left out; after named ones as "<names> and 1 other goal you can't see" ("… and <n> other goals you can't see"), never "<name>, a goal you can't see", which reads as if the named goal were the hidden one; the same on both sides, in "Depends on would be" and in the goal tree), quotes the requester's reason "as written" and the latest counter's note ("Your note on revision <r>" when the reader wrote it, else "<name>'s note …"), and shows any "Accept if…" condition with "Not confirmed yet" until acknowledged; beside it "Evidence for revision <r>" shows Align's snapshot and the links (self-reported or agent reported, never verified) or "No evidence attached."; "Details", closed, lists the request, goal, requester and approver ids, the state, revision and base version, the evidence ids and the times

#### Scenario: Choose a decision

- **WHEN** a person with at least one decision flag opens an open request
- **THEN** "Your decision" offers only the decisions their `can` flags allow, none selected: **Approve** (`approve`), **Approve and launch** (`approve_and_launch`), **Accept if…** and **Suggest a change** (`counter`), **Decline** (`reject`), **Accept the change** (`accept_counter`), **Confirm the condition is met** (`acknowledge`, with a condition) and **Withdraw** (`withdraw`); choosing one reveals only its input and moves focus to it (to **Review this decision** when it needs none): Approve and Approve and launch an optional note behind "Add a note (optional)" (with no evidence links, "Approve without evidence?" and that the record and the audit log will say so); Accept if… the condition and a note to the requester, both required; Suggest a change the request's fields pre-filled on the goal as it is now, a required note and an optional "Accept if… (optional condition the requester confirms)"; Decline "Why you're declining", required; the others "This needs no text."; a missing required input shows a focused error and sends nothing; someone with no decision sees whom the request waits on

#### Scenario: Confirm before sending

- **WHEN** the person presses **Review this decision**
- **THEN** a focused "Confirm: <decision>" shows Acting as (their name and part), On (the exact revision, whose request on which goal, and its base version), Decision, what they entered (or "Nothing. This decision needs no text."), What happens (the expected state change) and Launch ("Approval is not launch. Agents stay on version <n> until someone who can launch it does.", or for Approve and launch that it does both, or for Decline and Withdraw that nothing goes to launch); **Back** returns with the input kept; **Confirm: <decision>** sends the same body as before (`{revision, note}` to `approve`, optionally with `expectation` for `approve_and_launch`; `{revision, changes, note, condition}` to `counter`, Accept if… sending the request's own changes; `{revision, reason}` to `reject`; `{revision}` to `accept_counter` and `withdraw`; `{revision}` of the condition to `acknowledge`) and then shows "Recorded: …" on the reloaded card

#### Scenario: The request changed before sending

- **WHEN** the request's revision or state changed after the person opened it and they confirm
- **THEN** the page reads the request again first, sends nothing, and shows a focused alert on the reloaded card: when its state changed, "Not recorded. <its `state_note`> Nothing was sent. Read it again and decide again.", in the server's own words for that state (for a request declined in another tab, "Not recorded. This proposal was declined by <name>, so nothing changes. …", never "rejected": `scripts/test-v2.mjs` "W2 (ui): ..."); when only its revision changed, "Not recorded. This proposal changed after you opened it: it is now at revision <r>. Nothing was sent. Read it again and decide again."

#### Scenario: Refused by the server

- **WHEN** the server answers a decision with 409 (for example `stale_version`, `wrong_state` or `stale_revision`)
- **THEN** the card shows a focused alert "Not recorded. <the server's message>", closes the "Confirm: <decision>" panel (even when the reload leaves the request's revision and state as they were) and reloads, so it offers only the decisions the request now allows (`scripts/test-v2.mjs` "C4-1 (ui): a refused Approve closes the Confirm panel ..."); for `stale_version` that message is "The goal changed after this proposal was made. <requester> needs to update it before it can be approved." and the request stays pending

#### Scenario: Decline while a counter waits

- **WHEN** an approver opens a request they countered, while it waits on the requester to accept
- **THEN** "Your decision" says "Waiting on <requester> to accept your suggested change. You can still decline instead of waiting." and offers only **Decline**, with a required reason, which posts `{revision, reason}` to `reject`; the requester sees no such line and is offered **Accept the change** and **Withdraw**

#### Scenario: Approved, not launched

- **WHEN** a request is approved and not launched
- **THEN** the card says "Approved, agents still on v<n> until launch" (n its base version), who approved it and when, and after a not yet "Not launched yet: <name> decided not yet, <time>."; never "agents on v<n+1>"; it lists who can launch ("Can launch: …" from `launchers`), and for someone whose `can.launch` is set offers **Launch version <n+1> to agents** (`launch`) and, unless the last decision already was not yet, **Not yet** (`not_yet`), both posting `{revision}` (with optional `expectation` for `launch`; the revision on screen; the server refuses a stale one with 409 `stale_revision`, shown as "Not recorded. <message>", and a **Not yet** on a card left open while someone said not yet elsewhere with 409 `wrong_state` "<name> already decided not yet, so nothing changes: …", shown the same way: E2E-WEB cycle 11 W2). A "Not recorded. <message>" line keeps the server's message as it was written, adding only a full stop when it has none: a message that opens with a person's name keeps the name as they wrote it ("Not recorded. carol already decided not yet, …" on a card that says "carol decided not yet"), never capitalised (`scripts/test-v2.mjs` "c12 C12-1 (ui, E2E-WEB cycle 12): ..."). Each then shows "Recorded: …" on the reloaded card like every other decision: "Recorded: you launched version <n+1>." (the review drawer's wording) or "Recorded: you decided not yet. Agents stay on version <n> until someone launches version <n+1>." A card names each person one way: the reader is "you" in every line ("Approved by you", "Launched by you", "Declined by you"), anyone else by name

#### Scenario: The list after a launch

- **WHEN** a person presses **Not yet** or **Launch version <n+1> to agents** (or decides any request) on the goal page
- **THEN** the "Proposals" list is fetched again once, in place, and the goal is read again after it: the list never shows "Loading…" or disappears, and a goal version the launch itself made does not reload or remount the list again (only a version the list doesn't reflect, such as one saved in the New version form, reloads it, in place)

#### Scenario: Suggest a change keeps dependencies the approver can't see

- **WHEN** an approver chooses **Suggest a change** on a request that depends on a goal they can't see
- **THEN** the form says "Also depends on a goal you can't see. Sending keeps it; only someone who can see it can remove it.", the confirmation shows it in "Depends on would be" ("<names> and 1 other goal you can't see") with a "Kept" line "A goal you can't see stays a dependency: your suggestion keeps it, and only someone who can see it can remove it.", and the counter keeps it

#### Scenario: Suggest a change offers only dependencies a counter may add

- **WHEN** an approver chooses **Suggest a change** on a request, and can read goals that the requester or someone else who decides on the goal can't (another team's team-only goal, their own private goal)
- **THEN** the form reads the goal with `?counter=<request id>` and "Depends on" offers as new dependencies only the goals in its `dependency_choices` (the request's dependencies stay listed), saying "<n> goals you can see aren't offered: <requester> or someone who decides on this goal can't see them." ("1 goal you can see isn't offered" for one), and counts the goals in its `dependency_loops` on their own ("<n> goals aren't offered: they already depend on this goal, so adding them would make a loop.", for the goal's owner too), so the form never offers what the server would refuse. Each goal that isn't offered is left out for exactly one reason, decided once and said once: the request's own dependency that would loop (named, as "A request that would now close a dependency loop" says), else a goal in `dependency_loops`, else a goal someone who decides can't see; so the "can't see" count holds only goals left out because someone who decides can't see them (`scripts/test-v2.mjs` "C7-1 (ui): ..."). **Review this decision** is offered only while the suggestion changes something: each field it would send compared with the request's base version (the read's `counter_base`, every field, not only those the request changes, exactly what the server compares, so on a request behind its goal removing what only the newer version has is no change either: `scripts/test-v2.mjs` "C8-2 (ui): ..."), plus dependencies the approver can't see that the request changes; a suggestion that changes nothing would be refused 409 `no_change`, which reads "This suggestion changes nothing on the goal, so there is nothing to suggest. Change a field to suggest something else, or decline the proposal." While it changes nothing, next to the disabled button the form says "This suggestion is the same as the version the proposal was made against; change a field to suggest something." ("… made against, version <b> (the goal is now at version <n>); …" when the request is behind its goal; `scripts/test-v2.mjs` "W3 (ui): ..."). A suggestion that asks for exactly what the request asks, with no "Accept if…" condition, is refused by the server too, so **Review this decision** stays disabled from the start (the form opens with the request's own fields) and the form says "That's what the proposal already asks for: approve it instead." ("… approve it once <requester> updates it to version <n>." when the request is behind its goal) until a field changes or a condition is written (`scripts/test-v2.mjs` "W4 (ui): ...")

#### Scenario: A dependency the decider can't see

- **WHEN** someone who decides on a request opens it after it added a dependency they can't read (their approval set changed since), so its `dependency_not_visible` is set
- **THEN** the card offers neither **Approve** nor **Approve and launch** (on an approved request, no **Launch version <n+1> to agents**) and says "You can't approve this. This proposal adds a dependency on a goal you can't see, so you can't approve what it asks. Ask <requester> to withdraw it, or to rebase it without that dependency." (for a launch, "You can't launch this. This change adds a dependency on a goal you can't see, so you can't launch what it publishes. …"), naming no goal; "Decides", "Waiting on …" and "Can launch" leave them out; the Home's Needs list never offers them **Launch v<n>** on it, and lists an open one under their Needs you as a "Proposal" only because they may still decline it or suggest a change; and if they decided before the read changed (they could see it when they opened the card), the refusal reads "Not recorded. <that message>", the Confirm panel closes and nothing is recorded (`scripts/test-v2.mjs` "C4-1 (ui): ...")

#### Scenario: A request that would now close a dependency loop

- **WHEN** anyone opens a request whose `dependency_loop` is set (a goal it adds as a dependency has come to depend on its goal since it was made)
- **THEN** an open request offers neither **Approve** nor **Approve and launch** and says "This can't be approved as it stands. <dependency_loop>", its waiting line reads "Waiting on <names> to suggest a change or decline it.", and **Suggest a change** and **Decline** stay for its deciders, but not **Accept if…** (it keeps the change as asked, which the server refuses 409 `cycle`); **Suggest a change** opens with the request's looping dependency unticked and not offered, saying "The proposal's dependency on “<goal>” is left out: it already depends on this goal, so keeping it would make a loop." (`scripts/test-v2.mjs` "C6-1 (ui): ..."); when that dependency was all the request changed, the form also says "Without its dependency on “<goal>”, this proposal changes nothing, so there is nothing left to suggest. To close it, choose **Decline** above (or <requester> can withdraw it); to suggest something else, change a field here." and keeps **Review this decision** disabled until a field changes, so no confirmation of an empty suggestion is offered (`scripts/test-v2.mjs` "C7-2 (ui): ..."); one that is also behind its goal shows the same note with **Update to version <n>** for its requester, which is recorded (`goals-and-proposals` "A request that would now close a loop is not approved or launched"); an approved one offers no **Launch version <n+1> to agents** and, instead of "Can launch: …", says "Nobody can launch this as it stands. <dependency_loop>" (`scripts/test-v2.mjs` "C5-1 (ui): ...")

#### Scenario: Launched or superseded before launch

- **WHEN** a request is launched, or superseded after its approval
- **THEN** the card says "Launched, agents on v<n+1>" with who launched it and when, or, under "Approved, then out of date", who changed the goal first and how, "It never reached agents.", and to its requester **Propose again**; no card says that an agent did or executed anything

#### Scenario: Accept if condition

- **WHEN** an approver chooses **Accept if…**, or adds the optional condition to **Suggest a change** (at most 2000 characters), and the request is countered with it
- **THEN** the card shows "Accept if: <condition>" with "Not confirmed yet" until someone confirms it, then "Confirmed by <name>, <time>"; after a launch without it "Launched with this condition still open" (followed by ", then confirmed by <name>, <time>" once someone does); a request declined, withdrawn or superseded first says "Never confirmed: the proposal was declined", "… withdrawn" or "… went out of date"; the requester, when `can.acknowledge` is set, gets **Confirm the condition is met**, a decision on an open request and a button on an approved one, which posts `{revision}` to `acknowledge`; nothing says verified

#### Scenario: Requester acts

- **WHEN** the requester views their own open request
- **THEN** a countered request offers **Accept the change** (`accept_counter`, back to pending) and **Withdraw**; a pending one offers **Withdraw** (`withdraw`) and, with an unacknowledged condition, **Confirm the condition is met**; and one whose base version is behind the goal and whose `can.rebase` flag is set shows "Made against version <b>. The goal is now at version <n>." with **Update to version <n>**, which posts `{revision, base_version:<n>}` to `rebase` and then shows "Recorded: you updated your proposal to version <n> (revision <r>). It waits for approval again." like every other decision

#### Scenario: A refused update to the goal's version

- **WHEN** the requester presses **Update to version <n>** and the server refuses it (409, for example `stale_version` because the goal moved on again, `dependency_not_visible` or `cycle`, or `wrong_state` because an approver countered it meanwhile) (`scripts/test-v2.mjs` "C3-5 (ui): a refused Update to version n reads \"Not recorded. ..." and "W6 (ui): ...")
- **THEN** the card shows a focused alert "Not recorded. <the server's message>" like every other refused decision and reloads, so it shows the request as it is now (for `stale_version`, **Update to version <the goal's new version>**; for a counter, "Not recorded. This proposal was countered by <name>; review the counter." and the counter with **Accept the change** and **Withdraw**)

#### Scenario: Viewer

- **WHEN** a viewer opens the goal page
- **THEN** the change requests are listed with no decision and no action buttons; an open one says whom it waits on

A change request opened in the review drawer (from the Home, the Proposals tab, or any link with
`?review=<goal>.<id>`) SHALL follow the same rules: who asked, the reason once, the change, the evidence and whom it
waits on, and only the actions its `can` flags allow, each confirmed before it is sent, with the request read again
first so nothing is sent if it changed. A declined request's reason SHALL be shown in the drawer only to the person who
declined it and to the request's approvers ("Reason: “<reason>”"), and to its requester as "<name> declined your
proposal" with the reason quoted, "A declined proposal is closed. Propose again opens the same change as a new one, which
you can edit before you send it." and **Propose again**; a viewer, and anyone else outside the approval set, sees no reason there
(founder ruling, LIM-2472 60253f95). The goal page's request card SHALL follow the same rule (founder ruling, Nov 11):
every reader sees "Declined by <name>, <time>.", and only the requester, the person who declined it and the request's
approvers also see "Reason: <reason>". A recorded decision says "Recorded: …" in its own words, among them "Recorded: you
approved revision <r> and launched version <m>." for **Approve and launch**, "Recorded: you launched version <m>." for
a launch, and "Recorded: you approved revision <r>. Not launched yet." for an approval alone. On the Home, the drawer
then says what comes next from the Needs list: "Next: <kind> · <title>" (a link) with **Back to the list**, "Nothing
else waits on a decision from you." when only rows the person can't act on are left, or "Nothing else waits on you."
when nothing is.

#### Scenario: A declined request in the review drawer

- **WHEN** an approver declines a request with a reason, and the requester, another approver, a viewer and the person who declined it each open it in the review drawer
- **THEN** the requester reads "<approver> declined your proposal" with the reason, the other approver and the person who declined it read "Reason: “<reason>”", and the viewer sees no reason

#### Scenario: Approve and launch from the drawer

- **WHEN** an approver opens the last request waiting on them from the Home and confirms **Approve and launch**
- **THEN** the drawer says "Recorded: you approved revision <r> and launched version <m>." and then "Nothing else waits on you." with **Back to the list**

### Requirement: What a decision will do, and what happened next

Before **Confirm**, the confirm step of a decision that changes something for agents or for other people SHALL list "What
Align will do" from the server's preview of that very decision. The agents that will get a version SHALL be named by
person, app and folder ("Priya Natarajan's Claude Code in checkout-web"), five at most and then a number, for a person who
may send to that goal, and counted for anyone else. Each proposal and target change the decision puts out of date SHALL be
named with whose it is, its goals and its reason, and "<name> is told." SHALL follow only for a person who can still read it
here. When a goal it gives a version to is on hold, the step SHALL say so: "“<goal>” is on hold: its
agents get the new version and wait until someone releases them". An open "Accept if…" condition SHALL stand in the step with a box to tick for it and, where the step
launches, a separate box to launch with it still open (`goals-and-proposals` "Accept if conditions on a counter"). A
refusal SHALL stand beside the button that was pressed, on the screen at every width, until the person changes what it is
about; one about a field, such as an expectation without its measure, SHALL stand at that field instead, on the screen,
with the focus in it.

When somebody else decides while a person is at the confirm step, the step SHALL give way to who did what and that nothing
was sent, in focus: "Not recorded. <name> launched it meanwhile, as version <n>. Nothing was sent." Closing the drawer SHALL
give the focus back to the row it was opened from, or to the page's heading when that row is gone.

After a launch the drawer SHALL stay open and say what happens next, live: "Version <n> is launched.", then one line for
each agent on the goal, five at most and then a number, in the order the confirm step named them: "<person's app in folder>
has it at its next prompt or tool call", and once that agent's computer has reported it, "<…> has version <n>". While its
computer has sent no receipt at all the line SHALL add "Its computer has not confirmed it yet.", until it does, and an agent that someone
stopped "is stopped. It gets version <n> and waits until someone resumes it." The number after five SHALL say how many are in
each of these. Those lines SHALL come from the receipts Align
holds (`lib/v2/plan-reach.ts`) and nothing else: no line SHALL say that an agent follows, uses or works on the version. An
agent Align has not heard from in the last 15 minutes SHALL say so. With no agent on the goal it SHALL say so and what the
next one gets. On a goal that is on hold it SHALL say "This goal is on hold: its agents get version <n> and wait until
someone releases them."

#### Scenario: Approve and launch, and the agents getting it

- **WHEN** an approver at 390 px approves and launches a proposal on a goal with two shared sessions of a colleague, and then one of those sessions reports the new version (`scripts/test-v2.mjs` "web-plan F (ui, 390): ...")
- **THEN** the confirm step names both agents by person, app and folder; after **Confirm** the drawer stays and says "Version <n> is launched." with "… has it at its next prompt or tool call" for both; and when the receipt arrives, without a reload, that agent's line reads "… has version <n>" while the other still waits

#### Scenario: Launching on a goal that is on hold

- **WHEN** an approver launches a proposal on a goal that someone has put on hold (`scripts/test-v2.mjs` "web-plan F (ui, 1440): ...")
- **THEN** the confirm step and, after **Confirm**, the drawer both say that its agents get the version and wait until someone releases them

#### Scenario: Confirm with the condition open

- **WHEN** they press **Confirm** on a proposal with a condition nobody confirmed and have ticked neither box (`scripts/test-v2.mjs` "web-plan 13 (ui, 390): ...")
- **THEN** nothing is launched and the step says "Tick the condition if it is met, or tick that you launch with it still open." beside the button until they tick one

#### Scenario: Agents that don't have the version yet

- **WHEN** a proposal is launched on a goal with three agents: one whose computer received the version, one whose computer sent nothing, and one that a workspace owner stopped (`scripts/test-v2.mjs` "web-plan F (ui): after a launch, ...")
- **THEN** the drawer says that the first has it at its next prompt or tool call, that the second's computer has not confirmed it yet, and that the third is stopped and waits until someone resumes it, in the order the confirm step named them

#### Scenario: Half an expectation, with a condition open

- **WHEN** a person types an expected value without a measure and presses **Confirm: launch** while the condition is open (`scripts/test-v2.mjs` "web-plan 13 (ui): with a condition open ...")
- **THEN** the field it is about says what the expectation lacks, on the screen on a phone too, and has the focus; the condition's box does not

#### Scenario: Somebody else launches first

- **WHEN** another person who may launch does it while this one is at the confirm step, and this one then closes the drawer (`scripts/test-v2.mjs` "web-plan (ui): when somebody else launches ...")
- **THEN** the drawer says who launched it, as which version, and that nothing was sent, in focus; closing it leaves the focus on the page

### Requirement: Earlier decisions in change proposal and review

The propose drawer and the change request review controls on the goal page and in the review drawer SHALL show a
collapsed section, "Earlier decisions on the same items (<n>)", when their precedent read returns at least one
item. After a draft edit, the section SHALL reflect the current proposed fields. The section SHALL be absent
when the result is empty. If the read is unavailable, say that earlier decisions are unknown.

Each row SHALL link to the earlier request's decision record and say "v<base>: <Approved | Declined | Out of date>
<time ago> by <name>", using "unknown" for missing information. It SHALL describe the shared items and how the
earlier revision changed them, show the launch state of an approved request, and show the decision note or reason
only when supplied by the read. Each declined row SHALL say "Circumstances may have changed since." Earlier
decisions SHALL carry no authority over the proposal or its approval.

#### Scenario: A person checks earlier decisions before sending or deciding

- **WHEN** a person edits a proposal that touches an item from an earlier decline, or opens its later request for review
- **THEN** the collapsed section names the earlier decision and its shared items when opened, explains that
  circumstances may have changed, and links to the record. The section fits a 390 px screen.

#### Scenario: Earlier decisions are unavailable

- **WHEN** the review drawer cannot read earlier decisions
- **THEN** it says "Earlier decisions are unknown." and the review controls remain available

### Requirement: Evidence on change request cards

Every change request card on the goal page SHALL show (the Proposals tab lists requests as one Desk list and opens each in the review drawer, which has its own evidence summary; see "Workspace Proposals tab"), under "Evidence for revision <n>"
(or "No evidence attached." when the current revision has no links), the Align snapshot of the current revision as "Recorded by Align at revision <n>" (the goal's estimated spend in the last 30 days, by the money rule the MCP snapshot line uses (`lib/v2/money.mts`: rounded to four decimals first, then "$0.0010" under one cent, "under $0.0001" for a cost that is not zero but would round to "$0.0000", and two decimals from one cent, so 9,999 micro-dollars reads "$0.01" as 10,000 does; `scripts/test-v2.mjs` "C7-3: ..."), with its request count, "1 request" for one as in the MCP snapshot line (one count-and-noun helper, `lib/v2/plural.mts`, for both: `scripts/test-v2.mjs` "C5-4: ..."), and its models, or "Spend on this goal is hidden from you.", the sessions bound to it and its last activity), and each link on the current revision with its kind ("Pull request", "CI run", "Incident", "Dashboard", "Doc" or "Link"), its label as a link to its URL that opens in a new tab with `rel="noopener noreferrer"`, the URL's host, who added it ("you" for the person) and "Self-reported" or "Agent reported" (the evidence label). It SHALL never call a link verified. Links on earlier revisions SHALL be listed under "From revision <n>". When `can.add_evidence` is set, **Add evidence** SHALL open a form with a kind, an https link and "What it shows" (at most 120 characters) whose **Add link** posts `{kind, url, label, revision}` to `.../change-requests/<id>/evidence` (a 409, for a request declined, withdrawn, approved or countered meanwhile or a link already there, is refused like any decision: the form closes, the card shows a focused alert "Not recorded. <the server's message>", such as "Not recorded. This proposal was declined by <name>, so nothing changes.", and reloads to show the request as it is now: `scripts/test-v2.mjs` "C8-1 (ui): ..."); a link whose `can_remove` is set SHALL offer **Remove**, which sends `DELETE .../evidence/<evidence id>` (a 409, for a request declined, withdrawn or countered meanwhile, is refused as **Add link**'s is: a focused alert "Not recorded. <the server's message>", such as "Not recorded. This proposal was declined by <name>, so nothing changes.", and the card reloads to show the request as it is now: `scripts/test-v2.mjs` "c9 W1 (ui): ..."). Once approved, the card SHALL say "Approved without evidence on the approved revision (<r>)." (links on earlier revisions are still listed under "From revision <n>") or "Approved with <n> evidence link(s), none verified." An **Add link** for a link that can no longer become an `https://` one (`http://…`) SHALL stay disabled with the hint "Use an https:// link: Align keeps only https links."

#### Scenario: Approve without evidence

- **WHEN** an approver chooses **Approve** on a revision with no evidence links
- **THEN** its input asks "Approve without evidence?" and explains that the decision record and the audit log will say so, and the confirmation's Evidence row says "None"; once approved the record says "Approved without evidence on the approved revision (<r>)."

#### Scenario: A link is added

- **WHEN** the requester adds a pull request link labelled "Pen-test vendor contract"
- **THEN** the card lists "Pull request", "Pen-test vendor contract" linking to the URL in a new tab with `rel="noopener noreferrer"`, the URL's host, "by you" and "Self-reported", and approving it afterwards shows "Approved with 1 evidence link, none verified."

### Requirement: Launch expectations and outcomes in the app

When the version being launched has measures, the goal page and Requests drawer SHALL offer an optional collapsed
"What do you expect this to change?" block for Launch or Approve and launch, with labelled fields for the measure from the version being launched,
expected value, date and evidence. The existing form rules SHALL apply. At phone widths, a review drawer whose
decision controls exceed the screen height SHALL let the person scroll to the confirmation. The launched request SHALL show
"Expected: <text> by <date>" and "Not answered yet" or "Reported met", "Reported not met" or "Reported can't tell"
with who and when, labelled self-reported. The request SHALL offer an early answer and an eligible correction
using the same outcome form as Home. Validation messages for the optional expectation fields SHALL use their
visible labels. The outcome form SHALL display validation errors for the note or evidence link next to the
affected field and associate the message with the input. A non-HTTPS link SHALL show "Use an HTTPS link." and
leave the outcome unrecorded and the entered values available to edit.

#### Scenario: Launch with or without an expectation

- **WHEN** a launcher opens the launch controls on a request that launches a version with measures
- **THEN** launching needs no expectation, and opening the optional block lets them choose from the exact version's measures and review what they entered before confirming approval and launch

#### Scenario: A short phone screen shows the expanded launch form

- **WHEN** the expectation form and the decision forecast together exceed the space in the review drawer
- **THEN** the confirmation remains reachable by scrolling, and approving and launching keeps the expectation entered in the drawer.

#### Scenario: An outcome link uses HTTP

- **WHEN** the launcher enters an HTTP link in Evidence link (HTTPS) and answers from Home or the request
- **THEN** "Use an HTTPS link." appears beside the field, the answer stays unrecorded, and the launcher can edit or remove the link and answer again

### Requirement: Measure readings on the goal page

The app calls a reading a **value**. Each measure SHALL show "Latest value: …" or "No value yet". Hand readings SHALL say "self-reported by"
with the person's name. CI readings SHALL say "reported with a CI credential" and name the repository,
branch and check, with run and commit in the reading details. Command readings SHALL say "reported from" with the device name and show the exit status when available. Each
reading SHALL show its observation time, and a failed automated reading SHALL show "Unknown".
The create and edit forms SHALL offer an explicit choice, "Where the value comes from", defaulting to hand entry for new measures.
Selecting an automated source SHALL require a measure label in that row before save. A blank label SHALL
show a message beside the measure field using its name and preserve the other entries.
The Apps page SHALL let workspace owners create and revoke keys for builds (the CI reading credentials) and show a new
key once. It SHALL show who made each key and mark one that no longer works. The People page SHALL show who made each
invite and mark one that no longer works.
The goal page, change record and Spend by goal SHALL label each reported period "Spend during the period"
and identify the measure, launch and first report time.
Readers SHALL be able to open the last 20 readings on demand. People allowed to record a reading SHALL see a
labelled input and save control. On a failed read the value or history SHALL show an error, with the value
unknown. A validation error for the value SHALL appear beside the **Value** input and be associated
with it. The controls SHALL fit a 390 pixel screen.

#### Scenario: A person records a reading

- **WHEN** a goal's team member enters a value for a measure with no reading yet
- **THEN** the latest reading shows that value, who reported it and when, and opening history includes it

#### Scenario: A configured source has no measure label

- **WHEN** a goal owner enters a CI or command source and tries to save with a blank measure label
- **THEN** the form asks for that measure's label, keeps the source fields and saves nothing

### Requirement: Workspace Proposals tab

The Proposals tab at `/app/w/<ws>/requests`, headed "Proposals" with one sentence on what a proposal is, SHALL show the change requests the person can
see, from one read of `GET /api/v2/workspaces/<ws>/change-requests`, as one list with the filters "Waiting on me",
"Waiting on others", "Decided" and "All", each with its count ("On me" and "Waiting" below 400 px), starting on
"Waiting on me" when anything waits on the person and on "All" otherwise, and a search field ("Search goal, person,
reason"). A line above it says "<n> decisions waiting on you. <m> waiting on others." ("1 decision …", or "Nothing is
waiting on you. <m> waiting on others."). Each row SHALL show Proposal (the goal's title, then what the proposal changes
in words, its first change and "and <n> more changes" when there are more, and "your proposal" ("your proposal, on your own goal" when the person may also decide it, on a goal they own) or "<requester>'s
proposal"), State (its status pill, in the words every page uses for it), Versions ("Asks for v<n>", "Approved v<n>", "Launched v<n>"
or "Not approved"), Evidence ("No evidence attached" when the current revision has no link, and the shared evidence
summary) and Updated (how long ago). A row opens the request in the review drawer (`?review=<goal>.<id>`); its action
is the Home's for that request (**Review**, **Launch v<n>**, **See the change** and so on), else **Review** when its
`can` flags give the person anything to do, else "No action" for a decided one or whom it waits on ("<names> can
decide", "… can launch it"). Beside **Review**, a quiet **Approve only** SHALL be offered only when the request has
evidence on its current revision and the person's `can.approve` is set, never on a row whose action is a launch; it
sends the approval through the review's own path, reading the request again first and sending nothing if it changed or
its evidence was removed meanwhile, and the row then says "Recorded: you approved revision <r>. Not launched yet." (or
"Not recorded. …"). A row never launches.

Below the existing change-request list, the tab SHALL show a clearly labelled Budget requests section, with a UTC month filter defaulting to this month. It SHALL read `GET .../budget-requests?month=YYYY-MM&limit=50&cursor=<id>`, show only that month's returned records and provide Next page and First page controls when applicable. Each row links to the same record on Spend and names where it was filed. It SHALL never read all months by default.

#### Scenario: Budget requests by month

- **WHEN** a person opens Proposals and chooses another month in Budget requests
- **THEN** the section reads that month only, pages through at most 50 records at a time and opens each record on Spend

#### Scenario: Filters

- **WHEN** a member opens the tab
- **THEN** "Waiting on me" holds the requests whose `waiting_on_me` is true for the person (pending requests they may approve, their own countered requests waiting for them to accept, and approved requests they may launch that nobody has launched yet, including ones someone put off with not yet: the same rule as the Home's), "Waiting on others" the other open ones, "Decided" the rest, and "All" every request they can see; each row opens the review drawer, with the same actions as on the goal page

#### Scenario: One-click approval

- **WHEN** an approver presses **Approve only** on a row whose request has an evidence link
- **THEN** the request is approved, not launched, and the row says "Recorded: you approved revision <r>. Not launched yet."; a row with no evidence offers only **Review**

#### Scenario: Nothing to show

- **WHEN** the person can read no change request, or a filter has nothing
- **THEN** the tab says "No proposals yet" ("Nobody has asked to change a goal you can see. …"), or the filter says "Nothing is waiting on you", "Nothing is waiting on others" or "No decided proposals" with "Pick another view above."; a failed read says "Proposals unknown" with **Try again**, never that nothing waits

### Requirement: History, and one proposal's page

History (`/app/w/<ws>/record`) SHALL say each event as one sentence, "<name> put the agents on “Checkout finishes fast” on
hold", with a link to the goal, proposal, ask or person it names and the time it happened. The sentences come from the
server (`workspaces` "Workspace audit trail"), so Home's "Since you last looked" and History say the same thing in the same
words. A workspace owner SHALL read the whole workspace's record, 50 events at a time with **Show 50 older events**, and
narrow it by who and what: the choices are everyone and every kind in the whole record, and the server does the narrowing, so
they never depend on how much was read. Anyone else reads the proposals on the goals they can see. When the next events don't
come, the button SHALL say so and keep the focus, and what was read stays. A name written right to left SHALL turn nothing
around it. No action's code name and no raw id SHALL be shown. Newest first, two events of the same
moment SHALL stand in that order too: a launch above the approval it came with.

A proposal's page (`/app/w/<ws>/decisions/<goal>/<id>`) SHALL say who asked for the change, who decides and where it is,
on a phone as a list with every name in it, and how many shared agents counted toward the goal in the last 14 days, by
app, to everyone who can read the goal. It SHALL say that there is none only when the server counted none.

#### Scenario: History, 50 at a time

- **WHEN** a workspace owner opens History in a workspace with more than 50 events (`scripts/test-v2.mjs` "web-plan 20 (ui): ...")
- **THEN** the newest 50 stand there as sentences with names and links, and **Show 50 older events** adds 50 more, up to the first one; a proposal approved and launched in one step reads "launched" above "approved" (`scripts/test-v2.mjs` "web-plan 20 (ui): newest first, ...")

#### Scenario: Only the launches

- **WHEN** a workspace owner opens History and chooses "Launches" under "What" before reading any older events (`scripts/test-v2.mjs` "web-plan 20 (ui): the page offers ...")
- **THEN** the page shows the workspace's launches, also those further back than the first 50 events

#### Scenario: The next events don't come

- **WHEN** the read behind **Show 50 older events** fails (`scripts/test-v2.mjs` "web-plan 20 (ui): when the next 50 events don't come, ...")
- **THEN** "The older events didn't load. Try again." stands beside the button, which keeps the focus, the events already read stay, and pressing it again reads the next 50

#### Scenario: Agents on the goal, for a reader who may not send to them

- **WHEN** a viewer opens the page of a proposal on a goal with two shared sessions of a colleague (`scripts/test-v2.mjs` "web-plan 11 (ui): ...")
- **THEN** it says "2 shared agents counted toward this goal in the last 14 days" with their apps, and names nobody

### Requirement: Decision value card

An approved change request's card on the goal page SHALL show a "What this decision gave you" card to the person who
approved it (the request's `approved_by`) and to nobody else (founder ruling, Nov 11), from
`GET /api/v2/workspaces/<ws>/goals/<goal>/change-requests/<id>/value` (`lib/v2/value.ts`; `409 not_approved` for any
other state, `404` for a request the person can't read); for anyone else the page SHALL not make that read, so nothing
is fetched or recorded for them, and they read the decision record without the card. The card has these
rows: "Accepted change" (each change in words, one line each, the same lines as the MCP decision record: "<measure>
target 500 → 600", "Added measure …", "Removed measure …", "Title … → …", "Status … → …", "Added limit …", "Now
depends on <title>", never a count like "Measures: 1 → 1"; a dependency the reader can't read counted after the named
ones, as on the rest of the card, "Now depends on <title> and 1 other goal you can't see" ("Now depends on a goal you
can't see" when it is the only one), never left out: `scripts/test-v2.mjs` "C5-3: ..."; and the version it became once launched, or "Approved, agents
still on v<n> until launch"), "Who approved" (the approver, "You" for the reader, and time, and "approved without
evidence" when so), "Affected goals and
teams" (the goal and its team, the readable goals it contributes to and the readable goals that depend on or contribute
to it), "Agents on the new version" (before the launch "Not launched yet: agents stay on v<n> until launch."; after it,
of the bound sessions the launch's own `goal_version` directive reached, never one sent to a session that joined later: how many have it in context, received but not used
yet, and not reached; "No shared agents work toward this goal yet." when none; marked "Receipt" when any of
those sessions' machines sent a receipt for it, else "Not observed", as in "Evidence class on every agent-status
item"), once launched "Apps" (the connected apps the reader can see on the Apps tab, a workspace owner every one,
that Align sent the version the launch made when they read the goals, the `mcp` part's "Goal versions Align sent an
app are recorded": "<app> (connected by <person>): Align sent it version <n> on <time>", and that Align can't see what
the app does next; with none, "Align hasn't sent version <n> to a connected app yet" ("an app you connected" for anyone
but a workspace owner); marked "Receipt" when it lists any app, else "Not observed"; main #56), "Measured in
Align" (proposal to
approval, approval to launch, and approval to the first `applied` receipt of the launch's directive, from server
timestamps only; "not yet" while there is none), one optional question with a note, "What others said" (other
people's reports, when the read's `sees_all_reports` is set and there are any), and the follow-up link.

#### Scenario: The optional question

- **WHEN** the approver answers "Before Align, how long would getting this decision usually take?" with one of five answers (Same day, 2–3 days, About a week, Longer, It wouldn't get decided) and an optional note of at most 500 characters
- **THEN** `POST .../value {action: "reported", estimate, note?}` saves their value report (`v2_value_reports`, one per person per request; control, bidi and zero-width characters removed from the note), records `value_reported` with the estimate only, and the card shows "Your estimate: … · Measured here: …" with the note; for 7 days after it was saved they may change it (**Change my answer**), after that the server answers `409 edit_closed`

#### Scenario: Who sees the card

- **WHEN** the request's approver, its requester, a member of its approval set who did not approve it, a workspace owner and a viewer open the approved request on the goal page
- **THEN** only the approver sees "What this decision gave you" (with "What others said" listing every other person's estimate and note when the read's `sees_all_reports` is set); for everyone else the card is not shown and `GET .../value` is not read

#### Scenario: Viewed once it is seen

- **WHEN** the card loads below the fold and the person scrolls until at least 75% of its top 240 px is on screen (clipped by the window and any scroll column) and stays there for one second
- **THEN** the page posts `{action: "viewed"}` once (the server keeps one `value_card_viewed` per person per workspace); a card nobody scrolled to, or whose top was seen for less than a second, records nothing. The card is taller than the screen, so its top, not half of it, is what a reader sees (LIM-2445, #38)

#### Scenario: Apps Align sent the launched version

- **WHEN** a workspace owner approves a change that is launched as version 2, one member's app then reads the goals, and the owner's app last read them at version 1
- **THEN** the owner's card shows "Apps" marked "Receipt" with "<member's app> (connected by <member>): Align sent it version 2 on <time>" and not the owner's own app; before the launch the row is not shown (`apps` is `null`), and once the member disconnects the app it is gone

#### Scenario: Follow-up link

- **WHEN** a follow-up link is set (`ALIGN_FOLLOW_UP_URL`, shown only if it is an https URL without credentials or a non-default port, or a `mailto:` with one address and only a subject; when hosted and unset, `<public origin>/app/request-access?interest=evaluate&via=value_card`; in Mode L and unset, none)
- **THEN** the card shows the pitch and "Want to evaluate Align on a real workflow? Ask for a follow-up; it can end with an optional, non-binding letter of intent." opening it in a new tab (`noopener noreferrer`), and a click posts `{action: "follow_up"}`; with no valid link the row is not shown

### Requirement: Workspace People tab members

The People tab SHALL read, from the top: Members, Invite someone, Teams, then what sharing is allowed (folded, with what is
allowed now on the closed line; see "Sharing restrictions in the workspace"), and last the workspace's name, leaving it and
deleting it. It SHALL list the workspace's members from `GET /api/v2/workspaces/<ws>`, let a workspace owner change a
member's role or remove a member, and let any member leave. What an owner changes here SHALL be said in place and take the
focus.

#### Scenario: The order of the page

- **WHEN** a workspace owner opens People (`scripts/test-v2.mjs` "web-plan 24, first-run 17 (ui): ...")
- **THEN** Members comes first, then Invite someone, then Teams, and below them "What people here may share, and who may invite", closed

#### Scenario: Rename the workspace

- **WHEN** an owner writes another name under "Workspace name" and presses **Save name**
- **THEN** the page sends `PATCH /api/v2/workspaces/<ws>` `{name}`, says what the workspace was called before, and the menu shows the new name; members and viewers see no such card

#### Scenario: Change a role

- **WHEN** an owner picks Owner, Member or Viewer next to a member
- **THEN** the page posts `{role}` to `POST /api/v2/workspaces/<ws>/members/<user>` and the list shows the new role; members and viewers see roles as pills only

#### Scenario: Remove a member

- **WHEN** an owner presses **Remove** next to another member
- **THEN** a panel under the member says "Remove <name> from <workspace>? Their team places, device access and connected apps for this workspace end. Their goals, sessions and history stay, under their name for 30 days and then as "Former member"." with an unticked "Also delete their shared sessions in this workspace now" box, **Remove <name>** and **Cancel**; **Remove <name>** calls `DELETE /api/v2/workspaces/<ws>/members/<user>` (with `?delete_sessions=1` when the box is ticked) and the member disappears from the list

#### Scenario: Delete the workspace

- **WHEN** an owner presses **Delete workspace** in the "Delete this workspace" card and confirms "Delete <workspace>? Everyone loses access now. Owners can restore it for 30 days, then it is erased."
- **THEN** the page calls `DELETE /api/v2/workspaces/<ws>` and opens `/app`, where the workspace is under "Deleted workspaces"; members who are not owners see no such card

#### Scenario: Leave

- **WHEN** a member presses **Leave workspace** and confirms "Leave <workspace>? You lose access to it. Your goals, sessions and history stay."
- **THEN** the page calls `DELETE /api/v2/workspaces/<ws>/members/<own id>` and opens `/app`

#### Scenario: Last owner

- **WHEN** a role change, removal or leave gets 409 `last_owner`
- **THEN** the page shows "A workspace needs at least one owner. Make someone else an owner first." and nothing changes

### Requirement: A workspace owner can block model-based goal suggestions

The People tab's sharing restrictions SHALL let a workspace owner block both proposed model choices with
**Block Model-based goal suggestions (proposed)**. The control SHALL reflect the workspace policy and fit
at 390 pixels. The device's own consent stays separate. People SHALL display an owner-only
**Decision service address** field, with a plain validation message beside it. An untouched field SHALL reflect
the latest retrieved saved address. The CLI SHALL distinguish a current recipient from expired consent and
state when current policy could not be read.

#### Scenario: Change the workspace choice on a phone

- **WHEN** an owner checks or clears the model suggestions restriction at 390 pixels
- **THEN** the new setting appears on the checkbox and the page fits the screen.

#### Scenario: An owner saves the decision service address on a phone

- **WHEN** the owner enters or clears the Decision service address at 390 pixels
- **THEN** the saved address is shown in the field, or the field is empty after removal. Invalid addresses leave the saved value as it was and show how to correct the field.

### Requirement: Workspace People tab invites

The People tab SHALL give workspace owners an "Invite someone" card that creates an email-bound invite link,
optionally naming a team, and lists and withdraws open invites. A local install's links open only on its own computer,
so there the card SHALL say that before a link is made and SHALL NOT ask the owner to send one.

#### Scenario: Create an invite

- **WHEN** an owner enters an email, picks a Role (Member, "Viewer (read only)", Owner), optionally a Team and, once a team is picked, a team role (Member by default, or Lead; the field is not shown with "No team"), and presses **Create invite link**
- **THEN** the page posts `{email, role, team_id, team_role}` to `POST /api/v2/workspaces/<ws>/invites` and shows "Send this link to them yourself. It works once, for that email address, for 7 days: <link>"

#### Scenario: Inviting from a local install

- **WHEN** an owner opens the tab of an Align in local mode, and creates an invite link there
- **THEN** the card starts with "This Align runs only on this computer, so nobody can open an invite link on another one. To work with other people, use a workspace on the hosted sandbox or your own server." and a link to the README's part "With your team"; the link made is shown with "This link opens only on this computer. It works once, for that email address, for 7 days: <link>" (`scripts/test-v2.mjs` "invite card (ui): ..."); a hosted server's page carries neither (`scripts/test-v2.mjs` "hosted: the People page is not told ...")

#### Scenario: Open invites

- **WHEN** invites exist
- **THEN** each shows its email, role, team, and "joined <time>" or "expires <time>"; an unaccepted one has **Withdraw**, which calls `DELETE .../invites/<id>`; members and viewers see no invite card

### Requirement: Workspace People tab teams

The People tab SHALL show a "Teams" card listing every team with its members and roles, let workspace owners create
teams, and let owners and team leads manage team members, with lead changes reserved to workspace owners.

#### Scenario: Create a team

- **WHEN** an owner enters a name (up to 100 characters) under "New team", with "I lead this team" ticked as it is at first, and presses **Create team**
- **THEN** the page posts `{name, lead: true}` to `POST /api/v2/workspaces/<ws>/teams`, lists the team and says "<name> is there now, and you lead it."; a team nobody is in says "Nobody is in this team yet, so nobody can set a goal for it."; with no teams the card says "No teams yet." (owners also see "A team is a group of people whose work can count toward its goals without asking.")

#### Scenario: Rename and archive a team

- **WHEN** a workspace owner presses **Rename** or **Archive** on a team (`scripts/test-v2.mjs` "web-plan 24 (ui): ...")
- **THEN** **Rename** opens the name in place and **Save name** sends `PATCH .../teams/<team>` `{name}`; **Archive** first asks "Archive <team>? Its goals stay, and the same people can read and change them. Nobody can set a new goal for it, join it, be invited to it or be asked something as part of it. You can bring it back at any time.", then sends `{archived: true}`; the team moves to "Archived teams", folded under the others, with **Bring back**; each is said in place and in focus, a rename with the name it replaced on the server ("Saved. This team is called <new> now; before, <old>.", or "This team is already called <name>." when somebody else had just given it that name, and the same for the workspace's name); either question takes the focus, and **Cancel** or Escape closes it and gives the focus back to its button (`scripts/test-v2.mjs` "web-plan 24 (ui): a team's Archive and Rename questions ..."); a team's lead who doesn't own the workspace sees neither button

#### Scenario: Add a team member

- **WHEN** an owner or the team's lead picks a workspace member under "Add someone", a role and presses **Add**
- **THEN** the page posts `{user_id, role}` to `POST .../teams/<team>/members`; a person can be in several teams, so "Add someone" lists every member not already in this team

#### Scenario: Remove someone from a team

- **WHEN** an owner or the team's lead presses **Remove** next to a team member
- **THEN** a panel under the person asks first: "Remove <name> from <team>? They stop seeing the goals only <team>'s members can see (for a lead, "and deciding on <team>'s goals"; for a workspace owner, who sees every team goal, neither). Their goals, sessions and history stay, and they stay in the workspace." ("Leave <team>?" … for oneself), with **Remove <name>** (or **Leave <team>**) and **Cancel**; nothing is removed until **Remove <name>**, which calls `DELETE .../teams/<team>/members/<user>`

#### Scenario: Leads are owner-only

- **WHEN** a team lead who is not a workspace owner manages the team
- **THEN** the role choice offers only Member, and other leads have no **Remove** or role control; a workspace owner can make anyone a lead, change a lead's role (posting the new role to `.../teams/<team>/members`) and remove anyone with **Remove** (`DELETE .../teams/<team>/members/<user>`)

### Requirement: Agents page

The Agents page SHALL list the sessions shared with the workspace that the person may see, the one Align last heard from
first, from `GET /api/v2/workspaces/<ws>/agents`: their own, and for a workspace owner everyone's (never a title or
usage, which stay with the session's person). Under the title it says "The sessions your team shares with this
workspace." and, for someone who is not a workspace owner, "You see your own here; a workspace owner sees everyone's."

Each row SHALL say who runs the agent ("You", or their name), its app and folder; its goal, which version of the goal it
has ("Has version <v> of this goal, the newest.", or in the pending colour "Has version <u> of this goal." with where the
newer one is, in the words of the Agents on this goal card) and how the goal was chosen; when Align last heard from it,
when it started and the last 6 characters of its key; its state; and what Align can do about it. A goal the reader can't
read is "a goal you can't see". "Last heard" is news from the agent: a goal it started on, usage, activity, or a receipt of
its own (`applied`, `accepted`, `declined`). A stop, a hold or an alignment made on the web SHALL never count as news, and
neither SHALL `received` or `enforced`, which a computer sends for every session it ever shared, finished ones too.

An agent of the Northstar sample SHALL be named "Sample agent", with "This is a sample: no agent runs behind it." where
the row says what Align can do about it, and no button; it is no person's own, and no hold counts it.

The states are Active (heard from in the last 15 minutes), Quiet (not since then), "On hold" once the agent's computer
confirmed the hold (until then it is Active or Quiet, and "Not on hold yet" beside it), and how far a stop got ("Stop sent, not yet received", "Stop received by
its computer", "Stopped: its next tool call is blocked"). "Align can stop this agent" SHALL show only for an agent heard
from in the last 15 minutes whose app asks Align before each tool.

The list SHALL have a search (person, app, goal, folder) and filters by person (for a workspace owner), goal, app and
state, kept in the address; each state finds the agents whose rows say it. Agents not heard from in a day are folded under **Show <n> agents not heard from in a day**.
The page reads its list again when the live stream says sessions, goals, holds or presence moved, and once a minute,
because "last heard" and "Active" move with the clock.

Above the list, "Hold every agent on a goal" SHALL offer **Hold** for each active goal the person may hold that has an
agent on it, with how many agents that is ("Holding a goal's agents"), the first three goals and the rest behind **Show
all <n> goals**.

Own session rows SHALL include nullable `team_budget_label`: a sentence naming the team budget only while the reader can read that team and it has a budget this UTC month. Other people's rows SHALL omit this field and label. A hidden goal stays unnamed.

#### Scenario: Which agent is which

- **WHEN** a workspace owner opens Agents while people run agents on several goals, one of them a private goal the owner can't read, one last heard from hours ago and one three days ago (`scripts/test-agents-pages.mjs`, part "which agent is which")
- **THEN** each row names the person, app, folder, goal, version, last heard and state, the newest heard first; the private goal is "a goal you can't see"; only the agents heard from in the last 15 minutes say "Align can stop this agent"; the three days old one is folded; search and filters come from the address

#### Scenario: Who may see what

- **WHEN** a workspace owner, a member and a viewer read the list, and the viewer a held goal and the workspace's holds (`scripts/test-agents-pages.mjs`, part "who may see what")
- **THEN** the owner reads everyone's agents, with nothing of a goal they can't see but that there is one and nothing of what another person shares from their agent; the member reads their own only; the viewer reads no agent and is not told how to share one, and reads who holds the goal and why without the counts

#### Scenario: Stop someone else's agent

- **WHEN** a workspace owner presses **Stop agent** on another person's row, types a reason and presses **Stop agent** again, and that person later presses **Resume agent** (`scripts/test-agents-pages.mjs`, part "stop, with who and why")
- **THEN** the first press asks for an optional reason that the agent's person will read; the row says "<name> pressed Stop, <when>. Reason: <reason>" to both; the resume asks first, naming who stopped it and why, and says that the workspace's History will have it; after it, the record holds who resumed it and whose stop it was, the owner's open page shows it without a reload, and the owner's Home says once "undid your stop of <the agent>"

#### Scenario: An agent of one's own

- **WHEN** a person presses **Stop agent** on their own row
- **THEN** it is sent at once, with nothing to fill in, and **Resume agent** undoes it without a question

#### Scenario: A budget label belongs to the session's person

- **WHEN** a person and a different workspace owner read the same session and its team has a budget this month
- **THEN** only that person's own row has the budget label, and a month without a budget shows no label

#### Scenario: Own sessions

- **WHEN** a member opens the page
- **THEN** each of their sessions also shows its title when it has one, and under **Details and what you share** its requests and tokens, the goal it follows, its earlier goals, **Stop sharing** and **Delete shared history**; one no longer shared reads "not shared", "ended: device signed out" or "ended: left the workspace" and "Sharing stopped <time>, so nothing more counts." ("Sharing ended <time>, …" for an ended one), never "No goal", with no **Stop agent** or **Resume agent** ("Stopped; can't be resumed from here" when its agent was stopped), and an ended one offers only **Stop sharing for good** and **Delete shared history**, in view; a stop's or resume's progress is marked "Receipt" once the computer sent any receipt for it and "Not observed" before

#### Scenario: Earlier goals

- **WHEN** someone expands "Earlier goals" for a session they shared (`scripts/test-v2.mjs` "LIM-2525 (390px): a session owner can expand ...")
- **THEN** the list shows the goals it counted toward before, newest first, with each goal or "No goal", how it was chosen or "Not recorded", and when it started and ended. A goal they cannot read is "a goal you can't see". A workspace owner's rows of other people's sessions have no earlier goals

#### Scenario: A session whose device signed out

- **WHEN** a member opens the page after the machine that shared one of their sessions signed out of Align (`align logout`, removal on the web, or Sign out everywhere with "Also unpair all my devices")
- **THEN** that session reads "ended: device signed out" with the note "The machine that shared this session signed out of Align, so sharing ended and Stop or Resume can't reach it. ... To share it again, run align login on that machine, then ::align share in the session. To keep it from being shared again, press Stop sharing for good." ("It stays stopped on that machine until it is shared again and you resume it here." in between when its agent was stopped)

#### Scenario: A session ended by leaving the workspace

- **WHEN** a member who was removed from the workspace (or left it) while a session of theirs was shared is invited back and opens the page, without the machine that shared it ticked on Join; then once that machine has the workspace again (from the Devices page, or ticked on Join); then once it has signed out (`scripts/test-v2.mjs` "S1, W7 (ui): ..." and "W7 (ui): ...")
- **THEN** that session reads "ended: left the workspace" with the note "Sharing ended when you left this workspace (or were removed from it), so Stop or Resume can't reach it. ... <how to share it again> To keep it from being shared again, press Stop sharing for good." ("It stays stopped on your machine until it is shared again and you resume it here." in between when its agent was stopped), where how to share it again follows where that machine (the session list's `device`) stands now, in the words Stop and Resume's `member_removed` refusal uses too (`directives` "The session's person left the workspace"): still paired without the workspace, "To share it again now that you are back, give its machine, <device name>, this workspace under Your computers (Give this device the workspace), then run ::align share in the session." with a link to `/app/devices` (never `align login`, which would end that machine's shares in its other workspaces); given the workspace again, "Its machine, <device name>, has this workspace again: to share it again, run ::align share in the session."; signed out, "To share it again now that you are back, run align login on that machine (it has signed out of Align) and give it this workspace, then ::align share in the session."

#### Scenario: Stopping an ended session for good

- **WHEN** the person presses **Stop sharing for good** on a session that ended "ended: left the workspace" or "ended: device signed out" (`scripts/test-v2.mjs` "W8 (ui): ...")
- **THEN** the page asks "Stop sharing this session for good? It won't be shared again, even if its machine runs ::align share. What was already shared stays until you delete it." and on confirm posts to `.../sessions/<key>/stop-sharing` (`workspaces` "Stopping a session that had ended"), and the row reads "not shared", with no ended state and no **Stop sharing for good**

#### Scenario: Confirmed actions

- **WHEN** the person presses **Stop sharing** or **Delete shared history**
- **THEN** the page asks "Stop sharing this session? Nothing more will be uploaded. What was already shared stays until you delete it." or "Delete this session's shared history? Its usage is removed from every total, so goal and team totals will change. This can't be undone." and on confirm posts to `.../sessions/<key>/stop-sharing` or calls `DELETE .../sessions/<key>`

#### Scenario: History already deleted elsewhere

- **WHEN** the person deletes a session's shared history that was already deleted in another tab, window or from its machine (`DELETE` answers 410 `history_deleted`; `scripts/test-v2.mjs` "Z3 (ui): ...")
- **THEN** the deletion counts as done: the list is read again, so the row is gone, and the page says "That session's shared history was already deleted, in another tab or window or from its machine, so it is no longer listed." instead of an error, until the person's next action on the page (**Stop sharing** on another row, say), which clears it (`scripts/test-v2.mjs` "W5 (ui): ...")

#### Scenario: Two sessions of one person in one folder

- **WHEN** a workspace owner opens the page while one person has two sessions in one repository
- **THEN** the rows differ by "started <time> · …<the key's last 6 characters>" (`scripts/test-v2.mjs` "W3 (ui): each row of the owner's Agents page ..."); a suspended session of one's own shows "The alignment this session counted under was revoked. Pick a goal for it on your machine to resume uploads."

#### Scenario: How its goal was chosen

- **WHEN** a session is shown
- **THEN** "How it was chosen:" reads "Shared by hand", "Folder rule", "After a repo hint", "Alignment", "Switch request accepted", "Past sessions import", "Suggested by an agent", "Suggested by a model" or "Suggested from this machine", as recorded. With no goal now, it is "How its last goal was chosen: <label>". A goal whose origin was not recorded reads "Not recorded" in the earlier goals and shows no such line in the row, as does a session that never had a goal.

### Requirement: Workspace Alignments tab

The Alignments tab SHALL show the alignment requests the person is part of, from
`GET /api/v2/workspaces/<ws>/alignments`, under "Waiting on you", "You asked" and "Others you are part of", with
only the actions the server allows, under one sentence on what an alignment is. "Waiting on you" SHALL also hold the target
changes that wait on the person, and SHALL say that nothing waits only when both reads succeeded.

#### Scenario: Alignment card

- **WHEN** a member opens the tab
- **THEN** each card shows "<requester> asks to align with <goal>" ("You ask to align with <goal>" for the requester; goals the person can't read show as "a goal you can't see"), the state, the choice, the revision, its effects, its sessions (each with "started <time> · …<the key's last 6 characters>", so two sessions of one person in one repository can be told apart), each approval requirement with the people who can satisfy it and whether it is satisfied ("you" for the reader, as everywhere on the card) while it is open or approved, the note and the history, and the buttons its `can` flags allow: **Approve**, **Suggest a change**, **Accept the change**, **Decline**, **Withdraw**, **Revoke**

#### Scenario: A closed request shows its decision

- **WHEN** a person opens the tab with a request that was declined, withdrawn or revoked (`scripts/test-v2.mjs` "A1-cross-8 (ui): ...")
- **THEN** in place of "Approvals needed" (none is waited for any more) its card says who closed it and when, from the view's `closed_by` and `closed_at`: "Declined by <name>, <time>. Nothing changes.", "Withdrawn by <name>, <time>. Nothing changes." or "Revoked by <name>, <time>. It has no effect from then on; past usage did not move.", with "you" for the reader ("Declined by you, …"), and never "waiting"

#### Scenario: Alignment decisions are confirmed

- **WHEN** a person decides on an alignment from its card (`scripts/test-v2.mjs` "X2 (ui): approving an alignment request leaves a \"Recorded: …\" line ...")
- **THEN** the card shows a "Recorded: …" line as change-request and target-change decisions do, kept when the reload moves the card to another section: "Recorded: you approved revision <r>. Every approval it needs is in, so it takes effect now." (or "… It still needs another approval before it takes effect."); "Recorded: you suggested a change to <requester>. They accept it, then it needs approval again."; "Recorded: you accepted the suggested change. It waits for approval again." (or "… Every approval it needs is in, so it takes effect now."); "Recorded: you declined this alignment. Nothing changes."; "Recorded: you withdrew your alignment. Nothing changes."; "Recorded: you revoked this alignment. It has no effect from now on; past usage does not move."; a refusal reads "Not recorded. <the server's message>", and a 409 reloads the card

#### Scenario: Alignment decisions name the revision on screen

- **WHEN** a person presses **Approve**, **Accept the change**, **Decline**, **Withdraw**, **Revoke** or sends a counter on a card showing revision <r>
- **THEN** the button posts `{revision: <r>}` (with the counter's fields for a counter), so a card left open while someone else countered the request records nothing: **Decline** reads, focused, "Not recorded. This request changed after you read it: <name> countered it, and it is now at revision <r+1>. Read it again and decide again." and the card reloads at the new revision (`scripts/test-v2.mjs` "c10 C10-2 (ui): ...")

#### Scenario: Counter and revoke

- **WHEN** an approver presses **Suggest a change**, or someone involved presses **Revoke**
- **THEN** a counter form (choice, sessions to keep, note) posts `{revision, choice, keep, note}` to `.../alignments/<id>/counter`, and revoking first confirms "Revoke this alignment? From now on it has no effect. Sessions that counted under the goal only because of it stop uploading until their owner picks a goal. Past usage does not move."

#### Scenario: Target changes

- **WHEN** a member opens the tab
- **THEN** a "Target changes" card (anchor `#target-changes`) lists the reallocations from `GET /api/v2/workspaces/<ws>/reallocations` the person can read, each as "<requester or You> proposed new targets", its state ("Waiting for approval", "Approver suggested other targets", "Approved", "Approved, launch put off", "Declined", "Withdrawn", "Out of date"), each goal as "<title>: <from> → <to>" ("A goal you can't see: changes" otherwise) with "(approved by <name>)" or, while the proposal is open, "(needs one of: <names>)" (a declined, withdrawn or superseded one needs nobody, so it says neither for a goal it never got approved: `scripts/test-v2.mjs` "c9 W7 (ui): ..."); the reader is "you" in every line of the card ("(approved by you)", "Launched by you", "Declined by you: “…”", never their own name: "c9 W3 (ui): ..."), and a declined proposal says who declined it, with the reason when there is one; the requester's reason ("<requester>'s reason: “…”", from their first revision, kept whatever a counter says or leaves out) and the latest counter's note ("<name>'s note on revision <r>: “…”") (`scripts/test-v2.mjs` "X3 (ui): ..."), where the launch stands ("Approved, waiting for launch. Agents still have the old targets.", "Approved, not launched yet: …", "Launched by <name>, <time>. Agents on these goals have the new targets at their next prompt or tool call.", or why it is out of date), and the buttons its `can` flags allow: **Approve (agents switch at launch)**, **Approve and launch**, **Launch**, **Not yet**, **Accept the change**, **Suggest other targets** (a target field per goal and a note), **Decline**, **Withdraw**; **Launch** and **Approve and launch** first show what Align will do, with each approved proposal that goes out of date and whose it is, and are sent only on **Confirm: launch** or **Confirm: approve and launch** (`scripts/test-v2.mjs` "web-plan 7: before a target change launches ..."); each posting the revision on screen (`{revision}`, a 409 `stale_revision` when someone countered meanwhile); those waiting on the reader stand under "Waiting on you" at the top of the page instead, where the Home's row opens them; for everyone but viewers a "Propose new targets" form lists each active goal ("<title> (now <n>% | no target)") with a blank field meaning unchanged, an optional "Why", and **Propose <n> change(s)**, which posts `{targets, note}` to `POST /api/v2/workspaces/<ws>/reallocations`

#### Scenario: Target-change decisions are confirmed

- **WHEN** a person proposes new targets or takes a decision on a proposal (approve, approve and launch, launch, not yet, suggest other targets, accept the change, decline, withdraw) (`scripts/test-v2.mjs` "W2 (ui): approving and launching new targets on the Alignments tab ...")
- **THEN** the page shows a "Recorded: …" line as change-request decisions do: "Recorded: you proposed new targets for <n> goals. Someone who can approve for each goal decides on its part."; "Recorded: you approved revision <r>. Every goal in it is approved; agents keep the old targets until someone launches it." (or "… for the goals you decide on. Other goals in it still need an approval."); "Recorded: you approved revision <r> and launched it. Agents on these goals have the new targets at their next prompt or tool call."; "Recorded: you launched the new targets. Agents on these goals have them at their next prompt or tool call."; "Recorded: you decided not yet. Agents keep the old targets until someone launches the new ones." (the words of the refusal of a second not yet: `scripts/test-v2.mjs` "c12 W4 (ui, E2E-WEB cycle 12): ..."); "Recorded: you suggested other targets to <requester>. …"; "Recorded: you accepted the suggested targets. …"; "Recorded: you declined these targets. …"; "Recorded: you withdrew your proposal. …"; a refusal reads "Not recorded. <the server's message>", and a 409 reloads the proposal

#### Scenario: A target change decided while someone confirms it

- **WHEN** a person is at the confirm step of a target change and its author withdraws it, or somebody else declines or launches it (`scripts/test-v2.mjs` "web-plan (ui): a target change that its author withdraws ...")
- **THEN** the step closes and "<name> withdrew this target change meanwhile. Nothing was sent." stands in its place, in focus

#### Scenario: Approval would make a loop

- **WHEN** **Approve** gets 409 `cycle`
- **THEN** the card shows "Not recorded. Approving this would make these goals contribute to each other in a loop." and the request stays pending

### Requirement: Workspace Asks tab

The Asks tab at `/app/w/<ws>/asks` SHALL show the asks the person reads, from `GET /api/v2/workspaces/<ws>/asks`, under
"Waiting on you" (asks whose `waiting_on_me` is set), "Asked of your teams", "Your asks" and, for workspace owners,
"Others", each card with only the buttons its `can` flags allow; it SHALL give owners and members a "Record an ask"
form and workspace owners an import.

#### Scenario: Ask card

- **WHEN** a member opens the tab
- **THEN** each card shows "<who asked> asked <team>" (the requester's name when nobody is named, "You" for the requester), the state pill (open amber, accepted violet, done green, declined and withdrawn neutral), the goal it concerns as a link when the person can read it, the text in quotes, "<meeting>, <date>" (just the date for an ask recorded by hand) followed by " · came up again <n> times, last on <date> (<where>)" when it has mentions, who recorded and who last decided it ("Recorded by you · declined by you" for the reader; a done ask "marked done by <name>", the refusal's words, never "done by": `scripts/test-v2.mjs` "c10 W3 (ui): ..."), the mentions under "When it came up again", and **Accept**, **Mark done**, **Decline**, **Reopen**, **Came up again** and **Withdraw**, which post to `.../asks/<id>/<action>` (a 409, for an ask decided meanwhile in another tab, is refused as a change request's decision is: a focused alert "Not recorded. <the server's message>", such as "Not recorded. This ask was declined by <name>, so nothing changes.", and the card reloads: `scripts/test-v2.mjs` "c9 W4 (ui): ..."); with none in a section, "Nothing is waiting on you." or "No asks yet.", except that "Asked of your teams" and "Your asks" say "No other asks of your teams. The ones that need you are under Waiting on you." (or "No other asks of yours. …") when the asks that would be theirs are all waiting on the person

#### Scenario: Came up again

- **WHEN** a person presses **Came up again**
- **THEN** a form with When (a date), What was said (up to 300 characters) and Where (up to 120) posts `{date, text, source_title}` to `.../asks/<id>/mention`; when the ask closes under the open form, "An ask closed under a half-written note" says what happens

#### Scenario: Record an ask

- **WHEN** an owner or member fills Team asked, What they were asked (up to 400 characters), Who asked (optional, up to 80), Where it was asked ("In a meeting" with its title, or "Recorded by hand"), Date and the optional goal it concerns (the selected team's active goals) and presses **Record ask**
- **THEN** the page posts `{team_id, text, from_label, goal_id, source:{kind, title, date}}` to `POST .../asks` and lists the new ask; viewers see no form, and a workspace with no teams says "This workspace has no teams yet. A workspace owner adds them on the People tab."

#### Scenario: Import asks

- **WHEN** a workspace owner opens "Import asks (JSON, at most 60)", pastes a list of asks (or `{"asks": [...]}`) and presses **Import**
- **THEN** the help names each field (a team by `team`, its name, or `team_id`) and lists "Teams here: <name> (team_id <id>), …", the page posts `{asks}` to `POST .../asks/import` and shows "Imported: <created> new, <merged> came up again, <unchanged> already recorded."

### Requirement: Agents asking panel (proposed)

Status: **PROPOSED, not ratified. Built as a proposal, off by default, not released** (LIM-2505). This is a stub; the behaviour it shows is
specified in `directives` under "Proposed: an agent's question to the goal's owner", and the choices still open are
listed there.

The Asks tab SHALL show an "Agents asking" panel above the asks, from `GET /api/v2/workspaces/<ws>/questions`, only to
a person who has at least one question to read (the owner of a goal a question is about, or the person whose session
asked), and SHALL show nothing, not an empty panel, to anyone else. Each card SHALL show the goal's title, the limit's
type and text as the server holds them for the question's goal version, the asker's name, the evidence label and the
reason in fixed words, the stretch as counts and two times, the state with its closed reason in fixed words, and for
each of the facts in `directives` "Six facts are recorded apart" one line with its evidence class label
(`app/app/_ui/ds/evidence-label.tsx`). It SHALL show no file name, path, branch, commit, excerpt or text from the
session, because the server holds none. To the goal's owner a card in state `open` or `deferred` SHALL offer
**Continue**, **Steer**, **Switch goal**, **Defer** and **Dismiss finding**, with a note field of at most 280
characters on Steer and Switch goal and a goal picker on Switch goal; to the asker, and to a goal owner whose role is
viewer, it SHALL offer no answer button. When a Steer or Switch goal is refused because a request of that type is
already waiting on the goal, the card SHALL say so in the request path's own words and keep the question open. No
card SHALL say that an agent followed, complied with or ignored an answer, and the panel SHALL fit a 390 pixel wide
screen.

#### Scenario: The owner and the asker see the same question differently

- **WHEN** Lena's session has an open question on Dana Lee's goal "Ship the v2 onboarding flow", and Dana, Lena, Milo (a member) and a viewer each open the Asks tab
- **THEN** Dana sees the card with the five buttons and "Shown to Dana" once it has loaded; Lena sees the same card with no buttons and the line "Waiting for Dana, not yet answered"; Milo and the viewer see no "Agents asking" panel at all

### Requirement: Agent activity on the goal page

The goal page SHALL show an "Agent activity" card from `GET /api/v2/workspaces/<ws>/goals/<goal>/activity`, marked
with the response's one evidence class ("Agent reported", or "Not observed" with nothing in the window) and saying
"Agents people shared toward this goal, last 14 days. Counts come from the goal each agent counts toward, not from
what agents wrote.", with Agents (and how many per app, as "<n> Claude Code, <n> Codex"), "Reported activity, last 90
min" (what the align CLI reported in the last 90 minutes, never "active now") and "Last reported activity" ("None yet" when there is none),
and, when the response has `detail`, "Files these agents reported working on" (its paths, then "and
<n> more whose paths aren't shared"; with no path shared, only "These agents reported working on <n> files whose
paths aren't shared.", never the heading over an empty list) and "Your agents" (harness, a state pill and the last
activity). Nothing on the
card says what agents are doing: the files are what the sessions' align CLI reported. The sample workspace's agents are in
none of these numbers; the card says "There is 1 sample agent on this goal. No agent runs behind it, so it isn't counted."

#### Scenario: Activity card

- **WHEN** a member of the goal's team opens a goal with two bound sessions, one active, and work signals with paths
- **THEN** the card is marked "Agent reported" and shows "Agents 2 (1 Claude Code, 1 Codex)", "Reported activity, last 90 min 1", the paths and their own sessions; a reader without the detail sees only the counts, and with no sessions the card is marked "Not observed" and says "No shared agents worked toward this goal in the last 14 days."

### Requirement: Agents on this goal card

The goal page SHALL show, under the "Agent activity" card, an "Agents on this goal" card from
`GET /api/v2/workspaces/<ws>/goals/<goal>/requests`, shown when the reader may send requests or when the goal
has requests. Holding and releasing are at the top of the page ("Holding a goal's agents"). For a person
who may send requests while the goal is
active and has sessions, the card SHALL list "Who has version <v>": "<n> of <m> sessions Align heard from in the last 15
minutes.", then those sessions, the ones without version <v> first, each with the version its agent has, its owner's
name and repository, its app, "started <time> · …<the key's last 6 characters>", and one evidence class: "Receipt" with
"Version <v> is on its computer; the agent gets it at its next prompt or tool call." ("if the agent works again, it gets it then" for
one not heard from in that time, whose session may be over) or with nothing more to say once the agent has it,
or "Not observed" with "Version <v> is sent; its computer has not confirmed it yet." Past 8 sessions the rest are behind
**Show all <m>**, and sessions not heard from in that time are folded under their count. While some have an older version
and the goal is not held it adds "To stop work on an older version now, press Hold at the top of this page." While the
goal is on hold each session also says how far the hold got to it ("On hold: its next tool call is blocked", "Gets the
hold at its next step", "Gets the hold when its computer next asks Align", "Align can't stop this app"). The list ends "Align records
the version it puts in an agent's context. It can't tell whether the agent follows it."

For a person who may send requests the card SHALL offer "Send a request" with
the type choices Replan, Checkpoint and Switch goal (each with a sentence saying what the agent does and whether the
developer is asked first), for Switch goal a checkbox per session on the goal (its name, then "started <time> · …<the
key's last 6 characters>", so two sessions of one person in one repository can be told apart) and a target-goal picker of the other
active goals, an optional note (at most 280 characters, "shown to the developer and the agent, quoted") and
**Send** (`POST …/requests`), or "No agent is on this goal now, so there is no one to send a request
to." when there is no session. Each request SHALL be listed with its type, a pill (waiting, answered, cancelled, "expired: the goal closed", or "expired: its sessions ended" when its `expired_reason` is `sessions_ended`), its
sender and time, the goal version it was sent at, the target goal ("a goal you can't see" when hidden), the quoted
note, who cancelled it, the counts ("<n> accepted by the developer, <n> delivered and not declined"), and per visible
session its name, "started <time> · …<the key's last 6 characters>" (so two sessions of one person in one repository
can be told apart) and a pill: pending, accepted by the developer, "delivered, not declined" (an `auto_accepted` accept: the request
reached the agent and the developer did not decline it by the end of that turn; it never says the agent did it),
declined, expired, or for a session that ended before it answered "ended: device signed out" or "ended: left the workspace" (its row's `ended_reason`), each with one evidence class: "Receipt" for a request the session's machine received and
has not answered and for one delivered and not declined, "Agent reported" for the developer's answer (accepted or
declined, sent from their machine), "Not observed" for one sent with nothing back, expired or ended; with **Cancel** when its
`can_cancel` is true.

#### Scenario: A new goal version reloads the card in place

- **WHEN** the goal gets a new version while the page is open (a launch from the Change requests card, a version saved in the New version form, the goal closing), with a hold reason typed under the title or a request note typed into the card (`scripts/test-v2.mjs` "C3-4 (ui): launching version 2 from the goal page reloads ...")
- **THEN** the card's requests are fetched again in place: it never shows "Loading…", disappears or appears twice, and what was typed on the page stays

#### Scenario: A request whose sessions ended

- **WHEN** a goal's checkpoint waited only on sessions that then ended (their person was removed or deleted their account, or their device signed out, alone or through Sign out everywhere with "Also unpair all my devices") (`scripts/test-v2.mjs` "C3-1 (ui): on the goal page a request whose sessions ended reads ...")
- **THEN** the request reads "expired: its sessions ended", never "expired: the goal closed" while the goal is active, and each session "ended: left the workspace" or "ended: device signed out"; a request that expired because its goal closed still reads "expired: the goal closed"

#### Scenario: Approver sends a replan

- **WHEN** a goal's lead picks Replan, types a note and presses **Send** while sessions work on the goal
- **THEN** the request is created (201) and listed with "waiting", the lead as sender and the quoted note

#### Scenario: A checkpoint delivered and not declined

- **WHEN** a checkpoint reached one session's agent and its developer did not decline it by the end of that turn, and another session's developer accepted it
- **THEN** the request's sessions show "delivered, not declined" marked "Receipt" and "accepted by the developer" marked "Agent reported"; nothing reads "done by the agent"

### Requirement: Holding a goal's agents

A person who may hold a goal SHALL find **Hold** in two places: under the title of an active goal's page, beside **Edit
this goal**, and on the Agents page for each such goal with an agent on it. The first press SHALL ask in the page: how
many agents are on the goal, that Align blocks their tools at their next step until someone who can approve for the goal
presses **Release**, an optional reason (at most 280 characters, "shown to the developers"), and that this needs a sign-in
from the last 15 minutes; with an older one Align asks the person to sign in again and then finishes the hold ("Recent
sign-in prompt"). **Hold** there, or Enter, sends it (`PUT /api/v2/workspaces/<ws>/goals/<goal>/hold`).

While a goal is held, a banner SHALL say "On hold." with who put its agents on hold ("You put its agents on hold" to that
person, never their own name), when, and the reason, and how far the hold got, as counts and live: "2 of 5 agents have the
hold: their next tool call is blocked. 3 get it at their next step.", then those Align has not heard from in the last 15
minutes and those in an app Align can't stop. An agent "has the hold" only once its computer confirmed it with an
`enforced` receipt; one whose computer only received it does not count, and the words never say that an agent stopped. The
goal page's banner, and the Agents page's for a person who can't release, adds "Once an agent's computer has the hold, its
tools are blocked until someone who can approve for the goal presses Release." A person who may hold the goal SHALL get **Release** in the banner (`DELETE …/hold`), which says before the press that it
needs a sign-in from the last 15 minutes and brings them back with an older one (`scripts/test-v2.mjs` "c13 recent
sign-in ..."). A viewer sees the banner without the counts.

The banner SHALL be at the top of the goal page (from `GET …/goals/<goal>/hold`) and of the Agents page for each held
goal the reader can read (from `GET /api/v2/workspaces/<ws>/holds`, naming the goal). When that can't be read, the page
SHALL say so there ("Align could not read whether this goal is on hold.") with **Try again**, never nothing. A **Hold** on
a goal that somebody holds already leaves their hold as it is, and the page says whose it is and that this reason was not
added. The Goals tab SHALL mark a held
goal's row "On hold". The state is always called "On hold".

#### Scenario: How far a hold got

- **WHEN** a goal's lead holds a goal that two agents are on, then one computer receives it, then confirms it (`scripts/test-agents-pages.mjs`, part "how far a hold got")
- **THEN** the form said "2 agents are on this goal."; the open page says "2 agents get the hold at their next step." until the confirmation, then "1 of 2 agents has the hold: its next tool call is blocked. 1 gets it at its next step.", without a reload; on the Agents page only the confirmed one is "On hold"

#### Scenario: A reason that ends with a full stop

- **WHEN** the person who holds a goal types a reason that already ends with ".", "!" or "?" (`scripts/test-v2.mjs` "ui (Chrome): a hold's reason that already ends with a full stop ...")
- **THEN** the banner goes on to its next sentence without adding a second full stop

#### Scenario: Somebody holds it already

- **WHEN** a goal's lead, whose page does not show it yet, holds a goal that a workspace owner has just put on hold (`scripts/test-agents-pages.mjs`, part "someone else was first")
- **THEN** the page says "<owner> already has “<goal>” on hold. Your reason was not added." and the owner's hold and reason stay

#### Scenario: Whether it is on hold can't be read

- **WHEN** the read of a goal's hold, or of the workspace's holds, fails (`scripts/test-agents-pages.mjs`, part "a hold that can't be read")
- **THEN** the goal page, the Agents page and the Goals page say so, and **Try again** brings the banner with **Release**, on the Goals page the mark

#### Scenario: Align can't be reached

- **WHEN** a **Hold**, a budget or the reason for declining a budget request is sent while the server gives no answer (`scripts/test-agents-pages.mjs`, part "Align can't be reached")
- **THEN** the page says "Align could not be reached. Try again.", and the form stays as it was filled in; a panel it could not read says "Align could not be reached." beside its **Try again**

#### Scenario: Member's Agents page during a hold

- **WHEN** a member whose sessions work on a held goal opens the Agents page (`scripts/test-v2.mjs` "ui (Chrome): the Goals tab marks the held goal; ...")
- **THEN** a banner says "On hold: “<goal>”.", with who held it and the reason

### Requirement: Spend page

Spend SHALL open with three facts, each about the same thing its section below shows: "Cost at list price" and "Tokens
(without cache reads)" of the period, and the team's budget this month ("$97.30 of $80.00", "$17.30 over."). Under them,
in the same first screen of a 1440 by 900 window, is "Agent time against targets". Then come the table behind the total
("Cost by goal"), the results of launched changes, and the team's budget with its requests. What a person can change or
take with them SHALL sit behind a button that opens its form with the keyboard in the first field (**Set budget** or
**Change budget**, **Ask for more**, **Change the team that pays**, **Download a month by team**), so nothing a person came
to read is below a form. A budget request's link (`?team=<id>&month=<YYYY-MM>&request=<id>`) SHALL open Spend with that
request first and the keyboard on it.

Usage and cost come from `GET /api/v2/workspaces/<ws>/spend?by=goal|team|session` with a "Group by" choice of By goal, By
team and By my sessions. Spend SHALL open on the last 30 days, today and the 29 days before it (UTC), with **All time** one
press away; the period (`?period=all`) and the grouping (`?by=`) are kept in the address. The server reads all of a period
in one go and answers nobody else meanwhile, so only a person who asks for all time pays for it.

A number, or a word of a table's heading, SHALL never be broken over two lines, and the page SHALL never scroll
sideways. Where the table's own box is narrower than its columns need, each row is a block with one line per column. A
negative amount reads "-$15.00".

The page SHALL offer the monthly team CSV export and the team-budget screens specified in `budgets`. The team picker SHALL default to the team that pays for the reader's own work with no goal. A budget not set SHALL read "No team budget for this month." or, when the month before had one, "Platform has no budget for January. December's was $10." The rule for who pays SHALL appear once here: the goal's team pays for work that counts toward a goal, and work with no goal is paid by the team its person had chosen when that work started. No shared workspace footer SHALL repeat it. Budget request records, lists and Home rows SHALL show the authenticated filing source specified in `budgets`, including the recorded terminal device and uncertainty about who ran its command, show the full authority sentence and the preserved decisions, and link as above.

#### Scenario: The first screen

- **WHEN** a team's lead opens Spend at 1440 by 900 while the team is over its budget and has usage older than 30 days (`scripts/test-agents-pages.mjs`, part "Spend's first screen")
- **THEN** the total of the last 30 days, the budget with how much it is over, and the shares against targets are in view and no form is open; each read is made once and nothing a closed form needs is read; **All time** shows the older usage and stays in the address with the grouping after a reload

#### Scenario: Numbers at every width

- **WHEN** the page is 1440, 1100, 1024, 820, 390 or 320 px wide (`scripts/test-agents-pages.mjs`, part "Spend's first screen")
- **THEN** no number and no word of a heading is broken over two lines, and the page does not scroll sideways

#### Scenario: Budget crossings inform the reader

- **WHEN** a budget reader opens Spend and a team lead returns to Home after a first crossing (`scripts/test-v2.mjs`, "budget screens: Since shows crossings and Needs contains no crossing row")
- **THEN** Spend states current thresholds and computation time, Home follows Since you last looked's rules, and Needs and its count remain unchanged

#### Scenario: A budget, from its button to its confirmation

- **WHEN** a team's lead presses **Set budget** or **Change budget**, sends it with a field missing, then saves it; and a member presses **Ask for more** without a reason (`scripts/test-agents-pages.mjs`, part "budgets")
- **THEN** each missing field says what is missing and takes the keyboard; saving closes the form and says "Budget saved.", also after a reload

#### Scenario: Nothing spent yet

- **WHEN** a member opens Spend of a workspace with no usage (`scripts/test-agents-pages.mjs`, part "nothing spent yet")
- **THEN** it says "No spend in the last 30 days" (with **See all time**) or "No spend yet", and what brings some, in place of a table of zeros

#### Scenario: Usage table

- **WHEN** a member (viewers included) opens the page
- **THEN** a table shows, per row, estimated list cost first (by the money rule of the change request snapshot, `lib/v2/money.mts`), then requests, input, output, cache read and cache write, with the billing basis per row, then "Work with no goal" and "Total", the server's note, "Goals you can't see are one row with no names. Align offers no per-person spend view.", and a count of unpriced requests when there are any; by my sessions, usage of rolled-up sessions older than 13 months is one "Older sessions (rolled up)" row

#### Scenario: Expand a goal's usage by origin

- **WHEN** a person expands "By sharing source" on a goal row in By goal
- **THEN** the row shows the number of requests and estimated list cost per origin with the same labels as Agents. Priced amounts use the goal total's display precision and add up to its rounded value. Round each amount down to that precision, then give one unit each to the largest remainders until they reach the rounded total, in display order when remainders tie. All-unpriced groups and usage rows show "Unknown" for cost and partial estimates say how many requests were unpriced. Rolled-up days have their own "Not recorded (rolled up)" line. Goals the reader can't see remain grouped without a breakdown. The expanded rows fit at 390 pixels wide.

#### Scenario: Agent time against targets

- **WHEN** a member (viewers included) opens the page
- **THEN** above the usage table an "Agent time against targets" card reads `GET /api/v2/workspaces/<ws>/allocation?weeks=1` and shows, for the last 7 days, one line per row ("<goal>", "Goals you can't see" or "Work with no goal") with "<share>% of agent time · target <n>%", a pill "<n> points over", "<n> points under" ("1 point over", "1 point under" for one), "on target" or "no target" (the number of points rounds toward zero, and the pill is amber at 10 points or more, the same threshold the reminders use on the same one-decimal gap the goals feed sends devices as `allocation.gap_7d`, so a 9.6-point gap reads "9 points over" in grey and no agent is reminded about that goal, while 10.0 reads "10 points over" in amber and is: `scripts/test-v2.mjs` "C5-2: ..."), a bar with the target marked, and its tokens without cache reads, list price, unpriced requests ("1 unpriced request" for one) and sessions ("1 session"); "Reminders to agents are <on|off>." with what they do and how many were shown in the last 7 days; **Share by week**, which reads six weeks (`?weeks=6`) only when it is pressed and shows each goal's share per week (weeks start Monday, UTC), on a phone as one block per goal; a "Propose new targets" link to the Alignments tab's target changes; and, for a workspace owner only, **Turn reminders on** / **Turn reminders off**, which PATCHes `{steering}` to `/api/v2/workspaces/<ws>`

#### Scenario: One point from the target

- **WHEN** goals are 1 point over, 1 point under and 5 points under their targets (`scripts/test-v2.mjs` "C3-2 (ui): the Spend tab says ...")
- **THEN** their pills read "1 point over", "1 point under" and "5 points under", never "1 points"

### Requirement: Workspace Apps tab

The Apps tab at `/app/w/<ws>/apps` SHALL list the AI apps connected to the workspace from
`GET /api/v2/workspaces/<ws>/apps` and explain how to connect one; a person sees their own connections, and a
workspace owner sees everyone's. On a wide screen it SHALL stand in two columns, how to connect beside what is connected.
Its "Keys for builds" panel makes and revokes the keys a build uses to record a measure's value (`goals-and-proposals`
"CI credentials only submit readings").

#### Scenario: Connected apps

- **WHEN** a member opens the tab
- **THEN** each connection shows the app's name with its evidence label, "Receipt" when it has read the goals and "Not observed" when it hasn't, and "Reads only" or, for a grant holding `changes:evidence`, "Reads, and adds evidence links", its redirect host, the person who connected it, when it was approved, **Last connected** (its last request to Align, `Never` when none) and **Last read the goals** (its last call that returned goals, "Not seen yet" when none), under a note that connecting and listing tools is not a read and that Align doesn't see which goal version an app has, with **Disconnect** on the person's own connections (an owner sees **Disconnect** on every connection), which calls `DELETE /api/v2/workspaces/<ws>/apps/<id>`; with none, "No AI apps are connected to this workspace." for a workspace owner and "None of your AI apps is connected." for anyone else. A "Connected is not the same as read" panel names **Last connected** (it says the app reached Align, not that it read anything), **Last read the goals**, labelled "Receipt" (Align served goals and recorded it), and "Never read", labelled "Not observed", and a panel counts the apps "Connected", "Have read the goals" and "Never read"

#### Scenario: How to connect

- **WHEN** a member who is not a viewer opens the tab
- **THEN** a "Connect an AI app" card shows the MCP URL `<origin>/api/mcp` with **Copy** and says the app will send them to Align to sign in and choose this workspace; a viewer sees "Viewers can't connect apps to this workspace. A member or an owner can." instead

#### Scenario: Terminal lines

- **WHEN** a member who is not a viewer opens the tab
- **THEN** under "Paste into a sh, bash or zsh terminal" it shows a **Claude Code** line, `claude mcp add --transport http --scope user align '<url>'; claude mcp login align`, and a **Codex** line, `codex mcp add align --url '<url>'`, each with its own **Copy**, built by `lib/paste-lines.ts` from the URL alone (single-quoted, never a workspace, team or company name, no hooks and no agent instruction file); under them it says that a terminal which does not find the command does not have that app's terminal command, to install it and paste the line again; the align CLI comes after, as "The align CLI without administrator rights" says

#### Scenario: Approve, then check that it worked

- **WHEN** a member who is not a viewer opens the tab
- **THEN** step 3, "Approve it in Align", says the app opens Align's page "Connect <app> to Align" in the browser, to sign in if it asks, choose this workspace and press **Allow access** (Claude Code asks for `changes:evidence` too; an app that only reads shows **Allow read-only access**), after which the app is listed under Connections; and step 4, "Check that it worked", says to ask Claude Code "Use align to list my goals.", that once Align has served them the connection shows **Last read the goals** with a time, labelled Receipt, and that if it still says "Not seen yet" or the app says Align needs signing in, to run `claude mcp login align` again (first-time tester report: a tester couldn't tell whether the connection worked)

#### Scenario: The align CLI without administrator rights

- **WHEN** `AGENT_RELEASE` names a published release and a member who is not a viewer opens the tab
- **THEN** step 5 shows the align CLI line: when the terminal finds no `align`, also not in `~/.local/bin`, it downloads the pinned tarball, checks its sha256 before anything is installed, and installs it with `npm install --global --prefix "$HOME/.local" ./<tarball>` (the person's home folder, so no administrator rights or `sudo`; a plain `npm install -g` fails with EACCES where Node's global folder belongs to root); an `align` that is there, such as the README installer's, is used as it is (npm refuses to replace it); then it runs `align install` and `align login --server '<origin>'` (`scripts/test-paste-lines.mjs`); the step says so, that the terminal links to the device page, to check that the code there matches the terminal, tick the workspace and press **Approve**, to keep the terminal open until it says "Signed in as" them, and that a terminal which does not find `align` later has it as `~/.local/bin/align`. Without a release, step 4 ends "For goal context inside Claude Code and Codex sessions, install the align CLI (`align login`, `align install`)."

#### Scenario: A URL Align couldn't have made

- **WHEN** the URL is not `http(s)://` followed by a host name or bracketed IPv6 address, an optional numeric port and `/api/mcp`
- **THEN** each line reads "This server's address can't be turned into a command. Copy the URL instead." and no command is shown

### Requirement: OAuth consent screen

The `/oauth/authorize` page SHALL, in the same look as the web app, let a signed-in person with a recent sign-in grant
an AI app read-only access to one workspace in which they are an owner or member, acting as themselves (and, only when the app asks for the scope `changes:evidence`, also let it add agent-reported evidence links to change requests), and SHALL
refuse requests it cannot trust without redirecting.

#### Scenario: What the page shows

- **WHEN** a signed-in person with a recent sign-in arrives with a valid request
- **THEN** the page shows "Connect <app> to Align", "This app named itself." unless it is a known AI provider's client document, "After you allow it, Align sends you back to <redirect host>.", "Signed in as <name> (<email>).", and "What it can do": it reads goals, change requests, decision records and directives in the workspace they choose, as them and with their role; it can’t propose, approve or change anything; it never sees captured prompts; what it reads is sent to <provider>; they or a workspace owner can disconnect it on the workspace’s Apps tab, and it is disconnected if they leave the workspace

#### Scenario: App asks to add evidence

- **WHEN** the request's `scope` names `changes:evidence`
- **THEN** "What it can do" has the same lines plus "It may also attach links to change requests you can act on, as evidence. Align labels them agent reported.", and the button reads **Allow access** instead of **Allow read-only access**

#### Scenario: Choose a workspace and allow

- **WHEN** the person picks one workspace under "Which workspace" and presses **Allow read-only access**
- **THEN** the page posts `{params, decision:"approve", workspace_id}` to `POST /api/oauth/approve` and follows the returned redirect; **Cancel** posts `decision:"deny"`; **Allow read-only access** stays disabled until a workspace is picked (a person with exactly one such workspace has it picked already)

#### Scenario: Viewer workspaces

- **WHEN** the person is a viewer in some workspaces
- **THEN** those workspaces are not offered; with no workspace they own or are a member of, the page shows "You have no workspace where you can connect an app. Viewers can't connect apps." and no **Allow** button, at once: such a person is never first asked to sign in again

#### Scenario: Loopback redirect

- **WHEN** the redirect URI is on `localhost`, `127.0.0.1` or `[::1]`
- **THEN** the page shows an amber warning "This app sends you back to a program on this computer (<host>). Allow it only if you started it yourself just now."

#### Scenario: Untrusted or rate-limited request

- **WHEN** the app or redirect fails the server check, or this network made too many requests
- **THEN** the page shows "Can’t connect this app" with the reason, or with "Too many requests from this network. Wait a minute, then reload this page.", or for a redirectable error with "The app sent a request Align can’t accept. Go back to the app and try again." and a **Return to the app** link; it offers no **Allow** button

#### Scenario: Server stops answering

- **WHEN** the approve request gets no answer within 20 seconds
- **THEN** the page shows "Align didn’t answer. Reload this page and choose Allow again." and re-enables the buttons

### Requirement: Render error page

The app SHALL show a plain error page for any render error, without the error message or stack.

#### Scenario: Render error

- **WHEN** a page under the root layout throws while rendering
- **THEN** the page shows "Something went wrong on this page." with **Try again** and, for a server error, "Reference: <digest>"; with JavaScript off the page shows "Align needs JavaScript. Turn it on and reload this page."

#### Scenario: Loading

- **WHEN** an `/app` page or the consent page is waiting for the server
- **THEN** it shows "Loading Align…" (whole page) or "Loading…" (one card) instead of an empty screen, and an API error shows the server's message in red

#### Scenario: A read that failed

- **WHEN** the server fails to answer the read a page is built from (Agents, Spend, Goals, a goal, People), and answers it a moment later (`scripts/test-agents-pages.mjs`, part "reads")
- **THEN** the page says what went wrong with **Try again**, which reads it again and shows the page; a page the person may not see, or that does not exist, has no such button

### Requirement: A page for an address with no page

In Mode L an address with no page SHALL answer 404 with "Page not found", what to try, and a link to the person's
workspaces, in the app's own look. It SHALL NOT say whether something exists that the person can't see. A hosted server
answers an address outside its allowlist, and either mode a refused live relay page, with the plain 404 it gave before.

#### Scenario: An address with no page

- **WHEN** someone opens `/setup` in Mode L (`scripts/test-v2.mjs` "not found (Chrome): ...")
- **THEN** the answer is 404 and the page says "Page not found", "Nothing is at this address, or part of the link is missing. Open the link again from where you got it." and links to `/app`

### Requirement: Form fields are named by their labels

Every labelled field in the web app (a text field, a text area or a select under a visible label) SHALL have as its
accessible name the label's text alone, and its hint, when it has one, as its description; a select's options SHALL
never be part of its name.

#### Scenario: A select in a form

- **WHEN** a screen reader reaches the invite form's Role select or the Team select
- **THEN** it reads "Role" or "Team (optional)", not "Role Member Viewer (read only) Owner"

### Requirement: Text is readable on every surface

In both themes, text SHALL have a contrast of at least 4.5:1 with what is behind it (3:1 for large text), counting the
tint of a selected, changed or status surface. The approved tint SHALL sit on the panel surface, and quiet text on a
tinted row SHALL use the second text colour.

#### Scenario: A changed measure in the light theme

- **WHEN** a person reads a decision's added measure and its target in the light theme
- **THEN** the target on the tinted row is at least 4.5:1, where the quiet text colour there would be 4.16:1

### Requirement: Every page names itself

Every page SHALL set a browser title that says which page it is, "<page> · Align" ("Goals · Align", "Sign in · Align"),
so tabs, history and a screen reader can tell pages apart. A title SHALL be fixed words: never a goal, person or
workspace name, which would land in browser history and on shared screens.

#### Scenario: Two tabs of one workspace

- **WHEN** a person has the Goals page and the Asks page open (`scripts/test-v2.mjs` "page titles (Chrome): ...")
- **THEN** the tabs read "Goals · Align" and "Asks · Align"

### Requirement: A shared link shows a card

Every page SHALL carry the tags a chat or social app reads to show a card for a link: the page's own title and
description and one picture. They come from one place (`app/_landing/share.ts`), name the server's own address (the
public origin when hosted, the loopback address in Mode L) and SHALL be fixed words: never a goal, person or workspace
name.

Because they name the server's own address, Next sends them after the page's head, where a browser finds them and many
card makers do not look. They SHALL be in the head for the readers on Next's own list and for Notion, Iframely, Embedly,
Mastodon, Bluesky, Mattermost, Zulip and Matrix (`htmlLimitedBots` in `next.config.ts`).

#### Scenario: Pasting a link to a public page

- **WHEN** a chat app reads `/`, `/app`, `/app/sign-in`, `/app/request-access`, `/trust` or `/privacy` (`scripts/test-v2.mjs` "... a link to any public page (...) has a card ..." and "... gets the same card as in Slack ...")
- **THEN** the page's head has its title, its description and a 1200 by 630 picture at this server's address, and the picture is served without signing in

#### Scenario: Pasting a link to a workspace page

- **WHEN** anyone, signed in or not, reads a workspace page's tags (`scripts/test-v2.mjs` "cards for shared links: every page has one ...")
- **THEN** the card names the page ("Goals · Align") and no goal, person or workspace

### Requirement: No prerender errors in the server log

Pages that read the signed-in session SHALL wait for the request before reading it (the session read checks the
time), so a production server (`next start`) logs no "encountered the unstable value `Date.now()` while prerendering"
error for `/app`, `/app/sign-in` or any other page.

#### Scenario: Opening the app

- **WHEN** a production server starts and `/app` and `/app/sign-in` are opened
- **THEN** both render, and the server's output holds no prerender error

### Requirement: Web app status pills

Pages under `/app` SHALL mark states with plain-word pills of two kinds. Plain pills follow one rule: green for a
settled good state, amber for something waiting or needing attention, red for revoked or stopped, violet for names and
labels that are not states (a team, a "company" goal, an active goal's status) and for an accepted ask (agreed, under
way, like an active goal), neutral otherwise. Status pills, for the state of a change request, an alignment or an
alignment requirement wherever they are shown (the Home's Needs list and goal lines, the Proposals tab, the review
drawer, the decision page and the Alignments tab), always carry a word and an icon shape, and follow their own rule:
orchid for an in-between state (pending, countered, held), green for approved, blue for launched, red for declined, and
a neutral dashed pill for a withdrawn or superseded change request (a withdrawn or revoked alignment is a plain neutral
pill). The answers on the Agents on this goal card are plain
pills with their own colors: "accepted by the developer" green, "declined" red and "pending" violet.

#### Scenario: Pill colors

- **WHEN** a page shows a state
- **THEN** an approved change request on the goal page, an active device, a linked sign-in method, a shared session, an achieved goal, a goal where "your work can count here" and a reviewed parent goal are green; a pending or countered change request on the goal page, a suspended session, "ask before your work counts here" and a parent not reviewed against its current version are amber; a declined change request on the goal page is neutral; a revoked device, a stopped agent and a goal "on hold" are red; an open ask is amber, an accepted ask violet, a done ask green, and a declined or withdrawn ask neutral

#### Scenario: Status pill colors

- **WHEN** a page shows the state of a change request, an alignment or an alignment requirement as a status pill
- **THEN** a pending or countered one, a requirement still waiting and a held one are orchid, an approved one or an approved requirement green, a launched one blue, a declined one red, and a withdrawn or superseded change request a neutral dashed pill

## Open questions

- Should a person be able to propose reopening an achieved or dropped goal? The server refuses change requests on
  such goals (409 `goal_not_active`), so this spec offers **Propose a change** only on active goals.
- Should the account page also let a person unlink a provider? The owner's decision names only linking, so this
  spec offers no unlink.
- Who should the requester's Home and card name as able to launch (or decide on) a request when someone in the launch
  set can't see a dependency it adds? Today "Waiting on …" and "Can launch: …" list the whole set (only that person's
  own views leave them out), so the requester may be told it waits on someone the server will always refuse. Leaving
  that person out would tell the requester, who can see the dependency and the people, exactly who can't see it, which
  "Nobody approves or launches a dependency they can't see" forbids; an unnamed "someone who can see every goal it
  depends on" says the same thing whenever the set is small. No safe wording is chosen yet, so the full set stays.

### Requirement: File names on Agents

For the person's own shared session, when the server has released file names, Agents SHALL offer **Share file names**,
state in a question what is sent and who can see it, and turn names on for that session only. A session whose names
are on SHALL offer **Stop sharing file names**, whatever the server has released.

#### Scenario: Turning on what the CLI asked for

- **WHEN** a person opens the page `align data-sharing results on` printed and presses **Turn on**, then opens Agents, presses **Share file names** and the same button in the question (`scripts/test-v2.mjs` "ui (Chrome, LIM-2529): ...")
- **THEN** opening the pages changed nothing, derived findings are on for that device only, and names are on for that session only

### Requirement: Shared text on Agents

Agents SHALL link to **Shared text**, which shows the pieces of a session (excerpts) shared by or with the signed-in person.
Each item SHALL show who shared it, its purpose, and when it expires. Opening the item shows the exact text as
plain text. Only the sharer sees the revoke action. The workspace sharing controls allow an owner to forbid new
excerpts and model checks without allowing either on any device. If opening or removing an excerpt from a stale
list returns 404, the page SHALL remove the listing and any open text for that item, refresh the list and explain
that access ended.

#### Scenario: Read and revoke on a phone

- **WHEN** a named reader opens an excerpt with long text at 390 pixels and the sharer revokes their copy
- **THEN** the text wraps within the page, the reader has no revoke action, and new reads after revocation cannot
  return the excerpt. If the reader tries to open it from a stale list, the page removes the item and says access ended

## Sources

- `proxy.ts`
- `app/page.tsx`
- `app/_landing/northstar-demo.tsx`
- `app/_landing/about.tsx`
- `app/_landing/share.ts`
- `next.config.ts`
- `app/layout.tsx`
- `app/error.tsx`
- `app/global-error.tsx`
- `app/app/_ui/server.ts`
- `app/app/_ui/kit.tsx`
- `app/app/_ui/action-status.tsx`
- `app/app/_ui/wish.ts`
- `app/app/_ui/confirm.tsx`
- `app/app/_ui/workspace-subnav.tsx`
- `app/app/_ui/menu-counts.ts`
- `app/api/v2/workspaces/[ws]/menu/route.ts`
- `app/app/_ui/passkey.ts`
- `app/app/_ui/types.ts`
- `app/app/_ui/goalform.tsx`
- `app/app/_ui/limits.tsx`
- `app/app/_ui/changes.tsx`
- `app/app/_ui/crparts.tsx`
- `app/app/_ui/decide.tsx`
- `lib/v2/launch-words.ts`
- `lib/v2/change-words.mts`
- `lib/v2/plural.mts`
- `lib/v2/money.mts`
- `app/app/_ui/missing.tsx`
- `app/app/_ui/value.tsx`
- `lib/v2/value-core.mts`
- `lib/paste-lines.ts`
- `app/app/_ui/words.ts`
- `app/app/_ui/error-notice.tsx`
- `app/app/page.tsx`
- `app/app/view.tsx`
- `app/app/sign-in/page.tsx`
- `app/app/sign-in/view.tsx`
- `app/app/request-access/page.tsx`
- `app/app/request-access/view.tsx`
- `app/app/_ui/turnstile.tsx`
- `app/privacy/page.tsx`
- `app/trust/page.tsx`
- `app/_trust/doc.tsx`
- `lib/trust/markdown.mts`
- `lib/trust/docs.ts`
- `lib/trust/entity.ts`
- `docs/trust/privacy-policy.md`
- `docs/trust/security-overview.md`
- `docs/trust/subprocessors.md`
- `docs/trust/dpa.md`
- `docs/trust/questionnaire.md`
- `app/app/account/page.tsx`
- `app/app/device/page.tsx`
- `app/app/account/view.tsx`
- `app/app/device/view.tsx`
- `app/app/devices/view.tsx`
- `app/app/invite/[token]/page.tsx`
- `app/app/invite/[token]/view.tsx`
- `app/app/w/[ws]/view.tsx`
- `app/app/w/[ws]/first-run.tsx`
- `lib/mcp/read-tools.ts`
- `app/app/w/[ws]/goals/view.tsx`
- `app/api/v2/workspaces/[ws]/home/route.ts`
- `lib/v2/home.ts`
- `lib/v2/home-core.mts`
- `app/app/w/[ws]/goals/[goal]/view.tsx`
- `app/app/w/[ws]/people/view.tsx`
- `app/app/w/[ws]/sessions/view.tsx`
- `app/app/w/[ws]/sessions/agent-row.tsx`
- `lib/v2/agents.ts`
- `lib/v2/hold-words.mts`
- `app/app/w/[ws]/alignments/view.tsx`
- `app/app/w/[ws]/requests/view.tsx`
- `app/app/w/[ws]/asks/page.tsx`
- `app/app/w/[ws]/asks/view.tsx`
- `app/app/_ui/activity.tsx`
- `app/app/_ui/evidence.tsx`
- `app/app/_ui/requests.tsx`
- `app/app/w/[ws]/spend/view.tsx`
- `app/app/w/[ws]/spend/allocation.tsx`
- `app/app/w/[ws]/spend/budgets.tsx`
- `app/app/w/[ws]/spend/export.tsx`
- `app/app/_ui/reallocations.tsx`
- `app/app/w/[ws]/apps/view.tsx`
- `app/oauth/authorize/page.tsx`
- `app/oauth/authorize/AuthorizeForm.tsx`
- `app/api/oauth/approve/route.ts`
- `lib/oauth/clients.ts`
- `lib/oauth/limits.ts`
- `lib/oauth/server.ts`
- `lib/v2/auth.ts`
- `lib/v2/config.ts`
- `lib/v2/changes.ts`
- `lib/v2/mail.ts`


- `app/app/w/[ws]/spend/budgets.tsx`
- `app/app/_ui/home/needs.ts`
- `app/app/_ui/home/since.tsx`
- `app/app/_ui/home/needs-list.tsx`
- `scripts/test-budgets.mjs`

### Requirement: Consistent limit changes and sharing disclosures

Both approval views SHALL show before and after values for a changed path anchor, crossing example or safe
example. The change and counter forms SHALL submit a change to any one of these fields without also editing
the limit statement. Trust and Privacy SHALL state the same metadata default, recipients, independent settings
and retention periods. Retention rows SHALL use readable labels.

#### Scenario: An example is the only change

- **WHEN** a person corrects only an example and an approver opens the same request on its goal and in Requests
- **THEN** both views show the actual example change and are usable on a 390 pixel wide screen
