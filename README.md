# DA Hinunangan Swine Registry & Biosurveillance

React + Vite frontend with an Express API (`server.ts`, `src/server/app.ts`), backed by Supabase (Postgres + Auth + Storage) and deployed on Vercel. See [deployment.md](deployment.md) for the full Vercel and Supabase setup.

## Run locally

1. `npm install`
2. Copy `.env.example` to `.env.local` and fill in the Supabase values (`DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` and the `VITE_` browser values).
3. `npm run dev`, then open http://localhost:3000.

## First Super Admin

Accounts can only be created by a signed-in administrator, so a new database needs one Super Admin created from the command line:

```bash
SUPER_ADMIN_EMAIL=you@example.com SUPER_ADMIN_PASSWORD='a strong password' \
SUPER_ADMIN_NAME='Your Name' SUPER_ADMIN_USERNAME=superadmin \
npx tsx --env-file=.env.local scripts/create-super-admin.ts
```

Then sign in at `/superadmin` and create the other accounts under User Accounts.

## Checks

- Type check: `npm run lint`
- Build: `npm run build`
- Tests: `npx tsx --test src/**/*.test.ts`
