import hashlib
import hmac
import json
import os
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from main import app


class FakePriceService:
    def __init__(self, interval: str = "month"):
        self.interval = interval

    def retrieve(self, price_id: str):
        return {
            "id": price_id,
            "active": True,
            "recurring": {"interval": self.interval, "interval_count": 1},
        }


class FakeCheckoutSessionService:
    def __init__(self):
        self.params = None

    def create(self, params):
        self.params = params
        return {"id": "cs_test_123", "url": "https://checkout.stripe.com/c/pay/cs_test_123"}


class FakeStripeClient:
    def __init__(self, interval: str = "month"):
        self.sessions = FakeCheckoutSessionService()
        self.v1 = type(
            "V1Services",
            (),
            {
                "prices": FakePriceService(interval),
                "checkout": type(
                    "CheckoutServices",
                    (),
                    {"sessions": self.sessions},
                )(),
            },
        )()


class StripeBillingTests(unittest.TestCase):
    webhook_secret = "whsec_test_secret"

    def setUp(self):
        self.temp_directory = tempfile.TemporaryDirectory()
        self.database_path = os.path.join(self.temp_directory.name, "billing.sqlite3")
        self.environment = patch.dict(
            os.environ,
            {
                "BILLING_DATABASE_PATH": self.database_path,
                "STRIPE_WEBHOOK_SECRET": self.webhook_secret,
            },
        )
        self.environment.start()
        self.client = TestClient(app)

    def tearDown(self):
        self.client.close()
        self.environment.stop()
        self.temp_directory.cleanup()

    def post_event(self, event: dict, signature_override: str | None = None):
        payload = json.dumps(event, separators=(",", ":")).encode()
        timestamp = int(time.time())
        signed_payload = f"{timestamp}.{payload.decode()}".encode()
        digest = hmac.new(
            self.webhook_secret.encode(),
            signed_payload,
            hashlib.sha256,
        ).hexdigest()
        signature = signature_override or f"t={timestamp},v1={digest}"
        return self.client.post(
            "/api/billing/webhook",
            content=payload,
            headers={
                "content-type": "application/json",
                "stripe-signature": signature,
            },
        )

    def subscription_event(self, event_id: str, event_type: str, data_object: dict):
        return {
            "id": event_id,
            "object": "event",
            "type": event_type,
            "api_version": "2025-03-31.basil",
            "created": int(time.time()),
            "data": {"object": data_object},
        }

    def is_premium(self, user_id: str) -> bool:
        connection = sqlite3.connect(self.database_path)
        try:
            row = connection.execute(
                "SELECT is_premium FROM user_subscriptions WHERE user_id = ?",
                (user_id,),
            ).fetchone()
            return bool(row[0])
        finally:
            connection.close()

    def test_create_checkout_uses_configured_monthly_price_and_user_id(self):
        fake_client = FakeStripeClient()
        with patch.dict(
            os.environ,
            {"STRIPE_SECRET_KEY": "sk_test_key", "STRIPE_PRICE_ID": "price_monthly"},
        ), patch("billing._stripe_client", return_value=fake_client):
            response = self.client.post(
                "/api/billing/create-checkout",
                json={"user_id": " user-123 "},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json()["checkout_url"],
            "https://checkout.stripe.com/c/pay/cs_test_123",
        )
        self.assertEqual(fake_client.sessions.params["mode"], "subscription")
        self.assertEqual(
            fake_client.sessions.params["line_items"],
            [{"price": "price_monthly", "quantity": 1}],
        )
        self.assertEqual(
            fake_client.sessions.params["subscription_data"]["metadata"]["user_id"],
            "user-123",
        )

    def test_create_checkout_rejects_non_monthly_configured_price(self):
        fake_client = FakeStripeClient(interval="year")
        with patch.dict(
            os.environ,
            {"STRIPE_SECRET_KEY": "sk_test_key", "STRIPE_PRICE_ID": "price_yearly"},
        ), patch("billing._stripe_client", return_value=fake_client):
            response = self.client.post(
                "/api/billing/create-checkout",
                json={"user_id": "user-123"},
            )

        self.assertEqual(response.status_code, 503)
        self.assertIsNone(fake_client.sessions.params)

    def test_webhook_updates_premium_status_and_ignores_duplicate_events(self):
        checkout = self.subscription_event(
            "evt_checkout",
            "checkout.session.completed",
            {
                "id": "cs_test_123",
                "object": "checkout.session",
                "mode": "subscription",
                "client_reference_id": "user-123",
                "metadata": {"user_id": "user-123"},
                "customer": "cus_test_123",
                "subscription": "sub_test_123",
            },
        )
        failed_invoice = self.subscription_event(
            "evt_failed",
            "invoice.payment_failed",
            {
                "id": "in_failed",
                "object": "invoice",
                "customer": "cus_test_123",
                "subscription": "sub_test_123",
            },
        )
        succeeded_invoice = self.subscription_event(
            "evt_succeeded",
            "invoice.payment_succeeded",
            {
                "id": "in_succeeded",
                "object": "invoice",
                "customer": "cus_test_123",
                "subscription": "sub_test_123",
            },
        )

        self.assertEqual(self.post_event(checkout).status_code, 200)
        self.assertTrue(self.is_premium("user-123"))
        self.assertEqual(self.post_event(failed_invoice).status_code, 200)
        self.assertFalse(self.is_premium("user-123"))
        self.assertEqual(self.post_event(succeeded_invoice).status_code, 200)
        self.assertTrue(self.is_premium("user-123"))
        self.assertEqual(self.post_event(failed_invoice).status_code, 200)
        self.assertTrue(self.is_premium("user-123"))

    def test_webhook_rejects_invalid_signature(self):
        event = self.subscription_event(
            "evt_invalid",
            "checkout.session.completed",
            {"mode": "subscription"},
        )

        response = self.post_event(event, signature_override="t=1,v1=invalid")

        self.assertEqual(response.status_code, 400)


if __name__ == "__main__":
    unittest.main()
