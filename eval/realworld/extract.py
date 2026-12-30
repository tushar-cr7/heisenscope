"""Builds outcome histories from the JS-TOD archive. Knows nothing about any detector.

    python -I eval/realworld/extract.py <replicationPackage.zip>

Writes eval/data/realworld/histories.ndjson.gz and labels.json. Rules: protocol.md.
"""
import collections, gzip, hashlib, json, re, sys, zipfile
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "data" / "realworld"
BASE = "replicationPackage/Data/ReorderingTests/"
# "testOutput <file><order>_<rerun>.json". Orders are 0 to 9, so a digit before it belongs to the file name.
NAME = re.compile(re.escape(BASE) + r"([^/]+)/___extracted results___/testOutput ?(.+)(\d)(-[a-z]+)?_(\d+)\.json$")

digest = hashlib.md5()
with open(sys.argv[1], "rb") as handle:
    for block in iter(lambda: handle.read(1 << 20), b""): digest.update(block)
archive = zipfile.ZipFile(sys.argv[1])

labels = {}
for line in archive.read("replicationPackage/Data/testLevelResults.md").decode("utf8").splitlines():
    cells = [c.strip() for c in line.strip().strip("|").split("|")]
    if len(cells) == 10 and cells[1].isdigit() and cells[0] != "Total":
        labels[cells[0]] = {"tests": int(cells[1]), "orderDependentTests": int(cells[7])}

runs, skipped = collections.defaultdict(dict), collections.Counter()
for info in archive.infolist():
    match = NAME.match(info.filename)
    if not match:
        skipped["report without an order in its name"] += info.filename.startswith(BASE) and "___extracted results___/testOutput" in info.filename and info.filename.endswith(".json")
        continue
    project, file, order, rerun = match[1], match[2] + (match[4] or ""), int(match[3]), int(match[5])
    if project not in labels: skipped["report of a project without a published row"] += 1; continue
    try: report = json.loads(archive.read(info))
    except ValueError: skipped["empty or unparseable report"] += 1; continue
    outcomes, repeated = {}, set()
    for suite in report.get("testResults", []):
        for case in suite.get("assertionResults", []):
            name = case.get("fullName") or case["title"]  # old Jest versions write only a title
            if name in outcomes: repeated.add(name)
            outcomes[name] = {"passed": "P", "failed": "F"}.get(case["status"], "")
    if not outcomes: skipped["report without test results"] += 1
    skipped["ambiguous test names, per report"] += len(repeated)
    # Round-robin over orders: the rerun number is the outer loop.
    runs[project, file][rerun, order] = {name: o for name, o in outcomes.items() if o and name not in repeated}

rows = []
for (project, file), reports in sorted(runs.items()):
    history = collections.defaultdict(str)
    for position in sorted(reports):
        for name, outcome in reports[position].items(): history[name] += outcome
    rows += [{"project": project, "file": file, "test": name, "o": o} for name, o in sorted(history.items())]

OUT.mkdir(parents=True, exist_ok=True)
with open(OUT / "histories.ndjson.gz", "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0, filename="") as out:
    out.write("".join(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n" for row in rows).encode("utf8"))
used = {row["project"] for row in rows}
(OUT / "labels.json").write_bytes((json.dumps({"archiveMd5": digest.hexdigest(), "source": "testLevelResults.md, column '#OD flaky tests'",
    "projects": {p: labels[p] for p in sorted(used)}, "withoutRawResults": sorted(set(labels) - used), "skipped": dict(sorted(skipped.items()))},
    indent=2) + "\n").encode("utf8"))
print(len(rows), "histories,", len(used), "projects,", dict(skipped))
