"""Tests for pure-logic functions in generateCatalogIndex.py."""

import json
import subprocess
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

import generateCatalogIndex as generate_catalog_index_module
from generateCatalogIndex import (
    build_digest_comment_map,
    digest_from_oci_package_line,
    get_image_name_from_package_yaml,
    inject_dpdy_tag_comments,
    get_query_registry_reference,
    is_tag_comment_line,
    oci_value_matches_plugin,
    parse_image_reference,
    peek_digest_after,
    pop_trailing_tag_comments,
    tag_comment_for_plugin,
    trailing_tag_comment_matches,
    update_package_files,
)


def test_inject_failure_stops_catalog_generation(tmp_path, monkeypatch):
    dpdy = tmp_path / "dynamic-plugins.default.yaml"
    dpdy.write_text("plugins:\n  - package: oci://quay.io/rhdh/plugin:1.0\n")
    builds = tmp_path / "plugin_builds"

    def failed_inject(command, **kwargs):
        assert command[:3] == ["vp", "exec", "inject-dpdy-tag-comments"]
        assert command[3:] == [str(dpdy.resolve()), str(builds.resolve())]
        assert kwargs["check"] is True
        assert kwargs["cwd"] == Path(generate_catalog_index_module.__file__).resolve().parent
        raise subprocess.CalledProcessError(1, command)

    monkeypatch.setattr("generateCatalogIndex.subprocess.run", failed_inject)
    with pytest.raises(subprocess.CalledProcessError):
        inject_dpdy_tag_comments(tmp_path, builds)


# ---------------------------------------------------------------------------
# parse_image_reference
# ---------------------------------------------------------------------------
class TestParseImageReference:
    @pytest.mark.parametrize(
        "ref, expected",
        [
            pytest.param(
                "quay.io/rhdh/plugin:1.11--1.5.4",
                ("quay.io/rhdh/plugin", "1.11--1.5.4", ""),
                id="tag_only",
            ),
            pytest.param(
                "quay.io/rhdh/plugin@sha256:abc123",
                ("quay.io/rhdh/plugin", "", "sha256:abc123"),
                id="digest_only",
            ),
            pytest.param(
                "quay.io/rhdh/plugin:1.11--1.5.4@sha256:abc123",
                ("quay.io/rhdh/plugin", "1.11--1.5.4", "sha256:abc123"),
                id="tag_and_digest",
            ),
            pytest.param(
                "",
                ("", "", ""),
                id="empty_string",
            ),
            pytest.param(
                "quay.io/rhdh/plugin",
                ("quay.io/rhdh/plugin", "", ""),
                id="no_tag_no_digest",
            ),
        ],
    )
    def test_parse(self, ref, expected):
        assert parse_image_reference(ref) == expected


# ---------------------------------------------------------------------------
# oci_value_matches_plugin
# ---------------------------------------------------------------------------
class TestOciValueMatchesPlugin:
    PLUGIN_NAME = "red-hat-developer-hub-backstage-plugin-foo"
    ALTERNATIVE = "rhdh-backstage-plugin-foo"

    @pytest.mark.parametrize(
        "oci_value",
        [
            pytest.param(
                f"quay.io/rhdh/{PLUGIN_NAME}-dynamic:1.0.0",
                id="dynamic-suffix-on-image-name",
            ),
            pytest.param(
                f"quay.io/rhdh/plugin-image!{ALTERNATIVE}-dynamic",
                id="dynamic-suffix-on-selector",
            ),
        ],
    )
    def test_matches_dynamic_suffix_aliases(self, oci_value):
        assert oci_value_matches_plugin(
            oci_value,
            "quay.io/rhdh/current-image@sha256:abc123",
            self.PLUGIN_NAME,
            self.ALTERNATIVE,
            f"{self.PLUGIN_NAME}-dynamic",
            f"{self.ALTERNATIVE}-dynamic",
        )


