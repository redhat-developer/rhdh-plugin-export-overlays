#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type PublishConfig = {
  prNumber: string;
  expectedHeadSha: string;
  imagePrefix: string;
  repository: string;
  artifactDirectory: string;
};

export type ImageToPublish = { archive: string; ref: string };

export type PublishCommands = {
  pullRequest: (repository: string, prNumber: string) => unknown;
  copyImage: (archive: string, ref: string) => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireFile(path: string, errorMessage: string): void {
  try {
    const info = lstatSync(path);
    if (info.isFile() && !info.isSymbolicLink()) return;
  } catch {
    // Report the same error for missing files and symlinks.
  }
  throw new Error(errorMessage);
}

function requireDirectory(path: string, errorMessage: string): void {
  try {
    const info = lstatSync(path);
    if (info.isDirectory() && !info.isSymbolicLink()) return;
  } catch {
    // Report the same error for missing directories and symlinks.
  }
  throw new Error(errorMessage);
}

export function validatedImages(config: PublishConfig): ImageToPublish[] {
  const { prNumber, expectedHeadSha, imagePrefix, repository } = config;
  if (!/^[1-9]\d*$/.test(prNumber) || !/^[\da-f]{40}$/.test(expectedHeadSha)) {
    throw new Error("Invalid PR number or approved commit");
  }
  if (imagePrefix !== `ghcr.io/${repository}`.toLowerCase()) {
    throw new Error("Unexpected image repository prefix");
  }

  requireDirectory(config.artifactDirectory, "Missing or unsafe OCI artifact directory");
  const root = resolve(config.artifactDirectory);
  // ephemeral manifest created by the export-dynamic.sh script
  const manifest = join(root, "images.tsv");
  requireFile(manifest, "Missing or unsafe image manifest");
  if (lstatSync(manifest).size > 64 * 1024) {
    throw new Error("Image manifest is too large");
  }
  const lines = readFileSync(manifest, "utf8").split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length < 1 || lines.length > 100) {
    throw new Error("Image manifest must contain 1 to 100 images");
  }

  const refPrefix = `${imagePrefix}/`;
  const refPattern = new RegExp(
    `^[a-z0-9][a-z0-9._-]*:pr_${prNumber}__[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$`,
  );
  const images: ImageToPublish[] = [];
  const seenRefs = new Set<string>();
  const seenArchives = new Set<string>();
  for (const line of lines) {
    const parts = line.split("\t");
    if (parts.length !== 2) throw new Error("Malformed image manifest entry");
    const [archiveName, ref] = parts;
    if (
      !archiveName ||
      !ref ||
      !/^image-\d{4,}\.oci\.tar$/.test(archiveName) ||
      !ref.startsWith(refPrefix) ||
      !refPattern.test(ref.slice(refPrefix.length))
    ) {
      throw new Error("Unexpected archive name or preview image reference");
    }
    if (seenArchives.has(archiveName) || seenRefs.has(ref)) {
      throw new Error("Duplicate archive or preview image reference");
    }
    const archive = join(root, archiveName);
    requireFile(archive, "Missing or unsafe OCI archive");
    seenArchives.add(archiveName);
    seenRefs.add(ref);
    images.push({ archive, ref });
  }
  return images;
}

export function publishImages(config: PublishConfig, commands: PublishCommands): void {
  const images = validatedImages(config);
  for (const { archive, ref } of images) {
    const current = commands.pullRequest(config.repository, config.prNumber);
    const head = isRecord(current) ? current.head : undefined;
    if (
      !isRecord(current) ||
      current.state !== "open" ||
      !isRecord(head) ||
      head.sha !== config.expectedHeadSha
    ) {
      throw new Error("PR head changed after approval; refusing to publish");
    }
    commands.copyImage(archive, ref);
    console.log(`Published ${ref}`);
  }
}

const commandEnv = { ...process.env, PATH: "/usr/bin:/bin" };

const cliCommands: PublishCommands = {
  // Grab current PR status to ensure HEAD hasn't changed since approval.
  pullRequest(repository, prNumber) {
    return JSON.parse(
      execFileSync("/usr/bin/gh", ["api", `repos/${repository}/pulls/${prNumber}`], {
        encoding: "utf8",
        env: commandEnv,
      }),
    ) as unknown;
  },
  // Copy/publishes the exported image to the ghcr.io registry.
  copyImage(archive, ref) {
    execFileSync("/usr/bin/skopeo", ["copy", `oci-archive:${archive}`, `docker://${ref}`], {
      stdio: "inherit",
      env: commandEnv,
    });
  },
};

export function main(): number {
  try {
    publishImages(
      {
        prNumber: process.env.PR_NUMBER ?? "",
        expectedHeadSha: process.env.EXPECTED_HEAD_SHA ?? "",
        imagePrefix: process.env.IMAGE_PREFIX ?? "",
        repository: process.env.REPOSITORY ?? "",
        artifactDirectory: "oci-images",
      },
      cliCommands,
    );
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) process.exitCode = main();
