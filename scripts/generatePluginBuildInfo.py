#!/usr/bin/env python3
#
# Copyright (c) Red Hat, Inc.
# This program and the accompanying materials are made
# available under the terms of the Eclipse Public License 2.0
# which is available at https://www.eclipse.org/legal/epl-2.0/
#
# SPDX-License-Identifier: EPL-2.0
#
# Update plugin_builds/*.json files with container image metadata:
# - digest: sha256 digest of the image
# - build-date: from container label
# - vcs-ref: from container label
# - upstream: from container env UPSTREAM_REPO
# - midstream: from container env MIDSTREAM_REPO

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
import requests
import yaml

from plugin_utils import (
    BuildReport,
    Colors,
    REGISTRY_RETRY_ATTEMPTS,
    REGISTRY_RETRY_DELAY_SECONDS,
    RegistryUnreachable,
    decode_dynamic_packages,
    is_retryable_status,
    log_debug,
    log_info,
    log_warn,
    log_error,
    set_debug,
)

# Global registry config
REGISTRY_BASE = ""

# Default midstream branch when git HEAD is unavailable (next / development line)
DEFAULT_MIDSTREAM_BRANCH = "main"

# Registry path constants
QUAY_RHDH_PREFIX = "quay.io/rhdh/"
RHEC_DOMAIN = "registry.access.redhat.com"
RHEC_RHDH_PREFIX = RHEC_DOMAIN + "/rhdh/"

DYNAMIC_PACKAGES_ANNOTATION = "io.backstage.dynamic-packages"


# Matches a clean version suffix: "2.18.0", "1.5", but NOT ".att", ".sbom", bare SHAs, etc.
VERSION_SUFFIX_RE = re.compile(r'^\d+\.\d+(\.\d+)?$')


# Matches a three-part version prefix (x.y.z), captures x.y for alias resolution
THREE_PART_PREFIX_RE = re.compile(r'^(\d+\.\d+)\.\d+$')

# Release tags only. Digest, attestation, SBOM, and git-SHA tags never match.
QUAY_RELEASE_TAG_RE = re.compile(r'^\d+\.\d+\.\d+--\d+\.\d+\.\d+$')
QUAY_ALIAS_TAG_RE = re.compile(r'^\d+\.\d+--\d+\.\d+\.\d+$')
GHCR_RELEASE_TAG_RE = re.compile(r'^bs_\d+\.\d+\.\d+__\d+\.\d+\.\d+$')

# One skopeo list-tags payload per image. The x.y-- alias check reads this cache.
_SKOPEO_TAG_CACHE: dict[tuple[str, str], list[str]] = {}


def is_downstream_quay_rhdh() -> bool:
    """Check if REGISTRY_BASE is quay.io/rhdh (downstream supported, NOT quay.io/rhdh-community)."""
    return REGISTRY_BASE + "/" == QUAY_RHDH_PREFIX


def is_downstream_rhec() -> bool:
    """Check if the user explicitly requested registry.access.redhat.com output via the ``--rhec`` flag."""
    return REGISTRY_BASE.startswith(RHEC_DOMAIN)


def _is_quay_rhdh_ref(registry_reference: str) -> bool:
    """Per-reference check if a specific ref targets quay.io/rhdh/ (not quay.io/rhdh-community/)."""
    return registry_reference.startswith(QUAY_RHDH_PREFIX)


def get_ghcr_token(repository: str) -> str | None:
    """Get an anonymous bearer token for ghcr.io"""
    try:
        url = f"https://ghcr.io/token?scope=repository:{repository}:pull&service=ghcr.io"
        response = requests.get(url, timeout=10)
        response.raise_for_status()
        return response.json().get("token")
    except Exception as e:
        log_debug(f"Failed to get ghcr.io token for {repository}: {e}")
        return None


def get_registry_auth(registry: str, repository: str):
    """Return auth tuple and headers for a given registry.

    ghcr.io uses an anonymous bearer token; all other registries fall back to
    basic auth via ``REGISTRY_USERNAME`` / ``REGISTRY_PASSWORD`` env vars.
    """
    auth = None
    extra_headers = {}

    if registry == "ghcr.io":
        token = get_ghcr_token(repository)
        if token:
            extra_headers['Authorization'] = f"Bearer {token}"
    else:
        username = os.environ.get('REGISTRY_USERNAME')
        password = os.environ.get('REGISTRY_PASSWORD')
        if username and password:
            auth = (username, password)

    return auth, extra_headers


def get_query_registry_reference(registry_reference: str) -> str:
    """Swap r.a.r.c refs to quay.io/rhdh for unauthenticated querying; leave other refs unchanged.

    Per-reference check, so it works correctly with mixed-registry plugin_builds.
    """
    if registry_reference.startswith(RHEC_RHDH_PREFIX):
        return registry_reference.replace(RHEC_RHDH_PREFIX, QUAY_RHDH_PREFIX)
    return registry_reference


def get_output_registry_reference(registry_reference: str) -> str:
    """Reverse swap: quay.io/rhdh → r.a.r.c, but ONLY when the user requested r.a.r.c output via ``--rhec``.

    Leaves non-quay.io/rhdh refs (e.g., ghcr.io, quay.io/rhdh-community) unchanged.
    """
    if is_downstream_rhec() and _is_quay_rhdh_ref(registry_reference):
        return registry_reference.replace(QUAY_RHDH_PREFIX, RHEC_RHDH_PREFIX)
    return registry_reference


# quay tags carry a plugin-version suffix (2.1.1--0.3.18); r.a.r.c tags do not
# (2.1.1, or 2.1.1-<epoch> for an immutable per-push tag).
def rhec_base_tag(tag: str) -> str:
    """Strip the quay plugin suffix from a tag: ``2.1.1--0.3.18`` → ``2.1.1``.

    >>> rhec_base_tag("2.1.1--0.3.18")
    '2.1.1'
    >>> rhec_base_tag("bs_1.49.4__2.18.0")
    'bs_1.49.4'
    >>> rhec_base_tag("2.1.1")
    '2.1.1'
    """
    for sep in ("--", "__"):
        cut = tag.find(sep)
        if cut > 0:
            return tag[:cut]
    return tag


def rhec_newest_timestamp_tag(tags: list, base_tag: str) -> str | None:
    """Newest ``<base>-<epoch>`` tag from a tag list, or None.

    >>> rhec_newest_timestamp_tag(["2.1.1-100", "2.1.1-1797610521", "2.1.1-source"], "2.1.1")
    '2.1.1-1797610521'
    >>> rhec_newest_timestamp_tag(["2.1.1", "2.1.1-source"], "2.1.1") is None
    True
    """
    best = None
    best_n = -1
    pattern = re.compile(rf"^{re.escape(base_tag)}-(\d+)$")
    for tag in tags:
        match = pattern.match(tag)
        if match and int(match.group(1)) > best_n:
            best_n = int(match.group(1))
            best = tag
    return best


RHEC_INDEX_ACCEPT = (
    "application/vnd.oci.image.index.v1+json, "
    "application/vnd.docker.distribution.manifest.list.v2+json, "
    "application/vnd.oci.image.manifest.v1+json, "
    "application/vnd.docker.distribution.manifest.v2+json"
)


def _rhec_get(path: str, accept: str, ref: str) -> requests.Response:
    """Anonymous GET against registry.access.redhat.com with the shared retry."""
    return _registry_get_with_retry(
        f"https://{RHEC_DOMAIN}{path}", ref, {"Accept": accept}, None
    )


def _rhec_resolve_index(repository: str, base_tag: str, ref: str):
    """Resolve the r.a.r.c manifest index for ``base_tag``.

    Tries ``<base_tag>`` first, then the newest ``<base_tag>-<epoch>`` timestamp
    tag. Returns ``(index_json, resolved_tag, top_digest)`` or ``None`` when
    the repository or tag does not exist on r.a.r.c. Raises
    ``RegistryUnreachable`` on transient failures (same semantics as the
    quay path).
    """
    response = _rhec_get(f"/v2/{repository}/manifests/{base_tag}", RHEC_INDEX_ACCEPT, ref)
    if response.status_code == 404:
        tags_response = _rhec_get(f"/v2/{repository}/tags/list", "*/*", ref)
        if tags_response.status_code != 200:
            return None
        newest = rhec_newest_timestamp_tag(tags_response.json().get("tags") or [], base_tag)
        if not newest:
            return None
        base_tag = newest
        response = _rhec_get(f"/v2/{repository}/manifests/{base_tag}", RHEC_INDEX_ACCEPT, ref)
    if response.status_code != 200:
        return None
    return response.json(), base_tag, response.headers.get("Docker-Content-Digest", "")