# ---------------------------------------------------------------------------
# tag_comment_for_plugin
# ---------------------------------------------------------------------------
class TestTagCommentForPlugin:
    def test_all_fields_present(self):
        data = {
            "build-date": "2025-05-01",
            "imageTag": "1.11--1.5.4",
            "registryReference": "quay.io/rhdh/plugin:1.11--1.5.4@sha256:abc123",
        }
        assert tag_comment_for_plugin(data) == "# Tag: 1.11--1.5.4, Build date: 2025-05-01"

    def test_tag_from_registry_reference_fallback(self):
        data = {
            "build-date": "2025-05-01",
            "registryReference": "quay.io/rhdh/plugin:1.11--1.5.4@sha256:abc123",
        }
        assert tag_comment_for_plugin(data) == "# Tag: 1.11--1.5.4, Build date: 2025-05-01"

    def test_missing_build_date_returns_none(self):
        data = {
            "imageTag": "1.11--1.5.4",
            "registryReference": "quay.io/rhdh/plugin:1.11--1.5.4@sha256:abc123",
        }
        assert tag_comment_for_plugin(data) is None

    def test_missing_digest_returns_none(self):
        data = {
            "build-date": "2025-05-01",
            "imageTag": "1.11--1.5.4",
            "registryReference": "quay.io/rhdh/plugin:1.11--1.5.4",
        }
        assert tag_comment_for_plugin(data) is None


# ---------------------------------------------------------------------------
# build_digest_comment_map
# ---------------------------------------------------------------------------
class TestBuildDigestCommentMap:
    def test_two_plugins(self):
        index_data = {
            "plugin-a": {
                "registryReference": "quay.io/rhdh/plugin-a@sha256:aaa111",
                "imageTag": "1.11--1.0.0",
                "build-date": "2025-05-01",
            },
            "plugin-b": {
                "registryReference": "quay.io/rhdh/plugin-b@sha256:bbb222",
                "imageTag": "1.11--2.0.0",
                "build-date": "2025-05-02",
            },
        }
        result = build_digest_comment_map(index_data)
        assert result == {
            "sha256:aaa111": "# Tag: 1.11--1.0.0, Build date: 2025-05-01",
            "sha256:bbb222": "# Tag: 1.11--2.0.0, Build date: 2025-05-02",
        }

    def test_skips_entries_without_digest(self):
        index_data = {
            "plugin-no-digest": {
                "registryReference": "quay.io/rhdh/plugin:1.11--1.0.0",
                "imageTag": "1.11--1.0.0",
                "build-date": "2025-05-01",
            },
        }
        assert build_digest_comment_map(index_data) == {}


# ---------------------------------------------------------------------------
# is_tag_comment_line
# ---------------------------------------------------------------------------
class TestIsTagCommentLine:
    @pytest.mark.parametrize(
        "line, expected",
        [
            pytest.param(
                "  # Tag: 1.11--1.5.4, Build date: 2025-05-01",
                True,
                id="valid_tag_comment",
            ),
            pytest.param(
                "  # Some other comment",
                False,
                id="other_comment",
            ),
            pytest.param(
                "  - package: oci://quay.io/rhdh/plugin@sha256:abc",
                False,
                id="package_line",
            ),
        ],
    )
    def test_is_tag_comment(self, line, expected):
        assert is_tag_comment_line(line) == expected


# ---------------------------------------------------------------------------
# pop_trailing_tag_comments
# ---------------------------------------------------------------------------
class TestPopTrailingTagComments:
    def test_removes_trailing_tag_comment(self):
        lines = [
            "  - package: oci://quay.io/rhdh/plugin@sha256:abc\n",
            "  # Tag: 1.11--1.5.4, Build date: 2025-05-01\n",
        ]
        pop_trailing_tag_comments(lines)
        assert lines == ["  - package: oci://quay.io/rhdh/plugin@sha256:abc\n"]

    def test_no_change_for_non_tag_trailing(self):
        lines = [
            "  - package: oci://quay.io/rhdh/plugin@sha256:abc\n",
            "  some-key: value\n",
        ]
        original = list(lines)
        pop_trailing_tag_comments(lines)
        assert lines == original

    def test_removes_multiple_trailing_tag_comments(self):
        lines = [
            "  - package: oci://quay.io/rhdh/plugin@sha256:abc\n",
            "  # Tag: 1.11--1.0.0, Build date: 2025-05-01\n",
            "  # Tag: 1.11--2.0.0, Build date: 2025-05-02\n",
        ]
        pop_trailing_tag_comments(lines)
        assert lines == ["  - package: oci://quay.io/rhdh/plugin@sha256:abc\n"]


