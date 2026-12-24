#!/bin/bash
set -euo pipefail

# =============================================================================
# E2E Test Runner for rhdh-plugin-export-overlays
#
# Runs workspace E2E tests in parallel using Playwright workers.
# Uses yarn workspaces for dependency management (single root node_modules).
#
# Usage:
#   ./run-e2e.sh                              # Run all workspace tests
#   ./run-e2e.sh --list                        # List discovered projects (dry run)
#   ./run-e2e.sh --workers=4                   # Control parallelism
#   ./run-e2e.sh --project=acr                 # Run specific project
#   ./run-e2e.sh --grep="Quick"                # Filter tests by name
#   ./run-e2e.sh -w tech-radar                 # Run only tech-radar workspace
#   ./run-e2e.sh -w backstage -w quickstart    # Run multiple specific workspaces
#   ./run-e2e.sh -w tech-radar --list          # List projects in a workspace
#   ./run-e2e.sh -w backstage --workers=2      # Combine workspace filter with Playwright args
#
#   # Load readable local secrets from Bitwarden for the test process
#   ./run-e2e.sh --secrets -w tech-radar
##
#   # Use a local build of e2e-test-utils (for testing unpublished changes)
#   E2E_TEST_UTILS_PATH=/path/to/rhdh-e2e-test-utils ./run-e2e.sh -w tech-radar
#
#   # Pin a specific npm version of e2e-test-utils (default: "latest" for nightly)
#   E2E_TEST_UTILS_VERSION=1.1.24 ./run-e2e.sh -w tech-radar
#
#   # Use an unpublished git branch of e2e-test-utils (clones and builds locally)
#   E2E_TEST_UTILS_GIT_REF=owner/rhdh-e2e-test-utils#my-branch ./run-e2e.sh -w tech-radar
#
#   # Coverage collection is ENABLED BY DEFAULT
#   # Requires e2e-test-utils >= 1.x.x for automatic -coverage image swap
#   # To disable for faster local development:
#   E2E_COLLECT_COVERAGE=false ./run-e2e.sh -w tech-radar
# =============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# ── Configuration ─────────────────────────────────────────────────────────────
# These use defaults that can be overridden via environment variables.

# RHDH deployment
export INSTALLATION_METHOD="${INSTALLATION_METHOD:-helm}" # "helm" or "operator"
export RHDH_VERSION="${RHDH_VERSION:-next}"

# Optional RHDH image override, requested from the PR with an extra tag on the
# job's own Prow command: `/test <prow-job> <tag>`, for example
# `/test e2e-ocp-helm pr-5699-be9a90d5`.
#
# Prow ignores the trailing tag (its trigger ends with `($|\s.*)`) and does not
# pass the comment to the job, so the job reads the tag from the PR comments
# with the GitHub token it already has for result reporting. This is a
# best-effort preference: only a writer's recent comment counts, the job log
# states which image was used and why, and a fresh authorized command resets
# the preference. Helm installs only — the operator install takes its image
# from the Backstage CR.
E2E_IMAGE_JOBS=(
    e2e-ocp-helm-nightly-pr-scoped
    e2e-ocp-helm-nightly
    e2e-ocp-helm
)

# How recent the `/test <job> <tag>` comment must be, in seconds (default 6h).
E2E_IMAGE_WINDOW_SECONDS="${RHDH_E2E_IMAGE_WINDOW_SECONDS:-21600}"

current_e2e_job() {
    local candidate
    for candidate in "${E2E_IMAGE_JOBS[@]}"; do
        if [[ "${JOB_NAME:-}" == *"${candidate}" ]]; then
            printf '%s' "${candidate}"
            return 0
        fi
    done
    return 1
}

pr_number_from_job_spec() {
    [[ -n "${JOB_SPEC:-}" ]] || return 1
    local number
    number=$(printf '%s' "${JOB_SPEC}" | jq -r '.refs.pulls[0].number // empty' 2>/dev/null || true)
    [[ -n "${number}" ]] && printf '%s' "${number}"
}

