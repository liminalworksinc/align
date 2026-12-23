// The Mission Control page's own script at run time (ui/web-popover.ts POPOVER_SCRIPT, PLAN PR 6 task 9). The script
// runs in node:vm with a small DOM, a scripted fetch and a fake clock; no browser and no align-d. These cases pin what
// the served bytes alone cannot show: the launch code traded once for the token, the token on every request, the 2 s
// poll and its backoff to 30 s, a 401 or a listener that is gone ending the page with the align open sentence, the
// relax hint for each confirmation mode, the call button on Windows, following a Touch ID approval, a poll that
// changes only generated_at leaving every node (and the focus) in place, what the list shows and says it leaves out,
// where notes and results appear and where the focus goes, and a fresh link pasted into the same tab.
// Every mission, action, code and token in this file is SYNTHETIC.
import "./mc-support/no-network.ts";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import type { UiStateV1 } from "../../src/supervision/ui/state.ts";
import { POPOVER_SCRIPT } from "../../src/supervision/ui/web-popover.ts";

const CODE = "0123456789abcdef0123456789abcdef";
const TOKEN = "synthetic-ui-token-0000000000000000";
const MISSION = "ms_00000000000000a1";
const ACTION = "ea_0123456789ab";
const CONFIRM = "cf_0123456789abcdef";
const T0 = Date.UTC(2026, 11, 1, 15, 0, 0);
const RELINK_TEXT = "This page is no longer connected to Align. Run align open in your terminal for a new link.";
const LOST_TEXT = "This page lost its connection to Align. If the background service restarted or Mission Control was closed, run align open in your terminal for a new link.";
const TROUBLE_TEXT = "Align's background service did not answer. Trying again.";

// ---- A small DOM --------------------------------------------------------------------------------------------------

