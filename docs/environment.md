# Environment Variables

All environment variables for the API server. Copy [`server/.env.example`](../server/.env.example) to `server/.env` and fill in your values before starting.

The server performs automated startup validation in `src/config/validateEnv.ts` and will refuse to start if any required environment variable is missing or malformed.

---

## Variable Reference

Every variable in [`server/.env.example`](../server/.env.example) has a row below. **Required** is one of:

- **Yes** — listed in `REQUIRED_ENV_VARS` (`src/config/validateEnv.ts`); the server **will not start** without it.
- **Prod** — optional locally, but must be set in production.
- **No** — optional; the default applies when unset.

CI runs `node server/scripts/check-env-docs.mjs`, which fails when a variable in `server/.env.example` has no row here. When you add a variable to `.env.example`, add its row in the same PR.

### Server & Networking

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `PORT` | No | `3001` | Port the Express server listens on (integer between 1024 and 65535). |
| `NODE_ENV` | No | `development` | Runtime environment: `development`, `production` or `test`. Affects morgan logging format, stack traces and production-only startup checks. |
| `CORS_ALLOWED_ORIGINS` | Prod | `http://localhost:3000` (dev) / none (prod) | Comma-separated allowlist of exact browser origins, e.g. `https://airflex.app,https://www.airflex.app`. `*` makes the server refuse to start in production; unset in production rejects all cross-origin browser requests. |
| `CORS_ORIGIN` | No | — | Deprecated single-origin alias, read only when `CORS_ALLOWED_ORIGINS` is unset. |
| `PUBLIC_API_URL` | No | request host | Public base URL of the API, used for GDPR export status and signed download links. Set it behind a proxy or load balancer. |

### Database

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `DATABASE_URL` | Yes | — | PostgreSQL connection string including credentials, host, port and database name, e.g. `postgresql://postgres:password@localhost:5432/airflex`. |
| `DB_POOL_MAX` | No | `10` | Maximum concurrent PostgreSQL connections per server instance. Production: 20–30, keeping `instances × DB_POOL_MAX` below Postgres `max_connections`. |
| `DB_IDLE_TIMEOUT_MS` | No | `30000` | How long an idle pooled connection is kept before closing. Legacy alias: `DB_POOL_IDLE_TIMEOUT_MS`. |
| `DB_CONNECT_TIMEOUT_MS` | No | `5000` | How long a request waits for a free connection before failing with HTTP 503. Legacy alias: `DB_POOL_CONN_TIMEOUT_MS`. |

### Redis & Exchange Rates

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `REDIS_URL` | No | `redis://localhost:6379` | Redis connection URL used by the BullMQ-compatible `QueueService` and cache. |
| `RATES_PROVIDER_URL` | No | — | Upstream rate provider, called as `GET <url>?base=NGN&quote=USDC`; must return a positive numeric `rate` (or `data.rate`). When unset, `NGN_PER_USDC_RATE` is used. |
| `RATES_PROVIDER_TIMEOUT_MS` | No | `2000` | Timeout for each call to `RATES_PROVIDER_URL`. |
| `NGN_PER_USDC_RATE` | No | `1600` | Fixed NGN per USDC rate used when no rate provider is configured. |
| `RATES_CACHE_TTL_SECONDS` | No | `60` | How long a rate is cached in Redis under `rates:<BASE>:<QUOTE>`. |
| `RATES_PREWARM_INTERVAL_MS` | No | `55000` | How often the rate cache is pre-warmed. Keep it below `RATES_CACHE_TTL_SECONDS`. |
| `RATES_STALE_TTL_SECONDS` | No | `86400` | How long the last-known rate is served (stale-while-revalidate) when the provider is unreachable. |

