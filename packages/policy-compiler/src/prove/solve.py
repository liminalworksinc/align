"""Runs the solvers. Each one is a separate process that reads SMT-LIB text; none shares memory with the prover."""
import os
import re
import shutil
import subprocess
import sys
import sysconfig
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
# The z3 program comes with the z3-solver package, beside the scripts of this Python.
Z3 = shutil.which("z3") or shutil.which("z3", path=sysconfig.get_path("scripts"))
if not Z3:
    sys.exit("the z3 program is missing: pip install -r src/prove/requirements.txt")


def versions():
    out = {"z3": subprocess.run([Z3, "--version"], capture_output=True, text=True).stdout.strip()}
    got = subprocess.run([sys.executable, "-I", "-c", "import cvc5; print(cvc5.__version__)"], capture_output=True, text=True)
    return {**out, "cvc5": got.stdout.strip() or None}


def have_cvc5():
    return subprocess.run([sys.executable, "-I", "-c", "import cvc5"], capture_output=True).returncode == 0


def batch(scripts, seconds, solver="z3"):
    """One answer (sat, unsat or unknown) per script."""
    if not scripts:
        return []
    # A clean state for every question. The push picks Z3's incremental core, which is much faster at the clock's divisions.
    head = f"(reset)\n(set-option :timeout {seconds * 1000})\n(set-logic ALL)\n(declare-sort S 0)\n(push 1)\n" if solver == "z3" else "(push 1)\n"
    tail = "" if solver == "z3" else "(pop 1)\n"
    body = "".join(f"{head}{s}\n(check-sat)\n{tail}" for s in scripts)
    fd, path = tempfile.mkstemp(suffix=".smt2")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(body if solver == "z3" else "(set-logic ALL)\n(declare-sort S 0)\n" + body)
        cmd = [Z3, "-smt2", path] if solver == "z3" else [sys.executable, "-I", "-B", os.path.join(HERE, "recheck.py"), path, str(seconds * 1000)]
        # A hard stop as well, because a solver does not always keep its own limit. What it said before then still counts.
        try:
            out = subprocess.run(cmd, capture_output=True, text=True, timeout=120 + 0.05 * len(scripts) if solver != "z3" else None)
            lines, err = out.stdout.split("\n"), out.stderr
        except subprocess.TimeoutExpired as e:
            lines, err = [*(e.stdout or b"").decode().split("\n")[:-1], *["unknown"] * len(scripts)][:len(scripts)], ""
    finally:
        os.unlink(path)
    if any(x.startswith("(error") for x in lines):
        raise RuntimeError(f"{solver}: {next(x for x in lines if x.startswith('(error'))}")
    got = [x.split(" ")[0] for x in lines if x.split(" ")[0] in ("sat", "unsat", "unknown", "timeout")]
    if len(got) != len(scripts):
        raise RuntimeError(f"{solver} gave {len(got)} answers to {len(scripts)} questions: {err[:300]}")
    return got


def values(script, terms, seconds):
    """(answer, values of the terms) for one question over real text."""
    ask = "".join(f"(get-value ({t}))\n" for t in terms)
    text = f"(set-option :timeout {seconds * 1000})\n(set-logic ALL)\n{script}\n(check-sat)\n{ask}"
    try:
        out = subprocess.run([Z3, "-in", "-smt2", "-T:%d" % (seconds + 5)], input=text, capture_output=True, text=True).stdout
    except UnicodeError:
        return "unknown", {}
    first, _, rest = out.partition("\n")
    if first != "sat":
        return (first if first == "unsat" else "unknown"), {}
    got = {}
    for t, tree in zip(terms, parse(rest)):
        got[t] = tree[0][-1]
    return "sat", got


def many(questions, seconds):
    """Like values, for many questions in one process: a list of (script, terms) gives a list of (answer, values)."""
    if not questions:
        return []
    text = []
    for script, terms in questions:
        text.append(f'(reset)\n(set-option :timeout {seconds * 1000})\n(set-logic ALL)\n{script}\n(echo "@@")\n(check-sat)\n' + "".join(f"(get-value ({t}))\n" for t in terms))
    out = subprocess.run([Z3, "-in", "-smt2"], input="".join(text), capture_output=True, text=True, errors="surrogateescape").stdout
    parts = out.split("@@\n")
    if len(parts) != len(questions) + 1 or "(error" in parts[0]:
        raise RuntimeError(f"z3: {out[:300]}")
    res = []
    for (_, terms), part in zip(questions, parts[1:]):
        first, _, rest = part.partition("\n")
        if first != "sat":
            res.append((first if first == "unsat" else "unknown", {}))
        else:
            res.append(("sat", {t: tree[0][-1] for t, tree in zip(terms, parse(rest))}))
    return res


def parse(text):
    """S-expressions; whole numbers, truth values and text come back as Python values."""
    toks = re.findall(r'"(?:[^"]|"")*"|\|[^|]*\||[()]|[^\s()]+', text)
    stack = [[]]
    for t in toks:
        if t == "(":
            stack.append([])
        elif t == ")":
            x = stack.pop()
            stack[-1].append(-x[1] if len(x) == 2 and x[0] == "-" and isinstance(x[1], int) else x)
        elif t in ("true", "false"):
            stack[-1].append(t == "true")
        elif t[0] == '"':
            stack[-1].append(re.sub(r"\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})", lambda m: chr(int(m[1] or m[2], 16)), t[1:-1].replace('""', '"')))
        else:
            stack[-1].append(int(t) if t.isdigit() else t)
    return stack[0]
