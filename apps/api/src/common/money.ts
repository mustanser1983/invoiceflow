import { Decimal } from 'decimal.js';

/**
 * Money helpers for services. Amounts are decimal strings everywhere; this is the only place
 * they become numbers-with-arithmetic, and those numbers are decimal.js, never JS `number`.
 */
export const Money = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export type MoneyValue = InstanceType<typeof Money>;

export const m = (value: string | number | MoneyValue | null | undefined): MoneyValue =>
  new Money(value ?? 0);

/** Formats to 2 decimals for API comparisons and messages, e.g. "450.00". */
export const fmt = (value: MoneyValue | string): string => m(value).toFixed(2);

/** Formats to 4 decimals, the storage scale of numeric(19,4). */
export const store = (value: MoneyValue | string): string => m(value).toFixed(4);

export const sum = (values: (string | MoneyValue)[]): MoneyValue =>
  values.reduce<MoneyValue>((a, v) => a.plus(v), m(0));