# ---------------------------------------------------------------------------
# trailing_tag_comment_matches
# ---------------------------------------------------------------------------
class TestTrailingTagCommentMatches:
    def test_matches(self):
        lines = [
            "  - package: oci://quay.io/rhdh/plugin@sha256:abc\n",
            "  # Tag: 1.11--1.5.4, Build date: 2025-05-01\n",
        ]
        assert trailing_tag_comment_matches(lines, "# Tag: 1.11--1.5.4, Build date: 2025-05-01") is True

    def test_does_not_match(self):
        lines = [
            "  - package: oci://quay.io/rhdh/plugin@sha256:abc\n",
            "  # Tag: 1.11--1.5.4, Build date: 2025-05-01\n",
        ]
        assert trailing_tag_comment_matches(lines, "# Tag: 9.99--9.9.9, Build date: 2099-01-01") is False

    def test_none_expected_returns_false(self):
        lines = [
            "  # Tag: 1.11--1.5.4, Build date: 2025-05-01\n",
        ]
        assert trailing_tag_comment_matches(lines, None) is False


# ---------------------------------------------------------------------------
# digest_from_oci_package_line
# ---------------------------------------------------------------------------
class TestDigestFromOciPackageLine:
    @pytest.mark.parametrize(
        "line, expected",
        [
            pytest.param(
                "  - package: oci://quay.io/rhdh/plugin@sha256:abc123",
                "sha256:abc123",
                id="active_line",
            ),
            pytest.param(
                "  # - package: oci://quay.io/rhdh/plugin@sha256:abc123",
                "sha256:abc123",
                id="commented_line",
            ),
            pytest.param(
                "  - package: ./dynamic-plugins/dist/foo",
                None,
                id="non_oci_line",
            ),
            pytest.param(
                "  - package: oci://quay.io/rhdh/plugin@sha256:abc123!plugin-backend",
                "sha256:abc123",
                id="plugin_path_selector",
            ),
        ],
    )
    def test_digest_extraction(self, line, expected):
        assert digest_from_oci_package_line(line) == expected


# ---------------------------------------------------------------------------
# peek_digest_after
# ---------------------------------------------------------------------------
class TestPeekDigestAfter:
    def test_next_line_has_digest(self):
        lines = [
            "  # Tag: 1.11--1.5.4, Build date: 2025-05-01\n",
            "  - package: oci://quay.io/rhdh/plugin@sha256:abc123\n",
        ]
        assert peek_digest_after(lines, 0) == "sha256:abc123"

    def test_skips_blanks_and_tag_comments(self):
        lines = [
            "  some: line\n",
            "\n",
            "  # Tag: old, Build date: 2025-01-01\n",
            "  - package: oci://quay.io/rhdh/plugin@sha256:def456\n",
        ]
        assert peek_digest_after(lines, 0) == "sha256:def456"

    def test_no_digest_found(self):
        lines = [
            "  some: line\n",
            "  another: line\n",
        ]
        assert peek_digest_after(lines, 0) is None

    def test_past_end_of_list(self):
        lines = [
            "  some: line\n",
        ]
        assert peek_digest_after(lines, 0) is None


# ---------------------------------------------------------------------------
# get_query_registry_reference
# ---------------------------------------------------------------------------
class TestGetQueryRegistryReference:
    @pytest.mark.parametrize(
        "ref, expected",
        [
            pytest.param(
                "registry.access.redhat.com/rhdh/plugin:1.11--1.5.4",
                "quay.io/rhdh/plugin:1.11--1.5.4",
                id="rarc_to_quay",
            ),
            pytest.param(
                "quay.io/rhdh/plugin:1.11--1.5.4",
                "quay.io/rhdh/plugin:1.11--1.5.4",
                id="quay_passthrough",
            ),
            pytest.param(
                "ghcr.io/redhat-developer/rhdh-plugin-export-overlays/plugin:bs_1.49.4__2.18.0",
                "ghcr.io/redhat-developer/rhdh-plugin-export-overlays/plugin:bs_1.49.4__2.18.0",
                id="ghcr_passthrough",
            ),
        ],
    )
    def test_query_ref(self, ref, expected):
        assert get_query_registry_reference(ref) == expected


# ---------------------------------------------------------------------------
# get_image_name_from_package_yaml
# ---------------------------------------------------------------------------
class TestGetImageNameFromPackageYaml:
    def test_with_package_name(self, sample_package_yaml):
        result = get_image_name_from_package_yaml(sample_package_yaml)
        assert result == "backstage-plugin-catalog-backend-module-github"

    def test_fallback_to_metadata_name(self, tmp_path):
        content = """\
apiVersion: extensions.backstage.io/v1alpha1
kind: Package
metadata:
  namespace: rhdh
  name: my-custom-plugin
spec:
  version: "1.0.0"
"""
        yaml_file = tmp_path / "my-custom-plugin.yaml"
        yaml_file.write_text(content)
        result = get_image_name_from_package_yaml(yaml_file)
        assert result == "my-custom-plugin"

    def test_nonexistent_file_returns_stem(self, tmp_path):
        missing = tmp_path / "nonexistent-plugin.yaml"
        result = get_image_name_from_package_yaml(missing)
        assert result == "nonexistent-plugin"