resolve_rhdh_image_from_pr_comment() {
    if [[ -n "${RHDH_IMAGE:-}" ]]; then
        echo "[INFO] RHDH_IMAGE already set: ${RHDH_IMAGE}"
        return 0
    fi
    local job
    job=$(current_e2e_job) || return 0

    # `GIT_PR_NUMBER` only exists for the pr-check flow (it selects PR-built
    # plugin images), so take the PR identity from JOB_SPEC for the nightly
    # variants too.
    local pr_number="${GIT_PR_NUMBER:-}"
    if [[ -z "${pr_number}" ]]; then
        pr_number=$(pr_number_from_job_spec) || pr_number=""
    fi
    if [[ -z "${pr_number}" || -z "${GITHUB_ORG_NAME:-}" || -z "${GITHUB_REPOSITORY_NAME:-}" ]]; then
        return 0
    fi

    local token="${VAULT_GITHUB_TEST_REPORTER_TOKEN:-${GITHUB_TOKEN:-}}"
    if [[ -z "$token" ]]; then
        echo "[WARN] No GitHub token available; e2e image override is disabled"
        return 0
    fi

    # Only comments that existed before this step started can have triggered it,
    # so a command posted later belongs to a newer run. The step start is PID 1's
    # start time (after the cluster claim). If it cannot be determined, stay
    # conservative and use the chart image.
    local step_start
    step_start=$(LC_ALL=C ps -o lstart= -p 1 2>/dev/null | sed 's/^ *//;s/ *$//' | xargs -I{} env LC_ALL=C date -d "{}" +%s 2>/dev/null || true)
    if [[ ! "${step_start:-}" =~ ^[0-9]+$ ]]; then
        echo "[WARN] Could not determine the step start time; e2e image override is disabled"
        return 0
    fi

    local window="${E2E_IMAGE_WINDOW_SECONDS:-21600}"
    if [[ ! "${window}" =~ ^[0-9]+$ ]]; then
        window=21600
    fi
    # Force base 10: bash treats leading zeros as octal in arithmetic.
    window=$((10#${window}))
    if (( window == 0 )); then
        window=21600
    fi

    # The GitHub per-PR comments endpoint ignores sort/direction and always
    # returns ascending IDs, so bound the query with `since` and paginate;
    # the final order is enforced locally.
    local since_iso
    since_iso=$(LC_ALL=C date -u -d "@$((step_start - window))" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)
    if [[ -z "${since_iso}" ]]; then
        echo "[WARN] Could not compute the comment window; e2e image override is disabled"
        return 0
    fi

    local api="https://api.github.com/repos/${GITHUB_ORG_NAME}/${GITHUB_REPOSITORY_NAME}"
    local page=1 raw count candidates=""
    while :; do
        if ! raw=$(curl -fsS --max-time 30 \
            -H "Authorization: Bearer ${token}" -H "Accept: application/vnd.github+json" \
            "${api}/issues/${pr_number}/comments?per_page=100&page=${page}&since=${since_iso}"); then
            echo "[WARN] Could not read PR comments; e2e image override is disabled"
            return 0
        fi
        if ! printf '%s' "$raw" | jq -e 'type == "array"' >/dev/null 2>&1; then
            echo "[WARN] Unexpected GitHub comments response; e2e image override is disabled"
            return 0
        fi

        # Commands are recognized on any standalone line (Prow triggers on
        # the same lines with its `(?m)` regex). The last matching line in a
        # comment decides, so a prose comment ending with a plain reset
        # correctly clears an older tag. A malformed newest line still
        # blocks older tags. Edited comments are skipped: Prow triggers on
        # creation, so the current body may differ.
        candidates+="${candidates:+$'\n'}$(printf '%s' "$raw" | jq -r \
            --arg job "$job" --argjson start "$step_start" --argjson win "$window" '
            .[]
            | select((.updated_at // .created_at) == .created_at)
            | select((.created_at | fromdateiso8601) <= $start)
            | select((.created_at | fromdateiso8601) >= ($start - $win))
            | (.body | split("\n") | map(select(test("^/test[ \\t]+" + $job + "([ \\t\\r]|$)")))) as $cmds
            | select($cmds | length > 0)
            | ($cmds | last) as $cmd
            | {
                id,
                author: .user.login,
                created: (.created_at | fromdateiso8601),
                kind: (
                  if ($cmd | test("^/test[ \\t]+" + $job + "[ \\t\\r]*$")) then "plain"
                  elif ($cmd | test("^/test[ \\t]+" + $job + "[ \\t]+\\S+[ \\t\\r]*$")) then "tagged"
                  else "malformed"
                  end
                ),
                tag: (
                  if ($cmd | test("^/test[ \\t]+" + $job + "[ \\t]+\\S+[ \\t\\r]*$"))
                  then ((try ($cmd | capture("^/test[ \\t]+" + $job + "[ \\t]+(?<tag>\\S+)[ \\t\\r]*$").tag) catch "") // "")
                  else ""
                  end
                )
              }
            | "\(.id)\t\(.author)\t\(.created)\t\(.kind)\t\(.tag)"' 2>/dev/null || true)"

        count=$(printf '%s' "$raw" | jq 'length' 2>/dev/null || echo 0)
        if (( count < 100 )); then
            break
        fi
        page=$((page + 1))
        if (( page > 10 )); then
            echo "[WARN] More than 10 pages of recent PR comments; e2e image override is disabled"
            return 0
        fi
    done
    if [[ -z "${candidates}" ]]; then
        return 0
    fi

    comment_author_permission() {
        local permission
        if ! permission=$(curl -fsS --max-time 30 \
            -H "Authorization: Bearer ${token}" -H "Accept: application/vnd.github+json" \
            "${api}/collaborators/$1/permission" 2>/dev/null | jq -r '.permission // empty' 2>/dev/null); then
            echo "error"
            return 0
        fi
        case "$permission" in
            admin | write) echo "ok" ;;
            "") echo "error" ;;
            *) echo "denied" ;;
        esac
    }

    # Newest command from a writer decides; read-only commands (including plain
    # resets) are ignored so they cannot suppress or replace a writer's tag.
    local id author _ kind tag status
    while IFS=$'\t' read -r id author _ kind tag; do
        [[ -z "${author}" ]] && continue
        status=$(comment_author_permission "${author}")
        if [[ "$status" == "error" ]]; then
            echo "[WARN] Could not check write access for ${author}; ignoring their /test ${job} command"
            continue
        fi
        if [[ "$status" == "denied" ]]; then
            echo "[WARN] Ignoring the ${job} image preference from ${author} (no write access)"
            continue
        fi
        if [[ "${kind}" == "malformed" ]]; then
            echo "[WARN] The newest /test ${job} command from ${author} is malformed; using the chart image"
            return 0
        fi
        if [[ "${kind}" == "plain" || -z "${tag}" ]]; then
            echo "[INFO] e2e image override: the newest writer's /test ${job} command has no tag; using the chart image"
            return 0
        fi
        if [[ ! "${tag}" =~ ^(pr-[0-9]+(-[0-9a-f]{7,40})?|next(-[0-9]+\.[0-9]+-[0-9a-f]{7,40}|-[0-9a-f]{7,40})?)$ ]]; then
            echo "[WARN] Ignoring the ${job} image tag with an unexpected format: ${tag} (allowed: pr-<digits>, pr-<digits>-<hash>, next, next-<hash>, next-<major>.<minor>-<hash>)"
            return 0
        fi
        export RHDH_IMAGE="quay.io/rhdh-community/rhdh:${tag}"
        echo "[INFO] Using RHDH image from the /test ${job} comment by ${author} (comment ${id}): ${RHDH_IMAGE}"
        return 0
    done < <(printf '%s\n' "$candidates" | sort -t "$(printf '\t')" -k3,3nr -k1,1nr)

    return 0
}
resolve_rhdh_image_from_pr_comment

# Record the runner's RHDH image selection for the auto-merge gate in
# .github/workflows/auto-publish-on-pr.yaml: it merges automatically only
# when this file says "chart" (no override). Keep the file name and the
# "chart" marker in sync with that guard. ARTIFACT_DIR is ci-operator's
# artifact directory; local runs leave it unset and never feed the gate, and
# a failed write aborts the run (set -e) — a green presubmit without image
# evidence must not exist.
if [[ -n "${ARTIFACT_DIR:-}" ]]; then
    printf '%s\n' "${RHDH_IMAGE:-chart}" > "${ARTIFACT_DIR}/rhdh-image.txt"
fi

# Playwright
export CI="${CI:-true}"                                  # Enables CI mode (forbidOnly, teardown)
PLAYWRIGHT_VERSION="${PLAYWRIGHT_VERSION:-1.59.1}"       # @playwright/test version to pin

# Keycloak
export SKIP_KEYCLOAK_DEPLOYMENT="${SKIP_KEYCLOAK_DEPLOYMENT:-}" # Set "true" to skip Keycloak deploy

# Plugin metadata (set for nightly/periodic to skip metadata injection)
export JOB_NAME="${JOB_NAME:-}"                          # If contains "periodic-", skips metadata injection
export GIT_PR_NUMBER="${GIT_PR_NUMBER:-}"                 # PR number for OCI URL generation

# CI is also enabled for local runs, so use Prow job metadata to distinguish
# OpenShift CI. Keep its supplied release branch; default only local runs.
# Update this default to release-X.Y when cutting a release branch.
if [[ -z "$JOB_NAME" && -z "${PROW_JOB_ID:-}" ]]; then
    export RELEASE_BRANCH_NAME="${RELEASE_BRANCH_NAME:-main}"
fi

# Nightly mode
E2E_NIGHTLY_MODE="${E2E_NIGHTLY_MODE:-false}"

# Readable local secrets
SECRETS_ENABLED=false

# Coverage collection (Istanbul) — enabled by default
#
# PR checks: auto-publish-pr.yaml builds __coverage images
# (plugin:tag__coverage) that e2e-test-utils automatically swaps in for
# frontend plugins. Zip bomb detection (RHDHBUGS-3470) is handled at
# image-build time: instrument-plugin.sh restores the original file for any
# chunk whose instrumented output would exceed RHDH's per-entry size limit.
#
# To disable (faster local dev): E2E_COLLECT_COVERAGE=false
export E2E_COLLECT_COVERAGE="${E2E_COLLECT_COVERAGE:-true}"

# Local e2e-test-utils: absolute path to use a local build instead of npm
E2E_TEST_UTILS_PATH="${E2E_TEST_UTILS_PATH:-}"
# Pin specific e2e-test-utils version.
E2E_TEST_UTILS_VERSION="${E2E_TEST_UTILS_VERSION:-}"
# Git ref for e2e-test-utils: "owner/repo#branch" — clones and sets E2E_TEST_UTILS_PATH
E2E_TEST_UTILS_GIT_REF="${E2E_TEST_UTILS_GIT_REF:-}"

# ── Parse arguments ───────────────────────────────────────────────────────────

SELECTED_WORKSPACES=()
PLAYWRIGHT_ARGS=()
DRY_RUN_MODE=false
INSTALL_LOGIC_CANDIDATE=false

while [[ $# -gt 0 ]]; do
    case "$1" in
        --install-logic-candidate)
            INSTALL_LOGIC_CANDIDATE=true
            shift
            ;;
        --secrets)
            SECRETS_ENABLED=true
            shift
            ;;
        --list)
            DRY_RUN_MODE=true
            PLAYWRIGHT_ARGS+=("$1")
            shift
            ;;
        -w|--workspace)
            SELECTED_WORKSPACES+=("$2")
            shift 2
            ;;
        -w=*|--workspace=*)
            SELECTED_WORKSPACES+=("${1#*=}")
            shift
            ;;
        *)
            PLAYWRIGHT_ARGS+=("$1")
            shift
            ;;
    esac
