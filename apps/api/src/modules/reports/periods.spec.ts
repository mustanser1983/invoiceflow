import { dashboardRange, monthRange, vatPeriods } from './periods.js';

describe('report periods', () => {
  it('gives the calendar month', () => {
    expect(monthRange('2026-02-14')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(monthRange('2028-02-14')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
  });

  it('gives dashboard periods up to today (weeks start on Monday)', () => {
    const today = '2026-11-26'; // a Thursday
    expect(dashboardRange('today', today)).toEqual({ from: today, to: today });
    expect(dashboardRange('week', today)).toEqual({ from: '2026-11-23', to: today });
    expect(dashboardRange('month', today)).toEqual({ from: '2026-11-01', to: today });
    expect(dashboardRange('quarter', today)).toEqual({ from: '2026-10-01', to: today });
    expect(dashboardRange('year', today)).toEqual({ from: '2026-01-01', to: today });
    expect(dashboardRange('week', '2026-11-23')).toEqual({ from: '2026-11-23', to: '2026-11-23' });
  });

  it('aligns quarterly VAT periods to the start month, across year ends', () => {
    const periods = vatPeriods('quarterly', 2, '2026-01-15', 3);
    expect(periods.map((p) => [p.from, p.to])).toEqual([
      ['2025-11-01', '2026-01-31'],
      ['2025-08-01', '2025-10-31'],
      ['2025-05-01', '2025-07-31'],
    ]);
  });

  it('gives monthly VAT periods', () => {
    expect(vatPeriods('monthly', 1, '2026-03-10', 2).map((p) => p.label)).toEqual([
      '2026-03',
      '2026-02',
    ]);
  });
});
