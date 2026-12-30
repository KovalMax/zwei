"""Issue and verify annotated release tags using GitHub's main push records."""
import json
import os
import re
import subprocess
import sys

VERSION = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
CHECKS = {
    "ci.yml": {"Go format and lint", "Go unit tests", "Realtime log exporter tests",
               "Angular tests and build", "Playwright E2E", "Release and security contract tests"},
    "security.yml": {"Go vulnerabilities", "npm vulnerabilities (e2e)",
                     "npm vulnerabilities (frontend-app)", "npm vulnerabilities (.opencode)"},
}


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def api(path, data=None):
    env = os.environ.copy()
    token = env.pop("APP_TOKEN", None)
    args = ["gh", "api", f"repos/{env['GITHUB_REPOSITORY']}/{path}"]
    if data is not None:
        env["GH_TOKEN"] = token
        args += ["--input", "-"]
    return json.loads(subprocess.check_output(args, env=env, text=True,
                                             input=json.dumps(data) if data else None))


def next_tag(tags, labels):
    versions = [tuple(map(int, m.groups())) for t in tags if (m := VERSION.fullmatch(t))]
    version = list(max(versions, default=(0, 0, 0)))
    bumps = [i for i, level in enumerate(("major", "minor", "patch")) if f"release:{level}" in labels]
    require(len(bumps) <= 1, "Conflicting release labels; choose one and rerun.")
    index = bumps[0] if bumps else 2
    version[index] += 1
    version[index+1:] = [0] * (2-index)
    return "v" + ".".join(map(str, version))


def jobs(run):
    result = api(f"actions/runs/{run['id']}/jobs?per_page=100")
    require(len(result["jobs"]) == result["total_count"], "Incomplete job list")
    return {j["name"] for j in result["jobs"] if j["conclusion"] == "success"}


def verified(sha):
    for workflow, required in CHECKS.items():
        runs = api(f"actions/workflows/{workflow}/runs?branch=main&event=push&head_sha={sha}&per_page=1")
        if not runs["workflow_runs"]:
            return False
        run = runs["workflow_runs"][0]
        if (run["head_sha"] != sha or run["head_branch"] != "main" or run["event"] != "push"
                or run["conclusion"] != "success" or not required <= jobs(run)):
            return False
    return True


def plan(sha):
    if api("git/ref/heads/main")["object"]["sha"] != sha or not verified(sha):
        return None
    refs = api("git/matching-refs/tags/v")
    tags = [r["ref"].removeprefix("refs/tags/") for r in refs]
    latest = max(((tuple(map(int, m.groups())), t) for t in tags if (m := VERSION.fullmatch(t))), default=None)
    if latest and api(f"commits/{latest[1]}")["sha"] == sha:
        return None
    prs = [p for p in api(f"commits/{sha}/pulls") if p["merged_at"] and
           p["base"]["ref"] == "main" and p["merge_commit_sha"] == sha]
    require(len(prs) == 1, "Expected one merged main PR for the push")
    return next_tag(tags, {label["name"] for label in prs[0]["labels"]})


def validate(tag, sha):
    require(VERSION.fullmatch(tag), "Expected vMAJOR.MINOR.PATCH")
    ref = api(f"git/ref/tags/{tag}")["object"]
    require(ref["type"] == "tag", "Expected an annotated CI tag")
    obj = api(f"git/tags/{ref['sha']}")
    require(obj["tag"] == tag and obj["object"]["type"] == "commit" and
            obj["object"]["sha"] == sha, "Tag target mismatch")
    match = re.fullmatch(r"Zwei release run ([0-9]+)", obj["message"].strip())
    require(match, "Missing release run")
    run = api(f"actions/runs/{match[1]}")
    require(run["path"] == ".github/workflows/release-tag.yml" and run["event"] == "workflow_run"
            and run["head_branch"] == "main" and run["head_sha"] == sha and run["conclusion"] == "success"
            and f"Issued {tag} {ref['sha']}" in jobs(run), "No matching successful issuance receipt")
    require(api(f"compare/{sha}...main")["status"] in ("ahead", "identical"), "Commit outside main")
    require(verified(sha), "Main push checks missing or unsuccessful")


def output(key, value):
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        print(f"{key}={value}", file=out)


if __name__ == "__main__":
    mode = sys.argv[1]
    sha = os.environ["GITHUB_SHA"]
    if mode == "verify":
        validate(os.environ["TAG"], sha)
    elif mode == "plan":
        if tag := plan(sha):
            output("tag", tag)
    elif mode == "create":
        tag = os.environ["TAG"]
        require(plan(sha) == tag, "Release plan changed")
        obj = api("git/tags", {"tag": tag, "message": f"Zwei release run {os.environ['GITHUB_RUN_ID']}",
                               "object": sha, "type": "commit"})
        api("git/refs", {"ref": f"refs/tags/{tag}", "sha": obj["sha"]})
        output("receipt", f"{tag} {obj['sha']}")
    else:
        raise SystemExit("Unknown command")
