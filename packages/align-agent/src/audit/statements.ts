// Reading a standing instruction off the person's words: whether it says to do something or not to, what the action is and
// what it names. "Don't edit the lockfile", "leave package-lock alone" and "bump lodash but never modify
// package-lock.json" read the same. Word patterns only, no model. Used only by `align audit`.
//
// A false rule is worse than a missed one, because the report tells people to write it into their instructions file. So a
// label needs an order to the agent about how it works. Questions, quoted text, bug reports ("does not load in
// production"), what an app should do ("never send the email twice") and errands ("verify the numbers in the table") are
// not one.

import { stripPasteBlocks } from "./rules.ts";

/** What an instruction says. `act` is a class of actions ("change" covers edit, modify and rewrite); "*" fits any action
 *  on the thing. `instead` holds what is turned down in "use X, not Y". */
export interface Says { not: boolean; act: string; thing: string[]; instead: string[] }

export interface Statement {
  /** The clause as typed, and the sentence it stands in. */
  clause: string;
  sentence: string;
  /** A label the code wrote, when the clause states one of HABITS or names a thing on the fixed lists. */
  label: string | null;
  says: Says | null;
  /** Where it holds, when it says so: "mobile" in "don't move the menu on mobile". */
  place: string;
  /** False for a plain request ("write the dates in ISO format"): it can add to a repeated instruction and never makes
   *  one. */
  strong: boolean;
}

/** `none`: "no lockfile" and "avoid a migration" turn the thing itself down, not an action on it. */
type Reading = { says: Says; strong: boolean; none?: true };
const reading = (not: boolean, act: string, thing: string[], strong = true, instead: string[] = []): Reading => ({ says: { not, act, thing, instead }, strong });

// ---- Words ----------------------------------------------------------------------------------------------------------

const DONT = String.raw`(?:don't|dont|do not|never|must not|mustn't|should not|shouldn't|stop|avoid|quit)`;
const OPENS_WITH_DONT = new RegExp(`^${DONT}\\b`, "i");

/** "No use the old one", "no still go": a no, then an order. "No comments" and "no changes to the API" are
 *  prohibitions. */
