"""Exercise PR-controlled inputs at the two write-token publishing boundaries."""

import base64
import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest
import yaml


ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github/workflows/auto-publish-pr.yaml"
INSTRUMENTER = ROOT / "scripts/instrument-plugin.sh"
FIXTURES = ROOT / "scripts/tests/fixtures/pr-publish-security"
IMAGE = "ghcr.io/org/repo/scope-plugin:pr_42__1.0.0"


def test_pr_build_cannot_push_packages():
    jobs = yaml.safe_load(WORKFLOW.read_text())["jobs"]
    assert jobs["export"]["permissions"] == {"contents": "read", "packages": "read"}
    assert jobs["export"]["with"]["publish-container"] is False
    assert jobs["export"]["with"]["archive-container"] is True
    assert jobs["publish-images"]["permissions"]["packages"] == "write"
    assert jobs["instrument"]["permissions"]["packages"] == "write"
    artifact_steps = [
        step for step in jobs["add-completion-comment"]["steps"]
        if step.get("name") in {"Stage published exports", "Upload published-exports artifact"}
    ]
    assert len(artifact_steps) == 2
    assert all("needs.publish-images.result == 'success'" in step["if"] for step in artifact_steps)


def test_instrumenter_is_checked_out_from_workflow_commit():
    workflow = yaml.safe_load(WORKFLOW.read_text())
    step = next(
        step for step in workflow["jobs"]["instrument"]["steps"]
        if step.get("name") == "Checkout trusted instrumentation script"
    )
    assert step["with"]["ref"] == "${{ job.workflow_sha }}"
    assert step["with"]["persist-credentials"] is False


def test_publisher_is_checked_out_from_workflow_commit():
    workflow = yaml.safe_load(WORKFLOW.read_text())
    steps = workflow["jobs"]["publish-images"]["steps"]
    checkout = next(step for step in steps if step.get("name") == "Checkout trusted publisher")
    assert checkout["with"]["ref"] == "${{ job.workflow_sha }}"
    assert checkout["with"]["persist-credentials"] is False
    assert "scripts/publish-pr-images/src/publish.ts" in checkout["with"]["sparse-checkout"]
    publish = next(step for step in steps if step.get("name") == "Validate and push preview images")
    assert publish["run"].strip() == "node trusted/scripts/publish-pr-images/src/publish.ts"


def install_fake_commands(bin_dir: Path) -> None:
    for fixture, command in (("yq.sh", "yq"), ("podman.py", "podman")):
        executable = bin_dir / command
        shutil.copyfile(FIXTURES / fixture, executable)
        executable.chmod(0o755)


def test_manual_instrumenter_rejects_containerfile_control_characters(tmp_path):
    workspace = tmp_path / "workspace"
    (workspace / "metadata").mkdir(parents=True)
    env = os.environ.copy()
    env.pop("EXPECTED_IMAGE_PREFIX", None)
    env.pop("EXPECTED_PREVIEW_PR", None)
    result = subprocess.run(
        ["bash", str(INSTRUMENTER), str(workspace)],
        input="ghcr.io/org/repo/plugin:tag # RUN untrusted\n",
        text=True,
        capture_output=True,
        env=env,
        check=False,
    )
    assert result.returncode != 0
    assert "Unexpected preview image reference" in result.stderr


@pytest.mark.skipif(shutil.which("jq") is None, reason="jq is not available")
@pytest.mark.parametrize(
    ("image", "plugin_path", "onbuild", "expected_error", "expected_calls"),
    [
        ("ghcr.io/other/repo/scope-plugin:pr_42__1.0.0", "scope-plugin", [], "Unexpected preview image reference", ""),
        ("ghcr.io/org/repo/scope-plugin:pr_43__1.0.0", "scope-plugin", [], "Unexpected preview image reference", ""),
        ("ghcr.io/org/repo/scope-plugin:latest", "scope-plugin", [], "Unexpected preview image reference", ""),
        ("ghcr.io/org/repo/scope-plugin:bs_1.57.1__2.24.0", "scope-plugin", [], "Unexpected preview image reference", ""),
        (IMAGE, "scope-plugin", ["RUN echo untrusted"], "ONBUILD instructions", "pull\nimage inspect\n"),
        (IMAGE, "../escape", [], "Unexpected plugin directory", "pull\nimage inspect\ninspect\n"),
        (IMAGE, "scope-plugin/other path", [], "Unexpected plugin directory", "pull\nimage inspect\ninspect\n"),
        (IMAGE, "scope-plugin\nRUN echo untrusted", [], "Unexpected plugin directory", "pull\nimage inspect\ninspect\n"),
    ],
)
def test_instrumenter_rejects_unsafe_inputs(
    tmp_path, image, plugin_path, onbuild, expected_error, expected_calls
):
    result, calls = run_instrumenter(tmp_path, image, plugin_path, onbuild)
    assert result.returncode != 0
    assert expected_error in result.stderr
    assert calls == expected_calls


def run_instrumenter(tmp_path, image, plugin_path, onbuild):
    workspace = tmp_path / "workspace"
    (workspace / "metadata").mkdir(parents=True)
    (workspace / "metadata/plugin.yaml").write_text("ignored by test yq stub\n")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    install_fake_commands(bin_dir)
    label = base64.b64encode(json.dumps([{plugin_path: {"name": "@scope/plugin"}}]).encode()).decode()
    call_log = tmp_path / "calls.log"
    env = {
        **os.environ,
        "PATH": f"{bin_dir}:{os.environ['PATH']}",
        "EXPECTED_IMAGE_PREFIX": "ghcr.io/org/repo",
        "EXPECTED_PREVIEW_PR": "42",
        "CALL_LOG": str(call_log),
        "IMAGE_INSPECT": json.dumps([{"Config": {"OnBuild": onbuild}}]),
        "PLUGIN_LABEL": label,
    }
    result = subprocess.run(
        ["bash", str(INSTRUMENTER), str(workspace)],
        input=image + "\n",
        text=True,
        capture_output=True,
        env=env,
        check=False,
    )
    return result, call_log.read_text() if call_log.exists() else ""


@pytest.mark.skipif(shutil.which("jq") is None, reason="jq is not available")
def test_instrumenter_accepts_valid_preview_image_and_scoped_plugin_path(tmp_path):
    result, calls = run_instrumenter(tmp_path, IMAGE, "@scope/plugin", [])
    assert result.returncode == 0, result.stderr
    assert calls == "pull\nimage inspect\ninspect\ncreate\ncp\ncp\nrm\n"


