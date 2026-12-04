import * as B from './budget.js';
import { load, save, fresh, normalize, isBackup, uid, loadPending, savePending, loadDevice, saveDevice, clearLocal } from './store.js';
import { applyOp, rebase } from './ops.js';
import { sync, errorText } from './sync.js';

const money = B.money;
let S = load(); // this phone's copy of the budget (shared copy + changes still on their way)
let pending = loadPending(); // changes made here that haven't reached the shared copy yet
const device = loadDevice(); // this phone only: whose phone it is, last category, signed-in household

// ?today=YYYY-MM-DD pretends it's another day (for testing).
const params = new URLSearchParams(location.search);
const today = () => (params.get('today') ? B.parseISO(params.get('today')) : B.day(new Date()));

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const sum = (a) => a.reduce((x, y) => x + (y || 0), 0);
const $ = (s) => document.querySelector(s);
const byId = (list, id) => list.find((x) => x.id === id);
const fmtDay = (d) => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const fmtMonth = (d) => d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

const TABS = ['week', 'bills', 'debt', 'goals', 'setup'];
const tabFromHash = () => (TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'week');
let tab = tabFromHash();

// Every change goes through here: apply it on this phone now, then send it to the shared copy.
function dispatch(op) {
  op.opId = uid() + uid();
  S = applyOp(S, op);
  save(S);
  if (sync.hid) {
    pending.push(op);
    savePending(pending);
    pushPending();
  }
  render();
}

function saveDevice2() {
  saveDevice(device);
}

// ---------- syncing ----------
let pushing = false;
let retryTimer = null;
let syncState = 'idle'; // idle | saving | offline | error

async function pushPending() {
  if (pushing || !pending.length || !sync.hid || !sync.user) return;
  pushing = true;
  clearTimeout(retryTimer);
  const batch = pending.slice();
  setSyncState('saving');
  try {
    await sync.commitOps(batch, applyOp);
    const sent = new Set(batch.map((o) => o.opId));
    pending = pending.filter((o) => !sent.has(o.opId));
    savePending(pending);
    setSyncState('idle');
  } catch (e) {
    console.warn('Sync failed, will retry', e);
    setSyncState(navigator.onLine === false || e.code === 'unavailable' ? 'offline' : 'error');
    retryTimer = setTimeout(pushPending, 10000);
  } finally {
    pushing = false;
  }
  if (pending.length && syncState === 'idle') pushPending();
}

function setSyncState(st) {
  syncState = st;
  const el = $('#syncline');
  if (!el) return;
  const text = {
    saving: '',
    offline: 'No signal: your changes are saved here and will sync when you are back online.',
    error: "Couldn't sync yet. Your changes are saved on this phone; it will keep trying.",
    idle: '',
  }[st];
  el.textContent = text;
  el.hidden = !text;
}

sync.on('remote', ({ state, recentOps }) => {
  const seen = new Set(recentOps);
  pending = pending.filter((o) => !seen.has(o.opId));
  savePending(pending);
  S = normalize(rebase(state, recentOps, pending));
  save(S);
  render();
});

sync.on('error', (e) => {
  console.warn('Sync error', e);
  if (e && e.code === 'permission-denied') setSyncState('error');
});

sync.on('user', (u) => {
  if (u && sync.hid) {
    if (device.uid !== u.uid || device.hid !== sync.hid) {
      device.uid = u.uid;
      device.hid = sync.hid;
      saveDevice2();
    }
    pushPending();
  }
  render();
});

window.addEventListener('online', () => pushPending());

// ---------- look (per phone, kept apart from the budget so it never syncs) ----------
const THEME_KEY = 'buckle-down:theme';
const COLORS = [
  ['green', 'Green', '#1f7a4d'],
  ['blue', 'Blue', '#1d5fb8'],
  ['purple', 'Purple', '#6a3fb5'],
  ['pink', 'Pink', '#b8326e'],
  ['orange', 'Orange', '#b4530f'],
  ['teal', 'Teal', '#0f766e'],
  ['red', 'Red', '#b42318'],
  ['slate', 'Slate', '#3d4a5c'],
];
const darkMQ = matchMedia('(prefers-color-scheme: dark)');
let theme = { mode: 'auto', color: 'green' };
try {
  theme = { ...theme, ...JSON.parse(localStorage.getItem(THEME_KEY) || '{}') };
} catch {
  /* keep defaults */
}

function applyTheme() {
  const d = document.documentElement;
  d.dataset.color = COLORS.some(([k]) => k === theme.color) ? theme.color : 'green';
  d.dataset.mode = theme.mode === 'auto' ? (darkMQ.matches ? 'dark' : 'light') : theme.mode;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = getComputedStyle(d).getPropertyValue('--bg').trim();
}

function setTheme(patch) {
  theme = { ...theme, ...patch };
  localStorage.setItem(THEME_KEY, JSON.stringify(theme));
  applyTheme();
  render();
}

darkMQ.addEventListener('change', () => theme.mode === 'auto' && applyTheme());
applyTheme();

// Returns an undo function that puts everything back the way it was.
function snapshot() {
  const snap = JSON.parse(JSON.stringify(S));
  return () => dispatch({ type: 'replace', state: snap });
}

// ---------- the weekly plan ----------
function weekAnchor() {
  const p = S.people.find((x) => x.freq === 'weekly' && x.nextPayday) || S.people.find((x) => x.nextPayday);
  return p ? p.nextPayday : null;
}

const activeGoals = () => S.goals.filter((g) => !(g.target && g.saved >= g.target));

// Everything that charges interest: credit cards, plus any loan bill with a balance and rate.
// A loan's "minimum" is its monthly payment (already counted in Bills set aside).
const isLoan = (b) => b.kind === 'loan' && b.balance != null && b.apr != null;
function debts() {
  const cards = S.cards.map((c) => ({ ...c, kind: 'card' }));
  const loans = S.bills.filter(isLoan).map((b) => ({ id: b.id, name: b.name, balance: b.balance, apr: b.apr, min: b.amount || 0, startBalance: b.startBalance ?? b.balance, kind: 'loan' }));
  return [...cards, ...loans];
}
// The stored object whose .balance changes when a debt is paid down.
const debtRef = (id) => byId(S.cards, id) || byId(S.bills, id);

function plan() {
  const t = today();
  const ws = B.weekStartFor(t, weekAnchor());
  const we = B.addDays(ws, 6);
  const inc = B.weekIncome(S.people, ws);
  const liveCards = S.cards.filter((c) => c.balance > 0);
  const anyDebt = debts().some((d) => d.balance > 0);
  const p = {
    t,
    ws,
    we,
    key: B.iso(ws),
    inc,
    income: sum(inc.map((x) => x.planned)),
    bills: sum(S.bills.map((b) => B.monthlyToWeekly(b.amount || 0))),
    mins: sum(liveCards.map((c) => B.monthlyToWeekly(c.min || 0))),
    extra: anyDebt ? S.debt.extraWeekly || 0 : 0,
    goals: sum(activeGoals().map((g) => g.weekly)),
    spend: sum(S.envelopes.map((e) => e.weekly)),
  };
  p.left = p.income - (p.bills + p.mins + p.extra + p.goals + p.spend);
  return p;
}

