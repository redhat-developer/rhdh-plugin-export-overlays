"""Exercise the E2E request with simulated GitHub responses.

The E2E request moved out of ``auto-publish-pr.yaml`` and into the post-smoke
comment in ``pr-actions.yaml``: a plugin that does not boot must not provision
an OpenShift CI cluster. The publish comment now only says that tests were not
requested; the smoke comment decides whether to request them. These tests pin
both bodies.
"""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node is not available")


def _run_driver(tmp_path, fixture):
    driver = r"""
      const fixture = JSON.parse(require('fs').readFileSync(0, 'utf8'));
      const warnings = [];
      const logs = [];
      // The steps log to stdout; keep it out of the JSON result we read back.
      console.log = (...args) => logs.push(args.join(' '));
      const core = {
        getInput: name => (fixture.inputs[name] === undefined ? '' : fixture.inputs[name]),
        getMultilineInput: name => fixture.inputs[name] || [],
        warning: message => warnings.push(message),
        notice: () => {},
        info: () => {},
        summary: { addRaw: () => ({ write: async () => {} }) },
      };
      let body;
      let status;
      const github = { rest: {
        actions: { getWorkflowRun: async () => ({ data: { html_url: 'https://example.com/publish' } }) },
        repos: {
          createCommitStatus: async options => { status = options.state; },
          getContent: async () => {
            if (fixture.contentError) throw Object.assign(new Error('Unavailable'), { status: fixture.contentError });
          },
        },
        pulls: { get: async () => ({ data: {
          head: { sha: 'sha' },
          labels: (fixture.labels || []).map(name => ({ name })),
        } }) },
        issues: { createComment: async options => { body = options.body; } },
      } };
      const context = { repo: { owner: 'owner', repo: 'repo' }, runId: 123 };
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
      new AsyncFunction('github', 'context', 'core', 'require', fixture.script)(github, context, core, require)
        .then(() => process.stdout.write(JSON.stringify({ body, status, warnings })))
        .catch(error => { console.error(error); process.exitCode = 1; });
    """
    result = subprocess.run(
        ["node", "-e", driver],
        input=json.dumps(fixture),
        capture_output=True,
        text=True,
        timeout=10,
        cwd=tmp_path,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def publish_comment(tmp_path, **scenario):
    workflow = yaml.safe_load((ROOT / ".github/workflows/auto-publish-pr.yaml").read_text())
    steps = workflow["jobs"]["add-completion-comment"]["steps"]
    script = next(step for step in steps if step.get("name") == "Add completion comment")["with"]["script"]
    inputs = {
        "pr_number": "42",
        "overlay_commit": "sha",
        "only_metadata_changed": "true" if scenario.get("metadataOnly") else "false",
        "check_up_to_date_result": scenario.get("upToDate", "success"),
        "export_result": scenario.get("exportResult", "success"),
        "publish_images_result": scenario.get("publishImagesResult", "success"),
        "check_backstage_compatibility_result": scenario.get("compatibility", "success"),
        "validate_metadata_result": "success",
        "detect_changes_result": "success",
        "metadata_validation_passed": "true",
        "metadata_validation_error_count": "0",
        "metadata_warning_count": "0",
    }
    return _run_driver(tmp_path, {"script": script, "inputs": inputs, **scenario})


def smoke_comment(tmp_path, **scenario):
    workflow = yaml.safe_load((ROOT / ".github/workflows/pr-actions.yaml").read_text())
    steps = workflow["jobs"]["add_smoke_test_result_comment"]["steps"]
    script = next(
        step for step in steps if step.get("name") == "Post test result comment and status"
    )["with"]["script"]
    inputs = {
        "smoke_tests_result": scenario.get("smokeResult", "success"),
        "success": "true" if scenario.get("success", True) else "false",
        "native_result": scenario.get("nativeResult", ""),
        "failed_plugins": scenario.get("failedPlugins", ""),
        "error_logs": "",
        "missing_metadata_plugins": "",
        "pr_number": "42",
        "overlay_commit": "sha",
        "overlay_repo": "owner/repo",
        "overlay_branch": "branch",
        "workspace": "workspaces/example",
    }
    return _run_driver(tmp_path, {"script": script, "inputs": inputs, **scenario})


def requests_e2e(body):
    return bool(re.search(r"^/test e2e-ocp-helm$", body, re.MULTILINE))


@pytest.mark.parametrize(
    "scenario",
    [
        {"exportResult": "failure"},
        {"publishImagesResult": "failure"},
        {"metadataOnly": True},
        {"upToDate": "failure"},
    ],
)
def test_failed_or_skipped_publish_states_e2e_was_not_requested(tmp_path, scenario):
    result = publish_comment(tmp_path, **scenario)
    assert not requests_e2e(result["body"])
    assert "E2E tests not requested" in result["body"]


def test_successful_publish_does_not_request_e2e(tmp_path):
    result = publish_comment(tmp_path)
    assert result["status"] == "success"
    assert not requests_e2e(result["body"])
    assert "E2E tests not requested" not in result["body"]


@pytest.mark.parametrize("labels", [[], ["ok-to-test"]])
def test_passing_smoke_tests_request_e2e_and_link_to_history(tmp_path, labels):
    result = smoke_comment(tmp_path, labels=labels)
    assert result["status"] == "success"
    assert requests_e2e(result["body"])
    assert "https://prow.ci.openshift.org/pr-history?org=owner&repo=repo&pr=42" in result["body"]


def test_unapproved_pr_shows_manual_command_without_requesting_e2e(tmp_path):
    result = smoke_comment(tmp_path, labels=["needs-ok-to-test"])
    assert not requests_e2e(result["body"])
    assert "trusted member" in result["body"]
    assert "`/test e2e-ocp-helm`" in result["body"]


def test_missing_e2e_tests_do_not_request_a_job(tmp_path):
    result = smoke_comment(tmp_path, contentError=404)
    assert not requests_e2e(result["body"])
    assert "No E2E tests available for this workspace." in result["body"]


def test_api_errors_do_not_request_a_job_or_claim_tests_are_absent(tmp_path):
    result = smoke_comment(tmp_path, contentError=500)
    assert not requests_e2e(result["body"])
    assert "No E2E tests available" not in result["body"]
    assert "Could not check" in result["body"]
    assert result["warnings"], "the swallowed error should surface as a workflow warning"


@pytest.mark.parametrize(
    "scenario",
    [
        {"smokeResult": "failure", "success": False},
        {"smokeResult": "cancelled", "success": False},
        {"smokeResult": "timeout", "success": False},
    ],
)
def test_failed_or_cancelled_smoke_tests_do_not_request_e2e(tmp_path, scenario):
    result = smoke_comment(tmp_path, **scenario)
    assert result["status"] == "failure"
    assert not requests_e2e(result["body"])
    assert "E2E tests not requested" in result["body"]


def skipped_comment(tmp_path, **scenario):
    workflow = yaml.safe_load((ROOT / ".github/workflows/pr-actions.yaml").read_text())
    steps = workflow["jobs"]["add_skipped_smoke_comment"]["steps"]
    script = next(step for step in steps if step.get("name") == "Report skipped tests")["with"]["script"]
    inputs = {
        "overlay_commit": "sha",
        "workspace": "workspaces/example",
        "has_runnable_plugins": scenario.get("hasRunnablePlugins", ""),
        "skip_tests_missing_env": scenario.get("skipMissingEnv", ""),
        "missing_metadata_plugins": scenario.get("missingMetadataPlugins", ""),
        "pr_number": "42",
        "only_metadata_changed": "true" if scenario.get("metadataOnly") else "false",
        "overlay_repo": "owner/repo",
        "overlay_branch": "branch",
    }
    return _run_driver(tmp_path, {"script": script, "inputs": inputs, **scenario})


def test_skipped_smoke_still_requests_e2e_when_suite_exists(tmp_path):
    result = skipped_comment(tmp_path)
    assert result["status"] == "success"
    assert requests_e2e(result["body"])
    assert "https://prow.ci.openshift.org/pr-history?org=owner&repo=repo&pr=42" in result["body"]


def test_metadata_only_pr_gets_comment_and_e2e_request(tmp_path):
    result = skipped_comment(tmp_path, metadataOnly=True)
    assert result["status"] == "success"
    assert "modified only metadata files" in result["body"]
    assert requests_e2e(result["body"])


def test_skipped_smoke_without_e2e_suite_says_so(tmp_path):
    result = skipped_comment(tmp_path, contentError=404)
    assert result["status"] == "success"
    assert not requests_e2e(result["body"])
    assert "No E2E tests available for this workspace." in result["body"]


def test_skipped_smoke_api_error_does_not_claim_absence(tmp_path):
    result = skipped_comment(tmp_path, contentError=500)
    assert not requests_e2e(result["body"])
    assert "No E2E tests available" not in result["body"]
    assert "Could not check" in result["body"]
    assert result["warnings"], "the swallowed error should surface as a workflow warning"


def test_skipped_smoke_unapproved_pr_shows_manual_command(tmp_path):
    result = skipped_comment(tmp_path, labels=["needs-ok-to-test"])
    assert not requests_e2e(result["body"])
    assert "trusted member" in result["body"]
    assert "`/test e2e-ocp-helm`" in result["body"]
