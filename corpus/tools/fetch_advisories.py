#!/usr/bin/env python3
"""Snapshot published security fixes from the GitHub Advisory Database.

The snapshot is the input of `aqb import-advisories`, which turns each fix
into one sample: the file the fix changed, as it was just before the fix.

An advisory is kept when it is reviewed, not withdrawn, names at least one
CWE, names the package's source repository on github.com, and references
exactly one commit of that repository (the fix). For each one the script reads
the commit (parent, date, changed files and their patches) and the repository's
licence. Everything else is decided by the importer, offline.

To save API calls the advisory list is asked only for the CWE ids the corpus
has a security category for (`--cwes`); the importer holds the same list and
checks it again.

Run from the repository root (the anonymous GitHub limit is too low):

  GITHUB_TOKEN=<token> python3 corpus/tools/fetch_advisories.py --out <dir>

The snapshot holds patches and metadata, no whole files: the importer fetches
each file from the project's own repository. Advisory text is not copied apart
from the one-line summary.
"""

import argparse
import http.client
import json
import os
import re
import time
import urllib.error
import urllib.request

ECOSYSTEMS = ("npm", "pip", "go", "rust", "maven")
# CWE numbers that map to a security category of corpus v0.1 (see harness/src/importers/advisories.ts).
CWES = "22,23,36,77,78,79,80,89,90,113,134,259,321,327,328,330,338,470,601,643,798,918"
COMMIT_URL = re.compile(r"^https://github\.com/([\w.-]+/[\w.-]+)/commit/([0-9a-f]{7,40})(?:[?#].*)?$")
REPO_URL = re.compile(r"^https?://github\.com/([\w.-]+/[\w.-]+?)(?:\.git)?(?:[/#?].*)?$")


class Api:
    """GitHub REST reads with a response cache on disk, so that a re-run costs no calls."""

    def __init__(self, token, cache_file):
        self.token = token
        self.cache_file = cache_file
        self.cache = json.load(open(cache_file, encoding="utf-8")) if os.path.exists(cache_file) else {}
        self.calls = 0

    def save(self):
        with open(self.cache_file + ".tmp", "w", encoding="utf-8") as handle:
            json.dump(self.cache, handle, sort_keys=True)
        os.replace(self.cache_file + ".tmp", self.cache_file)

    def get(self, path):
        """Returns {"body": parsed JSON or None, "next": path of the next page or None}."""
        if path in self.cache:
            return self.cache[path]
        request = urllib.request.Request(f"https://api.github.com/{path}")
        request.add_header("Accept", "application/vnd.github+json")
        request.add_header("User-Agent", "aqb-corpus-fetch")
        if self.token:
            request.add_header("Authorization", f"Bearer {self.token}")
        for attempt in range(5):
            try:
                with urllib.request.urlopen(request, timeout=90) as response:
                    link = re.search(r"<https://api\.github\.com/([^>]+)>;\s*rel=\"next\"", response.headers.get("Link") or "")
                    entry = {"body": json.load(response), "next": link.group(1) if link else None}
                    break
            except urllib.error.HTTPError as error:
                if error.code in (404, 409, 410, 422, 451):
                    entry = {"body": None, "next": None}
                    break
                if error.code in (403, 429):
                    if not self.token:
                        raise SystemExit("GitHub rate limit reached: set GITHUB_TOKEN") from error
                    reset = int(error.headers.get("X-RateLimit-Reset") or 0)
                    if error.headers.get("X-RateLimit-Remaining") == "0" and reset:
                        self.save()
                        time.sleep(max(5, min(reset - time.time() + 5, 3700)))
                        continue
                time.sleep(5 * (attempt + 1))
            except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError):
                time.sleep(5 * (attempt + 1))
        else:
            self.save()
            raise SystemExit(f"GitHub API failed for {path}")
        self.cache[path] = entry
        self.calls += 1
        if self.calls % 100 == 0:
            self.save()
        return entry


def list_advisories(api, ecosystem, cwes, max_pages):
    path = f"advisories?type=reviewed&ecosystem={ecosystem}&cwes={cwes}&sort=published&direction=desc&per_page=100"
    pages = 0
    while path and pages < max_pages:
        page = api.get(path)
        for advisory in page["body"] or []:
            yield advisory
        path = page["next"]
        pages += 1


