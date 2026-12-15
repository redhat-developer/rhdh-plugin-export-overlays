//
// Read a workspace and its coverage-artifact URL out of the e2e bot's PR
// comment.
//
// Split out of .github/workflows/publish-coverage-upstream.yaml for the same
// reason upstream-paths.cjs was split out of remap-coverage.cjs: logic embedded
// in a workflow can only be exercised by running the workflow, and this is
// logic that fails quietly. A comment shape that drifts, or a pattern that
// matches one character too loosely, does not crash — it publishes the wrong
// run's coverage, or silently publishes nothing.
//
// Depends only on node builtins, and never writes to the console: callers
// decide how to report a refusal.
//
// See scripts/tests/test_e2e_comment.py.

// The account Prow posts e2e results as. Pinning the author is what makes the
// body trustworthy enough to parse a URL out of — any account able to comment
// on a PR could otherwise aim a publish at a listing of their choosing. The
// check itself belongs to the caller, which has the comment metadata; the name
// lives here so there is one definition of it.
const E2E_BOT_LOGIN = "rhdh-test-bot";

// The passing header has been posted in two shapes, and both are read so the
// comments already on merged PRs keep parsing:
//
//   "### ✅ Passed E2E Tests - `<workspace>`"    until openshift/release#82960
//   "### ✅ Passed E2E Tests (-w <workspace>)"   after it
//
// It must be the comment's FIRST line. Failed runs say "Failed" and are left
// out, which is the only thing keeping a red run from publishing: a failed run
// still produces coverage JSONs, and they measure the tests that died rather
// than the plugin.
//
// Anchored rather than searched because the header and the link below are
// matched independently. Unanchored, a body whose first section is a FAILED run
// and which quotes a passing header further down took the workspace from the
// quoted section and the URL from the failed run — publishing a red run's
// artifacts under another workspace's name, with every guard here reporting
// success.
const HEADER_LEGACY = /^[^\n]*Passed E2E Tests\s*-\s*`([^`]+)`/;
// ` \(`, not `\s*\(`: the argument form is a header, and matching it loosely
// made a passing comment that merely mentions a run in prose look like a second
// result to ANY_HEADER below.
const HEADER_ARGS = /^[^\n]*Passed E2E Tests \(([^)]*)\)/;

// Any result header, passing or failing, in either shape. More than one means
// the comment carries more than one run, and this parser has no way to tell
// which link belongs to which — so it refuses instead of pairing them by
// position. One comment per result is the shape the bot posts today; this is
// what notices if that ever changes.
//
// The argument branch requires a leading `-w`. Left as a bare `\(` it matched
// prose — "Failed E2E Tests (see run N)" inside an otherwise single-result
// comment counted as a second header and refused a result that had parsed.
const ANY_HEADER = /(?:Passed|Failed) E2E Tests(?:\s*-\s*`|\s*\(-w\s)/g;

// The public gcsweb hosts an artifact link may use. `gcs.ci.openshift.org` is
// the vanity host that replaced the app.ci router hostname in DPTP-5236; the
// old one stays listed because comments already on merged PRs carry it.
//
// The old host does not redirect. The app.ci nginx that answered it with a 301
// to the vanity host was deleted along with the rest of app.ci's zero-replica
// gcsweb manifests (openshift/release#90367), and what is left answers 503 — so
// an old link is only usable if it is rewritten, which is what
// normalizeGcswebUrl below does rather than refusing it.
//
// Spelled out in full and the URL is anchored inside the markdown link's
// parentheses. An unanchored `[a-z0-9.-]+` would also match an
// attacker-controlled domain, and a URL sitting in prose is not the artifact
// link.
const GCSWEB_HOST =
  "(?:gcs\\.ci\\.openshift\\.org|gcsweb-ci\\.apps\\.ci\\.l2s4\\.p1\\.openshiftapps\\.com)";
const GCSWEB_URL = `https://${GCSWEB_HOST}/gcs/[^)\\s]+/build-log\\.txt`;
const BUILD_LOG = new RegExp(`\\(${GCSWEB_URL}\\)`);

// Where an artifact link has to point to be readable at all, whatever host the
// comment was posted with.
const LIVE_HOST = "gcs.ci.openshift.org";
// The bucket whose objects render anonymously. `test-platform-results` is the
// private original: the vanity host answers 404 for a bare build-log there and
// 303-redirects a directory listing to the GCP console, which `curl -sf` reads
// as success — the refresh then reports "no coverage JSONs" instead of an
// error. Comments posted between 2026-09-03 and 2026-09-15 carry exactly that
// pair, so normalising only the host would still leave them unreadable.
const LIVE_BUCKET = "test-platform-results-public";
const DEAD_BUCKET_PATH = "/gcs/test-platform-results/";

// One canonical, downloadable URL for an artifact link in any shape it has been
// posted in. Refusing the old host outright would be the stricter answer, but
// it silently drops every comment on a merged PR older than the migration —
// which is most of the history this pipeline exists to backfill. Rewriting them
// costs one function and publishes the same coverage.
function normalizeGcswebUrl(url) {
  return url
    .replace(
      /^https:\/\/gcsweb-ci\.apps\.ci\.l2s4\.p1\.openshiftapps\.com\//,
      `https://${LIVE_HOST}/`,
    )
    .replace(DEAD_BUCKET_PATH, `/gcs/${LIVE_BUCKET}/`);
}

// The workspace name is interpolated into a filesystem path and passed as a
// script argument downstream, so it is constrained here rather than trusted
// from the comment body.
//
// This is the STRICTEST of the shapes that used to exist for one rule, not the
// most convenient. Consolidating on the loosest would have widened what the
// callers accept, which is the wrong direction for the only guard standing
// between a comment body and a path. upload-coverage-upstream.sh now enforces
// the same shape rather than a looser one, because it is a documented entry
// point in its own right. The longest real workspace name is 36 characters and
// none ends in a hyphen.
const WORKSPACE = /^[a-z0-9][a-z0-9-]{0,49}$/;

// A trailing hyphen passes the pattern above and is still not a name anything
// here should act on.
const isWorkspaceName = (name) => WORKSPACE.test(name) && !name.endsWith("-");

// More than one result header in one body. Asked in both directions — a comment
// that reports a pass and a comment that reports a failure — because pairing a
// header with a link from a different section is the failure the anchoring
// exists to prevent, and one copy of that rule is enough.
const carriesMoreThanOneResult = (body) => (body.match(ANY_HEADER) ?? []).length > 1;

// The `-w <name>` values a header's argument list names, or null when the list
// is not purely `-w <name>` pairs — a run narrowed by something this does not
// understand cannot be attributed to a workspace safely.
//
// The bot writes the workspace once per run (`-w <ws>`, and `-w a -w b` for a
// combined run), so counting the `-w` flags is the whole rule. Held to exactly
// one by the passing side and to all of them by the failing side.
//
// "Several workspaces" and "arguments I do not understand" are different
// answers on purpose: the first is an ordinary run shape, the second means the
// bot's header changed under this parser — the failure this module exists to
// make visible rather than absorb.
function workspaceArgsIn(header) {
  const flags = header[1].trim().split(/\s+/).filter(Boolean);
  const names = [];
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] !== "-w") return null;
    if (i + 1 >= flags.length) return null;
    names.push(flags[++i]);
  }
  return names.length ? names : null;
}

