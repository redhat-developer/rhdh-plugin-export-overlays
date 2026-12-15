/*
 * Copyright (c) Red Hat, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */

// Structural checks on Package metadata. This is a behaviour-preserving port of
// scripts/validate-app-config-examples.py (RHIDP-12590) — the verdicts and
// messages here are deliberately identical to that script's, so the CI gate
// behaves exactly as it did before. The semantic layer in schema.ts is layered
// on top of these verdicts rather than replacing them.

import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { errorProperty, isPlainObject } from "./json.ts";

export type Status = "PASS" | "FAIL" | "SKIP";

export type StructuralResult = {
  status: Status;
  detail: string;
  /** Parsed document, present only for a mapping root. */
  doc?: Record<string, unknown>;
};

/**
 * Mirrors the Python `_is_empty_content`: null/undefined, an empty mapping, an
 * empty sequence, and a blank string all count as "no content". An empty
 * mapping (`{}`) is deliberately a failure rather than a pass — see RHIDP-12590.
 */
export function isEmptyContent(content: unknown): boolean {
  if (content === null || content === undefined) {
    return true;
  }
  if (Array.isArray(content)) {
    return content.length === 0;
  }
  if (isPlainObject(content)) {
    return Object.keys(content).length === 0;
  }
  if (typeof content === "string") {
    return content.trim() === "";
  }
  return false;
}

/**
 * The legacy Scalprum route/mount-point wiring an example still carries, as
 * `<pluginId>.<key>`, or undefined when it carries none.
 *
 * The new frontend system ignores `dynamicPlugins.frontend.dynamicRoutes` and
 * `dynamicPlugins.frontend.*.mountPoints`, so an example holding them publishes
 * dead wiring as the package's "Default configuration". It is not decorative:
 * `scripts/generateDynamicPluginsDefaultYaml.sh` copies
 * `spec.appConfigExamples[0].content` into the generated dynamic-plugins file,
 * so a deployer who trusts that example copies wiring that does nothing.
 *
 * RHDHBUGS-4065 is why this is a verdict and not a review note. overlays#4359
 * cleaned 14 packages, then automated workspace-update PRs merged branches cut
 * before it and re-added the blocks, because nothing rejected them.
 *
 * Only these two keys are rejected. The rest of `dynamicPlugins.frontend`
 * still carries working configuration — `themes`, `entityTabs`,
 * `translationResources`, `analyticsApiExtensions` — and a blanket rejection of
 * the wrapper would fail nine packages that are correct.
 */
export function legacyScalprumWiring(content: unknown): string | undefined {
  if (!isPlainObject(content)) {
    return undefined;
  }
  const frontend = isPlainObject(content.dynamicPlugins)
    ? content.dynamicPlugins.frontend
    : undefined;
  if (!isPlainObject(frontend)) {
    return undefined;
  }
  for (const [pluginId, config] of Object.entries(frontend)) {
    if (!isPlainObject(config)) {
      continue;
    }
    for (const key of ["dynamicRoutes", "mountPoints"]) {
      if (key in config) {
        return `${pluginId}.${key}`;
      }
    }
  }
  return undefined;
}

