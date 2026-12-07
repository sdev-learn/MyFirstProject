# Outfit Scraper

This workspace contains two separate projects:

- `backend/` — FastAPI service that finds a page's featured image.
- `frontend/` — Next.js interface for submitting a page URL and previewing the image.

## Run the backend

In a terminal, from the workspace root:

```powershell
cd backend
py -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
$env:STRIPE_SECRET_KEY = "sk_test_..."
$env:STRIPE_WEBHOOK_SECRET = "whsec_..."
$env:STRIPE_PRICE_ID = "price_..."
uvicorn main:app --reload --host 127.0.0.1 --port 8000
```

The API will be available at `http://127.0.0.1:8000`.
Set these Stripe test-mode environment variables in the backend terminal before
starting the server. `STRIPE_PRICE_ID` must identify a monthly recurring price.
The billing API never accepts a price from the client. Configure Stripe's
success and cancel URLs with `STRIPE_SUCCESS_URL` and `STRIPE_CANCEL_URL` if the
defaults (`http://localhost:3000/?checkout=success` and
`http://localhost:3000/?checkout=cancelled`) do not fit your app.

The billing routes are `POST /api/billing/create-checkout` and
`POST /api/billing/webhook`. For local webhook testing, forward Stripe events
with `stripe listen --forward-to localhost:8000/api/billing/webhook` and set
`STRIPE_WEBHOOK_SECRET` to the signing secret printed by Stripe CLI.
Create a checkout with `{"user_id":"user-123"}`; the response contains a
`checkout_url`. Signed webhook events update `is_premium` in the local
`billing.sqlite3` database, and repeated event deliveries are ignored. In a
production app, authenticate this endpoint and derive `user_id` from the
authenticated session rather than trusting an arbitrary client-supplied ID.

## Run backend tests

From the workspace root:

```powershell
python -m unittest discover -s backend -p "test_*.py"
```

## Run the frontend

Open a second terminal at the workspace root:

```powershell
cd frontend
npm install
npm run dev
```

The web app will be available at `http://localhost:3000`. Its backend URL is
configured in `frontend/.env.local` as `NEXT_PUBLIC_API_URL`; restart the
development server after changing that value.

The API accepts `POST /api/scrape-outfit` with JSON such as
`{"Url":"https://example.com/outfit"}` and responds with the image URL as a
JSON string. It checks `og:image` first, then the first valid image source.
Known fashion retailers bypass metadata classification; other public pages must
mention a fashion keyword and must not describe a blacklisted non-apparel category.
