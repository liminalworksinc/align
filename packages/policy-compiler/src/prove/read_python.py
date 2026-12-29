"""Reads policy.py with Python's own parser and gives its conditions the meaning Python gives them."""
import ast
import re

from core import F, T, Unrecognised, V
from side import Artifact, Derived, Side, arith, constant_int

BINDS_LATE = re.compile(r"coding[:=]")
OPS = {ast.Eq: "eq", ast.NotEq: "ne", ast.Lt: "lt", ast.LtE: "le", ast.Gt: "gt", ast.GtE: "ge"}


def lit_text(n):
    if isinstance(n, ast.Constant) and isinstance(n.value, str):
        return n.value
    raise Unrecognised("a text constant was expected")


def text_list(n):
    if isinstance(n, (ast.List, ast.Tuple, ast.Set)):
        return [lit_text(x) for x in n.elts]
    raise Unrecognised("a list of texts was expected")


def frozen(n):
    if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "frozenset" and len(n.args) == 1 and not n.keywords:
        return text_list(n.args[0])
    raise Unrecognised("frozenset([...]) was expected")


class Eval:
    """ev gives (value, fails). `fails` is when Python would raise. A missing value is None."""

    def __init__(self, side, consts, facts="a", entry=None, parts=None):
        self.s, self.c, self.consts, self.facts, self.entry = side, side.c, consts, facts, entry
        self.parts = parts or {}   # named pieces of conditions, C1 = lambda a: ...; each is worked out once and kept

    def name_is(self, n, name):
        return isinstance(n, ast.Name) and n.id == name

    def truth(self, v):
        if v.kind == "bool":
            return self.c.all(self.c.neg(v.miss), v.t)
        if v.kind == "none":
            return F
        if v.kind == "set":
            return self.c.all(self.c.neg(v.miss), self.c.some(v.t))
        raise Unrecognised(f"{v.kind} used as a condition")

    def cond(self, n):
        v, e = self.ev(n)
        return self.truth(v), e

    def ev(self, n):
        c = self.c
        if isinstance(n, ast.Constant):
            if n.value is None:
                return V("none", None, T), F
            if isinstance(n.value, (bool, int, str)):
                return c.const(n.value), F
        elif isinstance(n, ast.Name) and n.id in self.consts:
            return c.texts(self.consts[n.id]), F
        elif isinstance(n, ast.Name) and n.id == "now" and self.entry:
            return self.s.get("context.now"), F
        elif isinstance(n, ast.BoolOp):
            conj = isinstance(n.op, ast.And)
            so_far, fails = (T if conj else F), F
            for x in n.values:
                t, e = self.cond(x)
                fails = c.any(fails, c.all(so_far if conj else c.neg(so_far), e))
                so_far = c.all(so_far, t) if conj else c.any(so_far, t)
            return V("bool", so_far), fails
        elif isinstance(n, ast.UnaryOp):
            if isinstance(n.op, ast.Not):
                t, e = self.cond(n.operand)
                return V("bool", c.neg(t)), e
            if isinstance(n.op, ast.USub) and isinstance(n.operand, ast.Constant) and type(n.operand.value) is int:
                return c.const(-n.operand.value), F
        elif isinstance(n, ast.IfExp):
            q, e0 = self.cond(n.test)
            a, e1 = self.cond(n.body)
            b, e2 = self.cond(n.orelse)
            return V("bool", c.ite(q, a, b)), c.any(e0, c.all(q, e1), c.all(c.neg(q), e2))
        elif isinstance(n, ast.Compare):
            return self.compare(n)
        elif isinstance(n, ast.Subscript):
            k = lit_text(n.slice)
            if self.name_is(n.value, self.facts):
                v = self.s.get(k)
                return V(v.kind, v.t, F, v.lo, v.hi), v.miss
            if self.entry and self.name_is(n.value, self.entry):
                return self.s.field(k), F
        elif isinstance(n, ast.Set):
            return c.texts(text_list(n)), F
        elif isinstance(n, ast.BinOp):
            a, e1 = self.ev(n.left)
            b, e2 = self.ev(n.right)
            fails = c.any(e1, e2, a.miss, b.miss)
            if a.kind == b.kind == "set":
                f = {ast.BitAnd: lambda u: c.all(a.t(u), b.t(u)), ast.BitOr: lambda u: c.any(a.t(u), b.t(u)), ast.Sub: lambda u: c.all(a.t(u), c.neg(b.t(u)))}.get(type(n.op))
                if f:
                    return V("set", f), fails
            op = {ast.Add: "+", ast.Sub: "-", ast.Mult: "*", ast.FloorDiv: "div", ast.Mod: "mod"}.get(type(n.op))
            if op:
                return arith(op, a, b), fails
        elif isinstance(n, ast.Call) and not n.keywords:
            return self.call(n)
        raise Unrecognised(f"Python {ast.unparse(n)[:80]}")

    def call(self, n):
        c = self.c
        f = n.func
        if isinstance(f, ast.Name) and f.id in self.parts and f.id != self.facts and len(n.args) == 1 and self.name_is(n.args[0], self.facts):
            got = self.parts[f.id]
            if isinstance(got, ast.Lambda):
                self.parts[f.id] = None   # a piece that asks for itself is refused below
                got = Eval(self.s, self.consts, argument(got, self.consts, self.parts), None, self.parts).ev(got.body)
                self.parts[f.id] = got
            if got is None:
                raise Unrecognised("a piece of a condition that uses itself")
            return got
        if isinstance(f, ast.Name) and f.id == "frozenset":
            return c.texts(frozen(n)), F
        if isinstance(f, ast.Attribute) and len(n.args) == 1:
            if self.name_is(f.value, self.facts) and f.attr == "get":
                return self.s.get(lit_text(n.args[0])), F
            x, e = self.ev(f.value)
            fails = c.any(e, x.miss)
            if x.kind == "none":
                return V("bool", F), T
            if f.attr in ("startswith", "endswith") and x.kind == "str":
                return V("bool", c.pred("starts" if f.attr == "startswith" else "ends", lit_text(n.args[0]), x)), fails
            if f.attr in ("isdisjoint", "issubset", "issuperset") and x.kind == "set":
                y, e2 = self.ev(n.args[0])
                fails = c.any(fails, e2, y.miss)
                if y.kind == "none":
                    return V("bool", F), T
                if y.kind == "set":
                    return V("bool", c.neg(c.overlaps(x, y)) if f.attr == "isdisjoint" else c.subset(x, y) if f.attr == "issubset" else c.subset(y, x)), fails
        raise Unrecognised(f"Python call {ast.unparse(n)[:80]}")

    def compare(self, n):
        c = self.c
        so_far, fails = T, F
        left = n.left
        for op, right in zip(n.ops, n.comparators):
            t, e = self.one(left, op, right)
            fails = c.any(fails, c.all(so_far, e))
            so_far = c.all(so_far, t)
            left = right
        return V("bool", so_far), fails

    def one(self, l, op, r):
        c = self.c
        if isinstance(op, (ast.In, ast.NotIn)):
            t, e = self.member(l, r)
            return (c.neg(t) if isinstance(op, ast.NotIn) else t), e
        a, e1 = self.ev(l)
        b, e2 = self.ev(r)
        fails = c.any(e1, e2)
        if isinstance(op, (ast.Is, ast.IsNot)):
            if b.kind == "none":
                t = a.miss
            elif a.kind == b.kind == "bool" and isinstance(r, ast.Constant):
                t = c.all(c.neg(a.miss), c.iff(a.t, b.t))
            else:
                raise Unrecognised("Python `is`")
            return (c.neg(t) if isinstance(op, ast.IsNot) else t), fails
        op = OPS.get(type(op))
        both = c.all(c.neg(a.miss), c.neg(b.miss))
        if op in ("eq", "ne"):
            t = c.all(a.miss, b.miss)
            if a.kind != "none" and b.kind != "none":
                t = c.any(t, c.all(both, c.compare("eq", a, b)))
            return (c.neg(t) if op == "ne" else t), fails
        fails = c.any(fails, a.miss, b.miss)
        if a.kind == "none" or b.kind == "none":
            return F, T
        if a.kind == b.kind == "set":
            small, big = (a, b) if op in ("le", "lt") else (b, a)
            t = c.subset(small, big)
            return (c.all(t, c.neg(c.subset(big, small))) if op in ("lt", "gt") else t), fails
        return c.compare(op, a, b), fails

    def member(self, l, r):
        c = self.c
        if self.name_is(r, self.facts):
            return self.s.has(lit_text(l)), F
        if self.entry and self.name_is(r, "q") and lit_text(l) == "history":
            return c.atom("|p has history|"), F
        a, e1 = self.ev(l)
        if isinstance(r, (ast.Tuple, ast.List, ast.Set)):
            out, fails = F, e1
            for x in r.elts:
                b, _ = self.ev(x if isinstance(x, (ast.Constant, ast.UnaryOp)) else ast.Constant(value=...))
                if b.kind == "none":
                    raise Unrecognised("None in a list")
                if a.kind != "none":
                    out = c.any(out, c.all(c.neg(a.miss), c.compare("eq", a, b)))
            return out, fails
        b, e2 = self.ev(r)
        fails = c.any(e1, e2, b.miss)
        if b.kind == "none":
            return F, T
        if b.kind == "set":
            if a.kind == "none":
                return F, fails
            if a.kind == "str":
                return c.all(c.neg(a.miss), c.member(a, b)), fails
        if b.kind == "str" and a.lit is not None and isinstance(a.lit, str):
            return c.pred("holds", a.lit, b), fails
        raise Unrecognised(f"Python `in` between {a.kind} and {b.kind}")


