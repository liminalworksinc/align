"""Formulas, the meaning of an approved rule (SPEC.md sections 3, 5 to 8) and the text given to the solvers.

Nothing here comes from the compiler. A formula is a number that names a node in Ctx.nodes, so equal parts are shared.
Every solver reads the same SMT-LIB text, in its own process.
"""
import json
import re

T, F = 0, 1
MAX = 9007199254740991
TS_MAX = 253402300799


class Unrecognised(Exception):
    """Something the reader of an artifact does not know. The answer is then "not proved", never "proved"."""


class V:
    """A typed value: int and str hold a term, bool holds a formula, set holds a function from a term to a formula."""
    __slots__ = ("kind", "t", "miss", "lo", "hi", "lit")

    def __init__(self, kind, t, miss=F, lo=None, hi=None, lit=None):
        self.kind, self.t, self.miss, self.lo, self.hi, self.lit = kind, t, miss, lo, hi, lit


def good_text(s):
    return not any(c in "\x00\ufffd" or "\ud800" <= c <= "\udfff" for c in s)


class Model:
    """The approved rule set, read straight from its JSON."""

    def __init__(self, rs):
        s = rs["schema"]
        self.actions, self.types = s["actions"], s["resourceTypes"]
        self.attrs = dict(s["attributes"])
        self.history = {"at": "timestamp", **s["history"]} if "history" in s else None
        self.derived = {d["name"]: d for d in rs.get("derived", [])}
        self.rules = {}
        for r in rs["rules"]:
            self.rules[r["id"]] = r
        for m in rs.get("machines", []):
            state = lambda t: [{"op": "eq", "left": {"attr": m["state"]}, "right": {"lit": t["from"]}}, {"op": "eq", "left": {"attr": m["to"]}, "right": {"lit": t["to"]}}, t.get("when", {"op": "true"})]
            self.rules["machine:" + m["id"]] = {
                "id": "machine:" + m["id"], "effect": "forbid", "actions": [m["action"]], "resourceTypes": [m["resourceType"]],
                "when": {"op": "not", "arg": {"op": "or", "args": [{"op": "and", "args": state(t)} for t in m["transitions"]]}}}

    def kind(self, name):
        if name in self.attrs:
            return self.attrs[name]
        if name.startswith("h.") and self.history and name[2:] in self.history:
            return self.history[name[2:]]
        if name in self.derived or re.fullmatch(r"time\.(day|minute)\.-?\d{1,3}", name):
            return "int"
        raise Unrecognised(f"attribute {name}")

    def bounds(self, name):
        if name in self.derived:
            return (0, 1000) if self.derived[name]["kind"] == "count" else (-MAX, MAX)
        if name.startswith("time.day."):
            return 0, 6
        if name.startswith("time.minute."):
            return 0, 1439
        return (0, TS_MAX) if self.kind(name) == "timestamp" else (-MAX, MAX)


def num(n):
    return str(n) if n >= 0 else f"(- {-n})"