def parse_registry_reference(registry_reference: str) -> tuple[str, str, str] | None:
    """Parse a container image reference into its (registry, repository, tag_or_digest) parts.

    Accepts ``registry/repository:tag`` or ``registry/repository@sha256:...``
    formats. References targeting registry.access.redhat.com are transparently
    swapped to quay.io/rhdh before parsing via ``get_query_registry_reference``.

    Args:
        registry_reference: Full image reference string, e.g.
            ``"ghcr.io/org/repo/plugin:bs_1.45.3__1.2.0"`` or
            ``"quay.io/rhdh/plugin:1.11--1.5.4"`` or
            ``"registry.access.redhat.com/rhdh/plugin@sha256:abc123"``.

    Returns:
        A tuple ``(registry, repository, tag_or_digest)`` on success, or
        ``None`` if the reference cannot be parsed (e.g. missing ``/``,
        missing both ``:`` and ``@``).

    Example:
        >>> parse_registry_reference("ghcr.io/org/repo/plugin:bs_1.45.3__1.2.0")
        ('ghcr.io', 'org/repo/plugin', 'bs_1.45.3__1.2.0')

        >>> parse_registry_reference("quay.io/rhdh/plugin:1.11--1.5.4")
        ('quay.io', 'rhdh/plugin', '1.11--1.5.4')

        >>> parse_registry_reference("registry.access.redhat.com/rhdh/plugin@sha256:abc123")
        ('quay.io', 'rhdh/plugin', 'sha256:abc123')

        >>> parse_registry_reference("invalid-no-slash")
        None
    """
    query_ref = get_query_registry_reference(registry_reference)
    parts = query_ref.split('/', 1)
    if len(parts) < 2:
        return None
    registry = parts[0]
    image_and_tag = parts[1]
    if '@' in image_and_tag:
        name_part = image_and_tag.split('@', 1)[0]
        repository = name_part.rsplit(':', 1)[0] if ':' in name_part else name_part
        tag = image_and_tag.split('@', 1)[1]
    elif ':' in image_and_tag:
        repository, tag = image_and_tag.rsplit(':', 1)
    else:
        return None
    return registry, repository, tag


def _version_tags(registry: str, tags: list) -> list[str]:
    """Keep release tags. Quay keeps ``x.y.z--a.b.c`` and the ``x.y--a.b.c`` alias."""
    if registry == "ghcr.io":
        pattern = GHCR_RELEASE_TAG_RE
        return [tag for tag in tags if isinstance(tag, str) and pattern.match(tag)]
    kept = []
    for tag in tags:
        if not isinstance(tag, str):
            continue
        if QUAY_RELEASE_TAG_RE.match(tag) or QUAY_ALIAS_TAG_RE.match(tag):
            kept.append(tag)
    return kept


def _skopeo_version_tags(registry: str, repository: str) -> list[str]:
    """Return version tags for one image. A second call for the same image does not run skopeo."""
    key = (registry, repository)
    cached = _SKOPEO_TAG_CACHE.get(key)
    if cached is not None:
        return cached

    command = ["skopeo", "list-tags", f"docker://{registry}/{repository}"]
    authfile = os.environ.get("REGISTRY_AUTH_FILE")
    if authfile:
        command = ["skopeo", "list-tags", "--authfile", authfile, f"docker://{registry}/{repository}"]

    proc = None
    failure = "no attempt made"
    for attempt in range(1, REGISTRY_RETRY_ATTEMPTS + 1):
        try:
            proc = subprocess.run(command, check=False, capture_output=True, text=True, timeout=120)
        except (OSError, subprocess.TimeoutExpired) as exc:
            failure = str(exc)
            proc = None
        else:
            if proc.returncode == 0:
                break
            detail = (proc.stderr or "").strip().splitlines()
            failure = detail[0][:200] if detail else f"exit {proc.returncode}"
        if attempt < REGISTRY_RETRY_ATTEMPTS:
            log_warn(
                f"skopeo list-tags failed for {registry}/{repository} "
                f"(attempt {attempt}/{REGISTRY_RETRY_ATTEMPTS}): {failure}; "
                f"retrying in {REGISTRY_RETRY_DELAY_SECONDS:g}s"
            )
            time.sleep(REGISTRY_RETRY_DELAY_SECONDS)
    if proc is None or proc.returncode != 0:
        # A failed list-tags must not read as "no tags": it caches empty so
        # the fallback lookup reports no fallback, but the transient cause
        # is logged above (retry shape matches kfuxRelease.sh, RHIDP-13856).
        log_warn(f"skopeo list-tags failed for {registry}/{repository}: {failure}")
        _SKOPEO_TAG_CACHE[key] = []
        return []

    try:
        payload = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError as exc:
        log_warn(f"skopeo list-tags returned invalid JSON for {registry}/{repository}: {exc}")
        _SKOPEO_TAG_CACHE[key] = []
        return []

    version_tags = _version_tags(registry, payload.get("Tags") or [])
    _SKOPEO_TAG_CACHE[key] = version_tags
    return version_tags


def list_tags_with_prefix(registry: str, repository: str, prefix: str, auth, headers: dict) -> list[str]:
    """List version tags with ``prefix``, sorted ascending.

    One ``skopeo list-tags`` call per image returns every tag. This keeps only
    release tags (``x.y.z--a.b.c``, the ``x.y--a.b.c`` alias, or
    ``bs_x.y.z__a.b.c`` on ghcr) and then those that start with ``prefix``.
    Digest, attestation, SBOM, and git-SHA tags are dropped before the sort.
    The alias lookup reads the cached payload and does not call skopeo again.

    ``auth`` and ``headers`` are accepted for callers. Skopeo uses
    ``REGISTRY_AUTH_FILE`` when that variable is set.

    Returns:
        Tags sorted in ascending version order. The last element is the
        latest version. Empty list if no matching tags are found.
    """
    del auth, headers
    matched = [tag for tag in _skopeo_version_tags(registry, repository) if tag.startswith(prefix)]

    def version_key(tag: str):
        suffix = tag[len(prefix):]
        parts = []
        for part in suffix.split('.'):
            try:
                parts.append((0, int(part)))
            except ValueError:
                parts.append((1, part))
        return parts

    return sorted(matched, key=version_key)