def argument(lam, consts, parts):
    """The one argument of a condition."""
    g = lam.args
    if len(g.args) != 1 or g.vararg or g.kwarg or g.kwonlyargs or g.posonlyargs or g.defaults:
        raise Unrecognised("the arguments of a condition")
    if g.args[0].arg in consts or g.args[0].arg in parts or g.args[0].arg == "frozenset":
        raise Unrecognised("an argument that hides another name")
    return g.args[0].arg


def dump(n):
    return ast.dump(n)


def read(text, model):
    art = Artifact()
    if any(BINDS_LATE.search(x) for x in text.split("\n")[:2]):
        raise Unrecognised("a text encoding line")
    tree = ast.parse(text)
    consts, parts, rules, seen = {}, {}, None, {}
    tables = {"ACTIONS": model.actions, "RESOURCE_TYPES": model.types, "ATTRIBUTES": model.attrs, "HISTORY": model.history}
    for st in tree.body:
        name = st.targets[0].id if isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name) else None
        if name:
            seen[name] = seen.get(name, 0) + 1
        if name and re.fullmatch(r"S\d+", name):
            consts[name] = frozen(st.value)
        elif name and re.fullmatch(r"C\d+", name) and isinstance(st.value, ast.Lambda):
            parts[name] = st.value
        elif name in ("ACTIONS", "RESOURCE_TYPES"):
            art.tables[name] = (sorted(frozen(st.value)), sorted(tables[name]))
        elif name in ("ATTRIBUTES", "HISTORY"):
            art.tables[name] = (ast.literal_eval(st.value), tables[name])
        elif name == "RULES" and isinstance(st.value, ast.List):
            rules = st.value.elts
        elif isinstance(st, ast.FunctionDef) and st.name == "_read":
            art.frame.append(dump(reader(st, art)))
        else:
            art.frame.append(dump(st))
    for n, k in seen.items():
        if k > 1:
            raise Unrecognised(f"{n} is set twice")
    if rules is None or len(art.tables) != 4:
        raise Unrecognised("a table is missing")
    for r in rules:
        if not (isinstance(r, ast.Tuple) and len(r.elts) == 5 and isinstance(r.elts[4], ast.Lambda)):
            raise Unrecognised("an entry of RULES that is not a rule")
        rid, effect, acts, types, lam = r.elts
        art.add(lit_text(rid), lit_text(effect), rule(consts, parts, text_list(acts), text_list(types), lam))
    return art


