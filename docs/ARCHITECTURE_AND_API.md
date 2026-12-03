# Invoiceflow — Technical Architecture and Backend API

| | |
|---|---|
| **Document** | Master Document 3 of 4 |
| **Version** | 1.0 |
| **Related** | [PRD.md](PRD.md) · [DATABASE_ERD.md](DATABASE_ERD.md) · [SPRINT_BACKLOG.md](SPRINT_BACKLOG.md) |

---

## 1. Technology stack

| Layer | Technology | Notes |
|---|---|---|
| Mobile (Android, later iOS) | Flutter / Dart | Riverpod state, `go_router`, `dio`, `drift` for local drafts |
| Backend | NestJS on Node.js LTS, TypeScript (strict) | Modular monolith |
| Database | Neon PostgreSQL 16+ | Pooled endpoint for API; direct endpoint for migrations |
| ORM / migrations | **Drizzle** (recommended, D-01) | SQL migrations committed to repo |
| Super Admin | Next.js (App Router) / React | Separate deploy, separate auth realm |
| Authentication | Managed provider behind `AuthProvider` interface (D-02) | Backend verifies provider JWT, issues nothing it doesn't need |
| File storage | S3-compatible private bucket (D-03) | Pre-signed URLs, 5-minute expiry |
| PDF | Server-side HTML → PDF (Playwright/Chromium) worker | Templates versioned in repo |
| Excel export | `exceljs` | Streamed |
| Jobs / queue | `pg-boss` (Postgres-backed) | Avoids extra infra for MVP |
| API | REST/JSON, OpenAPI 3.1 via `@nestjs/swagger` | Generated Dart client for Flutter |
| Validation | `class-validator` / Zod at DTO boundary | |
| Testing | Jest (unit), Supertest + Testcontainers Postgres (integration), Flutter widget/integration tests | |
| CI/CD | GitHub Actions | |
| Monitoring | Sentry (errors), OpenTelemetry → provider of choice (traces/metrics), structured JSON logs | |

All versions pinned (lockfiles committed). Upgrades go through a dependency-review PR.

**Sprint 0 notes.** NestJS 12 is published as ES modules only, so `apps/api` is an ES-module package (`"type": "module"`, `.js` extensions on relative imports) and Jest runs in its ESM mode (`--experimental-vm-modules`). Dev mode uses `tsc-watch` rather than esbuild-based runners, because Nest's dependency injection needs `emitDecoratorMetadata`. The monorepo uses npm workspaces.

---

## 2. System architecture

```mermaid
flowchart LR
  subgraph Clients
    A[Flutter Android app]
    B[Next.js Super Admin]
  end
  subgraph Edge
    G[HTTPS load balancer / WAF<br/>rate limiting]
  end
  subgraph Backend[NestJS API - stateless containers]
    T[Tenant API /api/v1]
    P[Admin API /api/admin/v1]
    W[Worker: PDF, exports, jobs]
  end
  AUTH[(Managed auth provider)]
  DB[(Neon PostgreSQL<br/>RLS)]
  S3[(Private object storage)]
  A --> G --> T
  B --> G --> P
  A -. sign-in .-> AUTH
  T -. verify JWT/JWKS .-> AUTH
  T --> DB
  P --> DB
  W --> DB
  T -- presign --> S3
  A -- direct upload/download via signed URL --> S3
  W --> S3
```

**Principles**
- All financial and tenant logic runs in the backend. The mobile app has no DB credentials and never computes authoritative totals.
- Modular monolith: one deployable, strict module boundaries; modules talk through service interfaces, not each other's repositories.
- Stateless API containers; horizontal scaling.
- Tenant API and Admin API are separate route trees with separate guards, DB roles and auth audiences.

---

## 3. Backend module structure

```
apps/api/src/
  main.ts
  app.module.ts
  common/            # filters, interceptors, pipes, pagination, money, errors
  infrastructure/    # db (drizzle, tx manager), storage, pdf, queue, auth-provider
  modules/
    auth/  tenants/  users/  permissions/  subscriptions/
    customers/  suppliers/  items/
    quotations/  invoices/  credit-notes/  receipts/
    purchases/  supplier-payments/  expenses/
    banking/  tax/  reports/  documents/  audit/
    posting/         # shared posting service: numbering, tax lines, bank txns, domain events
    admin/           # Super Admin endpoints
```

Each module: `*.controller.ts`, `*.service.ts`, `*.repository.ts`, `dto/`, `*.spec.ts`, `*.int-spec.ts`.

### 3.1 Request pipeline (tenant API)

*As built in Sprint 1* (`apps/api/src/common/`):

1. **RateLimitGuard** — fixed-window limit per client IP and route (default 300/min; `@RateLimit(10)` on `POST /auth/register`). In-memory, so it's per API instance; move to the edge or a shared store when the API scales out.
2. **AuthGuard** — verifies the bearer token through the `AuthProvider` (Firebase, ADR-0002). No database access. `@Public()` routes (health checks) skip it.
3. **RequestContextInterceptor** — opens **one** DB transaction for the whole request via `TransactionManager` (`SET LOCAL ROLE invoiceflow_app` + context), then:
   - resolves the user from the token's identity; unregistered users get `403 USER_NOT_REGISTERED` except on `@AllowUnregistered()` routes;
   - on `@TenantScoped()` / `@RequirePermissions(...)` routes, reads the tenant from `X-Tenant-Id` (or a route param), loads the caller's **active membership** in it and the role's permission codes. No membership, a malformed id, or an id that doesn't exist all give the same `403 TENANT_ACCESS_DENIED`. The header is only a *selector*; authority comes from the membership row, and RLS confines the transaction to that tenant;
   - checks required permission codes → `403 PERMISSION_DENIED`;
   - runs the handler inside the same transaction, with the context available through `AsyncLocalStorage` (`ctx()`); any error rolls everything back.