function spent(envId, p) {
  const a = B.iso(p.ws);
  const b = B.iso(p.we);
  return sum(S.tx.filter((x) => x.env === envId && x.date >= a && x.date <= b).map((x) => x.amount));
}

function focusDebt() {
  if (!S.debt.method) return null;
  return B.payoffOrder(debts(), S.debt.method)[0] || null;
}

function checklistItems(p) {
  const items = [];
  if (p.bills) items.push({ id: 'bills', label: `Leave ${money(p.bills)} in checking for bills` });
  if (p.mins) items.push({ id: 'mins', label: `Leave ${money(p.mins)} for card minimums` });
  if (p.extra) {
    const f = focusDebt();
    if (f) {
      const amt = Math.min(p.extra, f.balance);
      items.push({ id: 'extra', kind: 'extra', debtId: f.id, amount: amt, label: `Pay ${money(amt)} extra on ${f.name}` });
    } else {
      items.push({ id: 'extra', disabled: true, label: `Extra ${money(p.extra)} on debt: pick a payoff order on the Debt tab first` });
    }
  }
  for (const g of activeGoals()) {
    if (g.weekly > 0) items.push({ id: 'g:' + g.id, kind: 'goal', goalId: g.id, amount: g.weekly, label: `Move ${money(g.weekly)} to ${g.name}` });
  }
  return items;
}

// Current items plus anything already checked off this week.
function checklist(p) {
  const done = S.weeks[p.key]?.done || {};
  const items = checklistItems(p);
  const ids = new Set(items.map((i) => i.id));
  return [
    ...items.map((i) => (done[i.id] ? { ...i, ...done[i.id], done: true, disabled: false } : i)),
    ...Object.entries(done)
      .filter(([id]) => !ids.has(id))
      .map(([id, r]) => ({ id, ...r, done: true })),
  ];
}

function toggleCheck(id) {
  const p = plan();
  if (S.weeks[p.key]?.done?.[id]) return dispatch({ type: 'check.unset', week: p.key, itemId: id });
  const it = checklistItems(p).find((i) => i.id === id);
  if (!it || it.disabled) return render();
  dispatch({ type: 'check.set', week: p.key, item: { id: it.id, kind: it.kind || null, amount: it.amount || 0, goalId: it.goalId || null, debtId: it.debtId || null, label: it.label } });
}

function missingSetup() {
  const out = [];
  const pp = S.people.filter((p) => p.amount == null || !p.nextPayday);
  if (pp.length) out.push({ label: `Paychecks: ${pp.map((p) => p.name).join(' and ')} need take-home pay and a payday`, tab: 'setup' });
  const bb = S.bills.filter((b) => b.amount == null || !b.dueDay);
  if (bb.length) out.push({ label: `Bills: ${plural(bb.length, 'bill')} need an amount or due day`, tab: 'bills' });
  if (!S.cards.length) out.push({ label: 'Credit cards: add each card', tab: 'debt' });
  else if (!S.debt.method) out.push({ label: 'Debt: pick a payoff order', tab: 'debt' });
  const ee = S.envelopes.filter((e) => e.weekly == null);
  if (ee.length) out.push({ label: `Spending money: ${plural(ee.length, 'category')} need a weekly amount`.replace('categorys', 'categories'), tab: 'setup' });
  return out;
}

function incomeNote(x) {
  if (x.amount == null || !x.nextPayday) return 'Add take-home pay and payday in Setup';
  if (x.freq === 'weekly') return `Every week · payday ${fmtDay(x.payday)}`;
  if (x.freq === 'biweekly') {
    return x.payday
      ? `Check lands ${fmtDay(x.payday)}: ${money(x.amount)}. Use half now, hold ${money(x.amount - x.planned)} for next week.`
      : `No check this week. Use the ${money(x.planned)} held from last week.`;
  }
  return `${B.FREQS[x.freq].label} · averaged per week`;
}

function dueText(st) {
  if (!st) return { text: 'Set a due day', cls: 'warn' };
  if (st.days < 0) return { text: `${plural(-st.days, 'day')} late`, cls: 'bad' };
  if (st.days === 0) return { text: 'Due today', cls: 'warn' };
  if (st.days === 1) return { text: 'Due tomorrow', cls: 'warn' };
  if (st.days <= 7) return { text: `Due in ${st.days} days`, cls: 'warn' };
  return { text: `Due ${fmtDay(st.date)}`, cls: 'muted' };
}

// ---------- view helpers ----------
// name, sub and right are HTML: escape user text before passing it in.
function row(name, sub, right, act = '', id = '') {
  const open = act ? `<button class="rowbtn" data-act="${act}" data-id="${esc(id)}">` : '<div class="rowbtn">';
  const close = act ? '</button>' : '</div>';
  return `<div class="row">${open}<div class="name">${name}</div>${sub ? `<div class="sub">${sub}</div>` : ''}${close}<div class="right">${right}</div></div>`;
}

const bar = (pct, cls = '') => `<div class="bar ${cls}"><i style="width:${Math.max(0, Math.min(100, pct))}%"></i></div>`;
const amt = (c, cls = '') => `<span class="amt ${cls}">${money(c)}</span>`;

