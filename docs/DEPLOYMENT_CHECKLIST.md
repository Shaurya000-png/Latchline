# Latchline Deployment Readiness Checklist

## Repository
- [x] README reviewed and updated for Latchline ([README.md](../README.md))
- [x] Architecture documented ([docs/ARCHITECTURE.md](ARCHITECTURE.md))
- [x] Configuration documented ([docs/CONFIGURATION.md](CONFIGURATION.md))
- [x] Operations runbook documented ([docs/OPERATIONS.md](OPERATIONS.md))
- [x] Original MIT license and attribution preserved ([LICENSE](../LICENSE))
- [x] No `.env` files or secrets committed
- [ ] Git working tree reviewed and committed locally before push

## CI
- [x] GitHub Actions workflow updated ([.github/workflows/ci.yml](../.github/workflows/ci.yml))
- [x] PostgreSQL 16 integration tests configured (`npm test`)
- [x] TypeScript check configured (`npm run typecheck`)
- [x] Frontend production build configured (`npm --prefix web run build`)
- [ ] Remote CI run observed green on GitHub after push

## Vercel (Frontend)
- [x] Project configuration documented (`web/`, `npm run build`, `dist/`)
- [x] `VITE_API_BASE_URL` variable documented
- [x] Production branch (`master` / `main`) identified
- [ ] Vercel project created and environment variables configured

## Render (API, Worker, Sweeper)
- [x] API start command verified (`npm run api`)
- [x] Worker start command verified (`npm run worker`)
- [x] Sweeper start command verified (`npm run sweeper`)
- [x] Health check endpoint identified (`/api/health`)
- [x] Required environment variables documented (`NODE_ENV`, `DATABASE_URL`, `SESSION_SECRET`, `CORS_ORIGIN`, `TRUST_PROXY`)
- [ ] Render services provisioned and environment variables configured

## Neon (PostgreSQL)
- [x] Connection configuration, TLS (`?sslmode=require`), and pooling documented
- [x] Controlled migration strategy documented (`npm run db:migrate`)
- [ ] Neon database provisioned and initial schema + migrations applied

## Production Verification (After Hosting Provisioning)
- [ ] Anonymous session authentication verified
- [ ] CORS between Vercel and Render verified
- [ ] `GET /api/health` verified (`200 OK`)
- [ ] Live SSE streaming verified end-to-end
- [ ] Worker job claiming and execution verified
- [ ] Failure recovery and retry verified
- [ ] Database migration verified against hosted Neon DB