4. **AuditService** — services call `audit.record(...)` explicitly, so rows carry meaningful before/after data. Rows are written in the request transaction and commit or roll back with it; secret-looking keys are redacted.

*Still to come:* **SubscriptionGuard** (Sprint 9: `402 SUBSCRIPTION_INACTIVE` / `PLAN_LIMIT_REACHED` on writes) and **IdempotencyInterceptor** (with the first posting endpoints in Sprint 4/5: `Idempotency-Key` required, stored response replayed on retry, `409` on the same key with a different body).

### 3.2 Posting service

Single entry point for every financial posting (`issueInvoice`, `postReceipt`, `postBill`, `postExpense`, `postTransfer`, `void*`). Inside one transaction it:

1. Locks the document (`SELECT … FOR UPDATE`) and checks the state transition.
2. Recalculates all amounts server-side (see §5).
3. Allocates the document number from `document_sequences`.
4. Writes snapshots, `tax_transaction_lines`, `bank_transactions`, allocation counters.
5. Emits a domain event (in-process) — V2 journal writer hooks in here.
6. Writes the audit log.
7. Commits atomically; any failure rolls back everything, including the number.

---

## 4. Environments

| | Development | Staging | Production |
|---|---|---|---|
| API | `api-dev.<domain>` | `api-staging.<domain>` | `api.<domain>` |
| Database | Neon project `invoiceflow-dev` (branch per PR) | `invoiceflow-staging` | `invoiceflow-prod`, PITR 7–30 days |
| Storage | `invoiceflow-dev` bucket | `invoiceflow-staging` | `invoiceflow-prod` (versioning on) |
| Auth | Dev project | Staging project | Prod project |
| Data | Synthetic seed | Sanitised/synthetic | Live |
| Deploy | Every merge to `develop` | Release branch / tag `rc-*` | Manual approval on tag `v*` |

Secrets live in the platform secret manager / GitHub environment secrets, never in the repo. Production customer data is never copied to lower environments unless anonymised and authorised.

### 4.1 Branch and release strategy

- `main` = production; `develop` = integration; `feature/<ticket>-<slug>`; `release/x.y`; `hotfix/<slug>`.
- PRs require: green CI, 1 approval; **2 approvals + label `needs-human-review`** for migrations, money/tax logic, auth, RLS or permissions.
- CI: lint → typecheck → unit → integration (Testcontainers + RLS tests) → OpenAPI diff → build → Flutter analyze/test → APK build.

---

## 5. Financial calculation rules (summary — full detail in `ACCOUNTING_RULES.md`)

Per line:
```
gross        = round2(quantity × unit_price)
net          = gross − line_discount
tax_amount   = round2(net × tax_rate / 100)        -- rate looked up by document date
line_total   = net + tax_amount
```
Per document:
```
subtotal        = Σ gross
discount_amount = Σ line_discount (+ document discount pro-rated to lines before tax)
tax_amount      = Σ line tax_amount
total_amount    = subtotal − discount_amount + tax_amount
```
- Rounding: half-up to 2 dp at line level (D-11, pending adviser confirmation). Stored at 4 dp.
- Arithmetic uses a decimal library (`decimal.js`) — never JS `number` for money.
- VAT-inclusive entry: `net = round2(inclusive / (1 + rate/100))`, `tax = inclusive − net`.
- Non-VAT-registered tenant: sales lines forced to `OS` with 0 tax.
- Financial test pack (PRD/TEST_PLAN) runs in CI on every PR.

---

## 6. Security

### 6.1 Controls

| Area | Control |
|---|---|
| Transport | TLS 1.2+; HSTS on web |
| AuthN | Provider-issued JWT (≤ 1 h), refresh handled by provider SDK; backend checks `aud`, `iss`, `exp`, email verified for posting routes |
| AuthZ | Membership + permission codes; never role names |
| Tenant isolation | Backend guard **and** forced RLS; composite FKs; mandatory cross-tenant tests |
| Admin access | Separate auth audience + MFA required; `invoiceflow_admin` DB role; every tenant-data read audited with reason |
| Input | DTO validation, whitelist, size limits; reject unknown fields |
| Files | Type/size checked at presign and confirm (magic-byte sniff); private bucket; 5-min signed URLs; key prefix `tenants/{tenant_id}/` |
| Rate limits | Auth endpoints 10/min/IP; general 300/min/user |
| Secrets | Secret manager; rotated; never logged |
| Logging | No passwords, tokens, full account numbers; PII minimised |
| Mobile | No secrets in APK; certificate pinning (P1); secure storage for tokens; screenshots allowed |
| Dependencies | Dependabot + `npm audit` / `osv-scanner` in CI |

### 6.2 Permission catalogue (seed)

```
tenant.view  tenant.update  tenant.settings.update
user.view  user.invite  user.update  role.view  role.manage
subscription.view  subscription.manage
customer.view  customer.create  customer.update
supplier.view  supplier.create  supplier.update
item.view  item.create  item.update
quotation.view  quotation.create  quotation.update  quotation.send  quotation.convert
invoice.view  invoice.create  invoice.update  invoice.issue  invoice.cancel
credit_note.create  credit_note.issue  credit_note.void
receipt.view  receipt.create  receipt.allocate  receipt.void
purchase.view  purchase.create  purchase.post  purchase.void
supplier_payment.view  supplier_payment.create  supplier_payment.void
expense.view  expense.create  expense.post  expense.void
bank.view  bank.manage  bank.transaction.create  bank.transfer.create
tax.view  tax.settings.update
report.sales  report.purchases  report.banking  report.tax  report.profit_loss  report.export
document.upload  document.view  document.delete
audit.view
```

