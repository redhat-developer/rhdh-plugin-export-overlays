import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  publishImages,
  validatedImages,
  type PublishCommands,
  type PublishConfig,
} from "./publish.ts";

const SHA = "a".repeat(40);
const IMAGE = "ghcr.io/org/repo/scope-plugin:pr_42__1.0.0";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(refs: string[] = [IMAGE]): PublishConfig {
  const root = mkdtempSync(join(tmpdir(), "publish-pr-images-test-"));
  roots.push(root);
  const lines = refs.map((ref, index) => {
    const name = `image-${String(index + 1).padStart(4, "0")}.oci.tar`;
    writeFileSync(join(root, name), "archive fixture");
    return `${name}\t${ref}`;
  });
  writeFileSync(join(root, "images.tsv"), `${lines.join("\n")}\n`);
  return {
    prNumber: "42",
    expectedHeadSha: SHA,
    imagePrefix: "ghcr.io/org/repo",
    repository: "org/repo",
    artifactDirectory: root,
  };
}

it("accepts only the approved PR's preview namespace", () => {
  const config = fixture();
  expect(validatedImages(config)).toEqual([
    { archive: join(config.artifactDirectory, "image-0001.oci.tar"), ref: IMAGE },
  ]);

  for (const ref of [
    "ghcr.io/other/repo/scope-plugin:pr_42__1.0.0",
    "ghcr.io/org/repo/scope-plugin:pr_43__1.0.0",
    "ghcr.io/org/repo/scope-plugin:pr_42__1.0.0 # RUN untrusted",
  ]) {
    expect(() => validatedImages(fixture([ref]))).toThrow(
      "Unexpected archive name or preview image reference",
    );
  }
});

it("rejects unsafe artifact paths and duplicate destinations", () => {
  const config = fixture();
  const archive = join(config.artifactDirectory, "image-0001.oci.tar");
  rmSync(archive);
  symlinkSync(join(config.artifactDirectory, "images.tsv"), archive);
  expect(() => validatedImages(config)).toThrow("Missing or unsafe OCI archive");

  const duplicate = fixture([IMAGE, IMAGE]);
  expect(() => validatedImages(duplicate)).toThrow("Duplicate archive or preview image reference");
});

it("rejects unsafe destinations before starting any push", () => {
  for (const ref of [
    "ghcr.io/other/repo/plugin:pr_42__1.0.0",
    "ghcr.io/org/repo/scope-plugin:latest",
    "ghcr.io/org/repo/scope-plugin:bs_1.57.1__1.0.0",
  ]) {
    const config = fixture([IMAGE, ref]);
    const pullRequest = vi.fn<PublishCommands["pullRequest"]>();
    const copyImage = vi.fn<PublishCommands["copyImage"]>();

    expect(() => publishImages(config, { pullRequest, copyImage })).toThrow(
      "Unexpected archive name or preview image reference",
    );
    expect(pullRequest).not.toHaveBeenCalled();
    expect(copyImage).not.toHaveBeenCalled();
  }
});

it("checks the current PR head before every push", () => {
  const secondImage = "ghcr.io/org/repo/other-plugin:pr_42__1.0.0";
  const config = fixture([IMAGE, secondImage]);
  const pullRequest = vi
    .fn<PublishCommands["pullRequest"]>()
    .mockReturnValueOnce({ state: "open", head: { sha: SHA } })
    .mockReturnValueOnce({ state: "open", head: { sha: "b".repeat(40) } });
  const copyImage = vi.fn<PublishCommands["copyImage"]>();

  expect(() => publishImages(config, { pullRequest, copyImage })).toThrow(
    "PR head changed after approval; refusing to publish",
  );
  expect(pullRequest).toHaveBeenCalledTimes(2);
  expect(copyImage).toHaveBeenCalledExactlyOnceWith(
    join(config.artifactDirectory, "image-0001.oci.tar"),
    IMAGE,
  );
});
