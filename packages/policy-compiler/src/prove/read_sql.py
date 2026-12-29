"""Reads policy.sql with a small strict parser that follows SQLite's own grammar and order of operators, and gives the
conditions SQLite's meaning: true, false or NULL. Anything outside the subset below is refused, never guessed.
"""
import re

from core import F, T, Unrecognised, V
from side import Artifact, Derived, Side, arith

TOKEN = re.compile(r"""\s+|--[^\n]*|(?P<blob>[xX]'[0-9A-Fa-f]*')|(?P<text>'(?:[^']|'')*')|(?P<quoted>"(?:[^"]|"")*")|(?P<num>\d+(?![\w.]))|(?P<word>[A-Za-z_][A-Za-z0-9_]*)|(?P<op><>|<=|>=|==|!=|\|\||[-+*/%<>=(),.;])""")
KEY = set("SELECT FROM WHERE AND OR NOT IN IS NULL EXISTS CASE WHEN THEN ELSE END AS CAST BETWEEN VALUES INSERT INTO CREATE TABLE INDEX DROP ORDER BY".split())


def tokens(text):
    if "\x00" in text:
        raise Unrecognised("SQL text with a zero character")
    out, at = [], 0
    while at < len(text):
        if text.startswith("/*", at):   # inside a text or a name these two characters are harmless
            raise Unrecognised("SQL text with a block comment")
        m = TOKEN.match(text, at)
        if not m:
            raise Unrecognised(f"SQL near {text[at:at + 40]!r}")
        at = m.end()
        k = m.lastgroup
        if k == "text":
            out.append(("text", m[k][1:-1].replace("''", "'")))
        elif k == "quoted":
            out.append(("name", m[k][1:-1].replace('""', '"')))
        elif k == "num":
            out.append(("num", int(m[k])))
        elif k == "word":
            w = m[k].upper()
            out.append(("key", w) if w in KEY else ("name", m[k].lower()))
        elif k:
            out.append((k, m[k]))
    return out


