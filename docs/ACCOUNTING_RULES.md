# Invoiceflow — Accounting and Calculation Rules (draft)

| | |
|---|---|
| **Status** | **Draft.** Rounding approved (D-11, 2026-11-30). The remaining VAT treatment must be confirmed by an accountant and a UAE tax adviser before production (VAT-009; Sprint 10 tasks S10-2, S10-9). |
| **Version** | 0.1 (Sprint 4) |
| **Code** | `apps/api/src/modules/calc/vat-calculator.ts` (pure, 100% branch coverage) |
| **Related** | [TAX_RULES_UAE.md](TAX_RULES_UAE.md) · [SPRINT_BACKLOG.md](SPRINT_BACKLOG.md) §4 (financial test pack) |

## 1. Principles

1. **The server calculates; the client only displays.** Request bodies can't carry totals (unknown fields are rejected), and every save, send and issue recalculates (INV-002).
2. **Decimal arithmetic only.** Money is `numeric(19,4)` in the database, a decimal string in JSON, and `decimal.js` in code. JavaScript `number` is never used for money.
3. **Lines are snapshots.** Each line stores its description, price, tax code, treatment and rate, so later changes to items or rates never alter a document (ITM-004, VAT-004).
4. **Rates by document date.** The rate in force on the document date applies (test A9). Issuing recalculates with the invoice date's rate, in case a rate changed after drafting.

## 2. Line calculation (VAT-exclusive prices, the default)

```
gross          = round2(quantity × unit price)
after discount = gross − line discount                      (line discount ≤ gross)
taxable        = after discount − share of document discount
VAT            = round2(taxable × rate ÷ 100)               standard-rated codes only
line total     = taxable + VAT
```

- Zero-rated, exempt and out-of-scope lines carry no VAT.
- **Reverse charge:** no VAT is added to the document. The self-assessed VAT (`taxable × rate`) is calculated for reporting but never added to the total.

## 3. VAT-inclusive prices (`pricesIncludeTax`)

The unit price and discounts include VAT, and the VAT is extracted per line:

```
amount   = round2(quantity × unit price) − discounts
taxable  = round2(amount ÷ (1 + rate ÷ 100))
VAT      = amount − taxable
```

Test A7: 105.00 at 5% gives 100.00 + 5.00. In this mode `subtotal` and discounts are VAT-inclusive; `taxableTotal` is always VAT-exclusive.

## 4. Document totals

```
subtotal       = Σ gross
discount       = Σ line discounts + document discount
taxable total  = Σ taxable
VAT            = Σ line VAT
total          = Σ line totals
```

**Document discount.** Spread over lines in proportion to their value after line discounts, each share rounded to 2 decimals. Any rounding remainder goes to (or comes off) the largest line, so the shares add up exactly.

The database checks, when an invoice is issued, that its total and VAT equal the sums of its lines (integrity rule 9).

## 5. Rounding — **approved (D-11, 2026-11-30)**

- **Rule:** round half-up to 2 decimals at line level; document VAT is the sum of rounded line VAT. Confirmed acceptable from a VAT perspective by the product owner on 2026-11-30.
- **Consequence:** document VAT can differ by a few fils from rounding the total. Example: a 10.00 discount over three 100.00 lines leaves 96.67 taxable on each, and VAT is 4.83 × 3 = **14.49**. Rounding 290.00 × 5% would give **14.50**.
- Changing to invoice-total rounding later would be a change request (PRD §8): it changes VAT on existing documents' recalculation and needs a migration plan for drafts.

## 6. Document lifecycle

| Document | Rule |
|---|---|
| Quotation | Draft → sent (gets its number; contents then fixed) → accepted / rejected / expired → converted. A sent quotation past its expiry date is treated as expired; a nightly job will persist that. Quotations never affect balances or VAT. |
| Conversion | Only an accepted quotation, and only once (QUO-008); the database also forbids a second invoice for the same quotation. |
| Invoice draft | Free to edit or delete; edits need the current `version` (`If-Match`). No number yet. |
| Issue | Recalculate → take the next number (no gaps: a failed issue returns its number) → snapshot customer and seller → write output VAT lines → status issued. Needs a verified email. |
| Issued invoice | Database triggers block changing anything except payment/credit counters and cancellation fields, and block deleting it. |
| Cancel | Only with nothing paid or credited, and with a reason. The number is kept. Output VAT is reversed by negative rows; VAT rows are never edited or deleted. |
| Overdue | Derived, not stored: issued or partially paid, past the due date, with a balance left. |

## 7. Management profit and reports (Sprint 8)

**Management P&L (RPT-011).** This is an estimate from recorded documents, not a statutory accrual P&L (PRD §3.12).

- **Income:** issued invoices (issued, partially paid or paid; not cancelled; not opening balances), net of VAT, by invoice date. Credit notes will reduce income when they exist.
- **Costs:**
  - posted bill lines (not opening balances, not void) by bill date;
  - posted expenses by expense date.
  - Each is taken net of VAT, plus any VAT that can't be reclaimed: non-recoverable codes, or any VAT for a business that isn't registered.
- **Grouping:** costs are grouped by expense category and its type: cost of sales, operating or other. Bill lines without a category count as "Purchases (uncategorised)" under cost of sales.
- **Gross profit** = income − cost of sales.
- **Net profit** = gross profit − operating − other.

**Reports in general**
- Reports read posted documents only.
- VAT figures come only from `tax_transaction_lines`. A cancelled or void document adds negative rows dated like the original, so it nets to zero in the same period.
- Outstanding balances use current settlement (all allocations made so far); `asOf` sets which documents count and how overdue they are.

**Test pack B check.** February 2026 gives:

| Figure | Result |
|---|---|
| Sales | 1,000 |
| Output VAT | 50 |
| Collections | 600 |
| Receivables | 450 |
| Purchases | 200 |
| Input VAT | 10 |
| Net VAT | 40 |
| Expenses | 100 |
| Payables | 210 |
| Bank | opening + 600 |
| Cash | −100 |
| Profit | 700 |

All of these are asserted in `apps/api/test/reports.int-spec.ts`.
