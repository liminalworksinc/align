"""Gives the rules of policy.rego the meaning OPA gives them. The syntax tree is the one OPA's own parser makes
(rego/main.go), before any compiler step. A missing value is "undefined": a statement that meets one does not hold.
"""
import json
import re

from core import F, T, Unrecognised, V
from side import Artifact, Derived, Side, arith

ORDERLESS = True   # the order of rules in a Rego module has no meaning
COMPARE = {"equal": "eq", "eq": "eq", "neq": "ne", "lt": "lt", "lte": "le", "gt": "gt", "gte": "ge"}


def var(t):
    return t["value"] if t["type"] == "var" else None


def path(t):
    """input.principal["id"] as ["input", "principal", "id"]; None when a step is not constant."""
    if t["type"] == "var":
        return [t["value"]]
    if t["type"] != "ref" or t["value"][0]["type"] != "var" or any(x["type"] != "string" for x in t["value"][1:]):
        return None
    return [x["value"] for x in t["value"]]


def shape(node, need, may=()):
    if not set(need) <= set(node) or set(node) - set(need) - set(may):
        raise Unrecognised(f"Rego with {sorted(set(node) ^ set(need))}")


def member_decl(st):
    """The two sides of `some x in xs`."""
    shape(st, ["index", "terms"])
    d = st["terms"]
    if isinstance(d, dict) and len(d.get("symbols", [])) == 1 and d["symbols"][0]["type"] == "call":
        f, *args = d["symbols"][0]["value"]
        if path(f) == ["internal", "member_2"] and var(args[0]):
            return var(args[0]), args[1]
    raise Unrecognised("a declaration of a variable")