Default mapping: Owner = all; Administrator = all except `subscription.manage`; Accountant = all financial + reports, no user/role management; Sales User = customer.\*, item.view, quotation.\*, invoice.view/create/update/issue, receipt.view, report.sales; Purchase User = supplier.\*, item.view, purchase.\*, expense.\*, supplier_payment.view, document.upload/view, report.purchases; Cashier = customer.view, supplier.view, receipt.\*, supplier_payment.\*, bank.view, bank.transaction.create, report.banking.

---

## 7. API standards

- **Base URLs:** tenant `/api/v1`, admin `/api/admin/v1`.
- **Auth:** `Authorization: Bearer <jwt>`.
- **Tenant selection:** `X-Tenant-Id: <uuid>` on all tenant-scoped routes (validated against membership).
- **Idempotency:** `Idempotency-Key: <uuid>` required on all posting POSTs (marked 🔒 below).
- **Concurrency:** drafts return `version`; `PATCH` must send `If-Match: <version>`; mismatch → `409 VERSION_CONFLICT`.
- **Money in JSON:** decimal **strings** (`"1050.00"`), never floats. Dates `YYYY-MM-DD`; timestamps ISO-8601 UTC.
- **Pagination:** `?page=1&pageSize=25` (max 100). Response `meta: { page, pageSize, total, totalPages }`.
- **Filtering/sorting:** `?search=`, `?status=issued,paid`, `?from=2026-01-01&to=2026-01-31`, `?sort=-invoiceDate,invoiceNumber`.
- **Casing:** JSON `camelCase`; DB `snake_case`.

### 7.1 Envelopes

```json
{ "success": true, "data": { }, "meta": { }, "message": "Request completed" }
```
```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Please check the submitted information",
    "details": [ { "field": "lines[0].quantity", "message": "Quantity must be greater than 0" } ],
    "requestId": "req_01J..."
  }
}
```

### 7.2 Error codes

| HTTP | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | DTO / business validation failed |
| 400 | `TENANT_REQUIRED` | Tenant-scoped route called without `X-Tenant-Id` |
| 400 | `ONBOARDING_INCOMPLETE` | Completing onboarding with required details missing (`details` lists them) |
| 401 | `UNAUTHENTICATED` | Missing/invalid token |
| 403 | `TENANT_ACCESS_DENIED` | No active membership |
| 403 | `PERMISSION_DENIED` | Missing permission code |
| 403 | `EMAIL_NOT_VERIFIED` | Posting, or accepting an invitation, before email verification |
| 403 | `USER_NOT_REGISTERED` | Valid token but `POST /auth/register` not done yet |
| 403 | `USER_DISABLED` | User account disabled |
| 403 | `INVITATION_EMAIL_MISMATCH` | Invitation was sent to a different email |
| 409 | `EMAIL_IN_USE` | Registering an email that another identity already uses |
| 409 | `ALREADY_MEMBER` | Inviting someone who already has access |
| 409 | `LAST_OWNER` | Change would leave a business with no active owner |
| 410 | `INVITATION_INVALID` | Invitation expired, revoked or already used |
| 402 | `SUBSCRIPTION_INACTIVE` | Suspended/cancelled tenant attempting a write |
| 402 | `PLAN_LIMIT_REACHED` | Plan feature limit hit |
| 404 | `NOT_FOUND` | Missing **or other tenant's** resource (never reveal existence) |
| 409 | `VERSION_CONFLICT` | Stale `If-Match` |
| 409 | `INVALID_STATE_TRANSITION` | e.g. issuing a cancelled invoice |
| 409 | `DUPLICATE` | Unique code/number clash, duplicate conversion |
| 409 | `IDEMPOTENCY_CONFLICT` | Key reused with different payload |
| 400 | `IDEMPOTENCY_KEY_REQUIRED` | 🔒 route called without a valid `Idempotency-Key` |
| 428 | `VERSION_REQUIRED` | Draft PATCH without `If-Match: <version>` |
| 409 | `QUOTATION_EXPIRED` | Accepting or rejecting a quotation past its expiry date |
| 422 | `ALLOCATION_EXCEEDS_BALANCE` | Allocation larger than the invoice's balance or the receipt's unallocated amount |
| 409 | `ACCOUNT_HAS_BALANCE` | Deactivating a bank/cash account that still holds money, without confirmation |
| 403 | `MFA_REQUIRED` | Super Admin signed in without a second factor |
| 403 | `NOT_ADMIN` | Valid admin-project token, but not an active platform admin |
| 503 | `AUTH_NOT_CONFIGURED` | Firebase project or credentials not configured |
| 503 | `DATABASE_NOT_CONFIGURED` | `DATABASE_URL` not set |
| 422 | `ALLOCATION_EXCEEDS_BALANCE` | Allocation > receipt unallocated or invoice balance |
| 422 | `CREDIT_EXCEEDS_INVOICE` | Credit note > creditable amount |
| 429 | `RATE_LIMITED` | |
| 500 | `INTERNAL_ERROR` | Unexpected; includes `requestId` |

---

## 8. Endpoint catalogue

🔒 = requires `Idempotency-Key`. Permission shown in brackets.

### 8.1 Auth & profile
Sign-up, sign-in, password reset and email verification are done by the **Firebase client SDK** (ADR-0002); the API has no login, forgot-password, reset-password or resend-verification endpoints. The client then calls the API with the Firebase ID token.

