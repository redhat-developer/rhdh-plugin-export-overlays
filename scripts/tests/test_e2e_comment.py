"""Tests for scripts/e2e-comment.cjs — reading a publish target out of a comment.

This parser decides two things that nothing downstream re-checks: WHICH run's
coverage gets published upstream, and WHETHER a run publishes at all. Both fail
quietly. A pattern that matches a failure report publishes a broken run's number
as the plugin's record; one that stops matching publishes nothing, and a
workflow that publishes nothing still reports success.

The fixture body below is a real comment from PR #3241 (extensions), kept
verbatim so a drift in the bot's format shows up here rather than in a silent
no-op weeks later.

Driven through `node` rather than imported, because the logic is CommonJS —
the same reason test_upstream_paths.py does it that way, and the `run_node`
helper here is deliberately the same shape as that file's.
"""

import json
import re
import shutil
import subprocess

import pytest

from tests.shell_harness import SCRIPTS_DIR

MODULE = SCRIPTS_DIR / "e2e-comment.cjs"

pytestmark = pytest.mark.skipif(
    shutil.which("node") is None, reason="node is not available"
)

ARTIFACTS = (
    "https://gcs.ci.openshift.org/gcs/test-platform-results-public"
    "/pr-logs/pull/redhat-developer_rhdh-plugin-export-overlays/3241"
    "/pull-ci-redhat-developer-rhdh-plugin-export-overlays-main-e2e-ocp-helm"
    "/2087320237446795264/artifacts/e2e-ocp-helm"
    "/redhat-developer-rhdh-plugin-export-overlays-ocp-helm"
)

# The app.ci router host the vanity host replaced in DPTP-5236. Comments on
# merged PRs still carry it, so the parser reads both.
LEGACY_ARTIFACTS = ARTIFACTS.replace(
    "gcs.ci.openshift.org", "gcsweb-ci.apps.ci.l2s4.p1.openshiftapps.com"
)

# Comments posted between the host move (DPTP-5236, 2026-09-03) and the bucket
# move (2026-09-15) point at the vanity host and the OLD bucket. Only the second
# of those is reachable, and only the second needs no normalisation.
OLD_BUCKET_ARTIFACTS = ARTIFACTS.replace(
    "test-platform-results-public", "test-platform-results"
)

PASSING_COMMENT = f"""### ✅ Passed E2E Tests - `extensions`
**Platform:** ocp 4.20 | **RHDH Version:** 1.11 | **Duration:** 5m 36s
Passed: 11 | Failed: 0 | Flaky: 0 | Skipped: 3
[Playwright Report]({ARTIFACTS}/artifacts/playwright-report/index.html) | \
[Build Log]({ARTIFACTS}/build-log.txt) | \
[Logs]({ARTIFACTS}/artifacts/e2e-test-results/logs/) | \
[Artifacts]({ARTIFACTS}/artifacts)"""

# The header the bot has posted since openshift/release#82960: the workspace
# arrives as a `-w` argument rather than a backticked name, and the link moved
# to the vanity gcsweb host in the same period.
ARGS_HEADER_COMMENT = PASSING_COMMENT.replace(
    "✅ Passed E2E Tests - `extensions`", "✅ Passed E2E Tests (-w extensions)"
)

EXPECTED_COVERAGE_URL = f"{ARTIFACTS}/artifacts/e2e-test-results/coverage/"


def run_node(script: str):
    """Evaluate `script` with the module in scope; it prints JSON on stdout.

    cwd is the repo root rather than the tests directory so a relative require
    in the module would resolve the way it does in CI, not against the fixture.
    """
    result = subprocess.run(
        ["node", "-e", script],
        capture_output=True,
        text=True,
        timeout=60,
        cwd=str(SCRIPTS_DIR.parent),
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout), result.stderr


def parse(body):
    """Run the parser over a string body and return its result."""
    payload, _ = run_node(
        f"""
        const m = require({str(MODULE)!r});
        process.stdout.write(JSON.stringify(m.parsePassedE2eComment({json.dumps(body)})));
        """
    )
    return payload