def resolve_fallback_tag(registry_reference: str) -> dict | None:
    """Find the latest published tag sharing the same version prefix when the exact tag doesn't exist.

    Constructs a prefix by splitting the tag on the registry-appropriate
    separator (``"__"`` for ghcr.io, ``"--"`` for quay.io/rhdh) and keeping
    everything up to and including the separator. Then queries the registry
    for all tags with that prefix and returns the highest version.

    For quay.io/rhdh tags using the ``"--"`` separator, if the original
    three-part RHDH version prefix (e.g., ``1.10.2--``) has no tags, the
    patch version is stripped and a two-part prefix (``1.10--``) is tried.
    This is because downstream builds are not repeated for each RHDH patch
    release if the plugin hasn't changed — a build done during ``1.10.0``
    produces both ``1.10.0--1.5.4`` and ``1.10--1.5.4`` tags, and the
    ``1.10--`` tag remains valid for ``1.10.1``, ``1.10.2``, etc.

    If the exact plugin version suffix is found under the alias prefix,
    it is flagged as an alias match rather than a version fallback.
    If the alias prefix has tags but not the exact plugin version,
    ``None`` is returned — a new build with the original prefix is needed,
    not a fallback to an older version under a different prefix.

    Args:
        registry_reference: Full image reference with the requested tag, e.g.
            ``"quay.io/rhdh/plugin:1.11--1.6.0"`` or
            ``"ghcr.io/org/repo/plugin:bs_1.45.3__2.18.0"``.

    Returns:
        A dict on success, or ``None`` if no tags match the prefix, if the
        reference cannot be parsed, or if the best matching tag equals the
        originally requested tag (no fallback needed).

        The returned dict contains::

            {
                'reference': str,  # full registry reference with resolved tag
                'alias': bool,     # True if resolved via the x.y-- alias
                                   # (same plugin version), False if the
                                   # plugin version itself is different
            }

    Example:
        Alias resolution (``1.10.2--1.5.4`` requested, ``1.10--1.5.4`` exists)::

            >>> resolve_fallback_tag("quay.io/rhdh/plugin:1.10.2--1.5.4")
            {'reference': 'quay.io/rhdh/plugin:1.10--1.5.4', 'alias': True}

        Version fallback (``1.11--1.6.0`` requested, ``1.11--1.5.4`` is latest)::

            >>> resolve_fallback_tag("quay.io/rhdh/plugin:1.11--1.6.0")
            {'reference': 'quay.io/rhdh/plugin:1.11--1.5.4', 'alias': False}

        No tags at all for the prefix::

            >>> resolve_fallback_tag("quay.io/rhdh/plugin:1.12--1.5.4")
            None
    """
    parsed = parse_registry_reference(registry_reference)
    if not parsed:
        return None

    registry, repository, tag = parsed

    # Detect prefix: ghcr.io uses "__", others use "--"
    separator = "__" if registry == "ghcr.io" else "--"
    if separator not in tag:
        return None
    prefix = tag.rsplit(separator, 1)[0] + separator
    requested_suffix = tag.rsplit(separator, 1)[1]

    auth, extra_headers = get_registry_auth(registry, repository)
    headers = {'Accept': 'application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json'}
    headers.update(extra_headers)

    tags = list_tags_with_prefix(registry, repository, prefix, auth, headers)

    used_alias = False

    if not tags and separator == "--":
        prefix_version = prefix[:-len(separator)]
        m = THREE_PART_PREFIX_RE.match(prefix_version)
        if m:
            alias_prefix = m.group(1) + separator
            tags = list_tags_with_prefix(registry, repository, alias_prefix, auth, headers)
            if not tags:
                return None
            prefix = alias_prefix
            used_alias = True
        else:
            return None
    elif not tags:
        return None

    best_tag = tags[-1]
    if best_tag == tag:
        return None

    original_ref_base = registry_reference.rsplit(':', 1)[0]

    if used_alias:
        exact_alias_tag = prefix + requested_suffix
        if exact_alias_tag in tags:
            return {
                'reference': f"{original_ref_base}:{exact_alias_tag}",
                'alias': True,
            }
        # Alias prefix has tags but not the exact plugin version —
        # a new build is needed, not a fallback under a different prefix.
        return None

    return {
        'reference': f"{original_ref_base}:{best_tag}",
        'alias': False,
    }


def _registry_get_with_retry(
    url: str, registry_reference: str, headers: dict, auth: tuple | None
) -> requests.Response | None:
    """GET a registry URL with the shared transient-failure retry.

    Returns the response for 200 and for definitive 4xx (the caller decides
    what a miss means). Raises ``RegistryUnreachable`` when every retry failed
    transitively, so callers keep last-known state instead of recording a
    false "Image not found in registry" (RHIDP-18206). Used for both the
    manifest GET and the config-blob GET: a blob fetch that slips through as
    ``None`` metadata would strip a known-good digest the same way.
    """
    last_error = "no attempt made"
    for attempt in range(1, REGISTRY_RETRY_ATTEMPTS + 1):
        try:
            response = requests.get(url, headers=headers, auth=auth, timeout=30)
        except requests.exceptions.RequestException as exc:
            last_error = str(exc)
        else:
            if response.status_code == 200 or not is_retryable_status(response.status_code):
                return response
            last_error = f"HTTP {response.status_code}"
        if attempt < REGISTRY_RETRY_ATTEMPTS:
            log_warn(
                f"Transient error fetching {registry_reference} "
                f"(attempt {attempt}/{REGISTRY_RETRY_ATTEMPTS}): {last_error}; "
                f"retrying in {REGISTRY_RETRY_DELAY_SECONDS:g}s"
            )
            time.sleep(REGISTRY_RETRY_DELAY_SECONDS)
    raise RegistryUnreachable(
        f"could not fetch {registry_reference} after {REGISTRY_RETRY_ATTEMPTS} attempts ({last_error})"
    )


def _manifest_metadata(digest: str, manifest: dict, log_ref: str, blob_fetch) -> dict:
    """Shared manifest → metadata extraction for the quay and r.a.r.c paths.

    Builds the metadata dict from a manifest body: the digest, OCI manifest
    annotations (``io.backstage.dynamic-packages``), and — via ``blob_fetch`` —
    ``build-date``/``vcs-ref`` labels and ``upstream``/``midstream`` env vars.
    ``blob_fetch(config_digest)`` returns the (possibly 4xx) config-blob
    response, retrying transient failures per caller. ``log_ref`` names the
    artifact in warnings.
    """
    metadata = {'digest': digest}

    manifest_annotations = manifest.get('annotations', {})
    dynamic_packages = manifest_annotations.get(DYNAMIC_PACKAGES_ANNOTATION)
    # Kept even when empty: dropping it here is what made an artifact that ships
    # nothing indistinguishable downstream from one that never declared anything.
    if dynamic_packages is not None:
        metadata[DYNAMIC_PACKAGES_ANNOTATION] = dynamic_packages

    # An artifact that ships no dynamic packages installs as a no-op, and the
    # absence only surfaces much later. Report it here, where it is still named.
    packages = decode_dynamic_packages(dynamic_packages)
    if packages is None:
        log_warn(
            f"{log_ref} has a malformed {DYNAMIC_PACKAGES_ANNOTATION} "
            "annotation: it is not base64-encoded JSON, so the packages it ships "
            "cannot be determined"
        )
    elif not packages and DYNAMIC_PACKAGES_ANNOTATION in manifest_annotations:
        log_warn(
            f"{log_ref} declares an empty {DYNAMIC_PACKAGES_ANNOTATION} "
            "annotation: the artifact ships no dynamic packages and installing it "
            "is a no-op"
        )

    config_digest = None
    if 'config' in manifest and 'digest' in manifest['config']:
        config_digest = manifest['config']['digest']

    if config_digest:
        blob_response = blob_fetch(config_digest)

        if blob_response.status_code == 200:
            config = blob_response.json()
            config_data = config.get('config', {})

            labels = config_data.get('Labels', {})
            if 'build-date' in labels:
                metadata['build-date'] = labels['build-date']
            if 'vcs-ref' in labels:
                metadata['vcs-ref'] = labels['vcs-ref']

            env_vars = config_data.get('Env', [])
            for env_var in env_vars:
                if env_var.startswith('UPSTREAM_REPO='):
                    metadata['upstream'] = env_var.split('=', 1)[1]
                elif env_var.startswith('MIDSTREAM_REPO='):
                    metadata['midstream'] = env_var.split('=', 1)[1]

    return metadata


def _fetch_rhec_metadata(registry_reference: str) -> dict | None:
    """Fetch plugin metadata from registry.access.redhat.com directly (--rhec resolution mode).

    quay tags are mutable: a Konflux rebuild re-pushing a tag after its last
    r.a.r.c promotion leaves the quay-pinned digest absent from r.a.r.c, so
    under --rhec output the digest must be resolved from r.a.r.c itself. Resolves
    ``<base_tag>`` (or the newest ``<base_tag>-<epoch>`` timestamp tag), picks
    the amd64 child manifest, and reads its config labels. Returns ``None``
    when the plugin has not been published to r.a.r.c; raises
    ``RegistryUnreachable`` on transient failures.
    """
    if registry_reference.startswith(RHEC_RHDH_PREFIX):
        repo_and_tag = registry_reference[len(RHEC_DOMAIN) + 1:]
    else:
        # keep the rhdh/ namespace: r.a.r.c paths are /v2/rhdh/<repo>/...
        repo_and_tag = registry_reference[len("quay.io/"):]
    repository, _, tag = repo_and_tag.rpartition(':')

    resolved = _rhec_resolve_index(repository, rhec_base_tag(tag), registry_reference)
    if resolved is None:
        log_warn(
            f"{registry_reference} is not published to {RHEC_DOMAIN}: "
            f"no tag for {rhec_base_tag(tag)}; promote the plugin before generating a --rhec index"
        )
        return None
    index, rhec_tag, top_digest = resolved

    manifests = index.get('manifests') or []
    child = next(
        (m for m in manifests if (m.get('platform') or {}).get('architecture') == 'amd64'),
        None,
    )
    if child is None and manifests:
        child = manifests[0]

    manifest_accept = 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'

    if child is None:
        # Single-manifest response (no index): the body already is the manifest.
        manifest_response = _rhec_get(
            f"/v2/{repository}/manifests/{rhec_tag}", manifest_accept, registry_reference
        )
        if manifest_response.status_code != 200:
            return None
        digest = top_digest or 'sha256:' + hashlib.sha256(manifest_response.content).hexdigest()
        manifest = manifest_response.json()
    else:
        child_digest = child['digest']
        manifest_response = _rhec_get(
            f"/v2/{repository}/manifests/{child_digest}", manifest_accept, registry_reference
        )
        if manifest_response.status_code != 200:
            return None
        digest = child_digest
        manifest = manifest_response.json()

    def blob_fetch(config_digest):
        return _registry_get_with_retry(
            f"https://{RHEC_DOMAIN}/v2/{repository}/blobs/{config_digest}",
            registry_reference,
            {'Accept': manifest_accept},
            None,
        )

    return _manifest_metadata(digest, manifest, registry_reference, blob_fetch)