# ---------------------------------------------------------------------------
# update_package_files: DPDY placeholder-matching (RHDHBUGS-3492)
# ---------------------------------------------------------------------------
class TestUpdatePackageFilesDpdyMatching:
    PLUGIN_NAME = "red-hat-developer-hub-backstage-plugin-lightspeed"
    RESOLVED_DIGEST_REF = (
        f"registry.access.redhat.com/rhdh/{PLUGIN_NAME}@sha256:"
        "abc123abc123abc123abc123abc123abc123abc123abc123abc123abc123abcd"
    )

    def _run(self, tmp_path, placeholder_line, monkeypatch):
        # Placeholder matching is independent of the external injector CLI.
        monkeypatch.setattr("generateCatalogIndex.inject_dpdy_tag_comments", lambda *_: None)
        (tmp_path / "catalog-entities" / "extensions" / "packages").mkdir(parents=True)
        dpdy = tmp_path / "dynamic-plugins.default.yaml"
        dpdy.write_text(f"plugins:\n{placeholder_line}    disabled: true\n")

        index_data = {
            self.PLUGIN_NAME: {
                "registryReference": self.RESOLVED_DIGEST_REF,
                "imageTag": "bs_1.49.4__2.8.6",
                "build-date": "2025-05-01",
            },
        }
        update_package_files(tmp_path, index_data, [self.PLUGIN_NAME], tmp_path)
        return dpdy.read_text()

    def test_fragmentless_placeholder_is_resolved(self, tmp_path, monkeypatch):
        """Reproduces the Lightspeed regression: a ghcr.io tag-pinned
        placeholder with no !fragment must still be replaced."""
        placeholder = (
            f"  - package: oci://ghcr.io/redhat-developer/rhdh-plugin-export-overlays/"
            f"{self.PLUGIN_NAME}:bs_1.49.4__2.8.6\n"
        )
        result = self._run(tmp_path, placeholder, monkeypatch)
        assert f"oci://{self.RESOLVED_DIGEST_REF}" in result
        assert "ghcr.io" not in result
        assert "disabled: true" in result

    def test_fragment_bearing_placeholder_is_resolved(self, tmp_path, monkeypatch):
        """Legacy !fragment-bearing placeholders must still match via the
        backward-compatible pattern."""
        placeholder = (
            f"  - package: oci://ghcr.io/redhat-developer/rhdh-plugin-export-overlays/"
            f"{self.PLUGIN_NAME}:bs_1.49.4__2.8.6!{self.PLUGIN_NAME}\n"
        )
        result = self._run(tmp_path, placeholder, monkeypatch)
        assert f"oci://{self.RESOLVED_DIGEST_REF}" in result
        assert "ghcr.io" not in result
        assert "disabled: true" in result