def rule(consts, parts, acts, types, lam):
    def fn(c, side):
        # Each name is filed once for every time it is listed, so a repeat would report the rule twice.
        if len(set(acts)) != len(acts) or len(set(types)) != len(types) or set(acts) - set(c.m.actions) or set(types) - set(c.m.types):
            raise Unrecognised("a repeated or unknown action or resource type")
        name = argument(lam, consts, parts)
        scope = c.all(c.any(*[c.compare("eq", c.action(), c.const(x)) for x in acts]), c.any(*[c.compare("eq", c.rtype(), c.const(x)) for x in types]))
        t, e = Eval(side, consts, name, None, dict(parts)).cond(lam.body)
        return c.all(scope, t), c.all(scope, e)
    return fn


def is_now(st):
    return dump(st) == dump(ast.parse('now = a.get("context.now")').body[0])


def reader(fn, art):
    """Takes the clock and the derived sums out of _read. What is left belongs to the frame."""
    keep, after = [], False
    for st in fn.body:
        if after and isinstance(st, ast.If) and not st.orelse:
            if clock_block(st, art) or derived_block(st, art):
                continue
        keep.append(st)
        after = after or is_now(st)
    if keep and isinstance(keep[0], ast.Expr) and isinstance(keep[0].value, ast.Constant):
        keep = keep[1:]
    new = ast.FunctionDef(name=fn.name, args=fn.args, body=keep, decorator_list=fn.decorator_list, returns=fn.returns, type_params=getattr(fn, "type_params", []))
    return new