class Parser:
    """Loosest to tightest, as in the SQLite documentation: OR, AND, NOT, (= <> IS IN BETWEEN), (< <= > >=), (+ -), (* / %)."""

    def __init__(self, toks):
        self.t, self.i = toks, 0

    def peek(self, k=0):
        return self.t[self.i + k] if self.i + k < len(self.t) else ("end", "")

    def take(self, *want):
        for w in want:
            if self.peek() != w:
                raise Unrecognised(f"SQL {self.peek()[1]!r} where {w[1]!r} was expected")
            self.i += 1

    def skip(self, w):
        if self.peek() == w:
            self.i += 1
            return True
        return False

    def key(self, *ks):
        return all(self.peek(j) == ("key", k) for j, k in enumerate(ks))

    def expr(self):
        a = self.conj()
        while self.skip(("key", "OR")):
            a = ("or", a, self.conj())
        return a

    def conj(self):
        a = self.neg()
        while self.skip(("key", "AND")):
            a = ("and", a, self.neg())
        return a

    def neg(self):
        if self.key("NOT"):
            self.i += 1
            return ("not", self.neg())
        return self.equal()

    def equal(self):
        a = self.order()
        while True:
            k, w = self.peek()
            if k == "op" and w in ("=", "==", "<>", "!="):
                self.i += 1
                a = ("cmp", "eq" if w[0] == "=" else "ne", a, self.order())
            elif self.key("IS"):
                self.i += 1
                no = self.skip(("key", "NOT"))
                self.take(("key", "NULL"))
                a = ("null", a)
                a = ("not", a) if no else a
            elif self.key("IN") or self.key("NOT", "IN"):
                no = self.skip(("key", "NOT"))
                self.i += 1
                a = ("in", a, self.source())
                a = ("not", a) if no else a
            elif self.key("BETWEEN") or self.key("NOT", "BETWEEN"):
                no = self.skip(("key", "NOT"))
                self.i += 1
                lo = self.order()
                self.take(("key", "AND"))
                a = ("and", ("cmp", "ge", a, lo), ("cmp", "le", a, self.order()))
                a = ("not", a) if no else a
            else:
                return a

    def order(self):
        a = self.sum()
        while self.peek()[0] == "op" and self.peek()[1] in ("<", "<=", ">", ">="):
            w = self.peek()[1]
            self.i += 1
            a = ("cmp", {"<": "lt", "<=": "le", ">": "gt", ">=": "ge"}[w], a, self.sum())
        return a

    def sum(self):
        a = self.product()
        while self.peek() in (("op", "+"), ("op", "-")):
            w = self.peek()[1]
            self.i += 1
            a = ("arith", w, a, self.product())
        return a

    def product(self):
        a = self.joined()
        while self.peek() in (("op", "*"), ("op", "/"), ("op", "%")):
            w = self.peek()[1]
            self.i += 1
            a = ("arith", w, a, self.joined())
        return a

    def joined(self):
        """Text put together from constants, with ||."""
        a = self.unit()
        while self.skip(("op", "||")):
            b = self.unit()
            if a[0] != "text" or b[0] != "text":
                raise Unrecognised("|| on something other than constant text")
            a = ("text", a[1] + b[1])
        return a

    def list(self, one):
        out = [one()]
        while self.skip(("op", ",")):
            out.append(one())
        self.take(("op", ")"))
        return out

    def source(self):
        """What follows IN: a list of constants, or SELECT alias.value FROM source alias."""
        self.take(("op", "("))
        if not self.key("SELECT"):
            return ("list", self.list(self.expr))
        self.i += 1
        a = self.unit()
        src, alias = self.frm()
        self.take(("op", ")"))
        if a != ("col", alias, "value"):
            raise Unrecognised("a sub-select after IN")
        return src

    def frm(self):
        self.take(("key", "FROM"))
        if self.skip(("op", "(")):
            self.take(("key", "SELECT"), ("name", "column1"), ("key", "AS"), ("name", "value"), ("key", "FROM"), ("op", "("), ("key", "VALUES"))

            def row():
                self.take(("op", "("))
                [x] = self.list(self.expr)
                return x
            src = ("list", self.list(row))
            self.take(("op", ")"))
        else:
            self.take(("name", "json_each"), ("op", "("))
            [x] = self.list(self.expr)
            src = ("each", x)
        k, alias = self.peek()
        if k != "name":
            raise Unrecognised("a source without a name")
        self.i += 1
        return src, alias

    def unit(self):
        k, w = self.peek()
        self.i += 1
        if k in ("num", "text"):
            return (k, w)
        if (k, w) == ("op", "-") and self.peek()[0] == "num":
            self.i += 1
            return ("num", -self.t[self.i - 1][1])
        if (k, w) == ("op", "("):
            if self.key("SELECT"):
                self.i += 1
                what = self.expr()
                src, alias = self.frm()
                self.take(("key", "WHERE"))
                cond = self.expr()
                self.take(("op", ")"))
                return ("select", what, src, alias, cond)
            a = self.expr()
            self.take(("op", ")"))
            return a
        if (k, w) == ("key", "NULL"):
            return ("nothing",)
        if (k, w) == ("key", "EXISTS"):
            self.take(("op", "("), ("key", "SELECT"))
            if self.peek()[0] != "num":   # EXISTS asks only whether there is a row
                raise Unrecognised("EXISTS over something other than SELECT 1")
            self.i += 1
            src, alias = self.frm()
            cond = self.expr() if self.skip(("key", "WHERE")) else ("num", 1)
            self.take(("op", ")"))
            return ("exists", src, alias, cond)
        if (k, w) == ("key", "CAST"):
            self.take(("op", "("))
            a = self.expr()
            self.take(("key", "AS"), ("name", "integer"), ("op", ")"))
            return ("whole", a)
        if (k, w) == ("key", "CASE"):
            arms = []
            while self.skip(("key", "WHEN")):
                q = self.expr()
                self.take(("key", "THEN"))
                arms.append((q, self.expr()))
            other = self.expr() if self.skip(("key", "ELSE")) else ("nothing",)
            self.take(("key", "END"))
            return ("case", arms, other)
        if k == "name":
            if self.skip(("op", "(")):
                if self.peek() == ("op", "*"):
                    self.i += 1
                    self.take(("op", ")"))
                    return ("call", w, ["*"])
                args = self.list(self.expr)
                if w == "char" and all(a[0] == "num" and 0 < a[1] < 0xD800 for a in args):
                    return ("text", "".join(chr(a[1]) for a in args))
                return ("call", w, args)
            if self.skip(("op", ".")):
                k2, w2 = self.peek()
                self.i += 1
                if k2 != "name":
                    raise Unrecognised("a column name")
                return ("col", w, w2)
            return ("col", None, w)
        raise Unrecognised(f"SQL near {w!r}")