// The workspace a passing header names, or the reason it names none. Both
// header shapes are read; the argument form is held to exactly one `-w`, because
// a run that tested several workspaces wrote one combined report and deriving a
// single workspace's coverage URL from it would publish a number that belongs to
// none of them.
function workspaceOfHeader(body) {
  const legacy = HEADER_LEGACY.exec(body);
  if (legacy) return { workspace: legacy[1] };

  const args = HEADER_ARGS.exec(body);
  if (!args) return { reason: "not-a-pass" };

  const names = workspaceArgsIn(args);
  if (!names) return { reason: "unrecognised-args" };
  if (names.length !== 1) return { reason: "multi-workspace" };
  return { workspace: names[0] };
}

// Returns `{ workspace, coverageUrl, reason }`. On success `reason` is null; on
// a refusal both other fields are null and `reason` says which, because they
// call for different actions:
//
//   not-a-pass    ordinary — the comment is a failure report or unrelated.
//   multi-section the comment carries more than one run's result, so the header
//                 and the link cannot be paired safely.
//   multi-workspace the run named more than one workspace, so its artifacts are
//                 a combined measurement that belongs to no single workspace.
//   unrecognised-args the argument list was not `-w <workspace>` pairs, so
//                 either the bot's header changed or the run was narrowed by a
//                 flag this does not understand — drift, not an ordinary shape.
//   bad-workspace the bot named something that cannot be a directory.
//   no-build-log  the comment passed but carried no artifact link, which means
//                 the bot's format drifted and this parser needs updating.
//
// A fourth field, `rejected`, carries the name a `bad-workspace` refusal turned
// down, and is null otherwise. Kept separate from `workspace` on purpose: a
// caller may want it in a log so the refusal can be traced back to a comment,
// and must not be able to reach for it as though it had passed the guard.