// ---------- views ----------
function viewWeek(p) {
  let h = '';
  const miss = missingSetup();
  if (miss.length) {
    h += `<section class="card warnbox"><h2>Finish setting up</h2>`;
    h += miss.map((m) => row(esc(m.label), '', `<button class="small" data-act="go" data-id="${m.tab}">Fix</button>`)).join('');
    h += `</section>`;
  }

  h += `<section class="card"><h2>Spending money left this week</h2>`;
  if (!S.envelopes.length) h += `<p class="empty">Add spending categories in Setup.</p>`;
  for (const e of S.envelopes) {
    const sp = spent(e.id, p);
    const w = e.weekly || 0;
    const left = w - sp;
    const pct = w > 0 ? Math.round((sp / w) * 100) : sp > 0 ? 100 : 0;
    const cls = left < 0 ? 'bad' : pct >= 80 ? 'warn' : '';
    const right = e.weekly == null ? `<span class="pill warn">Set amount</span>` : amt(left, left < 0 ? 'neg' : '');
    const sub = e.weekly == null ? 'Tap to set a weekly amount' : `${money(sp)} of ${money(w)} spent`;
    h += `<div class="env">${row(esc(e.name), sub, right, 'env-edit', e.id)}${bar(pct, cls)}</div>`;
  }
  h += `<button class="primary full" data-act="log">Log a purchase</button></section>`;

  const due = S.bills
    .map((b) => ({ b, st: B.billStatus(b, p.t) }))
    .filter((x) => x.st && x.st.days <= 10)
    .sort((a, b) => a.st.days - b.st.days);
  if (due.length) {
    h += `<section class="card"><h2>Bills due soon</h2>`;
    for (const { b, st } of due) {
      const d = dueText(st);
      h += row(esc(b.name), `<span class="pill ${d.cls}">${d.text}</span>`, `${amt(b.amount)}<button class="small" data-act="bill-paid" data-id="${b.id}">Paid</button>`, 'bill-edit', b.id);
    }
    h += `</section>`;
  }

  const items = checklist(p);
  if (items.length) {
    const n = items.filter((i) => i.done).length;
    h += `<section class="card"><h2>Payday checklist <span class="count">${n} of ${items.length} done</span></h2>`;
    for (const it of items) {
      h += `<label class="check ${it.done ? 'done' : ''} ${it.disabled ? 'disabled' : ''}"><input type="checkbox" data-check="${esc(it.id)}" ${it.done ? 'checked' : ''} ${it.disabled ? 'disabled' : ''}><span>${esc(it.label)}</span></label>`;
    }
    h += `<p class="sub note">Checking off a savings move adds it to that bucket. Checking off extra debt takes it off that card.</p></section>`;
  }

  h += `<section class="card"><h2>This week's money plan</h2>`;
  for (const x of p.inc) h += row(esc(x.name), esc(incomeNote(x)), x.amount == null ? amt(null) : amt(x.planned), 'person-edit', x.id);
  h += `<div class="row total"><span class="name">Money to plan</span>${amt(p.income)}</div>`;
  const lines = [
    ['Bills set aside', p.bills, 'bills'],
    ['Card minimums', p.mins, 'debt'],
    ['Extra on debt', p.extra, 'debt'],
    ['Savings buckets', p.goals, 'goals'],
    ['Spending money', p.spend, 'setup'],
  ];
  for (const [label, v, t] of lines) h += row(label, '', `<span class="amt minus">−${money(v)}</span>`, 'go', t);
  const L = p.left;
  let status;
  if (!p.income) status = `<span class="pill muted">Add paychecks</span>`;
  else if (L === 0) status = `<span class="pill">Every dollar has a job</span>`;
  else if (L > 0) status = `<span class="pill warn">${money(L)} not planned</span>`;
  else status = `<span class="pill bad">Over by ${money(-L)}</span>`;
  h += `<div class="row total"><span class="name">Left to plan</span>${status}</div>`;
  if (p.income && L > 0) h += `<p class="sub note">Give it a job: extra on debt, a savings bucket, or spending money.</p>`;
  if (p.income && L < 0) h += `<p class="sub note">The plan uses more than comes in each week. Lower some savings or spending amounts until this reaches $0.</p>`;
  h += `</section>`;

  const a = B.iso(p.ws);
  const b = B.iso(p.we);
  const txs = S.tx.filter((x) => x.date >= a && x.date <= b).sort((x, y) => y.date.localeCompare(x.date));
  if (txs.length) {
    h += `<section class="card"><h2>Purchases this week</h2>`;
    for (const x of txs.slice(0, 20)) {
      const e = byId(S.envelopes, x.env);
      const who = byId(S.people, x.who);
      const sub = `${fmtDay(B.parseISO(x.date))} · ${e ? e.name : 'Deleted category'}${who ? ' · ' + who.name : ''}`;
      h += row(esc(x.note || (e ? e.name : 'Purchase')), esc(sub), `${amt(x.amount)}<button class="small icon" aria-label="Delete purchase" data-act="tx-del" data-id="${x.id}">×</button>`);
    }
    h += `</section>`;
  }

  const range = `${fmtDay(p.ws)} – ${fmtDay(p.we)}`;
  return { title: 'This week', subtitle: weekAnchor() ? range : `${range} · set paydays in Setup`, html: h };
}

function viewBills(p) {
  const monthly = sum(S.bills.map((b) => b.amount));
  let h = `<section class="card">`;
  if (!S.bills.length) h += `<p class="empty">No bills yet.</p>`;
  const rows = S.bills
    .map((b) => ({ b, st: B.billStatus(b, p.t) }))
    .sort((x, y) => (x.st ? x.st.days : 999) - (y.st ? y.st.days : 999));
  for (const { b, st } of rows) {
    const d = dueText(st);
    const loan = b.kind === 'loan' ? ` · ${isLoan(b) ? `${money(b.balance)} left` : 'add loan balance'}` : '';
    const sub = `<span class="pill ${d.cls}">${d.text}</span>${b.amount != null ? ` <span>${money(B.monthlyToWeekly(b.amount))}/week</span>` : ''}${esc(loan)}`;
    const right = b.amount == null ? `<span class="pill warn">Set amount</span>` : `${amt(b.amount)}${st ? `<button class="small" data-act="bill-paid" data-id="${b.id}">Paid</button>` : ''}`;
    h += row(esc(b.name), sub, right, 'bill-edit', b.id);
  }
  h += `<button class="primary full" data-act="bill-add">Add a bill</button></section>`;

  const have = new Set(S.bills.map((b) => b.name.toLowerCase()));
  const ideas = ['Electric', 'Water', 'Gas (utility)', 'Phone', 'Internet', 'Car insurance', 'Renters insurance', 'Childcare', 'Subscriptions'].filter(
    (n) => !have.has(n.toLowerCase())
  );
  if (ideas.length) {
    h += `<section class="card"><h2>Quick add</h2><div class="chips">${ideas.map((n) => `<button data-act="bill-add" data-id="${esc(n)}">+ ${esc(n)}</button>`).join('')}</div></section>`;
  }
  h += `<p class="sub note pad">Each bill's monthly amount is split into equal weekly set-asides (monthly × 12 ÷ 52), so the money is there when it's due. Card minimums live on the Debt tab.</p>`;
  return { title: 'Bills', subtitle: `${money(monthly)} a month · ${money(p.bills)} set aside each week`, html: h };
}

function whenText(r, t) {
  if (r.stuck) return 'never at this rate';
  return r.months === 0 ? 'now' : fmtMonth(B.addMonths(t, r.months));
}

