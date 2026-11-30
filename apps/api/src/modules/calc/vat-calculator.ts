import { Decimal } from 'decimal.js';
import type { TaxTreatment } from '../../infrastructure/db/schema/index.js';

/**
 * Document and VAT calculation (ARCHITECTURE_AND_API.md §5, ACCOUNTING_RULES.md).
 *
 * ASSUMPTION PENDING TAX-ADVISER CONFIRMATION (PRD D-11): VAT is calculated per line, rounded
 * half-up to 2 decimals; document VAT is the sum of line VAT.
 *
 * Pure functions: no database, no clock. All money in and out is a decimal string; JS numbers
 * are never used for money.
 */

const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
type Dec = InstanceType<typeof D>;

const round2 = (d: Dec): Dec => d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const money = (d: Dec): string => round2(d).toFixed(2);

export interface CalcLineInput {
  quantity: string;
  unitPrice: string;
  /** Line discount as an amount (same basis as the unit price). */
  discountAmount?: string;
  /** Percent, e.g. "5" or "5.0000". */
  taxRate: string;
  taxTreatment: TaxTreatment;
}

export interface CalcInput {
  lines: CalcLineInput[];
  /** Whole-document discount amount, spread over lines in proportion to their value. */
  documentDiscount?: string;
  /** When true, unit prices and discounts already include VAT (EXP-006, test A7). */
  pricesIncludeTax?: boolean;
}

export interface CalcLineResult {
  /** quantity × unit price, rounded to 2 decimals. */
  gross: string;
  lineDiscount: string;
  documentDiscountShare: string;
  /** Amount VAT is calculated on (excludes VAT). */
  taxableAmount: string;
  taxRate: string;
  /** VAT charged on the document. Zero for zero-rated, exempt, out-of-scope and reverse charge. */
  taxAmount: string;
  /** VAT the buyer self-accounts for under reverse charge (never added to the total). */
  selfAssessedTax: string;
  /** taxableAmount + taxAmount. */
  lineTotal: string;
}

export interface CalcResult {
  lines: CalcLineResult[];
  /** Σ gross. In VAT-inclusive mode this includes VAT. */
  subtotal: string;
  /** Σ line discounts + document discount. */
  discountAmount: string;
  /** Σ taxable amounts (always excludes VAT). */
  taxableTotal: string;
  taxAmount: string;
  /** Σ line totals: what the customer pays. */
  totalAmount: string;
  pricesIncludeTax: boolean;
}

export class CalculationError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

const NO_CHARGE: ReadonlySet<TaxTreatment> = new Set([
  'zero_rated',
  'exempt',
  'out_of_scope',
  'reverse_charge',
]);

function parse(value: string | undefined, field: string, { positive = false } = {}): Dec {
  if (value === undefined || value === '') return new D(0);
  let d: Dec;
  try {
    d = new D(value);
  } catch {
    throw new CalculationError(field, 'Enter a valid number');
  }
  if (!d.isFinite()) throw new CalculationError(field, 'Enter a valid number');
  if (d.isNegative()) throw new CalculationError(field, 'Cannot be negative');
  if (positive && d.isZero()) throw new CalculationError(field, 'Must be greater than zero');
  return d;
}

/**
 * Spreads `amount` over `bases` in proportion, rounding each share to 2 decimals and giving the
 * rounding remainder to the largest base so the shares add up exactly.
 */
function allocate(amount: Dec, bases: Dec[]): Dec[] {
  const total = bases.reduce((a, b) => a.plus(b), new D(0));
  if (amount.isZero() || total.isZero()) return bases.map(() => new D(0));
  const shares = bases.map((b) => round2(amount.times(b).dividedBy(total)));
  const remainder = amount.minus(shares.reduce((a, b) => a.plus(b), new D(0)));
  if (!remainder.isZero()) {
    let largest = 0;
    bases.forEach((b, i) => {
      if (b.greaterThan(bases[largest]!)) largest = i;
    });
    shares[largest] = shares[largest]!.plus(remainder);
  }
  return shares;
}

export function calculateDocument(input: CalcInput): CalcResult {
  if (input.lines.length === 0) throw new CalculationError('lines', 'Add at least one line');
  const inclusive = input.pricesIncludeTax === true;

  const prepared = input.lines.map((line, i) => {
    const quantity = parse(line.quantity, `lines.${i}.quantity`, { positive: true });
    const unitPrice = parse(line.unitPrice, `lines.${i}.unitPrice`);
    const discount = round2(parse(line.discountAmount, `lines.${i}.discountAmount`));
    const rate = parse(line.taxRate, `lines.${i}.taxRate`);
    if (rate.greaterThan(100)) {
      throw new CalculationError(`lines.${i}.taxRate`, 'A tax rate cannot exceed 100%');
    }
    const gross = round2(quantity.times(unitPrice));
    if (discount.greaterThan(gross)) {
      throw new CalculationError(
        `lines.${i}.discountAmount`,
        'The discount cannot be more than the line amount',
      );
    }
    return { gross, discount, afterLineDiscount: gross.minus(discount), rate, line };
  });

  const documentDiscount = round2(parse(input.documentDiscount, 'documentDiscount'));
  const discountable = prepared.reduce((a, p) => a.plus(p.afterLineDiscount), new D(0));
  if (documentDiscount.greaterThan(discountable)) {
    throw new CalculationError(
      'documentDiscount',
      'The discount cannot be more than the document amount',
    );
  }
  const shares = allocate(
    documentDiscount,
    prepared.map((p) => p.afterLineDiscount),
  );

  const lines: CalcLineResult[] = prepared.map((p, i) => {
    const share = shares[i]!;
    const amount = p.afterLineDiscount.minus(share);
    const charges = !NO_CHARGE.has(p.line.taxTreatment) && p.rate.greaterThan(0);
    const factor = p.rate.dividedBy(100);

    let taxable: Dec;
    let tax: Dec;
    if (inclusive && charges) {
      // VAT is inside the amount: extract it (A7: 105.00 at 5% → 100.00 + 5.00).
      taxable = round2(amount.dividedBy(factor.plus(1)));
      tax = amount.minus(taxable);
    } else {
      taxable = amount;
      tax = charges ? round2(taxable.times(factor)) : new D(0);
    }
    const selfAssessed =
      p.line.taxTreatment === 'reverse_charge' ? round2(taxable.times(factor)) : new D(0);

    return {
      gross: money(p.gross),
      lineDiscount: money(p.discount),
      documentDiscountShare: money(share),
      taxableAmount: money(taxable),
      taxRate: p.rate.toFixed(4),
      taxAmount: money(tax),
      selfAssessedTax: money(selfAssessed),
      lineTotal: money(taxable.plus(tax)),
    };
  });

  const sum = (key: keyof CalcLineResult) => lines.reduce((a, l) => a.plus(l[key]), new D(0));
  const lineDiscounts = sum('lineDiscount');

  return {
    lines,
    subtotal: money(sum('gross')),
    discountAmount: money(lineDiscounts.plus(documentDiscount)),
    taxableTotal: money(sum('taxableAmount')),
    taxAmount: money(sum('taxAmount')),
    totalAmount: money(sum('lineTotal')),
    pricesIncludeTax: inclusive,
  };
}
