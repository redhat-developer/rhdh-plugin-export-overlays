# Elasticsearch Japanese TechDocs smoke (RHIDP-17594)

This is an **opt-in** test of the exported Elasticsearch dynamic module through RHDH's authenticated Search API. The Playwright project `backstage-elasticsearch-japanese` applies the isolated service in `../config/elasticsearch-search/`, injects the Helm backend environment override and app-config mapping, deploys the selected RHDH image, and syncs the TechDocs fixture from a **published GitHub URL**. It checks an authenticated catalog search result as well as the two Japanese TechDocs cases. It is not selected in ordinary overlays CI unless `ELASTICSEARCH_E2E=1` is set. The OpenShift path has not yet run successfully; do not report a test-list or local smoke result as a passing cluster E2E check.

## Prerequisites

- A RHDH image containing the RHIDP-17593 switch. After [rhdh#5974](https://github.com/redhat-developer/rhdh/pull/5974) lands, use the normal chart image. Before then, override the image tag with its PR build. The test keeps PostgreSQL as RHDH's backend database and sets `RHDH_SEARCH_ENGINE=elasticsearch` on the backend; a released image without the switch cannot run this configuration.
- Enable the exported `@backstage/plugin-search-backend-module-elasticsearch-dynamic` artifact (overlays PR #4450 supplies the tested `1.8.7` artifact); set `search.elasticsearch.node` to a reachable Elasticsearch **8.17.10** test service. Guest auth must be enabled, or supply an RHDH bearer token through `RHDH_AUTH_TOKEN` without putting the token in source or command arguments.
- For the `サーバ`/`サーバー` assertion, install matching `analysis-kuromoji` on every Elasticsearch node and configure a **TechDocs-only** `search.elasticsearch.indexTemplates` mapping with `kuromoji` on `title` and `text` _before_ indexing. `../config/elasticsearch-search/elasticsearch.yaml` starts a single-node Elasticsearch 8.17.10 service that installs its matching plugin at startup. `app-config-rhdh.yaml` supplies the scoped mapping; `value-file.yaml` sets the RHDH backend environment variable through a ConfigMap. A template added to existing indices does not retroactively change their analyzer; reindex the test site. If `indexPrefix` is configured, the template's index pattern must include it.
- Register `fixture/catalog-info.yaml` as a catalog Component and make its sibling `mkdocs.yml` and `docs/` directory available to the TechDocs generator; sync `/api/techdocs/sync/default/component/elasticsearch-japanese-search-smoke`, then wait for the TechDocs collator. The public fixture has two synthetic pages, not customer content.

For an unprefixed test index, the mapping supplied in `../config/elasticsearch-search/app-config-rhdh.yaml` is:

```yaml
search:
  elasticsearch:
    node: http://elasticsearch-search-smoke:9200
    indexTemplates:
      - name: japanese-techdocs-smoke-kuromoji
        body:
          index_patterns: ["techdocs-index__*"]
          template:
            mappings:
              properties:
                title: { type: text, analyzer: kuromoji }
                text: { type: text, analyzer: kuromoji }
```

## Run

For **manual** setup in an isolated OpenShift namespace (the Playwright project does this itself), apply the service and wait for the plugin installation and Elasticsearch startup:

```sh
kubectl apply -n "$NAMESPACE" -f workspaces/backstage/e2e-tests/tests/config/elasticsearch-search/elasticsearch.yaml
kubectl rollout status -n "$NAMESPACE" deployment/elasticsearch-search-smoke --timeout=6m
```

The Playwright project handles service provisioning, Helm deployment, catalog registration, TechDocs sync and the authenticated search assertions. It supports Helm only. **After both the RHDH switch and this fixture are merged and the chart's normal image includes the change**, opt in using that image and the fixture on overlays `main`:

```sh
ELASTICSEARCH_E2E=1 ./run-e2e.sh -w backstage --project backstage-elasticsearch-japanese
```

For **pre-merge** validation, override the RHDH image tag and point at an already-published copy of the fixture in a GitHub fork or PR commit:

```sh
ELASTICSEARCH_E2E=1 \
ELASTICSEARCH_E2E_IMAGE_TAG=pr-5974-abaeb06b \
ELASTICSEARCH_E2E_FIXTURE_URL=https://github.com/<owner>/rhdh-plugin-export-overlays/blob/<ref>/workspaces/backstage/e2e-tests/tests/smoke/fixture/catalog-info.yaml \
  ./run-e2e.sh -w backstage --project backstage-elasticsearch-japanese
```

Replace `<owner>` and `<ref>` with a **published** branch or immutable commit. **TODO after rhdh#5974 merges:** verify the chart's default RHDH image has been rebuilt with the switch, then drop `ELASTICSEARCH_E2E_IMAGE_TAG` from the run and use the merged fixture on overlays `main` instead of the PR URL. The `pr-*` tag expires and must not become a permanent test dependency. The OpenShift example has not yet run on this checkout's unreachable cluster.

For a simpler local smoke against an already running RHDH fixture, from the overlays checkout:

```sh
RHDH_BASE_URL=http://127.0.0.1:7007 \
  python3 -m unittest discover \
    -s workspaces/backstage/e2e-tests/tests/smoke \
    -p 'japanese_elasticsearch_search.py' -v
```

`JAPANESE_TECHDOCS_SITE` overrides the expected site path for an equivalent mounted fixture. For the existing isolated `rhdh-local-elasticsearch-test` site, set `JAPANESE_TECHDOCS_SITE=/docs/default/system/rhdh-local` and use its running instance. The smoke assertions require the rebuild guide first for `再構築` and the server-monitoring guide first for both `サーバー` and `サーバ`. The short-vowel query is known to miss the guide with the standard analyzer in the tested corpus; it matched with `kuromoji`.

The full ten-query matrix is **not** a passing CI gate: four relevance assertions remain unresolved even with `kuromoji`, and QE has not approved their ranking expectations. This smoke test does not verify provider TLS/authentication, PostgreSQL rollback, permissions, or general Japanese relevance. Keep those investigations and any upstream proposal separate.
