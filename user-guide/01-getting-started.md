# Getting Started with the Overlay Repository

## What is this Repository?

The `rhdh-plugin-export-overlays` repository serves as a **metadata and automation hub** for managing dynamic plugins for Backstage-based platforms. It acts as a bridge between upstream source code and deployable OCI artifacts.

```
┌─────────────────────┐     ┌──────────────────────┐     ┌─────────────────────┐
│   Source Repos      │     │   Overlay Repo       │     │   OCI Registry      │
│                     │     │                      │     │                     │
│ • backstage/        │────▶│ • Metadata           │────▶│ • Dynamic Plugin    │
│   backstage         │     │ • Patches            │     │   Container Images  │
│ • backstage/        │     │ • Export Config      │     │                     │
│   community-plugins │     │ • Version Tracking   │     │ ghcr.io/redhat-     │
│ • redhat-developer/ │     │                      │     │ developer/...       │
│   rhdh-plugins      │     └──────────────────────┘     └─────────────────────┘
│ • roadiehq/...      │
└─────────────────────┘
```

### What the Overlay Repository Provides

1. **References** plugins from various Backstage ecosystem sources
2. **Tracks** plugin versions for compatibility with target platform releases
3. **Automates** the discovery, packaging, and publishing of dynamic plugins
4. **Customizes** builds via patches and overlays when upstream code needs modification

---

## Repository Structure

```
rhdh-plugin-export-overlays/
├── versions.json              # Target versions (Backstage, Node, CLI)
├── workspace-discovery-include # Auto-discovery scope patterns
├── workspace-discovery-exclude # Workspaces excluded from auto-discovery
├── workspaces/                # One folder per source workspace (overlay export)
│   └── [workspace-name]/
│       ├── source.json        # Source repository reference
│       ├── plugins-list.yaml  # Plugin paths + export args
│       ├── metadata/          # Package entity definitions
│       │   └── *.yaml
│       ├── patches/           # Workspace-level patches (optional)
│       │   └── *.patch
│       ├── plugins/           # Plugin-specific overrides (optional)
│       │   └── [plugin-name]/
│       │       └── overlay/
│       └── smoke-tests/       # Smoke test configuration (optional)
│           ├── test.env
│           └── app-config.test.yaml
├── catalog-entities/          # Catalog Plugin / Collection entities
│   └── extensions/
│       ├── plugins/           # Marketplace/catalog Plugin YAML (all models)
│       └── collections/
└── .github/workflows/         # CI/CD automation
```

