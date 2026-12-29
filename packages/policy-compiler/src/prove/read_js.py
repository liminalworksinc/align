"""Gives the conditions of policy.mjs (and the reader inside cedar.adapter.mjs) the meaning JavaScript gives them.

The syntax tree comes from acorn, a parser the compiler does not use (prepare.mjs writes it as JSON, without positions).
"""
import json
import re

from core import F, T, Unrecognised, V
from side import Artifact, Derived, Side, arith

COMPARE = {"===": "eq", "!==": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge"}
CLOCK = re.compile(r"time\.(day|minute)\.-?\d{1,3}")


def is_name(n, name):
    return n.get("type") == "Identifier" and n["name"] == name


def dump(n):
    return json.dumps(n, sort_keys=True)


def lit_text(n):
    if n["type"] == "Literal" and isinstance(n.get("value"), str):
        return n["value"]
    raise Unrecognised("a text constant was expected")


def text_list(n):
    if n["type"] == "ArrayExpression" and all(n["elements"]):
        return [lit_text(x) for x in n["elements"]]
    raise Unrecognised("a list of texts was expected")


def new(n, cls):
    if n["type"] == "NewExpression" and is_name(n["callee"], cls) and len(n["arguments"]) == 1:
        return n["arguments"][0]
    raise Unrecognised(f"new {cls}(...) was expected")


class Eval:
    """ev gives (value, fails). `fails` is when JavaScript would throw. A missing value is undefined."""

    def __init__(self, side, consts, facts="a", entry=None):
        self.s, self.c, self.consts, self.facts, self.entry = side, side.c, consts, facts, entry

    def truth(self, v):
        if v.kind == "bool":
            return self.c.all(self.c.neg(v.miss), v.t)
        if v.kind == "none":
            return F
        raise Unrecognised(f"{v.kind} used as a condition")

    def cond(self, n):
        v, e = self.ev(n)
        return self.truth(v), e

    def ev(self, n):
        c, k = self.c, n["type"]
        if k == "Literal" and "regex" not in n and "bigint" not in n:
            v = n["value"]
            if isinstance(v, float) and v.is_integer() and abs(v) < 2**53:
                v = int(v)
            if isinstance(v, int) and not isinstance(v, bool) and abs(v) >= 2**53:
                raise Unrecognised("a number JavaScript may not hold exactly")
            if isinstance(v, (bool, int, str)):
                return c.const(v), F
        elif k == "Identifier":
            if n["name"] == "undefined":
                return V("none", None, T), F
            if n["name"] in self.consts:
                return c.texts(self.consts[n["name"]]), F
            if n["name"] == "now" and self.entry:
                return self.s.get("context.now"), F
        elif k == "MemberExpression" and not n["optional"]:
            if n["computed"] and is_name(n["object"], self.facts):
                return self.s.get(lit_text(n["property"])), F
            if self.entry and is_name(n["object"], self.entry):
                return self.s.field(lit_text(n["property"]) if n["computed"] else n["property"]["name"]), F
        elif k == "LogicalExpression" and n["operator"] in ("&&", "||"):
            a, e1 = self.cond(n["left"])
            b, e2 = self.cond(n["right"])
            conj = n["operator"] == "&&"
            return V("bool", c.all(a, b) if conj else c.any(a, b)), c.any(e1, c.all(a if conj else c.neg(a), e2))
        elif k == "ConditionalExpression":
            q, e0 = self.cond(n["test"])
            a, e1 = self.cond(n["consequent"])
            b, e2 = self.cond(n["alternate"])
            return V("bool", c.ite(q, a, b)), c.any(e0, c.all(q, e1), c.all(c.neg(q), e2))
        elif k == "UnaryExpression":
            if n["operator"] == "!":
                t, e = self.cond(n["argument"])
                return V("bool", c.neg(t)), e
            if n["operator"] == "-" and n["argument"]["type"] == "Literal":
                v, e = self.ev(n["argument"])
                if v.kind == "int":
                    return c.const(-v.lit), e
        elif k == "BinaryExpression":
            return self.binary(n)
        elif k == "CallExpression" and not n["optional"]:
            return self.call(n)
        raise Unrecognised(f"JavaScript {k} {dump(n)[:120]}")

    def binary(self, n):
        c, op = self.c, n["operator"]
        a, e1 = self.ev(n["left"])
        b, e2 = self.ev(n["right"])
        fails = c.any(e1, e2)
        both = c.all(c.neg(a.miss), c.neg(b.miss))
        none = "none" in (a.kind, b.kind)
        if op in ("==", "!=") and (none or a.kind == b.kind):
            op += "="   # the same as the strict form when both sides have one type, or one side is undefined
        if op in ("===", "!=="):
            # Two sets are equal only when they are the same object, which no attribute and constant are.
            if a.kind == "set" and b.kind == "set":
                raise Unrecognised("=== between sets")
            t = c.all(a.miss, b.miss)
            if not none:
                t = c.any(t, c.all(both, c.compare("eq", a, b)))
            return V("bool", c.neg(t) if op == "!==" else t), fails
        if op in COMPARE:
            # undefined becomes NaN, and every comparison with NaN is false.
            return V("bool", F if none else c.all(both, c.compare(COMPARE[op], a, b))), fails
        if op in ("+", "-", "*") or op == "%":
            v = arith("mod" if op == "%" else op, a, b)
            if op == "%" and a.lo < 0:
                raise Unrecognised("% on a number that can be negative")
            return V("int", v.t, c.any(a.miss, b.miss), v.lo, v.hi), fails
        raise Unrecognised(f"JavaScript operator {op}")

    def call(self, n):
        c, f, args = self.c, n["callee"], n["arguments"]
        if f["type"] == "MemberExpression" and is_name(f["object"], "Math") and not f["computed"] and f["property"]["name"] == "floor" and len(args) == 1:
            d = args[0]
            if d["type"] == "BinaryExpression" and d["operator"] == "/":
                a, e1 = self.ev(d["left"])
                b, e2 = self.ev(d["right"])
                v = arith("div", a, b)
                # The rounded quotient has the right floor when it is nearer to the true one than 1 / b: a < 2^52 is enough.
                if a.lo < 0 or a.hi >= 2**52:
                    raise Unrecognised("a division that may round across a whole number")
                return V("int", v.t, c.any(a.miss, b.miss), v.lo, v.hi), c.any(e1, e2)
        if f["type"] == "Identifier" and f["name"] in ("subset", "overlaps") and len(args) == 2:
            (a, e1), (b, e2) = self.ev(args[0]), self.ev(args[1])
            if a.kind == b.kind == "set":
                # Walking a missing set throws; so does asking a missing set, once there is a member to ask about.
                fails = c.any(e1, e2, a.miss, b.miss)
                return V("bool", c.subset(a, b) if f["name"] == "subset" else c.overlaps(a, b)), fails
        if f["type"] == "MemberExpression" and not f["computed"] and len(args) == 1:
            m, x = f["property"]["name"], args[0]
            if f["object"]["type"] == "ArrayExpression" and m == "includes":
                v, e = self.ev(x)
                out = F
                for y in f["object"]["elements"]:
                    w, _ = self.ev(y)
                    if w.lit is None:
                        raise Unrecognised("a list that is not constant")
                    if v.kind != "none":
                        out = c.any(out, c.all(c.neg(v.miss), c.compare("eq", v, w)))
                return V("bool", out), e
            o, e = self.ev(f["object"])
            fails = c.any(e, o.miss)
            if o.kind == "none":
                return V("bool", F), T
            if o.kind == "set" and m == "has":
                v, e2 = self.ev(x)
                if v.kind == "none":
                    return V("bool", F), c.any(fails, e2)
                if v.kind == "str":
                    return V("bool", c.all(c.neg(v.miss), c.member(v, o))), c.any(fails, e2)
            if o.kind == "str" and m in ("startsWith", "endsWith", "includes"):
                return V("bool", c.pred({"startsWith": "starts", "endsWith": "ends", "includes": "holds"}[m], lit_text(x), o)), fails
        if self.entry and is_name(f, "own") and len(args) == 2 and is_name(args[0], "q") and lit_text(args[1]) == "history":
            return V("bool", c.atom("|p has history|")), F
        raise Unrecognised(f"JavaScript call {dump(f)[:120]}")


def declared(st):
    if st["type"] == "VariableDeclaration" and st["kind"] == "const" and len(st["declarations"]) == 1 and st["declarations"][0]["id"]["type"] == "Identifier":
        return st["declarations"][0]["id"]["name"], st["declarations"][0]["init"]
    return None, None


def read_common(tree, model, art, consts):
    """The declarations policy.mjs and cedar.adapter.mjs share. Returns the statements that are left, by name."""
    left, names = {}, {}
    for st in tree["body"]:
        name, init = declared(st)
        if name:
            names[name] = names.get(name, 0) + 1
        if name and re.fullmatch(r"S\d+", name):
            consts[name] = text_list(new(init, "Set"))
        elif name in ("ACTIONS", "RESOURCE_TYPES"):
            art.tables[name] = (sorted(text_list(new(init, "Set"))), sorted(model.actions if name == "ACTIONS" else model.types))
        elif name in ("ATTRIBUTES", "HISTORY"):
            want = model.attrs if name == "ATTRIBUTES" else model.history
            if init["type"] == "Literal" and init["raw"] == "null":
                art.tables[name] = (None, want)
            else:
                pairs = [text_list(x) for x in new(init, "Map")["elements"]]
                art.tables[name] = (sorted(pairs), sorted([k, t] for k, t in want.items()) if want else None)
        elif st["type"] == "FunctionDeclaration" and st["id"]["name"] == "read":
            art.frame.append(dump(reader(st, art)))
        else:
            left[name or f"#{len(left)}"] = st
    if any(k > 1 for k in names.values()) or len(art.tables) != 4:
        raise Unrecognised("a table is missing or set twice")
    return left


def read(text, model):
    art, consts = Artifact(), {}
    both = json.loads(text)
    SHAPES.update({k: dump(v) for k, v in both["shapes"].items()})
    left = read_common(both["tree"], model, art, consts)
    rules = left.pop("RULES", None)
    if not rules:
        raise Unrecognised("no RULES")
    for r in declared(rules)[1]["elements"]:
        p = {}
        if r["type"] != "ObjectExpression":
            raise Unrecognised("an entry of RULES that is not a rule")
        for x in r["properties"]:
            if x["type"] != "Property" or x["computed"] or x["kind"] != "init" or x["key"]["type"] != "Identifier" or x["key"]["name"] in p:
                raise Unrecognised("a rule in an unknown form")
            p[x["key"]["name"]] = x["value"]
        if set(p) != {"id", "effect", "applies", "when"}:
            raise Unrecognised("a rule in an unknown form")
        art.add(lit_text(p["id"]), lit_text(p["effect"]), rule(art, consts, p["applies"], p["when"]))
    art.frame += [dump(st) for st in left.values()]
    return art


def arrow(n, count):
    ps = [p.get("name") for p in n.get("params", [])]
    if n["type"] != "ArrowFunctionExpression" or not n["expression"] or n["async"] or len(ps) != count or None in ps or len(set(ps)) != count:
        raise Unrecognised("a function in an unknown form")
    return ps


class Scope(Eval):
    def __init__(self, side, action, rtype):
        super().__init__(side, {}, None)
        self.names = {action: self.c.action(), rtype: self.c.rtype()}

    def ev(self, n):
        if n["type"] == "Identifier" and n["name"] in self.names:
            return self.names[n["name"]], F
        return super().ev(n)


def rule(art, consts, applies, when):
    def fn(c, side):
        [facts] = arrow(when, 1)
        if facts in consts or facts in ("undefined", "subset", "overlaps", "Math"):
            raise Unrecognised("an argument that hides another name")
        scope, e1 = Scope(side, *arrow(applies, 2)).cond(applies["body"])
        t, e2 = Eval(side, consts, facts).cond(when["body"])
        return c.all(scope, t), c.any(e1, c.all(scope, e2))
    return fn


def is_now(st):
    name, init = declared(st)
    return name == "now" and init["type"] == "MemberExpression" and init["computed"] and is_name(init["object"], "a") and init["property"].get("value") == "context.now"


def assigned(st, op="="):
    e = st.get("expression", {})
    if st["type"] == "ExpressionStatement" and e["type"] == "AssignmentExpression" and e["operator"] == op:
        return e["left"], e["right"]
    return {}, None


def fact_name(n):
    if n.get("type") == "MemberExpression" and n["computed"] and is_name(n["object"], "a") and isinstance(n["property"].get("value"), str):
        return n["property"]["value"]
    return None


def reader(fn, art):
    """Takes the clock and the derived sums out of read(). What is left belongs to the frame."""
    keep, after = [], False
    for st in fn["body"]["body"]:
        if after and st["type"] == "IfStatement" and not st["alternate"] and st["consequent"]["type"] == "BlockStatement" and (clock_block(st, art) or derived_block(st, art)):
            continue
        keep.append(st)
        after = after or is_now(st)
    return {**fn, "body": keep}


def clock_block(st, art):
    pairs = [assigned(x) for x in st["consequent"]["body"]]
    names = [fact_name(l) for l, _ in pairs]
    if not names or not all(n and CLOCK.fullmatch(n) for n in names) or any(n in art.clock for n in names):
        return False
    for n, (_, x) in zip(names, pairs):
        def fn(c, x=x):
            ev = Eval(Side(c, Artifact()), {}, "a", "h")
            guard, e = ev.cond(st["test"])
            v, e2 = ev.ev(x)
            return guard, v, c.any(e, e2)
        art.clock[n] = fn
    return True


# JavaScript text of the fixed parts of a derived block, as acorn trees; prepare.mjs parses them.
SHAPES = {}


def derived_block(st, art):
    body = st["consequent"]["body"]
    if len(body) not in (3, 4) or body[0]["type"] != "VariableDeclaration" or body[0]["kind"] != "let" or body[1]["type"] != "ForOfStatement":
        return False
    name = fact_name(assigned(body[-1])[0])
    if not name or not name.startswith("derived.") or name in art.derived:
        return False
    start = body[0]["declarations"][0]
    loop = body[1]
    big = lambda n: n["arguments"][0] if n["type"] == "CallExpression" and is_name(n["callee"], "BigInt") and len(n["arguments"]) == 1 else None
    if len(body[0]["declarations"]) != 1 or not is_name(start["id"], "total") or dump(assigned(body[-1])[1]) != SHAPES["number"]:
        return False
    if dump({**loop, "body": None}) != SHAPES["loop"] or loop["body"]["type"] != "IfStatement" or loop["body"]["alternate"]:
        return False
    checked = len(body) == 4
    if checked and dump(body[2]) != SHAPES["check"]:
        return False
    left, add = assigned(loop["body"]["consequent"], "+=")
    if not is_name(left, "total"):
        return False
    init, plus = start["init"], None
    if big(add) is None:
        if add.get("raw") != "1" or init.get("raw") != "0":
            return False
        each = 1
    else:
        x = big(add)
        if x["type"] != "MemberExpression" or not is_name(x["object"], "h") or not x["computed"]:
            return False
        each = lit_text(x["property"])
        if init.get("raw") != "0n":
            plus = fact_name(big(init) or {})
            if plus is None:
                return False
    at = lambda c: Eval(Side(c, Artifact(), True), {}, "a", "h")
    art.derived[name] = Derived(lambda c: at(c).cond(st["test"]), lambda c: at(c).cond(loop["body"]["test"]), each, plus, checked)
    return True
