"""Gives the policies of policy.cedar the meaning Cedar gives them. The trees are Cedar's own JSON form of each policy,
made by the official parser. Reading an attribute that is missing is an error, and any error is a failed proof.
The schema and the adapter beside the policies are read too.
"""
import json

import read_js
from core import F, T, Unrecognised, V, smt_text
from side import Artifact, arith

COMPARE = {"==": "eq", "!=": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge"}
CEDAR_TYPE = {"string": "String", "int": "Long", "timestamp": "Long", "bool": "Bool"}


class Eval:
    def __init__(self, side, types):
        self.s, self.c, self.types = side, side.c, types   # types: Cedar entity type -> resource type of the request

    def cond(self, e):
        v, bad = self.ev(e)
        if v.kind != "bool":
            raise Unrecognised(f"{v.kind} used as a condition")
        return v.t, bad

    def attr(self, e, name):
        if set(e) != {"Var"} or e["Var"] not in ("principal", "resource", "context") or not isinstance(name, str):
            raise Unrecognised("an attribute of something other than principal, resource or context")
        # The adapter puts the worked-out values into the context under their full names.
        return name if e["Var"] == "context" and name.startswith(("time.", "derived.")) else f"{e['Var']}.{name}"

    def is_type(self, name):
        if name not in self.types:
            return F
        return self.c.compare("eq", self.c.rtype(), self.c.const(self.types[name]))

    def is_action(self, ent):
        if set(ent) != {"type", "id"} or ent["type"] != "Action":
            raise Unrecognised("an action of another kind")
        return self.c.compare("eq", self.c.action(), self.c.const(ent["id"]))

    def ev(self, e):
        c = self.c
        if len(e) != 1:
            raise Unrecognised("a Cedar expression")
        [(k, x)] = e.items()
        if k == "Value":
            if isinstance(x, int) and abs(x) >= 2**53:
                raise Unrecognised("a number the parser may have rounded")
            if isinstance(x, (bool, int, str)):
                return c.const(x), F
        elif k == "Set":
            vals = [self.ev(y)[0] for y in x]
            if any(v.lit is None for v in vals) or len({v.kind for v in vals}) != 1:
                raise Unrecognised("a set that is not constant")
            if vals[0].kind == "str":
                return c.texts([v.lit for v in vals]), F
            return V("numbers", vals), F
        elif k in ("&&", "||"):
            (a, e1), (b, e2) = self.cond(x["left"]), self.cond(x["right"])
            go_on = a if k == "&&" else c.neg(a)
            return V("bool", c.all(a, b) if k == "&&" else c.any(a, b)), c.any(e1, c.all(go_on, e2))
        elif k == "!":
            a, bad = self.cond(x["arg"])
            return V("bool", c.neg(a)), bad
        elif k == "neg":
            a, bad = self.ev(x["arg"])
            return arith("-", c.const(0), a), bad
        elif k == "if-then-else":
            (q, e0), (a, e1), (b, e2) = self.cond(x["if"]), self.cond(x["then"]), self.cond(x["else"])
            return V("bool", c.ite(q, a, b)), c.any(e0, c.all(q, e1), c.all(c.neg(q), e2))
        elif k == "has":
            return V("bool", self.s.has(self.attr(x["left"], x["attr"]))), F
        elif k == ".":
            v = self.s.get(self.attr(x["left"], x["attr"]))
            if v.kind == "none":
                raise Unrecognised("an attribute that is not declared")
            return V(v.kind, v.t, F, v.lo, v.hi), v.miss
        elif k == "is" and set(x) == {"left", "entity_type"} and x["left"] == {"Var": "resource"}:
            return V("bool", self.is_type(x["entity_type"])), F
        elif k in ("==", "in") and x["left"] == {"Var": "action"} and set(x["right"]) == {"Value"} and isinstance(x["right"]["Value"], dict):
            return V("bool", self.is_action(x["right"]["Value"]["__entity"])), F
        elif k in COMPARE or k in ("contains", "containsAll", "containsAny", "+", "-", "*"):
            (a, e1), (b, e2) = self.ev(x["left"]), self.ev(x["right"])
            bad = c.any(e1, e2)
            if k in COMPARE:
                return V("bool", c.compare(COMPARE[k], a, b)), bad
            if k in "+-*":
                return arith(k, a, b), bad
            if k == "contains" and a.kind == "numbers" and b.kind == "int":
                return V("bool", c.any(*[c.compare("eq", b, v) for v in a.t])), bad
            if k == "contains" and a.kind == "set" and b.kind == "str":
                return V("bool", c.member(b, a)), bad
            if a.kind == b.kind == "set" and k != "contains":
                return V("bool", c.subset(b, a) if k == "containsAll" else c.overlaps(a, b)), bad
        elif k == "isEmpty":
            a, bad = self.ev(x["arg"])
            if a.kind == "set":
                return V("bool", c.neg(c.some(a.t))), bad
        elif k == "like":
            a, bad = self.ev(x["left"])
            if a.kind == "str":
                return V("bool", self.like(a, x["pattern"])), bad
        raise Unrecognised(f"Cedar {k}")

    def like(self, a, pattern):
        c, parts = self.c, [""]
        for p in pattern:
            if p == "Wildcard":
                if len(parts) == 1 or parts[-1]:
                    parts.append("")
            else:
                parts[-1] += p["Literal"]
        # parts are the texts between wildcards, so *x* is ["", "x", ""].
        if len(parts) == 1:
            return c.same(a.t, c.lit(parts[0]))
        full = [p for p in parts if p]
        if not full:
            return T
        if len(full) == 1:
            if len(parts) == 3 and parts[1]:
                return c.pred("holds", full[0], a)
            if len(parts) == 2:
                return c.pred("starts" if parts[0] else "ends", full[0], a)
        steps = []
        for i, p in enumerate(parts):
            steps += (["re.all"] if i else []) + ([f"(str.to_re {smt_text(p)})"] if p else [])
        return c.atom(c.fun("|like " + json.dumps(parts).replace("|", "\\u007c").replace("\\", "/") + "|", f"(str.in_re x (re.++ {' '.join(steps)}))", "Bool", a.t))


def policy(p, types):
    def fn(c, side):
        ev = Eval(side, types)
        if p["principal"] not in ({"op": "All"}, {"op": "is", "entity_type": "Subject"}):
            raise Unrecognised("a limit on the principal")
        a, r = p["action"], p["resource"]
        act = T if a == {"op": "All"} else ev.is_action(a["entity"]) if set(a) == {"op", "entity"} and a["op"] in ("==", "in") else c.any(*[ev.is_action(x) for x in a["entities"]]) if set(a) == {"op", "entities"} else None
        res = T if r == {"op": "All"} else ev.is_type(r["entity_type"]) if set(r) == {"op", "entity_type"} and r["op"] == "is" else None
        if act is None or res is None:
            raise Unrecognised("the scope of a policy")
        so_far, bad = c.all(act, res), F
        for w in p["conditions"]:
            if set(w) != {"kind", "body"} or w["kind"] not in ("when", "unless"):
                raise Unrecognised("a condition of another kind")
            t, e = ev.cond(w["body"])
            bad = c.any(bad, c.all(so_far, e))
            so_far = c.all(so_far, t if w["kind"] == "when" else c.neg(t))
        return so_far, bad
    return fn


def record(attrs):
    out = {}
    for k, t in attrs.items():
        kind = {"type": "Set", "element": {"type": "EntityOrCommon", "name": "String"}} if t == "set" else {"type": "EntityOrCommon", "name": CEDAR_TYPE[t]}
        out[k] = {**kind, "required": False}
    return out


def schema(model, types, clock):
    """The schema SPEC.md calls for: every declared attribute, all optional, and the worked-out values in the context."""
    part = lambda ns: record({k.split(".", 1)[1]: t for k, t in model.attrs.items() if k.startswith(ns + ".")})
    context = {**part("context"), **record({n: "int" for n in [*model.derived, *clock]})}
    return {"entities": {"Subject": part("principal"), **{t: part("resource") for t in types}},
            "actions": {a: {"principal": ["Subject"], "resource": sorted(types), "context": context} for a in model.actions}}


def found_schema(j):
    if set(j) != {""} or set(j[""]) != {"entityTypes", "actions"}:
        raise Unrecognised("a schema with name spaces or common types")
    ents, acts = {}, {}
    for n, e in j[""]["entityTypes"].items():
        if set(e) - {"shape"}:
            raise Unrecognised("an entity type with more than attributes")
        ents[n] = e.get("shape", {}).get("attributes", {})
    for n, a in j[""]["actions"].items():
        to = a["appliesTo"]
        if set(a) != {"appliesTo"} or set(to) - {"resourceTypes", "principalTypes", "context"}:
            raise Unrecognised("an action with more than its types and context")
        acts[n] = {"principal": to["principalTypes"], "resource": sorted(to["resourceTypes"]), "context": to.get("context", {}).get("attributes", {})}
    return {"entities": ents, "actions": acts}


def read(text, model):
    j = json.loads(text)
    art = Artifact()
    read_js.SHAPES.update({k: read_js.dump(v) for k, v in j["shapes"].items()})
    left = read_js.read_common(j["adapter"], model, art, {})
    pairs = [read_js.text_list(x) for x in read_js.new(read_js.declared(left.pop("TYPES"))[1], "Map")["elements"]]
    types = {t: r for r, t in pairs}
    if len(types) != len(pairs) or "Subject" in types or "Action" in types:
        raise Unrecognised("two resource types with one Cedar name")
    art.tables["TYPES"] = (sorted(r for r, _ in pairs), sorted(model.types))
    art.tables["schema"] = (found_schema(j["schema"]), schema(model, types, art.clock))
    art.frame += [read_js.dump(st) for st in left.values()]
    for p in j["policies"]:
        if set(p) != {"effect", "principal", "action", "resource", "conditions", "annotations"}:
            raise Unrecognised("a policy with parts of another kind")
        art.add(p["annotations"].get("id"), p["effect"], policy(p, types))
    return art
