# Changelog

All notable changes to Invoiceflow are recorded here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- Master documents v1.0: PRD, database architecture and ERD, technical architecture and API, sprint backlog with acceptance criteria.
- Repository structure, contribution guidelines, PR template and CODEOWNERS.
- ADR-0001 (ORM), ADR-0002 (authentication provider), ADR-0003 (object storage).
- Sprint 0 skeleton (S0-3 – S0-8):
  - npm workspaces monorepo, Node 22, Prettier, EditorConfig.
  - `apps/api`: NestJS 12 (ES modules), `GET /health` and `GET /health/db`, standard response/error envelopes, `X-Request-Id`, env validation, Drizzle config and `0000_init` migration (Postgres extensions only), Jest in ESM mode.
  - `apps/admin`: Next.js 16 placeholder sign-in page.
  - `apps/mobile`: Flutter app source with five-tab bottom navigation, dev/staging/prod build configs, English strings externalised; widget tests.
  - GitHub Actions CI: API lint/typecheck/test/build plus migrations and health check against Postgres 16; admin lint/typecheck/build; Flutter analyze/test/debug APK.
- Sprint 1 — database and authentication (S1-1 – S1-10, backend):
  - Migrations `0001`–`0003`: access and audit tables; seeded permission catalogue and six system roles; `invoiceflow_app` database role, row-level security on every tenant table, membership-role trigger, `updated_at` triggers.
  - `TransactionManager`: every request runs in one transaction as `invoiceflow_app` with transaction-local tenant/user context.
  - Firebase token verification behind `AuthProvider` (loaded lazily); `AuthGuard`, `RequestContextInterceptor` (membership + permission checks), `AuditService` with secret redaction, Zod validation, in-memory rate limiting.
  - Endpoints: `POST /auth/register`, `GET /auth/me`, `POST /auth/logout`, `POST /tenants`, `GET /tenants`, `GET /tenants/:id`, `PATCH /tenants/:id`.
  - Integration tests against real Postgres: RLS coverage, app-role privileges, pooled-connection context leak, cross-tenant reads and writes over HTTP, permission grants, audit rows.

- Sprint 2 — onboarding and settings (S2-1 – S2-5, S2-8 – S2-10, backend):
  - Migrations `0004`–`0005`: `tax_codes`, `tax_rates` (no overlapping rates), `tenant_tax_settings` with RLS; seeded UAE codes SR, ZR, EX, OS, SR-NR, RC (pending tax-adviser sign-off); keep-an-owner trigger; one pending invitation per email; `app.find_invitation` lookup.
  - Endpoints: `GET/PATCH /tax/settings`, `GET/POST /tax/codes`, `GET/PATCH /tenants/:id/settings`, `GET/PATCH /tenants/:id/numbering`, `POST /tenants/:id/complete-onboarding`, `GET /users`, `GET /users/invitations`, `POST /users/invite`, `DELETE /users/invitations/:id`, `POST /invitations/accept`, `PATCH /users/:userId`, `GET /roles`, `GET /permissions`.
  - New businesses get tax settings (not VAT registered).
  - `docs/TAX_RULES_UAE.md` draft.

- Sprint 3 — customers, suppliers and products (S3-1 – S3-3, S3-5 – S3-8, S3-10, backend):
  - Migrations `0006`–`0007`: `customers`, `suppliers`, `items`, `expense_categories` with RLS, `(tenant_id, id)` keys for future composite FKs, trigram name-search indexes; `item` numbering; 13 default expense categories for existing and new businesses.
  - Endpoints: `/customers` and `/suppliers` (list, search, duplicates, get, create, update, deactivate), `/items`, `/expense-categories`.
  - Paginated list responses (`meta`), shared document-number allocator (`allocateNumber`) and code generation that skips hand-typed codes.

- Sprint 4 — quotations and invoices (S4-1 – S4-7, S4-11 API, backend; PDFs, sharing and credit notes follow):
  - VAT calculation engine (`decimal.js`, line-level half-up rounding to 2 decimals — approved 2026-11-30, D-11), with test pack A1–A9 and 100% branch coverage.
  - Migrations `0008`–`0009`: `quotations`, `quotation_items`, `invoices` (generated `balance_due`), `invoice_items`, append-only `tax_transaction_lines`; tenant-consistent composite FKs; RLS; triggers that lock sent quotations and issued invoices, block deleting them, and check totals equal lines at issue.
  - Endpoints: `/quotations` (drafts, calculate, send, accept, reject, convert) and `/invoices` (drafts, calculate, issue, cancel); derived `overdue` and `expired` statuses; draft edits need `If-Match`.
  - `Idempotency-Key` support for posting endpoints (issue, cancel, convert): retries replay the first response.
  - `docs/ACCOUNTING_RULES.md` draft.
