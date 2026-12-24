import { expect, test } from "@red-hat-developer-hub/e2e-test-utils/test";
import type { APIRequestContext } from "@playwright/test";
import { $ } from "@red-hat-developer-hub/e2e-test-utils/utils";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { URL } from "node:url";
import yaml from "js-yaml";

const fixtureName = "elasticsearch-japanese-search-smoke";
const sitePath = `/docs/default/component/${fixtureName}`;
const defaultFixtureUrl =
  "https://github.com/redhat-developer/rhdh-plugin-export-overlays/blob/main/workspaces/backstage/e2e-tests/tests/smoke/fixture/catalog-info.yaml";
const configBase = path.resolve(
  import.meta.dirname,
  "../config/elasticsearch-search",
);

type SearchResult = { document: { location: string } };

test.describe("Elasticsearch Japanese TechDocs artifact", () => {
  let token: string;
  let configDir: string;

  test.beforeAll(async ({ rhdh, request }) => {
    test.setTimeout(15 * 60 * 1000);
    const imageTag = process.env.ELASTICSEARCH_E2E_IMAGE_TAG;
    const fixtureUrl =
      process.env.ELASTICSEARCH_E2E_FIXTURE_URL ?? defaultFixtureUrl;
    if (imageTag && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(imageTag)) {
      throw new Error("ELASTICSEARCH_E2E_IMAGE_TAG must be an image tag");
    }
    const source = new URL(fixtureUrl);
    if (
      source.protocol !== "https:" ||
      source.hostname !== "github.com" ||
      !source.pathname.endsWith("/catalog-info.yaml")
    ) {
      throw new Error(
        "ELASTICSEARCH_E2E_FIXTURE_URL must be a GitHub catalog-info.yaml URL",
      );
    }

    configDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "elasticsearch-search-e2e-"),
    );
    const appConfig = yaml.load(
      fs.readFileSync(path.join(configBase, "app-config-rhdh.yaml"), "utf8"),
    ) as Record<string, unknown>;
    appConfig.catalog = { locations: [{ type: "url", target: fixtureUrl }] };
    const appConfigFile = path.join(configDir, "app-config-rhdh.yaml");
    fs.writeFileSync(appConfigFile, yaml.dump(appConfig));

    const values = yaml.load(
      fs.readFileSync(path.join(configBase, "value-file.yaml"), "utf8"),
    ) as { image?: Record<string, string> };
    if (imageTag) {
      values.image = {
        registry: "quay.io",
        repository: "rhdh-community/rhdh",
        digest: "",
        tag: imageTag,
      };
    }
    const valueFile = path.join(configDir, "value-file.yaml");
    fs.writeFileSync(valueFile, yaml.dump(values));

    await rhdh.configure({
      auth: "guest",
      appConfig: appConfigFile,
      dynamicPlugins: path.join(configBase, "dynamic-plugins.yaml"),
      valueFile,
    });
    if (rhdh.deploymentConfig.method !== "helm") {
      throw new Error(
        "Elasticsearch smoke currently requires the Helm E2E deployment",
      );
    }
    const namespace = rhdh.deploymentConfig.namespace;
    await $`kubectl apply -f ${path.join(configBase, "elasticsearch.yaml")} -n ${namespace}`;
    await $`kubectl rollout status deployment/elasticsearch-search-smoke -n ${namespace} --timeout=6m`;
    const pluginList = await $({
      stdio: ["pipe", "pipe", "pipe"],
    })`kubectl exec deployment/elasticsearch-search-smoke -n ${namespace} -- /usr/share/elasticsearch/bin/elasticsearch-plugin list`;
    expect(pluginList.stdout).toContain("analysis-kuromoji");
    await rhdh.deploy();

    const baseUrl = process.env.RHDH_BASE_URL!;
    const identity = await request.get(`${baseUrl}/api/auth/guest/refresh`);
    expect(identity.ok()).toBeTruthy();
    token = (await identity.json()).backstageIdentity.token as string;
    const headers = { Authorization: `Bearer ${token}` };

    await expect
      .poll(
        async () =>
          (
            await request.get(
              `${baseUrl}/api/catalog/entities/by-name/component/default/${fixtureName}`,
              { headers },
            )
          ).status(),
        { timeout: 180_000, intervals: [5_000] },
      )
      .toBe(200);
    const sync = await request.get(
      `${baseUrl}/api/techdocs/sync/default/component/${fixtureName}`,
      { headers, timeout: 120_000 },
    );
    expect(sync.ok()).toBeTruthy();
  });

  test.afterAll(() => {
    if (configDir) fs.rmSync(configDir, { recursive: true, force: true });
  });

  async function firstDistinctPage(request: APIRequestContext, query: string) {
    const response = await request.get(
      `${process.env.RHDH_BASE_URL}/api/search/query`,
      {
        headers: { Authorization: `Bearer ${token}` },
        params: { term: query, types: "techdocs", pageLimit: "20" },
      },
    );
    expect(response.ok()).toBeTruthy();
    const data = (await response.json()) as { results: SearchResult[] };
    return data.results.length
      ? new URL(
          data.results[0].document.location,
          process.env.RHDH_BASE_URL,
        ).pathname.replace(/\/$/, "")
      : "";
  }

  test("indexes the catalog fixture", async ({ request }) => {
    await expect
      .poll(
        async () => {
          const response = await request.get(
            `${process.env.RHDH_BASE_URL}/api/search/query`,
            {
              headers: { Authorization: `Bearer ${token}` },
              params: {
                term: "japanese",
                types: "software-catalog",
                pageLimit: "100",
              },
            },
          );
          expect(response.ok()).toBeTruthy();
          const data = (await response.json()) as { results: SearchResult[] };
          return data.results.some(
            (result) =>
              result.document.location ===
              `/catalog/default/component/${fixtureName}`,
          );
        },
        { timeout: 240_000, intervals: [5_000] },
      )
      .toBe(true);
  });

  test("indexes the Japanese rebuild guide", async ({ request }) => {
    await expect
      .poll(() => firstDistinctPage(request, "再構築"), {
        timeout: 180_000,
        intervals: [5_000],
      })
      .toBe(`${sitePath}/japanese-search/rebuild`);
  });

  test("matches server long-vowel spelling variants with kuromoji", async ({
    request,
  }) => {
    for (const query of ["サーバー", "サーバ"]) {
      await expect
        .poll(() => firstDistinctPage(request, query), {
          timeout: 180_000,
          intervals: [5_000],
        })
        .toBe(`${sitePath}/japanese-search/variant-server`);
    }
  });
});
