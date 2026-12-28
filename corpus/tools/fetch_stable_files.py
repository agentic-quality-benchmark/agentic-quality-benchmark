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

For the projects whose published security fixes are in the corpus the rule is
turned round (see `advisory_files`), and those rows carry `domain: "security"`.

Run from the repository root (the anonymous GitHub limit is too low):

  GITHUB_TOKEN=<token> python3 corpus/tools/fetch_stable_files.py --corpus corpus/v0.1 --out <dir> \\
      [--bugsinpy <BugsInPy checkout>] [--funnel]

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

# Per language: size bounds in bytes, most files listed per project, and whether every bug
# commit of a project that is two years old is a starting point or only the newest one.
DEFAULT_RULES = {"min_bytes": 1500, "max_bytes": 40000, "per_project": 8, "all_bases": False, "also_excluded": None}
# A Python file at the top of a repository is a setup, release or vendored helper script.
LANGUAGE_RULES = {"python": {"per_project": 16, "all_bases": True, "also_excluded": re.compile(r"^[^/]+$")}}

FUNNEL = ("listed", "excluded_path", "bug_file", "size", "changed", "unchanged", "written")

EXTENSIONS = {
    "rust": (".rs",), "typescript": (".ts", ".tsx"), "python": (".py",),
    "go": (".go",), "java": (".java",), "javascript": (".js", ".jsx", ".mjs", ".cjs"),
}

# Files listed beside the published security fixes: only paths that name a security concern.
# Keep in step with SECURITY_PATH and ADVISORY_PATH in harness/src/importers/stable-files.ts.
SECURITY_WORDS = (
    "auth|authn|authz|oauth|jwt|password|passwd|credential|credentials|session|sessions|cookie|cookies|csrf|"
    "crypto|cipher|encrypt|decrypt|hmac|signature|sanitize|sanitizer|escape|escaping|permission|permissions|"
    "acl|secret|secrets"
)
# Wider than SECURITY_WORDS: with those alone only 9 of the 52 projects gave a file.
ADVISORY_WORDS = SECURITY_WORDS + (
    "|valid|validate|validator|validators|validation|guard|guards|token|tokens|login|signin|"
    "sanitise|sanitiser|sanitization|xss|redirect|redirects|upload|uploads|tls|cert|certs|certificate|certificates|security"
)
ADVISORY_PATH = re.compile(rf"(^|[^a-z])({ADVISORY_WORDS})([^a-z]|$)")
# Top-level files, helper scripts under bin/, and third-party code a project repackages.
ADVISORY_ALSO_EXCLUDED = re.compile(r"^[^/]+$|(^|/)(bin|cglib|asm|objenesis|javapoet)/")
ADVISORY_PER_PROJECT = 6
ADVISORY_FUNNEL = ("listed", "excluded_path", "fix_file", "size", "not_security_path", "changed", "unchanged", "written")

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
            if sample["domain"] != "defects":
                continue  # security fixes are handled by advisory_files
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


def bugsinpy_paths(checkout):
    """Every file a BugsInPy fix touches, whether or not that bug is in the corpus."""
    paths = set()
    projects = os.path.join(checkout, "projects")
    for project in sorted(os.listdir(projects)):
        bugs = os.path.join(projects, project, "bugs")
        for bug in sorted(os.listdir(bugs)) if os.path.isdir(bugs) else []:
            patch = os.path.join(bugs, bug, "bug_patch.txt")
            if os.path.exists(patch):
                with open(patch, encoding="utf-8", errors="replace") as handle:
                    paths.update(re.findall(r"^diff --git a/(\S+) b/", handle.read(), re.MULTILINE))
    return paths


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


def later_commit(repo, base, head, token, cache):
    """The project's state two years after `base`, not today's: over six or eight years nearly
    every file is touched by a reformat or a rename."""
    until = datetime.date.fromisoformat(base["date"]) + datetime.timedelta(days=MIN_STABLE_DAYS + 30)
    listed = github(f"repos/{repo}/commits?until={until.isoformat()}T00:00:00Z&per_page=1", token, cache)
    later = commit_info(repo, listed[0]["sha"], token, cache) if listed else None
    if not later or days_between(base["date"], later["date"]) < MIN_STABLE_DAYS:
        return head  # a quiet project: its head is the first commit past the two years
    return later


def classify(path, sha, size, now, language, bug_paths, rules):
    """Where a file leaves the funnel; `unchanged` means it qualifies."""
    if EXCLUDED.search(path) or (rules["also_excluded"] and rules["also_excluded"].search(path)):
        return "excluded_path"
    if path in bug_paths:
        return "bug_file"
    if not rules["min_bytes"] <= size <= rules["max_bytes"]:
        return "size"
    return "unchanged" if now.get(path, (None,))[0] == sha else "changed"


