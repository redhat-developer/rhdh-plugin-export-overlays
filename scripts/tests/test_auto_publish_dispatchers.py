"""Exercise the workflows that dispatch commit-bound PR publishes."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml


ROOT = Path(__file__).resolve().parents[2]
DRIVER = ROOT / "scripts/tests/fixtures/auto-publish-dispatcher.cjs"
REPOSITORY = "redhat-developer/rhdh-plugin-export-overlays"
HEAD_SHA = "a" * 40
DISPATCHERS = [
    ("update-plugins-repo-refs.yaml", "auto-publish", "pr_numbers"),
    (
        "update-prs-with-release-branch-commits.yaml",
        "auto-publish-updated-prs",
        "updated_pr_numbers",
    ),
]


def run_dispatcher(workflow_name, job_name, input_name, state, head_repo):
    workflow = yaml.safe_load((ROOT / ".github/workflows" / workflow_name).read_text())
    job = workflow["jobs"][job_name]
    assert job["permissions"]["actions"] == "write"
    assert job["permissions"]["pull-requests"] == "read"
    step = next(
        step
        for step in job["steps"]
        if step.get("name", "").startswith("Trigger PR Actions publish")
    )
    script = step["with"]["script"]
    assert "${{ github.event.repository.default_branch }}" in script
    script = script.replace("${{ github.event.repository.default_branch }}", "main")
    fixture = {
        "script": script,
        "inputName": input_name,
        "state": state,
        "headRepo": head_repo,
        "headSha": HEAD_SHA,
    }
    result = subprocess.run(
        ["node", str(DRIVER)],
        input=json.dumps(fixture),
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not available")
@pytest.mark.parametrize(("workflow_name", "job_name", "input_name"), DISPATCHERS)
@pytest.mark.parametrize(
    ("state", "head_repo", "should_dispatch"),
    [
        ("open", REPOSITORY, True),
        ("closed", REPOSITORY, False),
        ("open", "someone/rhdh-plugin-export-overlays", False),
        ("open", None, False),
    ],
)
def test_auto_publish_dispatches_current_same_repo_head(
    workflow_name, job_name, input_name, state, head_repo, should_dispatch
):
    result = run_dispatcher(workflow_name, job_name, input_name, state, head_repo)
    assert result["lookups"] == [
        {"owner": "redhat-developer", "repo": "rhdh-plugin-export-overlays", "pull_number": 42}
    ]
    if should_dispatch:
        assert result["dispatches"] == [
            {
                "owner": "redhat-developer",
                "repo": "rhdh-plugin-export-overlays",
                "workflow_id": "pr-actions.yaml",
                "ref": "main",
                "inputs": {
                    "pr-number": "42",
                    "command-name": "publish",
                    "commit-sha": HEAD_SHA,
                },
            }
        ]
    else:
        assert result["dispatches"] == []