class Eval:
    def __init__(self, side, art, entry=None):
        self.s, self.c, self.art, self.entry, self.memo, self.open = side, side.c, art, entry, {}, set()

    def holds(self, body):
        return self.c.all(*[self.statement(st) for st in body])

    def statement(self, st):
        shape(st, ["index", "terms"], ["negated", "generated"])
        no = st.get("negated", False)
        terms = st["terms"]
        if isinstance(terms, list):
            if no:
                for x in terms[1:]:
                    self.settled(x)
            v = self.call(terms)
        elif "type" in terms:
            v = self.ev(terms)
        else:
            raise Unrecognised("a declaration of a variable")
        t = v.t if v.kind == "bool" else F if v.kind == "none" else T
        t = self.c.all(self.c.neg(v.miss), t)
        return self.c.neg(t) if no else t

    def settled(self, x):
        """OPA may work out a call inside a negated statement before the "not", so such a call must always have a value."""
        if x["type"] == "call" and self.ev(x).miss != F:
            raise Unrecognised("a call under not that may have no value")

    def rule(self, name):
        if name not in self.memo:
            if name in self.open or name not in self.art.helpers:
                raise Unrecognised(f"Rego name {name}")
            self.open.add(name)
            self.memo[name] = self.c.any(*[self.holds(b) for b in self.art.helpers[name]])
            self.open.discard(name)
        return self.memo[name]

    def ev(self, x):
        c, k = self.c, x["type"]
        if k in ("string", "boolean"):
            return c.const(x["value"])
        if k == "number":
            if type(x["value"]) is not int:
                raise Unrecognised("a number that is not whole")
            return c.const(x["value"])
        if k == "set":
            if all(y["type"] == "string" for y in x["value"]):
                return c.texts([y["value"] for y in x["value"]])
            raise Unrecognised("a set of something other than text")
        if k == "setcomprehension":
            body = x["value"]["body"]
            if len(body) == 1:
                name, src = member_decl(body[0])
                if var(x["value"]["term"]) == name:
                    s = self.ev(src)
                    if s.kind == "none":
                        return V("set", lambda u: F)
                    if s.kind in ("set", "list"):
                        return V("set", lambda u: c.all(c.neg(s.miss), s.t(u)))   # nothing to walk over gives the empty set
        if k in ("var", "ref"):
            return self.name(x)
        if k == "call":
            return self.call(x["value"])
        raise Unrecognised(f"Rego {k}")

    def name(self, x):
        c, p = self.c, path(x)
        if not p:
            raise Unrecognised("a reference that is not constant")
        if self.entry and p[0] == self.entry and len(p) == 2:
            return self.s.field(p[1])
        if p[0] == "input":
            if p == ["input", "action"]:
                return c.action()
            if p == ["input", "resourceType"]:
                return c.rtype()
            if len(p) == 3 and p[1] in ("principal", "resource", "context"):
                v = self.s.get(f"{p[1]}.{p[2]}")
                return V("list", v.t, v.miss) if v.kind == "set" else v
        elif p[0] == "worked_out" and len(p) == 2:
            fact = self.art.worked.get(p[1])
            return V("bool", self.s.has(fact)) if fact else V("none", None, T)
        elif len(p) == 1:
            if p[0] in ("well_formed", "readable"):
                return V("bool", T)   # rule() makes sure that every rule asks for well_formed itself
            if p[0] == "has_history":
                return V("bool", c.atom("|p has history|"))
            if p[0] in self.art.facts:
                return self.s.get(self.art.facts[p[0]])
            return V("bool", self.rule(p[0]))
        raise Unrecognised(f"Rego name {'.'.join(p)}")

    def call(self, terms):
        c, f, args = self.c, path(terms[0]), terms[1:]
        f = ".".join(f or ["?"])
        if f == "present" and len(args) == 2 and all(a["type"] == "string" for a in args):
            return V("bool", self.s.has(f"{args[0]['value']}.{args[1]['value']}"))
        if f in COMPARE and len(args) == 2:
            n = self.emptiness(COMPARE[f], *args)
            if n is not None:
                return V("bool", n)
        if f == "floor" and len(args) == 1 and args[0]["type"] == "call" and path(args[0]["value"][0]) == ["div"]:
            a, b = self.ev(args[0]["value"][1]), self.ev(args[0]["value"][2])
            v = arith("div", a, b)
            # The quotient is rounded; its floor is still right when a < 2^52, because it is then nearer than 1 / b.
            if a.lo < 0 or a.hi >= 2**52:
                raise Unrecognised("a division that may round across a whole number")
            return V("int", v.t, c.any(a.miss, b.miss), v.lo, v.hi)
        if len(args) != 2:
            raise Unrecognised(f"Rego call {f}")
        if f == "internal.member_2" and args[1]["type"] == "set" and all(y["type"] == "number" for y in args[1]["value"]):
            a = self.ev(args[0])
            # OPA looks a number up by its text form, and an input may write 3 as 3.0. Clock values are always plain.
            if a.kind != "int" or "|v time." not in a.t:
                raise Unrecognised("a number looked up in a set")
            return V("bool", c.any(*[c.compare("eq", a, self.ev(y)) for y in args[1]["value"]]), a.miss)
        a, b = self.ev(args[0]), self.ev(args[1])
        miss = c.any(a.miss, b.miss)
        if "none" in (a.kind, b.kind):
            return V("none", None, T)
        if f in COMPARE:
            return V("bool", c.compare(COMPARE[f], a, b), miss)
        if f == "internal.member_2" and b.kind in ("set", "list"):
            if a.kind == "str":
                return V("bool", c.member(a, b), miss)
            if a.kind in ("action", "type") and args[1]["type"] == "set":
                return V("bool", c.any(*[c.compare("eq", a, self.ev(y)) for y in args[1]["value"]]), miss)
        if f in ("startswith", "endswith", "contains") and b.lit is not None:
            return V("bool", c.pred({"startswith": "starts", "endswith": "ends", "contains": "holds"}[f], b.lit, a), miss)
        if a.kind == b.kind == "set" and f in ("minus", "and", "or"):
            return V("set", {"minus": lambda u: c.all(a.t(u), c.neg(b.t(u))), "and": lambda u: c.all(a.t(u), b.t(u)), "or": lambda u: c.any(a.t(u), b.t(u))}[f], miss)
        if f in ("plus", "minus", "mul", "rem"):
            v = arith({"plus": "+", "minus": "-", "mul": "*", "rem": "mod"}[f], a, b)
            if f == "rem" and a.lo < 0:
                raise Unrecognised("% on a number that can be negative")
            return V("int", v.t, miss, v.lo, v.hi)
        raise Unrecognised(f"Rego call {f} on {a.kind} and {b.kind}")

    def emptiness(self, op, a, b):
        """count(set) compared with 0 or 1, when that only asks whether the set is empty."""
        if a["type"] != "call" or path(a["value"][0]) != ["count"] or b["type"] != "number":
            return None
        some = {("eq", 0): False, ("ne", 0): True, ("gt", 0): True, ("ge", 1): True, ("lt", 1): False, ("le", 0): False}.get((op, b["value"]))
        s = self.ev(a["value"][1])
        if some is None or s.kind != "set" or s.miss != F:
            raise Unrecognised("a count used for more than emptiness")
        t = self.c.some(s.t)
        return t if some else self.c.neg(t)


def plain_head(h):
    return h.get("name") if set(h) <= {"name", "ref", "value", "assign"} and h.get("ref") == [{"type": "var", "value": h.get("name")}] else None


