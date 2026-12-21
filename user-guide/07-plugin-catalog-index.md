# Plugin Catalog Index

The **plugin catalog indexes** are the collection of **Supported Plugins** and curated **Optional Extras** packages from this repository. 

Indexes can be fetched and used from the links at https://github.com/redhat-developer/rhdh-plugin-export-overlays/wiki/Plugin-Catalog-Status-main 

They contain all the metadata, OCI image references, and default configuration needed for RHDH to discover and load dynamic plugins. This page explains how the catalog indexes are built, what they contain, and where they are published.

---

## Overview

The catalog index generation pipeline reads workspace metadata, queries container registries, and produces a self-contained directory of catalog entities and an `index.json` file. This directory is then packaged as an OCI image and pushed to a container registry, where RHDH consumes it.

Plugin entities under `catalog-entities/extensions/plugins/` can describe plugins that are exported via `workspaces/` **or** plugins whose OCI images are built elsewhere (catalog metadata only). Package bootstrap and registry verification in this pipeline are driven by workspace Package metadata / package lists — catalog-only Plugin YAMLs contribute **listing** metadata to the index, not an overlay export and not installable Package/OCI resolution. **Installable** catalog entries still require Model A workspace Package metadata (`workspaces/*/metadata/`). A future path for catalog-installable external OCI without `workspaces/` is out of scope for this document. See [03 - Plugin Owner Responsibilities](./03-plugin-owner-responsibilities.md#two-ways-a-plugin-can-appear-in-this-repository).

### High-Level Flow

```mermaid
flowchart LR
    subgraph Inputs
        META["workspaces/{name}/metadata/{plugin}.yaml<br/>(Package entities)"]
        CATS["catalog-entities/extensions/<br/>(Plugin entities, Collections)"]
        PKGS["Package list files<br/>(default.packages.yaml,<br/>rhdh-supported-packages.txt,<br/>rhdh-community-packages.txt)"]
        VERS["versions.json"]
    end

    subgraph Pipeline
        GEN["generate-catalog-index<br/>workflow"]
    end

    subgraph Outputs
        IDX["catalog-index/<br/>(index.json, entities, DPDY)"]
        OCI["OCI images<br/>(quay.io, ghcr.io)"]
        BRANCH["catalog-index-{branch}<br/>git branch"]
        WIKI["Wiki status page"]
    end

    META --> GEN
    CATS --> GEN
    PKGS --> GEN
    VERS --> GEN
    GEN --> IDX
    IDX --> OCI
    IDX --> BRANCH
    GEN --> WIKI
```



---

## Build Pipeline

The pipeline runs via the `[generate-catalog-index.yaml](../.github/workflows/generate-catalog-index.yaml)` workflow, triggered on pushes to `main` and `release-*` branches when relevant files change, or manually via `workflow_dispatch`.

The core orchestrator script is `[scripts/update-index.sh](../scripts/update-index.sh)`, which runs five steps in sequence — four that build the index, and one that checks it:

```mermaid
flowchart TB
    subgraph "Step 1: Plugin Builds Bootstrap"
        S1_IN["workspaces/{name}/metadata/{plugin}.yaml<br/>plugins-list.yaml<br/>versions.json<br/>Package list files"]
        S1["bootstrapPluginBuilds.py"]
        S1_OUT["plugin_builds/{ws}/{plugin}.json<br/>(workspace path, OCI ref, support level)"]
        S1_IN --> S1 --> S1_OUT
    end

    subgraph "Step 2: Image Metadata Fetch"
        S2["generatePluginBuildInfo.py"]
        S2_OUT["plugin_builds/{ws}/{plugin}.json<br/>(+ digest, build-date, vcs-ref)"]
        S1_OUT --> S2
        REG["Container registries<br/>(quay.io, ghcr.io)"] --> S2
        S2 --> S2_OUT
    end

    subgraph "Step 3: DPDY Generation"
        S3_IN["default.packages.yaml<br/>metadata appConfigExamples"]
        S3["generateDynamicPluginsDefaultYaml.sh<br/>+ inject-dpdy-tag-comments"]
        S3_OUT["dynamic-plugins.default.yaml"]
        S3_IN --> S3
        S2_OUT -- "tag & build-date<br/>for comments" --> S3
        S3 --> S3_OUT
    end

    subgraph "Step 4: Catalog Index Generation"
        S4["generateCatalogIndex.py"]
        S4_OUT["index.json<br/>catalog-entities/<br/>build-report.json"]
        S2_OUT --> S4
        S3_OUT -- "OCI ref updates &<br/>tag comments" --> S4
        CATS2["catalog-entities/extensions/"] --> S4
        S4 --> S4_OUT
    end

    subgraph "Step 5: Validation (no network)"
        S5["validateCatalogIndex.py"]
        S5_OUT["findings + validate stage<br/>in build-report.json"]
        S4_OUT --> S5
        S3_OUT --> S5
        S2_OUT --> S5
        S5 --> S5_OUT
    end
```



### Step 1: Plugin Builds Bootstrap (`bootstrapPluginBuilds.py`)

Reads each `workspaces/*/metadata/*.yaml` file and constructs initial `plugin_builds/<workspace>/<image-name>.json` entries. Each entry includes the workspace path, support level, and a constructed OCI tag reference based on the registry type:

- **ghcr.io**: `bs_{backstage_version}__{plugin_version}` (e.g., `bs_1.49.4__0.8.2`)
- **quay.io/rhdh**: `{rhdh_version}--{plugin_version}` (e.g., `1.10--0.8.2`)

Plugins are filtered to only those matching the provided `--packages-file` list(s).

Orphan cleanup after renames/removals (e.g. lightspeed → intelligent-assistant): JSON files under `plugin_builds/` that are no longer produced from metadata are deleted, and matching orphan keys are removed from `--report-file` (`build-report.json`) so later steps and `renderCatalogStatus.py` do not keep advertising obsolete OCI refs.

### Step 2: Image Metadata Fetch (`generatePluginBuildInfo.py`)

Queries the container registry for each plugin's OCI image to retrieve:

- **Digest** (`sha256:...`) for immutable references
- **Build date** and **VCS ref** from container labels
- **Upstream/midstream** repo refs from container env vars

Then updates `plugin_builds` with the relevant metadata.
Images that don't exist in the registry are logged as warnings.

#### Tag Resolution Strategy

For each plugin, the image metadata fetch follows a three-tier resolution:

1. **Exact tag match**: The constructed tag (e.g., `1.10.0--1.5.4`) is queried directly. If the image exists, its metadata is used as-is.

2. **RHDH version alias** (quay.io/rhdh only): If the exact tag is not found and the RHDH version prefix has three parts (x.y.z), the patch version is stripped to try the minor-version alias (e.g., `1.10.2--` → `1.10--`). This is because downstream builds are not repeated for each RHDH patch release if the plugin hasn't changed — a build done during `1.10.0` produces both `1.10.0--1.5.4` and `1.10--1.5.4` tags, and the `1.10--` alias remains valid for `1.10.1`, `1.10.2`, etc. If the exact plugin version is found under the alias, the resolved reference is used without marking it as a fallback. If the alias has tags but not the exact plugin version, the plugin is reported as not found — a new downstream build is needed.

3. **Fallback to latest version**: If the exact plugin version is not found under the original prefix, the latest published plugin version within that prefix is used. This is flagged as a fallback in the output, and the metadata YAML's `version:` field is updated to match. Fallback only applies within the original prefix — the alias (minor-version) prefix is only used for exact matches.

Alias resolution does not apply to ghcr.io (community) builds, which use Backstage version prefixes (`bs_x.y.z__`).

### Step 3: DPDY Generation (`generateDynamicPluginsDefaultYaml.sh`)

Generates `dynamic-plugins.default.yaml` — the default plugin configuration shipped with RHDH. This step only runs for the **supported** tier (requires a YAML-format packages file with enabled/disabled structure).

After generating the DPDY, the script calls `inject-dpdy-tag-comments` to insert `# Tag: <tag>, Build date: <date>` comments from `plugin_builds/*.json` (produced by Steps 1-2). Each plugin's `registryReference` tag and `build-date` label are extracted from the enriched JSON files and placed as comments above the corresponding `- package:` lines. This provides traceability from each plugin entry back to the specific OCI image tag and build date, without requiring live registry API calls (which previously caused Quay API timeouts).

Inputs:

- `default.packages.yaml` — lists which plugins are enabled vs disabled by default
- `workspaces/*/metadata/*.yaml` — `spec.appConfigExamples[0].content` provides the `pluginConfig` for each plugin
- `plugin_builds/*.json` — provides tag and build-date metadata for comment injection

Output structure after Step 4 pins each `package:` line to a child-manifest digest
(truncated). `# Tag:` comments remain for traceability; they are not what the
installer pulls.

```yaml
plugins:
  # Tag: 1.10--0.8.2, Build date: 2026-05-20T13:45:25Z
  - package: oci://quay.io/rhdh/red-hat-developer-hub-backstage-plugin-adoption-insights@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
    enabled: true
    pluginConfig:
      dynamicPlugins:
        frontend:
          red-hat-developer-hub.backstage-plugin-adoption-insights:
            # ... frontend wiring config
  # Tag: 1.10--1.2.0, Build date: 2026-05-19T09:12:00Z
  - package: oci://quay.io/rhdh/backstage-community-plugin-acr@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210
    enabled: false
```

### Step 4: Catalog Index Generation (`generateCatalogIndex.py`)

The final step that produces the catalog index:

1. Copies `catalog-entities/extensions/` (Plugin entities, collections) to the output directory
2. Copies `workspaces/*/metadata/*.yaml` (Package entities) to the `packages` directory of the catalog index output directory
3. Uses the package list filter to select entries for `index.json`; copied Package entities outside that selection can remain in the directory
4. Verifies each selected plugin's OCI image exists in the registry
5. Generates `index.json` with digest-based references
6. Updates selected Package entity files and DPDY with OCI references and Tag/Build date comments. A ref's `!plugin-path` selector from the workspace metadata is kept on the digest ref.
7. Regenerates `all.yaml` location files

### Step 5: Validation (`validateCatalogIndex.py`)

A static check of what the previous steps just produced. **No network calls** — it reads
`dynamic-plugins.default.yaml`, `index.json`, `plugin_builds/`, and selected Package
entities and reports where they disagree, so it is cheap enough to run on every
generation, upstream and in the midstream Konflux pipeline alike.

It exists because the generator is deliberately forgiving: when a plugin's image is not
found in the registry it logs a warning and carries on, so the index can go out declaring
an `oci://` ref that was never confirmed to exist. Nothing downstream re-checked that.

Run `python3 scripts/validateCatalogIndex.py --list-rules` for the full list. The ones
that matter most:

| Rule                   | Severity | What it means                                                                                             |
| ---------------------- | -------- | --------------------------------------------------------------------------------------------------------- |
| `unresolved-image`     | error    | The index ships a package whose image was never resolved. Enabling it fails at pull time.                 |
| `missing-annotation`   | error    | The image exists but lacks a usable `io.backstage.dynamic-packages` annotation — missing, empty, or unreadable (RHIDP-16251). Always fails. |
| `dpdy-missing-package` | error    | A `default.packages.yaml` npm name has no matching DPDY entry (identity, not count).                      |
| `unknown-image`        | error    | An `oci://` ref names an image with no `plugin_builds/` entry — the index and build metadata disagree.     |
| `digest-mismatch`      | error    | A digest-pinned ref does not match the digest `plugin_builds/` recorded.                                  |
| `registry-not-allowed` | error    | A selected plugin's OCI ref uses a registry other than `--community-registry` for `support: community`, or `--registry` for every other support tier. The check covers DPDY, `plugin_builds/`, `index.json`, and selected Package entities. |
| `ref-form`             | error    | A ref does not parse as an `oci://` image reference: wrong scheme, truncated digest, or an empty `!plugin-path` (bare trailing `!`). No allowlist entry can suppress it. |
| `duplicate-ref`        | error    | The same ref appears twice; the later entry silently shadows the earlier one's `pluginConfig`.             |
| `not-digest-pinned`    | error    | A ref carries a tag rather than a digest — the tag points at the manifest list, which lacks `io.backstage.dynamic-packages` (RHDHBUGS-3815). Always fails. |
| `plugin-path-mismatch` | error    | A DPDY ref or selected Package entity's `dynamicArtifact` selects a `!plugin-path` its image does not declare (install extracts nothing), or selects none on an image declaring several (install fails). Images with no `plugin_builds/` entry are not checked. |
| `fallback-tag`         | warning  | The requested build was missing and an older tag was substituted — the index ships a stale build.          |
| `backstage-version-mismatch` | warning | Workspace Backstage minor is older than this branch expects.                                      |
| `version-regression`   | warning  | Plugin version is lower than the previous published catalog index (RHIDP-16252).                           |
| `index-missing-entry`  | warning  | A resolved package is in the DPDY but absent from `index.json`, so the Extensions UI will not list it.     |

**Modes.** The registry policy is a hard gate after generation, before downstream
cleanup, regardless of `--validate-mode`. It compares exact registry bases and names
the plugin, generated file, actual base, and expected base when it fails. It also
fails a ref whose registry cannot be read (a malformed `oci://` DPDY ref, or an
unparseable `plugin_builds/`, `index.json`, or Package entity ref) as `ref-form`, naming
the plugin, generated file, and expected base. The other validation findings use
`--validate-mode`:

- `report` (**default**) — prints the other findings without failing the build.
- `gate` — fails the build on any error.
- `off` — skips the other rules.

The mode defaults to `report`. `--community-registry` defaults to the value of
`--registry`; pass it explicitly only when community-tier packages should use another
registry (such as GHCR).

The overlays `generate-catalog-index` workflow runs with `--validate-mode gate`, so
errors fail generation and skip OCI publish (RHIDP-15725). The script default remains
`report` for local and midstream runs until those pipelines opt in. Midstream should
pass `--validate-mode gate` as well if missing or unresolved images must stop generation.

`--strict` (the validator's flag, passed through from `update-index.sh`) treats
**warnings** as errors. The GitHub workflow sets it on `release-*`. On a release line,
`workflow_dispatch` `strict: false` keeps `--strict` and only opts `version-regression`
out (`--allow-warnings version-regression`), so a missing requested image (`fallback-tag`)
still fails the build (RHIDP-15725).

**Allowlist.** Known and accepted findings go in
[`scripts/catalog-index-validation-allowlist.txt`](../scripts/catalog-index-validation-allowlist.txt),
using the same `TODO(TICKET)` discipline as the smoke harness's exclusion files: a
pattern with no ticket is a parse error, so exceptions get removed rather than
accumulated. Patterns are matched against the OCI **image name**
(`backstage-community-plugin-quay`). `registry-not-allowed` and `ref-form` cannot be
allowlisted: a line naming either is a parse error that fails the run.

Findings are also recorded per plugin in `build-report.json` as a `validate` stage, so
they reach the generated status page. Only errors set that stage to `fail` — a
`fallback-tag` or a version regression should not turn a plugin red and drown the ones
that really are broken. A tag-only DPDY ref (`not-digest-pinned`) is an error and does.
`version-regression` warnings are rendered as their own status-page section.

**Community without a DPDY.** Step 3 generates `dynamic-plugins.default.yaml` only when
a `default.packages.yaml` is among the `--packages-file` arguments. The community tier
is generated with `--packages-file rhdh-community-packages.txt` alone, so it has no DPDY.
Step 5 still walks `plugin_builds/` for `unresolved-image`, `missing-annotation`, and
`fallback-tag` so a missing community image fails under `--validate-mode gate`
(RHIDP-15725), and checks the selected Package entities for `plugin-path-mismatch`.
The mandatory registry policy still checks `plugin_builds/` and
`index.json`; DPDY-only rules do not run.

### Catalog Index Sanity Check (scheduled, not part of `update-index.sh`)

Installs and boots **every** package a published index declares, using the Docker-free
[`smoke-tests-native`](../smoke-tests-native/README.md) harness — the install CLI plus
`startTestBackend`, no container and no cluster. This is the upstream half of RHDH's
cluster-free plugin sanity check (RHIDP-13508).

It runs against the productized index (`quay.io/rhdh/plugin-catalog-index`), whose
artifacts are built in Konflux and validated nowhere else in this repo. The index this
repo generates points at the same ghcr.io artifacts that the post-publish smoke and the
nightly tier sweeps already install and boot, so it is not re-checked here.

Two things about how it reads the index are worth knowing:

- **The index's `enabled:` flags are ignored.** Most packages ship `enabled: false`
  because that is RHDH's out-of-the-box default, which says nothing about whether the
  artifact works. Honouring them would validate almost nothing, so the check generates an
  enable-everything config — the same reasoning behind RHDH's `populate-catalog-index.sh`.
- **`pluginConfig` blocks are dropped.** They reference `${ENV_VAR}` placeholders that
  exist in a deployed RHDH and nowhere here. The harness supplies its own dummy root
  config instead, with `--app-config` layered on top.

Packages that genuinely cannot be validated go in
[`smoke-tests-native/catalog-index-sanity-excludes.txt`](../smoke-tests-native/catalog-index-sanity-excludes.txt),
again with a tracking ticket per entry.

```bash
scripts/extractCatalogIndex.sh quay.io/rhdh/plugin-catalog-index:next /tmp/dpdy.yaml
cd smoke-tests-native && yarn smoke --catalog-index /tmp/dpdy.yaml
```

It runs as the
[Catalog Index Sanity workflow](../.github/workflows/catalog-index-sanity.yaml)
(04:00 UTC daily, plus `workflow_dispatch` with a `catalog_index_image` input for RC
verification). The daily run checks the index of main (`:next`) and of each branch listed
in the workflow's `RELEASE_BRANCHES` (`:X.Y`), each with the harness and exclusions of its
own branch, so a release line is validated against the index it actually ships. It is not
a PR check, for the same reason RHDH's is not: the index changes on its own, so a PR here
cannot change what the job validates, and running it per-PR would fail unrelated work
whenever the index drifts.

When validating a **published** index there is no `plugin_builds/` alongside it, so pass
`--no-build-metadata` to `validateCatalogIndex.py`. It skips the rules that need the build
metadata — each one declares that in its own row of the rule table, so the list cannot
drift — and names them in its output, so a pass cannot be mistaken for a full check.

---

## Output Artifacts

The generated `catalog-index/<tier>/` directory contains:


| File                                             | Purpose                                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `index.json`                                     | Main index mapping plugin image names to OCI refs with digests                            |
| `catalog-entities/extensions/packages/*.yaml`    | Package entity definitions with resolved OCI references                                   |
| `catalog-entities/extensions/plugins/*.yaml`     | Plugin entity definitions (descriptions, icons, categories)                               |
| `catalog-entities/extensions/collections/*.yaml` | Collection groupings (featured, recommended, etc.)                                        |
| `dynamic-plugins.default.yaml`                   | Default plugin configuration (supported tier only)                                        |
| `extend_dynamic-plugins-reference/*.adoc`      | Generated plugin reference pages for this tier                                          |
| `extend_dynamic-plugins-reference/rhdh-supported-plugins.csv` | GA and Technology Preview Supported plugin inventory (supported tiers only)                         |
| `extend_dynamic-plugins-reference/rhdh-community-plugins.csv` | Community and Developer Preview plugin inventory (unsupported tiers only)   |
| `build-info.json`                                | Build metadata (date, versions, source commit)                                            |
| `build-report.json`                              | Detailed per-plugin build status with stage tracking (not included in final OCI artifact) |

After validation, `scripts/generate-dynamic-plugin-tables/src/cli.ts` renders the supported
GA, technology preview, deprecated, and preinstalled pages plus the supported CSV,
or the community supported page and community CSV, into each tier's index directory.
Both CSVs use the same columns. The community CSV marks Default as `N/A` because
the community index has no default package configuration. The renderer selects
packages from that tier's `index.json` and reads their resolved Package entities;
the supported pages also read `default.packages.yaml` for enabled/disabled status.
Package entities copied into the output but absent from the index do not appear
in the tables. The renderer works with a productized supported index as well:

```bash
node scripts/generate-dynamic-plugin-tables/src/cli.ts \
  --tier supported --index-dir /path/to/productized/catalog-index
```


---

## Support Tiers

The pipeline runs twice per build — once for each tier.

Inclusion in either catalog is **optional** for plugin owners and requires RHDH PM approval. For the owner-facing files and checklist (Plugin entity YAML, collections if applicable, `all.yaml`, package list files, and GA-only `default.packages.yaml` with `enabled:` / `disabled:`), see [03 - Plugin Owner Responsibilities](./03-plugin-owner-responsibilities.md#1-keep-plugin-metadata-and-catalog-curation-files-up-to-date).

### Supported Plugins Catalog

Plugins with Red Hat support (GA or Tech Preview heading to GA).

- **Filter**: Union of `default.packages.yaml` (GA only) + `rhdh-supported-packages.txt` (GA + TP)
- **Registry**: `quay.io/rhdh` (plugins registry) / `quay.io/rhdh-community` (catalog index image registry)
- **Published to**: `quay.io/rhdh-community/plugin-catalog-index`
- **Tags**: `{rhdh_version}-bs_{backstage_version}-{short_sha}`, `{rhdh_version}-bs_{backstage_version}`, `{rhdh_version}`, and a floating tag when applicable
- **Includes DPDY**: Yes

### Curated Optional Extras Catalog

Curated Optional Extras (community, developer preview, and non-core) plugins. The package-list file selects this **catalog tier**; support level remains in Plugin/Package metadata YAML.

- **Filter**: `rhdh-community-packages.txt`
- **Registry**: `ghcr.io/redhat-developer/rhdh-plugin-export-overlays`
- **Published to**: `ghcr.io/redhat-developer/rhdh-plugin-export-overlays/plugin-catalog-index`
- **Tags**: `{rhdh_version}-bs_{backstage_version}-{short_sha}`, `{rhdh_version}-bs_{backstage_version}`, `{rhdh_version}`, and a floating tag when applicable
- **Includes DPDY**: No

The version-only tag (for example, `:2.1`) points to the latest published
catalog image for that RHDH release line. Documentation can reference
`quay.io/rhdh-community/plugin-catalog-index:2.1` or
`ghcr.io/redhat-developer/rhdh-plugin-export-overlays/plugin-catalog-index:2.1`
without tracking the Backstage version. The Backstage-specific tags remain
available for consumers that need them.

The floating tag is `next` for `main` and `latest` for the highest
`release-x.y` branch. Older release branches do not publish a floating tag.

---

## Where to Find Status

After each build, a status page is automatically pushed to the GitHub Wiki:

- **Index page**: [Plugin Catalog Index Status](https://github.com/redhat-developer/rhdh-plugin-export-overlays/wiki/Plugin-Catalog-Index-Status) — links to all branch status pages
- **Per-branch pages**: `Plugin-Catalog-Status-{branch}` — shows which plugins passed/failed and why

The status page includes:

- Build metadata (date, commit, versions)
- Summary counts per tier (total, passed, failed)
- Per-plugin tables with links to metadata files, OCI references, and failure reasons
- Links to the workflow run for debugging failures
- Two status markers in the Version (or Found/Resolved) cell of problem rows:
  🧬 **BS mismatch** — the workspace targets an older Backstage minor version than
  the branch expects; ⏳ **Stale pin** — the requested tag was missing from the
  registry, so an older published tag is used.
- On the `main` page only, a comparison against the latest `release-2.y` branch:
  two Summary columns (🔁 Same tag, 📉 Old tag) holding the per-tier counts, and the
  matching marker in the Version cell of every affected row.
  - 🔁 **Same tag** — `main` builds the same OCI tag (`bs_<backstage>__<npm>`) as the
    release branch, so a rebuild from either branch can overwrite the other image
    and downstream docs can resolve the wrong digest.
  - 📉 **Old tag** — `main` builds an older npm version than the release branch, so
    the release line is ahead of `main`; backport the release-branch workspace bump
    to `main` or bump it there. The cell shows both tags, `main < release`.
  - A row can carry both a status and a cross-branch marker, separated by `·`.
  - Release pages carry neither the columns nor the markers.

The raw `build-report.json` files are also available on the `catalog-index-{branch}` git branch in `catalog-index/supported/build-report.json` and `catalog-index/community/build-report.json`.

---

## Publication policy gates

Step 5 (`validateCatalogIndex.py`) is the publish gate for RHIDP-15725, RHIDP-16251, and
RHIDP-16252. There is no second policy process.

| Check | `main` (`--validate-mode gate`) | `release-*` (`--validate-mode gate --strict`) |
|-------|--------|---------------------------|
| Image missing entirely (no tag, no fallback) | **Fail** — no OCI publish | **Fail** |
| Missing `io.backstage.dynamic-packages` | **Fail** | **Fail** |
| DPDY missing a `default.packages.yaml` entry (by name) | **Fail** | **Fail** |
| DPDY ref is a tag, not a digest | **Fail** | **Fail** |
| Version fallback (older plugin tag used) | Warn, publish | **Fail** |
| Backstage version mismatch (workspace outdated) | Warn, publish | **Fail** |
| Plugin version lower than previous published index | Warn, publish (supported only) | **Fail** |

On `release-*` branches the GitHub workflow sets `--strict` automatically. For a
deliberate emergency rollback on a release line, run the workflow manually with
`strict: false` — this keeps fallback and Backstage-mismatch checks fatal and only
relaxes `version-regression`. Structural errors (`unresolved-image`,
`missing-annotation`, incomplete DPDY, `not-digest-pinned`) still fail.

`--previous-index-ref` is an OCI ref or a local DPDY / `index.json` / directory.
`update-index.sh` extracts an OCI ref with `extractCatalogIndex.sh` into a directory
(DPDY **and** `index.json`) before Step 5 so the validator itself stays offline.
Published catalogs pin DPDY refs to digests; comparison reads `index.json` `imageTag`.
A confirmed missing previous image skips version-regression with a warning. A missing
extractor toolchain, or a copy/auth/network failure pulling the previous image, fails
the build rather than skipping the comparison.

Local / midstream runs can pass the same flags:

```bash
scripts/update-index.sh \
  --registry ghcr.io/redhat-developer/rhdh-plugin-export-overlays \
  --output-dir catalog-index/supported \
  --plugin-builds-dir plugin_builds/supported \
  --packages-file default.packages.yaml \
  --validate-mode gate \
  --strict \
  --previous-index-ref quay.io/rhdh-community/plugin-catalog-index:1.10-bs_1.49.4
```

---

## Triggering a Build

### Automatic

Pushes to `main` or `release-*` branches that modify any of these paths trigger the workflow:

- `workspaces/*/metadata/*.yaml`
- `catalog-entities/extensions/**`
- `default.packages.yaml`, `rhdh-supported-packages.txt`, `rhdh-community-packages.txt`
- `scripts/**`
- `versions.json`

### Manual

```bash
# Build from main, push to catalog-index-main
gh workflow run generate-catalog-index.yaml

# Build from a specific branch (strict on release-* by default)
gh workflow run generate-catalog-index.yaml -f source-branch=release-1.9

# Emergency rollback on a release branch — still fail on fallback, allow version-regression
gh workflow run generate-catalog-index.yaml \
  -f source-branch=release-1.9 \
  -f strict=false

# Build from one branch, push catalog to a custom target branch
gh workflow run generate-catalog-index.yaml \
  -f source-branch=main \
  -f target-branch=catalog-index-custom
```

## Extracting Content From a Catalog Index Image

To pull just `dynamic-plugins.default.yaml` out of a published index — which is what the
sanity check needs, and what RHDH's own check reimplements — pass a **file** dest to
[`scripts/extractCatalogIndex.sh`](../scripts/extractCatalogIndex.sh):

```bash
scripts/extractCatalogIndex.sh quay.io/rhdh/plugin-catalog-index:next /tmp/dpdy.yaml
```

Pass a **directory** dest to extract both `dynamic-plugins.default.yaml` and
`index.json` (version-regression needs the tags in `index.json`):

```bash
scripts/extractCatalogIndex.sh quay.io/rhdh/plugin-catalog-index:next /tmp/previous-index/
```

The index image is `FROM scratch`, so there is nothing in it to exec and the file has to
come out of a layer. The script walks the manifest **top-down** and takes the first layer
carrying the file: layers are listed base-first, and an index rebuilt as an overlay keeps
a stale copy in a lower layer — reading that one would validate the previous index while
reporting on the current one.

To browse the whole tree instead, run this script:

```
unpack () {
  if [[ ! $1 ]]; then
    echo "Usage: unpack reg/org/container:tagorsha"
  else  
    local IMAGE="$1"
    DIR="${IMAGE//:/_}"
    DIR="/tmp/${DIR//\//-}"
    rm -fr "$DIR"; mkdir -p "$DIR"; container_id=$(podman create "${IMAGE}")
    podman export $container_id -o /tmp/image.tar && tar xf /tmp/image.tar -C "${DIR}/"; podman rm $container_id; rm -f /tmp/image.tar
    echo "Unpacked $IMAGE into $DIR"
    cd $DIR; tree -d -L 3 -I "usr|root|buildinfo"
  fi
}

unpack ghcr.io/redhat-developer/rhdh-plugin-export-overlays/plugin-catalog-index:1.11-bs_1.49.4 
unpack quay.io/rhdh-community/plugin-catalog-index:<some tag>
```
Once unpacked, you should see a tree of metadata files to browse, as well as `index.json` and `build-info.json`.

```
.
└── catalog-entities
    └── extensions
        ├── collections
        ├── packages
        └── plugins
```
