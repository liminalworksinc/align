// The Mission Control page's own script at run time (ui/web-popover.ts POPOVER_SCRIPT, PLAN PR 6 task 9). The script
// runs in node:vm with a small DOM, a scripted fetch and a fake clock; no browser and no align-d. These cases pin what
// the served bytes alone cannot show: the launch code traded once for the token, the token on every request, the 2 s
// poll and its backoff to 30 s, a 401 or a listener that is gone ending the page with the align open sentence, the
// relax hint for each confirmation mode, the call button on Windows, following a Touch ID approval, and a poll that
// changes only generated_at leaving every node (and the focus) in place.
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
    fleet: { on_a_call: false, since: null, paused_by_call: 0 },
    needs_call: [{
      kind: "send_approval", id: ACTION, mission_id: MISSION, mission_title: "relay-refactor", title: "Email to p***@example.test",
      detail: "Subject: synthetic weekly note", boundary: "send", at: T0 - 60_000, expires_at: T0 + 3_600_000,
      actions: [
        { id: "approve", label: "Approve", relaxing: true, command: `align approve-action ${ACTION}` },
        { id: "deny", label: "Deny", relaxing: false, command: `align deny-action ${ACTION}` },
      ],
    }],
    missions: [{
      id: MISSION, title: "relay-refactor", repo: "~/synthetic/relay", branch: "main", status: "active",
      harnesses: [{ harness: "claude-code", label: "Claude Code", model: null, live: true }],
      verification: { state: "verified", check: "npm test", at: T0 - 60_000, tally: null }, pr: null,
      spend_today_usd: 1.5, unpriced_today: false, mode: null, pass_until: null, live_sessions: 1, paused_sessions: 0, paused: [], attention: [],
      actions: [
        { id: "handoff", label: "Handoff notes", relaxing: false, command: null },
        { id: "pass", label: "Mission Pass for 24 hours", relaxing: true, command: `align mission pass ${MISSION} 24h` },
        { id: "pause", label: "Pause mission", relaxing: false, command: null },
      ],
    }],
    more_missions: 0,
    receipts: [],
    resources: null,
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
  });
  vm.runInContext(POPOVER_SCRIPT, ctx);
  await flush();
  const buttons = (label?: string) => doc.app.all().filter((n) => n.tagName === "BUTTON" && (label === undefined || n.textContent === label));
  return {
    doc, timers, calls, replaced, answers,
    text: () => doc.app.textContent,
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
  assert.match(p.text(), new RegExp(TROUBLE_TEXT.replace(/[.']/g, "\\$&")));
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
  assert.match(p.text(), /2 more missions are not shown here\./);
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