/** Evaluates one metadata document. Pure — takes text, so it is easy to test. */
export function evaluateDocument(
  text: string,
  { allowLegacyScalprum = false }: { allowLegacyScalprum?: boolean } = {},
): StructuralResult {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (error) {
    // Parse errors carry a multi-line caret frame; the table has one line per
    // file, so keep the headline only.
    const headline = String(error).split("\n").at(0)?.trim();
    return { status: "FAIL", detail: `YAML error: ${headline}` };
  }

  if (!isPlainObject(doc)) {
    return { status: "FAIL", detail: "YAML error: root must be a mapping" };
  }

  if (doc.kind !== "Package") {
    return { status: "SKIP", detail: "kind is not Package", doc };
  }

  const spec = doc.spec;
  if (!isPlainObject(spec)) {
    return { status: "FAIL", detail: "missing or invalid spec", doc };
  }

  const notRequired = spec.appConfigNotRequired === true;
  const examples = spec.appConfigExamples ?? [];

  if (!Array.isArray(examples)) {
    return { status: "FAIL", detail: "appConfigExamples must be a list", doc };
  }

  // Checked on every example rather than the first one only: the wiring is
  // equally invalid in a second "Alternative configuration" entry, and this
  // verdict is about what the package publishes, not about which entry the
  // catalog shows by default.
  for (const [index, example] of examples.entries()) {
    if (!isPlainObject(example) || allowLegacyScalprum) {
      continue;
    }
    const wiring = legacyScalprumWiring(example.content);
    if (wiring) {
      return {
        status: "FAIL",
        detail: `appConfigExamples[${index}] still wires legacy Scalprum ${wiring}; the new frontend system ignores it — drop it and opt out with spec.appConfigNotRequired: true, or declare what the plugin needs in an NFS-shaped example`,
        doc,
      };
    }
  }

  if (examples.length === 0) {
    return notRequired
      ? { status: "PASS", detail: "opt-out (appConfigNotRequired)", doc }
      : {
          status: "FAIL",
          detail: "empty appConfigExamples without spec.appConfigNotRequired: true",
          doc,
        };
  }

  const first = examples[0];
  if (!isPlainObject(first)) {
    return {
      status: "FAIL",
      detail: "appConfigExamples[0] must be a mapping",
      doc,
    };
  }

  if (isEmptyContent(first.content)) {
    return {
      status: "FAIL",
      detail: "appConfigExamples[0].content is empty or {}",
      doc,
    };
  }

  return { status: "PASS", detail: "has non-empty first example content", doc };
}

export async function evaluateFile(
  path: string,
  options: { allowLegacyScalprum?: boolean } = {},
): Promise<StructuralResult> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    // A path in the diff that is not on disk is skipped, not failed — the
    // Python original guarded this with `p.is_file()`. It happens when running
    // --since locally over a range that deleted a file without committing.
    if (errorProperty(error, "code") === "ENOENT") {
      return { status: "SKIP", detail: "file not present in the working tree" };
    }
    return { status: "FAIL", detail: `YAML error: ${String(error)}` };
  }
  return evaluateDocument(text, options);
}

/** True for paths shaped like `workspaces/<ws>/metadata/<name>.yaml`. */
export function isMetadataPath(path: string): boolean {
  const parts = path.split("/");
  return (
    parts.length >= 4 &&
    parts[0] === "workspaces" &&
    parts[2] === "metadata" &&
    path.endsWith(".yaml")
  );
}

/**
 * The npm coordinates a Package metadata document points at, when it has them.
 * Both halves are required: the name alone leaves the version floating, and
 * validating against a different version than the one shipped is worse than
 * not validating at all.
 */
export function packageCoordinates(
  doc: Record<string, unknown> | undefined,
): { name: string; version: string } | undefined {
  if (!doc || !isPlainObject(doc.spec)) {
    return undefined;
  }
  const { packageName, version } = doc.spec;
  if (typeof packageName !== "string" || typeof version !== "string") {
    return undefined;
  }
  if (packageName === "" || version === "") {
    return undefined;
  }
  return { name: packageName, version };
}

/**
 * The `oci://` ref a Package's spec.dynamicArtifact names, or undefined when it
 * names none (a non-Package, or a package bundled in the RHDH image).
 */
export function dynamicArtifactRef(doc: Record<string, unknown> | undefined): string | undefined {
  if (doc?.kind !== "Package" || !isPlainObject(doc.spec)) {
    return undefined;
  }
  const artifact = doc.spec.dynamicArtifact;
  return typeof artifact === "string" && artifact.startsWith("oci://") ? artifact : undefined;
}

/**
 * Every `appConfigExamples[]` entry that carries content worth validating.
 *
 * The filtering is load-bearing, hence the name: callers rely on empty entries
 * being gone before they try to validate anything.
 */
export function examplesWithContent(
  doc: Record<string, unknown> | undefined,
): { title: string; content: unknown }[] {
  if (!doc || !isPlainObject(doc.spec)) {
    return [];
  }
  const examples = doc.spec.appConfigExamples;
  if (!Array.isArray(examples)) {
    return [];
  }
  // flatMap rather than filter-then-map so `index` stays the position in the
  // source list: the label points a maintainer at an entry to go and edit, so
  // it has to survive earlier entries being dropped.
  return examples.flatMap((example, index) => {
    if (!isPlainObject(example) || isEmptyContent(example.content)) {
      return [];
    }
    const title =
      typeof example.title === "string" && example.title !== ""
        ? example.title
        : `appConfigExamples[${index}]`;
    return [{ title, content: example.content }];
  });
}