def test_a_real_passing_comment_yields_its_coverage_listing():
    """The whole point: the build-log link becomes the coverage listing beside
    it. This exact URL is the one the extensions publish ran against."""
    assert parse(PASSING_COMMENT) == {
        "workspace": "extensions",
        "coverageUrl": EXPECTED_COVERAGE_URL,
        "reason": None,
        "rejected": None,
    }


def test_the_argument_header_shape_yields_the_same_coverage_listing():
    """openshift/release#82960 replaced "E2E Tests - `<ws>`" with
    "E2E Tests (-w <ws>)". The parser was not updated with it, so publishing
    stopped silently — which is the failure this pins."""
    assert parse(ARGS_HEADER_COMMENT) == {
        "workspace": "extensions",
        "coverageUrl": EXPECTED_COVERAGE_URL,
        "reason": None,
        "rejected": None,
    }


def test_a_comment_on_the_retired_router_host_is_rewritten_to_the_live_host():
    """The link moved to the vanity host in DPTP-5236. Comments posted before
    that are still on merged PRs, and a parser reading only one host would
    refuse every one of them — the same silent no-op in a different disguise.

    Parsing them is not enough. The app.ci nginx that answered the retired host
    with a 301 to the vanity host was deleted with the rest of app.ci's
    zero-replica gcsweb manifests (openshift/release#90367); the host answers
    503 now, so returning the URL unchanged would hand the refresh a target
    that always fails."""
    body = PASSING_COMMENT.replace(ARTIFACTS, LEGACY_ARTIFACTS)
    assert parse(body) == {
        "workspace": "extensions",
        "coverageUrl": EXPECTED_COVERAGE_URL,
        "reason": None,
        "rejected": None,
    }


def test_a_comment_on_the_vanity_host_and_the_old_bucket_is_rewritten():
    """Comments posted between 2026-09-03 and 2026-09-15 carry the vanity host
    and the private bucket. The vanity host serves a bare build-log there as
    404 and a directory listing as 303 to the GCP console, which `curl -sf`
    reads as success — the refresh reports "no coverage JSONs" and the workspace
    quietly keeps its stale number. Normalising only the host leaves exactly
    this window broken."""
    body = PASSING_COMMENT.replace(ARTIFACTS, OLD_BUCKET_ARTIFACTS)
    assert parse(body) == {
        "workspace": "extensions",
        "coverageUrl": EXPECTED_COVERAGE_URL,
        "reason": None,
        "rejected": None,
    }


def test_the_oldest_shape_is_rewritten_on_both_axes_at_once():
    """Both migrations applied to one URL: retired host AND private bucket."""
    oldest = OLD_BUCKET_ARTIFACTS.replace(
        "gcs.ci.openshift.org", "gcsweb-ci.apps.ci.l2s4.p1.openshiftapps.com"
    )
    body = PASSING_COMMENT.replace(ARTIFACTS, oldest)
    assert parse(body)["coverageUrl"] == EXPECTED_COVERAGE_URL


def test_a_run_that_named_several_workspaces_is_refused():
    """A multi-workspace run writes one combined report, so deriving a single
    workspace's coverage URL from it would publish a number that belongs to
    none of them. Refused explicitly rather than counted as format drift."""
    body = ARGS_HEADER_COMMENT.replace(
        "(-w extensions)", "(-w extensions -w theme)"
    )
    assert parse(body)["reason"] == "multi-workspace"


def test_the_nightly_header_is_not_a_publish_target():
    """The nightly job posts "Passed Nightly E2E Tests" with no workspace — it
    tests a selection or all of them, so there is no single coverage listing to
    publish."""
    body = PASSING_COMMENT.replace("Passed E2E Tests", "Passed Nightly E2E Tests")
    assert parse(body)["reason"] == "not-a-pass"


def test_a_failed_run_is_not_a_publish_target():
    """A failed run still writes coverage JSONs, and they measure the tests that
    died. bulk-import's blocked run collected 22% that way — publishing it would
    have made that the plugin's number upstream."""
    body = PASSING_COMMENT.replace(
        "✅ Passed E2E Tests - `extensions`", "❌ Failed E2E Tests - `bulk-import`"
    )
    assert parse(body)["reason"] == "not-a-pass"


