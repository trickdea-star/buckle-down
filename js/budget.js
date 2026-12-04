// Budget math. All money is integer cents; all dates are local calendar days.

export const FREQS = {
  weekly: { label: 'Every week', perYear: 52 },
  biweekly: { label: 'Every 2 weeks', perYear: 26 },
  semimonthly: { label: 'Twice a month', perYear: 24 },
  monthly: { label: 'Once a month', perYear: 12 },
};

// ---------- money ----------
export function toCents(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

export function toInput(c) {
  return c == null ? '' : (c / 100).toFixed(2).replace(/\.00$/, '');
}

const usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function money(c) {
  if (c == null) return '$ —';
  return (c % 100 === 0 ? usd0 : usd2).format(c / 100);
}

// A monthly bill, set aside in equal weekly pieces: 12 months = 52 weeks.
export const monthlyToWeekly = (c) => Math.round((c * 12) / 52);
export const weeklyToMonthly = (c) => Math.round((c * 52) / 12);
export const plannedWeekly = (amount, freq) =>
  amount == null ? 0 : Math.round((amount * FREQS[freq].perYear) / 52);

// ---------- dates ----------
export const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
export const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
export const addMonths = (d, n) => new Date(d.getFullYear(), d.getMonth() + n, 1);
export const daysBetween = (a, b) => Math.round((day(b) - day(a)) / 86400000);
const mod = (a, n) => ((a % n) + n) % n;

export function parseISO(s) {
  if (!s) return null;
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function iso(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const monthKey = (d) => iso(d).slice(0, 7);
export const monthName = (d) => d.toLocaleDateString('en-US', { month: 'long' });

// The bill's due date in a given month; day 31 becomes the last day of a short month.
export function dueDate(year, month, dueDay) {
  const last = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(dueDay, last));
}

export function firstDueOnOrAfter(dueDay, t) {
  const d = dueDate(t.getFullYear(), t.getMonth(), dueDay);
  return d >= day(t) ? d : dueDate(t.getFullYear(), t.getMonth() + 1, dueDay);
}

// The earliest unpaid due date for a bill. days < 0 means it's late.
export function billStatus(bill, t) {
  if (!bill.dueDay) return null;
  t = day(t);
  const since = bill.since || monthKey(firstDueOnOrAfter(bill.dueDay, t));
  for (let i = -2; i <= 3; i++) {
    const d = dueDate(t.getFullYear(), t.getMonth() + i, bill.dueDay);
    const k = monthKey(d);
    if (k < since || (bill.paid || []).includes(k)) continue;
    return { date: d, key: k, days: daysBetween(t, d) };
  }
  return null;
}

// ---------- paychecks ----------
// The budget week starts on the weekly payday (the anchor date's weekday).
export function weekStartFor(t, anchorISO) {
  const a = parseISO(anchorISO);
  const wd = a ? a.getDay() : 1;
  t = day(t);
  return addDays(t, -mod(t.getDay() - wd, 7));
}

export function paydayInWeek(anchorISO, freq, ws) {
  const a = parseISO(anchorISO);
  if (!a) return null;
  if (freq === 'weekly') return addDays(ws, mod(daysBetween(ws, a), 7));
  if (freq === 'biweekly') {
    const off = mod(daysBetween(ws, a), 14);
    return off < 7 ? addDays(ws, off) : null;
  }
  return null;
}

export function weekIncome(people, ws) {
  return people.map((p) => ({
    ...p,
    planned: plannedWeekly(p.amount, p.freq),
    payday: paydayInWeek(p.nextPayday, p.freq, ws),
  }));
}

// ---------- debt payoff ----------
export function payoffOrder(cards, method) {
  const live = cards.filter((c) => (c.balance || 0) > 0);
  const byBalance = (a, b) => a.balance - b.balance || b.apr - a.apr;
  const byRate = (a, b) => b.apr - a.apr || a.balance - b.balance;
  return [...live].sort(method === 'snowball' ? byBalance : byRate);
}

// Month by month: add interest, pay every minimum, send the rest of the
// budget to cards in payoff order. A paid-off card's minimum rolls forward
// because the monthly budget stays the same.
export function payoffPlan(cards, extraMonthly, method) {
  const order = payoffOrder(cards, method).map((c) => ({ id: c.id, apr: c.apr || 0, min: c.min || 0, bal: c.balance }));
  const result = { months: 0, interest: 0, paidOff: {}, stuck: false, order: order.map((c) => c.id) };
  if (!order.length) return result;
  const budget = order.reduce((s, c) => s + c.min, 0) + Math.max(0, extraMonthly || 0);
  let m = 0;
  while (order.some((c) => c.bal > 0)) {
    if (m >= 600) {
      result.stuck = true;
      break;
    }
    m++;
    for (const c of order) {
      if (c.bal > 0) {
        const i = Math.round((c.bal * c.apr) / 100 / 12);
        c.bal += i;
        result.interest += i;
      }
    }
    let pool = budget;
    for (const c of order) {
      if (c.bal > 0) {
        const pay = Math.min(c.min, c.bal, pool);
        c.bal -= pay;
        pool -= pay;
      }
    }
    for (const c of order) {
      if (pool <= 0) break;
      if (c.bal > 0) {
        const pay = Math.min(c.bal, pool);
        c.bal -= pay;
        pool -= pay;
      }
    }
    for (const c of order) if (c.bal <= 0 && !result.paidOff[c.id]) result.paidOff[c.id] = m;
  }
  result.months = m;
  return result;
}