function viewDebt(p) {
  const all = debts();
  const total = sum(all.map((d) => d.balance));
  const start = sum(all.map((d) => d.startBalance));
  const paid = Math.max(0, start - total);
  const cardsTotal = sum(S.cards.map((c) => c.balance));
  const waiting = S.bills.filter((b) => b.kind === 'loan' && !isLoan(b));
  let h = '';
  if (all.length) {
    const split = cardsTotal !== total ? ` · cards ${money(cardsTotal)}, loans ${money(total - cardsTotal)}` : '';
    h += `<section class="card"><h2>Total owed</h2><div class="big">${money(total)}</div>${bar(start ? (paid / start) * 100 : 0)}<div class="sub">${money(paid)} paid off since you started${split}</div></section>`;

    const extraW = S.debt.extraWeekly || 0;
    const extraM = B.weeklyToMonthly(extraW);
    const minsM = sum(all.filter((d) => d.balance > 0).map((d) => d.min));
    const sb = B.payoffPlan(all, extraM, 'snowball');
    const av = B.payoffPlan(all, extraM, 'avalanche');
    const choice = (m, name, why, r) =>
      `<button class="choice ${S.debt.method === m ? 'on' : ''}" data-act="debt-method" data-id="${m}"><div class="name">${name}${S.debt.method === m ? ' <span class="pill">Your plan</span>' : ''}</div><div class="sub">${why}</div><div class="choice-num">Debt-free ${whenText(r, p.t)}</div><div class="sub">${r.stuck ? 'Payments lose to interest' : `${money(r.interest)} in interest`}</div></button>`;
    h += `<section class="card"><h2>Where the extra goes</h2><div class="grid2">`;
    h += choice('snowball', 'Debt snowball', 'Smallest balance first. Quick wins keep you going.', sb);
    h += choice('avalanche', 'Debt avalanche', 'Highest rate first. Least interest overall.', av);
    h += `</div>`;
    if (sb.stuck || av.stuck) h += `<p class="sub note bad-text">At this rate the payments don't keep up with the interest. Raise the extra amount.</p>`;
    h += `<p class="sub note">Estimates. Both pay the same total each month: every minimum plus your extra. When a debt hits $0, its payment rolls to the next one.</p></section>`;

    const method = S.debt.method;
    const r = method === 'snowball' ? sb : method === 'avalanche' ? av : null;
    let saves;
    if (!extraW) saves = 'Even $10–$20 a week goes straight to the focus debt, on top of every minimum.';
    else if (!r) saves = 'Pick where the extra goes (above) to see what it saves.';
    else {
      const base = B.payoffPlan(all, 0, method);
      if (r.stuck) saves = '';
      else if (base.stuck) saves = 'Without the extra, the payments would never catch up with the interest.';
      else saves = `Without it: debt-free ${whenText(base, p.t)}, ${money(base.interest)} in interest. Your extra saves about ${money(base.interest - r.interest)} and ${plural(base.months - r.months, 'month')}.`;
    }
    h += `<section class="card">${row('Extra on debt each week', esc(`${money(extraM)} a month on top of ${money(minsM)} in minimum payments`), `${amt(extraW)}<button class="small" data-act="debt-extra">Change</button>`)}${saves ? `<p class="sub note">${esc(saves)}</p>` : ''}</section>`;

    const ordered = method ? [...B.payoffOrder(all, method), ...all.filter((d) => !(d.balance > 0))] : all;
    h += `<section class="card"><h2>${method ? 'Payoff order' : 'Cards and loans'}</h2>`;
    ordered.forEach((d, i) => {
      const focus = method && i === 0 && d.balance > 0 ? ' <span class="pill">Focus</span>' : '';
      let sub = `${d.kind === 'loan' ? 'Loan · ' : ''}${d.apr}% APR · ${money(d.min)}/mo ${d.kind === 'loan' ? 'payment' : 'minimum'}`;
      if (d.balance <= 0) sub = 'Paid off';
      else if (r && r.paidOff[d.id]) sub += ` · gone by ${fmtMonth(B.addMonths(p.t, r.paidOff[d.id]))}`;
      const right = `${amt(d.balance)}${d.balance > 0 ? `<button class="small" data-act="debt-pay" data-id="${d.id}">Pay</button>` : ''}`;
      h += row(esc(d.name) + focus, esc(sub), right, d.kind === 'loan' ? 'bill-edit' : 'card-edit', d.id);
    });
    h += `<button class="full" data-act="card-add">Add a credit card</button></section>`;
    h += `<p class="sub note pad">Update each balance when the statement comes (tap it). Regular payments and interest change the real balance between statements.</p>`;
  } else {
    h += `<section class="card"><p>Add each credit card with its balance, interest rate (APR) and minimum payment. They're on the statement or in the card's app.</p><button class="primary full" data-act="card-add">Add a card</button></section>`;
  }
  if (waiting.length) {
    const names = waiting.map((b) => b.name).join(', ');
    h += `<section class="card warnbox">${row(esc(`${names}: add the loan balance and rate on the Bills tab so extra payments can go there too.`), '', `<button class="small" data-act="go" data-id="bills">Bills</button>`)}</section>`;
  }
  const n = all.length;
  return { title: 'Debt', subtitle: n ? `${money(total)} across ${plural(n, 'debt')}` : 'Credit cards and loans', html: h };
}

function viewGoals(p) {
  const saved = sum(S.goals.map((g) => g.saved));
  let h = `<section class="card">`;
  if (!S.goals.length) h += `<p class="empty">No savings buckets yet.</p>`;
  for (const g of S.goals) {
    const pct = g.target ? (g.saved / g.target) * 100 : 0;
    let sub;
    if (g.target && g.saved >= g.target) sub = 'Goal reached';
    else if (g.target && g.weekly > 0) {
      const weeks = Math.ceil((g.target - g.saved) / g.weekly);
      sub = `${money(g.weekly)}/week · reach it ${fmtMonth(B.addDays(p.t, weeks * 7))}`;
    } else if (g.weekly > 0) sub = `${money(g.weekly)}/week · no goal amount yet`;
    else sub = g.target ? 'Not funded yet' : 'Tap to set a goal and weekly amount';
    const right = `<span class="amt">${money(g.saved)}</span>${g.target ? `<span class="sub"> of ${money(g.target)}</span>` : ''}`;
    h += `<div class="env">${row(esc(g.name), esc(sub), right, 'goal-edit', g.id)}${g.target ? bar(pct) : ''}<div class="mini-actions"><button class="small" data-act="goal-move" data-id="${g.id}">Add or take out</button></div></div>`;
  }
  h += `<button class="primary full" data-act="goal-add">Add a savings bucket</button></section>`;
  return { title: 'Savings', subtitle: `${money(saved)} saved · ${money(p.goals)} a week going in`, html: h };
}