def test_a_failed_run_quoting_a_passing_header_publishes_nothing():
    """The defect this guard exists for, and it defeated every other guard here.

    The header and the link are matched independently over the whole body, so a
    body whose first section FAILED and which quotes a passing header lower down
    used to return the quoted section's workspace paired with the FAILED run's
    artifacts — a red run publishing under another workspace's name, reported as
    success.
    """
    body = "\n".join(
        [
            "### ❌ Failed E2E Tests - `bulk-import`",
            f"[Build Log]({ARTIFACTS}/build-log.txt)",
            "",
            "> ### ✅ Passed E2E Tests - `extensions`",
        ]
    )
    assert parse(body) == {
        "workspace": None,
        "coverageUrl": None,
        "reason": "multi-section",
        "rejected": None,
    }


def test_a_comment_carrying_two_passing_runs_is_refused_rather_than_paired():
    """Two results in one body cannot be split by position, so the parser
    refuses instead of guessing which link belongs to which header. One comment
    per result is today's shape; this is what notices if that changes."""
    body = f"{PASSING_COMMENT}\n\n{PASSING_COMMENT.replace('`extensions`', '`theme`')}"
    assert parse(body)["reason"] == "multi-section"


def test_the_header_must_be_the_comments_first_line():
    """Anchoring is what keeps a quoted or appended header from being read as
    the comment's own result."""
    body = f"some preamble\n{PASSING_COMMENT}"
    assert parse(body)["reason"] == "not-a-pass"


def test_an_unrelated_comment_is_not_a_publish_target():
    assert parse("/retest")["reason"] == "not-a-pass"


def test_a_lookalike_host_is_refused():
    """The comment body is data. Were the host pattern loose, a crafted link
    would decide which artifacts get published under a Red Hat flag.
    refresh-coverage-snapshot.yaml used to carry a looser form; it now calls this
    module, so this is the one place the rule lives."""
    body = PASSING_COMMENT.replace(
        "gcs.ci.openshift.org",
        "gcs.ci.attacker.example.com",
    )
    assert parse(body)["reason"] == "no-build-log"


def test_a_host_smuggled_through_userinfo_is_refused():
    """`...openshift.org@evil.example.com` is a URL whose real host is the part
    after the `@`, and it reads as legitimate at a glance."""
    body = PASSING_COMMENT.replace(
        "gcs.ci.openshift.org",
        "gcs.ci.openshift.org@evil.example.com",
    )
    assert parse(body)["reason"] == "no-build-log"


def test_a_url_in_prose_is_not_the_artifact_link():
    """Anchored inside the markdown link's parens for the same reason
    refresh-stale-coverage-snapshots.yaml anchors its copy: a URL someone typed
    into a sentence is not the run's artifact link."""
    body = (
        "### ✅ Passed E2E Tests - `extensions`\n"
        f"see {ARTIFACTS}/build-log.txt for details"
    )
    assert parse(body)["reason"] == "no-build-log"


def test_prose_that_mentions_a_run_is_not_a_second_result():
    """The multi-result count reads the whole body, so its argument branch has
    to require a real header. As a bare `\\(` it matched "Failed E2E Tests (see
    run N)" in a sentence and refused a comment that carried exactly one
    result."""
    body = (
        f"{ARGS_HEADER_COMMENT}\n\n"
        "Earlier Failed E2E Tests (see run 12) were flaky and were re-run."
    )
    assert parse(body)["reason"] is None
    assert parse(body)["workspace"] == "extensions"


def test_failed_workspaces_read_the_legacy_header():
    payload, _ = run_node(
        f"""
        const m = require({str(MODULE)!r});
        process.stdout.write(JSON.stringify(m.failedWorkspacesOf(
          "### ❌ Failed E2E Tests - `extensions`\\n[Build Log](x)")));
        """
    )
    assert payload == ["extensions"]