def _fetch_image_metadata(registry_reference: str) -> dict[str, str] | None:
    """Fetch container image metadata via Docker Registry HTTP API v2.

    Retrieves the image manifest to obtain the digest, then fetches the config
    blob to extract build labels and environment variables. References targeting
    registry.access.redhat.com are transparently swapped to quay.io/rhdh for
    querying, since r.a.r.c requires authentication that may not be available.

    Args:
        registry_reference: Full image reference, e.g.
            ``"ghcr.io/org/repo/plugin:bs_1.45.3__1.2.0"`` or
            ``"quay.io/rhdh/plugin:1.11--1.5.4"``.

    Returns:
        A dict of metadata fields on success, or ``None`` on any failure
        (timeout, HTTP error, invalid reference). The returned dict looks like::

            {
                'digest': 'sha256:a1b2c3d4...',
                'build-date': '2025-05-01',
                'vcs-ref': 'abc123def456',
                'upstream': 'https://github.com/org/upstream-repo',
                'midstream': 'https://github.com/org/midstream-repo',
            }

        Not all fields are guaranteed to be present; only ``'digest'`` is
        always included on success. Labels (``build-date``, ``vcs-ref``) and
        env vars (``upstream``, ``midstream``) depend on how the image was
        built.

    Example:
        >>> _fetch_image_metadata("ghcr.io/org/repo/plugin:bs_1.45.3__1.2.0")
        {'digest': 'sha256:a1b2c3...', 'build-date': '2025-05-01', 'vcs-ref': 'abc123'}

        >>> _fetch_image_metadata("quay.io/rhdh/plugin:nonexistent-tag")
        None
    """
    try:
        # Under --rhec (registry.access.redhat.com output), resolve quay.io/rhdh refs against r.a.r.c itself:
        # quay tags are mutable and can drift past the last r.a.r.c promotion.
        # Digest-pinned refs are content-addressed, so the generic path is fine.
        if (
            is_downstream_rhec()
            and '@' not in registry_reference
            and ':' in registry_reference
            and registry_reference.startswith((QUAY_RHDH_PREFIX, RHEC_RHDH_PREFIX))
        ):
            return _fetch_rhec_metadata(registry_reference)

        # Swap r.a.r.c → quay.io for queries as r.a.r.c is not always accessible without authentication
        query_ref = get_query_registry_reference(registry_reference)

        # Parse the registry reference: registry.io/repo/image:tag
        parts = query_ref.split('/', 1)
        if len(parts) < 2:
            log_error(f"Invalid registry reference format: {query_ref}")
            return None

        registry = parts[0]
        image_and_tag = parts[1]

        # Split image from tag/digest
        if '@' in image_and_tag:
            name_part, tag = image_and_tag.split('@', 1)
            if ':' in name_part:
                repository = name_part.rsplit(':', 1)[0]
            else:
                repository = name_part
        elif ':' in image_and_tag:
            repository, tag = image_and_tag.rsplit(':', 1)
        else:
            repository = image_and_tag
            tag = 'latest'

        auth, extra_headers = get_registry_auth(registry, repository)

        headers = {
            'Accept': 'application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json'
        }
        headers.update(extra_headers)

        # Get manifest to obtain digest. A 404 means the tag is missing; a
        # network failure or 429/5xx is transient and retried — after the
        # retries it raises RegistryUnreachable so callers keep last-known
        # state instead of recording a false "Image not found in registry"
        # (RHIDP-18206: quay redirected the manifest GET to S3 and the runner
        # could not resolve the S3 hostname for a minute).
        manifest_url = f"https://{registry}/v2/{repository}/manifests/{tag}"
        manifest_response = _registry_get_with_retry(manifest_url, registry_reference, headers, auth)
        if manifest_response.status_code != 200:
            # 404 (and other 4xx): the tag is not in the registry.
            return None

        # Get digest from Docker-Content-Digest header
        digest = manifest_response.headers.get('Docker-Content-Digest')
        if not digest:
            digest = 'sha256:' + hashlib.sha256(manifest_response.content).hexdigest()

        manifest = manifest_response.json()

        def quay_blob_fetch(config_digest):
            # Same retry and classification as the manifest GET: a transient
            # blob failure must raise (and keep last-known state), while a
            # definitive miss only skips the labels.
            blob_url = f"https://{registry}/v2/{repository}/blobs/{config_digest}"
            return _registry_get_with_retry(blob_url, registry_reference, headers, auth)

        return _manifest_metadata(
            digest, manifest, registry_reference, quay_blob_fetch
        )

    except RegistryUnreachable:
        raise
    except requests.exceptions.Timeout:
        log_warn(f"Timeout getting metadata for {registry_reference}")
        return None
    except requests.exceptions.RequestException as e:
        log_warn(f"Error getting metadata for {registry_reference}: {e}")
        return None
    except Exception as e:
        log_warn(f"Unexpected error getting metadata for {registry_reference}: {e}")
        return None


def get_image_metadata(registry_reference: str) -> dict | None:
    """Fetch container image metadata, with automatic fallback to the latest published tag.

    Wraps ``_fetch_image_metadata`` with a multi-step strategy: first tries the
    exact tag, and if that fails, calls ``resolve_fallback_tag`` to find a
    match via an RHDH version alias or the latest published tag with the
    same version prefix.

    Args:
        registry_reference: Full image reference, e.g.
            ``"quay.io/rhdh/plugin:1.11--1.6.0"``.

    Returns:
        A metadata dict on success, or ``None`` if the tag does not exist even
        after fallback. Raises ``RegistryUnreachable`` when the registry could
        not be reached, so callers can keep last-known state.

        On a **direct hit** (exact tag exists), the dict contains only the
        fields from ``_fetch_image_metadata``::

            {'digest': 'sha256:...', 'build-date': '2025-05-01', ...}

        On an **alias hit** (RHDH version prefix adjusted, same plugin
        version), the dict includes the resolved reference but no
        fallback flag::

            {
                'digest': 'sha256:...',
                'registryReference': 'quay.io/rhdh/plugin:1.10--1.5.4',
            }

        On a **fallback hit** (exact tag missing, older tag used), the dict
        includes three extra fields::

            {
                'digest': 'sha256:...',
                'registryReference': 'quay.io/rhdh/plugin:1.11--1.5.4',
                'fallback': True,
                'requestedTag': '1.11--1.6.0',
            }

    Example:
        Direct hit (tag ``1.11--1.5.4`` exists)::

            >>> get_image_metadata("quay.io/rhdh/plugin:1.11--1.5.4")
            {'digest': 'sha256:a1b2c3...', 'build-date': '2025-05-01'}

        Alias hit (tag ``1.10.2--1.5.4`` missing, ``1.10--1.5.4`` used)::

            >>> get_image_metadata("quay.io/rhdh/plugin:1.10.2--1.5.4")
            {'digest': 'sha256:a1b2c3...', 'registryReference': 'quay.io/rhdh/plugin:1.10--1.5.4'}

        Fallback hit (tag ``1.11--1.6.0`` missing, ``1.11--1.5.4`` used)::

            >>> get_image_metadata("quay.io/rhdh/plugin:1.11--1.6.0")
            {'digest': 'sha256:a1b2c3...', 'registryReference': 'quay.io/rhdh/plugin:1.11--1.5.4',
             'fallback': True, 'requestedTag': '1.11--1.6.0'}
    """
    metadata = _fetch_image_metadata(registry_reference)
    if metadata is not None:
        return metadata

    original_tag = registry_reference.rsplit(':', 1)[-1] if ':' in registry_reference else ""

    resolve_result = resolve_fallback_tag(registry_reference)
    if resolve_result is None:
        log_warn(f"Requested tag {Colors.YELLOW}{original_tag}{Colors.NORM} not found, no fallback available")
        return None

    resolved_ref = resolve_result['reference']
    resolved_tag = resolved_ref.rsplit(':', 1)[-1] if ':' in resolved_ref else ""
    is_alias = resolve_result['alias']

    if is_alias:
        log_info(
            f"[ALIAS] RHDH version alias: {Colors.YELLOW}{original_tag}{Colors.NORM}"
            f" -> {Colors.GREEN}{resolved_tag}{Colors.NORM}"
        )
    else:
        log_warn(
            f"[FALLBACK] requested tag {Colors.YELLOW}{original_tag}{Colors.NORM} but tag not found,"
            f" using latest published tag {Colors.GREEN}{resolved_tag}{Colors.NORM} instead"
        )

    metadata = _fetch_image_metadata(resolved_ref)
    if metadata is None:
        return None

    metadata['registryReference'] = resolved_ref

    if not is_alias:
        metadata['fallback'] = True
        metadata['requestedTag'] = original_tag

    return metadata


