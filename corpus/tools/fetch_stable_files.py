#!/usr/bin/env python3
"""Snapshot long-unchanged source files from the projects the real bugs come from.

The snapshot is the input of `aqb import-stable-files`, which turns the files
into clean samples: real code with no known defect.

"No known defect" needs evidence. A file qualifies when it is byte-identical
(same git blob) at the commit a bug of the same project was taken from and on
the project's default branch at least two years later. The project kept changing around it for that long, the
bug in the corpus among the changes, and nobody had a reason to touch this
file. That is evidence, not proof: such a file can still hold a defect nobody
has found.

Candidates come from the same projects, in the same language, as the real bugs
already in the corpus, so that a clean file cannot be told from a flawed one by
its project or style. Tests, examples, generated and vendored code are left
out, and so is every file that holds a bug in the corpus.

Run from the repository root (the anonymous GitHub limit is too low):

  GITHUB_TOKEN=<token> python3 corpus/tools/fetch_stable_files.py --corpus corpus/v0.1 --out <dir>

The snapshot holds no project code: the importer fetches each file from the
project's own repository.
"""

import argparse
import datetime
import http.client
import json
import os
import re
import statistics
import time
import urllib.error
import urllib.request

MIN_STABLE_DAYS = 730
MIN_BYTES, MAX_BYTES = 1500, 40000
PER_PROJECT = 8

EXTENSIONS = {"rust": (".rs",), "typescript": (".ts", ".tsx"), "python": (".py",)}

EXCLUDED = re.compile(
    r"(^|/)(tests?|__tests__|testing|spec|specs|e2e|bench|benches|benchmarks?|examples?|samples?|demos?|fixtures?|"
    r"mocks?|__mocks__|vendor|third_party|node_modules|dist|build|target|generated|gen|migrations|docs?|"
    r"scripts|tools|stories|\.[^/]+)/"
    r"|\.d\.ts$|\.(test|spec|stories|bench|gen|generated|min)\.[a-z]+$|_test\.[a-z]+$|(^|/)test_[^/]*$"
    r"|(^|/)(conftest|setup|__init__|__main__|build|mod|lib|main|index|types|constants)\.[a-z]+$"
    r"|test|profiling|constants|stop_words|locale|i18n",
    re.IGNORECASE,
)


def github(path, token, cache):
    if path in cache:
        return cache[path]
    request = urllib.request.Request(f"https://api.github.com/{path}")
    request.add_header("Accept", "application/vnd.github+json")
    request.add_header("User-Agent", "aqb-corpus-fetch")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    for attempt in range(4):
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                cache[path] = json.load(response)
                return cache[path]
        except urllib.error.HTTPError as error:
            if error.code in (404, 409, 410, 422, 451):
                cache[path] = None
                return None
            if error.code == 403 and not token:
                raise SystemExit("GitHub rate limit reached: set GITHUB_TOKEN") from error
            time.sleep(3 * (attempt + 1))
        except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError):
            time.sleep(3 * (attempt + 1))
    raise SystemExit(f"GitHub API failed for {path}")


def bug_samples(corpus_dir):
    """Real bugs in the corpus, by (language, repository)."""
    projects = {}
    for root, _dirs, names in os.walk(corpus_dir):
        for name in sorted(names):
            if not name.endswith(".json") or name == "manifest.json":
                continue
            with open(os.path.join(root, name), encoding="utf-8") as handle:
                sample = json.load(handle)
            meta = sample["metadata"]
            if meta.get("sourcing_method") != "historical_bugfix" or sample["language"] not in EXTENSIONS:
                continue
            repo = re.match(r"https://github\.com/([^/]+/[^/]+)/", meta.get("source_url", ""))
            if not repo or "@" not in meta["source"]:
                continue
            entry = projects.setdefault((sample["language"], repo.group(1)), {"license": meta.get("license"), "bugs": []})
            entry["bugs"].append({
                "commit": meta["source"].rsplit("@", 1)[1],
                "path": sample["files"][0]["path"],
                "bytes": len(sample["files"][0]["content"].encode("utf-8")),
            })
    return projects


