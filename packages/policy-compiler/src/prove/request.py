"""Turns a solver's answer into a request. Whether it is a real counterexample is decided by running it, never here."""
from core import MAX, Unrecognised
from solve import values


def texts(c):
    """Every text the question names."""
    return [*c.lits.values(), *(f"|v {n}|" for n in c.used if c.m.attrs.get(n) == "string"), *c.witness]


def question(c, root, small=False):
    """The text for one question over real text, and the terms whose values make a request. `small` asks for numbers a
    person can read, so its "impossible" proves nothing."""
    script = c.script(root, True)
    if small:
        near = lambda n: 5 if c.m.derived.get(n, {}).get("kind") == "count" else 1000
        script += "".join(f"\n(assert (<= (- {near(n)}) |v {n}| {near(n)}))" for n in c.used if c.m.kind(n) == "int" and not n.startswith("time."))
    m = c.m
    uni = texts(c)
    terms = ["act", "typ", "|p has history|"]
    for n in c.used:
        if n.startswith("time."):
            continue
        terms.append(f"|p {n}|")
        if m.kind(n) == "set":
            terms += [f"(|m {n}| {u})" for u in uni]
        else:
            terms.append(f"|v {n}|")
    terms += uni
    return script, terms


def find(c, root, seconds):
    """('unsat', None), ('unknown', None) or ('sat', request)."""
    answer, v = values(*question(c, root, True), seconds)
    if answer != "sat":
        answer, v = values(*question(c, root), seconds)
    return answer, build(c, v) if answer == "sat" else None


def plain(x):
    """Z3 may print a text as pieces."""
    if isinstance(x, list) and x[0] == "str.++":
        return "".join(plain(y) for y in x[1:])
    if isinstance(x, list) and x[0] == "str.power" and 0 <= x[2] <= 100000:
        return plain(x[1]) * x[2]
    if isinstance(x, list):
        raise Unrecognised(f"a value in the form {x[0]}")
    return x


def build(c, v):
    """The request a solver's values describe."""
    m = c.m
    uni = texts(c)
    v = {k: plain(x) for k, x in v.items()}
    q = {"action": m.actions[v["act"]], "resourceType": m.types[v["typ"]], "principal": {}, "resource": {}, "context": {}}
    for n in c.used:
        if n in m.attrs and v[f"|p {n}|"]:
            ns, k = n.split(".", 1)
            q[ns][k] = sorted({v[u] for u in uni if v[f"(|m {n}| {u})"]}) if m.kind(n) == "set" else v[f"|v {n}|"]
    if m.history is not None and v["|p has history|"]:
        q["history"] = history(m, c, q, v)
    return q


def history(m, c, q, v):
    """Entries that give the wanted totals, when a simple choice can. Shorter spans come first, and each new entry is as
    old as its span allows, so that a longer span does not disturb a shorter one."""
    get = lambda a: q[a.split(".")[0]].get(a.split(".")[1])
    out = []
    now = q["context"].get("now")
    if now is None:
        return out
    zero = {"string": "zz", "int": 0, "bool": False, "timestamp": 0}
    wanted = [d for n, d in m.derived.items() if v.get(f"|p {n}|")]
    for d in sorted(wanted, key=lambda d: (d["kind"] == "count", d["seconds"])):
        match = {x["field"]: get(x["attr"]) for x in d.get("match", [])}
        entry = {**{f: zero[t] for f, t in m.history.items()}, "at": max(0, now - d["seconds"] + 1), **match}
        inside = [h for h in out if h["at"] > now - d["seconds"] and all(h[f] == x for f, x in match.items())]
        want = v[f"|v {d['name']}|"]
        if d["kind"] == "count":
            out += [dict(entry) for _ in range(want - len(inside))]
            continue
        left = want - (get(d["plus"]) if "plus" in d else 0) - sum(h[d["field"]] for h in inside)
        while left:
            step = max(-MAX, min(MAX, left))
            out.append({**entry, d["field"]: step})
            left -= step
    return out[:1000]