| Method | Path | Notes |
|---|---|---|
| POST | `/auth/register` | Body `{ fullName, phone? }`. Creates our user record for the signed-in identity (email taken from the token). `201` when created, `200` if this identity is already registered, `409 EMAIL_IN_USE` if another identity has the email. Rate-limited to 10/min per IP. Returns the same body as `/auth/me`. |
| POST | `/auth/logout` | `204`. Revokes refresh tokens at Firebase (all devices). Needs service-account credentials; `503 AUTH_NOT_CONFIGURED` without them. |
| GET | `/auth/me` | `{ user: { id, email, fullName, emailVerified }, memberships: [{ tenantId, legalName, tradingName, tenantStatus, isOwner, role: { id, code, name }, permissions[] }] }` |

### 8.2 Tenants & settings
| Method | Path | Permission |
|---|---|---|
| POST | `/tenants` | registered user — creates the tenant (UAE/AED/Asia-Dubai only for now), Owner membership, default settings and the 10 document sequences; `201` *(Sprint 1)* |
| GET | `/tenants` | own active memberships, same shape as `/auth/me` memberships *(Sprint 1)* |
| GET | `/tenants/:id` | `tenant.view` — `:id` selects the tenant; an `X-Tenant-Id` header, if sent, must match *(Sprint 1)* |
| PATCH | `/tenants/:id` | `tenant.update` — audit row stores only changed fields *(Sprint 1)* |
| POST | `/tenants/:id/complete-onboarding` | `tenant.update` — `400 ONBOARDING_INCOMPLETE` lists missing details (emirate, address); idempotent *(Sprint 2)* |
| GET / PATCH | `/tenants/:id/settings` | `tenant.view` / `tenant.settings.update` — flat key→value object; only known keys with validated values (`apps/api/src/modules/tenants/tenant-defaults.ts`) *(Sprint 2)* |
| GET / PATCH | `/tenants/:id/numbering` | `tenant.view` / `tenant.settings.update` — PATCH `{ sequences: [{ documentType, prefix?, nextNumber?, padding? }] }`; next number can only move forward *(Sprint 2)* |
| PUT | `/tenants/:id/logo` | body `{ documentId }` |

### 8.3 Users, roles, permissions
| Method | Path | Permission |
|---|---|---|
| GET | `/users` | `user.view` — members with role and status *(Sprint 2)* |
| GET | `/users/invitations` | `user.view` — pending, unexpired invitations *(Sprint 2)* |
| POST | `/users/invite` | `user.invite` — `{ email, roleId }`; replaces any pending invite for that email; expires in 7 days. **Until invitation emails exist, the response includes `acceptToken`** for the inviter to share; only its SHA-256 hash is stored. Plan `max_users` check arrives in Sprint 9. *(Sprint 2)* |
| DELETE | `/users/invitations/:invitationId` | `user.invite` — revoke a pending invitation *(Sprint 2)* |
| POST | `/invitations/accept` | registered user with a verified email matching the invitation — body `{ token }`; returns the caller's memberships *(Sprint 2)* |
| PATCH | `/users/:userId` | `user.update` — `{ roleId?, status? }`; only an owner can grant or change owner access; `409 LAST_OWNER` *(Sprint 2)* |
| GET | `/roles` | `role.view` — system and tenant roles with permission codes *(Sprint 2)* |
| POST / PATCH / DELETE | `/roles`, `/roles/:id` | `role.manage` (system roles immutable; in-use roles cannot be deleted) — not built yet |
| GET | `/permissions` | `role.view` *(Sprint 2)* |

### 8.4 Master data
List endpoints take `page`, `pageSize` (≤ 100), `search` (case-insensitive; `%` and `_` are literal), `status=active|inactive|all` (default `active`) and `sort` (`name`, `code`, `createdAt`, `-` for descending), and return `meta`.

| Method | Path | Permission |
|---|---|---|
| GET / POST | `/customers` | `customer.view` / `customer.create` — code optional (auto `CUS-00001`, skipping hand-typed codes); payment terms default to the `sales.default_payment_terms_days` setting; search covers name, code, email, phone, TRN, contact *(Sprint 3)* |
| GET / PATCH | `/customers/:id` | `customer.view` / `customer.update` — deactivate with `{ status: "inactive" }`; there is no delete *(Sprint 3)* |
| GET | `/customers/duplicates?name&email&taxRegistrationNumber&excludeId` | `customer.view` — up to 10 possible duplicates with `matchedOn` (similar name via pg_trgm ≥ 0.6, same email, same TRN); a warning only *(Sprint 3)* |
| POST | `/customers/:id/opening-balance` 🔒 | `customer.update` — `{ amount, asOfDate, dueDate? }`; creates an issued `opening_balance` invoice numbered `OB-<customer code>`, no VAT, one per customer; positive balances only for now *(Sprint 5)* |
| GET | `/customers/:id/outstanding?asOf` | `customer.view` — open invoices with `daysOverdue` and ageing bucket, ageing totals (current, 1–30, 31–60, 61–90, 90+), unallocated receipt credit, net `balance` *(Sprint 5)* |
| GET | `/customers/:id/transactions` | `customer.view` — not built; the statement below covers the history |
| GET | `/customers/:id/statement?from&to` | `customer.view` — opening balance, invoices (debit) and receipts (credit) with running balance, closing balance; cancelled invoices and void receipts are left out. PDF follows with document storage *(Sprint 5)* |
| — | `/suppliers…` | identical set with `supplier.*`; codes `SUP-00001`; payment terms default to 30 days *(Sprint 3)* |
| GET / POST | `/items` | `item.view` / `item.create` — code optional (auto `ITM-00001`); prices are decimal strings; `?itemType=product|service`; default tax code must be one the business can use *(Sprint 3)* |
| GET / PATCH | `/items/:id` | `item.view` / `item.update` *(Sprint 3)* |
| GET / POST / PATCH | `/expense-categories`, `/expense-categories/:id` | `expense.view` / `tenant.settings.update` — 13 defaults per business; rename or deactivate, no delete *(Sprint 3)* |