def read(text, model):
    tree = json.loads(text)
    art = Artifact()
    art.helpers, art.facts, art.worked = {}, {}, {}
    if set(tree) - {"package", "imports", "rules", "comments", "annotations"} or "annotations" in tree:
        raise Unrecognised("parts of a module other than rules")
    art.frame.append(json.dumps([tree["package"], tree.get("imports")], sort_keys=True))
    clock = {f"time_{w}_{str(o).replace('-', 'm')}": f"time.{w}.{o}" for w in ("day", "minute") for o in range(-840, 841)}
    sums = {"derived_" + n[8:]: n for n in model.derived}
    tables = {"attribute_types": model.attrs, "history_types": model.history}
    fired = []
    for r in tree["rules"]:
        h, name = r["head"], r["head"].get("name")
        only = set(r) == {"head", "body"}
        plain = plain_head(h) if only else None
        key = h.get("key", {})
        if only and name in ("fired_permit", "fired_forbid") and key.get("type") == "string" and set(h) == {"name", "ref", "key"}:
            fired.append((key["value"], name[6:], r["body"]))
        elif plain and re.fullmatch(r"c\d+", plain) and h["value"] == {"type": "boolean", "value": True} and not h.get("assign"):
            art.helpers.setdefault(plain, []).append(r["body"])
        elif plain in clock and plain not in art.facts:
            art.facts[plain] = clock[plain]
            art.clock[clock[plain]] = clock_rule(h["value"], r["body"])
        elif plain in sums and plain not in art.facts and h.get("assign"):
            art.facts[plain] = sums[plain]
            art.derived[sums[plain]] = derived(h["value"], r["body"])
        elif plain in tables and plain not in art.tables and h["value"]["type"] == "object":
            pairs = [(k["value"], v["value"]) for k, v in h["value"]["value"]]
            art.tables[plain] = (dict(pairs) if len(dict(pairs)) == len(pairs) else None, tables[plain])
        elif only and name == "worked_out" and key.get("type") == "string" and key["value"] not in art.worked and (v := number_test(r["body"])):
            art.worked[key["value"]] = {**clock, **sums}.get(v, v)
        else:
            art.frame.append(json.dumps(r, sort_keys=True))
    names = set(art.facts.values())
    for k, v in art.worked.items():
        if v not in names:
            raise Unrecognised(f"worked_out names {v}")
    for rid, effect, body in fired:
        art.add(rid, effect, rule(art, body))
    return art


def number_test(body):
    if len(body) == 1 and set(body[0]) == {"index", "terms"} and isinstance(body[0]["terms"], list) and path(body[0]["terms"][0]) == ["is_number"]:
        return var(body[0]["terms"][1])
    return None


def is_name(st, name):
    return set(st) == {"index", "terms"} and isinstance(st["terms"], dict) and st["terms"] == {"type": "var", "value": name}


def rule(art, body):
    def fn(c, side):
        if not any(is_name(st, "well_formed") for st in body):
            raise Unrecognised("a rule that does not ask for well_formed")
        return Eval(side, art).holds(body), F
    return fn


def empty():
    a = Artifact()
    a.helpers, a.facts, a.worked = {}, {}, {}
    return a


def clock_rule(value, body):
    def fn(c):
        ev = Eval(Side(c, Artifact()), empty())
        v = ev.ev(value)
        return c.all(ev.holds(body), c.neg(v.miss)), v, F
    return fn


def derived(value, body):
    plus = None
    if value["type"] == "call" and path(value["value"][0]) == ["plus"]:
        p = path(value["value"][2]) or []
        if len(p) != 3 or p[0] != "input":
            raise Unrecognised("what a derived value adds")
        plus, value = f"{p[1]}.{p[2]}", value["value"][1]
    if value["type"] != "call" or value["value"][1]["type"] != "arraycomprehension":
        raise Unrecognised("a derived value")
    how, comp = path(value["value"][0]), value["value"][1]["value"]
    name, src = member_decl(comp["body"][0])
    if path(src) != ["input", "history"] or name in ("input", "data"):
        raise Unrecognised("the source of a derived value")
    if how == ["count"] and comp["term"] == {"type": "number", "value": 1}:
        each = 1
    elif how == ["sum"] and (path(comp["term"]) or [None])[0] == name and len(path(comp["term"])) == 2:
        each = path(comp["term"])[1]
    else:
        raise Unrecognised("what a derived value adds up")
    at = lambda c: Eval(Side(c, Artifact(), True), empty(), name)

    def guard(c):
        g = at(c).holds(body)
        return (c.all(g, c.there(plus)) if plus else g), F
    return Derived(guard, lambda c: (at(c).holds(comp["body"][1:]), F), each, plus, True)
