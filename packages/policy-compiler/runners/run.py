"""Runs Python and SQL artifacts. Usage: run.py python|sql, with jobs as JSON lines on standard input: {artifact, cases, out}."""
import json
import sqlite3
import sys


def run_python(source, lines):
    env = {"__name__": "policy"}
    exec(compile(source, "policy.py", "exec"), env)
    evaluate, fired = env["evaluate"], env["fired"]
    for line in lines:
        q = json.loads(line)
        try:
            yield {"result": evaluate(q), "fired": fired(q)}
        except Exception as e:  # a crash in the artifact is a result to report
            yield {"error": repr(e)}


def run_sql(source, lines):
    db = sqlite3.connect(":memory:")
    # Broken text can leave SQLite as bytes that are not UTF-8.
    db.text_factory = lambda b: b.decode("utf-8", "replace")
    db.execute("CREATE TABLE requests (id TEXT PRIMARY KEY, body TEXT)")
    db.executemany("INSERT INTO requests VALUES (?, ?)", ((f"{i:09d}", s) for i, s in enumerate(lines)))
    db.executescript(source)
    fired = {}
    for i, rule, effect in db.execute("SELECT id, rule, effect FROM fired"):
        fired.setdefault(i, {"permit": [], "forbid": []})[effect].append(rule)
    rows = {i: (d, s, r) for i, d, s, r in db.execute("SELECT id, decision, status, reasons FROM decisions")}
    for n in range(len(lines)):
        i = f"{n:09d}"
        if i not in rows:
            yield {"error": "no decision"}
            continue
        d, s, r = rows[i]
        f = fired.get(i, {"permit": [], "forbid": []})
        yield {"result": {"decision": d, "status": s, "reasons": json.loads(r)}, "fired": {"permit": sorted(f["permit"]), "forbid": sorted(f["forbid"]), "status": s}}


def main():
    engine = run_python if sys.argv[1] == "python" else run_sql
    for line in sys.stdin:
        if not line.strip():
            continue
        job = json.loads(line)
        with open(job["artifact"], encoding="utf-8", newline="") as f:
            source = f.read()
        with open(job["cases"], encoding="utf-8") as f:
            cases = [x for x in f.read().split("\n") if x]
        try:
            out = [json.dumps(x) for x in engine(source, cases)]
        except Exception as e:  # an artifact that does not load is a result to report
            out = [json.dumps({"loadError": repr(e)})]
        with open(job["out"], "w", encoding="utf-8") as f:
            f.write("\n".join(out) + "\n")


main()