### 8.5 Quotations
Line input (quotations and invoices): `{ itemId?, description?, quantity, unitPrice?, discountAmount?, taxCodeId? }`. Blanks are filled from the item, then the tenant's default sales tax code. Amounts and quantities are decimal strings. Document-level `documentDiscount` and `pricesIncludeTax` are optional. Totals are always calculated by the server (ACCOUNTING_RULES.md).

| Method | Path | Permission |
|---|---|---|
| GET / POST | `/quotations` | `quotation.view` / `quotation.create` — list filters `status` (incl. derived `expired`), `customerId`, `from`, `to`, `search` (number or customer); expiry defaults to the `sales.quotation_validity_days` setting *(Sprint 4)* |
| GET / PATCH / DELETE | `/quotations/:id` | `quotation.view` / `quotation.update` — draft only; PATCH needs `If-Match: <version>` (`428 VERSION_REQUIRED`, `409 VERSION_CONFLICT`) *(Sprint 4)* |
| POST | `/quotations/:id/send` | `quotation.send` — recalculates, assigns `QUO-…`, fixes contents; refuses if the expiry date has passed *(Sprint 4)* |
| POST | `/quotations/:id/accept` · `/reject` | `quotation.update` — sent only; `409 QUOTATION_EXPIRED` after expiry *(Sprint 4)* |
| POST | `/quotations/:id/convert` 🔒 | `quotation.convert` + `invoice.create` — accepted only; returns the draft invoice (`201`); `409 DUPLICATE` if already converted *(Sprint 4)* |
| GET | `/quotations/:id/pdf` | `quotation.view` — follow-up PR (needs file storage) |
| POST | `/quotations/calculate` | `quotation.create` — preview totals, nothing saved *(Sprint 4)* |

### 8.6 Invoices & credit notes
| Method | Path | Permission |
|---|---|---|
| GET / POST | `/invoices` | `invoice.view` / `invoice.create` — POST creates a draft; due date defaults to invoice date + customer payment terms. List filters `status` (incl. derived `overdue`), `customerId`, `from`, `to`, `search` (number or customer), `sort` *(Sprint 4)* |
| GET / PATCH | `/invoices/:id` | `invoice.view` / `invoice.update` — PATCH draft only, needs `If-Match` *(Sprint 4)* |
| DELETE | `/invoices/:id` | `invoice.update` (draft only) *(Sprint 4)* |
| POST | `/invoices/calculate` | `invoice.create` — preview totals *(Sprint 4)* |
| POST | `/invoices/:id/issue` 🔒 | `invoice.issue` — needs a verified email (`403 EMAIL_NOT_VERIFIED`) *(Sprint 4)* |
| POST | `/invoices/:id/cancel` 🔒 | `invoice.cancel` — body `{ reason }`; only with nothing paid or credited *(Sprint 4)* |
| GET | `/invoices/:id/pdf` | `invoice.view` — returns signed URL — follow-up PR |
| POST | `/invoices/:id/credit-notes` | `credit_note.create` (draft) — follow-up PR |
| GET / PATCH | `/credit-notes/:id` | `invoice.view` / `credit_note.create` — follow-up PR |
| POST | `/credit-notes/:id/issue` 🔒 · `/void` 🔒 | `credit_note.issue` / `credit_note.void` — follow-up PR |
| GET | `/credit-notes/:id/pdf` | `invoice.view` — follow-up PR |

**`POST /invoices/:id/issue` – sequence (as built)**
1. Tenant, permission and idempotency checks; verified email required.
2. Lock the invoice row (`FOR UPDATE`); require `status = draft`.
3. Check the customer is active.
4. Recalculate lines and totals on the server, with the rates in force on `invoiceDate` and the VAT-registration rules.
5. Allocate the number from `document_sequences`.
6. Replace the lines with the fresh snapshot; write output `tax_transaction_lines`.
7. Set `issued`, the snapshots, `issued_at` and `is_tax_invoice`. A database trigger checks the totals equal the lines.
8. Write the audit log.
9. Commit. Response: the full invoice.

*Subscription checks arrive in Sprint 9.*

### 8.7 Receipts
| Method | Path | Permission |
|---|---|---|
| GET | `/receipts` | `receipt.view` — filters `customerId`, `paymentMethod`, `status=posted\|void\|all`, `from`, `to`, `search` (number, reference, customer) *(Sprint 5)* |
| POST | `/receipts` 🔒 | `receipt.create` — body may include `allocations[]`; what isn't allocated stays as customer credit *(Sprint 5)* |
| GET | `/receipts/:id` | `receipt.view` — with allocations (including reversed ones) *(Sprint 5)* |
| POST | `/receipts/:id/allocate` 🔒 | `receipt.allocate` — allocate the unallocated balance *(Sprint 5)* |
| POST | `/receipts/:id/void` 🔒 | `receipt.void` — `{ reason }`; reverses allocations and posts a bank reversal *(Sprint 5)* |
| GET | `/receipts/:id/pdf` | `receipt.view` — follows with document storage |

