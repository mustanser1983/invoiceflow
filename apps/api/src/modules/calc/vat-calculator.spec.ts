import { calculateDocument, CalculationError, type CalcLineInput } from './vat-calculator.js';

const SR = { taxRate: '5', taxTreatment: 'standard' } as const;
const ZR = { taxRate: '0', taxTreatment: 'zero_rated' } as const;
const EX = { taxRate: '0', taxTreatment: 'exempt' } as const;
const OS = { taxRate: '0', taxTreatment: 'out_of_scope' } as const;

const line = (
  quantity: string,
  unitPrice: string,
  tax: Pick<CalcLineInput, 'taxRate' | 'taxTreatment'>,
  discountAmount?: string,
): CalcLineInput => ({
  quantity,
  unitPrice,
  discountAmount,
  ...tax,
});

/** Financial test pack, section A (SPRINT_BACKLOG.md §4). Amounts in AED. */
describe('VAT calculator — financial test pack A', () => {
  it('A1: 1 × 1,000.00 standard rated', () => {
    const r = calculateDocument({ lines: [line('1', '1000', SR)] });
    expect(r).toMatchObject({ subtotal: '1000.00', taxAmount: '50.00', totalAmount: '1050.00' });
    expect(r.lines[0]).toMatchObject({ taxableAmount: '1000.00', taxRate: '5.0000' });
  });

  it('A2: 3 × 33.33 rounds VAT half-up per line (4.9995 → 5.00)', () => {
    const r = calculateDocument({ lines: [line('3', '33.33', SR)] });
    expect(r).toMatchObject({ subtotal: '99.99', taxAmount: '5.00', totalAmount: '104.99' });
  });

  it('A3: line discount before VAT', () => {
    const r = calculateDocument({ lines: [line('2', '500', SR, '100')] });
    expect(r).toMatchObject({
      subtotal: '1000.00',
      discountAmount: '100.00',
      taxableTotal: '900.00',
      taxAmount: '45.00',
      totalAmount: '945.00',
    });
  });

  it('A4: zero rated', () => {
    const r = calculateDocument({ lines: [line('1', '1000', ZR)] });
    expect(r).toMatchObject({ taxAmount: '0.00', totalAmount: '1000.00' });
  });

  it('A5: exempt', () => {
    const r = calculateDocument({ lines: [line('1', '1000', EX)] });
    expect(r).toMatchObject({ taxAmount: '0.00', totalAmount: '1000.00' });
  });

  it('A6: mixed standard and zero rated', () => {
    const r = calculateDocument({ lines: [line('1', '1000', SR), line('1', '500', ZR)] });
    expect(r).toMatchObject({ subtotal: '1500.00', taxAmount: '50.00', totalAmount: '1550.00' });
  });

  it('A7: VAT-inclusive 105.00 extracts 100.00 + 5.00', () => {
    const r = calculateDocument({ lines: [line('1', '105', SR)], pricesIncludeTax: true });
    expect(r.lines[0]).toMatchObject({
      taxableAmount: '100.00',
      taxAmount: '5.00',
      lineTotal: '105.00',
    });
    expect(r).toMatchObject({ taxableTotal: '100.00', taxAmount: '5.00', totalAmount: '105.00' });
  });

  it('A8: out of scope (unregistered business) charges nothing', () => {
    const r = calculateDocument({ lines: [line('1', '1000', OS)] });
    expect(r).toMatchObject({ taxAmount: '0.00', totalAmount: '1000.00' });
  });

  it('A9: uses whatever rate it is given (rate lookup by date happens outside)', () => {
    expect(calculateDocument({ lines: [line('1', '1000', SR)] }).taxAmount).toBe('50.00');
    expect(
      calculateDocument({ lines: [line('1', '1000', { taxRate: '6', taxTreatment: 'standard' })] })
        .taxAmount,
    ).toBe('60.00');
  });
});

describe('VAT calculator — rules', () => {
  it('spreads a document discount in proportion and the shares add up exactly', () => {
    const r = calculateDocument({
      lines: [line('1', '100', SR), line('1', '100', SR), line('1', '100', SR)],
      documentDiscount: '10',
    });
    const shares = r.lines.map((l) => l.documentDiscountShare);
    expect(shares.reduce((a, s) => a + Math.round(Number(s) * 100), 0)).toBe(1000);
    // Line-level rounding (D-11): 96.67 × 5% = 4.8335 → 4.83 on each line, so VAT is 14.49,
    // not the 14.50 that rounding the document total would give. Pending adviser confirmation.
    expect(r).toMatchObject({
      discountAmount: '10.00',
      taxableTotal: '290.00',
      taxAmount: '14.49',
    });
  });

  it('gives the rounding remainder of a document discount to the largest line', () => {
    // 0.02 over 1 : 2 : 1 rounds to 0.01 + 0.01 + 0.01 = 0.03; the extra 0.01 comes off the
    // largest line so the shares total exactly 0.02.
    const r = calculateDocument({
      lines: [line('1', '1', OS), line('1', '2', OS), line('1', '1', OS)],
      documentDiscount: '0.02',
    });
    expect(r.lines.map((l) => l.documentDiscountShare)).toEqual(['0.01', '0.00', '0.01']);
    expect(r.discountAmount).toBe('0.02');
    expect(r.totalAmount).toBe('3.98');
  });

  it('tracks reverse-charge VAT without adding it to the total', () => {
    const r = calculateDocument({
      lines: [line('1', '1000', { taxRate: '5', taxTreatment: 'reverse_charge' })],
    });
    expect(r.lines[0]).toMatchObject({ taxAmount: '0.00', selfAssessedTax: '50.00' });
    expect(r.totalAmount).toBe('1000.00');
  });

  it('keeps the totals equal to the sum of line totals', () => {
    const r = calculateDocument({
      lines: [line('7', '13.37', SR, '2.5'), line('0.333', '19.99', ZR), line('2', '0.05', SR)],
      documentDiscount: '3.33',
    });
    const sum = r.lines.reduce((a, l) => a + Math.round(Number(l.lineTotal) * 100), 0);
    expect(Math.round(Number(r.totalAmount) * 100)).toBe(sum);
  });

  it('never uses binary floating point (0.1 × 3)', () => {
    expect(calculateDocument({ lines: [line('3', '0.1', OS)] }).totalAmount).toBe('0.30');
  });

  it.each([
    [{ lines: [] }, 'lines'],
    [{ lines: [line('0', '10', SR)] }, 'lines.0.quantity'],
    [{ lines: [line('1', '-10', SR)] }, 'lines.0.unitPrice'],
    [{ lines: [line('1', 'abc', SR)] }, 'lines.0.unitPrice'],
    [{ lines: [line('1', 'Infinity', SR)] }, 'lines.0.unitPrice'],
    [{ lines: [line('1', '10', SR, '11')] }, 'lines.0.discountAmount'],
    [{ lines: [line('1', '10', SR)], documentDiscount: '11' }, 'documentDiscount'],
    [{ lines: [line('1', '10', { taxRate: '101', taxTreatment: 'standard' })] }, 'lines.0.taxRate'],
  ])('rejects invalid input %#', (input, field) => {
    expect(() => calculateDocument(input)).toThrow(CalculationError);
    try {
      calculateDocument(input);
    } catch (e) {
      expect((e as CalculationError).field).toBe(field);
    }
  });
});