done

if [[ "$DRY_RUN_MODE" != "true" \
    && "$CI" == "true" \
    && -z "$GIT_PR_NUMBER" \
    && ( "$E2E_NIGHTLY_MODE" == "true" || "$E2E_NIGHTLY_MODE" == "1" || "$JOB_NAME" == *periodic-* ) \
    && -z "${RELEASE_BRANCH_NAME:-}" ]]; then
    echo "[ERROR] RELEASE_BRANCH_NAME is required for CI nightly/periodic runs."
    echo "[ERROR] Set it to 'main' or the target release branch."
    exit 1
fi

# Auto-skip tests tagged @skip-<job-suffix> based on JOB_NAME.
# (?!-) ensures exact match — @skip-ocp-helm won't match @skip-ocp-helm-nightly.
if [[ -n "$JOB_NAME" ]]; then
    JOB_SUFFIX=$(echo "$JOB_NAME" | sed -n 's/.*-e2e-//p')
    if [[ -n "$JOB_SUFFIX" ]]; then
        E2E_SKIP_TAG="@skip-${JOB_SUFFIX}(?!-)"
        PLAYWRIGHT_ARGS=("--grep-invert" "$E2E_SKIP_TAG" "${PLAYWRIGHT_ARGS[@]}")
        echo "[INFO] Skip tag: $E2E_SKIP_TAG (derived from JOB_NAME)"
    fi