function viewSetup() {
  let h = `<section class="card"><h2>Paychecks</h2>`;
  for (const x of S.people) {
    const sub = x.amount == null ? 'Tap to add take-home pay and payday' : `${B.FREQS[x.freq].label} · ${money(x.amount)} take-home · next payday ${x.nextPayday ? fmtDay(B.parseISO(x.nextPayday)) : '—'}`;
    h += row(esc(x.name), esc(sub), `<button class="small" data-act="person-edit" data-id="${x.id}">Edit</button>`, 'person-edit', x.id);
  }
  h += `</section>`;

  h += `<section class="card"><h2>Spending money each week</h2>`;
  for (const e of S.envelopes) h += row(esc(e.name), '', e.weekly == null ? `<span class="pill warn">Set amount</span>` : amt(e.weekly), 'env-edit', e.id);
  h += `<button class="full" data-act="env-add">Add a spending category</button></section>`;

  const modes = [
    ['auto', 'Auto'],
    ['light', 'Light'],
    ['dark', 'Dark'],
  ];
  h += `<section class="card"><h2>Look</h2><div class="seg" role="group" aria-label="Light or dark">${modes
    .map(([k, l]) => `<button class="${theme.mode === k ? 'on' : ''}" data-act="theme-mode" data-id="${k}" aria-pressed="${theme.mode === k}">${l}</button>`)
    .join('')}</div><div class="swatches">${COLORS.map(
    ([k, l, hex]) =>
      `<button class="swatch ${theme.color === k ? 'on' : ''}" data-act="theme-color" data-id="${k}" aria-pressed="${theme.color === k}"><i style="background:${hex}"></i><span>${l}</span></button>`
  ).join('')}</div><p class="sub note">Auto follows the phone's light or dark setting. Each phone keeps its own look.</p></section>`;

  h += `<section class="card"><h2>This phone</h2><label class="field"><span>Whose phone is this? Purchases logged here are marked with this name.</span><select id="me">${S.people
    .map((x) => `<option value="${x.id}" ${device.me === x.id ? 'selected' : ''}>${esc(x.name)}</option>`)
    .join('')}</select></label></section>`;

  h += viewSharing();

  h += `<section class="card"><h2>Reminders</h2><p class="sub">Phone notifications (payday plan, bills due, Thursday check-in) are the next thing being added.</p></section>`;

  h += `<section class="card"><h2>Backup</h2><p class="sub">Your budget is saved in your shared account. A backup file is extra insurance.</p><div class="grid2"><button data-act="export">Save a backup</button><button data-act="import">Restore a backup</button></div><input type="file" id="import-file" accept="application/json,.json" hidden></section>`;

  h += `<section class="card"><button class="full danger" data-act="reset">Erase the budget and start over</button></section>`;
  return { title: 'Setup', subtitle: 'Paychecks, spending money, look and sharing', html: h };
}

// ---------- forms ----------
function fieldHTML(f) {
  const id = 'f_' + f.name;
  const ph = f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : '';
  let input;
  if (f.type === 'select') {
    input = `<select id="${id}" name="${f.name}">${f.options.map((o) => `<option value="${esc(o.value)}" ${o.value === f.value ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
  } else if (f.type === 'money') {
    input = `<div class="dollar"><span>$</span><input id="${id}" name="${f.name}" type="text" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${esc(B.toInput(f.value))}"></div>`;
  } else if (f.type === 'number') {
    input = `<input id="${id}" name="${f.name}" type="text" inputmode="${f.int ? 'numeric' : 'decimal'}" autocomplete="off"${ph} value="${f.value == null ? '' : esc(f.value)}">`;
  } else if (f.type === 'date') {
    input = `<input id="${id}" name="${f.name}" type="date" value="${esc(f.value || '')}">`;
  } else {
    input = `<input id="${id}" name="${f.name}" type="text" autocomplete="off"${ph} value="${esc(f.value || '')}">`;
  }
  const showIf = f.showIf ? ` data-show-if="${esc(f.showIf)}"` : '';
  return `<label class="field" for="${id}" data-field="${f.name}"${showIf}><span>${esc(f.label)}</span>${input}${f.hint ? `<small class="sub">${esc(f.hint)}</small>` : ''}<p class="err" data-err="${f.name}"></p></label>`;
}

function readField(f, raw) {
  raw = (raw ?? '').trim();
  if (f.type === 'money') {
    if (raw === '') return f.required ? { err: 'Enter an amount' } : { value: f.blank ?? null };
    const c = B.toCents(raw);
    if (c == null || c < 0) return { err: 'Enter a dollar amount, like 125.50' };
    if (f.positive && c === 0) return { err: 'Enter more than $0' };
    return { value: c };
  }
  if (f.type === 'number') {
    if (raw === '') return f.required ? { err: f.rangeMsg } : { value: null };
    const n = Number(raw.replace('%', ''));
    if (!Number.isFinite(n) || (f.int && !Number.isInteger(n)) || n < f.min || n > f.max) return { err: f.rangeMsg };
    return { value: n };
  }
  if (f.type === 'date') return !raw && f.required ? { err: 'Pick a date' } : { value: raw || null };
  if (f.type === 'select') return { value: raw };
  return !raw && f.required ? { err: 'Enter a name' } : { value: raw };
}

function closeForm() {
  $('#sheet-root').innerHTML = '';
  document.body.classList.remove('sheet-open');
}

// onSave(values) may return { field: 'message' } to keep the form open with errors.
function openForm({ title, fields, submit = 'Save', onSave, onDelete, deleteLabel, note }) {
  const root = $('#sheet-root');
  root.innerHTML = `<div class="sheet-backdrop"><form class="sheet" novalidate>
    <h2>${esc(title)}</h2>${note ? `<p class="sub">${esc(note)}</p>` : ''}
    ${fields.map(fieldHTML).join('')}
    <div class="actions"><button type="button" data-sheet="cancel">Cancel</button><button type="submit" class="primary">${esc(submit)}</button></div>
    ${onDelete ? `<button type="button" class="link danger-text full" data-sheet="delete">${esc(deleteLabel || 'Delete')}</button>` : ''}
  </form></div>`;
  document.body.classList.add('sheet-open');
  const form = root.querySelector('form');
  const showErr = (name, msg) => {
    const el = form.querySelector(`[data-err="${name}"]`);
    if (el) el.textContent = msg || '';
  };
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const vals = {};
    let ok = true;
    for (const f of fields) {
      if (form.querySelector(`[data-field="${f.name}"]`).hidden) {
        vals[f.name] = null;
        continue;
      }
      const r = readField(f, form.elements[f.name].value);
      showErr(f.name, r.err);
      if (r.err) ok = false;
      vals[f.name] = r.value;
    }
    if (!ok) return;
    const undo = snapshot();
    const errs = onSave(vals);
    if (errs && typeof errs === 'object') {
      for (const [k, v] of Object.entries(errs)) showErr(k, v);
      return;
    }
    closeForm();
    render();
    if (typeof errs === 'string') toast(errs, undo);
  });
  form.addEventListener('input', (e) => e.target.name && showErr(e.target.name, ''));
  // Fields marked showIf: 'kind=loan' only appear while that select says so.
  const syncShown = () => {
    for (const el of form.querySelectorAll('[data-show-if]')) {
      const [k, v] = el.dataset.showIf.split('=');
      el.hidden = form.elements[k].value !== v;
    }
  };
  form.addEventListener('change', syncShown);
  syncShown();
  root.querySelector('[data-sheet="cancel"]').onclick = closeForm;
  root.querySelector('.sheet-backdrop').addEventListener('click', (e) => {
    if (e.target.classList.contains('sheet-backdrop')) closeForm();
  });
  if (onDelete) {
    root.querySelector('[data-sheet="delete"]').onclick = () => {
      if (!confirm(`${deleteLabel || 'Delete'}?`)) return;
      const undo = snapshot();
      onDelete();
      closeForm();
      render();
      toast('Deleted', undo);
    };
  }
  const auto = fields.find((f) => f.autofocus);
  if (auto) form.elements[auto.name].focus();
}

