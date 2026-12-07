import asyncio
import logging
import os
import sqlite3
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import stripe
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field, field_validator

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/billing", tags=["billing"])


class CheckoutRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=255)

    @field_validator("user_id")
    @classmethod
    def trim_user_id(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("user_id must not be blank.")
        return normalized


class CheckoutResponse(BaseModel):
    checkout_url: str


def _value(source: Any, key: str, default: Any = None) -> Any:
    if isinstance(source, dict):
        return source.get(key, default)
    getter = getattr(source, "get", None)
    if callable(getter):
        return getter(key, default)
    return getattr(source, key, default)


def _string_value(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _stripe_id(value: Any) -> str | None:
    if isinstance(value, str):
        return _string_value(value)
    return _string_value(_value(value, "id"))


def _metadata_user_id(metadata: Any) -> str | None:
    return _string_value(_value(metadata, "user_id"))


def _required_setting(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise HTTPException(
            status_code=503,
            detail=f"Billing is not configured: {name} is missing.",
        )
    return value


def _stripe_client() -> stripe.StripeClient:
    return stripe.StripeClient(_required_setting("STRIPE_SECRET_KEY"))


def _database_path() -> Path:
    return Path(
        os.getenv(
            "BILLING_DATABASE_PATH",
            str(Path(__file__).with_name("billing.sqlite3")),
        )
    )


def _connect_database() -> sqlite3.Connection:
    path = _database_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.executescript(
        """
        CREATE TABLE IF NOT EXISTS user_subscriptions (
            user_id TEXT PRIMARY KEY,
            stripe_customer_id TEXT,
            stripe_subscription_id TEXT,
            is_premium INTEGER NOT NULL DEFAULT 0
                CHECK (is_premium IN (0, 1)),
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_user_subscriptions_customer
            ON user_subscriptions (stripe_customer_id);
        CREATE INDEX IF NOT EXISTS idx_user_subscriptions_subscription
            ON user_subscriptions (stripe_subscription_id);
        CREATE TABLE IF NOT EXISTS processed_stripe_events (
            event_id TEXT PRIMARY KEY,
            processed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        """
    )
    return connection


def _find_user_id(customer_id: str | None, subscription_id: str | None) -> str | None:
    connection = _connect_database()
    try:
        if subscription_id:
            row = connection.execute(
                "SELECT user_id FROM user_subscriptions "
                "WHERE stripe_subscription_id = ?",
                (subscription_id,),
            ).fetchone()
            if row:
                return str(row["user_id"])
        if customer_id:
            row = connection.execute(
                "SELECT user_id FROM user_subscriptions WHERE stripe_customer_id = ?",
                (customer_id,),
            ).fetchone()
            if row:
                return str(row["user_id"])
        return None
    finally:
        connection.close()


def _save_subscription_status(
    event_id: str,
    user_id: str,
    is_premium: bool,
    customer_id: str | None,
    subscription_id: str | None,
) -> bool:
    connection = _connect_database()
    try:
        with connection:
            inserted = connection.execute(
                "INSERT OR IGNORE INTO processed_stripe_events (event_id) VALUES (?)",
                (event_id,),
            )
            if inserted.rowcount == 0:
                return False
            connection.execute(
                """
                INSERT INTO user_subscriptions (
                    user_id,
                    stripe_customer_id,
                    stripe_subscription_id,
                    is_premium,
                    updated_at
                )
                VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(user_id) DO UPDATE SET
                    stripe_customer_id = COALESCE(
                        excluded.stripe_customer_id,
                        user_subscriptions.stripe_customer_id
                    ),
                    stripe_subscription_id = COALESCE(
                        excluded.stripe_subscription_id,
                        user_subscriptions.stripe_subscription_id
                    ),
                    is_premium = excluded.is_premium,
                    updated_at = CURRENT_TIMESTAMP
                """,
                (
                    user_id,
                    customer_id,
                    subscription_id,
                    int(is_premium),
                ),
            )
        return True
    finally:
        connection.close()


async def _resolve_invoice_user(
    invoice: Any,
    customer_id: str | None,
    subscription_id: str | None,
) -> str | None:
    parent = _value(invoice, "parent")
    subscription_details = _value(parent, "subscription_details")
    user_id = _metadata_user_id(_value(invoice, "metadata")) or _metadata_user_id(
        _value(subscription_details, "metadata")
    )
    if user_id:
        return user_id

    user_id = await asyncio.to_thread(
        _find_user_id,
        customer_id,
        subscription_id,
    )
    if user_id or not subscription_id:
        return user_id

    client = _stripe_client()
    try:
        subscription = await asyncio.to_thread(
            client.v1.subscriptions.retrieve,
            subscription_id,
        )
    except stripe.StripeError as error:
        logger.exception("Stripe subscription lookup failed during webhook processing.")
        raise HTTPException(
            status_code=503,
            detail="The subscription could not be verified. Stripe may retry this event.",
        ) from error

    return _metadata_user_id(_value(subscription, "metadata"))


@router.post("/create-checkout", response_model=CheckoutResponse)
async def create_checkout(request: CheckoutRequest) -> CheckoutResponse:
    client = _stripe_client()
    price_id = _required_setting("STRIPE_PRICE_ID")

    try:
        price = await asyncio.to_thread(client.v1.prices.retrieve, price_id)
        recurring = _value(price, "recurring")
        is_monthly = (
            _value(recurring, "interval") == "month"
            and _value(recurring, "interval_count", 1) == 1
        )
        if _value(price, "active") is not True or not is_monthly:
            raise HTTPException(
                status_code=503,
                detail="Billing must be configured with an active monthly Stripe price.",
            )

        success_url = os.getenv(
            "STRIPE_SUCCESS_URL",
            "http://localhost:3000/?checkout=success",
        )
        cancel_url = os.getenv(
            "STRIPE_CANCEL_URL",
            "http://localhost:3000/?checkout=cancelled",
        )
        session = await asyncio.to_thread(
            client.v1.checkout.sessions.create,
            {
                "mode": "subscription",
                "line_items": [{"price": price_id, "quantity": 1}],
                "client_reference_id": request.user_id,
                "metadata": {"user_id": request.user_id},
                "subscription_data": {"metadata": {"user_id": request.user_id}},
                "success_url": success_url,
                "cancel_url": cancel_url,
            },
        )
    except stripe.StripeError as error:
        logger.exception("Stripe could not create the checkout session.")
        raise HTTPException(
            status_code=502,
            detail="Stripe checkout is temporarily unavailable.",
        ) from error

    checkout_url = _string_value(_value(session, "url"))
    if not checkout_url:
        raise HTTPException(
            status_code=502,
            detail="Stripe returned an invalid checkout URL.",
        )
    parsed_url = urlsplit(checkout_url)
    if parsed_url.scheme != "https" or parsed_url.hostname != "checkout.stripe.com":
        logger.error("Stripe returned a checkout URL that failed HTTPS host validation.")
        raise HTTPException(
            status_code=502,
            detail="Stripe returned an invalid checkout URL.",
        )

    return CheckoutResponse(checkout_url=checkout_url)


@router.post("/webhook")
async def stripe_webhook(request: Request) -> dict[str, bool]:
    webhook_secret = _required_setting("STRIPE_WEBHOOK_SECRET")
    signature = request.headers.get("stripe-signature")
    if not signature:
        raise HTTPException(status_code=400, detail="Missing Stripe signature.")

    payload = await request.body()
    try:
        event = stripe.Webhook.construct_event(payload, signature, webhook_secret)
    except ValueError as error:
        raise HTTPException(status_code=400, detail="Invalid webhook payload.") from error
    except stripe.SignatureVerificationError as error:
        raise HTTPException(status_code=400, detail="Invalid Stripe signature.") from error

    event_id = _string_value(_value(event, "id"))
    event_type = _string_value(_value(event, "type"))
    if not event_id or not event_type:
        raise HTTPException(status_code=400, detail="Invalid Stripe event.")

    if event_type not in {
        "checkout.session.completed",
        "invoice.payment_succeeded",
        "invoice.payment_failed",
    }:
        return {"received": True}

    event_data = _value(event, "data")
    event_object = _value(event_data, "object")
    customer_id = _stripe_id(_value(event_object, "customer"))
    subscription_id: str | None = None
    is_premium = event_type != "invoice.payment_failed"

    if event_type == "checkout.session.completed":
        mode = _value(event_object, "mode")
        if mode != "subscription":
            return {"received": True}
        subscription_id = _stripe_id(_value(event_object, "subscription"))
        if not subscription_id:
            logger.error("Stripe checkout event %s has no subscription ID.", event_id)
            raise HTTPException(
                status_code=500,
                detail="The completed checkout has no subscription ID.",
            )
        user_id = (
            _metadata_user_id(_value(event_object, "metadata"))
            or _string_value(_value(event_object, "client_reference_id"))
        )
    else:
        parent = _value(event_object, "parent")
        subscription_details = _value(parent, "subscription_details")
        subscription_id = _stripe_id(_value(event_object, "subscription")) or _stripe_id(
            _value(subscription_details, "subscription")
        )
        if not subscription_id:
            return {"received": True}
        user_id = await _resolve_invoice_user(
            event_object,
            customer_id,
            subscription_id,
        )

    if not user_id:
        logger.error("Stripe event %s could not be mapped to a user.", event_id)
        raise HTTPException(
            status_code=500,
            detail="The subscription could not be matched to a user.",
        )

    await asyncio.to_thread(
        _save_subscription_status,
        event_id,
        user_id,
        is_premium,
        customer_id,
        subscription_id,
    )
    return {"received": True}