fi

GENERATED_FILES=()

# ── Prerequisites ─────────────────────────────────────────────────────────────

echo "═══════════════════════════════════════════════════════════════════"
echo "  RHDH Plugin Export Overlays — E2E Test Runner"
echo "═══════════════════════════════════════════════════════════════════"

for bin in node yarn jq; do
    command -v "$bin" &>/dev/null || { echo "[ERROR] Missing: $bin"; exit 1; }
done

NODE_VERSION="$(node --version)"
REQUIRED_NODE_VERSION="$(jq -r '.node' versions.json)"
if [[ -z "$REQUIRED_NODE_VERSION" || "$REQUIRED_NODE_VERSION" == "null" ]]; then
    echo "[ERROR] Could not read the required Node.js version from versions.json."
    exit 1
fi
IFS=. read -r -a NODE_VERSION_PARTS <<< "${NODE_VERSION#v}"
IFS=. read -r -a REQUIRED_NODE_VERSION_PARTS <<< "$REQUIRED_NODE_VERSION"
for index in 0 1 2; do
    if (( NODE_VERSION_PARTS[index] < REQUIRED_NODE_VERSION_PARTS[index] )); then
        echo "[ERROR] Node.js ${NODE_VERSION#v} is below the minimum ${REQUIRED_NODE_VERSION} specified in versions.json."
        echo "[ERROR] Switch runtimes before running E2E tests, for example: nvm use ${REQUIRED_NODE_VERSION}"
        exit 1
    elif (( NODE_VERSION_PARTS[index] > REQUIRED_NODE_VERSION_PARTS[index] )); then
        break
    fi