class Eval:
    def __init__(self, side, cols, entry=False):
        self.s, self.c, self.cols, self.bound, self.entry = side, side.c, cols, {}, entry   # cols: column name -> attribute

    def truth(self, v):
        """WHERE keeps a row only when the condition is true, not when it is NULL."""
        c = self.c
        if v.kind == "none":
            return F
        if v.kind == "bool":
            return c.all(c.neg(v.miss), v.t)
        if v.kind == "int":
            return c.all(c.neg(v.miss), c.neg(c.compare("eq", v, c.const(0))))
        raise Unrecognised(f"{v.kind} used as a condition")

    def pair(self, e):
        v = self.ev(e)
        t = self.truth(v)
        return t, F if v.kind == "none" else self.c.all(self.c.neg(v.miss), self.c.neg(t))

    def three(self, t, f):
        return V("bool", t, self.c.neg(self.c.any(t, f)))

    def number(self, v):
        """SQLite keeps true and false as 1 and 0."""
        if v.kind != "bool":
            return v
        if v.t < 2:
            return self.c.const(1 if v.t == T else 0)
        n = self.c.nodes[v.t]
        if n[0] != "atom":
            raise Unrecognised("a condition used as a number")
        return V("int", f"(ite {n[1]} 1 0)", v.miss, 0, 1)

    def ev(self, e):
        c, k = self.c, e[0]
        if k in ("num", "text"):
            return c.const(e[1])
        if k == "known":
            return self.s.get(e[1])
        if k == "nothing":
            return V("none", None, T)
        if k == "col":
            return self.column(e)
        if k == "and":
            (t1, f1), (t2, f2) = self.pair(e[1]), self.pair(e[2])
            return self.three(c.all(t1, t2), c.any(f1, f2))
        if k == "or":
            (t1, f1), (t2, f2) = self.pair(e[1]), self.pair(e[2])
            return self.three(c.any(t1, t2), c.all(f1, f2))
        if k == "not":
            t, f = self.pair(e[1])
            return self.three(f, t)
        if k == "null":
            return V("bool", self.ev(e[1]).miss)
        if k == "cmp":
            return self.compare(e)
        if k == "arith":
            a, b = self.number(self.ev(e[2])), self.number(self.ev(e[3]))
            v = arith({"/": "div", "%": "mod"}.get(e[1], e[1]), a, b)
            if e[1] in "/%" and a.lo < 0:
                raise Unrecognised("division of a number that can be negative")
            return V("int", v.t, c.any(a.miss, b.miss), v.lo, v.hi)
        if k == "whole":
            v = self.ev(e[1])
            if v.kind == "int":
                return v
        if k == "case":
            before, t, f = T, F, F
            for q, x in [*e[1], (("num", 1), e[2])]:
                hit = self.truth(self.ev(q))
                a, b = self.pair(x)
                t, f = c.any(t, c.all(before, hit, a)), c.any(f, c.all(before, hit, b))
                before = c.all(before, c.neg(hit))
            return self.three(t, f)
        if k == "in":
            return self.within(e[1], e[2])
        if k == "exists":
            src, alias, cond = e[1:]
            if alias in self.bound:
                raise Unrecognised("a source name used twice")
            s = self.set_of(src)

            def holds(u):
                self.bound[alias] = u
                try:
                    return c.all(s(u), self.truth(self.ev(cond)))
                finally:
                    del self.bound[alias]
            return V("bool", c.some(holds))
        if k == "call":
            return self.call(e)
        raise Unrecognised(f"SQL {k}")

    def set_of(self, src):
        c = self.c
        if src[0] == "list":
            s = [self.ev(x) for x in src[1]]
            if any(x.kind != "str" or x.lit is None for x in s):
                raise Unrecognised("a list that is not constant text")
            return lambda u: c.any(*[c.same(u, x.t) for x in s])
        v = self.ev(src[1])
        if v.kind != "set":
            raise Unrecognised(f"json_each of {v.kind}")
        return lambda u: c.all(c.neg(v.miss), v.t(u))   # json_each(NULL) has no rows

    def within(self, x, src):
        c, a = self.c, self.ev(x)
        if src[0] == "list":
            out = F
            for y in src[1]:
                b = self.ev(y)
                if b.lit is None:
                    raise Unrecognised("a list that is not constant")
                out = c.any(out, self.pick("eq", a, b))
            return V("bool", out, a.miss)
        if a.kind != "str" or a.miss != F:
            raise Unrecognised("IN with a sub-select and a value that can be NULL")
        return V("bool", self.set_of(src)(a.t))

    def column(self, e):
        c, alias, name = self.c, e[1], e[2]
        if alias is not None:
            if name == "value" and alias in self.bound:
                return V("str", self.bound[alias])
            if self.entry and (alias, name) == ("a", "history"):
                return V("history", None, c.neg(c.atom("|p has history|")))
            raise Unrecognised(f"column {alias}.{name}")
        if self.entry and name == "history":
            return V("history", None, c.neg(c.atom("|p has history|")))
        if not self.entry and name == "action":
            return c.action()
        if not self.entry and name == "resource_type":
            return c.rtype()
        # SQLite reads a quoted name that is no column as text, so an unknown name is refused here.
        attr = self.cols.get(name.lower())
        if not attr or not self.s.known(attr):
            raise Unrecognised(f"column {name}")
        return c.var(attr)

    def pick(self, op, a, b):
        c = self.c
        if a.kind == b.kind == "bool":
            return c.compare(op, a, b)
        for x, y in ((a, b), (b, a)):
            if x.kind == "bool" and y.lit in (0, 1) and y.kind == "int" and op in ("eq", "ne"):
                return c.compare(op, x, c.const(y.lit == 1))
        return c.compare(op, self.number(a), self.number(b))

    def compare(self, e):
        c, (_, op, l, r) = self.c, e
        special = self.text_test(op, l, r)
        if special:
            return special
        a, b = self.ev(l), self.ev(r)
        if "none" in (a.kind, b.kind):
            return V("bool", F, T)
        return V("bool", self.pick(op, a, b), c.any(a.miss, b.miss))

    def text_test(self, op, l, r):
        """substr(x, 1, n) = 'text of length n', substr(x, -n) = 'text of length n' and instr(x, 'text') > 0."""
        c = self.c
        if l[0] != "call":
            return None
        if l[1] == "substr" and op in ("eq", "ne") and r[0] == "text" and r[1]:
            n = len(r[1])
            name = "starts" if l[2][1:] == [("num", 1), ("num", n)] else "ends" if l[2][1:] == [("num", -n)] else None
        elif l[1] == "instr" and (op, r) in (("gt", ("num", 0)), ("eq", ("num", 0)), ("ne", ("num", 0)), ("ge", ("num", 1))) and len(l[2]) == 2 and l[2][1][0] == "text" and l[2][1][1]:
            name, r = "holds", l[2][1]
        else:
            return None
        if not name:
            return None
        x = self.ev(l[2][0])
        t = c.pred(name, r[1], x)
        return V("bool", c.neg(t) if op == ("eq" if name == "holds" else "ne") else t, x.miss)

    def call(self, e):
        c, (_, name, args) = self.c, e
        if name == "json_extract" and self.entry and args[0] == ("col", "h", "value") and args[1][0] == "text" and re.fullmatch(r'\$\."\w+"', args[1][1]):
            return self.s.field(args[1][1][3:-1])
        x = self.ev(args[0])
        ints = [a[1] for a in args[1:] if a[0] == "num"]
        if name == "substr" and x.kind == "str" and len(ints) == len(args) - 1:
            if len(ints) == 2 and ints[0] == 1 and ints[1] > 0:
                return V("str", c.fun(f"first_{ints[1]}", f"(str.substr x 0 {ints[1]})", "String", x.t), x.miss)
            if len(ints) == 1 and ints[0] < 0:
                n = -ints[0]
                return V("str", c.fun(f"last_{n}", f"(ite (< (str.len x) {n}) x (str.substr x (- (str.len x) {n}) {n}))", "String", x.t), x.miss)
        if name == "instr" and x.kind == "str" and len(args) == 2 and args[1][0] == "text":
            t = c.lit(args[1][1])
            return V("int", c.fun(f"place_{t}", f"(+ 1 (str.indexof x {t} 0))", "Int", x.t), x.miss, 0, 2**31)
        raise Unrecognised(f"SQL function {name}")


