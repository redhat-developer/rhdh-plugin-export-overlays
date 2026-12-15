"""Tests for inlined smoke tests in .github/workflows/pr-actions.yaml."""

from pathlib import Path
import yaml


ROOT = Path(__file__).resolve().parents[2]


def _workflow(path: str) -> dict:
    return yaml.load((ROOT / path).read_text(encoding="utf-8"), Loader=yaml.BaseLoader)


def test_pr_actions_does_not_dispatch_workspace_tests():
    workflow_text = (ROOT / ".github/workflows/pr-actions.yaml").read_text(encoding="utf-8")
    assert "workspace-tests.yaml" not in workflow_text
    assert "createWorkflowDispatch" not in workflow_text


def test_pr_actions_has_synchronous_smoke_test_jobs():
    workflow = _workflow(".github/workflows/pr-actions.yaml")
    jobs = workflow["jobs"]

    assert "prepareSmokeTests" in jobs
    assert "runSmokeTests" in jobs
    assert "add_smoke_test_result_comment" in jobs
    assert "add_skipped_smoke_comment" in jobs
    assert "add_smoke_prepare_failure_comment" in jobs

    # runSmokeTests calls run-workspace-smoke-tests.yaml synchronously
    run_job = jobs["runSmokeTests"]
    assert run_job["uses"] == "./.github/workflows/run-workspace-smoke-tests.yaml"
    assert "prepareSmokeTests" in run_job["needs"]


def test_auto_publish_pr_declares_published_exports_output():
    workflow = _workflow(".github/workflows/auto-publish-pr.yaml")
    on_block = workflow.get("on", workflow.get(True))
    assert "workflow_call" in on_block
    assert "outputs" in on_block["workflow_call"]
    assert "published-exports" in on_block["workflow_call"]["outputs"]
    assert "only-metadata-changed" in on_block["workflow_call"]["outputs"]


def test_prepare_smoke_tests_guards_against_metadata_only_changes():
    workflow = _workflow(".github/workflows/pr-actions.yaml")
    prepare_job = workflow["jobs"]["prepareSmokeTests"]
    condition = prepare_job["if"]
    assert "only-metadata-changed" in condition


def test_prepare_smoke_tests_inlines_test_config_generation():
    workflow = _workflow(".github/workflows/pr-actions.yaml")
    prepare_job = workflow["jobs"]["prepareSmokeTests"]
    build_step = next(s for s in prepare_job["steps"] if s.get("id") == "build-dynamic-plugins")
    assert "Build dynamic-plugins.test.yaml" in build_step["name"]
    assert "OUT_FILE=" in build_step["run"]
    assert "./scripts" not in build_step["run"]


def test_add_smoke_test_result_comment_concurrency_uses_parse_pr_number():
    workflow = _workflow(".github/workflows/pr-actions.yaml")
    job = workflow["jobs"]["add_smoke_test_result_comment"]
    concurrency_group = job["concurrency"]["group"]
    assert "needs.parse.outputs.pr-number" in concurrency_group
    assert "needs.prepare.outputs.pr-number" not in concurrency_group


def test_workspace_tests_inlines_test_config_generation():
    workflow = _workflow(".github/workflows/workspace-tests.yaml")
    job = workflow["jobs"]["prepare-test-config"]
    build_step = next(s for s in job["steps"] if s.get("id") == "build-dynamic-plugins")
    assert "Build dynamic-plugins.test.yaml" in build_step["name"]
    assert "OUT_FILE=" in build_step["run"]
    assert "./scripts" not in build_step["run"]




def test_add_skipped_smoke_comment_requests_e2e():
    workflow = _workflow(".github/workflows/pr-actions.yaml")
    job = workflow["jobs"]["add_skipped_smoke_comment"]
    step = job["steps"][0]
    assert "INPUT_OVERLAY_REPO" in step["env"]
    assert "INPUT_OVERLAY_BRANCH" in step["env"]
    assert job["permissions"]["contents"] == "read"
    assert "/test e2e-ocp-helm" in step["with"]["script"]


def test_prepare_smoke_tests_validates_workspace_path():
    workflow = _workflow(".github/workflows/pr-actions.yaml")
    prepare_job = workflow["jobs"]["prepareSmokeTests"]
    build_step = next(s for s in prepare_job["steps"] if s.get("id") == "build-dynamic-plugins")
    assert "workspaces/[A-Za-z0-9_.-]+" in build_step["run"]