let toastTimer;
function toast(msg, undo) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button class="link" id="toast-undo">Undo</button>' : ''}`;
  t.hidden = false;
  if (undo) {
    $('#toast-undo').onclick = () => {
      t.hidden = true;
      undo();
    };
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 6000);
}

// ---------- actions ----------
function logPurchase() {
  if (!S.envelopes.length) return toast('Add a spending category in Setup first');
  const envId = byId(S.envelopes, device.lastEnv) ? device.lastEnv : S.envelopes[0].id;
  openForm({
    title: 'Log a purchase',
    fields: [
      { name: 'amount', label: 'Amount', type: 'money', required: true, positive: true, autofocus: true },
      { name: 'env', label: 'Comes out of', type: 'select', value: envId, options: S.envelopes.map((e) => ({ value: e.id, label: e.name })) },
      { name: 'note', label: 'What for (optional)', type: 'text', placeholder: 'Lunch, diapers, gas station…' },
      { name: 'date', label: 'Date', type: 'date', value: B.iso(today()), required: true },
      { name: 'who', label: 'Who', type: 'select', value: device.me, options: S.people.map((x) => ({ value: x.id, label: x.name })) },
    ],
    onSave: (v) => {
      device.lastEnv = v.env;
      saveDevice2();
      dispatch({ type: 'tx.add', tx: { id: uid(), ...v }, cutoff: B.iso(B.addDays(today(), -400)) });
      const e = byId(S.envelopes, v.env);
      const p = plan();
      const inWeek = v.date >= B.iso(p.ws) && v.date <= B.iso(p.we);
      return inWeek ? `${money(v.amount)} from ${e.name} · ${money((e.weekly || 0) - spent(e.id, p))} left this week` : `${money(v.amount)} logged`;
    },
  });
}

function editPerson(id) {
  const x = byId(S.people, id);
  openForm({
    title: `${x.name}'s paycheck`,
    fields: [
      { name: 'name', label: 'Name', type: 'text', value: x.name, required: true },
      { name: 'freq', label: 'How often', type: 'select', value: x.freq, options: Object.entries(B.FREQS).map(([k, f]) => ({ value: k, label: f.label })) },
      { name: 'amount', label: 'Take-home pay per check', type: 'money', value: x.amount, required: true, hint: 'What actually hits the bank, after taxes.' },
      { name: 'nextPayday', label: 'Next payday', type: 'date', value: x.nextPayday, required: true },
    ],
    onSave: (v) => {
      dispatch({ type: 'person.update', id, fields: v });
    },
  });
}

function editBill(id, presetName) {
  const b = byId(S.bills, id);
  openForm({
    title: b ? b.name : 'Add a bill',
    fields: [
      { name: 'name', label: 'Name', type: 'text', value: b ? b.name : presetName || '', required: true },
      { name: 'amount', label: 'Amount each month', type: 'money', value: b?.amount, required: true },
      { name: 'dueDay', label: 'Due day of the month (1–31)', type: 'number', int: true, min: 1, max: 31, value: b?.dueDay, required: true, rangeMsg: 'Enter a day from 1 to 31' },
      {
        name: 'kind',
        label: 'Type',
        type: 'select',
        value: b ? b.kind || 'bill' : /loan|note/i.test(presetName || '') ? 'loan' : 'bill',
        options: [
          { value: 'bill', label: 'Regular bill' },
          { value: 'loan', label: 'Loan (car note, student loan…)' },
        ],
      },
      { name: 'balance', label: 'Loan balance owed', type: 'money', value: b?.balance, showIf: 'kind=loan', hint: "From the lender's app or statement. With the balance and rate, this loan joins the Debt tab and extra payments can go to it." },
      { name: 'apr', label: 'Interest rate (APR %)', type: 'number', min: 0, max: 100, value: b?.apr, showIf: 'kind=loan', rangeMsg: 'Enter the APR, like 6.5', placeholder: '6.5' },
    ],
    onSave: (v) => {
      if (v.kind !== 'loan') {
        v.balance = null;
        v.apr = null;
      } else if ((v.balance == null) !== (v.apr == null)) {
        return v.balance == null ? { balance: 'Add the balance too, or leave both blank' } : { apr: 'Add the rate too, or leave both blank' };
      }
      const since = B.monthKey(B.firstDueOnOrAfter(v.dueDay, today()));
      dispatch({ type: 'bill.save', id: b ? b.id : uid(), fields: v, since });
    },
    onDelete: b ? () => dispatch({ type: 'bill.delete', id: b.id }) : null,
    deleteLabel: b ? `Delete ${b.name}` : '',
  });
}

function markPaid(id) {
  const b = byId(S.bills, id);
  const st = B.billStatus(b, today());
  if (!st) return;
  const undo = snapshot();
  dispatch({ type: 'bill.paid', id, key: st.key });
  toast(`${b.name} paid for ${B.monthName(st.date)}`, undo);
}

function editCard(id) {
  const c = byId(S.cards, id);
  openForm({
    title: c ? c.name : 'Add a card',
    fields: [
      { name: 'name', label: 'Card name', type: 'text', value: c?.name, required: true, placeholder: 'Capital One, Discover…' },
      { name: 'balance', label: 'Current balance', type: 'money', value: c?.balance, required: true },
      { name: 'apr', label: 'Interest rate (APR %)', type: 'number', min: 0, max: 100, value: c?.apr, required: true, rangeMsg: 'Enter the APR, like 24.99', placeholder: '24.99' },
      { name: 'min', label: 'Minimum payment each month', type: 'money', value: c?.min, required: true },
    ],
    onSave: (v) => {
      dispatch({ type: 'card.save', id: c ? c.id : uid(), fields: v });
    },
    onDelete: c ? () => dispatch({ type: 'card.delete', id: c.id }) : null,
    deleteLabel: c ? `Delete ${c.name}` : '',
  });
}

// Works for a credit card or a loan bill: both keep a .balance.
function payDebt(id) {
  const c = debtRef(id);
  openForm({
    title: `Payment on ${c.name}`,
    note: `Balance now: ${money(c.balance)}`,
    submit: 'Record payment',
    fields: [{ name: 'amount', label: 'Amount paid', type: 'money', required: true, positive: true, autofocus: true }],
    onSave: (v) => {
      dispatch({ type: 'debt.pay', id, amount: v.amount });
      const d = debtRef(id);
      return d.balance === 0 ? `${d.name} is paid off!` : `${d.name}: ${money(d.balance)} to go`;
    },
  });
}

