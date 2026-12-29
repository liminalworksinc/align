"""Write a LightGBM booster as src/supervision/step-guard/model-data.ts (see model.ts for the layout)."""
import json


def export(booster, names, stop, look, version, out):
    fact, limit, right, mean, roots = [], [], [], [], []

    def r(v):
        return float(f"{v:.5g}")

    def walk(n):
        i = len(fact)
        if "leaf_value" in n:
            fact.append(-1), limit.append(r(n["leaf_value"])), right.append(0), mean.append(r(n["leaf_value"]))
            return i
        assert n["decision_type"] == "<="
        fact.append(n["split_feature"]), limit.append(float(f"{n['threshold']:.6g}")), right.append(0), mean.append(r(n["internal_value"]))
        walk(n["left_child"])
        right[i] = walk(n["right_child"])
        return i

    for t in booster.dump_model()["tree_info"]:
        roots.append(walk(t["tree_structure"]))
    used = sorted({f for f in fact if f >= 0})
    ix = {f: j for j, f in enumerate(used)}
    data = dict(version=version, names=[names[f] for f in used], base=0, stop=round(stop, 4), look=round(look, 4),
                fact=[ix[f] if f >= 0 else -1 for f in fact], limit=limit, right=right, mean=mean, roots=roots)
    text = json.dumps(data, separators=(",", ":"))
    with open(out, "w") as f:
        f.write("// Written by scripts/step-guard/train.py. Do not edit: train again instead.\nimport type { ModelData } from \"./model.ts\";\n\n"
                f"export const MODEL: ModelData = JSON.parse({json.dumps(text)}) as ModelData;\n")
    return len(text)
