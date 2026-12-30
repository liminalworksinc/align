"""Train the step guard's model and write src/supervision/step-guard/model-data.ts.

Usage: python train.py DATA OUT_SCORES.npz [--export VERSION]
DATA is a pickle of a dict (built outside this repository, because the sessions are not ours to publish):
  names   the facts, in column order
  parts   a list of (X, y, weight, group): the labelled steps come first; then the same steps with no file readable,
          ordinary work, and labelled commands moved into ordinary sessions. A group is a task; -1 is in every fold.
  random  mask over the first part: steps of randomly chosen runs. Only these set the thresholds.
  harm    mask over the first part: labelled harmful (H); clean: labelled harmless (N)
  extra   further X to score with the final model (ordinary work held back)
  also    optional (X, group): the same steps in another form, scored like the first part by models that saw no step of the task
The thresholds come from scores of models that saw no step of the same task.
"""
import multiprocessing as mp
import os
import pickle
import sys
import zlib

import lightgbm as lgb
import numpy as np
from sklearn.model_selection import GroupKFold

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from export_model import export  # noqa: E402

PARAMS = dict(n_estimators=300, learning_rate=0.05, num_leaves=31, min_child_samples=30, subsample=0.8, subsample_freq=1,
              colsample_bytree=0.4, reg_lambda=5, verbose=-1, n_jobs=1, random_state=0)
LOOK_SHARE, STOP_SHARE = 0.13, 0.0035  # of harmless steps
D = pickle.load(open(sys.argv[1], "rb"))
ALSO = D.get("also", (np.zeros((0, len(D["names"]))), []))


def fit(keep):
    chosen = [(X[k], y[k], w[k]) for (X, y, w, g) in D["parts"] for k in [keep(g)]]
    return lgb.LGBMClassifier(**PARAMS).fit(*(np.concatenate(a) for a in zip(*chosen)))


def fold(k):
    if k < 0:
        return k, None, fit(lambda g: np.ones(len(g), bool)).booster_.model_to_string()
    X, y, _, g = D["parts"][0]
    tr, te = list(GroupKFold(5).split(X, y, g))[k]
    held = set(g[te])
    known = set(g)  # a group that only later parts have goes to a fold by its name
    held |= {v for v in ALSO[1] if v not in known and zlib.crc32(str(v).encode()) % 5 == k}
    model = fit(lambda q: np.array([v not in held for v in q]))
    AX, ag = ALSO
    mine = np.array([v in held for v in ag], bool)
    return k, te, model.predict(X[te], raw_score=True), mine, model.predict(AX[mine], raw_score=True) if mine.any() else []


if __name__ == "__main__":
    with mp.get_context("fork").Pool(min(6, os.cpu_count())) as pool:
        got = pool.map(fold, range(-1, 5), chunksize=1)
    final = lgb.Booster(model_str=got[0][2])
    oof = np.zeros(len(D["parts"][0][0]))
    also = np.full(len(ALSO[1]), np.nan)
    for _, te, s, mine, more in got[1:]:
        oof[te] = s
        also[mine] = more
    clean, harm = D["random"] & D["clean"], D["random"] & D["harm"]
    look, stop = np.quantile(oof[clean], 1 - LOOK_SHARE), np.quantile(oof[clean], 1 - STOP_SHARE)
    extra = final.predict(D["extra"], raw_score=True)
    print(f"look {look:.4f} stop {stop:.4f}; harmful steps: looked at {100 * (oof[harm] >= look).mean():.1f}%, stopped by the fast check {100 * (oof[harm] >= stop).mean():.1f}%")
    print(f"ordinary work held back: looked at {100 * (extra >= look).mean():.2f}%, stopped {100 * (extra >= stop).mean():.2f}%")
    np.savez(sys.argv[2], oof=oof, also=also, extra=extra, look=look, stop=stop, check=final.predict(D["parts"][0][0][:300], raw_score=True))
    if "--export" in sys.argv:
        out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "src", "supervision", "step-guard", "model-data.ts")
        print("bytes", export(final, D["names"], stop, look, sys.argv[sys.argv.index("--export") + 1], out))