def read(text, model):
    art = Artifact()
    art.cols, art.written, art.inline, art.body = {}, {}, set(), False
    ts = tokens(text)
    now = []
    for t in [*ts, ("op", ";")]:
        if t != ("op", ";"):
            now.append(t)
            continue
        if now:
            statement(now, art, model)
        now = []
    return art


HEAD = [("key", "INSERT"), ("key", "INTO"), ("name", "fired"), ("key", "SELECT"), ("name", "id"), ("op", ",")]
FACTS = [("key", "CREATE"), ("key", "TABLE"), ("name", "policy_facts"), ("key", "AS"), ("key", "SELECT"), ("name", "a"), ("op", "."), ("op", "*")]


def statement(ts, art, model):
    if ts[:6] == HEAD and len(ts) > 12 and ts[6][0] == "text" and ts[7] == ("op", ",") and ts[8][0] == "text" and ts[9:12] == [("key", "FROM"), ("name", "policy_facts"), ("key", "WHERE")]:
        p = Parser(ts[12:])
        try:
            e = p.expr()
            if p.i != len(p.t):
                raise Unrecognised(f"SQL {p.peek()[1]!r} after a condition")
            e = in_place(e, art, model)
            fn = lambda c, side: ((lambda x: x.truth(x.ev(e)))(Eval(side, art.cols)), F)
        except Unrecognised as bad:
            why = str(bad)

            def fn(c, side):
                raise Unrecognised(why)
        art.add(ts[6][1], ts[8][1], fn)
        # Where the rules stand matters: after policy_facts is filled and before decisions reads them.
        if not art.frame or art.frame[-1] != "rules":
            art.frame.append("rules")
        return
    if ts[:8] == FACTS:
        if art.cols:
            raise Unrecognised("policy_facts is made twice")
        p = Parser(ts)
        p.i = 8
        worked = []
        while p.skip(("op", ",")):
            e = p.expr()
            worked.append((name_after(p), e))
        first = p.i
        # FROM (SELECT id, ... AS action, ... AS resource_type, ... AS history, then one column per attribute FROM ...) a
        p.take(("key", "FROM"), ("op", "("), ("key", "SELECT"), ("name", "id"))
        attrs = {}
        while p.peek() == ("op", ","):
            p.i += 1
            e = p.expr()
            if e == ("col", None, "body") and p.peek() == ("op", ",") and not attrs and not art.body:
                art.body = True   # the request itself, kept beside the columns
                last = p.i
                continue
            name = name_after(p)
            if name in ("action", "resource_type", "history"):
                if attrs:
                    raise Unrecognised("the order of the columns")
                last = p.i
            else:
                put(attrs, name, attribute(e, model))
        # The columns are read here by their definitions, so only what stands around them is left for the frame.
        rest = ts[first:last] + ts[p.i:]
        art.cols = {**attrs}
        for name, e in worked:
            if re.fullmatch(r"time\.(day|minute)\.-?\d{1,3}", name):
                put(art.cols, name, name)
                art.clock[name] = lambda c, e=e: (lambda v: (c.neg(v.miss), v, F))(Eval(Side(c, Artifact()), attrs, True).ev(e))
            else:
                # Which approved value this is meant to be. The proof then compares the definition with that one.
                known = name if name in model.derived else re.sub(r"#\d+$", "", name)
                if known in art.derived:
                    raise Unrecognised("a derived value worked out twice")
                put(art.cols, name, known)
                art.derived[known] = derived(e, attrs)
        ts = ts[:8] + rest
    art.frame.append(repr(ts))


