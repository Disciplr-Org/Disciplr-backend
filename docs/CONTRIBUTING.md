# Contributing & Local Development (Disciplr Backend)

This guide gets a fresh clone to a **green local test run** matching CI (`.github/workflows/ci.yml`) for:

- the backend test suites (run with **Node.js / npm**, Jest, and `node:test`)
- the Soroban smart contract test suite (run with **Cargo**)

---

## 1) Prerequisite Installations

### Install Node.js (v20+) and npm

CI runs on **Node.js 20** with **npm** (`package-lock.json` is the single lockfile in use).

1. Install Node.js 20 LTS (or newer) from https://nodejs.org/ or via a version manager (`nvm`, `fnm`, `volta`).
2. Verify:

> **Command**
> ```bash
> node --version
> npm --version
> ```

### Install dependencies

Install dependencies cleanly from `package-lock.json` (matching CI):

> **Command**
> ```bash
> npm ci
> ```

> **Note**
> Do not introduce alternative lockfiles (`bun.lock`, `pnpm-lock.yaml`, `yarn.lock`). Keep `package-lock.json` as the sole JavaScript lockfile.

### Install Rust + Cargo toolchain (for Soroban)

Install Rust using the official installer:

> **Command**
> ```bash
> rustup toolchain install stable
> rustup default stable
> ```

Verify:

> **Command**
> ```bash
> cargo --version
> rustc --version
> ```

### Install Soroban / Stellar CLI (for smart contracts)

This repository’s smart contracts live under `contracts/`.

1. Install the Stellar / Soroban CLI following the official instructions:
   - https://soroban.stellar.org/
2. Verify the CLI is available:

> **Command**
> ```bash
> stellar --version
> ```

> **Note**
> If your environment uses `soroban` instead of `stellar`, use that binary name accordingly.

### Install PostgreSQL

Install PostgreSQL locally (Recommended: PostgreSQL 16).

Start it via your platform’s service manager or via Docker.

#### Option A: Docker (quickest for most contributors)

For full CI parity (including pgvector-backed embedding suites), use `pgvector/pgvector:pg16`:

> **Command**
> ```bash
> docker run --name disciplr-postgres \
>   -e POSTGRES_PASSWORD=postgres \
>   -e POSTGRES_USER=postgres \
>   -e POSTGRES_DB=disciplr_test \
>   -p 5432:5432 \
>   -d pgvector/pgvector:pg16
> ```

Plain `postgres:16` also works for migrations and API integration tests; pgvector-dependent migrations and suites skip gracefully when the extension is unavailable.

#### Option B: Local installer

- Ensure Postgres is running and listening on **localhost:5432**.
- Ensure you can connect with a user that has rights to create/modify tables in the database you will use for tests/dev.

---

## 2) Database Setup (PostgreSQL + Knex migrations)

This backend uses **Knex + PostgreSQL** for schema migrations.

### Environment variables for database-backed suites

Two database URL variables are used across local development and CI:

| Variable | Used by | Example |
| --- | --- | --- |
| `DATABASE_URL` | Knex migrations (`npm run migrate:latest`, `npm run migrate:status`, `npm run migrate:rollback`), demo seeding (`npm run seed:demo`), and Postgres-backed API integration tests (`npm run test:api`) | `postgres://postgres:postgres@127.0.0.1:5432/disciplr_test` |
| `TEST_DATABASE_URL` | DB-backed Jest suites (`npm test`) | `postgres://postgres:postgres@127.0.0.1:5432/disciplr_test` |
| `STORE_MODE` | Optional mode selector for `npm run test:api` (`memory` runs against the in-memory store without Postgres) | `memory` |

#### Set environment variables (bash / zsh)

> **Command**
> ```bash
> export DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/disciplr_test
> export TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/disciplr_test
> ```

#### Set environment variables (Windows PowerShell)

> **Command (PowerShell)**
> ```powershell
> $env:DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/disciplr_test"
> $env:TEST_DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/disciplr_test"
> ```

### Run migrations

Migrations are tracked in `db/migrations/`.

> **Command**
> ```bash
> npm run migrate:latest
> ```

If you want visibility into what has/hasn’t run:

> **Command**
> ```bash
> npm run migrate:status
> ```

To lint migration files (also checked in CI):

> **Command**
> ```bash
> npm run lint:migrations
> ```

### Run development seeding (optional)

Seeding populates demo fixtures for manual local flows (never run automatically on startup):

> **Command**
> ```bash
> npm run seed:demo
> ```

---

## 3) Lint, Build & Testing Suites (Definition of “Green”)

A local run matches CI when lint, build, backend tests, API integration tests, and (when touching `contracts/`) contract tests all pass.