> Package entities live in `workspaces/*/metadata/`, not under `catalog-entities/`. A `packages/` directory appears only in **catalog-index pipeline output** (see [07 - Plugin Catalog Index](./07-plugin-catalog-index.md)).
>
> Some plugins only contribute a Plugin YAML under `catalog-entities/extensions/plugins/` and are **not** exported via `workspaces/` (OCI is built externally). See [03 - Plugin Owner Responsibilities](./03-plugin-owner-responsibilities.md#two-ways-a-plugin-can-appear-in-this-repository).

---

## Core Concepts

### Workspace

A **workspace** maps to a source repository (or a workspace within a monorepo). Each workspace folder contains all configuration needed to build and publish plugins from that source.

**Example:** `workspaces/backstage/` maps to `https://github.com/backstage/backstage`

Workspaces require a **public** `https://github.com/...` source URL that CI can clone. Overlay export does not currently support private source repositories — for those cases, use catalog-only Plugin metadata (see link above).

### source.json

Defines where to fetch the source code:

```json
{
  "repo": "https://github.com/backstage/backstage",
  "repo-ref": "v1.45.3",
  "repo-flat": true,
  "repo-backstage-version": "1.45.3"
}
```

| Field | Description |
|-------|-------------|
| `repo` | GitHub repository URL |
| `repo-ref` | Git tag or commit SHA |
| `repo-flat` | `true` = plugins at repo root; `false` = plugins in workspace subfolder |
| `repo-backstage-version` | Backstage version used by the source |

### plugins-list.yaml

Lists plugins to export with optional CLI arguments:

```yaml
plugins/catalog-backend-module-github:
plugins/catalog-backend-module-github-org: --embed-package @backstage/plugin-catalog-backend-module-github
plugins/techdocs-backend: --embed-package @backstage/plugin-search-backend-module-techdocs --suppress-native-package cpu-features
#plugins/scaffolder: ==> Included as a static plugin in the host application
```

- **Commented lines** (prefixed with `#`) indicate plugins intentionally excluded
- **CLI arguments** after the colon customize the export behavior (e.g., `--embed-package`, `--shared-package`)

> 📖 **CLI Reference:** For detailed documentation on all export CLI flags (`--embed-package`, `--shared-package`, `--suppress-native-package`, etc.), see the official documentation:
> [Export Derived Dynamic Plugin Package](https://github.com/redhat-developer/rhdh/blob/main/docs/dynamic-plugins/export-derived-package.md)

### Metadata Files

Each plugin requires a `Package` entity definition in `metadata/*.yaml`:

```yaml
apiVersion: extensions.backstage.io/v1alpha1
kind: Package
metadata:
  name: backstage-plugin-catalog-backend-module-github
  namespace: default
  title: "Catalog Backend Module GitHub"
spec:
  packageName: "@backstage/plugin-catalog-backend-module-github"
  version: 0.8.5
  backstage:
    role: backend-plugin-module
    supportedVersions: 1.42.5
  author: Your Organization
  support: community
  lifecycle: active
```

---

## Branching Strategy

| Branch | Purpose |
|--------|---------|
| `main` | Development branch for the **next** platform release |
| `release-x.y` | Long-running branches for specific platform versions (e.g., `release-1.6`) |

> **Rule:** New workspaces are **only** added to `main`. Release branches receive plugin updates only, and have no scheduled automatic updates — they must be triggered manually.

---

## Adding a New Plugin

### Prerequisites

1. Plugin exists in a supported source repository:
   - [`@backstage-community/`](https://github.com/backstage/community-plugins) – Backstage Community Plugins
   - [`@red-hat-developer-hub/`](https://github.com/redhat-developer/rhdh-plugins) – RHDH Plugins
   - [`@roadiehq/`](https://github.com/RoadieHQ/roadie-backstage-plugins) – Roadie Backstage Plugins
2. Plugin is compatible with the target Backstage version
3. Plugin is licensed under **Apache License 2.0**. Plugins with incompatible licenses cannot be onboarded.

### How Automatic Updates and Discovery Work

The overlay repository runs an automated workflow (`update-plugins-repo-refs.yaml`) **daily on the `main` branch only**. It operates in two complementary modes:

#### 1. Overlay-first package enumeration (all existing workspaces)

The workflow enumerates all existing workspaces directly from the overlay repository, reads each workspace's `source.json`, and scans the source repository tree to discover plugin package names. It then queries npm (`npm view`) for each discovered package to find published versions and check Backstage compatibility. This works for **any workspace regardless of npm scope** — once a workspace is added to the overlay, it will receive automatic version updates. What's avoided is the regexp-based `npm search` step for package name discovery.

#### 2. npm search discovery (new packages)

The workflow also runs `npm search` to discover new packages matching the scope patterns defined in the `workspace-discovery-include` file:

- `@backstage-community/`
- `@red-hat-developer-hub/`
- `@roadiehq/`

When a new release is found that doesn't correspond to an existing workspace, the workflow can propose adding a new workspace (on `main` only, with `allow-workspace-addition` enabled).

#### Where automatic updates work

- **All existing workspaces** are updated automatically regardless of their npm scope. This includes third-party plugins (e.g., `@immobiliarelabs/`, `@pagerduty/`, `@dynatrace/`) as long as they have a workspace in the overlay.
- **Plugins under the auto-discovery scopes** are additionally scanned on npm, enabling discovery of new workspaces.

#### Where automatic discovery does not work

- **Plugins outside the supported scopes** (e.g., `@pagerduty/`, `@dynatrace/`, or any other third-party namespace), which are part of new workspaces, are not discovered automatically. They must be added manually. However, once added, they **are** updated automatically.
- **Workspaces listed in `workspace-discovery-exclude`** are skipped entirely by the scheduled run.
- **Unpublished or pre-release versions** that are not yet on npm will not be discovered.
- **New workspaces** are only proposed when the scheduled workflow has the `allow-workspace-addition` flag enabled; otherwise only existing workspaces receive updates.

### Option 1: Automatic Updates (Preferred, `main` only)

If your workspace already exists in the overlay, the daily automation on `main` will detect new published versions and create a PR automatically. No action is needed on your part. For release branches, use Option 2.

### Option 2: Trigger Workflow Manually

You can trigger the update workflow on demand. The two main inputs serve different purposes:

| Input | Purpose | When to use |
|-------|---------|-------------|
| `workspace-path` | Update a specific existing workspace | Preferred for updates — works for any scope |
| `regexps` | Discover new plugins via npm search | For adding workspaces not yet in the overlay |

> **Important:** When `workspace-path` is set, only that workspace is updated (no npm search runs). When only `regexps` is provided, ALL existing workspaces are updated via overlay-first enumeration, and then npm search runs additionally to discover new workspaces.

#### Update an existing workspace (preferred)

Use `workspace-path` to target a specific workspace. This uses overlay-first enumeration and works for **any workspace regardless of npm scope**. `single-branch` defaults to `main`: a run that does not set it updates `main` only. To target a release branch, name it in `single-branch` (required for release branches, which have no scheduled updates). To sweep **all active release branches** at once, pass `single-branch` explicitly empty — the branch list is then computed from the supported (EOL-filtered) releases, and `main` is skipped because the nightly covers it:

```bash
# Update on main (single-branch defaults to main, shown for clarity)
gh workflow run update-plugins-repo-refs.yaml \
  -f workspace-path="workspaces/your-workspace" \
  -f single-branch="main"

# Update on a release branch
gh workflow run update-plugins-repo-refs.yaml \
  -f workspace-path="workspaces/your-workspace" \
  -f single-branch="release-1.6"

# Sweep every active (non-EOL) release branch; main is not included
gh workflow run update-plugins-repo-refs.yaml \
  -f workspace-path="workspaces/your-workspace" \
  -f single-branch=""

# Refresh an existing update PR (pass the PR's base branch so the refresh lands there)
gh workflow run update-plugins-repo-refs.yaml \
  -f pr-to-update="1234" \
  -f single-branch="release-2.1"
```

> **Note:** In the GitHub Actions UI the sweep means clearing the prefilled `single-branch` field. Passing an explicit `release-branch-pattern` instead narrows (or widens) the sweep, but is **not EOL-filtered** — prefer the empty `single-branch` sweep, which applies the lifecycle filtering at run time.

This reads the workspace's `source.json`, scans its source repo for plugin package names, then queries npm for published versions and creates/updates PRs for any new compatible versions.

#### Add a new workspace via discovery

Use `regexps` with `allow-workspace-addition` to discover and add a new plugin not yet in the overlay. **Wrapping a value in single quotes** tells the workflow to treat it as an exact (literal) package name rather than a regular expression:

```bash
# Add a specific new plugin by exact name (note the single quotes)
gh workflow run update-plugins-repo-refs.yaml \
  -f regexps="'@backstage-community/plugin-your-plugin'" \
  -f single-branch="main" \
  -f allow-workspace-addition=true

# Discover multiple new packages matching a regex pattern
gh workflow run update-plugins-repo-refs.yaml \
  -f regexps="@backstage-community/plugin-catalog-backend-module-.*" \
  -f single-branch="main" \
  -f allow-workspace-addition=true
```

> **Note:** Running with `regexps` alone (without `workspace-path`) also updates all existing workspaces as a side effect, since overlay-first enumeration always runs first.

### Option 3: Manual PR (Fallback)

Manual PRs should be reserved for situations where automatic discovery does not apply — for example, plugins outside the supported scopes or workspaces that require nonstandard setup. Prefer Options 1 or 2 whenever possible.

1. **Create workspace folder:**

   ```bash
   mkdir -p workspaces/your-plugin
   ```

2. **Add `source.json`:**

   ```json
   {
     "repo": "https://github.com/backstage/community-plugins",
     "repo-ref": "@backstage-community/plugin-your-plugin@1.0.0",
     "repo-flat": false,
     "repo-backstage-version": "1.45.0"
   }
   ```

3. **Add `plugins-list.yaml`:**

   ```yaml
   plugins/your-plugin:
   plugins/your-plugin-backend:
   ```

4. **Add metadata files in `metadata/`:**

   Create one YAML file per plugin following the Package schema.

5. **Add a CODEOWNERS entry:**

   Add an entry for your workspace in [`.github/CODEOWNERS`](../.github/CODEOWNERS) so that PRs touching the workspace require review from the right team or individuals. The list is alphabetically ordered.

   ```
   /workspaces/your-plugin                                                @your-team @your-username
   ```

6. **Open PR against `main`**

   **Optional — catalog inclusion:** Workspace Package metadata alone does not advertise the plugin in the **Supported Plugins** catalog or the curated **Optional Extras** catalog.

   That requires RHDH PM approval (and a tracking RHDHPLAN feature JIRA), plus Plugin entity YAML under `catalog-entities/extensions/plugins/` (listed in `all.yaml`), the matching package-list file (`rhdh-community-packages.txt` for Optional Extras, or `rhdh-supported-packages.txt` for Supported Plugins).

   For GA only with PM approval, an `enabled:` or `disabled:` entry in `default.packages.yaml` is also required.

   Collection membership under `catalog-entities/extensions/collections/` is a further optional step when PM approves it.

   See [03 - Plugin Owner Responsibilities](./03-plugin-owner-responsibilities.md#1-keep-plugin-metadata-and-catalog-curation-files-up-to-date).

### Catalog-only plugins (external OCI build)

If the plugin OCI image is built and published outside this repository, do **not** add a `workspaces/` entry unless you are also moving export into overlays with a public cloneable source.

**Model B is listing-only in the catalog index today** — Plugin YAML alone does not produce installable Package entities or overlay-resolved OCI. See [03 - Plugin Owner Responsibilities](./03-plugin-owner-responsibilities.md#two-ways-a-plugin-can-appear-in-this-repository) and [07 - Plugin Catalog Index](./07-plugin-catalog-index.md).

Instead:

1. Add or update the Plugin entity under `catalog-entities/extensions/plugins/`
2. Reference it from `catalog-entities/extensions/plugins/all.yaml` (required for the Location to pick it up)
3. Keep title, description, support level, links, and configuration / external-install guidance accurate
4. Treat the catalog entry as **listing-only** (omit `packages:` unless you are linking to Package entities that already exist via Model A). Do not assume Plugin YAML alone makes an external OCI image installable from Extensions
5. **Optional — curated catalogs:** If RHDH PM approves Supported Plugins / Optional Extras inclusion (tracking RHDHPLAN feature JIRA), also update the matching package-list / collection / `default.packages.yaml` entries **when Package entities exist** (Model A or hybrid). Listing-only Model B with no workspace Package metadata skips package-list maintenance
6. Open a PR against `main`

Owner obligations for that path are documented in [03 - Plugin Owner Responsibilities](./03-plugin-owner-responsibilities.md#two-ways-a-plugin-can-appear-in-this-repository).

---

## Testing Your Plugin

### Trigger a Build

Comment on your PR:

```
/publish
```

This builds and publishes test OCI artifacts tagged as `pr_<number>__<version>`.

PR commands need write access to this repository. If you don't have it, ask a maintainer to comment `/publish` on your PR. See [PR Commands](./02-export-tools.md#pr-commands).

<a name="run-smoke-tests"></a>

### Run PR workspace smoke tests

PR workspace smoke tests check whether PR-built OCI plugins install and load in RHDH. They do not exercise plugin features in a browser or replace workspace E2E tests.

For checks of published artifacts, see the [post-publish smoke workflow](https://github.com/redhat-developer/rhdh-plugin-export-overlays/blob/main/.github/workflows/publish-workspace-plugins.yaml), the [native harness guide](https://github.com/redhat-developer/rhdh-plugin-export-overlays/blob/main/smoke-tests-native/README.md) for on-demand runs, nightly sweeps, and release sanity, and the [catalog index guide](./07-plugin-catalog-index.md#catalog-index-sanity-check-scheduled-not-part-of-update-indexsh) for Catalog Index Sanity.

#### Start or rerun smoke tests

After a successful `/publish`, the workflow uses the published exports from that run. The smoke workflow runs as a synchronous downstream job in the same workflow run, so those exports come from the publish that just finished rather than from an earlier run looked up by polling. A PR that changes only metadata files is skipped, because the publish step produces no new container image to boot.

To rerun the tests, comment `/smoketest` on the PR. A rerun needs the published-exports artifact from a successful `/publish` for that PR. If the artifact is missing or expired, run `/publish` again.

The PR must resolve to one workspace. The workflow takes the workspace name from a head branch matching `workspaces/release-*__<name>`; otherwise, the changed files must touch exactly one workspace. If neither identifies a workspace, the command is cancelled before the smoke workflow starts.

#### RHDH image selection

The container uses `quay.io/rhdh-community/rhdh`. After `/publish` or with plain `/smoketest`, the tag comes from the PR target branch:

| PR target branch | Default tag |
| --- | --- |
| `release-X.Y` | `next-X.Y`, for example `next-1.10` |
| `main` or any other branch | `next` |

To override the container image, comment `/smoketest <tag>`, for example `/smoketest pr-4929-90eff067`. Accepted tag forms are `pr-<digits>`, `pr-<digits>-<hash>`, `next`, `next-<major>.<minor>-<hash>`, and `next-<hash>`. The hash must be 7–40 lowercase hexadecimal characters. A tag like `next-1.10` is a valid branch default but not an explicit override.

#### Configuration inputs

The workflow builds `dynamic-plugins.test.yaml` from the published OCI references and their matching workspace `metadata/*.yaml` entries. It uses the first `spec.appConfigExamples[0].content` as the plugin's `pluginConfig` when present. The container also uses the repository's `smoke-tests/app-config.yaml` and any workspace-specific `app-config.test.yaml` in `workspaces/<name>/smoke-tests/`.

If the example's `dynamicPlugins` configuration references environment variables such as `${API_TOKEN}`, define them in `workspaces/<name>/smoke-tests/test.env`. A missing or empty file skips the workspace smoke run. A nonempty file missing a required variable fails config preparation.

#### Read the result

- **Passed:** RHDH responds successfully at `/health`. The logs contain `Plugin initialization complete` and a load or exposure message for every plugin in the generated config, with no matching hard install, startup, or config errors.
- **Failed:** Open the Actions run from the PR comment or check. For config errors, look at **Build dynamic-plugins.test.yaml** in `prepare-test-config`. For startup or plugin load errors, look at **Print container logs** in `run-smoke-tests / run`. If the native check failed, see the `native-smoke` job and its results artifact.
- **Skipped:** The workflow does not start RHDH if no published plugin has matching metadata or if a required `test.env` is missing or empty. When other plugins can run, the workflow omits only those without matching metadata. A green `smoketest` status does not prove the plugins loaded: check the PR comment and Actions summary. If preparation failed, the workflow can still report a green skip on the PR; check the `prepare-test-config` job before treating it as an intentional skip.

For selected workspaces targeting `main`, the [smoke workflow](https://github.com/redhat-developer/rhdh-plugin-export-overlays/blob/main/.github/workflows/run-workspace-smoke-tests.yaml) also runs `native-smoke`. This job validates plugin bundles and starts backend plugins in-process without using the selected RHDH image. If it fails, the smoke run fails even if the container check passed.

#### E2E tests after a passing or skipped run

When smoke tests pass and the workspace contains an `e2e-tests/` directory, the same comment requests `/test e2e-ocp-helm`, which provisions an OpenShift CI cluster for the workspace E2E suite. The request is also made when the smoke run was skipped rather than failed — a metadata-only change, no runnable plugin metadata, or a missing `smoke-tests/test.env` — because a skip leaves the plugin's boot state unknown. A failed, cancelled or timed-out smoke run, and a failure while preparing the smoke config, request nothing, so a plugin that does not boot never costs a cluster. A fork PR that still needs approval gets the command without the request, and a maintainer runs it once `/ok-to-test` is applied.

### Manual Testing

Use the OCI references from the bot's comment to test in your own Backstage instance:

```yaml
# dynamic-plugins.yaml
plugins:
  - package: oci://ghcr.io/redhat-developer/rhdh-plugin-your-plugin:pr_123__1.0.0
    enabled: true
```

---

## Next Steps

- [02 - Export Tools](./02-export-tools.md) – Learn the CLI options
- [03 - Plugin Owner Responsibilities](./03-plugin-owner-responsibilities.md) – Understand your maintenance obligations