**`POST /receipts` – request**
```json
{
  "customerId": "…", "receiptDate": "2026-11-06", "paymentMethod": "bank_transfer",
  "bankAccountId": "…", "amount": "600.00", "reference": "TT-8812",
  "allocations": [ { "invoiceId": "…", "amount": "600.00" } ]
}
```
**Rules (as built)**
- Amounts have at most 2 decimals and must be greater than zero.
- `paymentMethod: cash` must go to a cash account, and every other method to a bank account.
- Each allocation must be one of this customer's issued or partially paid invoices, and must be ≤ that invoice's balance. The total must be ≤ the receipt's unallocated amount. Breaking either limit gives `422 ALLOCATION_EXCEEDS_BALANCE`.

**Sequence**
1. Validate the customer and the account.
2. Take the receipt number and insert the receipt.
3. Insert the bank transaction (+1).
4. Lock the target invoices `FOR UPDATE`, in id order so concurrent receipts can't deadlock.
5. Check the limits, then insert the allocations.
6. Update each invoice's `amount_paid` and status (issued → partially_paid → paid).
7. Write the audit log, then commit.

### 8.8 Purchases, supplier payments, expenses
| Method | Path | Permission |
|---|---|---|
| GET / POST | `/purchases` | `purchase.view` / `purchase.create` — POST creates a draft bill; lines are like invoice lines plus optional `expenseCategoryId`; prices default to the item's purchase cost and VAT to the tenant's purchase code; due date from supplier terms. List filters `status` (incl. derived `overdue`), `supplierId`, `from`, `to`, `search` (our reference, supplier invoice number, supplier) *(Sprint 6)* |
| GET | `/purchases/duplicates?supplierId&supplierInvoiceNumber&excludeId` | `purchase.view` — other non-void bills with that supplier invoice number (PUR-002 warning) *(Sprint 6)* |
| GET / PATCH / DELETE | `/purchases/:id` | draft edit (`If-Match`) / delete *(Sprint 6)* |
| POST | `/purchases/:id/post` 🔒 · `/void` 🔒 | `purchase.post` / `purchase.void` — post assigns `BILL-…` and writes input VAT (recoverable only for VAT-registered businesses and recoverable codes; reverse charge writes matching input and output rows); a supplier invoice number already posted for the supplier gives `409 DUPLICATE`; void needs nothing paid *(Sprint 6)* |
| GET / POST | `/supplier-payments` 🔒 | `supplier_payment.view` / `supplier_payment.create` — mirror of receipts: allocations to the supplier's posted bills, `422` over-allocation, money out of the account (−1) *(Sprint 6)* |
| GET | `/supplier-payments/:id` | `supplier_payment.view` *(Sprint 6)* |
| POST | `/supplier-payments/:id/allocate` 🔒 · `/void` 🔒 | `supplier_payment.create` / `supplier_payment.void` *(Sprint 6)* |
| POST | `/suppliers/:id/opening-balance` 🔒 | `supplier.update` — posted `opening_balance` bill `OB-<supplier code>`, no VAT, one per supplier *(Sprint 6)* |
| GET | `/suppliers/:id/outstanding?asOf` · `/statement?from&to` | `supplier.view` — ageing of open bills, unallocated payments, balance; statement with running balance owed *(Sprint 6)* |
| GET / POST | `/expenses` | `expense.view` / `expense.create` — POST creates a draft. Only `amount` and `categoryId` are required: the date defaults to today, the account to the business's cash account, the method to the account type, the VAT code to the purchase default, the description to the category; `amountIncludesTax` defaults to `true` (EXP-006) *(Sprint 6)* |
| POST | `/expenses/quick` 🔒 | `expense.create` + `expense.post` — create and post in one call (EXP-005) *(Sprint 6)* |
| GET / PATCH / DELETE | `/expenses/:id` | draft only; PATCH needs `If-Match` *(Sprint 6)* |
| POST | `/expenses/:id/post` 🔒 · `/void` 🔒 | `expense.post` / `expense.void` — post assigns `EXP-…`, takes the money out of the account and writes input VAT; void puts it back and reverses the VAT *(Sprint 6)* |

### 8.9 Banking
| Method | Path | Permission |
|---|---|---|
| GET / POST | `/bank-accounts` | `bank.view` / `bank.manage` (`accountType: bank\|cash`); only the last 4 digits of an account number or IBAN are accepted; every business starts with a Cash account *(Sprint 5)* |
| GET / PATCH | `/bank-accounts/:id` | includes computed `balance`; the opening balance is fixed once the account has transactions; deactivating an account with a non-zero balance needs `confirmNonZeroBalance: true` (`409 ACCOUNT_HAS_BALANCE`) *(Sprints 5, 7)* |
| GET | `/bank-accounts/:id/transactions?from&to&page&pageSize` | `bank.view` — `{ account, openingBalance, closingBalance, totalIn, totalOut, entries[] (each with running balance), pagination }`; the running balance is correct on every page *(Sprint 7)* |
| GET | `/bank-accounts/:id/statement?from&to&format=pdf\|xlsx` | `report.export` — with the Sprint 8 export framework |
| GET | `/bank-transactions` | `bank.view` — all accounts, newest first; filters `bankAccountId`, `type`, `from`, `to`, `search` (reference, description) *(Sprint 7)* |
| POST | `/bank-transactions` 🔒 | `bank.transaction.create` — `{ bankAccountId, type: deposit\|withdrawal, amount, transactionDate?, reference?, description }` *(Sprint 7)* |
| POST | `/bank-transactions/:id/reverse` 🔒 | `bank.transaction.create` — `{ reason }`; manual deposits/withdrawals only, once; entries from documents are reversed by voiding the document *(Sprint 7)* |
| GET / POST | `/bank-transfers` 🔒 | `bank.view` / `bank.transfer.create` — creates `TRF-…` plus a `transfer_out` and a `transfer_in` entry atomically; accounts must differ, be active and share a currency *(Sprint 7)* |
| POST | `/bank-transfers/:id/void` 🔒 | `bank.transfer.create` — `{ reason }`; reverses both legs *(Sprint 7)* |

