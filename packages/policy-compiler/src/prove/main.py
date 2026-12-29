"""Proves an artifact equal to an approved rule set, rule by rule. Usage: main.py JOB.json (written by cli.mjs).

Output, one JSON object: rules by id with "proved", "maybe different" (with a request to try) or "not proved" (with a reason),
the same for the parts outside the rules, and how many proofs a second solver repeated.
"""
import importlib
import json
import multiprocessing
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.setrecursionlimit(20000)
from core import F, Ctx, Model, Unrecognised, load_json, spec_fires  # noqa: E402
from request import find  # noqa: E402
from side import Side, clock_question, derived_questions, derived_shape  # noqa: E402
from solve import batch, have_cvc5, versions  # noqa: E402

READERS = {"python": "read_python", "js": "read_js", "sql": "read_sql", "rego": "read_rego", "cedar": "read_cedar"}
SECONDS = 10
G = {}


def rule_question(model, art, rid, many):
    """(ctx, formula that is possible only if they differ, worked-out values the artifact's rule reads)"""
    c = Ctx(model)
    side = Side(c, art)
    spec = model.rules.get(rid)
    made = {"permit": [], "forbid": []}
    fails = []
    for effect, fn in art.rules.get(rid, []):
        f, e = fn(c, side)
        if e == "sets":
            raise Unrecognised("a condition")
        made[effect].append(f)
        fails.append(e)
    if not many and sum(len(x) for x in made.values()) > 1:
        raise Unrecognised("the same id on two rules")
    differ = list(fails)
    for effect, fs in made.items():
        want = spec_fires(c, spec) if spec and spec["effect"] == effect else F
        differ.append(c.neg(c.iff(c.any(*fs), want)))
    return c, c.any(*differ), side.reads


def questions(item):
    kind, name = item
    model, art = G["model"], G["art"]
    if kind == "rule":
        return rule_question(model, art, name, G["engine"] == "rego")
    c = Ctx(model)
    if kind == "clock":
        return c, clock_question(c, art.clock[name], name), set()
    return c, derived_questions(c, art.derived[name], model.derived[name]), set()


def work(items):
    """Every item gets proved, maybe (with a request) or unproved (with a reason)."""
    out, asked = {}, []
    for it in items:
        try:
            c, root, reads = questions(it)
            asked.append((it, c, root, c.script(root, False), sorted(reads)))
        except (Unrecognised, KeyError, TypeError, AttributeError, IndexError, RecursionError) as e:
            out[it] = {"status": "not proved", "reason": f"not recognised: {e}" if isinstance(e, Unrecognised) else f"not recognised ({type(e).__name__}: {e})"}
    first = batch([a[3] for a in asked], SECONDS)
    second = batch([a[3] for a in asked], SECONDS, "cvc5") if G["cvc5"] else [None] * len(asked)
    budget = 60
    for (it, c, root, _, reads), a, b in zip(asked, first, second):
        r = {"reads": reads, "cvc5": b}
        if a == "unsat" and b == "sat":
            r.update(status="not proved", reason="the two solvers disagree")
        elif a == "unsat":
            r.update(status="proved", by="z3")
        elif budget:
            budget -= 1
            try:
                got, q = find(c, root, SECONDS)
            except Unrecognised as e:
                got, q = str(e), None
            if got == "unsat":
                r.update(status="proved", by="z3 over text", cvc5=None)
            elif got == "sat":
                r.update(status="maybe different", request=q)
            else:
                r.update(status="not proved", reason=f"the solver gave no answer ({got})")
        else:
            r.update(status="not proved", reason="too many differences to look at each one")
        out[it] = r
    return out


def main():
    job = load_json(sys.argv[1])
    t0 = time.time()
    model = Model(load_json(job["rules"]))
    reader = importlib.import_module(READERS[job["engine"]])

    def load(which):
        path = job[which]
        with open(path, encoding="utf-8", newline="") as f:
            return reader.read(f.read(), model)
    result = {"rules": {}, "frame": {}, "problems": []}
    try:
        art = load("artifact")
    except (Unrecognised, SyntaxError, ValueError, KeyError, TypeError, AttributeError, IndexError, RecursionError) as e:
        print(json.dumps({"unread": f"{type(e).__name__}: {e}"}))
        return
    fresh = load("fresh")
    for name, (got, want) in art.tables.items():
        result["frame"][f"table {name}"] = {"status": "proved", "by": "equal data"} if got == want else {"status": "not proved", "reason": "differs from the approved schema"}
    same = sorted(art.frame) == sorted(fresh.frame) if reader.__dict__.get("ORDERLESS") else art.frame == fresh.frame
    result["frame"]["fixed code"] = {"status": "assumed"} if same else {"status": "not proved", "reason": "differs from the compiler's own request reader or combination of rules"}
    for name, d in model.derived.items():
        if name not in art.derived:
            result["frame"][f"derived {name}"] = {"status": "not proved", "reason": "not found in a known form"}
        elif bad := derived_shape(art.derived[name], d):
            result["frame"][f"derived {name}"] = {"status": "not proved", "reason": bad}
    for name in art.derived:
        if name not in model.derived:
            result["frame"][f"derived {name}"] = {"status": "not proved", "reason": "not in the approved rule set"}
    G.update(model=model, art=art, engine=job["engine"], cvc5=job.get("cvc5", True) and have_cvc5())
    items = [("clock", n) for n in art.clock] + [("derived", n) for n in art.derived if f"derived {n}" not in result["frame"]]
    items += [("rule", r) for r in dict.fromkeys([*model.rules, *art.rules])]
    n = job.get("workers", 2)
    chunks = [items[i:i + 250] for i in range(0, len(items), 250)]
    if n > 1 and len(chunks) > 1:
        with multiprocessing.get_context("fork").Pool(n) as pool:
            parts = pool.map(work, chunks, 1)
    else:
        parts = [work(x) for x in chunks]
    got = {k: v for p in parts for k, v in p.items()}
    for (kind, name), r in got.items():
        if kind != "rule":
            result["frame"][f"{kind} {name}"] = r
    for (kind, name), r in got.items():
        if kind == "rule":
            for x in r.get("reads", []):
                part = result["frame"][("clock " if x.startswith("time.") else "derived ") + x]
                if part["status"] != "proved" and r["status"] == "proved":
                    r = {"status": "not proved", "reason": f"reads {x}, which is not proved"}
            result["rules"][name] = r
    result["cvc5"] = G["cvc5"]
    result["versions"] = versions()
    result["seconds"] = round(time.time() - t0, 1)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