def fix_commit(advisory):
    """(repository, sha) of the one fix commit, or (None, reason)."""
    source = REPO_URL.match(advisory.get("source_code_location") or "")
    if not source:
        return None, "no source repository on github.com"
    repo = source.group(1)
    commits = set()
    for url in advisory.get("references") or []:
        found = COMMIT_URL.match(url)
        if found and found.group(1).lower() == repo.lower():
            commits.add(found.group(2))
    if not commits:
        return None, "no reference to a commit of the source repository"
    if len(commits) > 1:
        return None, "more than one commit referenced"
    return repo, commits.pop()


def unified_diff(files):
    """Rebuild a unified diff from the commit API's per-file patches. Files without a patch are named only."""
    out, missing = [], []
    for entry in files:
        new = entry["filename"]
        old = entry.get("previous_filename") or new
        if entry.get("patch") is None:
            missing.append(new)
            continue
        out.append(f"diff --git a/{old} b/{new}")
        out.append("--- /dev/null" if entry["status"] == "added" else f"--- a/{old}")
        out.append("+++ /dev/null" if entry["status"] == "removed" else f"+++ b/{new}")
        out.append(entry["patch"])
    return "\n".join(out) + "\n", missing


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True, help="directory the snapshot is written to")
    parser.add_argument("--cwes", default=CWES, help="comma-separated CWE numbers to ask for")
    parser.add_argument("--max-pages", type=int, default=30, help="pages of 100 advisories read per ecosystem")
    args = parser.parse_args()

    os.makedirs(args.out, exist_ok=True)
    api = Api(os.environ.get("GITHUB_TOKEN"), os.path.join(args.out, "github-cache.json"))
    rows, funnel, seen = [], {}, set()

    def count(stage):
        funnel[stage] = funnel.get(stage, 0) + 1

    try:
        for ecosystem in ECOSYSTEMS:
            for advisory in list_advisories(api, ecosystem, args.cwes, args.max_pages):
                ghsa = advisory["ghsa_id"]
                if ghsa in seen:
                    continue
                seen.add(ghsa)
                count("advisories read")
                if advisory.get("withdrawn_at"):
                    count("dropped: withdrawn")
                    continue
                cwes = [c["cwe_id"] for c in advisory.get("cwes") or []]
                if not cwes:
                    count("dropped: no CWE id")
                    continue
                repo, sha = fix_commit(advisory)
                if repo is None:
                    count(f"dropped: {sha}")
                    continue
                commit = api.get(f"repos/{repo}/commits/{sha}")["body"]
                if not commit:
                    count("dropped: commit not found")
                    continue
                if len(commit["parents"]) != 1:
                    count("dropped: commit is a merge or has no parent")
                    continue
                info = api.get(f"repos/{repo}")["body"]
                licence = ((info or {}).get("license") or {}).get("spdx_id")
                patch, missing = unified_diff(commit.get("files") or [])
                count("written to the snapshot")
                rows.append({
                    "ghsa_id": ghsa,
                    "cve_id": advisory.get("cve_id"),
                    "summary": " ".join((advisory.get("summary") or "").split())[:200],
                    "severity": advisory.get("severity"),
                    "published": (advisory.get("published_at") or "")[:10],
                    "cwes": cwes,
                    "ecosystem": ecosystem,
                    "repo": repo,
                    "fix_commit": commit["sha"],
                    "parent": commit["parents"][0]["sha"],
                    "commit_date": commit["commit"]["committer"]["date"][:10],
                    "license": None if licence in (None, "NOASSERTION") else licence,
                    "files_without_patch": missing,
                    "patch": patch,
                })
    finally:
        api.save()

    rows.sort(key=lambda r: r["ghsa_id"])
    with open(os.path.join(args.out, "advisories.jsonl"), "w", encoding="utf-8") as handle:
        for row in rows:
            handle.write(json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n")
    with open(os.path.join(args.out, "fetch-funnel.txt"), "w", encoding="utf-8") as handle:
        for stage, number in sorted(funnel.items(), key=lambda item: -item[1]):
            handle.write(f"{number:6d}  {stage}\n")
    print(f"advisories.jsonl: {len(rows)} fixes from {len({r['repo'].lower() for r in rows})} projects")
    for stage, number in sorted(funnel.items(), key=lambda item: -item[1]):
        print(f"{number:6d}  {stage}")


if __name__ == "__main__":
    main()
