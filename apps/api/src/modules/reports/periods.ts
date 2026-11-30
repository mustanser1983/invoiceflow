/** Date helpers for reports. All dates are YYYY-MM-DD strings in the tenant's timezone. */

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

export function monthRange(today: string): { from: string; to: string } {
  const [y, m] = today.split('-').map(Number) as [number, number];
  return { from: iso(y, m, 1), to: iso(y, m, lastDay(y, m)) };
}

/** DSH-002 periods, each running up to and including today. */
export function dashboardRange(
  period: 'today' | 'week' | 'month' | 'quarter' | 'year',
  today: string,
): { from: string; to: string } {
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  switch (period) {
    case 'today':
      return { from: today, to: today };
    case 'week': {
      // Weeks start on Monday.
      const date = new Date(Date.UTC(y, m - 1, d));
      const back = (date.getUTCDay() + 6) % 7;
      date.setUTCDate(date.getUTCDate() - back);
      return { from: date.toISOString().slice(0, 10), to: today };
    }
    case 'month':
      return { from: iso(y, m, 1), to: today };
    case 'quarter':
      return { from: iso(y, Math.floor((m - 1) / 3) * 3 + 1, 1), to: today };
    case 'year':
      return { from: iso(y, 1, 1), to: today };
  }
}

/**
 * VAT return periods (VAT-006), most recent first, aligned to the configured start month:
 * quarterly periods with start month 2 run Feb–Apr, May–Jul, Aug–Oct, Nov–Jan.
 */
export function vatPeriods(
  frequency: 'monthly' | 'quarterly',
  startMonth: number,
  today: string,
  count: number,
): { from: string; to: string; label: string }[] {
  const months = frequency === 'monthly' ? 1 : 3;
  const [y, m] = today.split('-').map(Number) as [number, number];
  // Index of months since year 0, and the start of the period containing today.
  const nowIndex = y * 12 + (m - 1);
  const offset = (((nowIndex - (startMonth - 1)) % months) + months) % months;
  let start = nowIndex - offset;
  const out: { from: string; to: string; label: string }[] = [];
  for (let i = 0; i < count; i++, start -= months) {
    const sy = Math.floor(start / 12);
    const sm = (start % 12) + 1;
    const end = start + months - 1;
    const ey = Math.floor(end / 12);
    const em = (end % 12) + 1;
    out.push({
      from: iso(sy, sm, 1),
      to: iso(ey, em, lastDay(ey, em)),
      label:
        months === 1
          ? `${sy}-${pad(sm)}`
          : `${iso(sy, sm, 1).slice(0, 7)} to ${iso(ey, em, 1).slice(0, 7)}`,
    });
  }
  return out;
}