def test_failed_workspaces_read_the_argument_header():
    """The gap that failed open: publishing started reading argument-shape
    PASSES while the failing side still returned null, so a red re-run in the
    shape the bot posts today could not retract the green one it superseded."""
    payload, _ = run_node(
        f"""
        const m = require({str(MODULE)!r});
        process.stdout.write(JSON.stringify(m.failedWorkspacesOf(
          "### ❌ Failed E2E Tests (-w extensions)\\n[Build Log](x)")));
        """
    )
    assert payload == ["extensions"]


def test_failed_workspaces_names_every_workspace_a_combined_run_covered():
    """One combined run produced one number across all of them, so a red one
    supersedes an earlier green for any of them, not just the first named."""
    payload, _ = run_node(
        f"""
        const m = require({str(MODULE)!r});
        process.stdout.write(JSON.stringify(m.failedWorkspacesOf(
          "### ❌ Failed E2E Tests (-w extensions -w theme)")));
        """
    )
    assert payload == ["extensions", "theme"]


@pytest.mark.parametrize(
    "body",
    [
        "### ❌ Failed E2E Tests - `NOT A SLUG`",
        "### ❌ Failed E2E Tests (-w ../etc)",
        "### ❌ Failed E2E Tests (-w extensions -w NOT A SLUG)",
        "### ❌ Failed E2E Tests (-w extensions --project foo)",
        "### ❌ Failed E2E Tests",
        # Two results: the body cannot be attributed to one run, so a failure in
        # it retracts nothing rather than the wrong thing.
        "### ❌ Failed E2E Tests (-w extensions)\n\n### ✅ Passed E2E Tests (-w theme)",
    ],
)
def test_failed_workspaces_refuses_what_it_cannot_attribute(body):
    payload, _ = run_node(
        f"""
        const m = require({str(MODULE)!r});
        process.stdout.write(JSON.stringify(m.failedWorkspacesOf({json.dumps(body)})));
        """
    )
    assert payload is None


def test_the_normaliser_is_the_one_rule_both_paths_use():
    """Exported so the dispatch guard and the comment parser cannot disagree
    about what a live URL is."""
    payload, _ = run_node(
        f"""
        const m = require({str(MODULE)!r});
        process.stdout.write(JSON.stringify([
          m.normalizeGcswebUrl({json.dumps(ARTIFACTS + "/build-log.txt")}),
          m.normalizeGcswebUrl({json.dumps(LEGACY_ARTIFACTS + "/build-log.txt")}),
          m.normalizeGcswebUrl({json.dumps(OLD_BUCKET_ARTIFACTS + "/build-log.txt")}),
          m.isCoverageListingUrl({json.dumps(OLD_BUCKET_ARTIFACTS + "/artifacts/e2e-test-results/coverage/")}),
        ]));
        """
    )
    assert payload == [
        f"{ARTIFACTS}/build-log.txt",
        f"{ARTIFACTS}/build-log.txt",
        f"{ARTIFACTS}/build-log.txt",
        True,
    ]


@pytest.mark.parametrize(
    "name", ["../../etc", "a b", "/abs", "UPPER", "-lead", "with.dot", "with_underscore"]
)
def test_a_workspace_name_that_cannot_be_a_directory_is_refused(name):
    """The name is interpolated into a path downstream, so it is constrained
    here rather than trusted. `.` and `_` are refused because
    upload-coverage-upstream.sh refuses them, and one rule with two shapes is
    how the looser of the two eventually gets relied on."""
    body = PASSING_COMMENT.replace("`extensions`", f"`{name}`")
    assert parse(body)["reason"] == "bad-workspace"


@pytest.mark.parametrize("name", ["bulk-import", "app-defaults", "theme", "acr"])
def test_the_workspace_names_actually_in_use_are_accepted(name):
    """The guard above is only worth having if it lets real names through —
    every hyphenated workspace in this repo would fail a stricter pattern."""
    body = PASSING_COMMENT.replace("`extensions`", f"`{name}`")
    assert parse(body)["workspace"] == name


def test_a_passing_comment_without_a_build_log_is_distinguished():
    """Reported separately from "not a pass" because it means the bot's format
    drifted and this parser needs updating — a publish silently going quiet is
    exactly the failure this module exists to make visible."""
    assert parse("### ✅ Passed E2E Tests - `extensions`")["reason"] == "no-build-log"


