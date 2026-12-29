"""Answers questions about an approved rule set. Usage: ask.py RULES.json, then one JSON line per batch on standard input.

A question is a list of statements that should all hold for one request: ["fires", ID], ["silent", ID] (does not fire),
["true", ID] (covers the request and its condition is true, not merely unknown), ["covers", ID], ["window", ID] (the time
window alone) and ["any", [statement, ...]]. The answer is {"no": true} (proved impossible), {"request": ...} or {"unknown": why}.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "prove"))
sys.setrecursionlimit(20000)
from core import Ctx, Model, Unrecognised, load_json, spec_parts, spec_window  # noqa: E402
from request import build, question  # noqa: E402
from solve import batch, have_cvc5, many  # noqa: E402

SECONDS = 5  # for a proof
FIND = 2     # for an example


def statement(c, s):
    kind, arg = s
    if kind == "any":
        return c.any(*[statement(c, x) for x in arg])
    rule = c.m.rules[arg]
    if kind == "window":
        return spec_window(c, rule["window"])[0]
    covers, t, f = spec_parts(c, rule)
    if kind == "covers":
        return covers
    if kind == "true":
        return c.all(covers, t)
    fires = c.all(covers, t if rule["effect"] == "permit" else c.neg(f))
    return fires if kind == "fires" else c.neg(fires)


def answers(model, questions, second):
    out, asked = [None] * len(questions), []
    for i, q in enumerate(questions):
        c = Ctx(model)
        asked.append((i, c, c.all(*[statement(c, s) for s in q])))
    texts = [c.script(root, False) for _, c, root in asked]
    first = batch(texts, SECONDS)
    # Every "impossible" is asked again of the second solver.
    no = [k for k, a in enumerate(first) if a == "unsat"]
    again = dict(zip(no, batch([texts[k] for k in no], SECONDS, "cvc5"))) if second else {}
    rest = []
    for k, (i, c, root) in enumerate(asked):
        if first[k] == "unsat" and again.get(k) != "sat":
            out[i] = {"no": True, "twice": again.get(k) == "unsat"}
        else:
            rest.append((i, c, root))
    for small in (True, False):
        left, texts = [], []
        for i, c, root in rest:
            try:
                texts.append(question(c, root, small))
                left.append((i, c, root))
            except Unrecognised as e:
                out[i] = {"unknown": str(e)}
        rest = []
        for (i, c, root), (a, v) in zip(left, many(texts, FIND if small else SECONDS)):
            if a == "sat":
                try:
                    out[i] = {"request": build(c, v)}
                except Unrecognised as e:
                    out[i] = {"unknown": str(e)}
            elif small and a == "unsat":  # only the small numbers are ruled out
                rest.append((i, c, root))
            else:
                out[i] = {"no": True, "twice": False} if a == "unsat" and not small else {"unknown": "the solver gave no answer"}
    return out


def main():
    model = Model(load_json(sys.argv[1]))
    second = have_cvc5()
    for line in sys.stdin:
        print(json.dumps(answers(model, json.loads(line), second)), flush=True)


main()
