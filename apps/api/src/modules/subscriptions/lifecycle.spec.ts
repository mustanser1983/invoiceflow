import {
  canWrite,
  effectiveStatus,
  nextPeriodStart,
  periodEnd,
  type LifecycleFields,
} from './lifecycle.js';

const trial: LifecycleFields = {
  status: 'trialing',
  currentPeriodEnd: '2026-03-15',
  trialEndDate: '2026-03-15',
  graceDays: 7,
};
const active: LifecycleFields = {
  status: 'active',
  currentPeriodEnd: '2026-03-31',
  trialEndDate: null,
  graceDays: 7,
};

describe('subscription lifecycle', () => {
  it('keeps a trial running until its end date, then a grace period, then suspends', () => {
    expect(effectiveStatus(trial, '2026-03-15')).toBe('trialing');
    expect(effectiveStatus(trial, '2026-03-16')).toBe('past_due');
    expect(effectiveStatus(trial, '2026-03-22')).toBe('past_due');
    expect(effectiveStatus(trial, '2026-03-23')).toBe('suspended');
  });

  it('does the same for a paid period', () => {
    expect(effectiveStatus(active, '2026-03-31')).toBe('active');
    expect(effectiveStatus(active, '2026-04-01')).toBe('past_due');
    expect(effectiveStatus(active, '2026-04-08')).toBe('suspended');
  });

  it('respects a stored suspension or cancellation whatever the date', () => {
    expect(effectiveStatus({ ...active, status: 'suspended' }, '2026-03-01')).toBe('suspended');
    expect(effectiveStatus({ ...active, status: 'cancelled' }, '2026-03-01')).toBe('cancelled');
  });

  it('only blocks writes when suspended or cancelled (SUB-005)', () => {
    expect(['trialing', 'active', 'past_due'].map((s) => canWrite(s as never))).toEqual([
      true,
      true,
      true,
    ]);
    expect(canWrite('suspended')).toBe(false);
    expect(canWrite('cancelled')).toBe(false);
  });

  it('computes paid periods, clamping short months', () => {
    expect(periodEnd('2026-03-01', 'monthly')).toBe('2026-03-31');
    expect(periodEnd('2026-01-31', 'monthly')).toBe('2026-02-27');
    expect(periodEnd('2026-03-15', 'annual')).toBe('2027-03-14');
    expect(periodEnd('2024-02-29', 'annual')).toBe('2025-02-27');
  });

  it('starts a new period after the paid-up date when paying early, otherwise today', () => {
    expect(nextPeriodStart(active, '2026-03-20')).toBe('2026-04-01');
    expect(nextPeriodStart(active, '2026-04-10')).toBe('2026-04-10');
    expect(nextPeriodStart(trial, '2026-03-10')).toBe('2026-03-10');
  });
});