def test_a_non_string_that_stringifies_into_a_comment_is_refused():
    """What the `typeof` guard actually buys.

    `RegExp.exec` coerces its argument, so an object whose string form parses
    would be accepted as a comment without it. Asserting on `undefined` instead
    would prove nothing — that misses the header on its own, guard or no guard.
    """
    payload, _ = run_node(
        f"""
        const m = require({str(MODULE)!r});
        const shaped = {{ toString: () => {json.dumps(PASSING_COMMENT)} }};
        process.stdout.write(JSON.stringify(m.parsePassedE2eComment(shaped)));
        """
    )
    assert payload == {
        "workspace": None,
        "coverageUrl": None,
        "reason": "not-a-pass",
        "rejected": None,
    }


def test_the_parser_writes_nothing_to_the_console():
    """The module's stated contract — callers decide how to report a refusal.
    A stray log here would land in the workflow's output as an unexplained line
    with no PR or workspace attached to it."""
    _, stderr = run_node(
        f"""
        const m = require({str(MODULE)!r});
        m.parsePassedE2eComment("/retest");
        m.parsePassedE2eComment({json.dumps(PASSING_COMMENT)});
        process.stdout.write("null");
        """
    )
    assert stderr == ""


def test_the_bot_login_has_one_definition():
    """The author pin is what makes the body trustworthy at all. The workflow
    imports this rather than restating it, so the two cannot drift apart."""
    payload, _ = run_node(
        f"""
        const m = require({str(MODULE)!r});
        process.stdout.write(JSON.stringify(m.E2E_BOT_LOGIN));
        """
    )
    assert payload == "rhdh-test-bot"


def test_a_rejected_workspace_name_is_reported_back():
    """A refusal nobody can trace is a refusal nobody acts on. The name is
    exposed under its own key so a caller can log it without being able to
    mistake it for one that passed the guard."""
    body = PASSING_COMMENT.replace("`extensions`", "`../etc`")
    result = parse(body)
    assert result["reason"] == "bad-workspace"
    assert result["rejected"] == "../etc"
    assert result["workspace"] is None


@pytest.mark.parametrize("name", ["trailing-", "a" * 51])
def test_a_name_the_strictest_caller_refuses_is_refused_here(name):
    """The guard is the strictest of the shapes that used to exist for this one
    rule, not the most convenient. refresh-coverage-snapshot.yaml capped the
    length and rejected a trailing hyphen; consolidating on the looser shape
    would have widened what that workflow accepts, which is the wrong direction
    for the only thing standing between a comment body and a path."""
    body = PASSING_COMMENT.replace("`extensions`", f"`{name}`")
    assert parse(body)["reason"] == "bad-workspace"


def test_the_longest_real_workspace_name_still_fits():
    """A cap is only safe if it clears the names actually in use — the longest
    in this repo is 36 characters."""
    name = "scaffolder-backend-module-servicenow"
    body = PASSING_COMMENT.replace("`extensions`", f"`{name}`")
    assert parse(body)["workspace"] == name


class TestAgreementWithTheWorkflowGate:
    """refresh-coverage-snapshot.yaml decides at the JOB level whether to run at
    all, and a `if:` expression cannot call into a module — so the bot's login
    is spelled out there as a literal while this module owns it everywhere else.

    Nothing but this test stops the two from drifting, and drift is silent in
    the worse direction: a workflow pinned to a login the bot no longer uses
    stops firing, and a green run says nothing happened because nothing needed
    to.
    """

    WORKFLOW = (
        SCRIPTS_DIR.parent / ".github/workflows/refresh-coverage-snapshot.yaml"
    )

    def test_the_job_gate_pins_the_same_login_the_module_owns(self):
        payload, _ = run_node(
            f"""
            const m = require({str(MODULE)!r});
            process.stdout.write(JSON.stringify(m.E2E_BOT_LOGIN));
            """
        )
        gate = [
            line
            for line in self.WORKFLOW.read_text().splitlines()
            if "github.event.comment.user.login" in line
        ]
        assert gate, "the job-level author gate is gone"
        assert f"'{payload}'" in gate[0], (
            f"the workflow gate does not pin {payload!r}; "
            "it and scripts/e2e-comment.cjs have drifted"
        )