def in_place(e, art, model):
    """What a rule works out itself because the table has too few columns: an attribute, read from the request body in the
    same way as a column would be, or a local day or minute. A day or minute written out inside a rule is handled like a column of that name: its formula is proved once, against
    the offset its constants point to, and the rule then reads the name. A formula that points nowhere is left as it is."""
    if not isinstance(e, tuple):
        return [in_place(x, art, model) for x in e] if isinstance(e, list) else e
    direct = e[1] if e[:1] == ("whole",) else e
    if art.body and isinstance(direct, tuple) and direct[:2] == ("call", "json_extract") and direct[2][:1] == [("col", None, "body")]:
        return ("known", attribute(e, model))
    if len(e) == 4 and e[:2] == ("arith", "%") and e[3] in (("num", 7), ("num", 1440)):
        add, todo, others = 0, [e[2]], 0
        while todo:
            x = todo.pop()
            if x[:2] == ("arith", "+") and x[3][0] == "num":
                add += x[3][1] if x[3][1] != 4 or e[3][1] != 7 else 0
                todo.append(x[2])
            elif x[:2] == ("arith", "/") and x[3][0] == "num":
                todo.append(x[2])
            elif x[0] != "col":
                others += 1
        off, rest = divmod(add - 604800, 60)
        name = f"time.{'day' if e[3][1] == 7 else 'minute'}.{off}"
        if not others and not rest and -840 <= off <= 840 and art.written.setdefault(name, e) == e and (name not in art.clock or name in art.inline):
            art.inline.add(name)
            cols = art.cols
            art.clock[name] = lambda c, e=e: (lambda v: (c.neg(v.miss), v, F))(Eval(Side(c, Artifact()), cols, True).ev(e))
            return ("known", name)
    return tuple(in_place(x, art, model) for x in e)


