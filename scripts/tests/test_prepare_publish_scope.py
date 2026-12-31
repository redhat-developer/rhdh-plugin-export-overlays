"""Exercise the publish-scope decision in auto-publish-pr.yaml's prepare job.

The `publish` required status only exists once this script creates it, so its
workspace scoping decides whether a PR can merge at all. Covered here:
- a single workspace with only e2e-tests changes still publishes (PR e2e needs
  pr_* images)
- multi-workspace e2e-only diffs (RHIDP-18915 follow-up — a repo-wide yarn bump
  rewriting workspaces/*/e2e-tests/package.json) stay "nothing to publish"
- e2e-only edits in other workspaces do not inflate the one-workspace scope
"""

import json
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node is not available")

PENDING = "pending"
SUCCESS = "success"
WORKSPACES_ACR = "workspaces/acr"


def prepare_scope(tmp_path, files, branch="chore/some-bump"):
    workflow = yaml.safe_load((ROOT / ".github/workflows/auto-publish-pr.yaml").read_text())
    step = next(s for s in workflow["jobs"]["prepare"]["steps"] if s.get("name") == "Get PR branch data")
    script = step["with"]["script"].replace("${{ github.run_id }}", "123")
    fixture = {"script": script, "files": files, "branch": branch}
    driver = r"""
      const fixture = JSON.parse(require('fs').readFileSync(0, 'utf8'));
      const inputs = { pr_number: '42' };
      const outputs = {};
      const core = {
        getInput: name => inputs[name] || '',
        setOutput: (name, value) => { outputs[name] = value; },
        warning: () => {}, notice: () => {},
      };
      let status;
      const github = { rest: {
        pulls: {
          get: async () => ({ data: { base: { ref: 'main' }, head: { ref: fixture.branch, repo: { full_name: 'owner/repo' }, sha: 'abc' } } }),
          listFiles: async () => {},
        },
        actions: { getWorkflowRun: async () => ({ data: { html_url: 'https://example.com/publish' } }) },
        repos: { createCommitStatus: async options => { status = options; } },
      }, paginate: async () => fixture.files.map(filename => ({ filename })) };
      const context = { repo: { owner: 'owner', repo: 'repo' } };
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
      new AsyncFunction('github', 'context', 'core', 'require', fixture.script)(github, context, core, require)
        .then(() => process.stdout.write(JSON.stringify({ outputs, status })))
        .catch(error => { console.error(error); process.exitCode = 1; });
    """
    result = subprocess.run(
        ["node", "-e", driver], input=json.dumps(fixture), capture_output=True,
        text=True, timeout=10, cwd=tmp_path, check=False,
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def test_single_workspace_e2e_tests_only_changes_are_publishable(tmp_path):
    result = prepare_scope(tmp_path, [
        "workspaces/acr/e2e-tests/package.json",
        "workspaces/acr/e2e-tests/tests/specs/acr.spec.ts",
    ])
    assert result["outputs"]["workspace"] == WORKSPACES_ACR
    assert result["status"]["state"] == PENDING


def test_multi_workspace_e2e_tests_only_changes_are_not_publishable(tmp_path):
    result = prepare_scope(tmp_path, [
        ".yarn/releases/yarn-4.19.0.cjs",
        "smoke-tests-native/package.json",
        "workspaces/acr/e2e-tests/package.json",
        "workspaces/tech-radar/e2e-tests/package.json",
    ])
    assert result["outputs"]["workspace"] == ""
    assert result["status"]["state"] == SUCCESS
    assert result["status"]["description"] == "no workspaces changed; nothing to publish"


def test_mixed_e2e_tests_and_plugin_files_still_scope_to_the_workspace(tmp_path):
    result = prepare_scope(tmp_path, [
        "workspaces/acr/e2e-tests/package.json",
        "workspaces/acr/plugins/backstage-plugin-acr/overlay/x",
    ])
    assert result["outputs"]["workspace"] == WORKSPACES_ACR
    assert result["status"]["state"] == PENDING


def test_e2e_tests_in_other_workspaces_do_not_block_plugin_publish(tmp_path):
    result = prepare_scope(tmp_path, [
        "workspaces/acr/plugins/backstage-plugin-acr/overlay/x",
        "workspaces/tech-radar/e2e-tests/package.json",
    ])
    assert result["outputs"]["workspace"] == WORKSPACES_ACR
    assert result["status"]["state"] == PENDING


def test_multiple_publishable_workspaces_fail_closed(tmp_path):
    result = prepare_scope(tmp_path, [
        "workspaces/acr/source.json",
        "workspaces/tech-radar/source.json",
    ])
    assert result["status"]["state"] == "failure"
    assert "publish each separately" in result["status"]["description"]