def commit_info(repo, ref, token, cache):
    data = github(f"repos/{repo}/commits/{ref}", token, cache)
    if not data:
        return None
    return {"sha": data["sha"], "date": data["commit"]["committer"]["date"][:10], "tree": data["commit"]["tree"]["sha"]}


def blobs(repo, tree_sha, token, cache):
    data = github(f"repos/{repo}/git/trees/{tree_sha}?recursive=1", token, cache)
    if not data or data.get("truncated"):
        return None
    return {e["path"]: (e["sha"], e.get("size", 0)) for e in data["tree"] if e["type"] == "blob"}


def days_between(first, second):
    return (datetime.date.fromisoformat(second) - datetime.date.fromisoformat(first)).days


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--corpus", required=True, help="corpus directory holding the real bugs")
    parser.add_argument("--out", required=True, help="directory the snapshot is written to")
    args = parser.parse_args()
    token = os.environ.get("GITHUB_TOKEN")

    os.makedirs(args.out, exist_ok=True)
    cache_file = os.path.join(args.out, "github-cache.json")
    cache = json.load(open(cache_file, encoding="utf-8")) if os.path.exists(cache_file) else {}

    rows, skipped = [], {}

    def skip(reason):
        skipped[reason] = skipped.get(reason, 0) + 1

    try:
        for (language, repo), project in sorted(bug_samples(args.corpus).items()):
            head = commit_info(repo, "HEAD", token, cache)
            if not head:
                skip("repository not found")
                continue
            # The newest bug commit that the project outlived by two years.
            bases = [b for b in (commit_info(repo, bug["commit"], token, cache) for bug in project["bugs"]) if b]
            bases = [b for b in bases if days_between(b["date"], head["date"]) >= MIN_STABLE_DAYS]
            if not bases:
                skip("less than two years between the bug and today's head")
                continue
            base = max(bases, key=lambda b: (b["date"], b["sha"]))
            # The project's state two years after that commit, not today's: over six or eight
            # years nearly every file is touched by a reformat or a rename.
            until = datetime.date.fromisoformat(base["date"]) + datetime.timedelta(days=MIN_STABLE_DAYS + 30)
            listed = github(f"repos/{repo}/commits?until={until.isoformat()}T00:00:00Z&per_page=1", token, cache)
            later = commit_info(repo, listed[0]["sha"], token, cache) if listed else None
            if not later or days_between(base["date"], later["date"]) < MIN_STABLE_DAYS:
                later = head  # a quiet project: its head is the first commit past the two years
            then, now = blobs(repo, base["tree"], token, cache), blobs(repo, later["tree"], token, cache)
            if then is None or now is None:
                skip("file list too large to read")
                continue

            bug_paths = {bug["path"] for bug in project["bugs"]}
            typical = statistics.median(bug["bytes"] for bug in project["bugs"])
            found = []
            for path, (sha, size) in then.items():
                if not path.endswith(EXTENSIONS[language]) or EXCLUDED.search(path) or path in bug_paths:
                    continue
                if not MIN_BYTES <= size <= MAX_BYTES or now.get(path, (None,))[0] != sha:
                    continue
                found.append((abs(size - typical), path, sha, size))
            if not found:
                skip("no unchanged source file of a suitable size")
                continue
            for _distance, path, sha, size in sorted(found)[:PER_PROJECT]:
                rows.append({
                    "repo": repo, "language": language, "license": project["license"],
                    "path": path, "blob": sha, "bytes": size,
                    "base_commit": base["sha"], "base_date": base["date"],
                    "until_commit": later["sha"], "until_date": later["date"],
                })
    finally:
        with open(cache_file, "w", encoding="utf-8") as handle:
            json.dump(cache, handle, sort_keys=True)

    rows.sort(key=lambda r: (r["language"], r["repo"], r["path"]))
    out = os.path.join(args.out, "stable-files.jsonl")
    with open(out, "w", encoding="utf-8") as handle:
        for row in rows:
            handle.write(json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n")
    projects = len({(r["language"], r["repo"]) for r in rows})
    print(f"stable-files.jsonl: {len(rows)} files from {projects} projects")
    for reason, count in sorted(skipped.items(), key=lambda item: -item[1]):
        print(f"  skipped {count} projects: {reason}")


if __name__ == "__main__":
    main()
