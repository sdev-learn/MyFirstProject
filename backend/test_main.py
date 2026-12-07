import socket
import unittest
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from main import app


class StubResponse:
    def __init__(self, url: str, text: str):
        self.url = httpx.URL(url)
        self.text = text

    def raise_for_status(self) -> None:
        return None


class StubAsyncClient:
    def __init__(self, response: StubResponse):
        self.response = response

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return None

    async def get(self, url: str) -> StubResponse:
        return self.response


class FashionValidationTests(unittest.TestCase):
    def scrape(self, url: str, html: str) -> httpx.Response:
        stub_response = StubResponse(url, html)
        with patch(
            "main.socket.getaddrinfo",
            return_value=[
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))
            ],
        ), patch(
            "main.httpx.AsyncClient", return_value=StubAsyncClient(stub_response)
        ), TestClient(app) as client:
            return client.post("/api/scrape-outfit", json={"Url": url})

    def test_whitelisted_domain_skips_metadata_validation(self):
        result = self.scrape(
            "https://catalog.zara.com/product",
            "<title>Kitchen appliances</title><img src='/look.jpg'>",
        )

        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json(), "https://catalog.zara.com/look.jpg")

    def test_lookalike_domain_does_not_bypass_metadata_validation(self):
        response = self.scrape(
            "https://zara.com.example/product",
            "<title>Kitchen appliances</title><img src='/look.jpg'>",
        )

        self.assertEqual(response.status_code, 400)

    def test_unknown_domain_accepts_fashion_metadata(self):
        result = self.scrape(
            "https://shop.example/product",
            '<meta name="keywords" content="summer dresses"><img src="/dress.jpg">',
        )

        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json(), "https://shop.example/dress.jpg")

    def test_unknown_domain_rejects_blacklisted_metadata(self):
        response = self.scrape(
            "https://shop.example/product",
            "<title>Apparel and laptop deals</title><img src='/look.jpg'>",
        )

        self.assertEqual(response.status_code, 400)
        self.assertIn("non-apparel category", response.json()["detail"])

    def test_unknown_domain_rejects_metadata_without_fashion_keywords(self):
        response = self.scrape(
            "https://shop.example/product",
            '<meta name="description" content="A collection for your home">'
            "<img src='/look.jpg'>",
        )

        self.assertEqual(response.status_code, 400)
        self.assertIn("fashion page", response.json()["detail"])


if __name__ == "__main__":
    unittest.main()