def collect_fallback_entries(plugin_builds_dir: Path) -> list[tuple[str, str, str, str]]:
    """Scan ``plugin_builds`` JSON for entries that used a fallback tag.

    Returns:
        Sorted list of
        ``(container_name, have_tag, requested_tag, workspace)``
        tuples (e.g. ``('backstage-community-plugin-topology', '1.11--1.5.4',
        '1.11--1.6.0', 'topology')``). ``workspace`` is the ``plugin_builds``
        subdirectory name (used for ``sync-midstream.sh --force-clone``).
    """
    fallbacks: list[tuple[str, str, str, str]] = []
    if not plugin_builds_dir.exists():
        return fallbacks

    for json_file in sorted(plugin_builds_dir.glob("*/*.json")):
        try:
            with open(json_file, 'r', encoding='utf-8') as f:
                data = json.load(f)
        except (OSError, json.JSONDecodeError):
            continue

        workspace = json_file.parent.name
        for plugin_name, plugin_data in data.items():
            if not isinstance(plugin_data, dict) or not plugin_data.get('fallback'):
                continue
            ref = plugin_data.get('registryReference', '')
            have_tag = ref.rsplit(':', 1)[-1] if isinstance(ref, str) and ':' in ref else ''
            want_tag = plugin_data.get('requestedTag', '') or ''
            fallbacks.append((plugin_name, have_tag, want_tag, workspace))

    return sorted(fallbacks, key=lambda t: t[0])


def _in_midstream_repo(start: Path | None = None) -> bool:
    """Return True when cwd (or ``start``) looks like rhdh-plugin-catalog midstream."""
    root = start or Path.cwd()
    return (root / "build" / "ci" / "sync-midstream.sh").is_file()


def rhdh_git_branch_for_midstream(midstream_branch: str) -> str:
    """Map a midstream catalog branch to the matching ``redhat-developer/rhdh`` git branch.

    - ``main`` (next) → ``main``
    - ``release-2.1`` → ``release-2.1`` (catalog release branches share the rhdh name)
    - ``rhdh-1.10-rhel-9`` → ``release-1.10``
    """
    branch = (midstream_branch or "").strip()
    if branch in (DEFAULT_MIDSTREAM_BRANCH, ""):
        return DEFAULT_MIDSTREAM_BRANCH
    if re.fullmatch(r"release-[0-9]+(?:\.[0-9]+)+", branch):
        return branch
    match = re.fullmatch(r"rhdh-([0-9]+(?:\.[0-9]+)+)-rhel-9", branch)
    if match:
        return f"release-{match.group(1)}"
    return DEFAULT_MIDSTREAM_BRANCH


def current_midstream_branch() -> str:
    """Return the current git branch name, or ``main`` if unavailable."""
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--abbrev-ref", "HEAD"],
            capture_output=True,
            text=True,
            check=False,
            timeout=5,
        )
        if result.returncode == 0 and result.stdout.strip():
            return result.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return DEFAULT_MIDSTREAM_BRANCH


def fetch_rhdh_package_version(rhdh_branch: str | None = None) -> str | None:
    """Fetch ``.version`` from ``redhat-developer/rhdh`` ``package.json`` for the given branch.

    Defaults to the rhdh branch implied by the current midstream git branch.
    See https://raw.githubusercontent.com/redhat-developer/rhdh/main/package.json
    and release branches such as ``release-1.10``.
    """
    branch = rhdh_branch or rhdh_git_branch_for_midstream(current_midstream_branch())
    url = f"https://raw.githubusercontent.com/redhat-developer/rhdh/refs/heads/{branch}/package.json"
    try:
        response = requests.get(url, timeout=15)
        response.raise_for_status()
        version = response.json().get("version")
        if isinstance(version, str) and version.strip():
            return version.strip()
    except (OSError, requests.RequestException, ValueError, json.JSONDecodeError) as exc:
        log_debug(f"Could not fetch RHDH version from {url}: {exc}")
    return None


def requested_plugin_version(tag: str) -> str:
    """Plugin version is the suffix after ``--`` (Quay) or ``__`` (ghcr)."""
    if "--" in tag:
        return tag.rsplit("--", 1)[1]
    if "__" in tag:
        return tag.rsplit("__", 1)[1]
    return tag