function editExtra() {
  openForm({
    title: 'Extra on debt each week',
    note: 'Paid on top of every minimum, to the focus debt (a card or a loan, depending on the payoff order you picked). Even $10–$20 a week adds up.',
    fields: [{ name: 'extraWeekly', label: 'Extra each week', type: 'money', value: S.debt.extraWeekly || 0, required: true, autofocus: true }],
    onSave: (v) => {
      dispatch({ type: 'debt.extra', amount: v.extraWeekly });
    },
  });
}

function editGoal(id) {
  const g = byId(S.goals, id);
  openForm({
    title: g ? g.name : 'Add a savings bucket',
    fields: [
      { name: 'name', label: 'Name', type: 'text', value: g?.name, required: true },
      { name: 'target', label: 'Goal amount (optional)', type: 'money', value: g?.target },
      { name: 'weekly', label: 'Put in each week', type: 'money', value: g ? g.weekly : 0, blank: 0 },
      { name: 'saved', label: 'Saved so far', type: 'money', value: g ? g.saved : 0, blank: 0 },
    ],
    onSave: (v) => {
      dispatch({ type: 'goal.save', id: g ? g.id : uid(), fields: v });
    },
    onDelete: g ? () => dispatch({ type: 'goal.delete', id: g.id }) : null,
    deleteLabel: g ? `Delete ${g.name}` : '',
  });
}

function moveGoal(id) {
  const g = byId(S.goals, id);
  openForm({
    title: g.name,
    note: `In this bucket: ${money(g.saved)}`,
    fields: [
      { name: 'dir', label: 'Add or take out', type: 'select', value: 'add', options: [{ value: 'add', label: 'Add money' }, { value: 'take', label: 'Take money out' }] },
      { name: 'amount', label: 'Amount', type: 'money', required: true, positive: true, autofocus: true },
    ],
    onSave: (v) => {
      if (v.dir === 'take' && v.amount > g.saved) return { amount: `Only ${money(g.saved)} is in this bucket` };
      dispatch({ type: 'goal.move', id, delta: v.dir === 'take' ? -v.amount : v.amount });
      return `${g.name}: ${money(byId(S.goals, id).saved)}`;
    },
  });
}

function editEnv(id) {
  const e = byId(S.envelopes, id);
  openForm({
    title: e ? e.name : 'Add a spending category',
    fields: [
      { name: 'name', label: 'Name', type: 'text', value: e?.name, required: true, placeholder: 'Eating out, kids, household…' },
      { name: 'weekly', label: 'Amount each week', type: 'money', value: e?.weekly, required: true },
    ],
    onSave: (v) => {
      dispatch({ type: 'env.save', id: e ? e.id : uid(), fields: v });
    },
    onDelete: e ? () => dispatch({ type: 'env.delete', id: e.id }) : null,
    deleteLabel: e ? `Delete ${e.name}` : '',
  });
}

function deleteTx(id) {
  const undo = snapshot();
  dispatch({ type: 'tx.delete', id });
  toast('Purchase deleted', undo);
}

async function exportData() {
  const name = `buckle-down-backup-${B.iso(today())}.json`;
  const blob = new Blob([JSON.stringify(S, null, 2)], { type: 'application/json' });
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'Buckle Down backup' });
    } catch {
      /* user closed the share sheet */
    }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function importData(file) {
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!isBackup(data)) throw new Error('not a backup');
    if (!confirm('Replace the whole budget (on both phones) with this backup?')) return;
    const undo = snapshot();
    dispatch({ type: 'replace', state: normalize(data) });
    toast('Backup restored', undo);
  } catch {
    toast("That file isn't a Buckle Down backup");
  }
}

function resetAll() {
  if (!confirm('Erase every number in the budget, on both phones, and start over?')) return;
  const undo = snapshot();
  dispatch({ type: 'replace', state: fresh() });
  toast('Started over', undo);
}

// ---------- sign-in and sharing ----------
const joinParam = (params.get('join') || '').toUpperCase();
// Invite links always point at the live app, even when the invite is made on the PC copy.
const PUBLIC_URL = 'https://trickdea-star.github.io/buckle-down/';
let busy = false;

function viewWelcome() {
  let h = `<section class="card hero"><img src="icons/icon-192.png" alt="" width="72" height="72"><h2 class="hero-title">Buckle Down</h2><p class="sub">Our weekly money plan: bills, debt, savings and spending money.</p></section>`;
  if (sync.loadFailed) {
    h += `<section class="card warnbox"><p>Connect to the internet to sign in the first time.</p><button class="full" data-act="reload">Try again</button></section>`;
    return { title: '', subtitle: '', html: h };
  }
  if (!sync.ready) {
    h += `<p class="empty">Loading…</p>`;
    return { title: '', subtitle: '', html: h };
  }
  if (joinParam) h += `<section class="card"><p><strong>You've been invited to a shared budget.</strong> Create your account (or sign in), and you'll join it.</p></section>`;
  h += `<section class="card"><form id="auth-form" novalidate>
    <label class="field"><span>Email</span><input name="email" type="email" autocomplete="username" inputmode="email" autocapitalize="off" spellcheck="false"></label>
    <label class="field"><span>Password</span><input name="password" type="password" autocomplete="current-password"></label>
    <p class="err" id="auth-err"></p>
    <div class="actions"><button type="submit" class="primary" data-mode="signin">Sign in</button><button type="submit" data-mode="signup">Create account</button></div>
    <button type="button" class="link full" data-act="forgot">Forgot password?</button>
  </form></section>
  <p class="sub note pad">Each of you makes your own login (at least 6 characters for the password). Your phone stays signed in.</p>`;
  return { title: '', subtitle: '', html: h };
}

function viewHousehold() {
  let h = `<section class="card"><h2>One of you starts the budget</h2><p class="sub">Then invite the other from Setup. Start it on the phone with the numbers you want to keep.</p><button class="primary full" data-act="start-household">Start our budget</button></section>`;
  h += `<section class="card"><h2>Or join with a code</h2><form id="join-form" novalidate><label class="field"><span>Invite code</span><input name="code" autocapitalize="characters" autocomplete="off" spellcheck="false" value="${esc(joinParam)}" placeholder="ABCD2345"></label><p class="err" id="join-err"></p><button type="submit" class="full">Join</button></form></section>`;
  h += `<p class="sub note pad">Signed in as ${esc(sync.user.email)} · <button class="link" data-act="signout">Sign out</button></p>`;
  return { title: 'Welcome', subtitle: '', html: h };
}

function viewSharing() {
  if (!sync.user) return '';
  const n = sync.members.length;
  let h = `<section class="card"><h2>Sharing</h2>`;
  h += row(n >= 2 ? 'Shared by 2 people' : 'Just you so far', esc(`Signed in as ${sync.user.email}`), n >= 2 ? '<span class="pill">Synced</span>' : '');
  if (n < 2) h += `<button class="primary full" data-act="invite">Invite ${esc((S.people.find((p) => p.id !== device.me) || {}).name || 'your partner')}</button><div id="invite-box"></div>`;
  h += `<button class="full" data-act="signout">Sign out of this phone</button></section>`;
  return h;
}

