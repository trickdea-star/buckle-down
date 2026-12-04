# Buckle Down

DJ's family budget app: a phone web app (add to Home Screen on iPhone) that turns each week's pay
into a plan — bills set aside, card minimums + extra debt payment, savings buckets, weekly spending money.
Live at https://trickdea-star.github.io/buckle-down/

- Plain HTML/CSS/JS, no build step. `index.html`, `styles.css`, `js/app.js` (screens), `js/budget.js`
  (all money math, integer cents), `js/store.js` (this phone's copy), `js/ops.js` (every change as a
  replayable step), `js/sync.js` (Firebase sign-in + the shared copy).
- **No budget data is in this repo.** Each household's budget lives in Firebase (Firestore), readable only by
  its two members (`firestore.rules`). `js/firebase-config.js` only names the project; it is not a secret.
- Run locally: `python -m http.server 8768 --bind 127.0.0.1` in this folder.
  `?today=2026-12-04` pretends it's another day for testing; `window.__bd` exposes state + math in the console.
- Tests for the sync logic: open `tools/ops_test.html` from the local server.
- Icons: `python tools/make_icons.py`.

## How the math works
- Monthly bill → weekly set-aside = monthly × 12 ÷ 52 (a $1,000 bill → $230.77/week).
- The week starts on the weekly payday. A biweekly check is split in half: half used that week, half held for the next.
- Debt payoff: monthly simulation — add interest (APR ÷ 12), pay every minimum, the rest goes to debts in
  payoff order; the monthly total stays fixed so a paid-off debt's payment rolls to the next.
- Loans (car notes, student loan) are bills with `kind: 'loan'`; once they have a balance and APR they join the
  payoff list, with their monthly payment as the minimum. Default order is the debt snowball.
- Color theme + light/dark are per phone (`buckle-down:theme` in localStorage), never part of the synced budget.

## How two phones stay in step
Every change is a small step (`applyOp`). It applies on the phone right away, waits in a queue, and is replayed
on the newest shared copy inside a Firestore transaction, so two phones changing things at once never overwrite
each other. The shared copy remembers the last 300 step ids, so a retried step never counts twice.

## Next
- Phone reminders (payday plan, bills due, Thursday check-in): iOS web push for Home Screen apps,
  sent on a schedule by a free GitHub Actions job.