def fact_name(st):
    t = st.targets[0] if isinstance(st, ast.Assign) and len(st.targets) == 1 else None
    if isinstance(t, ast.Subscript) and isinstance(t.value, ast.Name) and t.value.id == "a" and isinstance(t.slice, ast.Constant):
        return t.slice.value
    return None


def clock_block(st, art):
    names = [fact_name(x) for x in st.body]
    if not all(isinstance(n, str) and re.fullmatch(r"time\.(day|minute)\.-?\d{1,3}", n) for n in names) or any(n in art.clock for n in names):
        return False
    for n, x in zip(names, st.body):
        def fn(c, x=x):
            ev = Eval(Side(c, art), {}, "a", "h")
            guard, e = ev.cond(st.test)
            v, e2 = ev.ev(x.value)
            return guard, v, c.any(e, e2)
        art.clock[n] = fn
    return True


def derived_block(st, art):
    if len(st.body) != 3 or not (isinstance(st.body[0], ast.Assign) and ast.unparse(st.body[0].targets[0]) == "total"):
        return False
    name = fact_name(st.body[2])
    if not isinstance(name, str) or not name.startswith("derived.") or name in art.derived or ast.unparse(st.body[2].value) != "total":
        return False
    if ast.unparse(st.body[1]) != "if abs(total) > MAX:\n    return None":
        return False
    total, plus = st.body[0].value, None
    if isinstance(total, ast.BinOp) and isinstance(total.op, ast.Add):
        p = total.right
        if not (isinstance(p, ast.Subscript) and ast.unparse(p.value) == "a"):
            return False
        total, plus = total.left, lit_text(p.slice)
    if not (isinstance(total, ast.Call) and ast.unparse(total.func) == "sum" and len(total.args) == 1 and not total.keywords and isinstance(total.args[0], ast.GeneratorExp)):
        return False
    g = total.args[0]
    [gen] = g.generators if len(g.generators) == 1 else [None]
    if not gen or gen.is_async or ast.unparse(gen.target) != "h" or ast.unparse(gen.iter) != "q['history']" or len(gen.ifs) != 1:
        return False
    if ast.unparse(g.elt) == "1":
        each = 1
    elif isinstance(g.elt, ast.Call) and ast.unparse(g.elt.func) == "int" and len(g.elt.args) == 1 and isinstance(g.elt.args[0], ast.Subscript) and ast.unparse(g.elt.args[0].value) == "h":
        each = lit_text(g.elt.args[0].slice)
    else:
        return False
    at = lambda c: Eval(Side(c, Artifact(), True), {}, "a", "h")
    art.derived[name] = Derived(lambda c: at(c).cond(st.test), lambda c: at(c).cond(gen.ifs[0]), each, plus, True)
    return True