### Stellar & Soroban

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `STELLAR_NETWORK` | No | `testnet` | Stellar network to target: `testnet` or `mainnet`. |
| `HORIZON_URL` | No | `https://horizon-testnet.stellar.org` | Horizon REST API endpoint for account loading and transaction submission. |
| `SOROBAN_RPC_URL` | No | `https://soroban-testnet.stellar.org` | Soroban RPC endpoint for contract simulation and invocation. |
| `FRIENDBOT_URL` | No | `https://friendbot.stellar.org` | Friendbot funding endpoint for newly generated testnet wallets. |
| `ESCROW_CONTRACT_ID` | Prod | `contracts/deployments.json` | Contract ID of the deployed AirFlex escrow contract. |
| `MARKETPLACE_CONTRACT_ID` | Prod | `contracts/deployments.json` | Contract ID of the deployed AirFlex marketplace contract. |
| `ESCROW_CONTRACT_ADDRESS` | No | — | Legacy alias for `ESCROW_CONTRACT_ID` (kept for backward compatibility). |
| `ESCROW_EVENTS_ENABLED` | No | `false` | Set to `true` to subscribe to the escrow contract's on-chain events (EscrowCreated/Released/Refunded/Disputed) and write them to the structured log. |
| `STELLAR_SERVER_SECRET` | Yes | — | Stellar server signing key (`S...`) used by the oracle to execute `release_payment` on the escrow contract. Must match the admin address set during contract initialization. Never commit or log it. |
| `SOROBAN_RPC_TIMEOUT_MS` | No | `10000` | Timeout for each Soroban RPC call (prepare/send/getTransaction, getEvents). |
| `SOROBAN_RPC_MAX_RETRIES` | No | `2` | Retries for a Soroban RPC call that times out or fails transiently (HTTP 429/5xx, connection reset, `TRY_AGAIN_LATER`). `0` disables retries. |

**Mainnet endpoints:**
```env
HORIZON_URL=https://horizon.stellar.org
SOROBAN_RPC_URL=https://mainnet.stellar.validationcloud.io/v1/<API_KEY>
```

### Payments (Paystack)

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `PAYSTACK_SECRET_KEY` | Yes | — | Paystack secret key (`sk_test_...` in development, `sk_live_...` in production) for fiat deposits, dedicated virtual accounts (DVA) and withdrawals. |
| `PAYSTACK_PREFERRED_BANK` | No | `wema-bank` | Preferred bank slug for dedicated virtual accounts (`wema-bank`, `access-bank`, `gtbank`). |

### Messaging & OTP (Termii)

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `TERMII_API_KEY` | Yes | — | Termii API key (at least 20 characters) for OTP delivery and out-of-band transaction SMS alerts. |
| `TERMII_TIMEOUT_MS` | No | `10000` | Per-attempt Termii request timeout. Timeouts, 429s and 5xx responses are retried with back-off by the `send-notification` worker. |
| `OTP_RATE_LIMIT_MAX_REQUESTS` | No | `5` | OTP requests allowed per identifier and IP within the sliding window. |
| `OTP_RATE_LIMIT_WINDOW_MINUTES` | No | `60` | Sliding-window length for OTP request limits, in minutes. |

### Auth & Encryption

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `JWT_SECRET` | Yes | — | Secret key used to sign and verify JWT authentication tokens (minimum 32 characters). Rotating it invalidates all sessions. |
| `JWT_ISSUER` | Prod | `airflex-server` | JWT `iss` claim embedded in and verified on every token. Use a unique value per environment so a staging token is rejected in production. |
| `JWT_AUDIENCE` | Prod | `airflex-client` | JWT `aud` claim embedded in and verified on every token. |
| `ENCRYPTION_KEY` | Yes | — | 32-byte hex string (64 characters) used for AES-256-GCM encryption of wallet keys. Generate with `openssl rand -hex 32`. |

### Platform Fees & Treasury

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `PLATFORM_TREASURY_USER_ID` | Yes | — | UUID of the system treasury user that receives platform fee splits. |
| `PLATFORM_FEE_PERCENT` | No | `1.5` | Percentage fee deducted from each completed trade settlement. |
| `REFERRAL_REWARD_NGN` | No | `100` | Referral reward credited in NGN to buyer and seller on trade completion. |

