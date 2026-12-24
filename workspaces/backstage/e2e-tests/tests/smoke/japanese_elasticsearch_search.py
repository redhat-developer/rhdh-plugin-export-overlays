"""Authenticated RHDH Search smoke test for the Japanese TechDocs fixture.

Requires an RHDH build with the Elasticsearch engine selected, an enabled
Elasticsearch dynamic module, and the Japanese TechDocs fixture already
synced and indexed. See README.md in this directory.
"""

import json
import os
import unittest
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen


BASE_URL = os.environ.get("RHDH_BASE_URL", "http://127.0.0.1:7007").rstrip("/")
SITE_PATH = os.environ.get(
    "JAPANESE_TECHDOCS_SITE", "/docs/default/component/elasticsearch-japanese-search-smoke"
).rstrip("/")


def request_json(path, token=None):
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    with urlopen(Request(BASE_URL + path, headers=headers), timeout=30) as response:
        return json.load(response)


class JapaneseElasticsearchSearchSmoke(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.token = os.environ.get("RHDH_AUTH_TOKEN")
        if not cls.token:
            cls.token = request_json("/api/auth/guest/refresh")["backstageIdentity"]["token"]

    def assert_first_page(self, query, expected_page):
        response = request_json(
            "/api/search/query?"
            + urlencode({"term": query, "types": "techdocs", "pageLimit": 20}),
            self.token,
        )
        pages = list(
            dict.fromkeys(
                urlsplit(result["document"]["location"]).path.rstrip("/")
                for result in response["results"]
            )
        )
        self.assertTrue(pages, f"No TechDocs results for {query!r}; is the fixture indexed?")
        self.assertEqual(
            pages[0],
            SITE_PATH + expected_page,
            f"Wrong first distinct page for {query!r}: {pages[:5]}",
        )

    def test_japanese_rebuild_guide(self):
        self.assert_first_page("再構築", "/japanese-search/rebuild")

    def test_long_vowel_spelling_variants_find_server_guide(self):
        for query in ("サーバー", "サーバ"):
            with self.subTest(query=query):
                self.assert_first_page(query, "/japanese-search/variant-server")


if __name__ == "__main__":
    unittest.main()