class TestAgreementWithTheShellCopy:
    """refresh-stale-coverage-snapshots.yaml still derives the coverage URL in
    shell, because it runs over many merged PRs in bash rather than in a
    github-script step.

    The repo has been here before: TestCrossLanguageAgreement in
    test_print_plugin_remotes.py exists because two derivations of one rule
    drifted and cost app-defaults a week of coverage. This pins the pair instead
    of trusting a comment that says to change them together.
    """

    WORKFLOW = SCRIPTS_DIR.parent / ".github/workflows/refresh-stale-coverage-snapshots.yaml"

    def step_lines(self):
        return self.WORKFLOW.read_text().splitlines()

    def shell_derivation(self, body):
        """Run the workflow's own grep line, its URL normalisation and the
        suffix rewrite, taken verbatim from the workflow.

        The script runs under the step's own `set -euo pipefail` for the same
        reason the lines are extracted rather than restated: the grep line's
        `|| true` only matters under those options, and a test that lacks them
        would pass while the workflow aborted the whole batch on the first
        comment with no build-log link.
        """
        lines = self.step_lines()
        grep_index = next(
            (
                i
                for i in range(len(lines))
                if lines[i].strip().startswith("log_url=$(grep -oE")
            ),
            None,
        )
        assert grep_index is not None, "the shell copy's build-log grep was not found"
        sed_index = next(
            (
                i
                for i in range(grep_index, len(lines))
                if lines[i].strip().startswith("log_url=$(sed")
            ),
            None,
        )
        assert sed_index is not None, (
            "the shell copy's URL normalisation was not found; update this test with it"
        )
        # The sed runs over two lines in the workflow; take them verbatim.
        normalisation = [lines[sed_index].strip()]
        while normalisation[-1].endswith("\\"):
            sed_index += 1
            normalisation.append(lines[sed_index].strip())
        script = (
            "set -euo pipefail\n"
            f"{lines[grep_index].strip()}\n"
            f"{chr(10).join(normalisation)}\n"
            'printf "%s" "${log_url%build-log.txt}artifacts/e2e-test-results/coverage/"\n'
        )
        result = subprocess.run(
            ["bash", "-c", script],
            capture_output=True,
            text=True,
            timeout=60,
            # `body` as well as `BODY`: the extracted line is run verbatim, and
            # the workflow's own variable is lower-case.
            env={
                "BODY": body,
                "body": body,
                "PATH": "/usr/bin:/bin:/usr/local/bin",
            },
        )
        assert result.returncode == 0, result.stderr
        return result.stdout

    def test_both_derive_the_same_coverage_url(self):
        assert self.shell_derivation(PASSING_COMMENT) == EXPECTED_COVERAGE_URL

    def test_both_read_the_argument_header_shape(self):
        """The two places that read a comment also have to agree on the header
        shape, or the sweep skips a workspace the publish path would have
        taken."""
        assert self.shell_derivation(ARGS_HEADER_COMMENT) == EXPECTED_COVERAGE_URL

    def test_both_rewrite_the_retired_router_host(self):
        body = PASSING_COMMENT.replace(ARTIFACTS, LEGACY_ARTIFACTS)
        assert parse(body)["coverageUrl"] == EXPECTED_COVERAGE_URL
        assert self.shell_derivation(body) == EXPECTED_COVERAGE_URL

    def test_both_rewrite_the_old_bucket(self):
        body = PASSING_COMMENT.replace(ARTIFACTS, OLD_BUCKET_ARTIFACTS)
        assert parse(body)["coverageUrl"] == EXPECTED_COVERAGE_URL
        assert self.shell_derivation(body) == EXPECTED_COVERAGE_URL

    @pytest.mark.parametrize(
        "live,lookalike",
        [
            ("gcs.ci.openshift.org", "gcs.ci.attacker.example.com"),
            (
                "gcsweb-ci.apps.ci.l2s4.p1.openshiftapps.com",
                "gcsweb-ci.apps.attacker.example.com",
            ),
        ],
    )
    def test_both_refuse_a_lookalike_host(self, live, lookalike):
        """One case per accepted host: the retired host is still read, so it is
        still a shape a crafted link can imitate. The body has to carry the
        host being imitated, which is not the live one in the second case."""
        # The body has to carry the host being imitated, which is only the live
        # one when the case is about the live host.
        if live in ARTIFACTS:
            body = PASSING_COMMENT.replace(live, lookalike)
        else:
            body = PASSING_COMMENT.replace(
                ARTIFACTS, LEGACY_ARTIFACTS.replace(live, lookalike)
            )
        assert lookalike in body, "the lookalike case did not swap the host it imitates"
        result = parse(body)
        # The host pattern is anchored inside the build-log link's parentheses
        # and a lookalike is not one. Either the link is refused or the URL it
        # yields still points at the lookalike host — never at the real one.
        assert result["reason"] == "no-build-log", result
        # The shell copy yields only the rewritten suffix when nothing matched,
        # which is what its own caller checks for.
        assert self.shell_derivation(body) == "artifacts/e2e-test-results/coverage/"