def name_after(p):
    p.take(("key", "AS"))
    k, name = p.peek()
    p.i += 1
    if k != "name":
        raise Unrecognised("a column without a name")
    return name


def put(cols, name, what):
    """SQLite does not tell names apart by letter case."""
    if name.lower() in cols:
        raise Unrecognised(f"two columns named {name}")
    cols[name.lower()] = what


def attribute(e, model):
    """The attribute a column holds: json_extract(body, '$.part."key"'), as a whole number for int and timestamp."""
    whole = e[0] == "whole"
    if whole:
        e = e[1]
    m = e[0] == "call" and e[1] == "json_extract" and len(e[2]) == 2 and e[2][0] == ("col", None, "body") and e[2][1][0] == "text" and re.fullmatch(r'\$\.(principal|resource|context)\."(\w+)"', e[2][1][1])
    name = m and f"{m[1]}.{m[2]}"
    if not m or name not in model.attrs or whole != (model.attrs[name] in ("int", "timestamp")):
        raise Unrecognised("the column of an attribute")
    return name


def derived(e, cols):
    if e[0] != "case" or len(e[1]) != 1 or e[2] != ("nothing",) or e[1][0][1][0] != "select":
        raise Unrecognised("a derived column")
    guard, (_, what, src, alias, cond) = e[1][0]
    if src != ("each", ("col", "a", "history")) or alias != "h":
        raise Unrecognised("the source of a derived column")
    plus = None
    if what == ("call", "count", ["*"]):
        each = 1
    else:
        if what[0] == "arith" and what[1] == "+" and what[3][0] == "col" and what[3][1] is None:
            plus, what = cols.get(what[3][2].lower()), what[2]
            if plus is None:
                raise Unrecognised("what a derived column adds")
        try:
            _, f, [(_, g, [(_, (_, j, [col, (_, path)]))]), zero] = what
        except (ValueError, TypeError):
            raise Unrecognised("the sum of a derived column") from None
        m = re.fullmatch(r'\$\."(\w+)"', path)
        if (f, g, j, col, zero) != ("coalesce", "sum", "json_extract", ("col", "h", "value"), ("num", 0)) or not m or what[2][0][2][0][0] != "whole":
            raise Unrecognised("the sum of a derived column")
        each = m[1]
    ev = lambda c: Eval(Side(c, Artifact(), True), cols, True)
    return Derived(lambda c: ((lambda x: x.truth(x.ev(guard)))(ev(c)), F), lambda c: ((lambda x: x.truth(x.ev(cond)))(ev(c)), F), each, plus, True)