### 8.10 Tax
| Method | Path | Permission |
|---|---|---|
| GET / PATCH | `/tax/settings` | `tax.view` / `tax.settings.update` — registering needs a 15-digit TRN; switching registration resets default codes (registered: SR/SR; not registered: OS/SR-NR) unless given; unregistered businesses can only default sales to an out-of-scope code *(Sprint 2)* |
| GET | `/tax/codes` | `tax.view` — country defaults + tenant codes with the rate in force today *(Sprint 2)* |
| POST | `/tax/codes` | `tax.settings.update` — tenant-specific code with its first rate *(Sprint 2)* |
| GET | `/tax/periods?count` | `tax.view` — the business's VAT periods, most recent first, aligned to the reporting frequency and start month *(Sprint 8)* |
| GET | `/tax/summary?periodStart&periodEnd` | `report.tax` |
| GET | `/tax/transactions?from&to&taxCode&direction` | `report.tax` |

### 8.11 Reports
All reports run in the request transaction as the RLS-restricted role and read **posted documents only**: drafts, cancelled invoices, void documents and opening balances are left out (DSH-003). Date-range reports take `from` and `to` (default: the current calendar month in the business's timezone). Detail reports also take `page` and `pageSize` (≤ 200).

Every report returns `{ title, from, to | asOf, columns[], rows[], totals, pagination? }` plus report-specific fields. Add **`format=xlsx`** to download the same rows and totals as an Excel file, so exported figures equal on-screen ones (RPT-101). Exports return up to 50,000 rows and need `report.export` as well as the report's permission. **PDF export** comes with document storage. *(Sprint 8)*

| Path | Permission | Notes |
|---|---|---|
| `/reports/dashboard?period=today|week|month|quarter|year|custom&from&to` | `tenant.view` | Headline figures; outstanding and bank/cash balances as at the period end; `links` to the report behind each figure (DSH-004) |
| `/reports/sales` | `report.sales` | Issued invoices: net, VAT, total, paid, balance; `customerId`, `search`, `sort` |
| `/reports/quotations` | `report.sales` | `customerId`, `status` (expired is derived) |
| `/reports/collections` | `report.sales` | Posted receipts; `customerId`, `paymentMethod` |
| `/reports/receivables?asOf` | `report.sales` | Per customer: not yet due, 1–30, 31–60, 61–90, 90+, total, unapplied receipts, net |
| `/reports/purchases` | `report.purchases` | Posted bills: net, VAT, recoverable VAT, total, balance; `supplierId`, `categoryId`, `search` |
| `/reports/expenses` | `report.purchases` | Posted expenses with a `byCategory` summary; `categoryId` |
| `/reports/payables?asOf` | `report.purchases` | Per supplier ageing, like receivables |
| `/reports/bank` · `/reports/cash` | `report.banking` | Per account: opening, money in, money out, closing |
| `/reports/vat-summary` | `report.tax` | Output and input VAT by treatment (standard, zero-rated, exempt, out of scope, reverse charge), recoverable and non-recoverable input VAT, `netVatPayable` (negative = refundable); rows by tax code |
| `/reports/vat-transactions` | `report.tax` | Every posted VAT row with its document reference; `direction`, `taxCodeId` |
| `/reports/profit-loss` | `report.profit_loss` | Management estimate (ACCOUNTING_RULES.md §7): income, cost of sales, gross profit, operating and other expenses by category, net profit |
| `/customers/:id/statement` · `/suppliers/:id/statement` | `customer.view` / `supplier.view` | See §8.4 and §8.8 |

**Dashboard response (test pack B, February 2026)**
```json
{
  "period": "custom", "from": "2026-02-01", "to": "2026-02-28", "currency": "AED",
  "sales": "1000.00", "collections": "600.00", "receivablesOutstanding": "450.00",
  "purchases": "200.00", "expenses": "100.00", "payablesOutstanding": "210.00",
  "cashBalance": "-100.00", "bankBalance": "10600.00",
  "outputVat": "50.00", "inputVat": "10.00", "netVatPayable": "40.00",
  "estimatedProfit": "700.00",
  "links": { "sales": "/reports/sales?from=2026-02-01&to=2026-02-28", "…": "…" }
}
```

### 8.12 Documents
| Method | Path | Notes |
|---|---|---|
| POST | `/documents/upload-url` | `{ filename, mimeType, fileSize }` → `{ documentId, uploadUrl, headers, expiresAt }`; rejects bad type/size |
| POST | `/documents/confirm-upload` | `{ documentId, entityType, entityId }`; HEADs object, sniffs magic bytes, marks `available`, creates link |
| GET | `/documents/:id/download-url` | 5-min signed URL; checks tenant + entity permission |
| GET | `/documents?entityType&entityId` | list attachments |
| DELETE | `/documents/:id` | only if linked entity is still draft, or `document.delete` on posted (soft delete, audited) |

### 8.13 Subscription (tenant side)
Every new business starts a 14-day **trial**. When a trial or paid period ends, the subscription is `past_due` for a grace period (default 7 days), then `suspended`. Status is worked out from today's date on every request, so enforcement doesn't depend on the nightly job.

A **suspended or cancelled** business, or one suspended by a Super Admin, gets `402 SUBSCRIPTION_INACTIVE` on every write. Reads and exports still work, and routes marked `@AllowWhenSuspended()` still accept writes (SUB-005).

**Plan limits** give `402 PLAN_LIMIT_REACHED`:
- `max_users`, counting active members plus pending invitations, checked on invite;
- `max_invoices_month`, counting invoices issued this calendar month, checked on issue.

| Method | Path | Permission |
|---|---|---|
| GET | `/subscription` | `subscription.view` — plan, effective status, trial/period/grace dates, limits, usage, recent payments, open requests *(Sprint 9)* |
| GET | `/subscription/plans` | `subscription.view` — active paid plans with their limits *(Sprint 9)* |
| POST | `/subscription/change-request` | `subscription.manage` — `{ planId, billingCycle, note? }`; allowed while suspended; a Super Admin handles it (manual MVP flow) *(Sprint 9)* |

### 8.14 Audit
| GET | `/audit-logs?entityType&entityId&userId&from&to` | `audit.view` |
|---|---|---|

### 8.15 Super Admin (`/api/v1/admin`)
**Sign-in.** The admin API has its own pipeline, separate from the tenant one:
- tokens come from a **separate Firebase project** (`ADMIN_FIREBASE_PROJECT_ID`), so tenant tokens give `401`, and admin tokens give `401` on the business API;
- **MFA is required** (`403 MFA_REQUIRED`);
- the caller must be an active row in `platform_admins` (`403 NOT_ADMIN`).

**Database access.** Every request runs as the `invoiceflow_admin` database role. It can read businesses, users, memberships, subscriptions and invoice counts, and nothing else of a business's data.

**Audit.** Every change, and every look at one business, is audited as `super_admin` (AUD-004).

**First admin.** Bootstrap the first Super Admin with one SQL insert into `platform_admins` (`auth_provider = 'firebase-admin'`, `auth_provider_id` = their uid in the admin Firebase project). They can then add others through `POST /admins`.

| Method | Path | Notes |
|---|---|---|
| GET | `/me` | the signed-in admin |
| GET | `/dashboard` | businesses by status, subscriptions by status and plan, estimated MRR (annual ÷ 12), signups in the last 30 days, active users, open requests |
| GET | `/tenants?search&status&page&pageSize` | businesses with plan, effective status and member count; no business data |
| GET | `/tenants/:id?reason=…` | **reason required**, audited as `admin.tenant_viewed`; owners, subscriptions, payments, usage |
| PATCH | `/tenants/:id/status` | `{ status: active\|suspended, reason }` |
| GET | `/subscriptions?status&planCode` | with effective status |
| PATCH | `/subscriptions/:id` | `{ planId?, billingCycle?, trialEndDate?, graceDays?, status?, reason }` |
| POST | `/subscriptions/:id/payments` | `{ amount, paymentReference, paymentDate?, planId?, billingCycle? }` — activates for one period, starting after the paid-up date when paying early, otherwise today |
| GET / POST / PATCH | `/plans`, `/plans/:id` | prices, trial days, status (retired plans aren't offered), `features[]` (`max_users`, `max_invoices_month`, `custom_reports`; limit `null` = unlimited) |
| GET / PATCH | `/subscription-requests`, `/subscription-requests/:id` | open, done or declined |
| GET | `/audit-logs?tenantId&actorType&action` | platform and tenant events |
| POST | `/jobs/subscription-lifecycle` | saves today's effective status on every subscription; idempotent. **A daily scheduler still needs setting up at deployment.** |
| GET / POST | `/admins` | list; add `{ authProviderId, email, fullName }` |

*Not built yet: assisted tenant creation (`POST /tenants`) and `/platform-reports`. The Next.js admin portal screens follow.*

---

## 9. PDF generation

- HTML templates (Handlebars) per document type and locale, rendered by a Chromium worker into PDF, stored in object storage under `tenants/{id}/pdf/{type}/{docId}-{version}.pdf`.
- Issued documents: PDF generated once on issue and cached; regenerated only if template version changes (same data).
- Tax invoice layout (VAT-registered): "Tax Invoice" title, seller TRN, customer TRN where applicable, per-line VAT rate and amount, totals in AED. **Layout to be verified against UAE requirements (TAX_RULES_UAE.md).**
- Share: app obtains signed URL and uses Android share sheet.

## 10. Observability and operations

- Every request has `requestId` (returned in `X-Request-Id`, included in errors and audit).
- Structured logs: `level, ts, requestId, tenantId, userId, route, status, durationMs`.
- Alerts: 5xx rate > 1%, p95 > 1 s, reconciliation-job mismatch (P1 alert), failed backups, queue backlog.
- Backups: Neon PITR + weekly logical dump to separate storage; restore drill each release (TEST_PLAN).
- Cost guardrails: Neon autosuspend in dev/staging, storage lifecycle rules, budget alerts.

## 11. Mobile app architecture (Flutter)

```
apps/mobile/lib/
  core/        # api client (generated), auth, tenant context, money formatting, errors, theme, l10n
  data/        # repositories, local draft store (drift)
  features/    # home, sales/{quotations,invoices,receipts,customers}, purchases/{bills,payments,expenses,suppliers},
               # banking, reports, settings, onboarding, subscription
  shared/      # widgets: amount field, date field, status badge, party picker, line editor
```
- State: Riverpod; navigation: `go_router` with bottom nav shell (Home, Sales, Purchases, Banking, More).
- Money: `decimal` package; display via `intl` with tenant currency.
- Drafts: autosaved locally every few seconds and synced as server drafts on save; recover prompt on reopen.
- Totals shown live using `/calculate` endpoints (debounced) — server remains authoritative.
- Strings externalised (ARB) from day one; RTL-safe layouts.
