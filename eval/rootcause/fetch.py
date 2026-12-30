"""Collects the inputs of cohort A into eval/.work/rootcause/hashemi.json, which is not committed.

    python -I eval/rootcause/fetch.py <replicationPackage.zip of Zenodo 7111773>
"""
import csv, hashlib, io, json, re, sys, time, urllib.error, urllib.request, zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / ".work" / "rootcause"
data = Path(sys.argv[1]).read_bytes()
rows = list(csv.DictReader(io.StringIO(zipfile.ZipFile(io.BytesIO(data)).read("Data/JavaScript-flakyTests-classification.csv").decode("latin1"))))
cache = OUT / "messages"
cache.mkdir(parents=True, exist_ok=True)

def message(url):
    match = re.match(r"https://github\.com/([\w.-]+/[\w.-]+)/(?:commit|pull/\d+/commits)/([0-9a-f]{7,40})", url.strip())
    if not match: return None
    stored = cache / f"{match[2]}.txt"
    if not stored.exists():
        for attempt in range(6):
            try:
                request = urllib.request.Request(f"https://github.com/{match[1]}/commit/{match[2]}.patch", headers={"User-Agent": "research-script"})
                text = urllib.request.urlopen(request, timeout=30).read(60_000).decode("utf8", "replace")
                break
            except urllib.error.HTTPError as error:
                if error.code in (404, 422): return None
                time.sleep(int(error.headers.get("Retry-After") or 0) or 5 * 2 ** attempt)
            except OSError: time.sleep(5 * 2 ** attempt)
        else: return None
        head, _, body = text.partition("\nSubject: ")
        # The message ends at the line "---" that precedes the file statistics.
        subject, _, rest = re.split(r"\n---\n", body, maxsplit=1)[0].partition("\n\n")
        subject = re.sub(r"^\[PATCH[^\]]*\] ?", "", subject.replace("\n ", " "))
        stored.write_text(subject + "\n" + rest, encoding="utf8")
    text = stored.read_text(encoding="utf8")
    return re.sub(r"(?im)^(?:PR-URL|Reviewed-By|Refs?|Fixes|Closes|Signed-off-by|Co-authored-by|Backport-PR-URL|Reviewed-on|cc)\b *:.*$", "", text).strip()

with ThreadPoolExecutor(4) as pool: messages = list(pool.map(message, [row["Commit URL"] for row in rows]))
items = [{"cause": row["Cause of flakiness"].strip(), "text": text} for row, text in zip(rows, messages)]
(OUT / "hashemi.json").write_text(json.dumps({"archiveSha256": hashlib.sha256(data).hexdigest(), "items": items}, ensure_ascii=False), encoding="utf8")
print(len(items), "commits,", sum(text is None for text in messages), "without a message")