class FakeNode {
  readonly tagName: string;
  className = "";
  type = "";
  tabIndex = 0;
  parent: FakeNode | null = null;
  children: FakeNode[] = [];
  private own = "";
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, ((e: unknown) => unknown)[]>();
  readonly doc: FakeDocument;
  constructor(doc: FakeDocument, tag: string) {
    this.doc = doc;
    this.tagName = tag.toUpperCase();
  }
  get parentNode(): FakeNode | null {
    return this.parent;
  }
  get childNodes(): FakeNode[] {
    return this.children;
  }
  get textContent(): string {
    return this.children.length ? this.children.map((c) => c.textContent).join("") : this.own;
  }
  set textContent(v: string) {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.own = String(v);
  }
  appendChild(c: FakeNode): FakeNode {
    if (c.parent) c.parent.children = c.parent.children.filter((x) => x !== c);
    c.parent = this;
    this.children.push(c);
    return c;
  }
  replaceChildren(...cs: FakeNode[]): void {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.own = "";
    for (const c of cs) this.appendChild(c);
  }
  setAttribute(k: string, v: unknown): void {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  addEventListener(type: string, fn: (e: unknown) => unknown): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  contains(n: FakeNode | null): boolean {
    for (let x = n; x; x = x.parent) if (x === this) return true;
    return false;
  }
  focus(): void {
    this.doc.focused = this;
  }
  click(): void {
    assert.ok(this.doc.body.contains(this), "a click lands only on a node that is on the page");
    for (const fn of this.listeners.get("click") ?? []) fn({ type: "click" });
  }
  /** This node and every node under it, in document order. */
  all(): FakeNode[] {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
}

class FakeDocument {
  focused: FakeNode | null = null;
  readonly body = new FakeNode(this, "body");
  readonly app = new FakeNode(this, "main");
  readonly live = new FakeNode(this, "p");
  constructor() {
    this.body.appendChild(this.app);
    this.body.appendChild(this.live);
  }
  createElement(tag: string): FakeNode {
    return new FakeNode(this, tag);
  }
  getElementById(id: string): FakeNode | null {
    return id === "app" ? this.app : id === "live" ? this.live : null;
  }
  /** As in a browser: a focused node that left the page gives the focus back to the body. */
  get activeElement(): FakeNode {
    return this.focused && this.body.contains(this.focused) ? this.focused : this.body;
  }
}

// ---- A fake clock, a scripted fetch and the page ------------------------------------------------------------------

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

class FakeTimers {
  now = 0;
  private seq = 0;
  readonly due = new Map<number, { at: number; ms: number; fn: () => void }>();
  setTimeout = (fn: () => void, ms?: number): number => {
    const id = ++this.seq;
    this.due.set(id, { at: this.now + (ms ?? 0), ms: ms ?? 0, fn });
    return id;
  };
  clearTimeout = (id: number): void => {
    this.due.delete(id);
  };
  /** The delays of the timers still waiting, shortest first. */
  waiting(): number[] {
    return [...this.due.values()].map((t) => t.ms).sort((a, b) => a - b);
  }
  /** Run every timer due within `ms`, in time order, letting the page's promises settle after each. */
  async advance(ms: number): Promise<void> {
    const until = this.now + ms;
    for (;;) {
      await flush();
      const next = [...this.due.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      this.due.delete(next[0]);
      this.now = next[1].at;
      next[1].fn();
    }
    this.now = until;
    await flush();
  }
}

type Answer = { status: number; body?: unknown } | "network";
interface Call { method: string; path: string; token: string | null; body: unknown }

interface Page {
  doc: FakeDocument;
  timers: FakeTimers;
  calls: Call[];
  replaced: string[];
  /** What the next request to a path gets; a list answers in order and repeats its last entry. */
  answers: Map<string, Answer | Answer[]>;
  text(): string;
  /** A link pasted into the address of this tab: only the part after # changes, so the page is not loaded again. */
  paste(hash: string): Promise<void>;
  buttons(label?: string): FakeNode[];
  button(label: string): FakeNode;
  meta(): FakeNode;
}

function sampleState(over: Partial<UiStateV1> = {}, host: Partial<UiStateV1["host"]> = {}): UiStateV1 {
  return {
    v: 1,
    generated_at: T0,
    offline: false,
    host: { platform: "darwin", confirm: "terminal", version: "0.0.0-synthetic", service: { guardrails: true, steering: true, wake: true }, ...host },
    warnings: [],
    badge: { needs_call: 1, high: 0 },
    more_needs_call: 0,
    fleet: { on_a_call: false, since: null, paused_by_call: 0 },
    needs_call: [{
      kind: "send_approval", id: ACTION, mission_id: MISSION, mission_title: "relay-refactor", title: "Approval needed: Email send",
      detail: "To: pat@example.test. Subject: synthetic weekly note", boundary: "a boundary: send", at: T0 - 60_000, expires_at: T0 + 24 * 3_600_000,
      send: { to: "pat@example.test", subject: "synthetic weekly note", text: "All relays are up.\nNothing is late.", note: null },
      actions: [
        { id: "approve", label: "Approve", relaxing: true, command: `align approve-action ${ACTION}` },
        { id: "deny", label: "Deny", relaxing: false, command: `align deny-action ${ACTION}` },
      ],
    }],
    missions: [{
      id: MISSION, title: "relay-refactor", task: null, goals: [], repo: "~/synthetic/relay", branch: "main", status: "active", now: { word: "working", at: T0 - 60_000 },
      harnesses: [{ harness: "claude-code", label: "Claude Code", model: null, live: true }],
      verification: { state: "check_passed", check: "npm test", at: T0 - 60_000, passed: true, tally: null }, pr: null,
      spend_today_usd: 1.5, unpriced_today: false, mode: null, pass_until: null, live_sessions: 1, paused_sessions: 0, paused: [], log_only: null, attention: [],
      actions: [
        { id: "handoff", label: "Handoff notes", relaxing: false, command: null },
        { id: "pass", label: "Mission Pass for 24 hours", relaxing: true, command: `align mission pass ${MISSION} 24h` },
        { id: "pause", label: "Pause mission", relaxing: false, command: null },
      ],
    }],
    more_missions: 0,
    receipts: [],
    resources: null,
    first_steps: [],
    plan_url: null,
    ...over,
  };
}

/** Start the page script with the launch code in the address, as the launch file leaves it. */
async function startPage(o: { hash?: string; answers?: [string, Answer | Answer[]][] } = {}): Promise<Page> {
  const doc = new FakeDocument();
  const timers = new FakeTimers();
  const calls: Call[] = [];
  const replaced: string[] = [];
  const answers = new Map<string, Answer | Answer[]>([
    ["POST /ui/session", { status: 200, body: { token: TOKEN } }],
    ["GET /ui/state", { status: 200, body: sampleState() }],
    ...(o.answers ?? []),
  ]);
  const location = { hash: o.hash ?? `#c=${CODE}` };
  const onHash: (() => unknown)[] = [];
  const fetch = async (p: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    calls.push({ method: init.method, path: p, token: init.headers["x-align-ui-token"] ?? null, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const key = `${init.method} ${p}`;
    const a = answers.get(key);
    const answer: Answer = Array.isArray(a) ? (a.length > 1 ? a.shift()! : a[0]) : a ?? { status: 404, body: { error: "not found" } };
    if (answer === "network") throw new TypeError("Failed to fetch");
    const body = structuredClone(answer.body ?? {});
    return { status: answer.status, json: async () => body };
  };
  const ctx = vm.createContext({
    document: doc,
    location,
    history: { replaceState: (_s: unknown, _t: unknown, url: string) => { replaced.push(url); location.hash = ""; } },
    navigator: { clipboard: { writeText: async () => undefined } },
    fetch,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    window: { addEventListener: (type: string, fn: () => unknown) => void (type === "hashchange" && onHash.push(fn)) },
  });
  vm.runInContext(POPOVER_SCRIPT, ctx);
  await flush();
  const buttons = (label?: string) => doc.app.all().filter((n) => n.tagName === "BUTTON" && (label === undefined || n.textContent === label));
  return {
    doc, timers, calls, replaced, answers,
    text: () => doc.app.textContent,
    async paste(hash: string) {
      location.hash = hash;
      for (const fn of onHash) fn();
      await flush();
    },
    buttons,
    button(label: string) {
      const b = buttons(label);
      assert.equal(b.length, 1, `one "${label}" button`);
      return b[0];
    },
    meta() {
      const m = doc.app.all().find((n) => n.className === "meta");
      assert.ok(m, "the Updated line is shown");
      return m;
    },
  };
}

const polls = (p: Page) => p.calls.filter((c) => c.method === "GET" && c.path === "/ui/state").length;

// ---- Cases --------------------------------------------------------------------------------------------------------

test("the page trades the launch code once for the token, sends the token on every request, and asks /ui/state every 2 s", async () => {
  const p = await startPage();
  assert.deepEqual(p.replaced, ["/ui"], "the code leaves the address at once");
  assert.deepEqual(p.calls[0], { method: "POST", path: "/ui/session", token: null, body: { code: CODE } });
  assert.deepEqual(p.calls[1], { method: "GET", path: "/ui/state", token: TOKEN, body: undefined });
  assert.equal(p.calls.filter((c) => c.path === "/ui/session").length, 1);
  assert.deepEqual(p.timers.waiting(), [2000]);
  await p.timers.advance(2000);
  await p.timers.advance(2000);
  assert.equal(polls(p), 3);
  assert.ok(p.calls.slice(1).every((c) => c.token === TOKEN));
  assert.match(p.text(), /relay-refactor/);
});

test("a page with no code, or a code align-d refuses, ends with the align open sentence and asks for nothing else", async () => {
  const none = await startPage({ hash: "" });
  assert.deepEqual(none.calls, []);
  assert.match(none.text(), /This page needs a fresh link\. Run align open in your terminal\./);
  const used = await startPage({ answers: [["POST /ui/session", { status: 401, body: { error: "not signed in" } }]] });
  assert.equal(used.calls.length, 1);
  assert.match(used.text(), /This link was already used or has expired\. Run align open in your terminal for a new one\./);
  assert.deepEqual(used.timers.waiting(), []);
});

test("after a failure the wait doubles up to 30 s, and one good answer brings it back to 2 s; an error status keeps trying", async () => {
  const p = await startPage();
  p.answers.set("GET /ui/state", { status: 500, body: { error: "internal error" } });
  const seen: number[] = [];
  for (let i = 0; i < 6; i++) {
    const [wait] = p.timers.waiting();
    await p.timers.advance(wait);
    seen.push(p.timers.waiting()[0]);
  }
  assert.deepEqual(seen, [4000, 8000, 16000, 30000, 30000, 30000]);
  assert.match(p.text(), new RegExp(TROUBLE_TEXT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(p.doc.live.textContent, TROUBLE_TEXT);
  p.answers.set("GET /ui/state", { status: 200, body: sampleState() });
  await p.timers.advance(30000);
  assert.deepEqual(p.timers.waiting(), [2000]);
  assert.ok(!p.text().includes(TROUBLE_TEXT));
});

test("a 401 ends the page with the align open sentence and stops asking", async () => {
  const p = await startPage();
  p.answers.set("GET /ui/state", { status: 401, body: { error: "not signed in" } });
  await p.timers.advance(2000);
  assert.match(p.text(), /This page is no longer connected to Align\. Run align open in your terminal for a new link\./);
  assert.equal(p.doc.live.textContent, RELINK_TEXT);
  assert.deepEqual(p.timers.waiting(), []);
  const n = p.calls.length;
  await p.timers.advance(60_000);
  assert.equal(p.calls.length, n);
});

test("once the listener is gone (no answer, or align-d's 503 while it closes) three polls in a row, the page says to run align open and stops", async () => {
  // align open --stop, align-d's close and a restart all take the listener's port away for good.
  const p = await startPage();
  p.answers.set("GET /ui/state", ["network", "network"]);
  await p.timers.advance(2000);
  await p.timers.advance(4000);
  assert.match(p.text(), /did not answer\. Trying again\./, "a short gap is retried");
  assert.ok(!p.text().includes("run align open"));
  p.answers.set("GET /ui/state", { status: 503, body: { error: "Supervisor is stopping." } });
  await p.timers.advance(8000);
  assert.ok(p.text().includes(LOST_TEXT), p.text());
  assert.equal(p.doc.live.textContent, LOST_TEXT);
  assert.deepEqual(p.timers.waiting(), [], "no more polls");
  assert.equal(polls(p), 4);

  // A good answer in between starts the count again.
  const q = await startPage();
  q.answers.set("GET /ui/state", ["network", "network", { status: 200, body: sampleState() }, "network", "network", { status: 200, body: sampleState() }]);
  for (const wait of [2000, 4000, 8000, 2000, 4000, 8000]) await q.timers.advance(wait);
  assert.ok(!q.text().includes(LOST_TEXT));
  assert.deepEqual(q.timers.waiting(), [2000]);
});

test("a poll whose state differs only in generated_at keeps every node, the focus and the live region; only the Updated line follows", async () => {
  const p = await startPage({ answers: [["GET /ui/state", { status: 200, body: sampleState({ generated_at: T0 }) }]] });
  const nodes = p.doc.app.all();
  const approve = p.button("Approve");
  approve.focus();
  const meta = p.meta();
  const before = meta.textContent;
  p.answers.set("GET /ui/state", { status: 200, body: sampleState({ generated_at: T0 + 5 * 60_000 }) });
  await p.timers.advance(2000);
  await p.timers.advance(2000);
  assert.equal(polls(p), 3);
  const after = p.doc.app.all();
  assert.equal(after.length, nodes.length);
  assert.ok(after.every((n, i) => n === nodes[i]), "the same nodes, not rebuilt");
  assert.equal(p.doc.activeElement, approve, "the focus stays on Approve");
  assert.equal(p.meta(), meta);
  assert.notEqual(meta.textContent, before, "the Updated line moved with generated_at");
  assert.equal(p.doc.live.textContent, "", "nothing was announced");

  // A real change redraws, and the focus goes back to the button with the same key.
  p.answers.set("GET /ui/state", { status: 200, body: sampleState({ generated_at: T0 + 6 * 60_000, more_missions: 2 }) });
  await p.timers.advance(2000);
  assert.match(p.text(), /2 more missions are not shown here\. See all of them in your terminal:align mission list/);
  assert.notEqual(p.button("Approve"), approve, "rebuilt");
  assert.equal(p.doc.activeElement, p.button("Approve"), "the focus is back on Approve");
});

test("the relax hint follows the confirmation mode: Touch ID text, the terminal command with Copy, or nothing", async () => {
  const touch = await startPage({ answers: [["GET /ui/state", { status: 200, body: sampleState({}, { confirm: "touch_id" }) }]] });
  assert.match(touch.text(), /Confirm with Touch ID on this Mac/);
  assert.ok(!touch.text().includes(`align approve-action ${ACTION}`), "no command to type in Touch ID mode");

  const term = await startPage();
  assert.match(term.text(), /Needs your approval key\. Run in your terminal:/);
  const codes = term.doc.app.all().filter((n) => n.tagName === "CODE").map((n) => n.textContent);
  assert.ok(codes.includes(`align approve-action ${ACTION}`) && codes.includes(`align mission pass ${MISSION} 24h`), codes.join(" | "));
  assert.equal(term.buttons("Copy").length, 2);

  const none = await startPage({ answers: [["GET /ui/state", { status: 200, body: sampleState({}, { confirm: "none", platform: "win32" }) }]] });
  assert.ok(!none.text().includes("Touch ID") && !none.text().includes("Needs your approval key"));
});

test("On a Call: no Start button on Windows while the call is off, End the call while it is on, and none offline", async () => {
  const mac = await startPage();
  assert.equal(mac.buttons("Start On a Call").length, 1);
  const win = await startPage({ answers: [["GET /ui/state", { status: 200, body: sampleState({}, { platform: "win32", confirm: "none" }) }]] });
  assert.equal(win.buttons("Start On a Call").length, 0);
  assert.match(win.text(), /On a Call: OFF/);
  const winOn = await startPage({
    answers: [["GET /ui/state", { status: 200, body: sampleState({ fleet: { on_a_call: true, since: T0, paused_by_call: 1 } }, { platform: "win32", confirm: "none" }) }]],
  });
  assert.equal(winOn.buttons("End the call").length, 1);
  const offline = await startPage({ answers: [["GET /ui/state", { status: 200, body: sampleState({ offline: true }) }]] });
  assert.equal(offline.buttons("Start On a Call").length + offline.buttons("End the call").length, 0);
});

test("a relaxing button: a 202 follows /ui/confirm/<id> until answered and then refreshes; a 409 shows the command with Copy", async () => {
  const p = await startPage({
    answers: [
      [`POST /ui/action/${ACTION}/decision`, { status: 202, body: { pending: CONFIRM } }],
      [`GET /ui/confirm/${CONFIRM}`, [{ status: 200, body: { status: "waiting" } }, { status: 200, body: { status: "approved", message: "Approved. The email was sent." } }]],
      [`POST /ui/mission/${MISSION}/pass`, { status: 409, body: { error: "person_confirmation_needed", message: "Needs your approval key.", command: `align mission pass ${MISSION} 24h` } }],
    ],
  });
  p.button("Approve").click();
  await flush();
  assert.deepEqual(p.calls.find((c) => c.method === "POST" && c.path.startsWith("/ui/action/")), { method: "POST", path: `/ui/action/${ACTION}/decision`, token: TOKEN, body: { decision: "approve" } });
  assert.match(p.text(), /Confirm with Touch ID on this Mac\./);
  assert.equal(p.calls.filter((c) => c.path === `/ui/confirm/${CONFIRM}`).length, 1, "asked once right away: still waiting");
  await p.timers.advance(1000);
  assert.equal(p.calls.filter((c) => c.path === `/ui/confirm/${CONFIRM}`).length, 2);
  assert.match(p.text(), /Approved\. The email was sent\./);
  assert.equal(p.doc.live.textContent, "Approved. The email was sent.");
  const n = polls(p);
  await p.timers.advance(150);
  assert.equal(polls(p), n + 1, "the page asks for the new state right away");

  p.button("Mission Pass for 24 hours").click();
  await flush();
  assert.deepEqual(p.calls.at(-1)?.body, { hours: 24 });
  assert.match(p.text(), /Needs your approval key\./);
  const note = p.doc.app.all().find((x) => x.className === "note" && x.textContent.startsWith("Needs your approval key."));
  assert.ok(note && note.all().some((x) => x.tagName === "CODE" && x.textContent === `align mission pass ${MISSION} 24h`));
  assert.ok(note.all().some((x) => x.tagName === "BUTTON" && x.textContent === "Copy"));
});

// ---- What needs the person ------------------------------------------------------------------------------------------

type Row = UiStateV1["needs_call"][number];
const row = (kind: Row["kind"], n: number, over: Partial<Row> = {}): Row => ({
  kind, id: kind === "alert" ? `nt_${String(n).padStart(16, "0")}` : `esc_${String(n).padStart(16, "0")}`, mission_id: null, mission_title: null, title: `${kind} ${n}`,
  detail: `detail ${n}`, boundary: null, at: T0 - n * 60_000, expires_at: null, actions: kind === "alert" ? [{ id: "dismiss", label: "Dismiss", relaxing: false, command: null }] : [], ...over,
});
const listed = (rows: Row[], over: Partial<UiStateV1> = {}): [string, Answer] => ["GET /ui/state", {
  status: 200, body: sampleState({ needs_call: rows, badge: { needs_call: rows.filter((r) => r.kind === "question").length, high: rows.filter((r) => r.kind === "alert").length }, missions: [], ...over }),
}];
const titles = (p: Page) => p.doc.app.all().filter((n) => n.tagName === "H3").map((n) => n.textContent);
const heading = (p: Page) => p.doc.app.all().find((n) => n.tagName === "H2")!.textContent;

test("the list shows its first 10 rows, its heading says how many are left out, and one button shows them", async () => {
  const rows = [...[1, 2, 3].map((n) => row("question", n)), ...Array.from({ length: 12 }, (_, i) => row("alert", i + 1))];
  const p = await startPage({ answers: [listed(rows)] });
  assert.equal(heading(p), "Needs your call (3), 12 alerts, 5 more not shown");
  assert.deepEqual(titles(p), rows.slice(0, 10).map((r) => r.title));
  p.button("Show 5 more").click();
  assert.equal(heading(p), "Needs your call (3), 12 alerts");
  assert.deepEqual(titles(p), rows.map((r) => r.title));
  assert.equal(p.doc.activeElement.textContent, rows[10].title, "the focus is on the first row that was added");

  // Rows the state itself had no room for: said, with where they will show up.
  const many = await startPage({ answers: [listed(rows, { more_needs_call: 7 })] });
  assert.equal(heading(many), "Needs your call (3), 12 alerts, 12 more not shown");
  many.button("Show 5 more").click();
  assert.equal(heading(many), "Needs your call (3), 12 alerts, 7 more not shown");
  assert.match(many.text(), /7 more rows are not on this page\. They show up here as you deal with these\./);
});

test("every open question is shown at once, also when there are more than 10", async () => {
  const rows = [...Array.from({ length: 13 }, (_, i) => row("question", i + 1)), row("alert", 1)];
  const p = await startPage({ answers: [listed(rows)] });
  assert.deepEqual(titles(p), rows.slice(0, 13).map((r) => r.title));
  assert.equal(p.buttons("Show 1 more").length, 1);
});

test("Dismiss takes an alert off the list: the row goes, the answer stays readable, and the focus is on the next row", async () => {
  const rows = [row("question", 1), row("alert", 1, { folded: 2 }), row("alert", 2)];
  const p = await startPage({ answers: [listed(rows), ["POST /ui/dismiss", { status: 200, body: { summary: "Dismissed." } }]] });
  assert.match(p.text(), /The newest of 3 alerts about it\./);
  const first = p.buttons("Dismiss")[0];
  first.focus();
  p.answers.set(...listed([rows[0], rows[2]]));
  first.click();
  await flush();
  assert.deepEqual(p.calls.find((c) => c.path === "/ui/dismiss"), { method: "POST", path: "/ui/dismiss", token: TOKEN, body: { kind: "alert", id: rows[1].id } });
  await p.timers.advance(150);
  assert.deepEqual(titles(p), ["question 1", "alert 2"]);
  assert.equal(p.doc.activeElement.textContent, "alert 2");
  assert.match(p.text(), /Needs your call \(1\), 1 alertDismissed\./, "said where the row was, not lost with it");
  await p.timers.advance(60_000);
  assert.ok(!p.text().includes("Dismissed."), "and gone after a minute");
});

test("a question left for days says so, and can be dismissed", async () => {
  const old = row("question", 9, { quiet: true, at: T0 - 4 * 86_400_000, actions: [{ id: "dismiss", label: "Dismiss", relaxing: false, command: null }] });
  const p = await startPage({ answers: [listed([old], { badge: { needs_call: 0, high: 0 } }), ["POST /ui/dismiss", { status: 200, body: { summary: "Dismissed." } }]] });
  assert.match(p.text(), /Asked 4 days ago\. Its session has done nothing since\./);
  p.button("Dismiss").click();
  await flush();
  assert.deepEqual(p.calls.find((c) => c.path === "/ui/dismiss")?.body, { kind: "question", id: old.id });
});

test("a held send's card shows the whole target, the subject, the text, and the day and time it ends", async () => {
  const state = sampleState();
  state.needs_call[0].folded = 1;
  const p = await startPage({ answers: [["GET /ui/state", { status: 200, body: state }]] });
  const facts = p.doc.app.all().find((n) => n.tagName === "DL")!;
  assert.deepEqual(facts.children.map((n) => n.textContent), ["To", "pat@example.test", "Subject", "synthetic weekly note", "What it sends", "All relays are up.\nNothing is late."]);
  assert.match(p.text(), /Held by a boundary: send/);
  assert.doesNotMatch(p.text(), /Held by Held by/);
  const ends = new Date(T0 + 24 * 3_600_000);
  assert.ok(p.text().includes(`Waits until ${ends.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })}, ${ends.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`), p.text());
  assert.match(p.text(), /Takes the place of 1 earlier attempt\. See all of them in your terminal:align sent --pending/);
});

// ---- Missions -------------------------------------------------------------------------------------------------------

test("handoff notes open under the card whose button was pressed and take the focus; closing gives it back", async () => {
  const state = sampleState();
  state.missions.push({ ...structuredClone(state.missions[0]), id: "ms_00000000000000b2", title: "relay-second" });
  const p = await startPage({ answers: [["GET /ui/state", { status: 200, body: state }], ["GET /ui/mission/ms_00000000000000b2/handoff", { status: 200, body: { md: "Synthetic notes." } }]] });
  const open = p.buttons("Handoff notes")[1];
  open.focus();
  open.click();
  assert.equal(p.doc.activeElement.textContent, "Handoff notes: relay-second", "at once, while the notes load");
  await flush();
  assert.equal(p.doc.activeElement.textContent, "Handoff notes: relay-second");
  const card = p.doc.app.all().find((n) => n.className === "card" && n.textContent.startsWith("relay-second"))!;
  assert.match(card.textContent, /Handoff notes: relay-secondSynthetic notes\./, "inside its own card");
  assert.ok(card.contains(p.doc.activeElement));
  p.button("Close notes").click();
  assert.ok(!p.text().includes("Synthetic notes."));
  assert.equal(p.doc.activeElement, p.buttons("Handoff notes")[1]);
});

test("a paused mission offers Resume, says where and when it was paused, and names the command for a pause Resume leaves alone", async () => {
  const state = sampleState();
  const control = "align supervise control '{}'";
  Object.assign(state.missions[0], {
    now: { word: "paused", at: T0 - 3_600_000 }, live_sessions: 0, paused_sessions: 2,
    paused: [
      { session: "ses_1", harness: "Claude Code", paused_by_label: "paused on the Mission Control page", at: T0 - 3_600_000, resume: null },
      { session: "ses_2", harness: "Codex", paused_by_label: "paused by Align: task budget", at: T0 - 7_200_000, resume: control },
    ],
    actions: [{ id: "resume", label: "Resume mission", relaxing: false, command: null }],
  });
  const p = await startPage({ answers: [["GET /ui/state", { status: 200, body: state }], [`POST /ui/mission/${MISSION}/resume`, { status: 200, body: { summary: "Resumed 1 session." } }]] });
  const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  assert.ok(p.text().includes(`Paused since ${clock(T0 - 3_600_000)}`), p.text());
  assert.ok(p.text().includes(`Claude Code session ses_1: paused on the Mission Control page at ${clock(T0 - 3_600_000)}`));
  assert.ok(p.text().includes(`paused by Align: task budget at ${clock(T0 - 7_200_000)}. To let it go on, run in your terminal:${control}`));
  p.button("Resume mission").click();
  await flush();
  assert.deepEqual(p.calls.find((c) => c.path.endsWith("/resume")), { method: "POST", path: `/ui/mission/${MISSION}/resume`, token: TOKEN, body: {} });
  assert.match(p.text(), /Resumed 1 session\./);
});

test("Pause and Resume by keyboard: the focus goes to the button that takes the place of the one pressed, else to the mission's card", async () => {
  const button = (id: string, label: string) => ({ id, label, relaxing: false, command: null });
  const [notes, pause, resume] = [button("handoff", "Handoff notes"), button("pause", "Pause mission"), button("resume", "Resume mission")];
  const state = (actions: unknown[]) => {
    const s = sampleState({ needs_call: [] });
    s.missions.push({ ...structuredClone(s.missions[0]), id: "ms_00000000000000b2", title: "relay-second", actions: actions as UiStateV1["missions"][number]["actions"] });
    return { status: 200, body: s };
  };
  const route = "/ui/mission/ms_00000000000000b2";
  const p = await startPage({ answers: [["GET /ui/state", state([notes, pause])], [`POST ${route}/pause`, { status: 200, body: { summary: "Paused." } }], [`POST ${route}/resume`, { status: 200, body: { summary: "Resumed." } }]] });
  const press = async (label: string, after: unknown[]) => {
    const b = p.buttons(label).at(-1)!;
    b.focus();
    p.answers.set("GET /ui/state", state(after));
    b.click();
    await flush();
    await p.timers.advance(150);
    return p.doc.activeElement;
  };
  const second = (label: string) => p.buttons(label).at(-1);
  assert.equal(await press("Pause mission", [notes, resume]), second("Resume mission"));
  assert.equal(await press("Resume mission", [notes, pause]), second("Pause mission"));
  // Nothing of it runs any more: neither button is there, and the card itself has the focus.
  const card = await press("Pause mission", [notes]);
  assert.deepEqual([card.tagName, card.textContent], ["H3", "relay-second"]);
});

test("a mission Align only reads the log of has no Pause button and says why; a session a pause does not stop is not called paused", async () => {
  const state = sampleState();
  const why = "Align's hooks do not run in its session, so Align only reads its log and cannot pause it. The hooks run in a session started after `align install`; Codex asks you to trust them first.";
  Object.assign(state.missions[0], {
    now: { word: "working", at: T0 }, live_sessions: 3, paused_sessions: 1, log_only: why, actions: [],
    paused: [{ session: "ses_1", harness: "Codex", paused_by_label: "paused with align fleet pause-all", at: T0 - 3_600_000, resume: null, note: "Align only reads its log, so the pause does not stop it" }],
  });
  const p = await startPage({ answers: [["GET /ui/state", { status: 200, body: state }]] });
  assert.equal(p.buttons("Pause mission").length, 0);
  assert.ok(p.text().includes(why.replaceAll("`", "")), p.text());
  assert.ok(p.doc.app.all().some((n) => n.tagName === "CODE" && n.textContent === "align install"));
  assert.match(p.text(), /Codex session ses_1: paused with align fleet pause-all at [^.]+\. Align only reads its log, so the pause does not stop it/);
  assert.match(p.text(), /Working/);
  assert.match(p.text(), /3 sessions in the last 24 hours, 1 session paused/);
});

test("each mission says what is known of it, and the time in it follows the clock without a redraw", async () => {
  const state = sampleState();
  const at = (word: string, ms: number | null, verification: Partial<UiStateV1["missions"][number]["verification"]>) => ({
    ...structuredClone(state.missions[0]), id: `ms_${String(state.missions.length).padStart(16, "0")}`, title: `is-${word}`, now: { word, at: ms }, live_sessions: 1, actions: [],
    verification: { state: "idle", check: null, at: null, tally: null, ...verification },
  });
  const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  state.missions = [
    at("stopped", T0 - 12 * 60_000, { check: "npm test", passed: true, at: T0 - 15 * 60_000 }),
    at("waiting", T0 - 60 * 60_000, { state: "unverified" }),
    at("limit", T0 + 60 * 60_000, { state: "unverified", check: "npm test", passed: true, at: T0 - 15 * 60_000 }),
    at("quiet", T0 - 14 * 60_000, { state: "stuck_loop", loop: "6 edits to src/a.ts within 15m with no passing test" }),
    at("working", T0, { state: "failing", check: "npm test", passed: false, at: T0 - 15 * 60_000 }),
    at("working", T0, { state: "unverified", no_result: "npm test" }),
    at("working", T0, { no_result: "npm test" }),
    at("working", T0, { state: "unverified", no_result: "npm test", no_result_why: "no_tests", beside: "prettier passed (formatting only)", checkouts: "1 not checked, 1 with checks passed" }),
  ] as UiStateV1["missions"];
  const p = await startPage({ answers: [["GET /ui/state", { status: 200, body: state }]] });
  const cards = () => p.doc.app.all().filter((n) => n.className === "card" && n.textContent.startsWith("is-")).map((n) => n.textContent);
  const ran = clock(T0 - 15 * 60_000);
  for (const [i, words] of ([
    ["Stopped 12 min ago", `npm test passed at ${ran}`],
    [`Waiting for you since ${clock(T0 - 60 * 60_000)}`, "Changed, and no check has passed since"],
    [`Usage limit until ${clock(T0 + 60 * 60_000)}`, `Changed since npm test passed at ${ran}`],
    ["No activity for 14 min", "Keeps repeating: 6 edits to src/a.ts within 15m with no passing test"],
    ["Working", `npm test failed at ${ran}`],
    ["Working", "Changed, and no check has passed since. No result yet: npm test"],
    ["Working", "No result yet: npm test"],
    ["Working", "Changed, and no check has passed since. npm test ran no tests. Does not count: prettier passed (formatting only). Checkouts: 1 not checked, 1 with checks passed"],
  ] as const).entries()) for (const w of words) assert.ok(cards()[i].includes(w), `${w} in ${cards()[i]}`);
  assert.doesNotMatch(p.text(), /Active(?! )|\blive\b/);
  assert.doesNotMatch(p.text(), /no check ran|No check in/);
  const nodes = p.doc.app.all();
  p.answers.set("GET /ui/state", { status: 200, body: { ...state, generated_at: T0 + 60_000 } });
  await p.timers.advance(2000);
  assert.ok(cards()[0].includes("Stopped 13 min ago"), cards()[0]);
  assert.ok(p.doc.app.all().every((n, i) => n === nodes[i]), "the same nodes");
});

test("Approve is the button that stands out; a Mission Pass never does", async () => {
  const p = await startPage();
  assert.equal(p.button("Approve").className, "relax");
  assert.equal(p.button("Mission Pass for 24 hours").className, "");
});

test("no agents yet: the page says what to do next, and does not say that nothing is waiting", async () => {
  const state = sampleState({
    needs_call: [], missions: [], badge: { needs_call: 0, high: 0 },
    first_steps: [
      { text: "Install Align's hooks in Claude Code.", command: "align install" },
      { text: "Start Claude Code in a git repository and give it a task.", command: null },
      { text: "To give your agents your team's plan, open the web app and sign this computer in.", command: "align start" },
    ],
  });
  const p = await startPage({ answers: [["GET /ui/state", { status: 200, body: state }]] });
  const items = p.doc.app.all().filter((n) => n.tagName === "LI").map((n) => n.textContent);
  assert.equal(items.length, 3);
  assert.match(items[0], /^Install Align's hooks in Claude Code\..*align install/);
  assert.match(items[2], /align start/);
  assert.match(p.text(), /No agents yet/);
  assert.doesNotMatch(p.text(), /Nothing is waiting for you|No open missions/);
  // The first agent shows: the steps go and the usual page is back.
  p.answers.set("GET /ui/state", { status: 200, body: sampleState({ needs_call: [] }) });
  await p.timers.advance(2000);
  assert.doesNotMatch(p.text(), /No agents yet/);
  assert.match(p.text(), /Nothing is waiting for you/);
});

test("the team's plan and a shared session's goal are links to the paired server; any other address is plain text", async () => {
  const state = sampleState({ plan_url: "https://align.example.test/app/w/ws_1" });
  const goal = { title: "Ship the synthetic checkout", version: 3, newer: 4, url: "https://align.example.test/app/w/ws_1/goals/gl_1" };
  state.missions[0].goals = [goal, { ...goal, title: "Second goal", version: 1, newer: null, url: "javascript:alert(1)" }];
  const p = await startPage({ answers: [["GET /ui/state", { status: 200, body: state }]] });
  const links = p.doc.app.all().filter((n) => n.tagName === "A") as (FakeNode & { href?: string; target?: string; rel?: string })[];
  assert.deepEqual(links.map((a) => [a.textContent, a.href, a.target, a.rel]), [
    ["Team plan", "https://align.example.test/app/w/ws_1", "_blank", "noopener noreferrer"],
    ["Ship the synthetic checkout", goal.url, "_blank", "noopener noreferrer"],
  ]);
  assert.ok(p.text().includes("relay-refactorGoal: Ship the synthetic checkout, version 4, not delivered yet. The agent has version 3."), p.text());
  assert.ok(p.text().includes("Goal: Second goal, version 1"), p.text());
  assert.ok(!p.text().includes("Task:"), "nothing is called the task while Align holds no prompt");
  state.missions[0].task = "Move the relay to the new queue";
  p.answers.set("GET /ui/state", { status: 200, body: state });
  await p.timers.advance(2000);
  assert.equal(p.doc.app.all().find((n) => n.getAttribute("data-key") === `card:mission:${MISSION}`)!.textContent, "relay-refactor", "the card is named after its folder and branch");
  assert.ok(p.text().includes("Goal: Second goal, version 1Task: Move the relay to the new queue"), p.text());
  const none = await startPage();
  assert.equal(none.doc.app.all().filter((n) => n.tagName === "A").length, 0, "not signed in: no link");
});

// ---- A fresh link in the same tab -----------------------------------------------------------------------------------

test("a fresh link pasted into the tab works: after a reload, and while the page still runs", async () => {
  const NEXT = "fedcba9876543210fedcba9876543210";
  // Reloaded: the token was in memory only, so the page asks for a link.
  const p = await startPage({ hash: "" });
  assert.match(p.text(), /This page needs a fresh link/);
  await p.paste(`#c=${NEXT}`);
  assert.deepEqual(p.calls.map((c) => [c.path, c.body]), [["/ui/session", { code: NEXT }], ["/ui/state", undefined]]);
  assert.equal(p.replaced.at(-1), "/ui", "the code leaves the address");
  assert.match(p.text(), /relay-refactor/);
  assert.ok(!p.text().includes("needs a fresh link"));
  await p.timers.advance(2000);
  assert.equal(polls(p), 2, "and it goes on asking");

  // A link that ran out does not take a working page away; one timer goes on.
  p.answers.set("POST /ui/session", { status: 401, body: { error: "not signed in" } });
  await p.paste(`#c=${CODE}`);
  assert.match(p.text(), /relay-refactor/);
  assert.deepEqual(p.timers.waiting(), [2000]);
  // Nor does one that was cut short, which names no code to trade. Any other fragment is not a link.
  const n = p.calls.length;
  await p.paste("#c=fedcba98");
  await p.paste("#elsewhere");
  assert.equal(p.calls.length, n);
  assert.match(p.text(), /relay-refactor/);
  assert.ok(!p.text().includes("needs a fresh link"), p.text());
  assert.deepEqual(p.timers.waiting(), [2000]);
});
