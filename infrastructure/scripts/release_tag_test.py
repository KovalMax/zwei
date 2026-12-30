import unittest
from unittest.mock import patch

import release_tag as policy


class GitHubTransportTest(unittest.TestCase):
    def test_ref_creation_uses_the_workflow_token(self):
        with patch.dict(policy.os.environ, {"GITHUB_REPOSITORY": "owner/repo", "GH_TOKEN": "fixture"}, clear=True), \
                patch.object(policy.subprocess, "check_output", return_value="{}") as command:
            policy.api("git/refs", {"ref": "refs/tags/v1.11.0", "sha": "object"})
            self.assertEqual(command.call_args.args[0], ["gh", "api", "repos/owner/repo/git/refs", "--input", "-"])
            self.assertNotIn("env", command.call_args.kwargs)


class ReleasePolicyTest(unittest.TestCase):
    def test_numeric_version_order_and_labels(self):
        tags = ["v1.9.9", "v1.10.15", "v4.0.0-rc1", "other"]
        self.assertEqual(policy.next_tag(tags, []), "v1.10.16")
        for label, expected in (("patch", "v1.10.16"), ("minor", "v1.11.0"), ("major", "v2.0.0")):
            self.assertEqual(policy.next_tag(tags, ["bug", "release:" + label]), expected)
        with self.assertRaises(SystemExit):
            policy.next_tag(tags, ["release:minor", "release:major"])

    def setUp(self):
        self.responses = {
            "git/ref/heads/main": {"object": {"sha": "commit"}},
            "git/matching-refs/tags/v": [{"ref": "refs/tags/v1.10.15"}],
            "commits/v1.10.15": {"sha": "old"},
            "commits/commit/pulls": [{"merged_at": "today", "base": {"ref": "main"},
                                     "merge_commit_sha": "commit", "labels": [{"name": "release:minor"}]}],
            "git/ref/tags/v1.11.0": {"object": {"type": "tag", "sha": "object"}},
            "git/tags/object": {"tag": "v1.11.0", "message": "Zwei release run 3",
                                "object": {"type": "commit", "sha": "commit"}},
            "actions/runs/3": {"id": 3, "head_sha": "commit", "conclusion": "success",
                               "path": ".github/workflows/release-tag.yml", "head_branch": "main",
                               "event": "workflow_run"},
            "actions/runs/3/jobs?per_page=100": {"total_count": 1, "jobs": [
                {"name": "Issued v1.11.0 object", "conclusion": "success"}]},
            "compare/commit...main": {"status": "ahead"},
        }
        for i, (workflow, checks) in enumerate(policy.CHECKS.items()):
            run = {"id": i, "head_branch": "main", "head_sha": "commit", "event": "push", "conclusion": "success"}
            self.responses[f"actions/workflows/{workflow}/runs?branch=main&event=push&head_sha=commit&per_page=1"] = {
                "workflow_runs": [run]}
            self.responses[f"actions/runs/{i}/jobs?per_page=100"] = {"total_count": len(checks),
                "jobs": [{"name": name, "conclusion": "success"} for name in checks]}
        mock = patch.object(policy, "api", side_effect=self.responses.__getitem__)
        mock.start()
        self.addCleanup(mock.stop)

    def test_latest_merged_pr_and_duplicate(self):
        self.assertEqual(policy.plan("commit"), "v1.11.0")
        self.responses["commits/v1.10.15"]["sha"] = "commit"
        self.assertIsNone(policy.plan("commit"))
        self.assertIsNone(policy.plan("superseded"))

    def test_skipped_e2e_blocks_tag_and_release(self):
        policy.validate("v1.11.0", "commit")
        for job in self.responses["actions/runs/0/jobs?per_page=100"]["jobs"]:
            if job["name"] == "Playwright E2E":
                job["conclusion"] = "skipped"
        self.assertIsNone(policy.plan("commit"))
        with self.assertRaises(SystemExit):
            policy.validate("v1.11.0", "commit")

    def test_forged_receipt_and_wrong_commit(self):
        for path, key, wrong in [
            ("git/ref/tags/v1.11.0", "object", {"type": "commit", "sha": "commit"}),
            ("actions/runs/3", "head_sha", "other"),
            ("actions/runs/3", "event", "pull_request"),
            ("compare/commit...main", "status", "diverged"),
            ("actions/runs/3/jobs?per_page=100", "jobs", [{"name": "Issued v1.11.0 other", "conclusion": "success"}]),
        ]:
            with self.subTest(path=path), patch.dict(self.responses[path], {key: wrong}), self.assertRaises(SystemExit):
                policy.validate("v1.11.0", "commit")


if __name__ == "__main__":
    unittest.main()