- Sprint 5 — receipts and customer balances (S5-1 – S5-9, S3-4, backend; receipt PDF follows):
  - Migrations `0010`–`0011`: `bank_accounts` (last-4 digits only), append-only `bank_transactions` (one posting per source document and type), `receipts` (generated `unallocated_amount`, locked once posted), `receipt_allocations`; RLS; a Cash account for every business.
  - Endpoints: `/bank-accounts`, `/receipts` (create with allocations, allocate later, void), `/customers/:id/opening-balance`, `/customers/:id/outstanding` (ageing), `/customers/:id/statement`.
  - Concurrency-safe allocation (invoices locked in id order), advances held as customer credit, voids that reopen invoices and reverse the bank entry.
- Sprint 6 — purchases and expenses (S6-1 – S6-4, S6-7, S6-8, backend; attachments S6-5/6 follow with document storage):
  - Migrations `0012`–`0013`: `purchase_bills` (generated `balance_due`, `recoverable_tax`), `purchase_items` (expense category, recoverability snapshot, self-assessed VAT), `supplier_payments`, `supplier_payment_allocations`, `expenses`; RLS; guards locking posted bills, payments and expenses; a supplier invoice number can be posted once per supplier.
  - Document builder now serves purchases (purchase-cost prices, purchase VAT defaults, sales-only codes refused, recoverability).
  - Endpoints: `/purchases` (drafts, duplicates check, post, void), `/supplier-payments` (create, allocate, void), `/suppliers/:id/opening-balance|outstanding|statement`, `/expenses` (drafts, quick entry, post, void).
  - Input VAT rows: recoverable for VAT-registered businesses on recoverable codes; reverse charge self-accounted with matching input and output rows.
- Sprint 7 — banking (S7-1 – S7-5, S7-7, backend; statement export S7-6 moves to the Sprint 8 export work):
  - Migrations `0014`–`0015`: `account_transfers` with RLS and a guard (posted transfers can only be voided, never edited or deleted).
  - Endpoints: `POST /bank-transactions` (deposits, withdrawals), `POST /bank-transactions/:id/reverse`, `GET /bank-transactions`, `/bank-transfers` (create, list, void), `GET /bank-accounts/:id/transactions` (running balance correct across pages).
  - Reversals are opposite entries linked to the original, allowed once; deactivating an account with money in it needs confirmation.
- Sprint 8 — VAT and reporting (S8-1 – S8-9, backend; PDF export follows with document storage; S8-10 performance test not run yet):
  - Reports: dashboard, sales, quotations, collections, receivables and payables ageing, purchases, expenses (with category summary), bank, cash, VAT summary, VAT transactions, management P&L; `GET /tax/periods`.
  - Excel export (`format=xlsx`, needs `report.export`) from the same rows and totals as the JSON.
  - Financial test pack B verified end to end through every report and the dashboard.
  - No migrations.

- Sprint 9 — subscriptions and Super Admin (S9-1 – S9-9, backend; admin portal screens follow):
  - Migrations `0016`–`0017`: `platform_admins`, `subscription_plans`, `plan_features`, `subscriptions`, `subscription_payments`, `subscription_requests`; RLS; the `invoiceflow_admin` database role with narrow cross-tenant policies; placeholder plans (D-12); trials for existing businesses.
  - Every new business starts a 14-day trial; effective status (trial → past due → suspended) is worked out from today's date on every request.
  - Suspended businesses can read and export but not change anything (`402 SUBSCRIPTION_INACTIVE`); plan limits on users and invoices per month (`402 PLAN_LIMIT_REACHED`).
  - Tenant endpoints `/subscription`, `/subscription/plans`, `/subscription/change-request`.
  - Super Admin API under `/api/v1/admin`: separate sign-in project, MFA required, platform-admin list; dashboard, businesses (viewing needs a reason, audited), suspension, subscriptions, manual payments, plans and limits, requests, audit log, lifecycle job, admin users.

### Changed
- ADR-0001 – 0003 accepted (2026-11-27). CODEOWNERS points at @mustanser1983.
- CI Postgres 16 → 18 (matches Neon); CI now runs integration tests against a throwaway database.
- CI pins Flutter 3.47.9: Flutter 3.50 deprecates `package:flutter/material.dart` in favour of `package:material_ui`, which fails `flutter analyze`.
- CI caches Gradle downloads for the mobile build after Maven Central rate-limited a run (HTTP 429).
- Email verification now follows the provider's current token rather than our stored timestamp, so a changed, unverified address is treated as unverified.
- RLS uses `ENABLE` plus `SET LOCAL ROLE invoiceflow_app` instead of `FORCE` (DATABASE_ERD.md §2.1).