done
if [[ "${NODE_VERSION#v}" != "$REQUIRED_NODE_VERSION" ]]; then
    echo "[WARN] Node.js ${NODE_VERSION#v} is not aligned with versions.json (${REQUIRED_NODE_VERSION}); continuing."
fi

# Validate local secrets before dependency setup; --list never reads secrets.
if [[ "$SECRETS_ENABLED" == "true" && "$DRY_RUN_MODE" != "true" ]]; then
    if ! command -v bw &>/dev/null; then
        echo "[ERROR] --secrets requires the Bitwarden Password Manager CLI (bw) on PATH."
        echo "[HINT] Install the CLI and add it to PATH: https://bitwarden.com/help/cli/"
        exit 1
    fi
    if [[ ! "${BW_SESSION:-}" =~ [^[:space:]] ]]; then
        echo "[ERROR] --secrets requires a nonempty, exported BW_SESSION."
        echo "[HINT] Run 'bw login' if needed, then unlock and export a session in this shell:"
        echo "[HINT] BW_SESSION=\"\$(env -u BW_CLEANEXIT bw unlock --raw)\" && export BW_SESSION"
        exit 1
    fi
    # BW_CLEANEXIT would turn a locked/unauthenticated result into exit code 0.
    if ! (
        unset BW_CLEANEXIT
        bw unlock --check --nointeraction </dev/null >/dev/null 2>&1
    ); then
        echo "[ERROR] Bitwarden session check failed."
        echo "[HINT] Run 'bw status'. If unauthenticated, run 'bw login'; then unlock and export a fresh session:"
        echo "[HINT] BW_SESSION=\"\$(env -u BW_CLEANEXIT bw unlock --raw)\" && export BW_SESSION"
        echo "[HINT] For CLI diagnostics: env -u BW_CLEANEXIT bw unlock --check --nointeraction"
        exit 1
    fi
    echo "[INFO] Bitwarden session is unlocked."
fi

corepack enable 2>/dev/null || true
echo "[INFO] Node $NODE_VERSION | Yarn $(yarn --version)"