### 3.1 Lint and build

> **Command**
> ```bash
> npm run lint
> npm run build
> ```

### 3.2 Backend unit & DB-backed tests (Jest)

Run the Jest test suite (same command as the CI `test` job):

> **Command**
> ```bash
> NODE_ENV=test TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/disciplr_test npm test
> ```

On Windows (PowerShell):

> **Command (PowerShell)**
> ```powershell
> $env:NODE_ENV="test"
> $env:TEST_DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/disciplr_test"
> npm test
> ```

Expected outcome:

- All Jest test suites pass
- DB-backed integration tests execute against `TEST_DATABASE_URL` when configured and migrated

> **Note**
> If `TEST_DATABASE_URL` is unset or Postgres is unreachable, DB-backed suites skip gracefully while unit suites still run. For full CI parity, configure `TEST_DATABASE_URL` and apply migrations first with `npm run migrate:latest`.

### 3.3 Serverless API integration tests (`node:test`)

The `api/__tests__/` suites can run in two modes, both exercised in CI:

#### Against PostgreSQL

Ensure `DATABASE_URL` is set and migrations are applied, then run:

> **Command**
> ```bash
> DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/disciplr_test npm run test:api
> ```

#### Against the in-memory store (no Postgres required)

Set `STORE_MODE=memory` (or leave `DATABASE_URL` unset in non-production) to run the API suite against the in-memory store:

> **Command**
> ```bash
> STORE_MODE=memory NODE_ENV=test npm run test:api
> ```

On Windows (PowerShell):

> **Command (PowerShell)**
> ```powershell
> $env:STORE_MODE="memory"
> $env:NODE_ENV="test"
> npm run test:api
> ```

### 3.4 Smart contract tests (Cargo)

Smart contract code is under `contracts/`.

Run the contract test suite:

> **Command**
> ```bash
> cd contracts && cargo test
> ```

Expected outcome:

- Contract compilation succeeds
- All Rust contract tests pass

> **Note**
> If you only need the accountability vault tests (matching CI), you can run `cargo test -p accountability_vault` from `contracts/`.

---

## 4) Common Troubleshooting / Edge Cases

### Missing Postgres environment variables

**Symptom**: tests fail with connection errors (or DB-backed integration tests are skipped).

> **Check**
> - `DATABASE_URL` is set for Knex migrations and Postgres-backed `npm run test:api`
> - `TEST_DATABASE_URL` is set for DB-backed suites in `npm test`
> - the URL points to a running Postgres instance (host/port are correct)
> - the database exists (example: `disciplr_test`)

> **Fix**
> - Set `DATABASE_URL` and `TEST_DATABASE_URL`, apply migrations, and re-run tests:
>
>   > **Command**
>   > ```bash
>   > npm run migrate:latest
>   > npm test
>   > ```

### Un-applied migrations or conflicting migrations

**Symptom**: SQL errors like missing tables/columns, enum mismatches, or constraint failures.

> **Check**
> - `npm run migrate:status` shows pending migrations
> - migrations in `db/migrations/` match the expectations of your local schema

> **Fix**
> - Apply migrations:
>
>   > **Command**
>   > ```bash
>   > npm run migrate:latest
>   > ```

If you landed in a broken state during local iteration:

> **Safe rollback approach**
> - Roll back the latest migration batch, then re-apply:
>
> > **Command**
> > ```bash
> > npm run migrate:rollback
> > npm run migrate:latest
> > ```

> **Important**
> Only do rollback/forward cycles against a local disposable database. Do not run destructive migration operations against shared/dev databases.

### Soroban toolchain not installed / contract toolchain misconfiguration

**Symptom**: `cargo test` fails due to missing Soroban-related tooling, missing target configuration, or build script errors.

> **Check**
> - `cargo` is installed and works (`cargo --version`)
> - `stellar` (or `soroban`) CLI is installed and available (`stellar --version`)
> - you are running tests from the correct directory (`cd contracts` before `cargo test`)

> **Fix**
> - Ensure the Stellar / Soroban CLI is installed
> - Re-run from `contracts/`:
>
> > **Command**
> > ```bash
> > cd contracts
> > cargo test
> > ```

If you recently changed contract configuration or tool versions, a clean build helps:

> **Command**
> ```bash
> cd contracts && cargo clean && cargo test
> ```

---

## 5) Root Navigation (README.md snippet)

Reference snippet for the root `README.md` (e.g., in the “Docs” / “Development” section):

```md
## Contributing

See [CONTRIBUTING.md](docs/CONTRIBUTING.md) for a complete local setup guide (Node.js/npm, Postgres + Knex migrations, Jest & API integration tests, and Soroban contract tests with Cargo).
```