def package_versions_in_workspace(repo_root: Path, workspace: str) -> set[str]:
    """Top-level ``version`` values under ``workspaces/<workspace>/``, skipping ``node_modules``."""
    root = repo_root / "workspaces" / workspace
    if not root.is_dir():
        return set()
    versions: set[str] = set()
    for package_json in root.rglob("package.json"):
        if "node_modules" in package_json.parts:
            continue
        try:
            data = json.loads(package_json.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        version = data.get("version") if isinstance(data, dict) else None
        if isinstance(version, str) and version.strip():
            versions.add(version.strip())
    return versions


def split_fallback_rebuild(
    fallbacks: list[tuple[str, str, str]] | list[tuple[str, str, str, str]],
    repo_root: Path,
) -> tuple[list[str], list[str], set[str]]:
    """Split fallbacks into packages ready to rebuild and workspaces that still need a sync.

    A package is ready when some ``package.json`` under its workspace already has the
    requested plugin version. A missing workspace tree is not ready: Konflux builds
    whatever ``package.json`` is there and would republish the older tag.

    Returns ``(ready_packages, manual_packages, stale_workspaces)``.
    """
    ready: list[str] = []
    manual: list[str] = []
    stale: set[str] = set()
    for entry in fallbacks:
        container, want_tag = entry[0], entry[2]
        workspace = str(entry[3]) if len(entry) >= 4 and entry[3] else ""
        want = requested_plugin_version(want_tag)
        if workspace and want in package_versions_in_workspace(repo_root, workspace):
            ready.append(container)
        else:
            manual.append(container)
            if workspace:
                stale.add(workspace)
    return ready, manual, stale


def print_fallback_rebuild_cta(
    fallbacks: list[tuple[str, str, str]] | list[tuple[str, str, str, str]],
    repo_root: Path | None = None,
) -> None:
    """Print a rebuild call-to-action for plugins that resolved to a fallback tag.

    Accepts 3-tuples ``(container, have, want)`` or 4-tuples with ``workspace``.

    Always lists the fallback containers. Midstream-only rebuild steps are printed
    only when ``_in_midstream_repo()`` is true. The sync step is limited to
    workspaces whose ``package.json`` does not already contain the requested
    plugin version; ``build/ci/update-index.sh`` runs ``updatePLRs.sh`` for the
    rest. Keep this split in step with ``trigger_ready_fallback_plrs`` there.
    """
    if not fallbacks:
        return

    print("\n========")
    log_warn(
        f"Fallback Tags: {Colors.YELLOW}{len(fallbacks)}{Colors.NORM} "
        f"plugin(s) using a published tag other than the one requested"
    )
    print(
        f"{Colors.YELLOW}ACTION REQUIRED:{Colors.NORM} Publish the requested tags "
        f"so the catalog can stop using fallbacks:\n"
        f"  (container, have_tag, requested_tag)"
    )
    for entry in fallbacks:
        container, have_tag, want_tag = entry[0], entry[1], entry[2]
        print(
            f"  - {Colors.YELLOW}{container}{Colors.NORM}: "
            f"have {Colors.YELLOW}{have_tag}{Colors.NORM}  →  "
            f"need {Colors.GREEN}{want_tag}{Colors.NORM}"
        )

    # Upstream overlays has neither sync-midstream nor build/ci/update-index.sh.
    if not _in_midstream_repo():
        print()
        return

    repo = repo_root or Path.cwd()
    ready, manual, stale_workspaces = split_fallback_rebuild(fallbacks, repo)
    if not manual:
        print(
            f"\n{Colors.GREEN}No midstream sync is required:{Colors.NORM} "
            f"workspace package.json already has the requested plugin versions.\n"
            f"update-index.sh runs the Konflux PipelineRun update for these packages.\n"
        )
        return

    # Prefer -v x.y.z --next on the next stream (matches updatePLRs.sh /
    # RELEASE_GUIDE). Catalog release branches (release-x.y, or older
    # rhdh-1.y-rhel-9) use plain -v x.y.z from that release's rhdh package.json.
    rhdh_branch = rhdh_git_branch_for_midstream(current_midstream_branch())
    version = fetch_rhdh_package_version(rhdh_branch) or "<version>"
    version_args = (
        f"-v {version} --next" if rhdh_branch == DEFAULT_MIDSTREAM_BRANCH else f"-v {version}"
    )
    # $ keeps a shorter container name from matching a longer sibling.
    package_filter = "|".join(f"{name}$" for name in manual)

    step = 1
    if stale_workspaces:
        ws_filter = "|".join(sorted(stale_workspaces))
        print(
            f"\n\n{Colors.YELLOW}{step}) Sync midstream sources first:{Colors.NORM}\n"
            f"   Metadata already requests newer tags, but Quay images are built "
            f"from midstream workspaces/ folders. package.json in these workspaces "
            f"does not yet have the requested version, so Konflux would re-publish "
            f"the old tag. Sync before updating, then run PLRs:\n\n"
            f"   ./build/ci/sync-midstream.sh --force-clone '{ws_filter}' --yes\n\n"
            f"   (Or: sync overlays into overlay-repo, then force-clone the "
            f"affected upstream workspace(s) listed above.)"
        )
        step += 1

    print(
        f"\n\n{Colors.YELLOW}{step}) Update Konflux PLRs, then run rebuilds:{Colors.NORM}\n"
        f"   .tekton/updatePLRs.sh --trigger \\\n"
        f"     -p '{package_filter}' \\\n"
        f"     {version_args}"
    )
    step += 1
    print(
        f"\n\n{Colors.YELLOW}{step}) Re-run the catalog index update:{Colors.NORM}\n"
        f"   ./build/ci/update-index.sh\n"
    )
    if ready:
        print(
            f"\n{Colors.GREEN}These packages already have the requested version "
            f"in the workspace, so update-index.sh updates their PipelineRuns "
            f"without a sync:{Colors.NORM}\n"
            f"  {'|'.join(ready)}\n"
        )
    else:
        print()


PLUGIN_BUILD_KEY_ORDER = (
    "workspacePath",
    "registryReference",
    "fallback",
    "requestedTag",
    "digest",
    "build-date",
    "upstream",
    "midstream",
    "vcs-ref",
)

ORPHAN_IMAGE_FIELDS = (
    "digest",
    "build-date",
    "vcs-ref",
    "upstream",
    "midstream",
    DYNAMIC_PACKAGES_ANNOTATION,
    "fallback",
    "requestedTag",
)


def _registry_tag_separator(registry_reference: str) -> str:
    return "__" if "ghcr.io" in registry_reference else "--"


def _version_from_registry_tag(registry_reference: str) -> str | None:
    """Extract the plugin version suffix from a registry tag (``bs_x__ver`` / ``x.y--ver``)."""
    if ":" not in registry_reference:
        return None
    tag_str = registry_reference.rsplit(":", 1)[-1]
    sep = _registry_tag_separator(registry_reference)
    if sep not in tag_str:
        return None
    return tag_str.rsplit(sep, 1)[-1]


def _order_plugin_builds_data(data: dict) -> dict:
    """Stable key order for plugin_builds JSON entries."""
    ordered_data = {}
    for plugin_name, plugin_data in data.items():
        ordered_plugin = {key: plugin_data[key] for key in PLUGIN_BUILD_KEY_ORDER if key in plugin_data}
        for key, value in plugin_data.items():
            if key not in ordered_plugin:
                ordered_plugin[key] = value
        ordered_data[plugin_name] = ordered_plugin
    return ordered_data


def _strip_orphan_image_fields(plugin_data: dict) -> bool:
    """Remove image-derived fields when registryReference is absent. Returns True if changed."""
    modified = False
    for field in ORPHAN_IMAGE_FIELDS:
        if field in plugin_data:
            del plugin_data[field]
            modified = True
    return modified


def _merge_fetched_metadata(
    plugin_data: dict,
    metadata: dict,
    plugin_name: str,
    workspace: str,
    fallbacks: list[tuple[str, str, str, str]],
) -> tuple[bool, str]:
    """Apply registry metadata onto one plugin_builds entry.

    Returns ``(modified, registry_reference)``.
    """
    modified = False
    registry_reference = metadata.get("registryReference", plugin_data.get("registryReference", ""))

    if metadata.get("fallback"):
        have_tag = registry_reference.rsplit(":", 1)[-1] if ":" in registry_reference else ""
        want_tag = metadata.get("requestedTag", "")
        fallbacks.append((plugin_name, have_tag, want_tag, workspace))

    for key, value in metadata.items():
        if plugin_data.get(key) != value:
            plugin_data[key] = value
            modified = True

    if "fallback" not in metadata:
        for stale_key in ("fallback", "requestedTag"):
            if stale_key in plugin_data:
                del plugin_data[stale_key]
                modified = True

    output_ref = get_output_registry_reference(registry_reference)
    if output_ref != registry_reference:
        log_debug(f"registry_reference switched to: {output_ref}")
        plugin_data["registryReference"] = output_ref
        registry_reference = output_ref

    return modified, registry_reference


def _record_image_metadata_report(
    report: BuildReport, data: dict, unreachable: set[str] | frozenset[str] = frozenset()
) -> None:
    """Mark image-metadata-fetch pass stages and keep bootstrap oci_ref in sync.

    Plugins in ``unreachable`` keep the fail stage the enrich loop recorded:
    they still carry a digest (kept as last-known state), and setting a pass
    here would overwrite "Registry unreachable" with a green stage.
    """
    for pname, pdata in data.items():
        if pname in unreachable:
            continue
        digest = pdata.get("digest", "")
        if not digest:
            continue
        stage_kwargs: dict = {"digest": digest}
        # The fetch succeeded, so the stage stays a pass — but an artifact that ships
        # no readable package list installs as a no-op, and a green stage with no
        # detail says the opposite.
        if DYNAMIC_PACKAGES_ANNOTATION in pdata:
            packages = decode_dynamic_packages(pdata[DYNAMIC_PACKAGES_ANNOTATION])
            if packages is None:
                stage_kwargs["dynamicPackagesUnreadable"] = True
            elif not packages:
                stage_kwargs["dynamicPackages"] = 0
        if pdata.get("fallback"):
            resolved_ref = pdata.get("registryReference", "")
            ref_tag = resolved_ref.rsplit(":", 1)[-1]
            stage_kwargs["fallback"] = True
            stage_kwargs["requestedTag"] = pdata.get("requestedTag", "")
            stage_kwargs["resolvedTag"] = ref_tag
            resolved_version = _version_from_registry_tag(resolved_ref)
            if resolved_version:
                report.add_plugin(pname, version=resolved_version)
        annotation = pdata.get(DYNAMIC_PACKAGES_ANNOTATION)
        if not annotation:
            stage_kwargs["missing_dynamic_packages_annotation"] = True
        report.set_stage(pname, "image-metadata-fetch", "pass", **stage_kwargs)
        resolved_ref = pdata.get("registryReference", "")
        if resolved_ref:
            bootstrap_stage = report.get_stage(pname, "bootstrap")
            if bootstrap_stage:
                bootstrap_stage["oci_ref"] = resolved_ref


def _find_package_metadata_file(metadata_dir: Path, plugin_name: str) -> Path | None:
    """Locate the Package YAML whose artifact/stem matches ``plugin_name``."""
    for path in metadata_dir.glob("*.yaml"):
        try:
            with open(path, "r", encoding="utf-8") as fp:
                meta = yaml.safe_load(fp)
            spec = (meta or {}).get("spec") or {}
            pkg = spec.get("packageName") or ""
            da = spec.get("dynamicArtifact") or ""
            log_debug(f"pkg: {pkg}; f.stem: {path.stem}; plugin_name: {plugin_name}")
            image_in_artifact = ("/" + plugin_name + ":" in da or "/" + plugin_name + "@" in da)
            stem_matches = (
                path.stem.replace("redhat-backstage-plugin-", "red-hat-developer-hub-backstage-plugin-")
                == plugin_name
            )
            if image_in_artifact or stem_matches or path.stem == plugin_name:
                return path
        except Exception:
            continue
    return None


def _rewrite_dynamic_artifact_lines(
    content: str,
    new_oci: str,
    registry_reference_tag: str,
    build_date: str | None,
    fallback_version: str | None,
) -> str:
    """Rewrite Package YAML lines for dynamicArtifact (and fallback version)."""
    lines = content.splitlines()
    out: list[str] = []
    tag_parts = registry_reference_tag.split(":")
    tag = tag_parts[1] if len(tag_parts) > 1 else ""
    for line in lines:
        stripped = line.lstrip()
        is_artifact = stripped.startswith("dynamicArtifact:") and (
            "oci://" in line or "quay.io" in line or "registry.access" in line or "ghcr.io" in line
        )
        if is_artifact:
            indent = line[: len(line) - len(stripped)]
            while out and out[-1].lstrip().startswith("# Tag:"):
                out.pop()
            if build_date:
                out.append(f"{indent}# Tag: {tag}, Build date: {build_date}")
            else:
                out.append(f"{indent}# Tag: {tag}")
            out.append(f'{indent}dynamicArtifact: "{new_oci}"')
        elif fallback_version and stripped.startswith("version:"):
            indent = line[: len(line) - len(stripped)]
            out.append(f"{indent}version: {fallback_version}")
        else:
            out.append(line)
    return "\n".join(out) + "\n"


def _digest_registry_reference(registry_reference_tag: str, digest: str | None) -> str:
    """Build the output registry reference, pinning digest when present."""
    registry_reference_digest = registry_reference_tag
    if digest:
        ref_base = (
            registry_reference_tag.split("@")[0]
            if "@" in registry_reference_tag
            else registry_reference_tag.rsplit(":", 1)[0]
        )
        registry_reference_digest = f"{ref_base}@{digest}"
    return get_output_registry_reference(registry_reference_digest)


def _sync_one_overlay_metadata(
    metadata_file: Path,
    plugin_data: dict,
    registry_reference_tag: str,
    registry_reference_digest: str,
) -> bool:
    """Update one Package YAML dynamicArtifact. Returns True if the file changed."""
    with open(metadata_file, "r", encoding="utf-8") as handle:
        content = handle.read()
    try:
        meta = yaml.safe_load(content)
        da = ((meta or {}).get("spec") or {}).get("dynamicArtifact") or ""
    except Exception:
        da = ""
    if not da.startswith("oci://"):
        return False

    # Keep the !plugin-path selector: it picks the plugin inside the image.
    plugin_path = da.partition("!")[2]
    selector = f"!{plugin_path}" if plugin_path else ""
    new_oci = f"oci://{registry_reference_digest}{selector}"
    fallback_version = None
    if plugin_data.get("fallback"):
        fallback_version = _version_from_registry_tag(registry_reference_tag)

    new_content = _rewrite_dynamic_artifact_lines(
        content,
        new_oci,
        registry_reference_tag,
        plugin_data.get("build-date"),
        fallback_version,
    )
    if new_content == content:
        return False

    with open(metadata_file, "w", encoding="utf-8") as handle:
        handle.write(new_content)
    log_debug(f"Set 'dynamicArtifact: oci://{registry_reference_digest}'")
    log_debug(f" in {metadata_file}")
    return True


def _sync_overlay_metadata_dir(
    metadata_dir: Path,
    data: dict,
    progress_label: str,
) -> int:
    """Sync Package YAMLs under ``metadata_dir`` from enriched plugin_builds data."""
    if not metadata_dir.exists():
        return 0

    changes = 0
    for plugin_name, plugin_data in data.items():
        registry_reference_tag = plugin_data.get("registryReference", "")
        if not registry_reference_tag:
            continue
        registry_reference_digest = _digest_registry_reference(
            registry_reference_tag, plugin_data.get("digest")
        )
        metadata_file = _find_package_metadata_file(metadata_dir, plugin_name)
        if metadata_file is None:
            continue
        if _sync_one_overlay_metadata(
            metadata_file, plugin_data, registry_reference_tag, registry_reference_digest
        ):
            changes += 1
            print(
                f"{progress_label}   >> https://{Colors.GREEN}"
                f"{registry_reference_digest.replace('@', ' @')}"
                f"{Colors.NORM}\n"
            )
    return changes


def _enrich_plugins_in_build_file(
    data: dict,
    workspace: str,
    report: BuildReport | None,
    missing_refs: list[str],
    fallbacks: list[tuple[str, str, str, str]],
) -> tuple[bool, int, str]:
    """Fetch/apply registry metadata for every plugin in one build JSON.

    Returns ``(modified, fallback_count, last_registry_reference, unreachable)``;
    ``unreachable`` names the plugins whose fetch failed on network so their
    report stage is not overwritten with a pass.
    """
    modified = False
    fallback_count = 0
    last_registry_reference = ""
    unreachable: set[str] = set()

    for plugin_name, plugin_data in data.items():
        registry_reference = plugin_data.get("registryReference")
        if not registry_reference:
            if _strip_orphan_image_fields(plugin_data):
                modified = True
            continue

        log_debug(f"\nFetching metadata for {registry_reference}")
        try:
            metadata = get_image_metadata(registry_reference)
        except RegistryUnreachable as exc:
            # The registry could not be reached; the reference is not known to
            # be missing. Keep the last-known fields (digest included) so the
            # index does not cascade into not-digest-pinned / unresolved-image
            # findings and an unnecessary plugin rebuild (RHIDP-18206).
            log_warn(f"{registry_reference}: {exc}; keeping the last known metadata")
            unreachable.add(plugin_name)
            if report:
                report.set_stage(
                    plugin_name,
                    "image-metadata-fetch",
                    "fail",
                    reason=f"Registry unreachable: {registry_reference}",
                )
            continue
        if not metadata:
            print(" ")
            missing_refs.append(registry_reference)
            log_warn(
                f"[{Colors.YELLOW}{len(missing_refs)}{Colors.NORM}] "
                f"Could not find metadata for https://{Colors.YELLOW}{registry_reference}{Colors.NORM} !"
            )
            print(" ")
            if report:
                report.set_stage(
                    plugin_name,
                    "image-metadata-fetch",
                    "fail",
                    reason=f"Image not found in registry: {registry_reference}",
                )
            if _strip_orphan_image_fields(plugin_data):
                modified = True
            continue

        before_fallbacks = len(fallbacks)
        plugin_modified, registry_reference = _merge_fetched_metadata(
            plugin_data, metadata, plugin_name, workspace, fallbacks
        )
        if len(fallbacks) > before_fallbacks:
            fallback_count += 1
        if plugin_modified:
            modified = True
        last_registry_reference = registry_reference

    return modified, fallback_count, last_registry_reference, unreachable


def _process_one_plugin_build_file(
    json_file: Path,
    plugin_builds_dir: Path,
    overlays_dir: Path,
    report: BuildReport | None,
    progress_label: str,
    missing_refs: list[str],
    fallbacks: list[tuple[str, str, str, str]],
) -> tuple[int, int, int]:
    """Process a single plugin_builds JSON file.

    Returns ``(updated_count_delta, overlays_metadata_changes, fallback_count)``.
    """
    relative_path = json_file.relative_to(plugin_builds_dir)
    workspace = json_file.parent.name

    with open(json_file, "r", encoding="utf-8") as handle:
        data = json.load(handle)

    modified, fallback_count, last_registry_reference, unreachable = _enrich_plugins_in_build_file(
        data, workspace, report, missing_refs, fallbacks
    )

    updated_count = 0
    if modified:
        with open(json_file, "w", encoding="utf-8") as handle:
            json.dump(_order_plugin_builds_data(data), handle, indent=2)
            handle.write("\n")
        updated_count = 1
        print(
            f" >> https://{Colors.GREEN}"
            f"{get_query_registry_reference(last_registry_reference)}"
            f"{Colors.NORM}"
        )

    # Metadata YAML is restored from backup each update-index run; sync every time
    # we have fresh plugin_data, not only when plugin_builds/*.json changed.
    if report:
        _record_image_metadata_report(report, data, unreachable)

    metadata_dir = overlays_dir / "workspaces" / relative_path.parent / "metadata"
    overlays_metadata_changes = _sync_overlay_metadata_dir(metadata_dir, data, progress_label)
    return updated_count, overlays_metadata_changes, fallback_count


def update_plugin_build_files(
    plugin_builds_dir: Path,
    overlays_dir: Path,
    report: BuildReport | None = None,
) -> tuple[int, int, list[str], int, int, list[tuple[str, str, str, str]]]:
    """Enrich plugin_builds JSON files with container image metadata from the registry.

    The main enrichment pipeline. For each ``plugin_builds/*/*.json`` file,
    fetches image metadata (digest, build-date, vcs-ref, upstream, midstream)
    from the Docker Registry HTTP API v2 and writes the results back into the
    JSON. Also updates the corresponding ``workspaces/*/metadata/*.yaml``
    overlay files with the resolved ``dynamicArtifact`` OCI reference
    (including digest, and keeping any ``!plugin-path`` selector).

    Returns:
        A 6-tuple of ``(updated_count, error_count, missing_refs,
        overlays_metadata_changes, fallback_count, fallbacks)``.
    """
    if not plugin_builds_dir.exists():
        log_error(f"Plugin builds directory {plugin_builds_dir} does not exist")
        sys.exit(1)

    json_files = list(plugin_builds_dir.glob("*/*.json"))
    if not json_files:
        log_error("No JSON files found in plugin_builds/")
        sys.exit(1)

    updated_count = 0
    error_count = 0
    missing_refs: list[str] = []
    overlays_metadata_changes = 0
    fallback_count = 0
    fallbacks: list[tuple[str, str, str, str]] = []

    for i, json_file in enumerate(json_files, 1):
        relative_path = json_file.relative_to(plugin_builds_dir)
        progress_label = f"[{i}/{len(json_files)}]"
        print(f"{progress_label} {relative_path}\n")
        try:
            file_updated, file_overlay_changes, file_fallbacks = _process_one_plugin_build_file(
                json_file,
                plugin_builds_dir,
                overlays_dir,
                report,
                progress_label,
                missing_refs,
                fallbacks,
            )
            updated_count += file_updated
            overlays_metadata_changes += file_overlay_changes
            fallback_count += file_fallbacks
        except json.JSONDecodeError as exc:
            log_error(f"Error parsing JSON file {json_file}: {exc}")
            error_count += 1
        except Exception as exc:
            log_error(f"Error processing {json_file}: {exc}")
            error_count += 1

    return updated_count, error_count, missing_refs, overlays_metadata_changes, fallback_count, fallbacks


def main():
    usage="""
Usage: python3 generatePluginBuildInfo.py [--debug] \\
    (-r|--registry image-registry | --rhec) \\
    [-d|--overlays-dir PATH] \\
    [-b|--plugin-builds-dir PATH]

Examples:
    # From repo root with defaults (overlays-dir=., plugin-builds-dir=plugin_builds)
    python3 generatePluginBuildInfo.py \\
        -r ghcr.io/redhat-developer/rhdh-plugin-export-overlays

    # Enrich specific plugin_builds/ with quay.io/rhdh image metadata
    python3 generatePluginBuildInfo.py \\
        -b plugin_builds/supported \\
        -r quay.io/rhdh
"""

    global REGISTRY_BASE

    parser = argparse.ArgumentParser(
        description='Update plugin_builds/*.json with container image metadata from the registry.',
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=usage
    )
    parser.error = lambda msg: (print(f"\n{Colors.RED}[ERROR] {msg}{Colors.NORM}\n{usage}", file=sys.stderr), sys.exit(2))

    parser.add_argument(
        '-d', '--overlays-dir',
        type=str,
        default='.',
        metavar='PATH',
        help='Path to overlays directory containing workspaces/ (default: .)',
    )
    parser.add_argument(
        '-b', '--plugin-builds-dir',
        type=str,
        default='plugin_builds',
        metavar='PATH',
        help='Path to plugin_builds/ directory (default: plugin_builds)',
    )
    parser.add_argument(
        '-r', '--registry',
        type=str,
        default=None,
        metavar='BASE',
        help='Registry base (e.g., ghcr.io/redhat-developer/rhdh-plugin-export-overlays, quay.io/rhdh)',
    )
    parser.add_argument(
        '--rhec',
        action='store_true',
        help='Alias for --registry registry.access.redhat.com/rhdh (RH Ecosystem Catalog output)',
    )
    parser.add_argument(
        '--report-file',
        type=str,
        metavar='PATH',
        help='Path to build-report.json for tracking generation stages (optional)',
    )
    parser.add_argument(
        '--debug',
        action='store_true',
        help='Enable debug output',
    )

    args = parser.parse_args()
    set_debug(args.debug)
    if getattr(args, 'rhec', False):
        args.registry = RHEC_RHDH_PREFIX.rstrip('/')
    if not args.registry:
        print(f"\n{Colors.RED}[ERROR] either --rhec or --registry is required{Colors.NORM}\n{usage}", file=sys.stderr)
        sys.exit(2)

    REGISTRY_BASE = args.registry.rstrip('/')

    overlays_dir = Path(args.overlays_dir)
    plugin_builds_dir = Path(args.plugin_builds_dir)
    report = BuildReport(args.report_file)

    if not overlays_dir.exists():
        print(f"Error: Overlays directory not found: {overlays_dir}")
        sys.exit(1)

    log_info("\n=== Update plugin_builds/*.json files with container metadata ===")
    updated_count, error_count, missing_refs, overlays_metadata_changes, fallback_count, fallbacks = update_plugin_build_files(plugin_builds_dir, overlays_dir, report)
    total = updated_count + error_count + len(missing_refs)

    log_info("\n=== Results ===")
    log_info(f"Updated: {Colors.GREEN}{updated_count}{Colors.NORM} of {total}")
    if fallback_count > 0:
        log_warn(
            f"Fallback Tags: {Colors.YELLOW}{fallback_count}{Colors.NORM} "
            f"plugin(s) using a published tag other than the one requested"
        )
    if len(missing_refs) > 0:
        log_warn(f"Missing Tags: {Colors.YELLOW}{len(missing_refs)}{Colors.NORM}")
        for ref in missing_refs:
            log_warn(f"  - https://{Colors.YELLOW}{ref}{Colors.NORM}")
        print(" ")
    if error_count > 0:
        log_error(f"Errors: {Colors.RED}{error_count}{Colors.NORM}")
    if overlays_metadata_changes > 0:
        log_info(f"Changes to overlay repo metadata: {Colors.GREEN}{overlays_metadata_changes}{Colors.NORM}")
        log_info(f"To review changes and create a pull request:\n\tcd {overlays_dir}; git diff")
        print(" ")

    report.save()

    if fallbacks:
        print_fallback_rebuild_cta(fallbacks)

if __name__ == "__main__":
    main()