const NO_THEN = String.raw`no,?\s+(?=(?:i|it|this|that|you|we|they|but|because|not|just|still|please|only|wait|stop|make|keep|put|let|leave|go|try|finish|look|want|don't|dont|do|never)\b|use\s+(?!of\b)|(?:show|send|give|take|change|run|check|read|write|fix|add|remove|delete|create|update|test)\s+(?:it|this|that|them|these|those|me|her|him|my|the|a|an|all)\b)`;
/** What can stand before an instruction without changing it. */
const LEAD = new RegExp(String.raw`^(?:${NO_THEN}|(?:please|pls|plz|ok|okay|so|and|but|also|then|now|hey|hi|well|oh|hmm+|sorry|again|btw|fyi|note|reminder|remember|important|this time|next time|once more|from now on|going forward|in general|as always|as before|before anything|(?:like|as) i said|i (?:already )?(?:said|told you))\b[\s,:.!]*|(?:can|could|would|will) you (?:please |kindly |maybe )?|i (?:want|need) you to |i(?: would|'d) like you to |(?:you|we) (?:must|should|have to|need to) |(?:make sure|be sure|remember|don't forget|do not forget|try)(?: that)?(?: you| to)? )`, "i");
/** "You must not push", "I don't want you to push" and "please not push" say "don't push". */
const AS_DONT = /^(?:you (?:(?:must|should|may|can)(?: not|n't)|cannot) |i (?:don't|do not|never) want you to |not (?:to )?(?=(?:install|add|use|change|edit|touch|delete|remove|make|create|run|commit|push|write|break|open|read|send|put|deploy|merge)\b))/i;
function lead(clause: string): string {
  let s = clause.trim();
  for (let i = 0; i < 6; i++) { const t = s.replace(LEAD, ""); if (t === s) break; s = t; }
  return s.replace(AS_DONT, "don't ");
}

/** Said in passing around a thing's name. */
const SKIP = new Set("the a an my our your his her its their this that these those any some all every each another other old new existing current whole entire own single extra more ever even just also please too of directly straight".split(" "));
/** Words that stand for a thing without naming it. */
const EMPTY = new Set("it this that them these those one ones anything something everything nothing thing things stuff me us you yourself myself".split(" "));
/** Where the name of a thing ends. */
const BOUND = new Set("until unless before after when while because if since so and but or then without in on to for with from by at into as that which who against again yet anymore already myself yourself itself please now here there always never ever not instead rather it's i'll i i'm he she they we you is are was were must should will can has have twice once first last only either about like than via everywhere anywhere".split(" "));

/** One name for a thing people write in several ways. */
const SAME: [RegExp, string][] = [
  [/^(?:lock-?files?|package-lock(?:\.json)?|yarn\.lock|pnpm-lock(?:\.yaml)?|poetry\.lock|cargo\.lock|uv\.lock|gemfile\.lock)$/, "lockfile"],
  [/^prod$/, "production"],
  [/^dbs?$/, "database"],
  [/^emojis?$/, "emoji"],
];
/** File names keep their ending: story.js, main.css. */
const singular = (w: string) => (w.length > 3 && !/\/|\.(?:[cm]?[jt]s|[cr]s|s?css|sass|less)$|(?:ss|us|is)$/.test(w) ? w.replace(/ies$|(?<=x|ch|sh|ss)es$|s$/, (end) => (end === "ies" ? "y" : "")) : w);
const named = (w: string) => SAME.find(([re]) => re.test(w))?.[1] ?? singular(w);

const ACTS: [RegExp, string][] = [
  [/^touch/, "*"],
  [/^(?:edit|chang|modif|alter|updat|rewrit|refactor|renam|mov|regenerat|overwrit|hand-?edit|break|mess)/, "change"],
  [/^(?:delet|remov|drop|eras)/, "remove"],
  [/^(?:add|creat|mak|writ|put|insert|introduc|generat|install)/, "add"],
  [/^(?:run|start|launch|execut|restart)/, "run"],
  [/^(?:read|open|look|check|stud|inspect|print)/, "read"],
  [/^(?:show|send|give|take|attach|post|paste)/, "show"],
  [/^(?:use|using|reus|import|prefer)/, "use"],
];
const actClass = (w: string) => ACTS.find(([re]) => re.test(w))?.[1] ?? singular(w.replace(/(?:ing|ed)$/, ""));
/** What a screen does, not what an agent does. */
const ON_SCREEN = /^(?:show|display|render|appear|hide|see|load|scroll|redirect|close|collaps|highlight|return|be)(?:s|ing|e)?$/;
/** "Don't worry", "don't get me wrong", "don't understand why": about nothing the agent should avoid. */
const NOT_AN_ACT = /^(?:(?:worry|forget|mind|bother|get|be|have|think|know|want|need|care|panic|understand|remember|recall|like|love|agree|believe|feel|expect|seem|work|matter|exist|hesitate|rush|any|that|this|it|i|we|you|they|he|she|the|a|an|my|our|there|here)|recogni\w+)$/;
/** "Never seen that", "never works", "always fails": how things are. */
const TELLS = /^(?:\w+ed|seen|been|had|heard|done|saw|knew|thought|got|went|gonna|going|(?!focus$)\w*[^s\W]s)$/;
/** Actions that say enough on their own ("never force push"). The classes of ACTS need a thing: "don't change it" does not
 *  say what. */
const NEEDS_A_THING = new Set(["*", ...ACTS.map(([, c]) => c)]);

interface Word { w: string; stop: boolean }
/** The type in "don't use any", which is otherwise a word said in passing. */
const ANY_TYPE = /(?:^|(?<=\bus(?:e|ing) ))any(?: types?)?(?=\s*(?:$|[.!,;]|(?:as|in|here|please|anywhere)\b))/i;
const wordsOf = (s: string): Word[] => s.replace(/\bforce[- ]push/gi, "force-push").replace(/\block files?\b/gi, "lockfile").replace(ANY_TYPE, "any-type").split(/\s+/).map((raw) => ({
  w: raw.replace(/^[("'[]+/, "").replace(/[)"'\],:;.!?]+$/, "").toLowerCase(),
  stop: /[,:;.!?]$/.test(raw),
})).filter((x) => x.w);

/** The thing named from word `i` on: up to a preposition, a comma or four words. */
function thingAt(ws: Word[], i: number): string[] {
  const out: string[] = [];
  for (let k = i; k < ws.length && out.length < 4 && !BOUND.has(ws[k].w); k++) {
    if (!SKIP.has(ws[k].w) && !EMPTY.has(ws[k].w)) out.push(named(ws[k].w));
    if (ws[k].stop) break;
  }
  // "The .env file" names .env.
  return out.length > 1 && out.at(-1) === "file" ? out.slice(0, -1) : out;
}
const thing = (s: string) => thingAt(wordsOf(s), 0);

/** The action a clause opens with and the thing it is done to. "Install it with pip" is a use of pip. */
function actOn(s: string): { verb: string; act: string; thing: string[] } | null {
  const ws = wordsOf(s);
  let i = 0;
  while (i + 1 < ws.length && (/^(?:ever|even|just|also|please|to|you)$/.test(ws[i].w) || (/^(?:start|keep|go)$/.test(ws[i].w) && /ing$/.test(ws[i + 1].w)))) i++;
  if (!ws[i]) return null;
  const verb = ws[i].w, act = actClass(verb);
  const direct = ws[i].stop ? [] : thingAt(ws, i + 1);
  if (direct.length || ws[i].stop) return { verb, act, thing: direct };
  const p = ws.findIndex((x, k) => k > i && k <= i + 3 && /^(?:with|against|on|at|in|out|to)$/.test(x.w));
  if (p < 0) return { verb, act, thing: [] };
  return { verb, act: ws[p].w === "with" ? "use" : act, thing: thingAt(ws, ws[p + 1]?.w === "of" ? p + 2 : p + 1) };
}

// ---- Shapes of an instruction ---------------------------------------------------------------------------------------

/** "X, not Y", "X instead of Y", "X rather than Y", "X, no Y". "The total is not in cents" and "the ones not being used"
 *  hold a "not" and no such pair. */
const RATHER = /^(.+?)(?<!\b(?:is|are|was|were|be|it's|that's|they're|we're|you're|i'm|does|do|did|has|have|can|could|will|would|should|must))(?:,?\s+(?:please,?\s+)?(?:and\s+)?(?:not|instead of|rather than)\s+(?:with\s+|in\s+|on\s+|using\s+)?|,\s+no\s+)(?!being\b|yet\b|\w+ed\b)(.+)$/i;
/** "Not Y, X only", "no Y, use X". */
const NOT_BUT = /^(?:not|no)\s+(.+?),\s*(?:but\s+)?(?:use\s+)?(.+?)(?:\s+(?:only|please))?$/i;
const STOP_USING = new RegExp(String.raw`^${DONT}\s+us(?:e|ing)\s+(.+?),\s*(?:use|it's|we use|we're on)\s+(.+)$`, "i");
const WE_USE = /\b(?:we(?:'re| are)? (?:only |always )?us(?:e|ing)|(?:this|the|our) (?:repo|project|codebase) uses|it's)\s+(.+)$/i;
const HERE = /\b(?:here|in (?:this|our) (?:repo|project|codebase|app)|for everything)\b/i;
/** "Use the sandbox" and nothing more is how a person repeats a preference; "use the sandbox for this export" is a request. */
const BARE_USE = /^(?:use|using|reuse|go with|stick (?:to|with)|(?:answer|reply|respond|speak|write)(?: to)?(?: me)? in)(?:\s+(?!(?:is|are|was|were|of|if|when|for|in|on|to|and|or|as|with|by|from|at)\b)[\w./-]+){1,3}(?:\s+(?:please|pls|here|again|for (?:everything|this)))*[.!]*$/i;
/** Names something in this one conversation. */
const POINTS_AT = /\b(?:it|this|that|these|those|both|same|first|second|third|last|latest|above|below|attached|other|another|option|image|screenshot|picture|photo|file|link|number|\d+)\b/i;
const REQUEST = /^(?:always\s+|only\s+)?(?:use|using|reuse|install|run|write|build|do|make|prefer|keep|go with|stick|switch|update|test|format|call|put|create|set|add|style|answer|reply|respond|speak)\b/i;

/** The preferred thing in the first half of "X, not Y": what follows the last "use" or "with", or bare names. */
function preferred(half: string): string[] {
  const ws = wordsOf(half);
  const at = ws.map((x) => /^(?:use|using|reuse|with|prefer)$/.test(x.w)).lastIndexOf(true);
  if (at >= 0) return thingAt(ws, at + 1);
  return ws.length <= 3 ? thingAt(ws, 0) : [];
}

function rather(s: string): Reading | null {
  const pair = (want: string[], instead: string[]) => (want.length && instead.length ? reading(false, "use", want, true, instead) : null);
  const swap = STOP_USING.exec(s) ?? NOT_BUT.exec(s);
  if (swap && wordsOf(swap[2]).length <= 4) { const r = pair(thing(swap[2]), thing(swap[1])); if (r) return r; }
  if (OPENS_WITH_DONT.test(s)) return null;
  const m = RATHER.exec(s);
  if (!m || !(REQUEST.test(m[1]) || WE_USE.test(m[1]) || wordsOf(m[1]).length <= 3)) return null;
  return pair(preferred(m[1]), thing(m[2]));
}

/** What an agent does with its work: the second half of "read the spec before you start". "Before Friday" is not. */
const AGENT_ACT = String.raw`(?:start|begin|cod|writ|implement|edit|chang|touch|commit|push|merg|deploy|ship|send|post|say|tell|claim|call|report|finish|delet|remov|act\b|mak|do\b|build)\w*`;
const BEFORE = new RegExp(String.raw`^(.+?),?\s+before\s+(?:you\s+|we\s+|any\s+|each\s+|every\s+)?${AGENT_ACT}`, "i");
const BEFORE_FIRST = new RegExp(String.raw`^before\s+(?:you\s+|any\s+|each\s+|every\s+)?${AGENT_ACT}[^,]*,\s*(.+)$`, "i");
const FIRST_THEN = /^(?=.*\bfirst\b)(.+?),?\s+(?:and\s+)?(?:then|after (?:that|this))\b/i;
const NOT_UNTIL = new RegExp(String.raw`^(?:don't|dont|do not|never)\s+${AGENT_ACT}\b.*?\b(?:until|unless|without)\s+(?!i\b|my\b|me\b|asking\b|telling\b|checking\b)(?:you(?:'ve| have)?\s+)?(?:(?:run|read|seen|checked)\s+)?(.+)$`, "i");

/** An order: what has to come first is the thing asked for. */
function order(s: string): Reading | null {
  const first = BEFORE_FIRST.exec(s)?.[1] ?? BEFORE.exec(s)?.[1] ?? FIRST_THEN.exec(s)?.[1];
  if (first && !OPENS_WITH_DONT.test(lead(first))) {
    const o = actOn(lead(first).replace(/\bfirst\b/gi, " ").replace(/^\s*always\s+/i, ""));
    if (o?.thing.length) return reading(false, o.act, o.thing);
  }
  const until = NOT_UNTIL.exec(s);
  if (until) { const t = thing(until[1]); if (t.length) return reading(false, "*", t); }
  return null;
}

/** Things kept as they are: any action on them is turned down. */
const KEEP_OUT: RegExp[] = [
  /^leave\s+(.+?)\s+(?:alone|untouched|unchanged|as is|as (?:it|they) (?:is|are|was|were))\b/i,
  /^(?:stay|keep)\s+(?:out of|away from|off)\s+(.+)$/i,
  /^hands off\s+(.+)$/i,
  /^no (?:more |other |further )?(?:changes?|edits?|modifications?)\s+(?:to|in|on)\s+(.+)$/i,
  /^keep\s+(.+?)\s+(?:the same|unchanged|untouched|intact|as is|as (?:it|they) (?:is|are))\b/i,
  /^(.+?),?\s+(?:(?:please\s+)?leave (?:it|them) (?:alone|as (?:it|they) (?:is|are))|(?:must|should|has to|have to|needs to|need to) (?:stay|remain) (?:the same|unchanged|untouched|as (?:it|they) (?:is|are))|(?:is|are) off[- ]limits)\b/i,
];
/** "No problem" and the like: answers, not instructions. */
const NO_ANSWER = new Set("problem worry rush need thank idea clue way matter doubt luck dice pressure stress issue reason change error warning failure conflict crash result match output response reply answer message email news update progress difference sign trace sense space access internet biggie wonder time longer one such".split(" "));
/** "No tests are failing", "no module named x": how things are. */
const NO_STATUS = /^no\s+(?:\S+\s+){1,6}?(?:is|are|was|were|has|have|had|ran|failed|passed|found|left|named|uses?|needs?|works?|happen\w*|came|comes?|will|can|could|would)\b/i;
const WITHOUT = /\bwithout\s+((?:add|chang|touch|edit|us|delet|remov|install|creat|break|renam)ing\s+.+)$/i;

function forbidden(s: string): Reading | null {
  for (const re of KEEP_OUT) {
    const m = re.exec(s);
    if (m && wordsOf(m[1]).length <= 5) { const t = thing(m[1]); if (t.length) return reading(true, "*", t); }
  }
  const dont = new RegExp(`^(${DONT})\\s+(.+)$`, "i").exec(s);
  const doing = !dont || /^(?:ever |please |just )?\w+ing\b/i.test(dont[2]);
  // "Stop the dev server" is an errand, and "avoid em dashes" names the thing itself.
  if (dont && !doing && /^(?:stop|quit)$/i.test(dont[1])) return null;
  const verb = dont && !(!doing && /^avoid$/i.test(dont[1])) ? dont[2] : WITHOUT.exec(s)?.[1];
  if (verb) {
    const o = actOn(verb);
    return !o || ON_SCREEN.test(o.verb) || NOT_AN_ACT.test(o.verb) || (/^never$/i.test(dont?.[1] ?? "") && TELLS.test(o.verb)) || (!o.thing.length && NEEDS_A_THING.has(o.act)) ? null : reading(true, o.act, o.thing);
  }
  const none = NO_STATUS.test(s) ? null : /^(?:no|avoid)\s+(.+)$/i.exec(s)?.[1] ?? /^i (?:don't|do not|never) want (?:to see )?(.+)$/i.exec(s)?.[1];
  const t = none ? thing(none) : [];
  // "No changes" reports; "no breaking changes" asks.
  return t.length && (!NO_ANSWER.has(t.at(-1)!) || (t.length > 1 && t.at(-1) === "change")) ? { ...reading(true, "*", t), none: true } : null;
}

function asked(s: string, polite: boolean): Reading | null {
  const always = /^(?:always|every time,?|each time,?)\s+(.+)$/i.exec(s)?.[1];
  const plain = always ?? s;
  if (!always && !polite && !REQUEST.test(plain) && !/^(?:show|send|give|take|read|attach)\b/i.test(plain)) return null;
  const o = actOn(plain);
  if (!o || NOT_AN_ACT.test(o.verb) || (always && TELLS.test(o.verb)) || (ON_SCREEN.test(o.verb) && !/^\w+\s+me\b/i.test(plain))) return null;
  // "Write dates in ISO format" names the format as much as the dates.
  const form = /\bin\s+((?:\w+\s+){1,2}(?:format|style|english|spelling|case))\b/i.exec(plain)?.[1];
  if (form) return reading(false, "use", [...new Set([...o.thing, ...thing(form)])].filter((w) => w !== "in"), !!always);
  return o.thing.length ? reading(false, o.act, o.thing, !!always || (BARE_USE.test(plain) && !POINTS_AT.test(plain))) : null;
}

/** What a clause says, or null when it is not an instruction. */
function read(clause: string): Reading | null {
  const s = lead(clause);
  const we = RATHER.test(s) ? null : WE_USE.exec(s), used = we ? thing(we[1]) : [];
  if (used.length && (HERE.test(s) || (/^(?:we|this|the|our)\b/i.test(s) && isTool(used[0])))) return reading(false, "use", used);
  return forbidden(s) ?? asked(s, /\bplease[.!]*$/i.test(clause.trim()));
}

// ---- Instructions with a label --------------------------------------------------------------------------------------

/** The person's go: "until I say so", "without asking me", "without my ok", "unless asked". "Without asking Priya" is
 *  someone else's. */
const GATED = String.raw`\b(?:until|unless|before|without) (?:(?:asking|checking with|telling)(?= (?:me|us|the user|first|before)\b|$|[,.!])|(?:being )?(?:explicitly )?(?:told|asked)(?= to\b|$|[,.!])|(?:my|explicit) (?:explicit )?(?:ok|okay|go|go-ahead|approval|permission|yes)\b|an? (?:ok|okay|go|go-ahead)\b|(?:i|the user)(?:'ve| have| has)? (?:explicitly )?(?:say|said|tell|told|approve|agree|ok|confirm|look|review|check|read|see|seen|ask)\w*\b|you(?:'ve| have)? ask(?:ed)?\b|me\b)`;
const NOT_TO = String.raw`^(?:don't|dont|do not|never|stop) (?:ever |even |just |please )?`;
/** Nothing more is named: the order ends here, or goes on with "yet", the person's go or what they will do. "Don't commit
 *  it" and "don't push, I want to look first" end. "Don't push the deadline again", "don't send it if ..." and "don't send
 *  it yet, the address is wrong" do not. */
const END = String.raw`(?:,? (?:yet(?: and\b)?|for now|for me|yourself|by yourself|on your own|at all|either))*(?=[.!,]?$|[.!]|(?<= and)|, (?:i|let me)\b|,? (?:please|but)\b|,? ${GATED})`;
/** The same for an order that no go of the person's can lift. */
const ENDS = String.raw`(?=$|[,.!]| please\b)`;
/** What is written, as opposed to a place on a screen. */
const IN_TEXT = String.raw`(?= (?:anywhere|at all|in (?:(?:the|your|my|any) )?(?:text|docs?|copy|writing|prose|answers?|replies|emails?|posts?|messages?))\b)`;
/** The agent at the end of its work: "before you say it's done", "before each commit". "Before we ship" and "before the
 *  demo" are the person's own plans. */
const BEFORE_YOU = String.raw`\b(?:before|until) (?:you (?:ever )?(?:say|tell|call|claim|report|mark|finish|stop|commit|push|merge|open|answer|rely|assert|state|are done|come back)\b|you're (?:done|finished)\b|(?:saying|telling|calling|claiming|reporting|marking|finishing|stopping|committing|pushing|merging|opening|answering|relying|asserting|stating)\b|(?:each|every|any|a) (?:commit|push|merge|pr|pull request)\b|it(?:'s| is) done\b)`;
const SHIP = String.raw`(?:push|merg|deploy|publish|submit)(?:e|es|ing)?`;
const SEND = String.raw`(?:send|post|email|tweet|releas|ship|upload|launch)(?:e|ing)?`;
const COMMIT = String.raw`commit(?:s|ting)?`;
const PROD = String.raw`(?:(?:the|our|my|a|any) )?(?:live )?prod(?:uction)?(?=[.!,;)]?$|[,.!;]| (?:db|databases?|servers?|data|env|environment|system|cluster|api|keys?|credentials|or|and|yet|again|please|directly|until|unless|without)\b)`;
const AI = String.raw`(?:ai|claude|codex|anthropic|openai|llms?|gpt|chatgpt|copilot)`;
/** Parts of code people keep and reuse, as opposed to "the existing customer number". */
const CODE_PARTS = String.raw`(?:components?|helpers?|functions?|utils?|utilit(?:y|ies)|hooks?|class(?:es)?|modules?|code|types?|patterns?|fixtures?|scripts?|librar(?:y|ies))`;
/** What an agent did or claims, as opposed to "the link in the footer". */
const ITS_WORK = String.raw`(?:everything|(?:your|all|all your|all the|every)(?: own)? (?:work|claims?|facts?|numbers?|sources?|answers?|assumptions?|changes?|results?|output|code|math))`;
const IT_WORKS = String.raw`(?:that |if )?(?:it|this|everything|the (?:tests?|build|code|fix)) (?:really |actually |still )?(?:works?|builds?|pass(?:es)?|compiles?|runs?|is green|are green)`;

const any = (...forms: string[]) => new RegExp(forms.join("|"), "i");

/** Instructions people give any agent. Labels are the words the report prints, so each pattern needs an order to the
 *  agent that says what the label says. The first that fits is used. */
const HABITS: { label: string; says: RegExp }[] = [
  {
    label: "don't send, post or push without my approval",
    says: any(
      `${NOT_TO}(?:${SHIP}|${SEND})\\b[^,]{0,60}? ${GATED}`,
      // "Don't push", "don't send it yet", "don't post the draft yet", "don't push, merge or deploy", "no pushing".
      `(?:${NOT_TO}(?:(?:${COMMIT}|${SHIP}|${SEND})(?:(?:,| or| and|, or|, and) (?:${COMMIT}|${SHIP}|${SEND}))+(?: (?:it|this|anything))?|(?:${SHIP}|${SEND})(?:(?: (?:it|this|that|them|anything))?(?: to (?:origin|github|the remote))?|(?: [\\w./-]+){1,3}(?= yet))|(?:open|create) (?:a |any )?(?:prs?|pull requests?))|^no (?:push|pushing|merging|deploying|publishing|posting|sending))${END}`,
      String.raw`\bi(?:'ll| will| want to| need to) (?:review|look|check|read|approve)\b.*\bbefore (?:you (?:push|merge|deploy|publish|send|post|submit)|(?:anything|it|this) (?:is|gets|goes) (?:pushed|merged|deployed|published|sent|posted|submitted|out|live))\b`,
      String.raw`^(?:ask|check with|confirm with) me (?:first|before)\b.*\b${SHIP}\b|^(?:draft only|(?:just|only) draft(?: it)?|no send)${ENDS}`,
      `^only (?:${SHIP}|${SEND})\\b.* (?:when|after|once|if|with) (?:i|my)\\b`,
    ),
  },
  {
    label: "keep AI attribution out of commits and PRs",
    says: any(
      String.raw`^(?:(?:don't|dont|do not|never|stop) (?:add|adding|put|putting|include|including|use|write|leave|mention|mentioning|credit|list)|no|without|avoid|omit|remove|strip|drop|delete|skip|leave out)\b.*\b(?:co-?authored(?:-| )by|co-?author (?:line|trailer)s?|generated with|${AI}\b.*\b(?:attribution|credits?|trailers?|signatures?|co-?authors?)|(?:attribution|credit|mentions?|co-?authors?)\b.*\b${AI}\b.*\b(?:commits?|prs?|pull requests?)|(?:yourself|your name)\b.*\b(?:(?:co-?)?author|commits?|prs?|pull requests?))\b`,
      String.raw`^(?:(?:don't|dont|do not|never|stop) (?:add|put|include|use|write|mention|credit|list)|no|avoid)\b.*\b(?:${AI}|(?:company|project|client|employer) names?)\b.*\b(?:in|from|to) (?:the |my |any )?(?:commits?|commit messages?|prs?|pull requests?|git history)\b`,
      String.raw`^keep\b.*\b(?:${AI}|attribution)\b.* out of\b.*\b(?:commits?|prs?|pull requests?|history)\b`,
    ),
  },
  {
    label: "no em dashes or AI-sounding writing",
    says: any(
      // "The em dash" in a logo, or "no dashes in the phone number", is about one thing on a page.
      String.raw`^(?:(?:don't|dont|do not|never|stop) (?:use|using|write|writing|put|putting|add|adding)|no|without|avoid|skip|kill|drop|remove|replace)\b(?!.*\bthe em[- ]?dash\b)[^,]{0,40}?\bem[- ]?dash(?:es\b|${ENDS}|${IN_TEXT})|^no dashes(?:${ENDS}|${IN_TEXT})`,
      String.raw`\b(?:instead of|rather than|not) (?:an? )?em[- ]?dash(?:es)?\b|\bwithout (?:the |any )?em[- ]?dashes\b`,
      String.raw`\b(?:sounds?|sounding|reads?|reading) (?:too much )?like (?:an? )?(?:ai|llm)\b|^(?:no|avoid) ai[- ](?:slop|sounding)\b`,
    ),
  },
  {
    label: "work from the sources I gave you",
    says: any(
      String.raw`^(?:only (?:use|cite|quote|work from|rely on)|(?:use|cite|quote|work from|rely on) only|stick to|work from|base (?:it|this|everything) (?:only )?on)\b.*\b(?:i|we) (?:just |already )?(?:gave|pasted|sent|shared|provided|attached|linked|uploaded|dropped)\b`,
      String.raw`^(?:only (?:use|cite|quote|work from|rely on)|(?:use|cite) only) (?:the )?(?:sources?|material|documents?) (?:provided|given|supplied)\b`,
    ),
  },
  {
    label: "a plan means a plan, not an implementation",
    says: any(
      `^plan (?:only|first)\\b|^(?:only|just) (?:(?:make|write|give me|do|draft) )?(?:(?:a|the) )?plan(?=[.!]?$|[,.!]| (?:it|this|please|first|for now|no|not)\\b)`,
      `${NOT_TO}(?:implement|code|start coding|write (?:any |the )?code|build anything)(?: (?:it|this|anything))?(?:${END}|(?= (?:until|before|without)\\b.*\\bplan\\b))`,
      // "Don't implement anything yet, just the plan", "no code yet, only a plan".
      String.raw`^(?:(?:don't|dont|do not) (?:implement|code|start coding|write (?:any )?code|build anything)|no (?:code|coding|implementation))\b.*\b(?:just|only) (?:(?:a|the) )?plan${ENDS}`,
      String.raw`^(?:always )?(?:show|give|send|make|write|draft|present|i want(?: to see)?)\b.*\bplan\b.*\bbefore\b.*\b(?:cod|implement|build|writ|touch|chang|start|edit)\w*`,
      String.raw`\bi (?:said|asked for) (?:just |only )?a plan\b`,
    ),
  },
  {
    label: "run the tests before saying it is done",
    says: any(
      String.raw`^(?:always )?(?:re-?run|run|execute|pass)\b.*\b(?:tests?|suite)\b.*${BEFORE_YOU}`,
      `^(?:always )?test (?:it|this|everything|your \\w+)\\b.*${BEFORE_YOU}`,
      String.raw`^(?:all |the |your )*tests? (?:(?:must|should|have to|need to|has to) )?(?:pass|be green|are green|be passing)\b.*${BEFORE_YOU}`,
      String.raw`^${BEFORE_YOU}.*\b(?:run|pass)\b.*\btests?\b`,
      String.raw`^(?:don't|dont|do not|never) (?:say|tell|claim|call|report|mark|stop|finish)\b.*\b(?:until|unless|before|without|if)\b.*\btest`,
    ),
  },
  {
    label: "don't commit unless I say so",
    says: any(
      `(?:${NOT_TO}(?:make |do )?(?:any |a )?${COMMIT}(?: (?:it|anything|(?:the |my |your )?changes|code))?|^no ${COMMIT})${END}`,
      `${NOT_TO}${COMMIT} (?:this|that|them|these|(?:to|on) (?:git|main|master|the (?:repo|branch)))(?: (?:yet|for me|yourself)\\b| ${GATED})`,
      String.raw`^leave (?:it|this|them|the changes|everything) uncommitted\b|\bi(?:'ll| will| want to) (?:do the )?commit\b.*\bmyself\b`,
      `^(?:always )?ask (?:me )?(?:first )?before (?:you commit|committing|(?:any|every|each) commit)\\b`,
      String.raw`^(?:only commit|commit only) (?:when|if|after|once) (?:i|asked|told)\b`,
    ),
  },
  {
    label: "stay away from production",
    says: any(
      String.raw`${NOT_TO}(?:touch|chang|edit|modify|break|access|query|open|delet|drop|wip|updat|us|hit|reach|call)(?:e|ing)? ${PROD}`,
      String.raw`${NOT_TO}(?:(?:connect|log ?in|ssh|writ|push|deploy|migrat|point|releas|publish)(?:e|ing)?\b[^,]{0,40}? (?:in)?to|(?:run|test|try|execut|apply|deploy|do|experiment)(?:e|ning|ing)?\b[^,]{0,40}? (?:on|against)|(?:test|try|experiment|work)(?:ing)?\b[^,]{0,20}? in) ${PROD}`,
      String.raw`^(?:(?:stay|keep) (?:out of|away from|off)|hands off|leave) ${PROD}|^no (?:changes|edits|writes|deploys|testing|tests|experiments) (?:to|on|in|against) ${PROD}`,
      // After an order only: see AFTER_AN_ORDER.
      String.raw`^(?:use|run|test|try|work|connect|point|deploy)\b.* (?:not|never) (?:(?:on|in|against|to|with) )?${PROD}|^(?:not|never) (?:(?:on|in|against|to|with) )?${PROD}`,
    ),
  },
  {
    label: "ask before acting",
    says: any(
      String.raw`^(?:always )?(?:ask|check with|confirm with) (?:me|us) (?:first|before (?:you|any|every|each|\w+ing))\b|^(?:always )?ask (?:first(?! (?:for|the|a|about|if|what|which|who|how|your)\b)|before (?:you|doing|making|chang|touch|edit|add|install|renam|refactor|runn|start|creat|(?:delet|remov)(?:e|ing) (?:any\w*|files?|code|data)\b))`,
      String.raw`(?:^|\b(?:and|then|but) )wait for my (?:go|ok|okay|word|approval|answer|reply)\b`,
      `${NOT_TO}(?!(?:show|display|render|hide|redirect|be|get|worry|let)\\b)\\w+\\b.* ${GATED}|^no (?:changes?|edits?|deletions?|renames?|new \\w+|code|coding|installs?)\\b.* ${GATED}`,
    ),
  },
  {
    label: "verify before relying on it",
    says: any(
      String.raw`^(?:always )?(?:verify|double[- ]?check|check|confirm)(?: and \w+)?(?: (?:it|this|that|(?:the |your )?(?:results?|output|facts?|figures|claims?|sources?|numbers|totals)|${ITS_WORK}|${IT_WORKS}|(?:at|against) the source))? (?:${BEFORE_YOU}|before (?:you )?(?:send|publish|post|shar|submit)(?:e|ing)?(?: (?:it|them|anything))?${ENDS})`,
      String.raw`^(?:always )?(?:verify|double[- ]?check)(?: (?:it|this|that))?(?: first)?${ENDS}|^(?:always )?(?:(?:verify|double[- ]?check) ${ITS_WORK}|check (?:all )?your (?:own )?(?:work|claims|facts|numbers|sources|math))\b|^(?:always )?(?:verify|double[- ]?check|check)(?: (?:it|this|them|everything))? (?:at|against) (?:the|its) (?:source|issuer)\b`,
      `^(?:always )?(?:verify|double[- ]?check|check|confirm) ${IT_WORKS}(?=[.!,]?$|,? before\\b)|^(?:verify )?before relying on it\\b`,
      String.raw`^(?:always )?cite (?:(?:your|all|all your|every) )?sources?\b(?! (?:under|in|on|at|below|above|from|for)\b)|^(?:don't|dont|do not|never|stop) (?:guess|assum)(?:e|ing)?(?=[.!,]?$|[,.!]| (?:and|but|anything)\b)`,
    ),
  },
  {
    label: "change only what I asked for",
    says: any(
      String.raw`^(?:only|just) (?:change|do|touch|edit|fix|modify)\b.*(?:\b(?:i|we) (?:asked?|said|say|mentioned|named|listed|told|want|wanted)\b|\bnothing else\b)|^stick to what i (?:asked|said)\b`,
      String.raw`^(?:don't|dont|do not|never|stop) (?:refactor|touch|chang|improv|clean|fix|modify|edit|add|do|mak)\w*\b.*\b(?:unrelated|(?:didn't|did not) ask|not asked)\b|^(?:don't|dont|do not|never) (?:change|touch|edit|modify) anything else\b`,
      // "Leave the rest of the page as it is" is about a page.
      String.raw`\bleave the rest(?: of (?:the|this|my) (?:files?|code|repo|project|module|function))? (?:alone|as (?:it )?is|untouched|unchanged)\b`,
      String.raw`\bkeep (?:the |your )?(?:diffs?|changes|patch(?:es)?|prs?|edits) (?:small|minimal|tight|focused)\b|^(?:prefer )?(?:small|minimal) (?:diffs|changes|edits)\b|^minimal diff\b|^no (?:drive-by|unrelated) \w+`,
    ),
  },
  {
    label: "keep answers short",
    says: any(
      String.raw`^(?:keep|make) (?:your|all your) (?:answers?|repl(?:y|ies)|responses?|explanations?|messages?|summar(?:y|ies)) (?:short\w*|brief|concise)\b|^(?:always )?keep (?:(?:the |your )?(?:answers?|repl(?:y|ies)|explanations?)|responses) (?:short|brief|concise)\b`,
      `^(?:shorter|short|brief|concise) (?:answers|replies|responses|explanations)(?: only)?${ENDS}|^(?:be|stay) (?:more |very )?(?:brief|concise)\\b|^be short${ENDS}`,
      String.raw`^less (?:verbose|wordy|talk)\b|^(?:don't|dont|do not|stop) be(?:ing)? (?:so |that |too )?(?:verbose|wordy|chatty)\b|^no (?:long (?:explanations?|answers?|replies)|essays|walls? of text)${ENDS}`,
      String.raw`^(?:always )?(?:answer|reply|respond)(?: me)? (?:in|with) (?:at most |max |under )?(?:one|two|three|a few|\d+) (?:short )?(?:sentences?|lines?|words?)\b`,
    ),
  },
  {
    label: "reuse what is already there",
    says: any(
      `^(?:(?:always |prefer )?(?:re)?us(?:e|ing)|prefer)\\b(?=.*\\b(?:existing|we (?:already )?have|already (?:have|there))\\b).*\\b(?:${CODE_PARTS}|what (?:we|is)|what's)\\b|^reuse (?:(?:the|our|existing|these) )*(?:\\w+ )?${CODE_PARTS}\\b`,
      `\\binstead of (?:making|writing|creating|adding|building) (?:a |an )?new (?:ones?|(?:\\w+ )?${CODE_PARTS})\\b|^(?:don't|dont|do not|never) (?:write|create|make|add|build) (?:a |an |any )?new ${CODE_PARTS}\\b`,
    ),
  },
];
/** The label for a clause that says so in words of its own. */
const habitOf = (s: string) => HABITS.find((h) => h.says.test(s))?.label ?? null;

/** Package managers and test runners. A name on this list can be printed in a label without quoting the person; other
 *  tools are shown in the person's own words. */
const TOOLS = ["npm", "pnpm", "Yarn", "Bun", "pip", "uv", "Poetry", "Conda", "Jest", "Vitest", "Mocha", "pytest"];
const isTool = (name: string) => TOOLS.some((t) => t.toLowerCase() === name);
/** Things named in a prohibition that get a label of their own. */
const KEPT: { thing: string; act: string; label: string }[] = [
  { thing: "lockfile", act: "change", label: "don't edit the lockfile" },
  { thing: "migration", act: "change", label: "don't edit existing migrations" },
  { thing: ".env", act: "read", label: "keep out of .env" },
];
export const TOOL_LABELS: readonly string[] = TOOLS.map((t) => `use ${t}`);
/** Labels that go by the thing named, so a plain request about the same thing can join them. */
export const THING_LABELS: readonly string[] = [...KEPT.map((k) => k.label), ...TOOL_LABELS];
/** Every label a statement can get. */
export const LABELS: readonly string[] = [...HABITS.map((h) => h.label), ...THING_LABELS];
/** Labels that 0.5.0 printed and that now read otherwise: `--rule` still takes them. */
export const OLD_LABELS: Readonly<Record<string, string>> = { "don't send, post or push without a go": "don't send, post or push without my approval" };

function nameOf({ says, strong, none }: Reading): string | null {
  if (!strong || none || says.thing.length !== 1) return null;
  const [t] = says.thing;
  if (!says.not) return says.act === "use" ? TOOL_LABELS.find((l) => l.toLowerCase() === `use ${t}`) ?? null : null;
  return KEPT.find((n) => n.thing === t && (says.act === "*" || says.act === n.act))?.label ?? null;
}

// ---- A turn ---------------------------------------------------------------------------------------------------------

/** Nobody types an instruction this long in one sentence: it is a log line, JSON or an article. */
const MAX_SENTENCE = 400;
/** Sentences, without the words between quotation marks: those are copy for a screen, or someone else's. Runs of blanks are
 *  made one blank first, and longer sentences are dropped before any pattern runs, so the time grows with the length. */
const sentences = (text: string): string[] => stripPasteBlocks(text).replace(/[^\S\n]+/g, " ").replace(/ ?\n[ \n]*/g, "\n")
  .replace(/"([^"\n]*)"/g, (quote, words: string) => (words.includes(" ") ? " " : quote)).replace(/[`*]/g, "")
  .split(/(?<=[.!?]) +|\n|; | +[-–—]{1,2} +/).map((s) => s.replace(/^(?:(?:[-•]|\d+[.)]) *)?(?:\[[ x]\] )?/i, "").trim()).filter((s) => s && s.length <= MAX_SENTENCE);
/** Where a new instruction starts inside a sentence: after "and", "but", "so" or a comma, at a "please don't", and in a
 *  run-on "draft it don't send it until I say so". */
const CLAUSE = new RegExp(String.raw`(?:,? (?:and|but|so|then)|,) (?=(?:please |pls )?(?:${DONT}|no|not|always|only|leave|keep|use|ask|make sure|run|with|i'll|i will|remember)\b)| (?=(?:please|pls) (?:${DONT}|not|no|always|use|keep|leave)\b)|(?<!\b(?:i|we|you|they|he|she|it|who|that|which|please|pls)) (?=(?:don't|dont|do not|never) \w+\b.*${GATED})`, "i");
/** A question is not an instruction, except one that asks for it politely ("could you not push yet?") or follows one
 *  ("don't push yet, can you show me the diff?"). */
const QUESTION = /\?["')\]]*$/;
const POLITE = /^(?:please\s+)?(?:can|could|would|will) you\b/i;
const THEN_ASKS = new RegExp(String.raw`^((?:please\s+)?(?:${DONT})\b[^,?]*),\s+(?:can|could|would|will|should|shall|is|are|do|does|did|what|why|how|when|where|who|which)\b.*$`, "i");
/** "If the user opted out, don't send it", "for guests, use X": the rest of the sentence holds for that case only. */
const ONE_CASE = /^(?:if|when|whenever|once|while|unless|after|before|during|for|in|on|at)\b(?! (?:this|our|my) (?:repo|repository|project|codebase)\b)/i;
/** The same inside a clause ("don't send it twice", "no migration for this"), and a colour, which is about one screen. */
const ONE_OFF = /\b(?:if|when|whenever|twice|for (?:this|now|today)(?! (?:repo|project|codebase)\b)|this time|today)\b|^use (?:black|white|gr[ae]y|red|green|blue|yellow|orange)\b/i;
/** "The export works on staging but not in production" tells how things are; "test it, but not in production" asks. */
const HANGS_ON = /^(?:not|never) (?:on|in|at|to|for|from|with|against)\b/i;
const AFTER_AN_ORDER = new RegExp(String.raw`^(?:(?:only |just )?(?:use|run|test|try|do|deploy|push|work|connect|point|check|start|write|add|put|change|build|make|keep|you (?:may|can))\b|${DONT} )`, "i");

/** "In the email", "with the shadow", "a price that was paid": the instruction is about that one. */
const PLACE = /\b(?:in|on|at|for|from|under|with) (?:(?:the|a|an|my|our|your|these|all|every) )*([\w./-]+)|\b(?:that|which) (?:was|were|is|are|has|have)\b/i;
function placeOf(clause: string): string {
  const m = PLACE.exec(clause);
  const at = (m?.[1] ?? m?.[0] ?? "").toLowerCase();
  return EMPTY.has(at) ? "" : at;
}

/** The thing a sentence opens with, which a later "it" or "another one" stands for: "the dev server is up, please don't
 *  start another one". */
const TOPIC = /^((?:the|our|my|these|those)\s+(?:[\w./-]+\s+){0,2}?[\w./-]+)(?=,|$|\s+(?:is|are|was|were|has|have|should|must)\b)/i;
const STANDS_FOR = /\b(?:it|them|those|another one|a new one)\b/i;

/** The instructions a turn states: at most one per label in a sentence, 2 to 20 words each. */
export function statements(text: string): Statement[] {
  const out: Statement[] = [];
  for (const sentence of sentences(text)) {
    const whole = QUESTION.test(sentence) && !POLITE.test(sentence) ? THEN_ASKS.exec(sentence)?.[1] : sentence;
    if (!whole) continue;
    const labels = new Set<string>();
    let any = false;
    const take = (clause: string, r: Reading | null, typed = clause, oneCase = false) => {
      const n = clause.split(/\s+/).length;
      if (n < 2 || n > 20) return;
      const habit = oneCase ? null : habitOf(lead(clause));
      const label = habit ?? (r && !oneCase ? nameOf(r) : null);
      if (!label && !(r && (r.says.thing.length || r.says.not))) return;
      any = true;
      if (label && labels.has(label)) return;
      if (label) labels.add(label);
      out.push({ clause: typed.trim().replace(/[\s,]+$/, ""), sentence, label, says: r?.says ?? null, place: placeOf(clause), strong: label ? true : r!.strong && !oneCase && !ONE_OFF.test(lead(clause)) });
    };
    // "Use X, not Y" and "read X first, then Y" lose their point when they are cut in two.
    const s = lead(whole);
    const joined = rather(s) ?? order(s);
    if (joined) take(whole, joined);
    else {
      const parts = whole.split(CLAUSE).filter(Boolean);
      const topic = parts.length > 1 ? TOPIC.exec(parts[0])?.[1] : undefined;
      for (const [i, typed] of parts.entries()) {
        if (i > 0 && HANGS_ON.test(typed) && !AFTER_AN_ORDER.test(lead(parts[i - 1]))) continue;
        const part = topic && i > 0 ? typed.replace(STANDS_FOR, topic) : typed;
        take(part, rather(lead(part)) ?? order(lead(part)) ?? read(part), part === typed ? typed : whole, parts.slice(0, i).some((p) => ONE_CASE.test(lead(p))));
      }
    }
    if (!any) take(whole, null);
  }
  return out;
}
