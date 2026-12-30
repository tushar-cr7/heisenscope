"""Recomputes the zoo benchmark without any project code. Python 3, standard library only.

    python eval/verify/independent_check.py [heldout|development]

Reads the recorded JUnit with ElementTree, scores with the exact fractions from ADR-005's appendix,
applies B1 and B2, joins the labels and compares every count and rate with the published JSON.
"""
import gzip, hashlib, json, sys
import xml.etree.ElementTree as ET
from collections import defaultdict
from fractions import Fraction as Q
from functools import lru_cache
from math import comb, factorial as f
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
split = sys.argv[1] if len(sys.argv) > 1 else "heldout"
E, PS, PB, PF = Q(1, 1000), Q(90, 100), Q(5, 100), Q(5, 100)


def beta(a, b): return Q(f(a - 1) * f(b - 1), f(a + b - 1))
def flaky(F, S): return PF * beta(F + 1, S + 1)
def stable(F, S): return PS * E**F * (1 - E)**S
def broken(F, S): return PB * (1 - E)**F * E**S


@lru_cache(None)
def score(F, S): return flaky(F, S) / (flaky(F, S) + stable(F, S) + broken(F, S)) if F + S else PF


@lru_cache(None)
def p_broken(F, S, m):
    if not m: return Q(0)
    w = flaky(F, S) / (flaky(F, S) + stable(F, S))
    other = (1 - w) * E**m + w * beta(F + m + 1, S + 1) / beta(F + 1, S + 1)
    return PB * (1 - E)**m / (PB * (1 - E)**m + (1 - PB) * other)


@lru_cache(None)
def upper_at_most_tenth(a, b):
    """97.5% Beta(a, b) quantile <= 0.1, i.e. the CDF at 0.1 has reached 0.975. Exact."""
    n, x = a + b - 1, Q(1, 10)
    return sum(comb(n, j) * x**j * (1 - x)**(n - j) for j in range(a, n + 1)) >= Q(975, 1000)


@lru_cache(None)
def classify(outcomes, per_commit):
    size = per_commit or len(outcomes)
    cells = [outcomes[i:i + size] for i in range(0, len(outcomes), size)]
    m, i = 0, len(cells)
    while i and "P" not in cells[i - 1]: i -= 1; m += len(cells[i])
    F = sum(c.count("F") for c in cells if "P" in c)
    S = outcomes.count("P")
    U = sum(c == "F" for c in cells[:i])
    s = score(F, S)
    if m >= 2 and p_broken(F + U, S, m) >= Q(9, 10): label = "broken", ""
    elif F >= 2 and S and s >= Q(95, 100): label = "flaky", ""
    elif m: label = "unknown", "CURRENTLY_FAILING"
    elif max(score(F + k, S) for k in range(U + 1)) <= Q(5, 100) and upper_at_most_tenth(F + U + 1, S + 1): label = "stable", ""
    else: label = "unknown", "SUSPECTED_FLAKY" if F else ""
    b1 = any("P" in c[c.index("F"):] for c in cells if "F" in c)
    b2 = any("F" in c and "P" in c for c in cells)
    return label, s, {"flagged": label[0] == "flaky", "suspected": label[0] == "flaky" or label[1] == "SUSPECTED_FLAKY", "b1": b1, "b2": b2}


def average_precision(rows):
    positives = sum(p for _, p in rows)
    total, seen, hits, previous = Q(0), 0, 0, 0
    for value in sorted({s for s, _ in rows}, reverse=True):
        group = [p for s, p in rows if s == value]
        seen += len(group); hits += sum(group)
        total += Q(hits - previous, positives) * Q(hits, seen)
        previous = hits
    return total


# Evidence
history = defaultdict(str)
with gzip.open(ROOT / "data" / split / "inputs.ndjson.gz", "rt", encoding="utf8") as lines:
    for line in lines:
        run = json.loads(line)
        for case in ET.fromstring(run["xml"].encode()).iter("testcase"):
            name = (case.get("file"), case.get("classname"), case.get("name"))
            history[run["history"], name] += "F" if case.find("failure") is not None else "P"
assert {len(o) for o in history.values()} == {20}

raw = (ROOT / "data" / "truth" / "zoo-labels.json").read_bytes()
assert hashlib.sha256(raw).hexdigest() == "0ab1ce3433531fda0eb1df503e3bc3ab5df4da1bdd4a67c5ebaca784176a02bd"
truth = {(x["file"], x["suite"], x["testName"]): x["classification"] for x in json.loads(raw)}
assert {name for _, name in history} == set(truth) and len(truth) == 40

published = json.loads((ROOT / "results" / f"{split}.json").read_text("utf8"))
checks = 0


def same(a, b, what):
    global checks
    checks += 1
    if (a is None) != (b is None) or (a is not None and abs(float(a) - b) > 1e-9): sys.exit(f"MISMATCH {what}: {a} != {b}")


def compare(rows, k, per_commit, want, ap=True):
    counts = {d: [0, 0, 0, 0] for d in ("flagged", "suspected", "b1", "b2")}
    mixed, both = 0, dict.fromkeys(counts, 0)
    matrix, ranked = defaultdict(int), defaultdict(list)
    for (h, name), outcomes in rows.items():
        outcomes, kind = outcomes[:k], truth[name]
        (label, _), s, flags = classify(outcomes, per_commit)
        matrix[kind, label] += 1
        ranked[h].append((s, kind == "flaky"))
        exposed = kind == "flaky" and len(set(outcomes)) == 2
        mixed += exposed
        for d, hit in flags.items():
            counts[d][(0 if hit else 2) if kind == "flaky" else (1 if hit else 3)] += 1
            both[d] += exposed and hit
    for t in ("stable", "broken", "flaky"):
        for l in ("stable", "broken", "flaky", "unknown"): same(matrix[t, l], want["matrix"][t][l], f"matrix {k} {t} {l}")
    for d, (tp, fp, fn, tn) in counts.items():
        for key, value in zip(("tp", "fp", "fn", "tn"), (tp, fp, fn, tn)): same(value, want["counts"][d][key], f"{k} {d} {key}")
        rate = lambda a, b: Q(a, b) if b else None
        for key, value in {"precision": rate(tp, tp + fp), "recall": rate(tp, tp + fn), "f1": rate(2 * tp, 2 * tp + fp + fn),
                           "falsePositiveRate": rate(fp, fp + tn), "falseNegativeRate": rate(fn, tp + fn),
                           "conditionalRecall": rate(both[d], mixed)}.items():
            same(value, want["metrics"][d][key]["estimate"], f"{k} {d} {key}")
    if ap: same(sum(map(average_precision, ranked.values())) / len(ranked), want["averagePrecision"]["estimate"], f"{k} AP")


for k in (3, 5, 10, 20): compare(history, k, 0, published["budgets"][str(k)])
for view, size in (("commits-10x2", 2), ("commits-20x1", 1)): compare(history, 20, size, published["fragmented"][view], ap=False)
cohorts = sorted({h for h, _ in history})
joined = {(g, name): "".join(history[h, name] for h in cohorts[g:g + 5]) for g in range(0, len(cohorts), 5) for name in truth}
compare(joined, 100, 0, published["long"], ap=False)
print(f"{split}: {checks} published values recomputed independently, all equal")
