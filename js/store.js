// This phone's saved copy of the budget (localStorage). The shared copy lives in
// Firebase (sync.js); this copy lets the app open instantly, even with no signal.

const KEY = 'buckle-down:v1';

export const uid = () => Math.random().toString(36).slice(2, 10);

export function fresh() {
  // A loan is a bill with a balance and rate; then it joins the Debt tab.
  const bill = (name, amount = null, kind = 'bill') => ({ id: uid(), name, kind, amount, dueDay: null, since: null, paid: [], balance: null, apr: null, startBalance: null });
  const goal = (name) => ({ id: uid(), name, target: null, weekly: 0, saved: 0 });
  const env = (name) => ({ id: uid(), name, weekly: null });
  return {
    version: 1,
    people: [
      { id: 'p1', name: 'DJ', freq: 'weekly', amount: null, nextPayday: null },
      { id: 'p2', name: 'Julie', freq: 'biweekly', amount: null, nextPayday: null },
    ],
    bills: [bill('Rent'),bill('Car note 1', null, 'loan'), bill('Car note 2', null, 'loan'), bill('Student loan', null, 'loan')],
    cards: [],
    debt: { extraWeekly: 0, method: 'snowball' }, // DJ's pick (12/04): Dave Ramsey's debt snowball
    goals: [
      'Rainy day fund',
      'Wedding',
      'House down payment',
      'Vacation',
      'Kid 1 first car',
      'Kid 2 first car',
      'Kid 3 first car',
      'Kid 4 first car',
    ].map(goal),
    envelopes: ["DJ's money", "Julie's money", 'Groceries', 'Gas'].map(env),
    tx: [],
    weeks: {},
  };
}

export function normalize(s) {
  const f = fresh();
  for (const k of Object.keys(f)) if (s[k] === undefined) s[k] = f[k];
  s.debt = { ...f.debt, ...s.debt };
  for (const b of s.bills) if (!b.kind) b.kind = 'bill';
  delete s.me; // now kept per phone (device), not in the shared budget
  delete s.lastEnv;
  return s;
}

export function isBackup(s) {
  return !!s && s.version === 1 && Array.isArray(s.bills) && Array.isArray(s.people) && Array.isArray(s.goals);
}

export function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const s = JSON.parse(raw);
      if (isBackup(s)) return normalize(s);
    }
  } catch (e) {
    console.warn('Could not read saved budget', e);
  }
  return fresh();
}

export function save(s) {
  localStorage.setItem(KEY, JSON.stringify(s));
}

// Changes made on this phone that haven't reached the shared copy yet.
const PENDING_KEY = 'buckle-down:pending';
export function loadPending() {
  try {
    const p = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]');
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
}
export function savePending(p) {
  localStorage.setItem(PENDING_KEY, JSON.stringify(p));
}

// This phone only, never synced: whose phone it is, last category used, which account/budget.
const DEVICE_KEY = 'buckle-down:device';
export function loadDevice() {
  const d = { me: 'p1', lastEnv: null, uid: null, hid: null };
  try {
    return { ...d, ...JSON.parse(localStorage.getItem(DEVICE_KEY) || '{}') };
  } catch {
    return d;
  }
}
export function saveDevice(d) {
  localStorage.setItem(DEVICE_KEY, JSON.stringify(d));
}

export function clearLocal() {
  localStorage.removeItem(KEY);
  localStorage.removeItem(PENDING_KEY);
}
