# 369 US Core Banking Ledger

**Status:** Version 1.0 (Initial Release — Under Active Development)  
**Last Updated:** December 2026

A zero-trust, ACID-compliant US Core Banking Ledger built with FastAPI (Python 3.12), PostgreSQL 16, Next.js 16 (TypeScript), Terraform (AWS), and Cloudflare Tunnel. The system implements double-entry bookkeeping, atomic idempotency protection, hardened OTP authentication, real client IP rate limiting behind reverse proxies, and dual-provider transactional email failover.

---

## Table of Contents

1. [Project Status and Evolution](#project-status-and-evolution)
2. [System Architecture](#system-architecture)
3. [Zero-Trust Networking and Client IP Handling](#zero-trust-networking-and-client-ip-handling)
4. [Security and Cryptography](#security-and-cryptography)
5. [Core Ledger Design (ACID and Idempotency)](#core-ledger-design-acid-and-idempotency)
6. [Transactional Email Failover Architecture](#transactional-email-failover-architecture)
7. [Technology Stack](#technology-stack)
8. [Repository Structure](#repository-structure)
9. [API Reference](#api-reference)
10. [Local Development](#local-development)
11. [Production Deployment and Infrastructure](#production-deployment-and-infrastructure)
12. [Verification and DevSecOps Gates](#verification-and-devsecops-gates)
13. [Active Development Roadmap](#active-development-roadmap)
14. [Author](#author)
15. [License](#license)

---

## Project Status and Evolution

This repository represents **Version 1.0** of the 369 US Core Banking Ledger and is actively being developed and hardened.

- **Runtime Modernization (Python 3.9 to Python 3.12):** The backend was originally prototyped on Python 3.9 and has been upgraded to **Python 3.12** with December 2026 dependency releases across the web, ORM, and cryptography layers (`fastapi==0.168.1`, `SQLAlchemy==2.0.59`, `psycopg==3.2.13`, `bcrypt==4.3.0`, `PyJWT==2.15.1`, `uvicorn==0.39.0`).
- **Production Hardening:** Migrated from single-node local PostgreSQL to decoupled AWS infrastructure provisioned via Terraform (private RDS PostgreSQL 16, private S3 vault, zero-inbound EC2 host behind Cloudflare Tunnel).
- **Ongoing Work:** Additional banking workflows, automated statement exports to S3, expanded test coverage, and SES production quota migration are in active progress.

---

## System Architecture

```text
                           Public Internet (HTTPS / TLS)
                                         |
                                         v
                         +-------------------------------+
                         |   Cloudflare Edge & DNS       |
                         |   - TLS Termination           |
                         |   - CF-Connecting-IP Header   |
                         |   - Zero-Trust Tunnel Ingress |
                         +---------------+---------------+
                                         |  Outbound QUIC / HTTP2 Tunnel
                                         |  (Zero Inbound Ports on EC2)
                                         v
+------------------------------------------------------------------------------+
|  AWS VPC (us-east-2)                                                         |
|                                                                              |
|  +------------------------------------------------------------------------+  |
|  |  EC2 Application Host (Ubuntu 24.04, IAM Role, SSM-Only Management)    |  |
|  |  Security Group: 0 Inbound Rules | Outbound Egress Only                |  |
|  |                                                                        |  |
|  |  Private Docker Bridge Network (ledger_net)                            |  |
|  |  +-------------------+    +---------------------+    +--------------+  |  |
|  |  | cloudflared       |--->| Next.js 16 Frontend |--->| FastAPI API  |  |  |
|  |  | (Tunnel Connector)|    | Port 3000           |    | Uvicorn 8000 |  |  |
|  |  |                   |    | /api/* -> backend   |    | Keep-Alive75s|  |  |
|  |  +-------------------+    +---------------------+    +------+-------+  |  |
|  +-------------------------------------------------------------|----------+  |
|                                                                |             |
|                    TCP 5432 (EC2 SG Only)                      |             |
|              +-------------------------------------------------+             |
|              |                                                 |             |
|              v                                                 v             |
|  +-------------------------------+         +------------------------------+  |
|  | Private AWS RDS PostgreSQL 16 |         | AWS Services (IAM Role)      |  |
|  | - No Public IP                |         | - Amazon SESv2 (Primary OTP) |  |
|  | - gp3 Encrypted Storage       |         | - Private S3 Vault (AES256)  |  |
|  | - 7-Day Automated Backups     |         +--------------+---------------+  |
|  +-------------------------------+                        | Failover         |
|                                                           v                  |
|                                            +------------------------------+  |
|                                            | Zoho ZeptoMail SMTP (SSL 465)|  |
|                                            | Automatic OTP Fallback       |  |
|                                            +------------------------------+  |
+------------------------------------------------------------------------------+
```

### Architectural Highlights

1. **Zero Inbound Attack Surface:** The EC2 security group (`banking-ledger-ec2-sg`) defines zero inbound rules (no port 22, 80, 443, 3000, or 8000 exposed publicly). Administrative access uses AWS Systems Manager (SSM) via `AmazonSSMManagedInstanceCore`.
2. **Same-Origin Next.js API Proxy:** `frontend/next.config.mjs` rewrites `/api/:path*` to `http://backend:8000/:path*` over the internal Docker bridge (`ledger_net`). The browser communicates exclusively with the same origin (`https://ledger.369aiventures.com/api/...`), eliminating cross-origin `OPTIONS` preflight round-trips and cold-subdomain connection errors while keeping all traffic inside Cloudflare Tunnel.
3. **Database Isolation:** RDS PostgreSQL 16 runs with `publicly_accessible = false` inside private VPC subnets, protected by a dedicated security group (`banking-ledger-rds-sg`) that accepts TCP 5432 strictly from the application EC2 security group.
4. **Connection Keep-Alive Alignment:** Uvicorn runs with `--timeout-keep-alive 75 --proxy-headers --forwarded-allow-ips *` to prevent premature socket closure against upstream reverse proxies (`cloudflared` and Next.js).

---

## Zero-Trust Networking and Client IP Handling

In containerized reverse-proxy deployments (Cloudflare Tunnel -> Docker bridge -> Next.js -> FastAPI), relying on `request.client.host` causes every external user to appear as the internal Docker bridge IP (for example, `172.18.0.x`). This breaks per-user rate limiting because a single abusive client or a few concurrent users can trigger an IP ban for everyone.

To solve this, both the pre-database rate-limit middleware (`zero_db_rate_shield` in `backend/app/main.py`) and the OTP throttling layer (`backend/app/auth_hardening.py`) resolve the true originating client IP in strict precedence order via `_get_client_ip(request)`:

1. `CF-Connecting-IP` — Authoritative client IP header injected by Cloudflare Edge.
2. `X-Forwarded-For` — First IP in the forwarded chain when proxied through Next.js or load balancers.
3. `request.client.host` — Direct socket peer fallback for local development without a proxy.

### Pre-Database Zero-DB Rate Shield

Before any `/auth/*` request opens a PostgreSQL session or executes a query, `zero_db_rate_shield` enforces an in-memory, thread-safe (`threading.Lock`) sliding window per resolved client IP:

- **Window:** 60 seconds (`IP_WINDOW_SECONDS = 60`)
- **Threshold:** 5 requests per window (`IP_MAX_AUTH_REQUESTS = 5`)
- **Action:** HTTP `429 Too Many Requests` with `Retry-After: 60` header (blocked before hitting RDS)

---

## Security and Cryptography

All cryptographic and authentication libraries were updated in December 2026 alongside the Python 3.12 migration:

| Control | Implementation | Details |
| :--- | :--- | :--- |
| Password Hashing | `bcrypt==4.3.0` | Per-user random salt (`bcrypt.gensalt()`), constant-time verification (`bcrypt.checkpw`). |
| Session Tokens | `PyJWT==2.15.1` | Signed JWT (`HS256`), 24-hour expiration, verified on every protected endpoint via `HTTPBearer`. |
| OTP Generation | Python `secrets` | Cryptographically secure CSPRNG (`secrets.randbelow(1_000_000)`), 6-digit single-use codes. |
| OTP Lifecycle | `auth_hardening.py` | 5-minute TTL; issuing a new code immediately overwrites and invalidates any previous code. |
| OTP Throttling | Per-user + Per-IP | 60-second resend cooldown per account, 15-second IP throttle, max 3 requests per 15-minute burst window, 15-minute lockout on overflow. |
| Brute-Force Lockout | `main.py` | 3 consecutive failed login, OTP, or closure attempts lock the account for 15 minutes (`locked_until`). |
| Password Change Cooldown | `main.py` / `auth_hardening.py` | 60-minute cooldown enforced after any password change or reset (`password_changed_at`). |
| Identity Hygiene | `main.py` | 9-digit US SSN/TIN normalization and uniqueness constraint; recipient lookup returns masked SSN (`***-**-XXXX`). |
| Account Closure Safety | `POST /account/close` | Requires password re-verification and strict `$0.00` balance settlement under row-level lock before permanent closure. |
| Storage Encryption | AWS RDS + S3 + EC2 | Encrypted `gp3` EBS root volume, RDS `storage_encrypted = true`, S3 `AES256` SSE with versioning and Public Access Block. |
| Container Hardening | Dockerfiles | Non-root runtime users (`appuser` for Python backend, `node` for Next.js runner) and minimal slim/alpine images. |
| Frontend Lock Persistence | `AuthPortal.tsx` | Server `Retry-After` headers and 429 countdown timers persist across reloads via `localStorage`. |

---

## Core Ledger Design (ACID and Idempotency)

The financial ledger (`backend/app/main.py`, `backend/app/models.py`, `backend/app/ledger.py`) enforces strict accounting invariants:

- **Exact Monetary Arithmetic:** All balances and transaction amounts use `Decimal` with `Numeric(14, 2)` columns and `ROUND_HALF_UP` quantization to eliminate binary floating-point rounding errors.
- **Double-Entry Bookkeeping:** Every transfer writes a balanced pair of immutable `ledger_entries` rows sharing a single transaction reference (`TRF-...`): one `DEBIT` on the sender account and one `CREDIT` on the receiver account, each recording `balance_after` and `counterparty_iban`.
- **Deadlock-Free Row Locking:** Before modifying balances in `POST /account/transfer`, sender and receiver account IDs are ordered deterministically (`ORDER BY accounts.id ASC`) and locked with `SELECT ... FOR UPDATE` (`populate_existing().with_for_update()`). Consistent lock ordering prevents circular deadlocks under concurrent bidirectional transfers.
- **Atomic Idempotency Protection:** `POST /account/deposit` and `POST /account/transfer` accept an `Idempotency-Key` header backed by a PostgreSQL unique constraint on `(user_id, endpoint, idempotency_key)` and nested transaction savepoints (`db.begin_nested()`):
  - **Duplicate Click / Network Retry:** Returns the exact cached JSON response with `"idempotent_replay": true` without debiting or crediting again.
  - **Payload Mismatch:** Computes a SHA-256 hash of the canonical request payload; reusing an existing key with a different amount or recipient is rejected with `409 Conflict`.

---

## Transactional Email Failover Architecture

Email delivery (`backend/app/email_service.py`) is decoupled from any single provider to prevent authentication outages:

1. **Primary Provider — Amazon SESv2 (`us-east-2`):** Uses EC2 instance IAM role credentials (`boto3.client("sesv2")`) with verified domain identity (`369aiventures.com`), DKIM signing, DMARC policy, and account-level bounce/complaint suppression.
2. **Automatic Failover — SMTP over SSL/STARTTLS (Zoho ZeptoMail):** If SESv2 raises a `ClientError` or `BotoCoreError` (for example, during SES sandbox review or a transient service fault), delivery automatically fails over to authenticated SMTP (`SMTP_HOST`, `SMTP_PORT` 465 SSL or 587 STARTTLS) with verified ZeptoMail DKIM and bounce CNAME records.
3. **Graceful Degradation:** Both primary and failover paths handle exceptions cleanly with structured logs (`[SES SENT]`, `[SES ERROR]`, `[SMTP SENT]`, `[SMTP ERROR]`) so mail transport failures never cause unhandled HTTP 500 crashes.

---

## Technology Stack

| Layer | Technology | Version / Notes |
| :--- | :--- | :--- |
| Backend Language | Python | 3.12 (upgraded from 3.9) |
| Web Framework | FastAPI / Starlette / Uvicorn | `0.168.1` / `1.10.0` / `0.39.0` |
| ORM and DB Driver | SQLAlchemy / Psycopg 3 | `2.0.59` / `3.2.13` |
| Cryptography and Auth | bcrypt / PyJWT | `4.3.0` / `2.15.1` (Dec 2026) |
| Validation | Pydantic / email-validator | `2.13.5` / `2.3.0` |
| Frontend Framework | Next.js (Turbopack) / React | `16.5.2` / `18.3.1` |
| Frontend Language / UI | TypeScript / Tailwind CSS | `5.6.3` / `3.4.15` |
| Database | PostgreSQL | 16 (AWS RDS in prod, Alpine in dev) |
| Edge / Zero-Trust | Cloudflare Tunnel (`cloudflared`) | QUIC / HTTP2 outbound connector |
| Cloud and IaC | AWS (EC2, RDS, S3, SESv2, IAM, SSM) / Terraform | Terraform `>= 1.5.0`, AWS provider `~> 5.0` |
| Security Tooling | Bandit, pip-audit, npm audit, GitHub Actions | Local pre-push hook + CI workflow |

---

## Repository Structure

```text
banking_ledger_python/
├── .github/workflows/
│   └── ci-security-gate.yml     # CI: secret scan, Bandit SAST, pip-audit, npm audit, tsc, build
├── .githooks/
│   └── pre-push                 # Local pre-push security gate mirroring CI checks
├── backend/
│   ├── app/
│   │   ├── main.py              # FastAPI app, zero-DB rate shield, ledger & idempotency endpoints
│   │   ├── auth_hardening.py    # Hardened signup, OTP lifecycle, forgot/reset password, throttling
│   │   ├── email_service.py     # AWS SESv2 primary sender with automatic SMTP failover
│   │   ├── models.py            # SQLAlchemy ORM models (User, Account, LedgerEntry, IdempotencyKey)
│   │   ├── db.py                # SQLAlchemy engine (pool_pre_ping) and session factory
│   │   ├── ledger.py            # Standalone ACID ledger operations module
│   │   └── security.py          # Core bcrypt/JWT security utilities
│   ├── acid_test.py             # 5-guarantee ACID + Idempotency concurrency verification suite
│   ├── Dockerfile               # Python 3.12-slim non-root container with Uvicorn keep-alive tuning
│   └── requirements.txt         # Pinned December 2026 backend dependencies
├── frontend/
│   ├── src/
│   │   ├── app/                 # Next.js App Router layout, page, and styles
│   │   ├── components/
│   │   │   ├── AuthPortal.tsx   # Sign in, sign up, OTP verify, password reset with lockout timers
│   │   │   └── StripeDashboard.tsx # Balances, deposits, recipient verification, wire transfers, settings
│   │   └── lib/
│   │       └── api.ts           # Typed API client with same-origin routing and safe network retry
│   ├── next.config.mjs          # Same-origin /api/:path* reverse proxy to internal backend
│   ├── Dockerfile               # Multi-stage Node 20 Alpine non-root production image
│   └── package.json
├── terraform/
│   ├── versions.tf              # Terraform and AWS provider constraints
│   ├── variables.tf             # Environment, RDS sizing, and sensitive variable definitions
│   ├── main.tf                  # Private RDS PostgreSQL 16, S3 Vault, RDS SG, IAM policy
│   ├── ec2.tf                   # Zero-inbound EC2 host, SSM/App IAM role, RDS ingress rule
│   └── outputs.tf               # Infrastructure outputs
├── docker-compose.yml           # Local full-stack Docker Compose (PostgreSQL + API + UI)
├── docker-compose.prod.yml      # Production Docker Compose (API + UI + Cloudflare Tunnel)
├── .env.example                 # Sanitized environment variable template
├── .gitignore                   # Excludes .env files, Terraform state/plans, DNS exports, demo files
├── LICENSE                      # MIT License
└── README.md                    # Architecture and engineering documentation
```

---

## API Reference

All production browser requests call `/api/<endpoint>`, which Next.js proxies internally to FastAPI.

### Health

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/` | Public | Service health check and currency metadata (`USD`). |

### Authentication and Security

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/auth/signup` | Public | Register account (email, full name, 9-digit SSN/TIN, password) and dispatch 6-digit OTP. |
| `POST` | `/auth/verify-otp` | Public | Verify 5-minute single-use OTP and provision an active US checking IBAN. |
| `POST` | `/auth/login` | Public | Authenticate credentials with lockout protection and issue 24h JWT bearer token. |
| `POST` | `/auth/forgot-password` | Public | Issue single-use 5-minute password reset OTP (non-enumerating response + rate throttling). |
| `POST` | `/auth/reset-password` | Public | Reset password with valid OTP and activate 60-minute password-change cooldown. |
| `POST` | `/auth/change-password` | Bearer JWT | Update password for an authenticated user (60-minute cooldown enforced). |

### Accounts and Ledger

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/account/me` | Bearer JWT | Fetch account summary, balance, status, and full reverse-chronological ledger history. |
| `GET` | `/account/lookup/{iban}` | Bearer JWT | Real-time recipient verification returning account title, masked SSN, and self-transfer flag. |
| `POST` | `/account/deposit` | Bearer JWT | Atomic USD credit supporting `Idempotency-Key` header. |
| `POST` | `/account/transfer` | Bearer JWT | Atomic double-entry USD transfer with ordered row locks and `Idempotency-Key` support. |
| `POST` | `/account/close` | Bearer JWT | Permanently close account after password verification and `$0.00` full settlement check. |

---

## Local Development

### Prerequisites

- Python 3.12+
- Node.js 20+
- PostgreSQL 16 (local installation or Docker)

### 1. Configure Environment Variables

Copy `.env.example` and create `backend/.env` and `frontend/.env.local`:

```bash
cp .env.example backend/.env
```

Minimal `backend/.env`:

```env
DB_URL=postgresql+psycopg://postgres:your_password@localhost:5432/banking_db
SECRET_KEY=replace_with_at_least_32_byte_random_secret_key
AWS_REGION=us-east-2
SES_SENDER_EMAIL=noreply@369aiventures.com
```

Minimal `frontend/.env.local`:

```env
NEXT_PUBLIC_API_URL=/api
INTERNAL_API_URL=http://127.0.0.1:8000
```

### 2. Run Backend (FastAPI)

```bash
cd backend
python3.12 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
```

### 3. Run Frontend (Next.js)

```bash
cd frontend
npm ci
npm run dev
```

Open `http://localhost:3000`.

### Alternative: Run Entire Stack via Docker Compose

```bash
docker compose up --build
```

---

## Production Deployment and Infrastructure

### Infrastructure Provisioning (Terraform)

```bash
cd terraform
export TF_VAR_db_password="YOUR_STRONG_RDS_PASSWORD"
terraform init
terraform plan
terraform apply
```

Terraform provisions:
- Private RDS PostgreSQL 16 (`db.t4g.small`, encrypted `gp3`, 7-day retention, no public IP)
- Private S3 Vault (versioned, SSE-AES256, public access blocked)
- Zero-inbound EC2 application server (`t3.small`, Ubuntu 24.04) with IAM instance profile for SSM, S3 Vault, and SES
- Strict EC2-to-RDS security group ingress on port `5432`

### Application Deployment (EC2 via AWS SSM)

Create `.env.prod` on the EC2 host (mode `600`, never committed to Git) with RDS `DB_URL`, `JWT_SECRET`, `SES_SENDER_EMAIL`, `TUNNEL_TOKEN`, and failover `SMTP_*` values, then deploy:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build
```

When deploying application updates without disrupting Cloudflare Zero-Trust connectivity, rebuild only `backend` and `frontend`:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build --no-deps backend frontend
```

---

## Verification and DevSecOps Gates

### ACID and Idempotency Test Suite

Run the automated concurrency and ledger consistency suite against a local PostgreSQL database:

```bash
cd backend
./venv/bin/python acid_test.py
```

Verified guarantees:
1. **Atomicity:** Simulated mid-transfer crash rolls back completely with zero orphan ledger rows.
2. **Isolation:** 10 parallel `$300` transfer threads against a `$1,000` balance allow exactly 3 transfers (`$900`) and block 7 (`$100` remaining).
3. **Consistency:** Global sum of account balances strictly equals global net ledger (`SUM(CREDIT) - SUM(DEBIT)`).
4. **Durability:** Verified persisted balances and double-entry rows after full SQLAlchemy connection pool disposal.
5. **Idempotency:** 5 parallel requests with the same `Idempotency-Key` execute exactly 1 debit and return 4 safe replays; payload tampering returns `409 Conflict`.

### Pre-Push and CI Security Gates

Enable the repository pre-push hook locally:

```bash
git config core.hooksPath .githooks
```

Every push and pull request is validated locally (`.githooks/pre-push`) and in GitHub Actions (`.github/workflows/ci-security-gate.yml`):
- Tracked sensitive file scan (blocks `.env*`, `.pem`, `.key`, `.tfstate`, `tfplan`, demo credential lists)
- Hardcoded credential pattern scan (AWS access keys and private key blocks)
- Backend SAST (`bandit -r app/ -ll`) and dependency vulnerability scan (`pip-audit`)
- Frontend dependency audit (`npm audit --omit=dev --audit-level=high`), TypeScript type check (`tsc --noEmit`), and production build verification

---

## Active Development Roadmap

As Version 1.0 continues to evolve, the following improvements are planned or in progress:

- Complete AWS SES production access migration (currently moving out of SES Sandbox; Zoho ZeptoMail SMTP failover handles all external recipients seamlessly in the interim).
- Migrate in-memory IP rate-limit counters to a shared Redis store to support multi-instance horizontal scaling.
- Implement scheduled PDF/CSV account statements and encrypted daily audit snapshots to the provisioned AWS S3 Vault.
- Consolidate legacy `backend/app/ledger.py` and `backend/app/security.py` helpers with `backend/app/main.py` and add database migrations via Alembic.
- Enforce minimum 32-byte JWT signing key validation at startup and add refresh token rotation.

---

## Author

**Shahzad Ahmed**  
Senior Full-Stack Developer & DevOps Engineer

- Website: https://369aiventures.com/
- LinkedIn: https://www.linkedin.com/in/engr-ahmed-216994391

---

## License

This project is open-source and licensed under the **MIT License**. Anyone is free to use, modify, distribute, and build further upon this codebase for personal or commercial development, provided the original copyright and license notice are retained. See the [LICENSE](./LICENSE) file for the full license text.