class Ctx:
    def __init__(self, model):
        self.m = model
        self.nodes = [("true",), ("false",)]
        self.seen = {n: i for i, n in enumerate(self.nodes)}
        self.lits, self.used, self.exists, self.preds, self.funs = {}, {}, {}, set(), {}
        self.hints = []   # (term, statement): the term gets a name and "statement or not statement" is added. Neither rules anything out;
        # both only show a solver where to look.

    # connectives
    def _n(self, *n):
        i = self.seen.get(n)
        if i is None:
            i = self.seen[n] = len(self.nodes)
            self.nodes.append(n)
        return i

    def atom(self, text):
        return self._n("atom", text)

    def neg(self, a):
        if a < 2:
            return 1 - a
        return self.nodes[a][1] if self.nodes[a][0] == "not" else self._n("not", a)

    def _many(self, op, args, unit, zero):
        out = {}
        for a in args:
            if a == zero:
                return zero
            for b in self.nodes[a][1:] if self.nodes[a][0] == op else (a,):
                if b != unit:
                    out[b] = 1
        for b in out:
            if self.nodes[b][0] == "not" and self.nodes[b][1] in out:
                return zero
        k = list(out)
        return unit if not k else k[0] if len(k) == 1 else self._n(op, *k)

    def all(self, *a):
        return self._many("and", a, T, F)

    def any(self, *a):
        return self._many("or", a, F, T)

    def iff(self, a, b):
        if a < 2 or b < 2:
            return b if a == T else a if b == T else self.neg(b) if a == F else self.neg(a)
        return self._n("iff", a, b)

    def ite(self, c, a, b):
        return self.any(self.all(c, a), self.all(self.neg(c), b))

    # terms
    def lit(self, s):
        if not good_text(s):
            raise Unrecognised("text with characters no request can hold")
        return self.lits.setdefault(s, f"L{len(self.lits)}")

    def text_of(self, tok):
        return next((s for s, t in self.lits.items() if t == tok), None) if tok[0] == "L" else None

    def there(self, name):
        """Is the attribute present."""
        if name.startswith("time."):
            name = "context.now"
        self.m.kind(name)
        self.used[name] = 1
        return self.atom(f"|p {name}|")

    def var(self, name, miss=None):
        k = self.m.kind(name)
        self.used[name] = 1
        miss = self.neg(self.there(name)) if miss is None else miss
        if k == "bool":
            return V("bool", self.atom(f"|v {name}|"), miss)
        if k == "string":
            return V("str", f"|v {name}|", miss)
        if k == "set":
            return V("set", lambda u: self.atom(f"(|m {name}| {u})"), miss)
        lo, hi = self.m.bounds(name)
        return V("int", f"|v {name}|", miss, lo, hi)

    def const(self, v):
        if isinstance(v, bool):
            return V("bool", T if v else F)
        if isinstance(v, int):
            return V("int", num(v), F, v, v, lit=v)
        if isinstance(v, str):
            return V("str", self.lit(v), lit=v)
        raise Unrecognised(f"constant {v!r}")

    def texts(self, words):
        toks = [self.lit(w) for w in words]
        return V("set", lambda u: self.any(*[self.same(u, t) for t in toks]))

    # tests on present values
    def same(self, a, b):
        if a == b:
            return T
        if a[0] == "L" and b[0] == "L":
            return F
        return self.atom(f"(= {min(a, b)} {max(a, b)})")

    def lt(self, a, b):
        if a.lit is not None and b.lit is not None:
            return T if a.lit < b.lit else F
        return self.atom(f"(< {a.t} {b.t})")

    def compare(self, op, a, b):
        """a op b for two present values of one type; op is eq ne lt le gt ge."""
        kinds = {a.kind, b.kind}
        if op in ("ne", "le", "gt", "ge"):
            if op == "ne":
                return self.neg(self.compare("eq", a, b))
            if op == "gt":
                return self.compare("lt", b, a)
            return self.neg(self.compare("lt", b, a) if op == "le" else self.compare("lt", a, b))
        if op == "lt" and kinds == {"int"}:
            return self.lt(a, b)
        if op == "eq":
            if kinds == {"int"}:
                if a.lit is not None and b.lit is not None:
                    return T if a.lit == b.lit else F
                return self.atom(f"(= {a.t} {b.t})")
            if kinds == {"str"}:
                return self.same(a.t, b.t)
            if kinds == {"bool"}:
                return self.iff(a.t, b.t)
            if a.kind in ("action", "type") and b.kind == "str" and b.lit is not None:
                a, b = b, a
            if b.kind in ("action", "type") and a.kind == "str" and a.lit is not None:
                names = self.m.actions if b.kind == "action" else self.m.types
                return self.atom(f"(= {b.t} {names.index(a.lit)})") if a.lit in names else F
        raise Unrecognised(f"{op} between {a.kind} and {b.kind}")

    def pred(self, name, lit, x):
        """starts, ends or holds, with a fixed non-empty text."""
        if x.kind != "str" or not lit:
            raise Unrecognised(f"{name} on {x.kind}")
        if x.lit is not None:
            return T if {"starts": x.lit.startswith, "ends": x.lit.endswith, "holds": x.lit.__contains__}[name](lit) else F
        self.preds.add((name, lit))
        return self.atom(f"({name} {self.lit(lit)} {x.t})")

    def fun(self, name, smt, result, x):
        """A text function known exactly only when the solver works on real text. `smt` is its definition over x."""
        self.funs[name] = (smt, result)
        return f"({name} {x})"

    def some(self, holds):
        """Is there a text u with holds(u)."""
        k = holds("?u")
        if k < 2:
            return k
        self.exists[k] = holds
        return self._n("ex", k)

    def member(self, x, s):
        return s.t(x.t)

    def subset(self, a, b):
        return self.neg(self.some(lambda u: self.all(a.t(u), self.neg(b.t(u)))))

    def overlaps(self, a, b):
        return self.some(lambda u: self.all(a.t(u), b.t(u)))

    def action(self):
        return V("action", "act")

    def rtype(self):
        return V("type", "typ")

    # Every "some text" becomes one named witness. In any real case the witness can be that text, so replacing
    # "some u with P(u)" by "P holds at one of the named texts" is exact, as long as the witness is among them.
    def expand(self, roots):
        reach, todo = set(), list(roots)
        while todo:
            i = todo.pop()
            if i in reach or i < 2:
                continue
            reach.add(i)
            n = self.nodes[i]
            if n[0] == "ex":
                self._plain(n[1])
            elif n[0] != "atom":
                todo += n[1:]
        ks = sorted({self.nodes[i][1] for i in reach if self.nodes[i][0] == "ex"})
        self.witness = [f"w{i}" for i in range(len(ks))]
        if not ks:
            return list(roots)
        uni = [*self.lits.values(), *(f"|v {n}|" for n in self.used if self.m.attrs.get(n) == "string"), *self.witness]
        full = {k: self.any(*[self.exists[k](u) for u in uni]) for k in ks}
        done = {}

        def go(i):
            if i < 2 or self.nodes[i][0] == "atom":
                return i
            if i not in done:
                n = self.nodes[i]
                if n[0] == "ex":
                    done[i] = full[n[1]]
                else:
                    a = [go(x) for x in n[1:]]
                    done[i] = self.all(*a) if n[0] == "and" else self.any(*a) if n[0] == "or" else self.neg(a[0]) if n[0] == "not" else self.iff(*a)
            return done[i]
        return [go(r) for r in roots]

    def _plain(self, k):
        todo = [k]
        while todo:
            n = self.nodes[todo.pop()]
            if n[0] == "ex":
                raise Unrecognised("one set test inside another")
            if n[0] not in ("atom", "true", "false"):
                todo += n[1:]

    # text
    def show(self, root):
        count = {}
        order = []

        def walk(i):
            count[i] = count.get(i, 0) + 1
            if count[i] == 1:
                if self.nodes[i][0] in ("and", "or", "not", "iff"):
                    for x in self.nodes[i][1:]:
                        walk(x)
                order.append(i)
        walk(root)
        defs, name = [], {}
        for i in order:
            n = self.nodes[i]
            if n[0] in ("true", "false"):
                t = n[0]
            elif n[0] == "atom":
                t = n[1]
            else:
                t = f"({'=' if n[0] == 'iff' else n[0]} {' '.join(name[x] for x in n[1:])})"
                if count[i] > 1 and i != root:
                    defs.append(f"(define-fun n{i} () Bool {t})")
                    t = f"n{i}"
            name[i] = t
        return defs, name[root]

    def facts(self):
        """What is true of every well-formed request (SPEC.md section 4) and of the worked-out values (6 and 7)."""
        out = [f"(<= 0 act {len(self.m.actions) - 1})", f"(<= 0 typ {len(self.m.types) - 1})"]
        for n in list(self.used):
            d = self.m.derived.get(n)
            if d:
                need = ["context.now", *[x["attr"] for x in d.get("match", [])], *([d["plus"]] if "plus" in d else [])]
                for x in need:
                    self.used[x] = 1
                out.append(f"(= |p {n}| (and |p has history| {' '.join(f'|p {x}|' for x in need)}))")
        for n in self.used:
            if self.m.kind(n) in ("int", "timestamp"):
                lo, hi = self.m.bounds(n)
                out.append(f"(<= {num(lo)} |v {n}| {num(hi)})")
        return out

    def script(self, root, exact):
        """The text for one question: can this formula be true? `exact` uses real text and the clock's arithmetic."""
        [root] = self.expand([root])
        body, top = self.show(root)
        facts = self.facts()
        S = "String" if exact else "S"
        out = ["(declare-const act Int)", "(declare-const typ Int)", "(declare-const |p has history| Bool)"]
        if exact and any(n.startswith("time.") for n in self.used):
            self.used["context.now"] = 1
            facts = self.facts()
        for n in self.used:
            k = self.m.kind(n)
            if not n.startswith("time."):
                out.append(f"(declare-const |p {n}| Bool)")
            if k == "set":
                out.append(f"(declare-fun |m {n}| ({S}) Bool)")
            else:
                out.append(f"(declare-const |v {n}| {'Bool' if k == 'bool' else S if k == 'string' else 'Int'})")
        out += [f"(declare-const {w} {S})" for w in self.witness]
        if exact:
            out += [f"(define-fun {t} () String {smt_text(s)})" for s, t in self.lits.items()]
            out += ["(define-fun starts ((l String) (x String)) Bool (str.prefixof l x))", "(define-fun ends ((l String) (x String)) Bool (str.suffixof l x))", "(define-fun holds ((l String) (x String)) Bool (str.contains x l))"]
            out += [f"(define-fun {f} ((x String)) {r} {d})" for f, (d, r) in self.funs.items()]
            for n in self.used:
                if n.startswith("time."):
                    out.append(f"(assert (= |v {n}| {clock(n)}))")
                elif self.m.kind(n) == "string":
                    out.append(f"(assert (not (or (str.contains |v {n}| {smt_text(chr(0))}) (str.contains |v {n}| {smt_text(chr(0xfffd))}))))")
        else:
            toks = list(self.lits.values())
            out += [f"(declare-const {t} S)" for t in toks]
            out += [f"(declare-fun {f} (S S) Bool)" for f in ("starts", "ends", "holds")]
            if len(toks) > 1:
                out.append(f"(assert (distinct {' '.join(toks)}))")
            out += [f"(declare-fun {f} (S) {'S' if r == 'String' else r})" for f, (_, r) in self.funs.items()]
            for name, l in sorted(self.preds):
                for s, t in self.lits.items():
                    v = {"starts": s.startswith, "ends": s.endswith, "holds": s.__contains__}[name](l)
                    a = f"({name} {self.lits[l]} {t})"
                    out.append(f"(assert {a if v else f'(not {a})'})")
        out += [f"(assert {f})" for f in facts]
        for i, (term, h) in enumerate(self.hints):
            out += [f"(declare-const gap{i} Int)", f"(assert (= gap{i} {term}))", f"(assert (or {h} (not {h})))"]
        return "\n".join([*out, *body, f"(assert {top})"])


