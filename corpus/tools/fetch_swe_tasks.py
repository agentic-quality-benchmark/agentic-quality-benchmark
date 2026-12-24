#!/usr/bin/env python3
"""Snapshot Rust and TypeScript bug-fix tasks from two public datasets.

The snapshot is the input of `aqb import-swe-tasks`. It holds, per task, the
repository, the commit before the fix, the fixing patch, the date and the
evidence that the task is a bug fix. It holds no project code: the importer
fetches each file from the project's own repository.

Datasets, pinned to a revision so that a re-run reads the same rows:

  swe-rebench-v2   nebius/SWE-rebench-V2 (CC BY 4.0). Carries a licence and a
                   category per task. Tasks are kept when every category is a
                   bug category, the dataset's own quality code is "A", the
                   licence is on the allow-list and at most three files change.
  swe-bench-live   SWE-bench-Live/MultiLang (MIT). Carries neither, so the
                   licence and the labels of the linked issue are read from the
                   GitHub API. Set GITHUB_TOKEN: the anonymous limit is too low.

Run from the repository root:

  uv run --no-project --with duckdb python corpus/tools/fetch_swe_tasks.py --out <dir>

Only the columns needed are read, over HTTP range requests; neither dataset is
downloaded whole.
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

REBENCH_REV = "d7608f017a29ab256400ad4b73d5248d97204966"
LIVE_REV = "dd79647e74fd1db6297b636edbed3a528bf0ef05"
REBENCH_URL = (
    f"https://huggingface.co/datasets/nebius/SWE-rebench-V2/resolve/{REBENCH_REV}"
    "/data/train-00000-of-00001.parquet"
)
LIVE_URL = (
    f"https://huggingface.co/datasets/SWE-bench-Live/MultiLang/resolve/{LIVE_REV}"
    "/data/{split}-00000-of-00001.parquet"
)

# Licences whose code may be redistributed inside the corpus with attribution.
PERMISSIVE = {
    "MIT", "MIT-0", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC",
    "Unlicense", "CC0-1.0", "0BSD", "Zlib", "BSL-1.0",
}

LANGUAGES = {"rust": "rust", "ts": "typescript"}


def title_of(problem_statement):
    for line in (problem_statement or "").splitlines():
        line = line.strip().lstrip("#").strip()
        if line:
            return line[:160]
    return ""


def write_jsonl(path, rows):
    rows = sorted(rows, key=lambda r: r["instance_id"])
    with open(path, "w", encoding="utf-8") as handle:
        for row in rows:
            handle.write(json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n")
    print(f"{os.path.basename(path)}: {len(rows)} tasks")


def fetch_rebench(con, out_dir):
    licences = ", ".join(f"'{name}'" for name in sorted(PERMISSIVE))
    rows = con.execute(
        f"""
        SELECT instance_id, repo, base_commit, CAST(created_at AS VARCHAR), language, license,
               meta.llm_metadata.pr_categories, patch, problem_statement
        FROM read_parquet('{REBENCH_URL}')
        WHERE language IN ('rust', 'ts')
          AND meta.num_modified_files <= 3
          AND meta.llm_metadata.code = 'A'
          AND license IN ({licences})
        """
    ).fetchall()
    by_language = {key: [] for key in LANGUAGES}
    for instance_id, repo, base, created, language, licence, categories, patch, statement in rows:
        categories = sorted(categories or [])
        if not categories or not all(c.endswith("_bug") for c in categories):
            continue
        by_language[language].append({
            "dataset": "swe-rebench-v2",
            "instance_id": instance_id,
            "repo": repo,
            "base_commit": base,
            "created_at": created[:10],
            "language": LANGUAGES[language],
            "license": licence,
            "categories": categories,
            "labels": None,
            "title": title_of(statement),
            "patch": patch,
        })
    for language, tasks in by_language.items():
        write_jsonl(os.path.join(out_dir, f"swe-rebench-v2.{language}.jsonl"), tasks)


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
            with urllib.request.urlopen(request, timeout=60) as response:
                cache[path] = json.load(response)
                return cache[path]
        except urllib.error.HTTPError as error:
            if error.code in (404, 410, 451):
                cache[path] = None
                return None
            if error.code == 403 and not token:
                raise SystemExit("GitHub rate limit reached: set GITHUB_TOKEN") from error
            time.sleep(3 * (attempt + 1))
        except (urllib.error.URLError, TimeoutError):
            time.sleep(3 * (attempt + 1))
    raise SystemExit(f"GitHub API failed for {path}")


def fetch_live(con, out_dir, token):
    cache_file = os.path.join(out_dir, "github-cache.json")
    cache = json.load(open(cache_file, encoding="utf-8")) if os.path.exists(cache_file) else {}
    try:
        for split, language in LANGUAGES.items():
            rows = con.execute(
                f"""
                SELECT instance_id, repo, base_commit, created_at, issue_numbers, patch, problem_statement
                FROM read_parquet('{LIVE_URL.format(split=split)}')
                """
            ).fetchall()
            tasks = []
            for instance_id, repo, base, created, issues, patch, statement in rows:
                info = github(f"repos/{repo}", token, cache)
                licence = ((info or {}).get("license") or {}).get("spdx_id")
                labels = []
                for number in issues or []:
                    issue = github(f"repos/{repo}/issues/{number}", token, cache)
                    labels.extend(label["name"] for label in (issue or {}).get("labels", []))
                tasks.append({
                    "dataset": "swe-bench-live",
                    "instance_id": instance_id,
                    "repo": repo,
                    "base_commit": base,
                    "created_at": (created or "")[:10],
                    "language": language,
                    "license": licence,
                    "categories": None,
                    "labels": sorted(set(labels)),
                    "title": title_of(statement),
                    "patch": patch,
                })
            write_jsonl(os.path.join(out_dir, f"swe-bench-live.{split}.jsonl"), tasks)
    finally:
        with open(cache_file, "w", encoding="utf-8") as handle:
            json.dump(cache, handle, sort_keys=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True, help="directory the snapshot is written to")
    parser.add_argument("--only", choices=["swe-rebench-v2", "swe-bench-live"], help="fetch one dataset")
    args = parser.parse_args()

    try:
        import duckdb
    except ImportError:
        sys.exit("duckdb is required: uv run --no-project --with duckdb python corpus/tools/fetch_swe_tasks.py ...")

    os.makedirs(args.out, exist_ok=True)
    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs;")
    if args.only in (None, "swe-rebench-v2"):
        fetch_rebench(con, args.out)
    if args.only in (None, "swe-bench-live"):
        fetch_live(con, args.out, os.environ.get("GITHUB_TOKEN"))


if __name__ == "__main__":
    main()
