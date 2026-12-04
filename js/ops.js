// Every change to the budget is a small named step ("op"). The phone applies it
// right away, then the same op is replayed on the shared copy in the cloud.
// Because ops are replayed (not whole-budget overwrites), two phones changing
// things at the same time don't erase each other's work.
//
// Rules for ops: plain data only (no functions), ids made when the op is created,
// and apply() must give the same result on any copy of the budget.

const byId = (list, id) => list.find((x) => x.id === id);
const debtRef = (s, id) => byId(s.cards, id) || byId(s.bills, id);

export function applyOp(state, op) {
  const s = structuredClone(state);
  const f = APPLY[op.type];
  if (!f) {
    console.warn('Unknown op', op.type);
    return s;
  }
  f(s, op);
  return s;
}

const APPLY = {
  replace(s, op) {
    for (const k of Object.keys(s)) delete s[k];
    Object.assign(s, structuredClone(op.state));
  },

  'person.update'(s, { id, fields }) {
    const p = byId(s.people, id);
    if (p) Object.assign(p, fields);
  },

  'bill.save'(s, { id, fields, since }) {
    const b = byId(s.bills, id);
    if (b) {
      const moved = b.dueDay !== fields.dueDay;
      if (fields.balance == null) b.startBalance = null;
      else if (b.balance == null || b.balance === b.startBalance) b.startBalance = fields.balance;
      Object.assign(b, fields);
      if (moved || !b.since) b.since = since;
    } else {
      s.bills.push({ id, ...fields, startBalance: fields.balance ?? null, since, paid: [] });
    }
  },
  'bill.delete'(s, { id }) {
    s.bills = s.bills.filter((x) => x.id !== id);
  },
  'bill.paid'(s, { id, key }) {
    const b = byId(s.bills, id);
    if (b && !(b.paid || []).includes(key)) b.paid = [...(b.paid || []), key].slice(-24);
  },

  'card.save'(s, { id, fields }) {
    const c = byId(s.cards, id);
    if (c) {
      if (c.balance === c.startBalance) c.startBalance = fields.balance;
      Object.assign(c, fields);
    } else {
      s.cards.push({ id, ...fields, startBalance: fields.balance });
    }
  },
  'card.delete'(s, { id }) {
    s.cards = s.cards.filter((x) => x.id !== id);
  },

  'debt.pay'(s, { id, amount }) {
    const d = debtRef(s, id);
    if (d && d.balance != null) d.balance = Math.max(0, d.balance - amount);
  },
  'debt.extra'(s, { amount }) {
    s.debt.extraWeekly = amount;
  },
  'debt.method'(s, { method }) {
    s.debt.method = method;
  },

  'goal.save'(s, { id, fields }) {
    const g = byId(s.goals, id);
    if (g) Object.assign(g, fields);
    else s.goals.push({ id, ...fields });
  },
  'goal.delete'(s, { id }) {
    s.goals = s.goals.filter((x) => x.id !== id);
  },
  'goal.move'(s, { id, delta }) {
    const g = byId(s.goals, id);
    if (g) g.saved = Math.max(0, g.saved + delta);
  },

  'env.save'(s, { id, fields }) {
    const e = byId(s.envelopes, id);
    if (e) Object.assign(e, fields);
    else s.envelopes.push({ id, ...fields });
  },
  'env.delete'(s, { id }) {
    s.envelopes = s.envelopes.filter((x) => x.id !== id);
  },

  'tx.add'(s, { tx, cutoff }) {
    if (byId(s.tx, tx.id)) return;
    s.tx.unshift(tx);
    s.tx = s.tx.filter((x) => x.date >= cutoff);
  },
  'tx.delete'(s, { id }) {
    s.tx = s.tx.filter((x) => x.id !== id);
  },

  // Payday checklist. Checking off a savings move or extra debt payment changes
  // that bucket or balance; the record keeps exactly what was applied so
  // unchecking puts it back.
  'check.set'(s, { week, item }) {
    const w = (s.weeks[week] ||= { done: {} });
    if (w.done[item.id]) return;
    const rec = { kind: item.kind || null, amount: item.amount || 0, goalId: item.goalId || null, debtId: item.debtId || null, label: item.label };
    if (rec.kind === 'goal') {
      const g = byId(s.goals, rec.goalId);
      if (!g) return;
      g.saved += rec.amount;
    }
    if (rec.kind === 'extra') {
      const d = debtRef(s, rec.debtId);
      if (!d || d.balance == null) return;
      rec.amount = Math.min(rec.amount, d.balance);
      d.balance -= rec.amount;
    }
    w.done[item.id] = rec;
    const keep = Object.keys(s.weeks).sort().slice(-12);
    for (const k of Object.keys(s.weeks)) if (!keep.includes(k)) delete s.weeks[k];
  },
  'check.unset'(s, { week, itemId }) {
    const rec = s.weeks[week]?.done?.[itemId];
    if (!rec) return;
    if (rec.kind === 'goal') {
      const g = byId(s.goals, rec.goalId);
      if (g) g.saved = Math.max(0, g.saved - rec.amount);
    }
    if (rec.kind === 'extra') {
      const d = debtRef(s, rec.debtId);
      if (d && d.balance != null) d.balance += rec.amount;
    }
    delete s.weeks[week].done[itemId];
  },
};

// The phone's view = the shared copy + this phone's changes that haven't reached it yet.
export function rebase(remoteState, recentOps, pending) {
  const seen = new Set(recentOps || []);
  return pending.filter((op) => !seen.has(op.opId)).reduce(applyOp, remoteState);
}