def smt_text(s):
    if any(ord(c) > 0x2FFFF for c in s):
        raise Unrecognised("a character beyond what SMT-LIB text can hold")
    return '"' + "".join(c if 32 <= ord(c) < 127 and c not in '"\\' else "\\u{%x}" % ord(c) for c in s) + '"'


def clock(name):
    """SPEC.md section 6: local = now + offset * 60, minute = floor(local / 60) mod 1440, day = (floor(local / 86400) + 4) mod 7."""
    _, what, off = name.split(".")
    local = f"(+ |v context.now| {num(int(off) * 60)})"
    return f"(mod (div {local} 60) 1440)" if what == "minute" else f"(mod (+ (div {local} 86400) 4) 7)"


# --- the approved rule -------------------------------------------------------------------------------------------------

def spec_value(c, e):
    """(is it true, is it false) for an expression of SPEC.md section 5. Neither means unknown."""
    op = e["op"]
    if op == "true":
        return T, F
    if op == "false":
        return F, T
    if op == "and":
        r = [spec_value(c, a) for a in e["args"]]
        return c.all(*[t for t, _ in r]), c.any(*[f for _, f in r])
    if op == "or":
        r = [spec_value(c, a) for a in e["args"]]
        return c.any(*[t for t, _ in r]), c.all(*[f for _, f in r])
    if op == "not":
        t, f = spec_value(c, e["arg"])
        return f, t
    if op == "has":
        p = c.there(e["attr"])
        return p, c.neg(p)
    l, r = [c.var(x["attr"], F) if "attr" in x else c.const(x["lit"]) if "lit" in x else c.texts(x["lits"]) for x in (e["left"], e["right"])]
    known = c.all(*[c.there(x["attr"]) for x in (e["left"], e["right"]) if "attr" in x])
    if op in ("eq", "ne", "lt", "le", "gt", "ge"):
        v = c.compare(op, l, r)
    elif op == "in":
        v = c.member(l, r)
    elif op == "subset":
        v = c.subset(l, r)
    elif op == "overlaps":
        v = c.overlaps(l, r)
    else:
        v = c.pred({"startsWith": "starts", "endsWith": "ends", "contains": "holds"}[op], r.lit, l)
    return c.all(known, v), c.all(known, c.neg(v))