def stable_files(language, repo, project, known_bug_paths, token, cache):
    """Rows for one project, its funnel, and the reason it gave none."""
    rules = {**DEFAULT_RULES, **LANGUAGE_RULES.get(language, {})}
    funnel = dict.fromkeys(FUNNEL, 0)
    head = commit_info(repo, "HEAD", token, cache)
    if not head:
        return [], funnel, "repository not found"
    bases = {}
    for bug in project["bugs"]:
        info = commit_info(repo, bug["commit"], token, cache)
        if info and days_between(info["date"], head["date"]) >= MIN_STABLE_DAYS:
            bases[info["sha"]] = info
    # Newest first: a file that qualifies from several bug commits is recorded at the newest.
    bases = sorted(bases.values(), key=lambda b: (b["date"], b["sha"]), reverse=True)
    if not bases:
        return [], funnel, "less than two years between the bug and today's head"
    if not rules["all_bases"]:
        bases = bases[:1]
    funnel["bases"] = len(bases)

    bug_paths = {bug["path"] for bug in project["bugs"]} | known_bug_paths
    typical = statistics.median(bug["bytes"] for bug in project["bugs"])
    outcome, found, seen_blobs, unreadable = {}, [], set(), 0
    for base in bases:
        later = later_commit(repo, base, head, token, cache)
        then, now = blobs(repo, base["tree"], token, cache), blobs(repo, later["tree"], token, cache)
        if then is None or now is None:
            unreadable += 1
            continue
        for path, (sha, size) in sorted(then.items()):
            if not path.endswith(EXTENSIONS[language]) or outcome.get(path) == "unchanged":
                continue
            result = classify(path, sha, size, now, language, bug_paths, rules)
            if FUNNEL.index(result) > FUNNEL.index(outcome.get(path, "listed")):
                outcome[path] = result
            if result != "unchanged" or sha in seen_blobs:
                continue  # also a file an earlier commit already gave under another name
            found.append((abs(size - typical), path, {
                "repo": repo, "language": language, "license": project["license"],
                "path": path, "blob": sha, "bytes": size,
                "base_commit": base["sha"], "base_date": base["date"],
                "until_commit": later["sha"], "until_date": later["date"],
            }))
        seen_blobs.update(row["blob"] for _distance, _path, row in found)
    funnel["listed"] = len(outcome)
    for result in outcome.values():
        funnel[result] += 1
    if unreadable == len(bases):
        return [], funnel, "file list too large to read"
    if not found:
        return [], funnel, "no unchanged source file of a suitable size"
    rows = [row for _distance, _path, row in sorted(found, key=lambda f: f[:2])[:rules["per_project"]]]
    funnel["written"] = len(rows)
    return rows, funnel, None


def advisory_samples(corpus_dir):
    """Real vulnerable files in the corpus, by (language, repository)."""
    projects = {}
    for root, _dirs, names in os.walk(os.path.join(corpus_dir, "security")):
        for name in sorted(names):
            if not name.endswith(".json"):
                continue
            with open(os.path.join(root, name), encoding="utf-8") as handle:
                sample = json.load(handle)
            meta = sample["metadata"]
            fix = re.match(r"https://github\.com/([^/]+/[^/]+)/commit/([0-9a-f]{40})$", meta.get("source_url", ""))
            if not meta["source"].startswith("ghsa:") or not fix or sample["language"] not in EXTENSIONS:
                continue
            entry = projects.setdefault((sample["language"], fix.group(1)), {"license": meta.get("license"), "fixes": []})
            entry["fixes"].append({
                "base": meta["source"].rsplit("@", 1)[1], "fix": fix.group(2),
                "paths": [f["path"] for f in sample["files"]],
                "bytes": len(sample["files"][0]["content"].encode("utf-8")),
            })
    return projects