async function startHousehold() {
  if (busy) return;
  busy = true;
  try {
    await sync.createHousehold(S);
    device.uid = sync.user.uid;
    device.hid = sync.hid;
    saveDevice2();
    toast('Your budget is ready. Invite Julie from Setup.');
    location.hash = 'setup';
  } catch (e) {
    toast(errorText(e));
  } finally {
    busy = false;
    render();
  }
}

async function makeInvite() {
  const box = $('#invite-box');
  try {
    const code = await sync.createInvite();
    const link = `${PUBLIC_URL}?join=${code}`;
    box.innerHTML = `<div class="invite"><div class="sub">Invite code</div><div class="code">${esc(code)}</div><div class="sub">Or send this link: ${esc(link)}</div><button class="full" data-act="share-invite" data-id="${esc(code)}">Share the invite</button></div>`;
  } catch (e) {
    box.innerHTML = `<p class="err">${esc(errorText(e))}</p>`;
  }
}

async function shareInvite(code) {
  const link = `${PUBLIC_URL}?join=${code}`;
  const text = `Here's our budget app: ${link}\nOpen it in Safari, tap Share, then "Add to Home Screen." Open it from your home screen, make your login, and use invite code ${code}.`;
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Buckle Down', text });
      return;
    } catch {
      return;
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    toast('Invite copied. Paste it in a text.');
  } catch {
    toast(`Code: ${code}`);
  }
}

async function signOutHere() {
  const msg = pending.length ? 'Some changes on this phone have not synced yet and will be lost. Sign out anyway?' : 'Sign out of Buckle Down on this phone?';
  if (!confirm(msg)) return;
  await sync.signOut();
  clearLocal();
  pending = [];
  S = fresh();
  device.uid = null;
  device.hid = null;
  saveDevice2();
  render();
}

async function forgotPassword() {
  const email = $('#auth-form')?.elements.email.value.trim();
  const err = $('#auth-err');
  if (!email) {
    err.textContent = 'Type your email above first, then tap Forgot password.';
    return;
  }
  try {
    await sync.resetPassword(email);
    err.textContent = `Sent a reset link to ${email}. Check your email.`;
  } catch (e) {
    err.textContent = errorText(e);
  }
}

document.addEventListener('submit', async (e) => {
  if (e.target.id === 'auth-form') {
    e.preventDefault();
    const f = e.target;
    const mode = e.submitter?.dataset.mode || 'signin';
    const email = f.elements.email.value.trim();
    const password = f.elements.password.value;
    const err = $('#auth-err');
    if (!email || !password) {
      err.textContent = 'Enter your email and a password.';
      return;
    }
    err.textContent = mode === 'signup' ? 'Creating your account…' : 'Signing in…';
    try {
      if (mode === 'signup') await sync.signUp(email, password);
      else await sync.signIn(email, password);
      // The next screen draws when Firebase reports the signed-in user.
    } catch (ex) {
      err.textContent = errorText(ex);
    }
  }
  if (e.target.id === 'join-form') {
    e.preventDefault();
    const code = e.target.elements.code.value;
    const err = $('#join-err');
    if (!code.trim()) {
      err.textContent = 'Enter the invite code.';
      return;
    }
    err.textContent = 'Joining…';
    try {
      await sync.join(code);
      device.uid = sync.user.uid;
      device.hid = sync.hid;
      if (device.me === 'p1') device.me = 'p2';
      saveDevice2();
      if (joinParam) history.replaceState(null, '', location.pathname + '#week');
      toast("You're in. Add your paycheck under Setup.");
      render();
    } catch (ex) {
      err.textContent = errorText(ex);
    }
  }
});

const ACTIONS = {
  go: (id) => (location.hash = id),
  log: logPurchase,
  'tx-del': deleteTx,
  'person-edit': editPerson,
  'bill-add': (id) => editBill(null, id),
  'bill-edit': editBill,
  'bill-paid': markPaid,
  'card-add': () => editCard(null),
  'card-edit': editCard,
  'debt-pay': payDebt,
  'debt-extra': editExtra,
  'debt-method': (m) => dispatch({ type: 'debt.method', method: m }),
  'start-household': startHousehold,
  invite: makeInvite,
  'share-invite': shareInvite,
  signout: signOutHere,
  forgot: forgotPassword,
  reload: () => location.reload(),
  'goal-add': () => editGoal(null),
  'goal-edit': editGoal,
  'goal-move': moveGoal,
  'env-add': () => editEnv(null),
  'env-edit': editEnv,
  'theme-mode': (mode) => setTheme({ mode }),
  'theme-color': (color) => setTheme({ color }),
  export: exportData,
  import: () => $('#import-file').click(),
  reset: resetAll,
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const fn = ACTIONS[el.dataset.act];
  if (!fn) return;
  e.preventDefault();
  fn(el.dataset.id || null);
});

document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.matches('[data-check]')) toggleCheck(el.dataset.check);
  else if (el.id === 'me') {
    device.me = el.value;
    saveDevice2();
    render();
  } else if (el.id === 'import-file') {
    importData(el.files[0]);
    el.value = '';
  }
});

window.addEventListener('hashchange', () => {
  tab = tabFromHash();
  closeForm();
  render();
  window.scrollTo(0, 0);
});

// ---------- render ----------
// Which screen: the budget, or a sign-in / start-or-join step first.
function gate() {
  const cached = device.hid && device.uid;
  if (sync.user && sync.hid) return 'app';
  if (sync.user) return 'household';
  if (!sync.ready && cached) return 'app'; // opening with no signal: show the last copy
  if (sync.loadFailed && cached) return 'app';
  return 'welcome';
}

let shownGate = null;
function render() {
  const g = gate();
  // Don't wipe a half-typed sign-in form when Firebase checks in, but always
  // move on when the screen itself changes (signed in, budget started, joined).
  const typing = document.activeElement && document.activeElement.closest && document.activeElement.closest('#auth-form, #join-form');
  if (typing && g === shownGate) return;
  shownGate = g;
  document.body.classList.toggle('gated', g !== 'app');
  let v;
  if (g === 'welcome') v = viewWelcome();
  else if (g === 'household') v = viewHousehold();
  else v = { week: viewWeek, bills: viewBills, debt: viewDebt, goals: viewGoals, setup: viewSetup }[tab](plan());
  $('#title').textContent = v.title;
  $('#subtitle').textContent = v.subtitle;
  $('#view').innerHTML = v.html;
  $('#fab').hidden = g !== 'app' || tab !== 'week';
  document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
}

render();
sync.start(device.uid && device.hid ? { uid: device.uid, hid: device.hid } : null);

if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});

// For testing from the browser console.
window.__bd = { B, get state() { return S; }, get pending() { return pending; }, plan, sync, applyOp, rebase };