def spec_window(c, w):
    off = w.get("offset", 0)
    now = c.var("context.now", F)
    day, minute = c.var(f"time.day.{off}", F), c.var(f"time.minute.{off}", F)
    days = w.get("days", range(7))
    k = c.const
    on = lambda term: c.any(*[c.atom(f"(= {term} {d})") for d in days])
    parts = []
    if "from" in w:
        parts.append(c.compare("ge", now, k(w["from"])))
    if "until" in w:
        parts.append(c.compare("lt", now, k(w["until"])))
    s, e = w.get("start"), w.get("end")
    today, before = on(day.t), on(f"(mod (+ {day.t} 6) 7)")
    if s is None or s == e:
        parts.append(today)
    elif s < e:
        parts += [today, c.compare("ge", minute, k(s)), c.compare("lt", minute, k(e))]
    else:
        parts.append(c.any(c.all(today, c.compare("ge", minute, k(s))), c.all(before, c.compare("lt", minute, k(e)))))
    v = c.all(*parts)
    p = c.there("context.now")
    return c.all(p, v), c.all(p, c.neg(v))


def spec_parts(c, rule):
    """(does the rule cover the request, is its condition true, is it false)"""
    covers = T
    for field, names, v in (("actions", c.m.actions, c.action()), ("resourceTypes", c.m.types, c.rtype())):
        given = names if rule[field] == "*" else rule[field]
        covers = c.all(covers, c.any(*[c.compare("eq", v, c.const(x)) for x in given]))
    t, f = spec_value(c, rule.get("when", {"op": "true"}))
    if "window" in rule:
        t2, f2 = spec_window(c, rule["window"])
        t, f = c.all(t, t2), c.any(f, f2)
    return covers, t, f


def spec_fires(c, rule):
    covers, t, f = spec_parts(c, rule)
    return c.all(covers, t if rule["effect"] == "permit" else c.neg(f))


def load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)