### Fraud Detection & Velocity Limits

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `MAX_TRADES_PER_HOUR` | No | `10` | Maximum trade offers a single user can create per hour. Enforced by `FraudDetectionService` and the `POST /api/v1/trades` rate limiter (429 + `Retry-After`). |
| `MAX_DEPOSITS_PER_DAY` | No | `5` | Maximum fiat deposits a user can initiate per day. |
| `MAX_WITHDRAWALS_PER_DAY` | No | `3` | Maximum fiat withdrawals a user can initiate per day. |
| `MIN_WITHDRAWAL_NGN` | No | `100` | Minimum fiat withdrawal amount in NGN. Withdrawal requests below it are rejected with 400. |
| `KYC_MAX_SUBMISSIONS` | No | `3` | KYC submissions allowed per user in the rolling window. |
| `KYC_WINDOW_MINUTES` | No | `60` | Rolling window length for `KYC_MAX_SUBMISSIONS`, in minutes. |

### Trade Verification & Oracle Retries

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `RELEASE_RETRY_MAX` | No | `3` | Maximum delivery verification retry attempts before escalating to Disputed. |
| `RELEASE_RETRY_BASE_DELAY_MS` | No | `2000` | Base delay in milliseconds for exponential backoff and retry jitter. |
| `VERIFY_TRADE_CONCURRENCY` | No | `5` | Maximum `verify-trade-delivery` jobs processed at once, capping in-flight Soroban RPC load. Must be a positive integer. |

### GDPR Data Export

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `DATA_EXPORT_RETENTION_HOURS` | No | `168` | Hours a generated GDPR export is kept (encrypted) before the daily cleanup deletes it. |
| `DATA_EXPORT_LINK_TTL_SECONDS` | No | `900` | Lifetime of a signed export download URL, in seconds. |

### OpenTelemetry (Distributed Tracing)

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | No | `http://localhost:4318` | OpenTelemetry OTLP HTTP trace collector endpoint. |
| `OTEL_SERVICE_NAME` | No | `airflex-server` | Service name reported to the tracing collector. |
| `OTEL_ENABLED` | No | `true` | Set to `false` to disable telemetry instrumentation (e.g. in test runs). |

---

## Example `.env`

See [`server/.env.example`](../server/.env.example) for a complete template:

```env
# Server
PORT=3001
NODE_ENV=development
CORS_ALLOWED_ORIGINS=http://localhost:3000

# Database & Redis
DATABASE_URL=postgresql://postgres:password@localhost:5432/airflex
REDIS_URL=redis://localhost:6379

# Stellar
STELLAR_NETWORK=testnet
HORIZON_URL=https://horizon-testnet.stellar.org
SOROBAN_RPC_URL=https://soroban-testnet.stellar.org
ESCROW_CONTRACT_ID=CCBJ235OCBFZXBFSUUUT4PMG7RRCAXZXMUEB2L7CTTQ5NRSNO4P2SLNP
STELLAR_SERVER_SECRET=S000000000000000000000000000000000000000000000000000000

# Payments & Messaging
PAYSTACK_SECRET_KEY=sk_test_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TERMII_API_KEY=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# Auth & Security
JWT_SECRET=change_me_to_a_long_random_string_at_least_32_chars
ENCRYPTION_KEY=0000000000000000000000000000000000000000000000000000000000000000
PLATFORM_TREASURY_USER_ID=00000000-0000-0000-0000-000000000000
```

---

## Security Notes

- Never commit `.env` to version control. It is listed in `.gitignore`.
- `JWT_SECRET` rotation invalidates all active sessions — plan for re-login.
- `ENCRYPTION_KEY` must be securely generated and stored in a secrets manager.
- `STELLAR_SERVER_SECRET` must NEVER be exposed or logged.
- Set `CORS_ALLOWED_ORIGINS` to your exact frontend origin(s) in production. A wildcard `*` is rejected at startup when `NODE_ENV=production`.
- Frontend CSP (`frontend/lib/cspPolicy.js`) reads `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_STELLAR_NETWORK`, and optionally `NEXT_PUBLIC_HORIZON_URL`, `NEXT_PUBLIC_SOROBAN_RPC_URL`, `NEXT_PUBLIC_CSP_SCRIPT_HASHES` (comma-separated `sha256-...` hashes) and `NEXT_PUBLIC_CSP_REPORT_URI` (default `/api/csp-report`) at build time.
