# TechMart — SwiftDrop Merchant Demo (Supabase + Vercel)

Full-stack electronics storefront powered by React, TypeScript, Express, and Supabase PostgreSQL, configured for Vercel serverless deployment and integrated with the hosted Zentro / SwiftDrop merchant gateway.

## Tech Stack
- **Frontend**: React 19, TypeScript, Vite, CSS
- **Backend**: Node.js 22+, Express 5 (Vercel Serverless compatible via `api/index.js`)
- **Database**: Supabase PostgreSQL via Transaction Pooler (`pg`)
- **Security**: AES-256-GCM encryption for stored merchant API keys & webhook signing secrets, SHA-256 hashed DB-backed admin sessions, raw-body HMAC-SHA256 webhook verification with timestamp replay protection and transactional deduplication

## Local Development

1. Configure environment variables:
   ```powershell
   Copy-Item .env.example .env
   ```
   Set `DATABASE_URL` (Supabase Transaction Pooler URI), `SETTINGS_ENCRYPTION_KEY` (32+ random chars), and `ADMIN_PASSWORD` in `.env`.

2. Install dependencies and run SQL migrations:
   ```powershell
   npm install
   npm run db:migrate
   ```
   If you have legacy data in `data/store.sqlite`, import it safely into Supabase PostgreSQL:
   ```powershell
   npm run db:import-sqlite
   ```

3. Build and run locally:
   ```powershell
   npm run build
   npm start
   ```
   Or run backend and Vite dev server separately:
   ```powershell
   npm run server
   npm run dev
   ```

## Database Migrations

SQL migration files live in `supabase/migrations/`:
- `001_initial_schema.sql`: creates `products`, `orders`, `order_items`, `merchant_settings`, `admin_sessions`, and `webhook_events`.
- `002_seed_products.sql`: seeds the initial electronics catalog.
- `003_expand_catalog.sql`: expands the catalog to 24 products with stock, descriptions, and order notes.
- `004_swiftdrop_production_integration.sql`: separates `order_status`, `payment_status`, `delivery_booking_state`, and `delivery_status`, adds `delivery_status_history`, and supports durable pending/test webhook events.

Run migrations anytime with `npm run db:migrate` (tracked in `schema_migrations` inside transactions).

## Production Setup & Verification

1. **Vercel Environment Variables** (Server-only, never `VITE_*`):
   - `DATABASE_URL`: Supabase Transaction Pooler URI (port `6543`, `?pgbouncer=true&sslmode=require`)
   - `SETTINGS_ENCRYPTION_KEY`: 32+ character random secret for AES-256-GCM encryption
   - `ADMIN_PASSWORD`: strong admin password for Merchant Settings
   - `SWIFTDROP_API_BASE_URL`: `https://zentro-production.indiasouthcentral.cloudapp.azure.com`
   - `SWIFTDROP_API_KEY`: `zn_live_...` merchant API key
   - `SWIFTDROP_WEBHOOK_SECRET`: `whsec_...` webhook signing secret
   - `SENDER_NAME`, `SENDER_PHONE`, `SENDER_ADDRESS`, `SENDER_CITY`: merchant sender details
   - Optional: `PUBLIC_URL` (auto-detected on Vercel)
2. **Database Migrations**: Run `npm run db:migrate` against the target Supabase database before serving traffic.
3. **SwiftDrop API Key**: Generate a merchant API key (`zn_live_...`) in the SwiftDrop Merchant Portal (`POST /api/v1/merchants/api-key`) and set `SWIFTDROP_API_KEY` in Vercel or save it in TechMart Merchant Settings.
4. **Deploy Webhook Receiver**: Deploy TechMart to Vercel (`vercel.json` routes `/api/*` to `api/index.js` with `bodyParser: false` for raw HMAC verification) and verify `GET /api/health` returns `200`.
5. **Register Webhook Endpoint**: In SwiftDrop Merchant Portal (`POST /api/v1/merchant/webhooks`), register `https://<your-domain>/api/webhooks/swiftdrop`.
6. **Configure Signing Secret**: Copy the returned `whsec_...` signing secret into `SWIFTDROP_WEBHOOK_SECRET` (or save in TechMart Merchant Settings).
7. **Send Test Event**: Trigger "Send Test Event" from SwiftDrop and confirm `200` in SwiftDrop deliveries and **Webhook history** in TechMart Merchant Settings without modifying any customer order.
8. **Dummy-Order End-to-End Test**: Place a test order in TechMart, verify parcel creation in SwiftDrop, advance status as Dispatcher/Courier, and confirm TechMart's tracking UI updates via signed webhook (and via `Sync with SwiftDrop` fallback).