function parsePassedE2eComment(body) {
  const miss = (reason, rejected = null) => ({
    workspace: null,
    coverageUrl: null,
    reason,
    rejected,
  });
  // Not merely defensive: `exec` COERCES its argument, so a non-string whose
  // string form happens to parse would otherwise be accepted as a comment.
  // `undefined` is refused either way — it stringifies to something that misses
  // the header — so that case proves nothing about this line.
  if (typeof body !== "string") return miss("not-a-pass");

  // Checked before anything is extracted: neither the header nor the link may
  // be trusted until the body is known to hold exactly one result.
  if (carriesMoreThanOneResult(body)) return miss("multi-section");

  const header = workspaceOfHeader(body);
  if (header.reason) return miss(header.reason);

  const workspace = header.workspace;
  if (!isWorkspaceName(workspace)) return miss("bad-workspace", workspace);

  const link = BUILD_LOG.exec(body);
  if (!link) return miss("no-build-log");

  // Strip the parens the pattern anchored on, then swap the log file for the
  // coverage listing that sits beside it in the same artifacts directory.
  //
  // Normalised on the way out: the build-log link is what the comment carried,
  // but the listing has to be on the host and bucket that serve it anonymously
  // or every legacy comment ends in a download failure.
  const buildLog = normalizeGcswebUrl(link[0].slice(1, -1));
  return {
    workspace,
    coverageUrl: buildLog.replace(
      /build-log\.txt$/,
      "artifacts/e2e-test-results/coverage/",
    ),
    reason: null,
    rejected: null,
  };
}

// The failing side, in both shapes the passing one is read in. Anchored and
// charset-guarded for the same reasons; a name this rejects cannot retract
// anything, which is the safe direction.
const FAILED_HEADER_LEGACY = /^[^\n]*Failed E2E Tests\s*-\s*`([^`]+)`/;
const FAILED_HEADER_ARGS = /^[^\n]*Failed E2E Tests \(([^)]*)\)/;

// The workspaces a FAILING comment reports on, or null.
//
// Needed because a passing comment is not evidence on its own — it is evidence
// only if nothing later contradicts it. e2e here is on-demand rather than
// per-push, so a PR can carry a green comment from an early commit and a red
// one from a re-run, and publishing the green one would put a failed run's
// predecessor on a shared upstream project as the plugin's record.
//
// Reads the same two shapes the passing side does. It did not at first, and the
// gap failed open in exactly the direction this guard exists to stop: the
// parser started publishing argument-shape passes while argument-shape failures
// still returned null, so a red re-run could not retract them.
//
// A combined run that names several workspaces retracts every one it names: the
// one number it produced covers all of them, and none of them should publish
// from an earlier green run. A name that cannot be a directory refuses the whole
// comment, again because a partial retraction is the wrong direction.
function failedWorkspacesOf(body) {
  if (typeof body !== "string") return null;
  if (carriesMoreThanOneResult(body)) return null;

  const legacy = FAILED_HEADER_LEGACY.exec(body);
  if (legacy) return isWorkspaceName(legacy[1]) ? [legacy[1]] : null;

  const args = FAILED_HEADER_ARGS.exec(body);
  if (!args) return null;

  const names = workspaceArgsIn(args);
  if (!names || !names.every(isWorkspaceName)) return null;
  return names;
}

// The coverage listing a publish may be pointed at. Derived URLs satisfy this
// by construction — it is the build-log link with its tail swapped — so its
// real job is the dispatch path, where an operator types the URL and nothing
// else would check the host. The URL is normalised before it gets here.
const COVERAGE_LISTING = new RegExp(
  `^https://${LIVE_HOST.replace(/\./g, "\\.")}/gcs/[^\\s]+/artifacts/e2e-test-results/coverage/$`,
);

const isCoverageListingUrl = (url) =>
  typeof url === "string" && COVERAGE_LISTING.test(normalizeGcswebUrl(url));

module.exports = {
  E2E_BOT_LOGIN,
  isCoverageListingUrl,
  isWorkspaceName,
  normalizeGcswebUrl,
  parsePassedE2eComment,
  failedWorkspacesOf,
};