if command -v oc &>/dev/null && oc whoami &>/dev/null 2>&1; then
    echo "[INFO] Cluster: $(oc whoami --show-server) ($(oc whoami))"
elif [[ "$DRY_RUN_MODE" != "true" ]]; then
    echo "[ERROR] Not logged into a cluster. Login with 'oc login' first."
    exit 1
fi

# ── Discover workspaces ───────────────────────────────────────────────────────

ALL_WORKSPACES=()
for dir in workspaces/*/e2e-tests; do
    [[ -f "$dir/package.json" && -f "$dir/playwright.config.ts" ]] && \
        ALL_WORKSPACES+=("$(echo "$dir" | cut -d'/' -f2)")
done

if [[ ${#ALL_WORKSPACES[@]} -eq 0 ]]; then
    echo "[ERROR] No workspaces with E2E tests found."
    exit 1
fi

# Apply workspace filter if -w flags were provided
if [[ ${#SELECTED_WORKSPACES[@]} -gt 0 ]]; then
    E2E_WORKSPACES=()
    for ws in "${SELECTED_WORKSPACES[@]}"; do
        if printf '%s\n' "${ALL_WORKSPACES[@]}" | grep -qx "$ws"; then
            E2E_WORKSPACES+=("$ws")
        else
            echo "[ERROR] Workspace '$ws' not found or has no E2E tests."
            echo "[INFO] Available: ${ALL_WORKSPACES[*]}"
            exit 1
        fi
    done
    echo "[INFO] Workspaces (filtered): ${E2E_WORKSPACES[*]}"
else
    E2E_WORKSPACES=("${ALL_WORKSPACES[@]}")
    echo "[INFO] Workspaces (all): ${E2E_WORKSPACES[*]}"
fi

# ── Install dependencies (yarn workspaces) ────────────────────────────────────

if [[ -n "$E2E_TEST_UTILS_GIT_REF" ]]; then
    CLONE_DIR="/tmp/rhdh-e2e-test-utils-${E2E_TEST_UTILS_GIT_REF##*#}"
    rm -rf "$CLONE_DIR"
    git clone --depth 1 --branch "${E2E_TEST_UTILS_GIT_REF#*#}" \
        "https://github.com/${E2E_TEST_UTILS_GIT_REF%%#*}.git" "$CLONE_DIR"
    E2E_TEST_UTILS_PATH="$CLONE_DIR"
fi

WORKSPACE_PATHS=$(printf ', "workspaces/%s/e2e-tests"' "${E2E_WORKSPACES[@]}")
WORKSPACE_PATHS="[${WORKSPACE_PATHS:2}]"

RESOLUTIONS="\"@playwright/test\": \"${PLAYWRIGHT_VERSION}\""
if [[ -n "$E2E_TEST_UTILS_PATH" ]]; then
    echo "[INFO] Using local e2e-test-utils: $E2E_TEST_UTILS_PATH"
    echo "[INFO] Building local e2e-test-utils..."
    (cd "$E2E_TEST_UTILS_PATH" && yarn install --immutable --mode=skip-build && yarn build)
    RESOLUTIONS+=", \"@red-hat-developer-hub/e2e-test-utils\": \"file:${E2E_TEST_UTILS_PATH}\""
elif [[ -n "$E2E_TEST_UTILS_VERSION" ]]; then
    echo "[INFO] Pinning e2e-test-utils to version: $E2E_TEST_UTILS_VERSION"
    RESOLUTIONS+=", \"@red-hat-developer-hub/e2e-test-utils\": \"${E2E_TEST_UTILS_VERSION}\""
fi

cat > package.json <<EOF
{
  "name": "overlay-e2e-nightly",
  "private": true,
  "type": "module",
  "packageManager": "yarn@4.17.1",
  "workspaces": ${WORKSPACE_PATHS},
  "resolutions": { ${RESOLUTIONS} }
}
EOF

cat > .yarnrc.yml <<EOF
nodeLinker: node-modules
npmPreapprovedPackages:
  - "@red-hat-developer-hub/e2e-test-utils"
EOF

GENERATED_FILES+=("package.json" ".yarnrc.yml")

# Clean all node_modules and yarn.lock to ensure fresh resolution
# (prevents stale cached resolutions when switching between npm and local file: builds)
rm -rf "$SCRIPT_DIR/node_modules" "$SCRIPT_DIR/yarn.lock" 2>/dev/null
# Yarn resolves the project root by walking up the tree, so a developer whose
# checkout lives inside a directory that declares a Yarn project (for example a
# PnP .pnp.cjs in ~/projects) gets "The nearest package directory ... doesn't
# seem to be part of the project declared in <parent>". An empty yarn.lock here
# marks this repo as the project root.
touch "$SCRIPT_DIR/yarn.lock"
for ws in "${E2E_WORKSPACES[@]}"; do
    rm -rf "$SCRIPT_DIR/workspaces/$ws/e2e-tests/node_modules" 2>/dev/null
done

echo "[INFO] Installing dependencies (@playwright/test pinned to $PLAYWRIGHT_VERSION)..."
YARN_ENABLE_IMMUTABLE_INSTALLS=false yarn install --mode=skip-build

# ── Generate root playwright.config.ts ────────────────────────────────────────
# Extracts project definitions directly from workspace configs via sed instead of
# importing them. Importing executes top-level code (e.g., process.env mutations)
# which can pollute the environment for other workspaces.

PROJECT_ENTRIES=""
for ws in "${E2E_WORKSPACES[@]}"; do
    WS_DIR="workspaces/${ws}/e2e-tests"
    WS_CONFIG="${WS_DIR}/playwright.config.ts"

    # Extract content between "projects: [" and its matching "]".
    # Uses awk with bracket-depth tracking so nested arrays (e.g. testMatch: [...])
    # don't prematurely terminate the extraction.
    PROJECTS_BLOCK=$(awk '
      /projects:[[:space:]]*\[/ { inside=1; depth=1; next }
      inside {
        for (i=1; i<=length($0); i++) {
          c = substr($0, i, 1)
          if (c == "[") depth++
          if (c == "]") { depth--; if (depth == 0) { inside=0; next } }
        }
        if (inside) print
      }
    ' "$WS_CONFIG")

    if [[ -z "$PROJECTS_BLOCK" ]]; then
        echo "[WARN] No projects found in $WS_CONFIG, skipping"
        continue
    fi

    # Inject testDir into each project's opening brace using depth tracking.
    # Depth 0 = project-level brace, depth 1+ = nested objects (metadata, use, etc.)
    DEPTH=0
    while IFS= read -r line; do
        opens=$(echo "$line" | tr -cd '{' | wc -c | tr -d ' ')
        closes=$(echo "$line" | tr -cd '}' | wc -c | tr -d ' ')

        if [[ $DEPTH -eq 0 && $opens -gt 0 ]]; then
            PROJECT_ENTRIES+="    { testDir: path.resolve('${WS_DIR}', 'tests'),"$'\n'
        else
            PROJECT_ENTRIES+="$line"$'\n'
        fi

        DEPTH=$((DEPTH + opens - closes))
    done <<< "$PROJECTS_BLOCK"
done

if [[ "${E2E_COLLECT_COVERAGE:-}" == "true" ]]; then
    echo "[INFO] Coverage collection enabled (E2E_COLLECT_COVERAGE=true)"
fi

cat > playwright.config.ts <<CONFIGEOF
// Auto-generated by run-e2e.sh
import { baseConfig } from '@red-hat-developer-hub/e2e-test-utils/playwright-config';
import { defineConfig } from '@playwright/test';
import path from 'path';

export default defineConfig({
  ...baseConfig,
  projects: [
${PROJECT_ENTRIES}  ],
});
CONFIGEOF

GENERATED_FILES+=("playwright.config.ts")
echo "[INFO] Generated playwright.config.ts (${#E2E_WORKSPACES[@]} workspaces)"

# ── Dry-run mode ──────────────────────────────────────────────────────────────
# Currently enabled by --list: skip globalSetup and teardown reporter.

if [[ "$DRY_RUN_MODE" == "true" ]]; then
    # Generate a lightweight config that skips setup/teardown
    sed 's/\.\.\.baseConfig,/...baseConfig, globalSetup: undefined, globalTeardown: undefined, reporter: [["list"]],/' \
        playwright.config.ts > playwright.list.config.ts
    GENERATED_FILES+=("playwright.list.config.ts")

    echo ""
    echo "Listing tests:"
    npx playwright test --config playwright.list.config.ts \
        "${PLAYWRIGHT_ARGS[@]}" 2>&1 || true
    exit 0
fi

if [[ "$INSTALL_LOGIC_CANDIDATE" == "true" ]]; then
    if [[ "${E2E_WORKSPACES[*]}" != "orchestrator" ]]; then
        echo "[ERROR] --install-logic-candidate requires -w orchestrator." >&2
        exit 1
    fi
    (
        cd workspaces/orchestrator/e2e-tests
        node --input-type=module -e '
            import { installOrchestratorCandidate } from "@red-hat-developer-hub/e2e-test-utils/orchestrator";
            await installOrchestratorCandidate();
        '
    )
fi

# ── Install browser ───────────────────────────────────────────────────────────

npx playwright install chromium

# ── Run tests ─────────────────────────────────────────────────────────────────

echo ""
TEST_EXIT_CODE=0
if [[ "$SECRETS_ENABLED" == "true" ]]; then
    SECRETS_EXECUTABLE="$SCRIPT_DIR/node_modules/.bin/rhdh-e2e-secrets"
    if [[ ! -x "$SECRETS_EXECUTABLE" ]]; then
        echo "[ERROR] rhdh-e2e-secrets is not installed. Install the pinned e2e-test-utils package first."
        exit 1
    fi

    SECRET_ARGS=(exec --profile "$SCRIPT_DIR/e2e-secrets.profile.json")
    for ws in "${E2E_WORKSPACES[@]}"; do
        SECRET_ARGS+=(--workspace "$ws")
    done
    SECRET_ARGS+=(-- npx playwright test)
    "$SECRETS_EXECUTABLE" "${SECRET_ARGS[@]}" "${PLAYWRIGHT_ARGS[@]+"${PLAYWRIGHT_ARGS[@]}"}" || TEST_EXIT_CODE=$?
else
    npx playwright test "${PLAYWRIGHT_ARGS[@]+"${PLAYWRIGHT_ARGS[@]}"}" || TEST_EXIT_CODE=$?
fi

# ── Coverage artifacts ───────────────────────────────────────────────────
# The instrumented plugins emit per-test coverage JSONs (written by the
# e2e-test-utils fixture) under node_modules/.cache/e2e-test-results/coverage,
# which Prow publishes as run artifacts. They are deliberately NOT uploaded to
# Codecov here: refresh-coverage-snapshot.yaml regenerates each workspace's
# committed snapshot from those artifacts on a passing PR run, and the seed
# (seed-coverage-main.yaml) re-attributes it to the main commit. Keeping the
# upload out of the per-PR run means Codecov only ever reflects main, with no
# orphan flags on PR-head commits. See the E2E coverage section in README.md.
if [[ "${E2E_COLLECT_COVERAGE:-}" == "true" ]]; then
    if [[ -d "node_modules/.cache/e2e-test-results/coverage" ]]; then
        echo "[INFO] Coverage JSONs collected as run artifacts — the snapshot refresh workflow consumes the Prow run's copy (not this local/nightly output), so nothing is uploaded here."
    else
        echo "[INFO] Coverage collection enabled but no coverage data found."
        echo "[INFO] Ensure plugins are loaded from instrumented (-coverage) images."
    fi
fi

# ── Summary ───────────────────────────────────────────────────────────────────

echo ""
echo "═══════════════════════════════════════════════════════════════════"
if [[ -f "playwright-report/results.json" ]]; then
    jq -r '"  Duration: \((.stats.duration // 0) / 1000 | floor | "\(. / 60 | floor)m \(. % 60)s")
  Passed:   \(.stats.expected // 0)
  Failed:   \(.stats.unexpected // 0)
  Flaky:    \(.stats.flaky // 0)
  Skipped:  \(.stats.skipped // 0)"' playwright-report/results.json 2>/dev/null
fi
echo "  Status:   $([ $TEST_EXIT_CODE -eq 0 ] && echo 'PASSED' || echo "FAILED ($TEST_EXIT_CODE)")"
echo "  Report:   playwright-report/index.html"
echo "═══════════════════════════════════════════════════════════════════"

exit $TEST_EXIT_CODE