class TestAgreementWithTheJqCopy:
    """The workspace lookup runs in jq, not in either language above, because
    the sweep picks a comment per merged PR inside one GitHub API loop.

    That copy is the one nothing ran: the only test touching the workflow ran
    its build-log grep, so a jq filter that stopped matching the header would
    skip every workspace and report success. This runs the program verbatim
    over a comment list shaped as the workflow receives it — plain
    `gh api --paginate` output is one merged JSON array.
    """

    WORKFLOW = SCRIPTS_DIR.parent / ".github/workflows/refresh-stale-coverage-snapshots.yaml"

    def jq_program(self):
        """The comment filter's jq program, extracted from the sweep verbatim.

        It is the single-quoted argument of `jq -r --arg ws "$ws"`, closed by
        `')` at the end of the statement. Taking it as a slice rather than
        re-quoting it is what makes the test run the workflow's own program.
        """
        text = self.WORKFLOW.read_text()
        found = None
        for occurrence in re.finditer(r"jq -r --arg ws \"\$ws\" \\\n", text):
            opening = text.find("'", occurrence.end())
            assert opening != -1, "the jq program is not single-quoted"
            closing = text.find("')", opening + 1)
            assert closing != -1, "unterminated jq program in the sweep"
            if "Passed E2E Tests" in text[opening:closing]:
                found = text[opening + 1 : closing]
                break
        assert found is not None, "the sweep's jq comment filter was not found"
        return found

    def select(self, comments, workspace):
        """Run the workflow's program over one comment array."""
        program = self.jq_program()
        result = subprocess.run(
            [
                "jq",
                "-r",
                "--arg",
                "ws",
                workspace,
                program,
            ],
            input=json.dumps(comments),
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert result.returncode == 0, result.stderr
        return result.stdout.strip()

    def test_it_finds_a_legacy_shape_comment(self):
        body = passing_body("### ✅ Passed E2E Tests - `extensions`")
        assert self.select([bot(body)], "extensions") == body

    def test_it_finds_an_argument_shape_comment(self):
        body = passing_body("### ✅ Passed E2E Tests (-w extensions)")
        assert self.select([bot(body)], "extensions") == body

    def test_it_finds_a_comment_from_a_combined_run(self):
        """A combined run writes `-w a -w b`, so neither workspace's header is
        `(-w <ws>)`. The sweep reads `-w <ws> -w` for the first and `-w <ws>)`
        for the last for that reason; both workspaces have to be findable,
        because the nightly-pr-scoped lane posts exactly this shape for every
        change.

        This is the ONE deliberate divergence from the publish path, which
        refuses the same comment: this job remaps the run's coverage per
        workspace and opens a PR for a human to review, while a publish upload
        is attributed to a single workspace on a shared project and cannot be
        taken back. Both rules are stated where they are applied.
        """
        body = passing_body("### ✅ Passed E2E Tests (-w extensions -w theme)")
        assert self.select([bot(body)], "extensions") == body
        assert self.select([bot(body)], "theme") == body

    def test_it_does_not_read_one_workspace_as_another(self):
        """`extensions` must not be found through a header that names
        `extensions-next`: the sweep would then refresh the wrong workspace's
        snapshot from a run that never covered it."""
        body = passing_body("### ✅ Passed E2E Tests (-w extensions-next)")
        assert self.select([bot(body)], "extensions") == ""

    def test_it_does_not_read_a_run_narrowed_by_another_flag(self):
        """Both readers must refuse an argument list holding anything but `-w`,
        before or after the workspace: the run was narrowed by a flag neither
        can attribute, so the sweep would refresh a committed snapshot from a
        measurement the publish path rejects."""
        for header in (
            "### ✅ Passed E2E Tests (-w extensions --project foo)",
            "### ✅ Passed E2E Tests (--project foo -w extensions)",
            "### ✅ Passed E2E Tests (--workspace extensions)",
        ):
            body = passing_body(header)
            assert parse(body)["reason"] == "unrecognised-args", header
            assert self.select([bot(body)], "extensions") == "", header

    def test_it_reads_the_result_header_only_on_the_first_line(self):
        """A passing comment whose body merely mentions another workspace's
        header must not be attributed to that workspace, and the sweep must not
        pick a comment whose first line is a failure because a pass is quoted
        below it."""
        body = (
            "### ✅ Passed E2E Tests (-w extensions)\n"
            f"[Build Log]({ARTIFACTS}/build-log.txt)\n"
            "Earlier: ### ❌ Failed E2E Tests (-w theme)"
        )
        assert self.select([bot(body)], "extensions") == body
        assert self.select([bot(body)], "theme") == ""
        failed = (
            "### ❌ Failed E2E Tests (-w extensions)\n"
            "Quoting ### ✅ Passed E2E Tests (-w extensions) from an earlier run."
        )
        assert self.select([bot(failed)], "extensions") == ""

    def test_it_ignores_a_failed_run(self):
        body = passing_body("### ❌ Failed E2E Tests (-w extensions)")
        assert self.select([bot(body)], "extensions") == ""

    def test_a_newer_failure_supersedes_an_earlier_pass(self):
        """The retraction the publish path applies: a red re-run after a green
        one means the green one no longer describes the merged code. Selecting
        only passing comments would refresh the snapshot from a superseded run."""
        passed = passing_body("### ✅ Passed E2E Tests (-w extensions)")
        failed = passing_body("### ❌ Failed E2E Tests (-w extensions)")
        assert self.select([bot(passed), bot(failed)], "extensions") == ""
        # ...and a green re-run after the red one does publish again.
        assert self.select([bot(failed), bot(passed)], "extensions") == passed

    def test_a_newer_failure_in_the_legacy_shape_also_supersedes(self):
        """Comments from before the header change are still on merged PRs, so
        the retraction has to work in that shape too."""
        passed = passing_body("### ✅ Passed E2E Tests - `extensions`")
        failed = passing_body("### ❌ Failed E2E Tests - `extensions`")
        assert self.select([bot(passed), bot(failed)], "extensions") == ""

    def test_it_ignores_anyone_but_the_bot(self):
        body = passing_body("### ✅ Passed E2E Tests (-w extensions)")
        assert self.select([{"user": {"login": "someone"}, "body": body}], "extensions") == ""

    def test_the_newest_matching_comment_wins(self):
        """The sweep's `.[-1]` is what makes a re-run's later comment beat the
        one before it; `head -1` on the shell side then reads that one body."""
        old = passing_body("### ✅ Passed E2E Tests (-w extensions)").replace(
            "3241", "3241-old"
        )
        new = passing_body("### ✅ Passed E2E Tests (-w extensions)")
        assert self.select([bot(old), bot(new)], "extensions") == new
        assert self.select([bot(new), bot(old)], "extensions") == old


def passing_body(header):
    return f"{header}\n[Build Log]({ARTIFACTS}/build-log.txt)"


def bot(body):
    return {"user": {"login": "rhdh-test-bot"}, "body": body}
