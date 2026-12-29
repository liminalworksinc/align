"""What every engine reader gives back, and the parts they share."""
from core import F, MAX, T, Unrecognised, V, clock


class Artifact:
    def __init__(self):
        self.rules = {}     # id -> [(effect, function from Ctx to (fires, fails))]
        self.clock = {}     # time.day.O or time.minute.O -> function from Ctx to (guard, value, fails)
        self.derived = {}   # derived.K -> Derived
        self.tables = {}    # name -> (found, wanted): data that must equal the approved schema
        self.frame = []     # canonical text of everything else, compared with the compiler's own output

    def add(self, rule_id, effect, fn):
        if not isinstance(rule_id, str) or effect not in ("permit", "forbid"):
            raise Unrecognised(f"rule {rule_id!r} with effect {effect!r}")
        self.rules.setdefault(rule_id, []).append((effect, fn))


class Derived:
    """guard: when the value is worked out. entry: which history entries count. each: 1 or a history field. plus: an attribute."""

    def __init__(self, guard, entry, each, plus, checked):
        self.guard, self.entry, self.each, self.plus, self.checked = guard, entry, each, plus, checked


class Side:
    """Names an artifact's conditions may read."""

    def __init__(self, c, art, fields=False):
        self.c, self.art, self.fields, self.reads = c, art, fields, set()

    def known(self, name):
        if not name.startswith(("time.", "derived.")):
            return name in self.c.m.attrs
        if name not in self.art.clock and not (name in self.art.derived and name in self.c.m.derived):
            raise Unrecognised(f"{name}, which the artifact does not work out in a known way")
        self.reads.add(name)
        return True

    def has(self, name):
        return self.c.there(name) if self.known(name) else F

    def get(self, name):
        return self.c.var(name) if self.known(name) else V("none", None, T)

    def field(self, name):
        if not self.fields or name not in self.c.m.history:
            raise Unrecognised(f"history field {name}")
        return self.c.var("h." + name, F)


def arith(op, a, b):
    """Whole-number arithmetic, inside the range where all five engines are exact."""
    if a.kind != "int" or b.kind != "int" or a.lo is None or b.lo is None:
        raise Unrecognised(f"{op} on {a.kind} and {b.kind}")
    if op in "+-*":
        f = {"+": lambda x, y: x + y, "-": lambda x, y: x - y, "*": lambda x, y: x * y}[op]
        if op == "*" and a.lit is None and b.lit is None:
            raise Unrecognised("a product of two attributes")
        ends = [f(x, y) for x in (a.lo, a.hi) for y in (b.lo, b.hi)]
        lo, hi = min(ends), max(ends)
        t = f"({op} {a.t} {b.t})"
    else:
        if b.lit is None or b.lit <= 0:
            raise Unrecognised(f"{op} by something that is not a positive constant")
        lo, hi = (a.lo // b.lit, a.hi // b.lit) if op == "div" else (0, b.lit - 1)
        t = f"({op} {a.t} {b.t})"
    if max(abs(lo), abs(hi)) > MAX:
        raise Unrecognised("arithmetic that can leave the exact range")
    return V("int", t, F, lo, hi)


def constant_int(v):
    return V("int", str(v) if v >= 0 else f"(- {-v})", F, v, v, lit=v)


def same_value(a, b):
    return isinstance(a, type(b)) and a == b


def divisions(t):
    """The parts of a term that read (div ...)."""
    for i in range(len(t)):
        if t.startswith("(div ", i):
            depth = 0
            for j in range(i, len(t)):
                depth += {"(": 1, ")": -1}.get(t[j], 0)
                if depth == 0:
                    yield t[i:j + 1]
                    break


def clock_question(c, fn, name):
    """Can the artifact's day or minute differ from SPEC.md section 6?"""
    guard, v, fails = fn(c)
    p = c.there("context.now")
    c.var("context.now", F)
    if v.kind != "int":
        raise Unrecognised("a clock value that is not a number")
    want = c.neg(c.atom(f"(= {v.t} {clock(name)})"))
    for d in divisions(v.t):
        for d2 in divisions(clock(name)):
            by = int(d.rsplit(" ", 1)[1][:-1])
            c.hints.append((f"(- {d} {d2})", f"(= {d} (+ {d2} {604800 // by}))"))
    return c.any(c.neg(c.iff(guard, p)), c.all(p, c.any(want, v.miss, fails)))


def derived_questions(c, d, spec):
    """Can the guard, or the choice of history entries, differ from SPEC.md section 7?"""
    match = spec.get("match", [])
    need = [c.atom("|p has history|"), c.there("context.now"), *[c.there(m["attr"]) for m in match]]
    if "plus" in spec:
        need.append(c.there(spec["plus"]))
    want_guard = c.all(*need)
    guard, bad = d.guard(c)
    at, now = c.var("h.at", F), c.var("context.now", F)
    since = arith("-", now, constant_int(spec["seconds"]))
    want = c.all(c.compare("lt", since, at), c.compare("le", at, now), *[c.compare("eq", c.var("h." + m["field"], F), c.var(m["attr"], F)) for m in match])
    entry, fails = d.entry(c)
    return c.any(bad, c.neg(c.iff(guard, want_guard)), c.all(want_guard, c.any(fails, c.neg(c.iff(entry, want)))))


def derived_shape(d, spec):
    if d.each != (1 if spec["kind"] == "count" else spec["field"]):
        return f"adds up {d.each}"
    if d.plus != spec.get("plus"):
        return f"adds {d.plus} to the total"
    if spec["kind"] == "sum" and not d.checked:
        return "does not refuse a total out of range"
    return None
