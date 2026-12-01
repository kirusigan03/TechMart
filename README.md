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
- `001_initial_schema.sql`: creates `products`, `orders`, `order_items`, `merchant_settings`, `admin_sessions`, and `webhook_events` with foreign keys, check constraints, unique constraints, and indexes.
- `002_seed_products.sql`: seeds the initial electronics catalog.

Run migrations anytime with `npm run db:migrate` (tracked in `schema_migrations` inside transactions).

## Vercel Deployment

1. Import the GitHub repository (`kirusigan03/TechMart`) into Vercel.
2. Vercel automatically uses `vercel.json` (`npm run build`, `outputDirectory: dist`, `/api/*` -> `api/index.js`).
3. Configure these **Production Environment Variables** in Vercel Project Settings:
   - `DATABASE_URL`: Supabase **Transaction Pooler** URI (port `6543`, e.g. `postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:6543/postgres?pgbouncer=true&sslmode=require`)
   - `SETTINGS_ENCRYPTION_KEY`: 32+ character random secret for AES-256-GCM encryption
   - `ADMIN_PASSWORD`: strong admin password for Merchant Settings
   - `ZENTRO_BASE_URL`: `https://zentro-production.indiasouthcentral.cloudapp.azure.com`
   - `SENDER_NAME`, `SENDER_PHONE`, `SENDER_ADDRESS`, `SENDER_CITY`: merchant sender details
   - Optional: `PUBLIC_URL` (Vercel auto-detects `VERCEL_PROJECT_PRODUCTION_URL` / request host if omitted), `ZENTRO_API_KEY`, `ZENTRO_WEBHOOK_SECRET`
4. Deploy to Vercel, then open **Merchant Settings** on your deployed domain, sign in with `ADMIN_PASSWORD`, save your `zn_live_` API key and `whsec_` webhook secret, and register `<your-vercel-domain>/api/webhooks/swiftdrop` in Zentro / SwiftDrop.
