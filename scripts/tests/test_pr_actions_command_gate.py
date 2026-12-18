"""Exercise the PR command permission gate in ``pr-actions.yaml``.

PR commands run with write tokens, so only event senders with write access or
higher may run them. These tests run the real inline ``parse`` script with
simulated GitHub responses.
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github/workflows/pr-actions.yaml"
pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node is not available")

PERMISSIONS = {"admin1": "admin", "writer1": "write", "reader1": "read", "nobody1": "none"}
APPROVED_SHA = "a" * 40


def parse(sender, author=None, body=f"/publish {APPROVED_SHA}", dispatch_command=None, dispatch_sha=""):
    steps = yaml.safe_load(WORKFLOW.read_text())["jobs"]["parse"]["steps"]
    script = next(step for step in steps if step.get("id") == "extract")["with"]["script"]
    if dispatch_command is not None:
        script = (
            script.replace("${{ inputs.command-name }}", dispatch_command)
            .replace("${{ inputs.pr-number }}", "42")
            .replace("${{ inputs.smoketest-tag }}", "")
        )
    payload = {"comment": {"body": body, "user": {"login": author or sender}}}
    if sender is not None:
        payload["sender"] = {"login": sender}
    fixture = {
        "script": script,
        "permissions": PERMISSIONS,
        "payload": payload,
        "dispatch": dispatch_command is not None,
        "dispatchSha": dispatch_sha,
    }
    driver = r"""
      const fixture = JSON.parse(require('fs').readFileSync(0, 'utf8'));
      const outputs = {};
      const lookups = [];
      const github = { rest: {
        repos: { getCollaboratorPermissionLevel: async ({ owner, repo, username }) => {
          lookups.push({ owner, repo, username });
          const permission = fixture.permissions[username];
          if (permission === undefined) throw new Error('Not Found');
          return { data: { permission } };
        } },
        actions: { cancelWorkflowRun: async () => {} },
      } };
      const core = {
        setOutput: (name, value) => { outputs[name] = value; },
        setFailed: message => { outputs.failed = message; },
        notice: () => {},
        getInput: name => name === 'commit_sha' ? fixture.dispatchSha : '',
      };
      const context = {
        eventName: fixture.dispatch ? 'workflow_dispatch' : 'issue_comment',
        repo: { owner: 'redhat-developer', repo: 'overlays' },
        runId: 1,
        issue: { number: 42 },
        payload: fixture.payload,
      };
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
      new AsyncFunction('github', 'context', 'core', fixture.script)(github, context, core)
        .then(() => process.stdout.write(JSON.stringify({ outputs, lookups })))
        .catch(error => { console.error(error); process.exitCode = 1; });
    """
    result = subprocess.run(
        ["node", "-e", driver],
        input=json.dumps(fixture),
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


@pytest.mark.parametrize("sender", ["admin1", "writer1"])
def test_writers_can_run_commands(sender):
    result = parse(sender)
    assert result["outputs"]["command-name"] == "publish"
    assert result["outputs"]["commit-sha"] == APPROVED_SHA
    assert result["outputs"]["error-message"] == ""
    # Access is checked on the base repository, for the event sender.
    assert result["lookups"] == [
        {"owner": "redhat-developer", "repo": "overlays", "username": sender}
    ]


@pytest.mark.parametrize("sender", ["reader1", "nobody1", "unknown-user"])
def test_non_writers_and_lookup_errors_are_denied(sender):
    result = parse(sender)
    assert result["outputs"]["command-name"] == ""
    assert "write access" in result["outputs"]["error-message"]
    assert "failed" in result["outputs"]


def test_a_missing_sender_is_denied_even_if_the_author_can_write():
    result = parse(None, author="writer1")
    assert result["outputs"]["command-name"] == ""
    assert "no event sender" in result["outputs"]["error-message"]
    assert result["lookups"] == []


def test_the_sender_is_checked_not_the_comment_author():
    # An `edited` event: the editor is the sender, not the original author.
    assert parse("reader1", author="writer1")["outputs"]["command-name"] == ""
    assert parse("writer1", author="reader1")["outputs"]["command-name"] == "publish"


@pytest.mark.parametrize(
    "body",
    ["/update-commit", "/update-versions", "/override-backstage", "/smoketest"],
)
def test_every_command_is_gated(body):
    assert parse("reader1", body=body)["outputs"]["command-name"] == ""
    assert parse("writer1", body=body)["outputs"]["command-name"] == body[1:]


@pytest.mark.parametrize("body", ["/publish", "/publish abc123", "/publish " + "b" * 40 + " extra"])
def test_publish_requires_exactly_one_full_commit(body):
    result = parse("writer1", body=body)
    assert result["outputs"]["command-name"] == ""
    assert "full 40-character PR head SHA" in result["outputs"]["error-message"]
    assert "failed" in result["outputs"]


@pytest.mark.parametrize(
    "command", ["update-commit", "update-versions", "override-backstage", "smoketest"]
)
def test_non_publish_dispatch_ignores_commit_sha(command):
    result = parse(None, dispatch_command=command, dispatch_sha=APPROVED_SHA)
    assert result["outputs"]["command-name"] == command
    assert result["outputs"]["commit-sha"] == ""
    assert result["outputs"]["error-message"] == ""
    assert "failed" not in result["outputs"]


def test_publish_dispatch_still_requires_full_commit_sha():
    valid = parse(None, dispatch_command="publish", dispatch_sha=APPROVED_SHA)
    assert valid["outputs"]["commit-sha"] == APPROVED_SHA
    assert "failed" not in valid["outputs"]

    invalid = parse(None, dispatch_command="publish", dispatch_sha="a" * 8)
    assert invalid["outputs"]["command-name"] == ""
    assert "full 40-character commit-sha" in invalid["outputs"]["error-message"]
    assert "failed" in invalid["outputs"]