def is_security_path(path):
    return bool(ADVISORY_PATH.search(re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", path).lower()))


def advisory_files(language, repo, project, token, cache):
    """Files unchanged for the two years BEFORE a security fix and still unchanged today.

    Most advisories are too recent for "two years later" to exist. So the rule is turned round:
    the file is the same blob two years before the vulnerable commit, at that commit, and on the
    project's default branch on the day this runs. No file the fix commit touches is listed.
    """
    rules = {**DEFAULT_RULES, **LANGUAGE_RULES.get(language, {}), "also_excluded": ADVISORY_ALSO_EXCLUDED}
    funnel = dict.fromkeys(ADVISORY_FUNNEL, 0)
    head = commit_info(repo, "HEAD", token, cache)
    if not head:
        return [], funnel, "repository not found"
    # The newest fix: every other one then lies inside the checked span or before it.
    fixes = []
    for fix in project["fixes"]:
        base, commit = commit_info(repo, fix["base"], token, cache), github(f"repos/{repo}/commits/{fix['fix']}", token, cache)
        if base and commit:
            fixes.append((base, {f["filename"] for f in commit.get("files", [])} | set(fix["paths"])))
    if not fixes:
        return [], funnel, "commit not found"
    base = max((b for b, _ in fixes), key=lambda b: (b["date"], b["sha"]))
    touched = set().union(*(paths for _, paths in fixes))
    before = datetime.date.fromisoformat(base["date"]) - datetime.timedelta(days=MIN_STABLE_DAYS)
    listed = github(f"repos/{repo}/commits?sha={base['sha']}&until={before.isoformat()}T00:00:00Z&per_page=1", token, cache)
    since = commit_info(repo, listed[0]["sha"], token, cache) if listed else None
    if not since or days_between(since["date"], base["date"]) < MIN_STABLE_DAYS:
        return [], funnel, "less than two years of history before the fix"
    trees = [blobs(repo, c["tree"], token, cache) for c in (since, base, head)]
    if any(tree is None for tree in trees):
        return [], funnel, "file list too large to read"
    then, at_base, now = trees

    typical = statistics.median(fix["bytes"] for fix in project["fixes"])
    found = []
    for path, (sha, size) in sorted(at_base.items()):
        if not path.endswith(EXTENSIONS[language]):
            continue
        result = classify(path, sha, size, now, language, set(), rules)
        if path in touched and result != "excluded_path":
            result = "fix_file"
        elif result in ("changed", "unchanged") and not is_security_path(path):
            result = "not_security_path"
        elif result == "unchanged" and then.get(path, (None,))[0] != sha:
            result = "changed"
        funnel["listed"] += 1
        funnel[result] += 1
        if result == "unchanged":
            found.append((abs(size - typical), path, {
                "repo": repo, "language": language, "license": project["license"], "domain": "security",
                "path": path, "blob": sha, "bytes": size,
                "since_commit": since["sha"], "since_date": since["date"],
                "base_commit": base["sha"], "base_date": base["date"],
                "until_commit": head["sha"], "until_date": head["date"],
            }))
    if not found:
        return [], funnel, "no unchanged security-relevant file of a suitable size"
    rows = [row for _distance, _path, row in sorted(found, key=lambda f: f[:2])[:ADVISORY_PER_PROJECT]]
    funnel["written"] = len(rows)
    return rows, funnel, None


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--corpus", required=True, help="corpus directory holding the real bugs")
    parser.add_argument("--out", required=True, help="directory the snapshot is written to")
    parser.add_argument("--bugsinpy", help="BugsInPy checkout: leave out every Python file one of its fixes touches")
    parser.add_argument("--funnel", action="store_true", help="print what each project lost at each rule")
    args = parser.parse_args()
    token = os.environ.get("GITHUB_TOKEN")

    os.makedirs(args.out, exist_ok=True)
    cache_file = os.path.join(args.out, "github-cache.json")
    cache = json.load(open(cache_file, encoding="utf-8")) if os.path.exists(cache_file) else {}

    rows, skipped, funnels = [], {}, {}
    known = {"python": bugsinpy_paths(args.bugsinpy)} if args.bugsinpy else {}
    try:
        for (language, repo), project in sorted(bug_samples(args.corpus).items()):
            found, funnels[(language, repo)], reason = stable_files(language, repo, project, known.get(language, set()), token, cache)
            rows.extend(found)
            if reason:
                skipped[reason] = skipped.get(reason, 0) + 1
        advisory_skipped, advisory_funnels = {}, {}
        for (language, repo), project in sorted(advisory_samples(args.corpus).items()):
            found, advisory_funnels[(language, repo)], reason = advisory_files(language, repo, project, token, cache)
            rows.extend(found)
            if reason:
                advisory_skipped[reason] = advisory_skipped.get(reason, 0) + 1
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
    advisory = [r for r in rows if r.get("domain")]
    print(f"  of which beside security fixes: {len(advisory)} files from {len({(r['language'], r['repo']) for r in advisory})} projects")
    for reason, count in sorted(advisory_skipped.items(), key=lambda item: -item[1]):
        print(f"  skipped {count} security-fix projects: {reason}")
    if args.funnel:
        print("security-fix language repo " + " ".join(ADVISORY_FUNNEL))
        for (language, repo), funnel in sorted(advisory_funnels.items()):
            print(f"security-fix {language} {repo} " + " ".join(str(funnel[k]) for k in ADVISORY_FUNNEL))
        print("language repo bug-commits " + " ".join(FUNNEL))
        for (language, repo), funnel in sorted(funnels.items()):
            print(f"{language} {repo} {funnel.get('bases', 0)} " + " ".join(str(funnel[k]) for k in FUNNEL))


if __name__ == "__main__":
    main()
