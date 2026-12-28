#!/usr/bin/env python3
"""Copy each upstream project's licence file into corpus/v0.1/licenses/.

MIT, BSD, ISC and Apache-2.0 all ask that copies of the code carry the
copyright notice and the licence text. The corpus holds files copied from
many projects, so it carries each project's own licence file, as GitHub
reports it, beside the samples:

  corpus/v0.1/licenses/<owner>__<name>.txt

Projects come from the samples' own metadata, as in third_party.py. Run from
the repository root after an import:

  GITHUB_TOKEN=<token> python3 corpus/tools/fetch_licenses.py

A project whose licence file GitHub cannot return is listed at the end and
makes the script exit with status 1.
"""

import base64
import glob
import json
import os
import sys
import time
import urllib.error
import urllib.request

CORPUS = os.path.join("corpus", "v0.1")
OUT = os.path.join(CORPUS, "licenses")


def projects():
    found = {}
    for path in glob.glob(os.path.join(CORPUS, "*", "*", "*.json")):
        with open(path, encoding="utf-8") as handle:
            meta = json.load(handle)["metadata"]
        url = meta.get("source_url", "")
        if not meta.get("license") or not url.startswith("https://github.com/"):
            continue
        owner, name = url.split("/")[3:5]
        found.setdefault(f"{owner}/{name}", set()).add(meta["license"])
    return found


def licence_text(repo, token):
    request = urllib.request.Request(f"https://api.github.com/repos/{repo}/license")
    request.add_header("Accept", "application/vnd.github+json")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    for attempt in range(4):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                body = json.load(response)
            return base64.b64decode(body["content"]).decode("utf-8", errors="replace"), body.get("path", "LICENSE")
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return None, None
            if attempt == 3:
                raise
        except (urllib.error.URLError, OSError):
            if attempt == 3:
                raise
        time.sleep(2 * (attempt + 1))
    return None, None


def main():
    token = os.environ.get("GITHUB_TOKEN", "")
    os.makedirs(OUT, exist_ok=True)
    wanted = projects()
    missing = []
    written = 0
    for repo in sorted(wanted, key=str.lower):
        target = os.path.join(OUT, repo.replace("/", "__") + ".txt")
        if os.path.exists(target):
            continue
        text, path = licence_text(repo, token)
        if text is None:
            missing.append(repo)
            continue
        header = f"Licence file of https://github.com/{repo} ({path}), copied unchanged below this line.\n\n"
        with open(target, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(header + text.replace("\r\n", "\n"))
        written += 1
    keep = {repo.replace("/", "__") + ".txt" for repo in wanted}
    stale = sorted(name for name in os.listdir(OUT) if name.endswith(".txt") and name not in keep)
    for name in stale:
        os.remove(os.path.join(OUT, name))
    print(f"{len(wanted)} projects, {written} licence files written, {len(stale)} removed, {len(missing)} missing")
    for repo in missing:
        print(f"  no licence file from GitHub: {repo}")
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