# ---------------------------------------------------------------------------
# update_package_files: packages/*.yaml scalar dynamicArtifact
# ---------------------------------------------------------------------------
class TestUpdatePackageFilesPackagesDirMatching:
    PLUGIN_NAME = "red-hat-developer-hub-backstage-plugin-lightspeed"
    RESOLVED_DIGEST_REF = (
        f"registry.access.redhat.com/rhdh/{PLUGIN_NAME}@sha256:"
        "abc123abc123abc123abc123abc123abc123abc123abc123abc123abc123abcd"
    )

    def _index_data(self):
        return {
            self.PLUGIN_NAME: {
                "registryReference": self.RESOLVED_DIGEST_REF,
                "imageTag": "1.10.3--2.8.6",
                "build-date": "2025-05-01",
            },
        }

    def _run_on_package_file(self, tmp_path, filename, body):
        packages_dir = tmp_path / "catalog-entities" / "extensions" / "packages"
        packages_dir.mkdir(parents=True)
        package_yaml = packages_dir / filename
        package_yaml.write_text(body)
        update_package_files(tmp_path, self._index_data(), [self.PLUGIN_NAME], tmp_path)
        return package_yaml.read_text()

    def test_scalar_unquoted_dynamic_artifact_is_resolved(self, tmp_path):
        body = (
            "spec:\n"
            '  packageName: "@red-hat-developer-hub/backstage-plugin-lightspeed"\n'
            "  dynamicArtifact: "
            f"oci://ghcr.io/redhat-developer/rhdh-plugin-export-overlays/{self.PLUGIN_NAME}"
            f":bs_1.49.4__2.8.6!{self.PLUGIN_NAME}\n"
        )
        result = self._run_on_package_file(tmp_path, "rhdh-bsp-lightspeed.yaml", body)
        assert f"oci://{self.RESOLVED_DIGEST_REF}" in result
        assert "ghcr.io" not in result

    def test_scalar_quoted_dynamic_artifact_is_resolved(self, tmp_path):
        ghcr = (
            f"oci://ghcr.io/redhat-developer/rhdh-plugin-export-overlays/{self.PLUGIN_NAME}"
            f":bs_1.49.4__2.8.6!{self.PLUGIN_NAME}"
        )
        body = (
            "spec:\n"
            '  packageName: "@red-hat-developer-hub/backstage-plugin-lightspeed"\n'
            f'  dynamicArtifact: "{ghcr}"\n'
        )
        result = self._run_on_package_file(tmp_path, "rhdh-bsp-lightspeed.yaml", body)
        assert f'"oci://{self.RESOLVED_DIGEST_REF}!{self.PLUGIN_NAME}"' in result
        assert "ghcr.io" not in result

    def test_mismatched_filename_still_resolved(self, tmp_path):
        """Filename rhdh-bsp-lightspeed.yaml is not plugin_name.yaml — lookup is by packageName."""
        body = (
            "spec:\n"
            '  packageName: "@red-hat-developer-hub/backstage-plugin-lightspeed"\n'
            "  dynamicArtifact: "
            f"oci://ghcr.io/redhat-developer/rhdh-plugin-export-overlays/{self.PLUGIN_NAME}"
            f":bs_1.49.4__2.8.6!{self.PLUGIN_NAME}\n"
        )
        result = self._run_on_package_file(tmp_path, "rhdh-bsp-lightspeed.yaml", body)
        assert f"oci://{self.RESOLVED_DIGEST_REF}" in result


# ---------------------------------------------------------------------------
# update_package_files: the !plugin-path selector survives the digest rewrite
# ---------------------------------------------------------------------------
class TestUpdatePackageFilesKeepsPluginPath:
    PLUGIN_NAME = "backstage-plugin-scaffolder-backend-module-azure"
    DIGEST_REF = (
        f"ghcr.io/redhat-developer/rhdh-plugin-export-overlays/{PLUGIN_NAME}@sha256:"
        + "c" * 64
    )
    TAG_REF = (
        f"oci://ghcr.io/redhat-developer/rhdh-plugin-export-overlays/{PLUGIN_NAME}"
        ":bs_1.54.9__0.2.25"
    )
    INDEX_ENTRY = {
        "registryReference": DIGEST_REF,
        "imageTag": "bs_1.54.9__0.2.25",
        "build-date": "2026-10-01",
    }

    @pytest.fixture(autouse=True)
    def _stub_inject(self, monkeypatch):
        # Digest rewrite tests do not exercise the external inject CLI.
        monkeypatch.setattr("generateCatalogIndex.inject_dpdy_tag_comments", lambda *_: None)

    def _run(self, tmp_path, dpdy_body, package_body):
        packages_dir = tmp_path / "catalog-entities" / "extensions" / "packages"
        packages_dir.mkdir(parents=True)
        dpdy = tmp_path / "dynamic-plugins.default.yaml"
        dpdy.write_text(dpdy_body)
        package_yaml = packages_dir / f"{self.PLUGIN_NAME}.yaml"
        package_yaml.write_text(package_body)
        index_data = {self.PLUGIN_NAME: dict(self.INDEX_ENTRY)}
        update_package_files(tmp_path, index_data, [self.PLUGIN_NAME], tmp_path)
        return dpdy.read_text(), package_yaml.read_text()

    def test_selector_is_kept(self, tmp_path):
        dpdy, package = self._run(
            tmp_path,
            f"plugins:\n  - package: {self.TAG_REF}!{self.PLUGIN_NAME}-dynamic\n    disabled: true\n",
            f'spec:\n  dynamicArtifact: "{self.TAG_REF}!{self.PLUGIN_NAME}"\n',
        )
        assert f"  - package: oci://{self.DIGEST_REF}!{self.PLUGIN_NAME}-dynamic\n" in dpdy
        assert f'  dynamicArtifact: "oci://{self.DIGEST_REF}!{self.PLUGIN_NAME}"\n' in package

    def test_pathless_ref_stays_pathless(self, tmp_path):
        dpdy, package = self._run(
            tmp_path,
            f"plugins:\n  - package: {self.TAG_REF}\n    disabled: true\n",
            f"spec:\n  dynamicArtifact: {self.TAG_REF}\n",
        )
        assert f"  - package: oci://{self.DIGEST_REF}\n" in dpdy
        assert f"  dynamicArtifact: oci://{self.DIGEST_REF}\n" in package
        assert "!" not in dpdy + package

    def test_rerun_on_generated_files_changes_nothing(self, tmp_path):
        comment = tag_comment_for_plugin(self.INDEX_ENTRY)
        ref = f"oci://{self.DIGEST_REF}!{self.PLUGIN_NAME}"
        dpdy_body = f"plugins:\n  {comment}\n  - package: {ref}\n    disabled: true\n"
        package_body = f"spec:\n  {comment}\n  dynamicArtifact: {ref}\n"
        dpdy, package = self._run(tmp_path, dpdy_body, package_body)
        assert dpdy == dpdy_body
        assert package == package_body


