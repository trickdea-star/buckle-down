// The shared budget in Firebase: sign-in, the household (DJ + Julie), and syncing.
// Firebase loads in the background so the app still opens instantly with no signal.
import { FIREBASE_CONFIG } from './firebase-config.js';

const SDK = 'https://www.gstatic.com/firebasejs/13.4.0';
let fb = null;

async function load() {
  if (fb) return fb;
  const [appM, authM, fsM] = await Promise.all([
    import(`${SDK}/firebase-app.js`),
    import(`${SDK}/firebase-auth.js`),
    import(`${SDK}/firebase-firestore.js`),
  ]);
  const app = appM.initializeApp(FIREBASE_CONFIG);
  fb = { ...authM, ...fsM, auth: authM.getAuth(app), db: fsM.getFirestore(app) };
  return fb;
}

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I/L mix-ups
function randomCode(n, chars = CODE_CHARS) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return [...bytes].map((b) => chars[b % chars.length]).join('');
}

// Friendly words for Firebase's error codes.
export function errorText(e) {
  const code = (e && e.code) || '';
  const map = {
    'auth/invalid-email': "That email doesn't look right.",
    'auth/missing-password': 'Enter a password.',
    'auth/weak-password': 'Use at least 6 characters for the password.',
    'auth/email-already-in-use': 'That email already has an account. Tap Sign in instead.',
    'auth/invalid-credential': "Email or password doesn't match. Try again, or reset the password.",
    'auth/wrong-password': "Email or password doesn't match. Try again, or reset the password.",
    'auth/user-not-found': "No account with that email. Check the spelling and try again.",
    // New sign-ups are switched off in Firebase once both people have a login.
    'auth/admin-restricted-operation': 'New logins are turned off for this budget. If you already have one, tap Sign in.',
    'auth/too-many-requests': 'Too many tries. Wait a minute, then try again.',
    'auth/network-request-failed': 'No internet connection. Try again when you have signal.',
    'permission-denied': "That didn't work. Check the code and try again.",
    unavailable: 'No internet connection. Try again when you have signal.',
  };
  return map[code] || (e && e.friendly) || 'Something went wrong. Try again.';
}

export const sync = {
  user: null, // Firebase user, or null when signed out
  ready: false, // true once Firebase has said who's signed in
  hid: null, // the household (shared budget) id
  members: [],
  updatedBy: null,
  loadFailed: false,
  _unwatch: null,
  _on: { user() {}, remote() {}, error() {} },

  on(event, fn) {
    this._on[event] = fn;
  },

  async start(cachedHid) {
    let f;
    try {
      f = await load();
    } catch (e) {
      this.loadFailed = true;
      this._on.user(null);
      return;
    }
    f.onAuthStateChanged(f.auth, async (u) => {
      this.stopWatch();
      this.user = u;
      this.hid = null;
      if (u) {
        this.hid = cachedHid && cachedHid.uid === u.uid ? cachedHid.hid : null;
        if (!this.hid) {
          try {
            const snap = await f.getDoc(f.doc(f.db, 'users', u.uid));
            this.hid = snap.exists() ? snap.data().hid : null;
          } catch (e) {
            this._on.error(e);
          }
        }
        if (this.hid) this.watch();
      }
      this.ready = true;
      this._on.user(u);
    });
  },

  async signIn(email, password) {
    const f = await load();
    await f.signInWithEmailAndPassword(f.auth, email, password);
  },
  async signUp(email, password) {
    const f = await load();
    await f.createUserWithEmailAndPassword(f.auth, email, password);
  },
  async resetPassword(email) {
    const f = await load();
    await f.sendPasswordResetEmail(f.auth, email);
  },
  async signOut() {
    const f = await load();
    this.stopWatch();
    await f.signOut(f.auth);
  },

  // DJ: start the shared budget from what's on this phone.
  async createHousehold(state) {
    const f = await load();
    const uid = this.user.uid;
    const hid = randomCode(20, 'abcdefghijkmnpqrstuvwxyz23456789');
    await f.setDoc(f.doc(f.db, 'households', hid), {
      members: [uid],
      state: JSON.stringify(state),
      recentOps: [],
      rev: 1,
      createdAt: f.serverTimestamp(),
      updatedAt: f.serverTimestamp(),
      updatedBy: uid,
    });
    await f.setDoc(f.doc(f.db, 'users', uid), { hid });
    this.hid = hid;
    this.watch();
    return hid;
  },

  // A one-time code the other person types (or opens as a link) to join.
  async createInvite() {
    const f = await load();
    const code = randomCode(8);
    await f.setDoc(f.doc(f.db, 'invites', code), { hid: this.hid, createdBy: this.user.uid, createdAt: f.serverTimestamp() });
    return code;
  },

  // Julie: join DJ's budget with the code.
  async join(rawCode) {
    const f = await load();
    const code = rawCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const uid = this.user.uid;
    const inv = await f.getDoc(f.doc(f.db, 'invites', code));
    if (!inv.exists()) throw Object.assign(new Error('bad code'), { friendly: "That code didn't work. Check it with DJ and try again." });
    const hid = inv.data().hid;
    const ref = f.doc(f.db, 'households', hid);
    try {
      await f.updateDoc(ref, { members: f.arrayUnion(uid), joinCode: code });
    } catch (e) {
      // Already a member (joined before on another phone)? Then reading works.
      try {
        await f.getDoc(ref);
      } catch {
        throw Object.assign(e, { friendly: 'This budget already has two people, or the code expired. Ask for a new code.' });
      }
    }
    await f.setDoc(f.doc(f.db, 'users', uid), { hid });
    f.deleteDoc(f.doc(f.db, 'invites', code)).catch(() => {});
    this.hid = hid;
    this.watch();
    return hid;
  },

  watch() {
    this.stopWatch();
    const ref = fb.doc(fb.db, 'households', this.hid);
    this._unwatch = fb.onSnapshot(
      ref,
      (snap) => {
        if (!snap.exists()) return;
        const d = snap.data();
        this.members = d.members || [];
        this.updatedBy = d.updatedBy || null;
        let state;
        try {
          state = JSON.parse(d.state);
        } catch (e) {
          this._on.error(e);
          return;
        }
        this._on.remote({ state, recentOps: d.recentOps || [], fromServer: !snap.metadata.hasPendingWrites });
      },
      (e) => this._on.error(e)
    );
  },

  stopWatch() {
    if (this._unwatch) this._unwatch();
    this._unwatch = null;
  },

  // Replay this phone's waiting changes onto the shared copy, all or nothing.
  async commitOps(ops, applyOp) {
    const f = await load();
    const ref = f.doc(f.db, 'households', this.hid);
    const uid = this.user.uid;
    await f.runTransaction(f.db, async (t) => {
      const snap = await t.get(ref);
      if (!snap.exists()) throw new Error('Shared budget not found');
      const d = snap.data();
      let st = JSON.parse(d.state);
      const recent = [...(d.recentOps || [])];
      for (const op of ops) {
        if (recent.includes(op.opId)) continue;
        st = applyOp(st, op);
        recent.push(op.opId);
      }
      t.update(ref, { state: JSON.stringify(st), recentOps: recent.slice(-300), rev: (d.rev || 0) + 1, updatedAt: f.serverTimestamp(), updatedBy: uid });
    });
  },
};