# ---------------------------------------------------------------------------
# check_image_exists / generate_index_json — transient registry failures
# (RHIDP-18206)
#
# An image that cannot be checked (DNS, TLS, 429/5xx) is not known to be
# missing: after retries it raises RegistryUnreachable, and the index keeps
# the last-known entry instead of dropping a plugin that exists.
# ---------------------------------------------------------------------------

from generateCatalogIndex import check_image_exists, generate_index_json
from plugin_utils import RegistryUnreachable


def _head_response(status_code):
    response = MagicMock()
    response.status_code = status_code
    return response


class TestCheckImageExistsTransientFailures:
    REF = "quay.io/rhdh/backstage-plugin-signals-backend:2.1.0--0.3.18"

    @patch("generateCatalogIndex.requests.head")
    def test_missing_image_returns_false_without_retry(self, mock_head):
        mock_head.return_value = _head_response(404)
        assert check_image_exists(self.REF) is False
        assert mock_head.call_count == 1

    @patch("generateCatalogIndex.time.sleep")
    @patch("generateCatalogIndex.requests.head")
    def test_connection_error_retries_then_raises(self, mock_head, mock_sleep):
        import requests

        mock_head.side_effect = requests.exceptions.ConnectionError("Name or service not known")
        with pytest.raises(RegistryUnreachable):
            check_image_exists(self.REF)
        assert mock_head.call_count == 3

    @patch("generateCatalogIndex.time.sleep")
    @patch("generateCatalogIndex.requests.head")
    def test_server_error_retries_then_raises(self, mock_head, mock_sleep):
        mock_head.return_value = _head_response(503)
        with pytest.raises(RegistryUnreachable):
            check_image_exists(self.REF)
        assert mock_head.call_count == 3


class TestGenerateIndexJsonKeepsUnreachableEntries:
    def test_unreachable_registry_keeps_the_last_known_entry(self, tmp_path):
        plugin_builds = tmp_path / "plugin_builds"
        (plugin_builds / "backstage").mkdir(parents=True)
        (plugin_builds / "backstage" / "signals-backend.json").write_text(
            json.dumps(
                {
                    "backstage-plugin-signals-backend": {
                        "registryReference": "quay.io/rhdh/backstage-plugin-signals-backend:2.1.0--0.3.18",
                        "digest": "sha256:" + "b" * 64,
                        "workspacePath": "backstage/plugins/signals-backend",
                    }
                }
            ),
            encoding="utf-8",
        )
        with patch("generateCatalogIndex.check_image_exists") as mock_check:
            mock_check.side_effect = RegistryUnreachable("dns")
            combined, found, missing, workspace_paths, _all = generate_index_json(
                plugin_builds, tmp_path / "out", None
            )
        assert "backstage-plugin-signals-backend" in combined
        assert "backstage-plugin-signals-backend" in found
        assert missing == []
        assert workspace_paths["backstage-plugin-signals-backend"] == "workspaces/backstage/plugins/signals-backend"
