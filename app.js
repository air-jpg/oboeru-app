/* おぼえる — a quiz page for one learning set.
 *
 * The page reads bank.json (questions built by engine/build_bank.py) and writes
 * one file of answer events per device. Nothing else on the server changes, so
 * two devices never fight over the same file; the engine merges the per-device
 * logs when it rebuilds state.
 *
 * The review rule lives in schedule.js, which engine/ingest.py mirrors and
 * tools/check_schedule.py compares. Nothing here decides when a card is due.
 *
 * The look is a marked answer sheet. Questions are set in ink; an answer is
 * marked in vermilion the way a teacher marks a paper, a circle on the right
 * choice and a stroke through a wrong one. After the mark, every choice turns
 * over to say what it really is, because the wrong choices are real answers to
 * other questions (or fail a rule for a stated reason), and seeing that is the
 * point of having them.
 */
'use strict';

const LS = {
  cfg: 'obo.cfg',
  bank: 'obo.bank.',
  events: 'obo.events.',
  sha: 'obo.sha.',
  device: 'obo.device',
  dirty: 'obo.dirty.',
  sent: 'obo.sent.',     // how many of this device's answers the last send carried
  primed: 'obo.primed.', // the set's read was shown before its first sitting
  sets: 'obo.sets',
  notes: 'obo.notes',
  qids: 'obo.qids.',     // the ids of a set's questions, kept when its questions are not
  reports: 'obo.reports.', // questions the learner said are wrong or of no use
  tourAt: 'obo.tourAt',  // where the last sitting over all sets left off
};

const SESSION_LEN = 12;
const BACKLOG = 2 * SESSION_LEN;   // reviews waiting beyond this pause new questions
// New questions per day. Reviews are never capped; new ones are, so a day has
// an end and tomorrow's reviews stay a size that fits in ten minutes.
const NEW_PER_DAY = 12;
// The day's new questions follow how the reviews are going. A model of
// learning puts the best rate of success near 85% (Wilson et al. 2019, a
// result from learning machines, taken here as a guide, not a measured human
// figure), so
// when the answers to questions last met on an earlier day fall below 80%
// over the past week, fewer new ones come until the reviews recover. A
// "わからない" counts as a miss: it says the card did not stay. With a
// deadline ahead the full number stays, as coverage comes first then.
const PACE_MIN_REVIEWS = 20;
const PACE_STEPS = [[0.80, NEW_PER_DAY], [0.65, 8], [0, 4]];
// A category holding this many questions met but not yet known takes no new
// ones while other categories still have some, so unknowns of one kind do
// not pile on each other and the categories that come easily move ahead
// (Metcalfe & Kornell 2005: study goes best from the nearly known outward).
const LOAD_CAP = 5;
// A card missed twice in a sitting is due at once by the review rule, which
// would leave a one-question sitting waiting the moment the last one ends.
// The page offers a card no sooner than ten minutes after its last answer;
// the rule itself, and engine/ingest.py, are unchanged.
const REST_MIN = 10;
const RELEARN_MIN = 15;
function readyAt(st) {
  if (!st || st.due === null) return null;
  // Left wrong: not in the same sitting, but at the end of a later one that
  // starts a quarter of an hour on, or tomorrow. Recall spaced by a gap holds
  // better than recall a minute after the answer was read (Dunlosky et al.
  // 2013 and Cepeda et al. 2006, research/life-learning-science.txt L-23 and
  // L-78). With a deadline close, ten minutes is enough.
  if (st.lastCorrect === false && !(deadlineMs() > Date.now())) {
    return Math.max(st.due, (st.lastTs || 0) + RELEARN_MIN * 60000);
  }
  return Math.max(st.due, (st.lastTs || 0) + REST_MIN * 60000);
}
// A question missed in a sitting used to come back a few questions later.
// Asked again a minute after its answer was read, it was answered from the
// screen just seen, not from memory, and the learner found the same question
// coming round again and again (2026-10-15). A miss now waits for tomorrow,
// which the review rule already gives it; REASK_MAX is 0.
const REASK_GAP = 3;
// A question takes taps only after it has been on screen this long, so a
// second tap on "次の問題" cannot land on the next question's choices or
// "わからない" and be kept as an answer.
const TAP_GUARD_MS = 450;
function tooSoon() {
  return !!(S.session && Date.now() - S.session.shownAt < TAP_GUARD_MS);
}
const REASK_MAX = 0;

const S = {
  cfg: null,
  bank: null,
  events: [],       // this device's events, the ones we own and sync
  remote: [],       // events read from other devices, read only
  qstate: new Map(),
  session: null,
  mode: 'remote',   // 'remote' (GitHub) or 'local' (bank.json next to the page)
  syncing: false,
  pushAgain: false,
  dirty: false,
  lastSyncError: '',
  screen: '',
};

/* ---------- small helpers ---------- */

const $ = (id) => document.getElementById(id);
const nowIso = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const parseTs = (s) => (s ? Date.parse(s) : 0);
const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Build an element. h('p', {class: 'x'}, 'text', child) */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.appendChild(typeof kid === 'string' ? document.createTextNode(kid) : kid);
  }
  return el;
}

/** A set's emblem: shapes on a 100 square, each painted "ink", "paper" or
 *  "mark". Built element by element from the data; no markup is inserted. */
function paintArt(art) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'art');
  const paint = { ink: 'var(--s-ink, var(--ink))', paper: 'var(--s-paper, var(--paper))', mark: 'var(--s-mark, var(--mark))' };
  for (const s of art || []) {
    if (!['circle', 'path', 'rect'].includes(s.shape)) continue;
    const el = document.createElementNS(ns, s.shape);
    for (const k of ['cx', 'cy', 'r', 'd', 'x', 'y', 'width', 'height', 'rx']) {
      if (s[k] !== undefined) el.setAttribute(k, String(s[k]));
    }
    const colour = paint[s.paint] || paint.ink;
    if (s.stroke) {
      el.style.fill = 'none';
      el.style.stroke = colour;
      el.style.strokeWidth = String(s.stroke);
      el.style.strokeLinecap = 'round';
    } else {
      el.style.fill = colour;
    }
    svg.appendChild(el);
  }
  return svg;
}

let markCount = 0;
/** A brush mark, drawn in. The filled shape of the stroke is shown through a
 *  mask: a wide line along the stroke's centre, run from start to end, so the
 *  red appears in the order a brush would lay it down. Each mark gets its own
 *  mask; a <use> could not be animated one copy at a time. */
function svgUse(id, cls) {
  const ns = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs) => {
    const e = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    return e;
  };
  const svg = el('svg', { class: cls, viewBox: '0 0 100 100', 'aria-hidden': 'true' });
  const maskId = `mark-${++markCount}`;
  const mask = el('mask', { id: maskId, maskUnits: 'userSpaceOnUse', x: '-10', y: '-10', width: '120', height: '120' });
  document.querySelectorAll(`#${id} .guide`).forEach((g, i) => {
    mask.appendChild(el('path', { d: g.getAttribute('d'), pathLength: '1', class: `reveal reveal-${i}` }));
  });
  const ink = el('g', { mask: `url(#${maskId})`, class: 'ink' });
  document.querySelectorAll(`#${id} .ink`).forEach((p) => ink.appendChild(el('path', { d: p.getAttribute('d') })));
  svg.append(el('defs', {}), ink);
  svg.firstChild.appendChild(mask);
  return svg;
}

function uid() {
  if (crypto.randomUUID) return crypto.randomUUID().slice(0, 18);
  return Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
}

function readLS(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

function writeLS(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    return false;
  }
}

/* ---------- the questions on the device ----------
 *
 * The sets together are about seven megabytes of questions, more than the few
 * an origin gets in localStorage, and a full store would stop the answers
 * being saved as well. They live in IndexedDB instead, which is measured
 * against the disk rather than a few megabytes, so every set opened once
 * stays on the device and a sitting over all the sets can go on without the
 * network. Everything else is small and stays in localStorage.
 */
const DB_NAME = 'oboeru';
const DB_STORE = 'bank';
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, 1);
    } catch (e) {
      resolve(null);                        // blocked, as in a private window
      return;
    }
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(DB_STORE)) req.result.createObjectStore(DB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return dbPromise;
}

function dbRun(mode, run) {
  return openDB().then((db) => {
    if (!db) return null;
    return new Promise((resolve) => {
      let tx;
      try {
        tx = db.transaction(DB_STORE, mode);
      } catch (e) {
        resolve(null);
        return;
      }
      const req = run(tx.objectStore(DB_STORE));
      tx.oncomplete = () => resolve(req ? req.result : true);
      tx.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });
  }).catch(() => null);
}

const dbGet = (key) => dbRun('readonly', (st) => st.get(key));
const dbPut = (key, value) => dbRun('readwrite', (st) => st.put(value, key));

/** Keep a set's questions on the device for opening it again without the
 *  network. Every set opened is kept, not only the one in front. */
async function saveBank(domain, bank) {
  // the ids alone are small, and let the set list count another set's reviews
  writeLS(LS.qids + domain, (bank.questions || []).map((q) => q.id));
  const ok = await dbPut(domain, bank);
  if (ok !== null) return true;
  // no IndexedDB here: fall back to the old shelf of one, so the set in front
  // still opens without the network
  try {
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LS.bank) && k !== LS.bank + domain) localStorage.removeItem(k);
    }
  } catch (e) { /* storage blocked: nothing to clear */ }
  return writeLS(LS.bank + domain, bank);
}

/** Questions left in localStorage by an earlier version move across once and
 *  give their room back. Asking to keep the store is a hint, not a question
 *  put to the reader: the browser decides it quietly. */
async function adoptOldBanks() {
  let keys = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LS.bank)) keys.push(k);
    }
  } catch (e) { /* storage blocked: nothing to move */ }
  for (const k of keys) {
    const bank = readLS(k, null);
    if (!bank) continue;
    const moved = await dbPut(k.slice(LS.bank.length), bank);
    if (moved === null) return;             // no IndexedDB: leave them be
    try { localStorage.removeItem(k); } catch (e) { /* blocked */ }
  }
  try {
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  } catch (e) { /* not offered here */ }
}

/** The questions kept for a set, from IndexedDB or, for a device that saved
 *  them before they moved there, from localStorage. */
async function loadBank(domain) {
  const held = await dbGet(domain);
  if (held) return held;
  const old = readLS(LS.bank + domain, null);
  if (old) {
    // move it across once, and give the room in localStorage back
    const moved = await dbPut(domain, old);
    if (moved !== null) {
      try { localStorage.removeItem(LS.bank + domain); } catch (e) { /* blocked */ }
    }
    return old;
  }
  return null;
}

/** How many reviews are waiting in a set now, from the answers this device
 *  keeps and the set's question ids; null when the set was not begun here. */
function dueIn(setId) {
  const now = Date.now();
  const waiting = (ids, get) => ids.filter((id) => {
    const at = readyAt(get(id));
    return at !== null && at <= now;
  }).length;
  if (setId === S.cfg.domain && S.bank) return waiting(S.bank.questions.map((q) => q.id), (id) => S.qstate.get(id));
  const events = readLS(LS.events + setId, null);
  const ids = readLS(LS.qids + setId, null);
  if (!events || !events.length || !ids) return null;
  const table = Schedule.replay(events, Schedule.DEFAULT_INTERVALS, 0, Schedule.DEFAULT_FRACTIONS);
  return waiting(ids, (id) => table[id]);
}

function deviceId() {
  let d = readLS(LS.device, null);
  if (!d) {
    const ua = navigator.userAgent;
    const kind = /iPhone|iPad|iPod/.test(ua) ? 'ios' : /Android/.test(ua) ? 'android' : /Mac/.test(ua) ? 'mac' : 'pc';
    d = kind + '-' + uid().slice(0, 8);
    writeLS(LS.device, d);
  }
  return d;
}

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function shuffle(arr, seed) {
  // deterministic when a seed is given, so a reloaded question keeps its order
  let s = 0;
  for (let i = 0; i < String(seed).length; i++) s = (s * 31 + String(seed).charCodeAt(i)) >>> 0;
  const rnd = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor((seed === undefined ? Math.random() : rnd()) * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Join two pieces, with a space where a Latin word meets Japanese, as a
 *  typesetter would: "F のディグリー", "キー C の C". */
function join(a, b) {
  const latinEnd = /[A-Za-z0-9#♯♭)]$/.test(a);
  const latinStart = /^[A-Za-z0-9(]/.test(b);
  return a + (latinEnd !== latinStart ? ' ' : '') + b;
}

/** "10分後" "3日後": how far off a moment is, in the units a person would use. */
function fromNow(ms) {
  const min = Math.round((ms - Date.now()) / 60000);
  if (min < 1) return '次の回';
  // a learning day begins at 4am; a later day is named by its count, not hours
  const days = Math.round((Schedule.dayStart(ms, 0) - Schedule.dayStart(Date.now(), 0)) / Schedule.DAY_MS);
  if (days === 1) return 'あす';
  if (days >= 2) return days < 14 ? `${days}日後` : `${Math.round(days / 7)}週間後`;
  if (min < 60) return `${min}分後`;
  return `${Math.round(min / 60)}時間後`;
}

/* ---------- scheduling (mirror of engine/ingest.py) ---------- */

function intervals() {
  return (S.bank && S.bank.review_intervals_minutes) || Schedule.DEFAULT_INTERVALS;
}

function deadlineMs() {
  const dl = S.bank && S.bank.deadline ? Date.parse(S.bank.deadline) : NaN;
  return Number.isNaN(dl) ? 0 : dl;
}

function fractions() {
  return (S.bank && S.bank.deadline_fractions) || Schedule.DEFAULT_FRACTIONS;
}

function applyEvent(st, ev) {
  Schedule.apply(st, !!ev.correct, parseTs(ev.ts), intervals(), deadlineMs(), fractions());
}

function rebuildState() {
  const table = Schedule.replay(S.events.concat(S.remote), intervals(), deadlineMs(), fractions());
  S.qstate = new Map(Object.entries(table));
  // a question that asks is answered once and never comes back to review
  for (const q of (S.bank && S.bank.questions) || []) {
    const st = q.ask && S.qstate.get(q.id);
    if (st) st.due = null;
  }
  return S.qstate;
}

/* ---------- queue ---------- */

/** Questions met for the first time today, on this device or another. */
function newToday() {
  const start = new Date(Schedule.dayStart(Date.now(), 0));
  const firstAt = new Map();
  for (const e of S.events.concat(S.remote)) {
    const t = parseTs(e.ts);
    if (!firstAt.has(e.qid) || t < firstAt.get(e.qid)) firstAt.set(e.qid, t);
  }
  let n = 0;
  for (const t of firstAt.values()) if (t >= start.getTime()) n += 1;
  return n;
}

/** The past week's answers to questions last met on an earlier learning day,
 *  the share of them that were right, and the new questions that allows. */
function reviewPace() {
  const ids = new Set();
  const all = [];
  for (const e of S.events.concat(S.remote)) {
    if (!e || !e.qid || ids.has(e.id)) continue;
    ids.add(e.id);
    all.push(e);
  }
  all.sort((a, b) => parseTs(a.ts) - parseTs(b.ts));
  const weekAgo = Date.now() - 7 * Schedule.DAY_MS;
  const last = new Map();
  let n = 0;
  let right = 0;
  for (const e of all) {
    const t = parseTs(e.ts);
    const prev = last.get(e.qid);
    if (prev !== undefined && t >= weekAgo && Schedule.dayStart(prev, 0) < Schedule.dayStart(t, 0)) {
      n += 1;
      if (e.correct) right += 1;
    }
    last.set(e.qid, t);
  }
  const acc = n ? right / n : null;
  // a set that diagnoses names its own day's number
  const own = S.bank && S.bank.new_per_day;
  let cap = own || NEW_PER_DAY;
  if (!own && n >= PACE_MIN_REVIEWS && !(deadlineMs() > Date.now())) {
    cap = PACE_STEPS.find(([floor]) => acc >= floor)[1];
  }
  return { n, acc, cap };
}

/** Whole learning days since the last answer before today, or 0. */
function daysAway() {
  const today = Schedule.dayStart(Date.now(), 0);
  let last = 0;
  for (const e of S.events.concat(S.remote)) {
    const t = parseTs(e.ts);
    if (t < today && t > last) last = t;
  }
  if (!last) return 0;
  const done = S.events.concat(S.remote).some((e) => parseTs(e.ts) >= today);
  return done ? 0 : Math.round((today - Schedule.dayStart(last, 0)) / Schedule.DAY_MS);
}

/** New questions still allowed today. */
function newRoom() {
  return Math.max(0, reviewPace().cap - newToday());
}

/** Questions met but not yet known, by category. */
function learningLoad() {
  const load = new Map();
  for (const q of S.bank.questions) {
    const st = S.qstate.get(q.id);
    if (st && !Schedule.known(st)) load.set(q.category, (load.get(q.category) || 0) + 1);
  }
  return load;
}

/** In season this month or the next, for an item that names its months. */
function inSeason(q, atMs) {
  if (!q.months || !q.months.length) return false;
  const m = new Date(atMs).getMonth() + 1;
  return q.months.includes(m) || q.months.includes((m % 12) + 1);
}

/** Up to `room` new questions in the bank's order, passing over a category
 *  that already holds LOAD_CAP unknowns while another one can take the place.
 *  In a set whose items carry their months, what is in season now and next
 *  month comes first, so what is learnt can be eaten this week. */
function pickFresh(fresh, room) {
  if (room <= 0) return [];
  const load = learningLoad();
  const now = Date.now();
  // the foods trade places among themselves; the words and reasons between
  // them keep theirs, so a set's first words still come first
  const foods = fresh.filter((q) => q.months);
  const ranked = foods.filter((q) => inSeason(q, now)).concat(foods.filter((q) => !inSeason(q, now)));
  let k = 0;
  const order = foods.length ? fresh.map((q) => (q.months ? ranked[k++] : q)) : fresh;
  const out = [];
  const held = [];
  for (const q of order) {
    if (out.length >= room) break;
    const n = load.get(q.category) || 0;
    if (n >= LOAD_CAP) {
      held.push(q);
      continue;
    }
    out.push(q);
    load.set(q.category, n + 1);
  }
  for (const q of held) {
    if (out.length >= room) break;
    out.push(q);
  }
  return out;
}

function buildQueue(opts) {
  const only = (opts && opts.only) || null;   // 'weak' limits to items answered wrong
  const extra = !!(opts && opts.extra);       // past today's new-question cap, asked for
  const now = Date.now();
  const qs = S.bank.questions;
  const byId = new Map(qs.map((q) => [q.id, q]));
  const wrongItems = new Set();
  for (const [qid, st] of S.qstate) {
    if (st.history.includes('x') && byId.has(qid)) wrongItems.add(byId.get(qid).item);
  }

  const due = [];
  const fresh = [];
  const relearn = [];   // missed earlier today: at the end of a later sitting
  const todayStart = Schedule.dayStart(now, 0);
  const told = reportedIds();
  for (const q of qs) {
    if (told.has(q.id)) continue;
    if (q.ask && S.qstate.has(q.id)) continue;   // asked once
    if (only === 'weak' && !wrongItems.has(q.item)) continue;
    if (!unlocked(q)) continue;
    const st = S.qstate.get(q.id);
    if (!st) fresh.push(q);
    else if (st.due !== null && readyAt(st) <= now) {
      if (st.lastCorrect === false && (st.lastTs || 0) >= todayStart) relearn.push(q);
      else due.push(q);
    }
  }
  // More reviews waiting than two sittings (after days away): new questions
  // rest until they are down, and the cards on the shortest gaps come first,
  // as they are the likeliest to slip. Nothing is asked; the home says why.
  const backlog = !extra && !only && due.length > BACKLOG;
  const stOf = (q) => S.qstate.get(q.id);
  due.sort((a, b) => (backlog ? stOf(a).box - stOf(b).box : 0) || stOf(a).due - stOf(b).due);
  // A day's answers stay near two sittings: new questions fill only what the
  // reviews waiting and the reviews already answered today leave of BACKLOG.
  const start = Schedule.dayStart(now, 0);
  const reviewedToday = new Set(S.events.concat(S.remote)
    .filter((e) => parseTs(e.ts) >= start && !e.first_seen).map((e) => e.qid)).size;
  const dayRoom = Math.max(0, BACKLOG - due.length - reviewedToday);
  const room = extra ? SESSION_LEN : backlog ? 0 : S.bank.new_per_day ? newRoom() : Math.min(newRoom(), dayRoom);
  fresh.splice(0, fresh.length, ...pickFresh(fresh, room));

  // Interleave review and new so the session is not two blocks.
  const out = [];
  let i = 0;
  let j = 0;
  // four or fewer left after this sitting join it, so no sitting of two
  const len = due.length + fresh.length - SESSION_LEN <= 4 ? SESSION_LEN + 4 : SESSION_LEN;
  const wantDue = Math.min(due.length, Math.ceil(len * 0.7));
  while (out.length < len && (i < due.length || j < fresh.length)) {
    const takeDue = i < wantDue && (j >= fresh.length || out.length % 3 !== 2);
    if (takeDue && i < due.length) out.push(due[i++]);
    else if (j < fresh.length) out.push(fresh[j++]);
    else if (i < due.length) out.push(due[i++]);
    else break;
  }
  if (opts && opts.relearn) return { list: relearn.slice(0, SESSION_LEN), due: 0, fresh: 0, backlog, relearn: relearn.length, only: true };
  // the ones missed earlier today close the sitting, so the others come between
  const tail = relearn.slice(0, Math.max(0, SESSION_LEN + 4 - out.length));
  return { list: spaceOutItems(out).concat(tail), due: i, fresh: j, backlog, relearn: relearn.length, tail: tail.length };
}

/** A question naming the answer and asking which item it belongs to only makes
 *  sense once the item itself is known, so it waits for its forward sibling.
 *  Little & Bjork's benefit comes from weighing the choices against each other,
 *  which a learner who has never met any of them cannot do. */
function unlocked(q) {
  if (!q.after) return true;
  return Schedule.known(S.qstate.get(q.after));
}

/** Avoid two questions about the same item back to back. */
function spaceOutItems(list) {
  const out = [];
  const rest = list.slice();
  while (rest.length) {
    let pick = 0;
    if (out.length) {
      const prev = out[out.length - 1].item;
      const alt = rest.findIndex((q) => q.item !== prev);
      if (alt > 0) pick = alt;
    }
    out.push(rest.splice(pick, 1)[0]);
  }
  return out;
}

/* ---------- GitHub ---------- */

function api(path, init) {
  const cfg = S.cfg;
  const url = `https://api.github.com/repos/${cfg.repo}/contents/${path}`;
  const headers = Object.assign(
    {
      Authorization: `Bearer ${cfg.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    (init && init.headers) || {}
  );
  return fetch(url, Object.assign({}, init, { headers }));
}

async function fetchBank() {
  if (S.mode === 'local') {
    const res = await fetch('bank.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('bank.json を読み込めませんでした。');
    return res.json();
  }
  const res = await api(`domains/${S.cfg.domain}/bank.json`, {
    headers: { Accept: 'application/vnd.github.raw+json' },
  });
  if (!res.ok) throw new Error(await describe(res));
  return res.json();
}

async function describe(res) {
  let detail = '';
  try {
    const body = await res.json();
    detail = body.message || '';
  } catch (e) { /* no body */ }
  if (res.status === 401) return 'トークンが通りませんでした。期限切れか入力違いです。';
  if (res.status === 403) return 'このトークンには読み書きの権限がありません。';
  if (res.status === 404) return 'リポジトリか学習セットが見つかりません。';
  return `通信に失敗しました(${res.status}${detail ? ' ' + detail : ''})。`;
}

async function pullRemoteEvents() {
  if (S.mode === 'local') return;
  const mine = `device-${deviceId()}.json`;
  const res = await api(`domains/${S.cfg.domain}/events`);
  if (res.status === 404) return;            // no events yet
  if (!res.ok) throw new Error(await describe(res));
  const list = await res.json();
  const files = list.filter((f) => f.type === 'file' && f.name.endsWith('.json'));
  const out = [];
  for (const f of files) {
    if (f.name === mine) {
      writeLS(LS.sha + S.cfg.domain, f.sha);
      continue;
    }
    const r = await api(`domains/${S.cfg.domain}/events/${f.name}`, {
      headers: { Accept: 'application/vnd.github.raw+json' },
    });
    if (!r.ok) continue;
    try {
      const body = await r.json();
      const evs = Array.isArray(body) ? body : body.events || [body];
      for (const e of evs) if (e && e.id && e.qid) out.push(e);
    } catch (e) { /* skip a file we cannot read */ }
  }
  S.remote = out;
}

/** Send this device's answers.
 *
 *  An answer given while a send is already in flight is not in that request.
 *  The count that went out is compared with the count now, and a follow-up runs
 *  instead of marking everything saved. Without that, an answer given during a
 *  send would sit on the device while the page said it was saved, which is the
 *  one thing the page must never say.
 */
async function pushEvents() {
  if (S.mode === 'local' || !S.dirty) return;
  if (S.syncing) {
    S.pushAgain = true;
    return;
  }
  S.syncing = true;
  S.pushAgain = false;
  const domain = S.cfg.domain;
  const path = `domains/${domain}/events/device-${deviceId()}.json`;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const sent = S.events.length;
      const body = {
        device: deviceId(),
        domain: domain,
        updated: nowIso(),
        events: S.events.slice(0, sent),
      };
      const sha = readLS(LS.sha + domain, null);
      const payload = {
        message: `answers from ${deviceId()}`,
        content: b64encode(JSON.stringify(body, null, 1) + '\n'),
      };
      if (sha) payload.sha = sha;
      const res = await api(path, { method: 'PUT', body: JSON.stringify(payload) });
      if (res.ok) {
        const out = await res.json();
        writeLS(LS.sha + domain, out.content.sha);
        S.lastSyncError = '';
        S.dirty = S.events.length > sent;
        writeLS(LS.dirty + domain, S.dirty);
        writeLS(LS.sent + domain, sent);
        return;
      }
      if (res.status === 409 || res.status === 422) {
        // another tab wrote this file; take its answers in and try once more
        const cur = await api(path);
        if (cur.ok) {
          const meta = await cur.json();
          writeLS(LS.sha + domain, meta.sha);
          try {
            const theirs = JSON.parse(b64decode(meta.content)).events || [];
            const ids = new Set(S.events.map((e) => e.id));
            for (const e of theirs) if (e && e.id && !ids.has(e.id)) S.events.push(e);
            S.events.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.id < b.id ? -1 : 1));
            saveLocalEvents();
          } catch (e) { /* keep ours */ }
          continue;
        }
      }
      S.lastSyncError = await describe(res);
      return;
    }
  } catch (e) {
    S.lastSyncError = navigator.onLine ? '記録を送れませんでした。' : 'オフラインです。';
  } finally {
    S.syncing = false;
    paintSyncNote();
    pushReports();
    if (S.dirty || S.pushAgain) {
      S.pushAgain = false;
      setTimeout(pushEvents, S.lastSyncError ? 15000 : 250);
    }
  }
}

/* ---------- persistence ---------- */

function saveLocalEvents() {
  const ok = writeLS(LS.events + S.cfg.domain, S.events);
  if (!ok) S.lastSyncError = 'この端末に保存できませんでした。';
}

function record(q, chosen, correct, dunno, ms) {
  const ev = {
    id: uid(),
    ts: nowIso(),
    device: deviceId(),
    domain: S.cfg.domain,
    qid: q.id,
    item: q.item,
    facet: q.facet,
    kind: q.kind,
    choice: chosen,
    correct: correct,
    dunno: !!dunno,
    first_seen: !S.qstate.has(q.id),
    ms: ms,
    bank_built_at: S.bank.built_at || null,
    app: 'obo-2',
  };
  S.events.push(ev);
  saveLocalEvents();
  S.dirty = true;
  writeLS(LS.dirty + S.cfg.domain, true);
  let st = S.qstate.get(q.id);
  if (!st) {
    st = Schedule.blank();
    S.qstate.set(q.id, st);
  }
  applyEvent(st, ev);
  pushEvents();
  return st;
}

/* ---------- screens ---------- */

/** Move to a screen. The change is a cross-fade with a short rise where the
 *  browser can do it (View Transitions), and an instant swap where it cannot
 *  or the person has asked for less motion. */
function show(name, opts) {
  const swap = () => {
    closeTerm();
    closeReport();
    for (const el of document.querySelectorAll('.screen')) el.classList.toggle('on', el.id === 'screen-' + name);
    document.documentElement.dataset.screen = name;
    // the long reads sit on a lighter paper
    document.documentElement.classList.toggle('reading', name === 'primer' || name === 'browse');
    S.screen = name;
    fitDock();
    if (!(opts && opts.keepScroll)) window.scrollTo(0, 0);
    // the stacks measure the cover over them, and the question its lines,
    // which have a size only when shown
    if (name === 'home') fitStacks($('shelf-boxes'));
    if (name === 'quiz') { fitPrompt(); fitChoices(); }
  };
  if (document.startViewTransition && !reduceMotion() && S.screen && S.screen !== name) {
    document.documentElement.dataset.dir = (opts && opts.back) ? 'back' : 'forward';
    document.startViewTransition(swap);
  } else {
    swap();
  }
}

/** The bottom bar changes height (one button or two, a verdict line or not),
 *  and the page has to leave exactly that much room under its last line. */
const dockWatch = typeof ResizeObserver === 'function' ? new ResizeObserver(fitDock) : null;
function fitDock() {
  const dock = document.querySelector('.screen.on .dock:not([hidden])');
  const px = dock ? Math.ceil(dock.getBoundingClientRect().height) : 0;
  document.documentElement.style.setProperty('--dock-h', `${px}px`);
}
if (dockWatch) document.querySelectorAll('.dock').forEach((d) => dockWatch.observe(d));

/** Answers on this device not yet in the repository, or null when the page
 *  cannot tell (answers given before it began counting). */
function unsentCount() {
  if (S.mode === 'local' || !S.dirty) return 0;
  const sent = readLS(LS.sent + S.cfg.domain, null);
  return sent === null ? null : Math.max(0, S.events.length - sent);
}

function paintSyncNote() {
  const n = unsentCount();
  const left = n === null ? '送れていない答えがあります。' : n ? `送れていない答えが${n}件あります。` : '';
  const note = S.mode === 'local'
    ? 'この端末だけで動いています。記録は送りません。'
    : S.lastSyncError
      ? `${S.lastSyncError}${left}この端末に残してあり、つながったら送ります。`
      : S.syncing ? '記録を送っています。' : left;
  for (const id of ['home-msg', 'r-msg']) {
    const el = $(id);
    if (!el) continue;
    el.textContent = note;
    el.dataset.tone = S.lastSyncError ? 'bad' : '';
  }
  // a way to send now, for when the network has come back
  const btn = $('btn-send');
  if (btn) btn.hidden = !(S.mode !== 'local' && S.dirty && !S.syncing);
}

function fmtDeadline() {
  if (!S.bank.deadline) return '';
  const left = Date.parse(S.bank.deadline) - Date.now();
  if (Number.isNaN(left) || left < 0) return '';
  const hrs = Math.floor(left / 3600000);
  if (hrs >= 48) return `目標の日まであと${Math.floor(hrs / 24)}日`;
  if (hrs >= 1) return `目標の日まであと${hrs}時間`;
  return `目標の日まであと${Math.max(1, Math.floor(left / 60000))}分`;
}

function applyTheme() {
  const b = S.bank || {};
  const t = b.theme || {};
  const root = document.documentElement;
  // the page has one light look; the set's dark colours are kept in its
  // theme but not used
  const pairs = [['paper', '--t-paper'], ['ink', '--t-ink'], ['mark', '--t-mark']];
  for (const [k, v] of pairs) {
    if (t[k]) root.style.setProperty(v, t[k]);
    else root.style.removeProperty(v);
  }
  const meta = $('meta-theme');
  if (meta) meta.content = getComputedStyle(root).getPropertyValue('--paper').trim() || '#FFFFFF';
}

/* ---------- line breaks ---------- */

/** Words that must never be split across lines: the set's own item names
 *  and the labels it uses. BudouX does not know "かつお節" is one word. */
let keepWhole = [];
function rememberWords() {
  const b = S.bank;
  const words = new Set();
  for (const it of b.items) {
    for (const w of [it.name, it.short_name]) if (w && w.length > 1 && w.length < 16) words.add(w);
  }
  for (const v of Object.values(b.type_labels || {})) words.add(v);
  for (const v of ['アミノ酸の側', '核酸の側']) words.add(v);
  keepWhole = [...words].sort((x, y) => y.length - x.length);
}

// a range of numbers with its unit, as 20〜50mg
const AMOUNT = /[0-9０-９][0-9０-９.,]*[〜～~][0-9０-９][0-9０-９.,]*[A-Za-z%％℃]*/g;

/** Put text in an element with a break opportunity at each phrase, so a line
 *  never ends in the middle of a word. word-break: keep-all does the rest. */
function phrase(el, text, opts) {
  el.textContent = '';
  el.classList.add('phr');
  if (!text) return el;
  // the set's words a newcomer may not know become buttons that show their
  // meaning; each word is marked once on a screen (opts.seen)
  const marks = opts && opts.terms ? findTerms(text, opts.terms, opts.seen) : [];
  const chunks = window.BudouX ? BudouX.parse(text) : [text];
  // a boundary that falls inside a protected word is dropped
  const cuts = [];
  let at = 0;
  for (const c of chunks.slice(0, -1)) {
    at += c.length;
    cuts.push(at);
  }
  const banned = new Set();
  for (const w of keepWhole) {
    let i = text.indexOf(w);
    while (i !== -1) {
      for (let k = i + 1; k < i + w.length; k++) banned.add(k);
      i = text.indexOf(w, i + 1);
    }
  }
  // a range of numbers with its unit, as 20〜50mg, is read as one amount:
  // no phrase boundary inside it, and no break after its wave dash either
  for (const m of text.matchAll(AMOUNT)) {
    for (let k = m.index + 1; k < m.index + m[0].length; k++) banned.add(k);
  }
  for (const m of marks) {
    for (let k = m.start + 1; k < m.end; k++) banned.add(k);
  }
  // the last phrase, when it is only a few characters, stays with the one
  // before it, so a paragraph does not end on a line of its own two or three
  const lastCut = cuts.filter((c) => !banned.has(c)).pop();
  if (lastCut !== undefined && text.length - lastCut <= 4) banned.add(lastCut);
  const plain = (s) => {
    let i = 0;
    for (const m of s.matchAll(AMOUNT)) {
      el.appendChild(document.createTextNode(s.slice(i, m.index)));
      el.appendChild(h('span', { class: 'amount-range', text: m[0] }));
      i = m.index + m[0].length;
    }
    el.appendChild(document.createTextNode(s.slice(i)));
  };
  // a piece of the text starting at `off`, with any marked word in it as a button
  const put = (s, off) => {
    let i = 0;
    for (const m of marks) {
      if (m.start < off + i || m.end > off + s.length) continue;
      plain(s.slice(i, m.start - off));
      const btn = h('button', { type: 'button', class: 'term', 'data-term': m.term.term,
        'aria-haspopup': 'dialog', text: text.slice(m.start, m.end) });
      i = m.end - off;
      // a button is one block to line breaking, so a full stop or a closing
      // bracket after it could start the next line; they are kept together
      const tail = s.slice(i).match(/^[。、」』）)！？!?]+/);
      if (tail) {
        el.appendChild(h('span', { class: 'term-keep' }, btn, document.createTextNode(tail[0])));
        i += tail[0].length;
      } else {
        el.appendChild(btn);
      }
    }
    plain(s.slice(i));
  };
  let from = 0;
  for (const c of cuts) {
    if (banned.has(c)) continue;
    put(text.slice(from, c), from);
    el.appendChild(document.createElement('wbr'));
    from = c;
  }
  put(text.slice(from), from);
  return el;
}

/* ---------- chord boxes ---------- */

/** A chord box drawn from a fret string, sixth string first: "x32010".
 *  x is a string not played, 0 an open string, a number the fret. Five
 *  frets are shown; when the shape sits higher up, its lowest fret is named
 *  beside the box. Built as SVG element by element, no markup inserted. */
function chordBox(f, name) {
  const ns = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs) => {
    const e = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    return e;
  };
  // one character a string ("x32010"), or commas when a fret runs past 9
  const cells = String(f).includes(',') ? String(f).split(',') : String(f).split('');
  const frets = cells.map((c) => (c === 'x' || c === 'X' ? null : Number(c)));
  const pressed = frets.filter((n) => n > 0);
  const top = pressed.length && Math.max(...pressed) > 5 ? Math.min(...pressed) : 1;
  const W = 120; const H = 132; const left = 22; const gap = 15; const y0 = 30; const row = 18; const rows = 5;
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chord-box', role: 'img',
    'aria-label': `${name ? `${name}の` : ''}押さえ方 ${cells.join(' ')}` });
  for (let s = 0; s < 6; s++) svg.appendChild(el('line', { x1: left + s * gap, y1: y0, x2: left + s * gap, y2: y0 + rows * row, class: 'cb-line' }));
  for (let r = 0; r <= rows; r++) {
    svg.appendChild(el('line', { x1: left, y1: y0 + r * row, x2: left + 5 * gap, y2: y0 + r * row,
      class: r === 0 && top === 1 ? 'cb-nut' : 'cb-line' }));
  }
  if (top > 1) {
    const t = el('text', { x: 4, y: y0 + row * 0.7, class: 'cb-fret' });
    t.textContent = String(top);
    svg.appendChild(t);
  }
  frets.forEach((n, s) => {
    const x = left + s * gap;
    if (n === null) {
      // drawn rather than typed, so the cross and the ring keep one size
      const c = y0 - 11; const d = 4;
      svg.appendChild(el('line', { x1: x - d, y1: c - d, x2: x + d, y2: c + d, class: 'cb-mark' }));
      svg.appendChild(el('line', { x1: x - d, y1: c + d, x2: x + d, y2: c - d, class: 'cb-mark' }));
    } else if (n === 0) {
      svg.appendChild(el('circle', { cx: x, cy: y0 - 11, r: 4.5, class: 'cb-ring' }));
    } else {
      svg.appendChild(el('circle', { cx: x, cy: y0 + (n - top + 0.5) * row, r: 6, class: 'cb-dot' }));
    }
  });
  return svg;
}

/** A map of Japan zoomed to a region, with one place coloured. m is
 *  {"id": "pref-kagawa", "near": [ids of the region]}; the outlines are in
 *  japan-map.js. A place too small to see at this size gets a ring. */
function mapBox(m, name) {
  const J = self.JAPAN_MAP;
  const ns = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs) => {
    const e = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    return e;
  };
  const boxes = (m.near || [m.id]).map((id) => J.boxes[id]).filter(Boolean);
  let x0 = Math.min(...boxes.map((b) => b[0]));
  let y0 = Math.min(...boxes.map((b) => b[1]));
  let x1 = Math.max(...boxes.map((b) => b[0] + b[2]));
  let y1 = Math.max(...boxes.map((b) => b[1] + b[3]));
  // a little of the land around, and never narrower than tall by much
  const pad = Math.max(x1 - x0, y1 - y0) * 0.12;
  x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
  if (x1 - x0 < (y1 - y0) * 0.8) { const c = (x0 + x1) / 2; const w = (y1 - y0) * 0.8; x0 = c - w / 2; x1 = c + w / 2; }
  const W = x1 - x0;
  const svg = el('svg', { viewBox: `${x0.toFixed(1)} ${y0.toFixed(1)} ${W.toFixed(1)} ${(y1 - y0).toFixed(1)}`,
    class: 'map-box', role: 'img', 'aria-label': name ? `${name}の位置の地図` : '色を付けた所がある地図' });
  const stroke = (W / 300).toFixed(2);
  for (const [id, d] of Object.entries(J.prefs)) {
    svg.appendChild(el('path', { d, class: id === m.id ? 'map-on' : (m.near || []).includes(id) ? 'map-near' : 'map-off',
      'stroke-width': stroke }));
  }
  if ((m.near || []).includes('pref-okinawa') || m.id === 'pref-okinawa') {
    const [ix, iy, iw, ih] = J.inset;
    // Okinawa's islands are specks at this size, so its box is what is drawn heavy
    svg.appendChild(el('rect', { x: ix, y: iy, width: iw, height: ih, class: m.id === 'pref-okinawa' ? 'map-ring' : 'map-inset',
      'stroke-width': m.id === 'pref-okinawa' ? (W / 120).toFixed(2) : stroke }));
  }
  const b = J.boxes[m.id];
  if (b && m.id !== 'pref-okinawa' && Math.max(b[2], b[3]) < W * 0.08) {
    svg.appendChild(el('circle', { cx: b[0] + b[2] / 2, cy: b[1] + b[3] / 2, r: Math.max(b[2], b[3]) / 2 + W * 0.04,
      class: 'map-ring', 'stroke-width': (W / 120).toFixed(2) }));
  }
  return svg;
}

function paintMap(host, m, show, name) {
  host.textContent = '';
  host.hidden = !(m && show && self.JAPAN_MAP);
  if (host.hidden) return;
  host.appendChild(mapBox(m, name));
  if (name) host.appendChild(h('p', { class: 'chord-name', text: name }));
}

/** A made-up back label of a bottle, read in the question: {"title": "…",
 *  "rows": [["精米歩合", "55%"], …]}. The words are the ones a real label
 *  must or may carry; the brewery is never a real one. */
function paintLabel(host, d, show) {
  host.textContent = '';
  host.hidden = !(d && show);
  if (host.hidden) return;
  const card = h('div', { class: 'label-card', role: 'group', 'aria-label': 'ラベル' });
  if (d.title) card.appendChild(h('p', { class: 'label-title', text: d.title }));
  card.appendChild(h('dl', { class: 'label-rows' }, (d.rows || []).map(([k, v]) =>
    h('div', { class: 'label-row' }, h('dt', { text: k }), h('dd', { text: v })))));
  host.appendChild(card);
}

/** What each abbreviation stands for and means, one line each, so an
 *  unfamiliar string of capitals does not stop the reading (asked for on
 *  2026-10-15). The words come from domains/abbr.json through the bank. */
function paintAbbr(host, keys) {
  host.textContent = '';
  const all = (S.bank && S.bank.abbr) || {};
  const list = (keys || []).filter((k) => all[k]);
  host.hidden = !list.length;
  for (const k of list) {
    const a = all[k];
    host.appendChild(h('div', { class: 'abbr-row' }, h('dt', { text: k }),
      h('dd', {}, h('span', { class: 'abbr-full', text: a.full }), document.createTextNode(` ${a.mean}`))));
  }
}

function paintChord(host, d, show) {
  host.textContent = '';
  host.hidden = !(d && show);
  if (!d || !show) return;
  host.appendChild(chordBox(d.f, d.name));
  if (d.name && d.at !== 'prompt') host.appendChild(h('p', { class: 'chord-name', text: d.name }));
}

/* ---------- words: a newcomer's glossary, opened from the text ---------- */

const termOrder = new WeakMap();
/** The set's words, the longest first so that a longer word wins over a
 *  shorter one inside it. */
function setTerms() {
  const b = S.bank;
  if (!b) return [];
  if (!termOrder.has(b)) {
    // the set's words, and each abbreviation with its full name and meaning,
    // so one in an explanation can be tapped like a word
    const have = new Set((b.terms || []).map((x) => x.term));
    const abbr = Object.entries(b.abbr || {}).filter(([k]) => !have.has(k))
      .map(([k, a]) => ({ term: k, def: `${a.full}。${a.mean}`, source: '' }));
    termOrder.set(b, (b.terms || []).concat(abbr).sort((x, y) => y.term.length - x.term.length));
  }
  return termOrder.get(b);
}

/** Before an answer, a word whose meaning names one of the choices would
 *  give the answer away, so it is not marked in that question. */
function termsFor(q) {
  const texts = (q.options || []).map((o) => o.text);
  return setTerms().filter((t) => !texts.some((x) => x === t.term || t.def.includes(x) || x.includes(t.term)));
}

/** The first place each word appears in the text, not overlapping a longer
 *  word, and not a word already marked on this screen. */
function findTerms(text, terms, seen) {
  const out = [];
  for (const t of terms) {
    if (seen && seen.has(t.term)) continue;
    // "skip" lists longer words that start with the term but mean something
    // else (冷やして is not 冷や, the sake at room temperature)
    // a word in Latin letters is found only as a whole word: OS is not the
    // end of iOS, nor AI the middle of MAIL
    const latin = /^[A-Za-z0-9.&/+-]+$/.test(t.term);
    const inWord = (i) => latin && (/[A-Za-z0-9]/.test(text[i - 1] || '') || /[A-Za-z0-9]/.test(text[i + t.term.length] || ''));
    const taken = (i) => out.some((m) => i < m.end && i + t.term.length > m.start)
      || (t.skip || []).some((s) => text.startsWith(s, i)) || inWord(i);
    let i = text.indexOf(t.term);
    while (i !== -1 && taken(i)) i = text.indexOf(t.term, i + 1);
    if (i === -1) continue;
    out.push({ start: i, end: i + t.term.length, term: t });
    if (seen) seen.add(t.term);
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Show a word's meaning in the sheet over the dock, or hide it again. */
function openTerm(btn) {
  const t = setTerms().find((x) => x.term === btn.dataset.term);
  const sheet = $('term-sheet');
  if (!t) return;
  if (!sheet.hidden && sheet.dataset.term === t.term) return closeTerm();
  for (const b of document.querySelectorAll('.term[aria-expanded="true"]')) b.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-expanded', 'true');
  sheet.dataset.term = t.term;
  $('term-word').textContent = t.term;
  phrase($('term-def'), t.def);
  sheet.hidden = false;
}

function closeTerm() {
  const sheet = $('term-sheet');
  if (sheet.hidden) return;
  sheet.hidden = true;
  delete sheet.dataset.term;
  for (const b of document.querySelectorAll('.term[aria-expanded="true"]')) b.setAttribute('aria-expanded', 'false');
}

/* ---------- the shelf: every question is a card standing in the box it has reached ---------- */


function boxLabel(b) {
  if (b === 0) return 'はじめ';
  const ivs = intervals();
  const m = ivs[Math.min(b, ivs.length - 1)];
  if (m < 60) return `${m}分`;
  if (m < 1440) return `${Math.round(m / 60)}時間`;
  if (m < 10080) return `${Math.round(m / 1440)}日`;
  return `${Math.round(m / 10080)}週`;
}

/** Cards per box. A question never asked sits in the first box as a pale
 *  card; a card whose time has come is drawn solid, one still waiting light. */
function shelfState() {
  const n = intervals().length;
  const boxes = Array.from({ length: n }, () => ({ due: 0, wait: 0, fresh: 0, ids: [] }));
  const now = Date.now();
  for (const q of S.bank.questions) {
    const st = S.qstate.get(q.id);
    if (!st) {
      boxes[0].fresh += 1;
      boxes[0].ids.push({ id: q.id, kind: 'new' });
      continue;
    }
    const b = boxes[Math.min(st.box, n - 1)];
    const due = st.due !== null && readyAt(st) <= now;
    if (due) b.due += 1;
    else b.wait += 1;
    b.ids.push({ id: q.id, kind: due ? 'due' : 'wait' });
  }
  return boxes;
}

/** A small stable number per card, so each card keeps its own height and lean. */
function jitter(id, salt) {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return ((h >>> 0) % 1000) / 1000;
}

function paintShelf(host, opts) {
  const landed = (opts && opts.landed) || new Set();
  const current = (opts && opts.current) || null;
  const currentLabel = (opts && opts.currentLabel) || '';
  const boxes = shelfState();
  const order = { due: 0, wait: 1, new: 2 };
  host.innerHTML = '';
  let k = 0;
  // A box's cards are one stack, as tall as their share of the whole set: the
  // front hides the first part, and a box holding every card reaches the top.
  // Cards that came in this sitting stand as a second, darker stack with
  // their count over it. Height is the only thing that measures.
  const whole = Math.max(60, S.bank.questions.length);
  const stack = (cards, isNew) => {
    const kind = isNew ? 'landed' : cards.some((c) => c.kind === 'due') ? 'due'
      : cards.some((c) => c.kind === 'wait') ? 'wait' : 'new';
    const el = h('span', { class: `stack stack-${kind}` });
    el.style.setProperty('--share', Math.min(1, cards.length / whole).toFixed(3));
    el.style.setProperty('--n', String(cards.length));
    if (isNew) {
      el.dataset.n = `+${cards.length}`;
      el.style.setProperty('--k', k++);
    }
    return el;
  };
  boxes.forEach((b, i) => {
    const total = b.due + b.wait + b.fresh;
    const cards = h('div', { class: 'cards' });
    const fresh = b.ids.filter((c) => landed.has(c.id));
    const mine = b.ids.filter((c) => c.id === current);
    const rest = b.ids.filter((c) => !landed.has(c.id) && c.id !== current);
    if (rest.length) cards.appendChild(stack(rest, false));
    if (fresh.length) cards.appendChild(stack(fresh, true));
    // this question's card, lifted out of its box with its name on it
    for (const c of mine) {
      const el = h('i', { class: 'card current' + (currentLabel.length > 5 ? ' long' : ''), text: currentLabel });
      cards.appendChild(el);
    }
    host.appendChild(h('div', { class: 'box' + (i >= READY_FROM ? ' kept' : '') + (total ? '' : ' empty') },
      h('div', { class: 'tray' }, cards,
        h('span', { class: 'front' }, total ? h('span', { class: 'box-count' + (total >= 200 ? ' long' : ''), text: String(total) }) : null)),
      h('span', { class: 'box-label', text: boxLabel(i) })));
  });
  host.style.gridTemplateColumns = `repeat(${boxes.length}, minmax(0, 1fr))`;
  requestAnimationFrame(() => fitStacks(host));
  host.setAttribute('role', 'img');
  host.setAttribute('aria-label', boxes.map((b, i) => `${boxLabel(i)}の箱に${b.due + b.wait + b.fresh}問`).join('。'));
  return boxes;
}

/** How tall each stack may grow. On the home a stack may rise above its box
 *  into the cover, up to 24px under whatever text stands over its column:
 *  the goal on the left, the upright title on the right. Elsewhere it stops
 *  under the top of its tray. A stack taller than that is cut short with two
 *  slanted lines. */
function fitStacks(host) {
  const home = host.closest('.page-home');
  // the stack rises behind whatever stands over the shelf: the goal, the
  // title, a message, and the rows that lead to the other screens
  const over = home ? ['home-goal', 'home-status', 'home-title'].map($)
    .concat([home.querySelector('.menu')])
    .filter((el) => el && el.textContent.trim() && el.offsetHeight) : [];
  const coverTop = home ? home.querySelector('.cover').getBoundingClientRect().top : 0;
  for (const st of host.querySelectorAll('.stack')) {
    const tray = st.closest('.tray');
    if (!tray || !tray.clientHeight) continue;
    const front = tray.querySelector('.front');
    const frontH = front ? front.offsetHeight : 0;
    let room = tray.clientHeight - frontH - 8;
    if (home) {
      const r = st.getBoundingClientRect();
      const under = over.map((el) => el.getBoundingClientRect())
        .filter((o) => o.right > r.left - 8 && o.left < r.right + 8)
        .reduce((y, o) => Math.max(y, o.bottom + 24), coverTop);
      room = Math.max(room, tray.getBoundingClientRect().bottom - frontH - under);
      st.style.setProperty('--room', `${Math.round(room)}px`);
    }
    st.classList.toggle('capped', Number(st.style.getPropertyValue('--n')) * 2 > room);
  }
}
addEventListener('resize', () => { if (S.screen === 'home') fitStacks($('shelf-boxes')); });

/** Turning the phone changes the room the answer was measured in. The height
 *  fixed at the answer would cut the explanation off, so it is measured again
 *  and the explanation moves below the choices when it no longer fits. */
function refitAnswered() {
  const area = $('q-area');
  if (area.classList.contains('spill')) return;
  area.style.height = '';
  const roomH = area.getBoundingClientRect().height;
  if (roomH < 200 || area.scrollHeight > area.clientHeight + 4) {
    $('q-verdict').append($('v-aside'), $('v-src'));
    $('v-more').hidden = true;
    $('q-page').appendChild($('q-verdict'));
    $('v-cue').hidden = false;
    area.classList.remove('low');
    area.classList.add('spill');
  } else {
    area.style.height = `${roomH}px`;
  }
  fitDock();
}
// The address bar of the browser slides in and out while reading, which fires
// resize over and over with the same width. Only a turn of the phone changes
// the width, and only then is the question laid out again.
let lastWidth = innerWidth;
addEventListener('resize', () => {
  if (innerWidth === lastWidth) return;
  lastWidth = innerWidth;
  if (S.screen !== 'quiz') return;
  if ($('q-area').classList.contains('answered')) refitAnswered();
  else { fitPrompt(); fitChoices(); }
});

// The boxes from one day on hold what has been answered right more than once
// at a spacing; the bracket over them counts those, rather than a word like
// "learned" that two answers ten minutes apart would not earn.
const READY_FROM = Schedule.READY_BOX;

function paintBracket(boxes) {
  const kept = boxes.slice(READY_FROM).reduce((n, b) => n + b.due + b.wait, 0);
  const bl = $('bracket-label');
  bl.textContent = `${boxLabel(READY_FROM)}以上の箱`;
  bl.append(h('b', { text: `${kept}問` }));
  $('shelf-bracket').style.setProperty('--from', READY_FROM + 1);
  $('shelf-bracket').style.setProperty('--to', boxes.length + 1);
  $('shelf-bracket').style.gridTemplateColumns = `repeat(${boxes.length}, minmax(0, 1fr))`;
}

/** "あす" or "3日後に": the time before a verb. */
function whenAgain(ms) {
  const w = fromNow(ms);
  return w === 'あす' || w === '次の回' ? (w === '次の回' ? '次の回で' : 'あす') : `${w}に`;
}

/** When the next reviews come, and how many: "あすの復習は12問". */
function nextReviewLine(nextDue) {
  const when = fromNow(nextDue);
  const end = new Date(Schedule.dayStart(nextDue, 1));
  const n = S.bank.questions.filter((q) => {
    const at = readyAt(S.qstate.get(q.id));
    return at !== null && at <= end.getTime();
  }).length;
  return when === 'あす' ? `あすの復習は${n}問` : `次の復習は${when}に${n}問`;
}

/** For a set about food in season, what this month brings, from the items
 *  that name their months; shown on the cover when nothing else is. */
function seasonLine() {
  const m = new Date().getMonth() + 1;
  // take the kinds in turn (vegetables, fish) so one kind does not fill the line
  const conf = S.bank.season || {};
  const lanes = new Map();
  for (const it of S.bank.items) {
    if (!it.months || !it.months.includes(m)) continue;
    if (conf.types && !conf.types.includes(it.type)) continue;
    if (!lanes.has(it.type)) lanes.set(it.type, []);
    lanes.get(it.type).push(it.short_name || it.name);
  }
  const names = [];
  for (let i = 0; names.length < [...lanes.values()].reduce((n, l) => n + l.length, 0); i += 1) {
    for (const l of lanes.values()) if (l[i]) names.push(l[i]);
  }
  if (!names.length) return '';
  // "ひやおろしの火入れ" says nothing the line does not with "ひやおろし"
  const plain = names.filter((n) => !names.some((o) => o !== n && n.startsWith(`${o}の`)));
  names.splice(0, names.length, ...plain);
  const shown = names.slice(0, 5);
  const label = (conf.label || '{m}月が旬').replace('{m}', m);
  return `${label} ${shown.join('・')}${names.length > shown.length ? 'など' : ''}`;
}

/** One line under the shelf: what is due now, or when the next card is. */
function shelfCaption(c) {
  if (S.qstate.size === 0) return '正解した札は右の箱へ進みます。';
  return '';
  const room = newRoom();
  const unseen = S.bank.questions.filter((x) => !S.qstate.has(x.id)).length;
  if (c.due > 0 || (room && unseen)) return room && unseen ? `今日の新しい問題はあと${Math.min(room, unseen)}問です。` : '';
  // when the day is done the button already says when the next review is
  if (Number.isFinite(c.nextDue)) return '';
  if (Number.isFinite(c.nextDue)) {
    const soon = S.bank.questions.filter((q) => {
      const st = S.qstate.get(q.id);
      const at = readyAt(st);
      return at !== null && at >= c.nextDue && at - c.nextDue < 3600000;
    }).length;
    return `次の復習は${fromNow(c.nextDue)}に${soon}問です。`;
  }
  return c.fresh ? `まだ出ていない問題が${c.fresh}問あります。` : '';
}

/* ---------- home ---------- */

function counts() {
  const now = Date.now();
  let due = 0;
  let fresh = 0;
  let wrong = 0;
  let learned = 0;
  let nextDue = Infinity;
  for (const q of S.bank.questions) {
    const st = S.qstate.get(q.id);
    if (!st) {
      if (unlocked(q)) fresh++;
    } else if (st.due !== null && readyAt(st) <= now) {
      if (unlocked(q)) due++;
    } else if (st.due !== null) {
      nextDue = Math.min(nextDue, readyAt(st));
    }
    if (st && st.history.includes('x')) wrong++;
    if (Schedule.known(st)) learned++;
  }
  return { due, fresh, wrong, learned, nextDue, total: S.bank.questions.length };
}

function paintHome() {
  const b = S.bank;
  applyTheme();
  rememberWords();
  $('home-kicker').textContent = fmtDeadline() || `${b.questions.length}問の学習セット`;
  const coverTitle = b.cover_title || b.short_title || b.title || '';
  phrase($('home-title'), coverTitle);
  // the vertical title is bounded by how many characters it has
  $('home-title').style.setProperty('--len', Math.max(3, coverTitle.length));
  phrase($('home-goal'), b.goal || '');
  $('btn-browse').textContent = `${b.item_label || '項目'}の一覧`;
  $('btn-sets').hidden = S.mode !== 'remote';
  $('btn-primer').hidden = !(b.primer && b.primer.length);
  // an odd row out runs the full width instead of leaving a hole beside it
  const rows = [...document.querySelectorAll('.menu .row')].filter((r) => !r.hidden);
  rows.forEach((r, i) => r.classList.toggle('wide', rows.length % 2 === 1 && i === rows.length - 1));

  const c = counts();
  paintBracket(paintShelf($('shelf-boxes')));
  phrase($('home-status'), seasonLine() || shelfCaption(c));
  const q = buildQueue();
  // the whole of today, under the shelf: what is due and what is new
  const roomToday = q.backlog ? 0 : Math.min(c.fresh, newRoom());
  const plan = [c.due ? `復習${c.due}問` : '', roomToday ? `新しい問題${roomToday}問` : ''].filter(Boolean);
  $('home-plan-text').textContent = `${c.due + roomToday}問`;
  // said only when the day is more than this one sitting; otherwise the
  // button already says it
  // and not when it runs past two sittings, where a large number only weighs
  // (after days away it read 120); the button says the next sitting either way
  $('home-plan').hidden = !plan.length || c.due + roomToday <= q.list.length || c.due + roomToday > BACKLOG;
  const note = $('home-plan-note');
  const pace = reviewPace();
  const slower = !q.backlog && pace.cap < NEW_PER_DAY && c.fresh > 0;
  phrase(note, q.backlog ? `復習が${BACKLOG}問を超えたので、減るまで新しい問題は休みます。`
    : slower ? `この7日の復習の正答率が${Math.round(pace.acc * 100)}%なので、新しい問題を1日${pace.cap}問にしています。` : '');
  // back after days away: said, not scored (research/life-learning-science.txt L-55)
  const away = daysAway();
  if (!q.backlog && !slower && away >= 3) phrase(note, `${away}日ぶりの再開です。間隔の短い札から出します。`);
  note.hidden = !(q.backlog || slower || away >= 3);
  const start = $('btn-start');
  const unseen = S.bank.questions.filter((x) => !S.qstate.has(x.id)).length;
  // the ones missed earlier today do not open a sitting on their own: the
  // day stays finished, with a quiet way to meet them again
  const main = q.list.length - (q.tail || 0);
  $('home-done').hidden = !!main;
  start.hidden = !main;
  $('btn-relearn').hidden = !!main || !q.relearn;
  $('btn-relearn').textContent = `まちがえた${q.relearn}問をもう一度`;
  if (!main) {
    $('done-main').textContent = '今日の分は終わりました';
    $('done-sub').textContent = Number.isFinite(c.nextDue) ? nextReviewLine(c.nextDue) : '';
  } else {
    start.disabled = false;
    $('start-main').textContent = `${q.list.length}問を解く`;
    const parts = [];
    if (q.due) parts.push(`復習${q.due}問`);
    if (q.fresh) parts.push(`新しい問題${q.fresh}問`);
    if (q.tail) parts.push(`まちがえた${q.tail}問`);
    $('start-sub').textContent = parts.join('と');
  }
  // past the day's cap the way on is there, but quiet
  $('btn-more').hidden = !!q.list.length || unseen === 0;
  // a short sitting for a day with little time: three, reviews first
  $('btn-short').hidden = main <= 3;
  paintSyncNote();
}

/* ---------- quiz ---------- */

function startSession(opts) {
  // A set's read comes once before its first sitting: the words and the idea
  // that the questions lean on, met before them (research/life-learning-
  // science.txt, pre-training and advance organisers). It is not asked again.
  const b = S.bank;
  if (b.primer && b.primer.length && S.qstate.size === 0 && !readLS(LS.primed + S.cfg.domain, false)
      && !(opts && opts.afterPrimer)) {
    writeLS(LS.primed + S.cfg.domain, true);
    S.primerThenStart = true;
    paintPrimer();
    show('primer');
    return;
  }
  S.primerThenStart = false;
  const q = buildQueue(opts);
  if (opts && (opts.short || opts.limit)) {
    const seen = q.list.filter((x) => S.qstate.has(x.id));
    q.list = seen.concat(q.list.filter((x) => !S.qstate.has(x.id))).slice(0, opts.limit || 3);
  }
  const firstN = q.list.length;
  if (!q.list.length && opts && opts.tour) return false;
  if (!q.list.length) {
    $('home-msg').textContent = '今は出す問題がありません。';
    return;
  }
  S.session = {
    queue: q.list.map((x) => ({ q: x, again: false })),
    idx: 0,
    answers: [],
    startedAt: Date.now(),
    reasked: 0,
    firstN,
  };
  show('quiz');
  paintQuestion();
}

/** One tick per question of the sitting, which never changes in number. A
 *  missed question asked again shows as a dot after them, not a new tick. */
function paintTicks() {
  const s = S.session;
  const host = $('q-ticks');
  host.innerHTML = '';
  let firstDone = 0;
  s.queue.forEach((slot, i) => {
    const a = s.answers[i];
    const cls = [slot.again ? 'tick-extra' : 'tick'];
    if (i === s.idx) cls.push('tick-now');
    if (a) cls.push(a.correct ? 'tick-ok' : 'tick-ng');
    if (!slot.again && (a || i === s.idx)) firstDone += 1;
    if (slot.again) host.appendChild(h('li', { class: cls.join(' ') }));
    else host.insertBefore(h('li', { class: cls.join(' ') }), host.querySelector('.tick-extra'));
  });
  const cur = s.queue[s.idx];
  // over all the sets the count runs through, so it does not fall back to 1
  // each time the sitting moves to the next set
  const done = S.tour ? S.tour.total + firstDone : firstDone;
  const all = S.tour ? Math.max(S.tour.plan || 0, done) : s.firstN;
  $('q-count').textContent = cur && cur.again ? 'もう一度' : `${done}/${all}`;
}

/** A question of three lines or less at the large size is set large, so it
 *  carries the top of the screen, as long as the page still fits without
 *  scrolling; otherwise it keeps the usual size. A hidden screen has no lines
 *  to count, so show() asks again once it is shown. */
function fitPrompt() {
  const p = $('q-prompt');
  p.classList.add('big');
  if (!p.offsetHeight) return;
  // a question already carrying a label, a figure or a list of abbreviations
  // keeps the usual size, so the explanation still has room after the answer
  if ($('q-area').classList.contains('with-fig')) { p.classList.remove('big'); return; }
  const line = parseFloat(getComputedStyle(p).lineHeight);
  const scrolls = document.documentElement.scrollHeight > innerHeight + 1;
  if (p.offsetHeight > line * 3 + 2 || scrolls) p.classList.remove('big');
}

function paintQuestion() {
  closeTerm();
  closeReport();
  const s = S.session;
  const { q, again } = s.queue[s.idx];
  s.answered = false;
  paintTicks();

  const item = S.bank.items.find((x) => x.id === q.item);
  const place = item && item.town ? (S.bank.items.find((x) => x.id === item.town) || {}).name : '';
  const typeLabel = (S.bank.type_labels && S.bank.type_labels[q.type]) || '';
  const st = S.qstate.get(q.id);
  // Labels can hold a "・" of their own, so the parts are separate elements
  // spaced by CSS rather than joined with one.
  const flag = again ? 'もう一度' : st && st.history.includes('x') ? '前に間違えた問題' : '';
  const kicker = $('q-kicker');
  kicker.innerHTML = '';
  if (flag) kicker.appendChild(h('span', { class: 'flag', text: flag }));
  for (const part of [place, typeLabel].filter(Boolean)) kicker.appendChild(h('span', { text: part }));
  S.seenTerms = new Set();
  phrase($('q-prompt'), q.prompt, { terms: termsFor(q), seen: S.seenTerms });
  // a shape asked about stands under the question; its name is not shown
  paintChord($('q-chord'), q.diagram, q.diagram && q.diagram.at === 'prompt');
  paintChord($('v-chord'), null, false);
  paintMap($('q-map'), q.map, q.map && q.map.at === 'prompt');
  paintLabel($('q-label'), q.label, !!q.label);
  paintAbbr($('q-abbr'), q.abbr);
  paintAbbr($('v-abbr'), null);
  paintMap($('v-map'), null, false);
  const area = $('q-area');
  area.classList.remove('answered', 'spill', 'low');
  // a label or a figure under the question takes the room the shelf would
  // have had, so the shelf draws small and the four choices stay in view
  area.classList.toggle('with-fig', !$('q-label').hidden || !$('q-map').hidden
    || !$('q-chord').hidden || !$('q-abbr').hidden);
  clearTimeout(S.moveTimer);
  $('q-page').classList.remove('moving');
  $('q-stage').style.top = '';
  area.style.height = '';
  $('q-head').style.transform = '';
  area.appendChild($('q-verdict'));
  $('q-verdict').append($('v-aside'), $('v-src'));
  $('v-more').hidden = true;

  const box = $('q-choices');
  box.innerHTML = '';
  // a new order at each meeting, so a card is not answered by where its
  // answer sat last time; the same order if the page is reopened mid-question
  // the choices of a question that asks are steps in order, kept in order
  const opts = q.ask ? q.options.slice() : shuffle(q.options, `${q.id}:${st ? st.seen : 0}${again ? ':again' : ''}`);
  opts.forEach((opt, i) => {
    const btn = h('button', { type: 'button', class: 'choice', 'data-key': String(i + 1) },
      h('span', { class: 'choice-key', text: String(i + 1), 'aria-hidden': 'true' }),
      h('span', { class: 'choice-body' },
        phrase(h('span', { class: 'choice-text' }), opt.text),
        h('span', { class: 'choice-back' }, h('span', { class: 'choice-back-in' }))));
    btn.addEventListener('click', () => {
      if (!S.session.answered) return tooSoon() ? undefined : answer(opt, btn);
      // a marked choice opens its note on a tap
      if (!btn.classList.contains('has-back')) return;
      const open = btn.classList.toggle('open');
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    btn._opt = opt;
    box.appendChild(btn);
  });
  $('q-before').hidden = false;
  $('btn-dunno').hidden = false;
  $('btn-next').hidden = true;
  $('q-verdict').hidden = true;
  $('q-judge').hidden = true;
  $('v-cue').hidden = true;
  $('q-choices').classList.remove('answered');
  // before the answer: the shelf, with this question's card lifted out of
  // the box it is in; the answer will move it
  const here = st ? st.box : 0;
  // the card's name must not give the answer away: when it holds a choice
  // (an item named for the very word asked), the card carries its kind instead
  const name = q.item_name || '';
  const leaks = name && (q.options || []).some((o) => name.includes(o.text) || o.text.includes(name));
  paintShelf($('stage-shelf'), { current: q.id, currentLabel: leaks ? typeLabel : name });
  const lastBox = intervals().length - 1;
  $('q-where').textContent = !st ? `はじめて出る札。正解で${boxLabel(1)}の箱へ`
    : here >= lastBox ? `いま${boxLabel(here)}の箱。正解でここに残る`
      : `いま${boxLabel(here)}の箱。正解で${boxLabel(here + 1)}の箱へ`;
  $('q-page').classList.remove('answered');
  // the question's size, once the rest of the screen is in place
  fitPrompt();
  fitChoices();
  s.shownAt = Date.now();
}

/** All four choices have to be readable before the finger moves. A label, a
 *  figure or a long set of choices can push the last one under the bar, and
 *  then the shelf gives up the rest of its room. A hidden screen measures as
 *  nothing, so show() asks again once the quiz is up. */
function fitChoices() {
  const area = $('q-area');
  area.classList.remove('tight');
  const last = $('q-choices').lastElementChild;
  if (!last || !area.offsetHeight || area.classList.contains('answered')) return;
  const dockTop = innerHeight - ($('q-dock').getBoundingClientRect().height || 0);
  if (last.getBoundingClientRect().bottom > dockTop) area.classList.add('tight');
}

/** What a choice really is, said under it once the answer is in. */
function backOf(q, opt) {
  if (opt.correct) return '';
  if (opt.why) return opt.why;
  if (!opt.item || opt.item === q.item) return '';
  if (q.kind === 'rev') {
    const owner = S.bank.items.find((x) => x.id === opt.item);
    const val = owner && owner.facets && owner.facets[q.facet] && owner.facets[q.facet].answer;
    return val ? `${q.facet_label}は「${val}」` : '';
  }
  return opt.item_name ? join(opt.item_name, 'のこと') : '';
}

function answer(opt, btn) {
  const s = S.session;
  const slot = s.queue[s.idx];
  const q = slot.q;
  if (s.answered) return;
  s.answered = true;
  // a question that asks has no right answer: any choice is recorded as
  // given, and "わからない" is an answer too
  const ask = !!q.ask;
  const correct = ask ? !!opt : !!(opt && opt.correct);
  const ms = Date.now() - s.shownAt;
  const before = S.qstate.get(q.id);
  const fromBox = before ? before.box : 0;
  const st = record(q, opt ? opt.text : null, correct, !opt, ms);
  if (ask) st.due = null;
  s.answers[s.idx] = { q, correct, dunno: !opt, due: st.due, box: st.box, chosen: opt, why: opt && !correct ? backOf(q, opt) : '', firstSight: !before };

  // A miss comes back before the sitting ends, once, a few questions on.
  let reasked = false;
  if (!ask && !correct && !slot.again && s.reasked < REASK_MAX) {
    const at = Math.min(s.queue.length, s.idx + 1 + REASK_GAP);
    s.queue.splice(at, 0, { q, again: true });
    s.reasked += 1;
    reasked = true;
  }

  // The area above the choices keeps its height, so the choices stay under
  // the finger; the question rises to the top of it and the explanation opens
  // below. A long question leaves too little room, and then the explanation
  // goes under the choices instead.
  // the names under the question were read with it; after the answer they
  // fold before the room is measured, and the explanation names only the
  // ones new in it
  $('q-abbr').hidden = true;
  const area = $('q-area');
  // the shelf drew small to keep the four choices in view; the answer is read
  // with the card moving between the boxes, so it takes its room back here
  area.classList.remove('with-fig', 'tight');
  // where the shelf stood before the answer, so it can stay there a moment
  const stageTop0 = $('q-stage').offsetTop;
  const roomH = area.getBoundingClientRect().height;
  const spill = roomH < 200;
  area.style.height = spill ? '' : `${roomH}px`;
  area.classList.add('answered');
  area.classList.toggle('spill', spill);
  if (spill) $('q-page').appendChild($('q-verdict'));
  const choicesBox = $('q-choices');
  choicesBox.classList.add('answered');

  const variant = Math.floor(jitter(q.id, 31) * 5);
  const buttons = Array.from($('q-choices').children);
  buttons.forEach((el, i) => {
    const o = el._opt;
    const back = backOf(q, o);
    el.querySelector('.choice-back-in').textContent = el === btn ? '' : back;
    el.classList.toggle('has-back', !!back && el !== btn);
    el.classList.remove('open');
    el.style.setProperty('--i', i);
    if (ask) {
      el.dataset.state = el === btn ? 'correct' : 'other';
    } else if (o.correct) {
      el.dataset.state = 'correct';
      el.appendChild(svgUse(`maru-${variant}`, 'mark mark-maru'));
    } else if (el === btn) {
      el.dataset.state = 'wrong';
      el.appendChild(svgUse(`batsu-${variant}`, 'mark mark-batsu'));
    } else {
      el.dataset.state = 'other';
    }
    el.removeAttribute('aria-disabled');
    if (back && el !== btn) el.setAttribute('aria-expanded', 'false');
    else el.removeAttribute('aria-expanded');
    // what a screen reader says for each choice once it is marked
    const said = ask ? (el === btn ? '選んだ答え' : '') : o.correct ? '正解' : el === btn ? '選んだ答え' : '';
    el.setAttribute('aria-label', [said, o.text, back].filter(Boolean).join('。'));
  });
  $('btn-dunno').hidden = true;
  $('q-page').classList.add('answered');

  const v = $('q-verdict');
  // A question met for the first time works as a pretest: guessing wrong or
  // not knowing, then reading the answer, is how it is learnt, so a first
  // meeting that misses carries no cross (it is still recorded as a miss).
  const firstMiss = ask || (!correct && !before);
  $('q-judge').dataset.tone = correct ? 'ok' : firstMiss ? 'new' : 'ng';
  $('v-head').textContent = ask ? '記録' : correct ? '正解' : firstMiss ? '初めて' : opt ? '不正解' : '答えは丸の選択肢';
  const vm = $('v-mark');
  vm.innerHTML = '';
  if (!firstMiss) vm.appendChild(svgUse(correct ? `maru-${variant}` : `batsu-${variant}`, correct ? 'judge-pen' : 'judge-pen batsu'));
  $('v-said').textContent = correct || ask ? '' : `正解は${q.answer}。`;
  // one line under the mark: where the card went, or when it comes back
  // a long name would break the line; then the card is just this card
  const say = (name) => (ask ? 'この問いは一度だけ' : reasked ? 'この回でもう一度出る'
    : !correct ? `${name}は${whenAgain(readyAt(st))}もう一度`
      : `${name}は${boxLabel(st.box)}の箱へ`);
  const named = say(q.item_name || 'この札');
  phrase($('v-next'), named.length <= 12 ? named : say('この札'));
  // why the picked wrong choice is wrong, first, in the explanation
  const chosenWhy = opt && !correct ? backOf(q, opt) : '';
  const cw = $('v-chosen');
  cw.hidden = !chosenWhy;
  cw.textContent = '';
  if (chosenWhy) {
    cw.append(h('span', { class: 'v-chosen-label', text: `選んだ「${opt.text}」` }), phrase(h('span'), chosenWhy, { terms: setTerms(), seen: S.seenTerms }));
  }
  phrase($('v-text'), q.explain || '', { terms: setTerms(), seen: S.seenTerms });
  // the answer's shape, seen once more with its name
  paintChord($('v-chord'), q.diagram, q.diagram && q.diagram.at !== 'prompt');
  paintMap($('v-map'), q.map, !!q.map, q.map && (S.bank.items.find((x) => x.id === q.map.id) || {}).name);
  // the large map under the question folds into the small one beside the
  // explanation, so the explanation still fits above the choices
  if (q.map && q.map.at === 'prompt') $('q-map').hidden = true;
  if (q.label) $('q-label').hidden = true;
  paintAbbr($('v-abbr'), null);
  // one more line: the set's rule of thumb on its core question, or else a
  // dish to cook with what this question teaches
  const aside = $('v-aside');
  const showHitokoto = q.hitokoto && q.facet === (S.bank.core_facet || '');
  aside.textContent = '';
  if (showHitokoto) phrase(aside, q.hitokoto);
  // a set for a trip can call it something else, as 明日は
  else if (q.try) aside.append(h('span', { class: 'v-try-label', text: S.bank.try_label || '試すなら' }), phrase(h('span'), q.try));
  aside.hidden = !(showHitokoto || q.try);
  paintSources(q);
  v.hidden = false;
  $('q-judge').hidden = false;
  // a question that asks goes to no box, so the boxes are not drawn for it
  $('q-trail').hidden = ask;
  if (!ask) paintTrail($('q-trail'), q, fromBox, st.box);
  if (!spill) {
    // The verdict line and the explanation sit down by the choices, where the
    // shelf stood, so the eye has little to cross; the room left over is the
    // question's.
    area.classList.add('low');
    // On a short screen the sources, then the one-line rule, go under the
    // choices first, so the explanation itself stays above them.
    const over = () => area.scrollHeight > area.clientHeight + 4;
    // a large question gives its room back first, before anything moves away
    if (over()) $('q-prompt').classList.remove('big');
    for (const id of ['v-src', 'v-aside']) {
      if (!over()) break;
      $('v-more').prepend($(id));
      $('v-more').hidden = false;
    }
    // An explanation that still does not fit goes below the choices whole,
    // and the page follows it down; nothing is left to scroll in a small box.
    if (over()) {
      $('q-verdict').append($('v-aside'), $('v-src'));
      $('v-more').hidden = true;
      // the verdict line stays under the question; the rest goes below
      $('q-page').appendChild($('q-verdict'));
      $('v-cue').hidden = false;
      area.classList.remove('low');
    }
  }
  paintTicks();

  const stage = $('q-stage');
  paintShelf($('stage-shelf'), { current: q.id, currentLabel: q.item_name || '' });

  // The shelf from before the answer stays a moment, where it stood: the
  // card moves from the box it was in to the box it is in now, then the
  // verdict comes up in its place. Every answer shows it, on any screen;
  // the small shelf in the verdict line keeps the result.
  if (!reduceMotion()) {
    const page = $('q-page');
    page.classList.add('moving');
    stage.style.top = `${stageTop0}px`;
    moveCard($('stage-shelf'), fromBox, st.box);
    clearTimeout(S.moveTimer);
    S.moveTimer = setTimeout(() => {
      page.classList.remove('moving');
      stage.style.top = '';
    }, 900);
  }


  $('btn-next').textContent = s.idx + 1 >= s.queue.length ? '結果を見る' : '次の問題';
  $('q-before').hidden = true;
  $('btn-next').hidden = false;
  $('btn-next').focus({ preventScroll: true });
  if (spill) revealVerdict();
}



/** The explanation opens under the choices. The view follows it down far
 *  enough to show it, but never so far that the marked choices leave the top. */
function revealVerdict() {
  requestAnimationFrame(() => {
    const v = $('q-verdict');
    const box = $('q-choices');
    const dockTop = window.innerHeight - ($('q-dock').getBoundingClientRect().height || 0);
    const overshoot = v.getBoundingClientRect().bottom - dockTop + 16;
    const room = box.getBoundingClientRect().top - 72;
    const by = Math.min(overshoot, room);
    if (by > 8) window.scrollBy({ top: by, behavior: reduceMotion() ? 'auto' : 'smooth' });
  });
}

/** The lifted card glides from the box it was in to the box it is in now. */
function moveCard(host, from, to) {
  const card = host.querySelector('.card.current');
  const boxes = host.children;
  if (!card || !boxes[from] || !boxes[to] || reduceMotion()) return;
  const mid = (el) => { const r = el.getBoundingClientRect(); return r.left + r.width / 2; };
  const dx = mid(boxes[from]) - mid(boxes[to]);
  const rest = 'translateX(-50%) rotate(-5deg)';
  const frames = dx
    ? [{ transform: `translateX(${dx}px) translateX(-50%) translateY(-10px) rotate(0deg)` }, { transform: rest }]
    : [{ transform: 'translateX(-50%) translateY(-10px) rotate(0deg)' }, { transform: rest }];
  let easing = getComputedStyle(document.documentElement).getPropertyValue('--spring').trim() || 'ease-out';
  try {
    card.animate(frames, { duration: 760, delay: 220, easing, fill: 'backwards' });
  } catch (e) {
    easing = 'cubic-bezier(0.22, 0.75, 0.2, 1)';
    card.animate(frames, { duration: 600, delay: 220, easing, fill: 'backwards' });
  }
}

/** The shelf in small, under the question once it is answered: the card
 *  with its name on it slides from the box it was in to the box it is in
 *  now. Right on a right answer, left on a wrong one, so every answer shows
 *  the review rule at work. */
function paintTrail(host, q, from, to) {
  host.innerHTML = '';
  const n = intervals().length;
  const row = h('div', { class: 'trail-boxes' });
  row.style.gridTemplateColumns = `repeat(${n}, minmax(0, 1fr))`;
  for (let i = 0; i < n; i++) {
    row.appendChild(h('span', { class: 'trail-slot' + (i === to ? ' to' : '') },
      h('span', { class: 'trail-tray' }),
      h('span', { class: 'trail-label', text: boxLabel(i) })));
  }
  const card = h('i', { class: 'trail-card' });
  host.style.setProperty('--n', n);
  host.append(card, row);
  host.setAttribute('aria-label', `${q.item_name || 'この問題'}の札は${boxLabel(to)}の箱へ`);
  const boxes = row.children;
  const mid = (el) => { const r = el.getBoundingClientRect(); return r.left + r.width / 2; };
  const left = host.getBoundingClientRect().left;
  card.style.left = `${mid(boxes[to]) - left}px`;
  const dx = mid(boxes[from]) - mid(boxes[to]);
  if (reduceMotion()) return;
  const rest = 'translateX(-50%) rotate(-5deg)';
  let easing = getComputedStyle(document.documentElement).getPropertyValue('--spring').trim() || 'ease-out';
  const frames = dx
    ? [{ transform: `translateX(${dx}px) translateX(-50%) rotate(0deg)` }, { transform: rest }]
    : [{ transform: 'translateX(-50%) translateY(-8px) rotate(0deg)' }, { transform: rest }];
  try {
    card.animate(frames, { duration: 760, delay: 180, easing, fill: 'backwards' });
  } catch (e) {
    easing = 'cubic-bezier(0.22, 0.75, 0.2, 1)';
    card.animate(frames, { duration: 600, delay: 180, easing, fill: 'backwards' });
  }
}

/** The shelf in small, in the bar under the answer: the card hops from the
 *  box it was in to the box it is in now. Up on a right answer, down on a
 *  wrong one, so every answer shows the review rule at work. */
function paintMini(host, from, to) {
  host.innerHTML = '';
  const n = intervals().length;
  const step = 18;   // box width plus gap, in px (14 + 4)
  for (let i = 0; i < n; i++) {
    const box = h('span', { class: 'mini-box' + (i === to ? ' to' : '') });
    if (i === to) {
      const card = h('span', { class: 'mini-card' });
      card.style.setProperty('--from', `${(from - to) * step}px`);
      box.appendChild(card);
    }
    host.appendChild(box);
  }
  host.setAttribute('aria-label', `${boxLabel(from)}の箱から${boxLabel(to)}の箱へ`);
}

function paintSources(q) {
  const src = $('v-src');
  src.innerHTML = '';
  // one link per site; the first page cited from each
  const seen = new Map();
  for (const u of q.sources || []) {
    if (typeof u !== 'string' || !/^https?:/.test(u)) continue;
    let host = u;
    try { host = new URL(u).hostname.replace(/^www\./, ''); } catch (e) { /* keep */ }
    if (!seen.has(host)) seen.set(host, u);
  }
  if (seen.size && !q.ask) {
    src.appendChild(h('span', { class: 'src-label', text: '出典' }));
    for (const [host, u] of [...seen].slice(0, 3)) {
      src.appendChild(h('a', { href: u, target: '_blank', rel: 'noopener', text: host }));
    }
  }
  // after the answer only: a question that is wrong, overstated or of no use
  // in daily life can be told about where it is met
  const told = reportedIds().has(q.id);
  src.appendChild(h('button', { type: 'button', class: 'report-link', id: 'btn-report', disabled: told,
    text: told ? '知らせました' : 'この問いを知らせる', onclick: () => openReport(q) }));
  src.hidden = false;
}

const REPORT_REASONS = ['答えが違う・古い', '言い過ぎ', '暮らしで使わない', '選択肢がまぎらわしい', 'そのほか'];

/** The questions told about on this device, held back until the set's
 *  questions are built again (by then the report has been read). */
function reportedIds() {
  const built = S.bank && S.bank.built_at;
  return new Set((readLS(LS.reports + S.cfg.domain, []) || []).filter((r) => r.built === built).map((r) => r.qid));
}

function openReport(q) {
  const sheet = $('report-sheet');
  const host = $('report-reasons');
  host.innerHTML = '';
  for (const reason of REPORT_REASONS) {
    host.appendChild(h('button', { type: 'button', class: 'btn btn-line report-reason', text: reason,
      onclick: () => sendReport(q, reason) }));
  }
  sheet.hidden = false;
}

function closeReport() {
  $('report-sheet').hidden = true;
}

function sendReport(q, reason) {
  const domain = S.cfg.domain;
  const list = readLS(LS.reports + domain, []) || [];
  list.push({ id: uid(), ts: nowIso(), device: deviceId(), qid: q.id, item: q.item, reason,
    built: S.bank && S.bank.built_at });
  writeLS(LS.reports + domain, list);
  closeReport();
  const btn = $('btn-report');
  if (btn) {
    btn.textContent = '知らせました。直るまで出しません';
    btn.disabled = true;
  }
  pushReports();
}

/** Reports go to their own file, domains/<set>/reports/device-<id>.json,
 *  added to and never rewritten: an answer file is counted as answers by the
 *  page and the engine, and a report is not one. */
async function pushReports() {
  if (S.mode === 'local') return;
  const domain = S.cfg.domain;
  const mine = readLS(LS.reports + domain, []) || [];
  if (!mine.some((r) => !r.sent)) return;
  const path = `domains/${domain}/reports/device-${deviceId()}.json`;
  try {
    let sha = null;
    let theirs = [];
    const cur = await api(path);
    if (cur.ok) {
      const meta = await cur.json();
      sha = meta.sha;
      try { theirs = JSON.parse(b64decode(meta.content)).reports || []; } catch (e) { /* start over */ }
    } else if (cur.status !== 404) {
      return;
    }
    const have = new Set(theirs.map((r) => r.id));
    const all = theirs.concat(mine.filter((r) => !have.has(r.id)).map(({ sent, ...r }) => r));
    const payload = {
      message: `reports from ${deviceId()}`,
      content: b64encode(JSON.stringify({ device: deviceId(), domain, updated: nowIso(), reports: all }, null, 1) + '\n'),
    };
    if (sha) payload.sha = sha;
    const res = await api(path, { method: 'PUT', body: JSON.stringify(payload) });
    if (res.ok) {
      for (const r of mine) r.sent = true;
      writeLS(LS.reports + domain, mine);
    }
  } catch (e) { /* sent with the next answers */ }
}

function next() {
  const s = S.session;
  // a second tap after the last question must not end the sitting twice
  if (!s || !s.answered || s.done) return;
  s.idx += 1;
  if (s.idx >= s.queue.length) return finish();
  const swap = () => {
    paintQuestion();
    window.scrollTo(0, 0);
  };
  if (document.startViewTransition && !reduceMotion()) {
    document.documentElement.dataset.dir = 'next';
    document.startViewTransition(swap);
  } else {
    swap();
  }
}

/* ---------- result ---------- */

/** Questions whose first answer was a miss or "わからない" and that are now
 *  known: the pretest's benefit, which learners do not notice unless their
 *  own results are put side by side (research/life-learning-science.txt). */
function grownCount() {
  const firstOk = new Map();
  const all = S.events.concat(S.remote).slice().sort((a, b) => parseTs(a.ts) - parseTs(b.ts));
  for (const e of all) if (!firstOk.has(e.qid)) firstOk.set(e.qid, !!e.correct);
  let n = 0;
  for (const [qid, ok] of firstOk) if (!ok && Schedule.known(S.qstate.get(qid))) n += 1;
  return n;
}

function finish() {
  const s = S.session;
  s.done = true;
  // within a sitting over all sets, the next set's part follows at once;
  // the result comes once, after the last part
  if (S.tour) {
    S.tour.total += s.answers.filter(Boolean).length;
    S.tour.sets += 1;
    if (S.tour.i < S.tour.parts.length - 1) {
      S.tour.i += 1;
      runTourPart();
      return;
    }
  }
  const first = s.answers.filter((a, i) => a && !s.queue[i].again);
  // Reviews are what the score counts; a question met for the first time is
  // a pretest, not a test, so it is counted as met, not as passed or failed.
  const reviews = first.filter((a) => !a.firstSight);
  const met = first.length - reviews.length;
  const right = reviews.filter((a) => a.correct).length;
  const score = $('r-score');
  score.innerHTML = '';
  if (reviews.length) {
    score.append(
      h('span', { class: 'score-num', text: String(right) }),
      h('span', { class: 'score-of', text: `/${reviews.length}` }),
      h('span', { class: 'score-label', text: met ? `問を思い出せた。初めての問題は${met}問` : '問を思い出せた' }));
  } else {
    score.append(
      h('span', { class: 'score-num', text: String(met) }),
      h('span', { class: 'score-label', text: '問に初めて会った' }));
  }
  const mins = Math.max(1, Math.round((Date.now() - s.startedAt) / 60000));
  // when this sitting's cards come back, all of them, earliest first
  const backs = new Map();
  const ats = [...new Set(s.answers.filter(Boolean).map((a) => a.q.id))]
    .map((id) => readyAt(S.qstate.get(id))).filter((d) => d !== null && d !== undefined).sort((x, y) => x - y);
  for (const at of ats) {
    const w = fromNow(at);
    backs.set(w, (backs.get(w) || 0) + 1);
  }
  const parts = [...backs].slice(0, 2).map(([w, n]) => `${w}に${n}問`);
  const grown = grownCount();
  const tourLine = S.tour ? `全部のセットから${S.tour.total}問を解きました(${S.tour.sets}セット)。` : '';
  S.tour = null;
  phrase($('r-note'), tourLine + (parts.length
    ? `${mins}分で解きました。次は${parts.join('と')}が出ます。`
    : `${mins}分で解きました。`)
    + (grown ? `初めは答えられなかった問題のうち${grown}問が${boxLabel(READY_FROM)}以上の箱に入っています。` : ''));

  // the shelf again, with this sitting's cards dropping into their boxes
  const landed = new Set(s.answers.filter(Boolean).map((a) => a.q.id));
  paintShelf($('r-shelf-boxes'), { landed });

  // the misses once more, question and answer, now that the sitting is over:
  // a second look at the end is the benefit of delayed feedback, kept
  const missedList = $('r-missed');
  missedList.innerHTML = '';
  const shownMiss = new Set();
  for (const a of first) {
    if (a.correct || shownMiss.has(a.q.id)) continue;
    shownMiss.add(a.q.id);
    missedList.appendChild(h('li', {},
      phrase(h('p', { class: 'm-q' }), a.q.prompt),
      h('p', { class: 'm-mine' }, h('span', { class: 'm-label', text: a.chosen ? '選んだ答え' : 'わからない' }),
        a.chosen ? h('span', { class: 'm-text', text: a.chosen.text }) : null),
      a.why ? phrase(h('p', { class: 'm-why' }), a.why) : null,
      h('p', { class: 'm-a' }, h('span', { class: 'm-label', text: '正しい答え' }), phrase(h('span', { class: 'm-text' }), a.q.answer))));
  }
  $('r-missed-wrap').hidden = !shownMiss.size;

  // dishes to cook with what this sitting asked about, at most three, the
  // ones from missed questions first
  const tries = [];
  for (const a of [...first.filter((x) => !x.correct), ...first.filter((x) => x.correct)]) {
    if (a.q.try && !tries.includes(a.q.try)) tries.push(a.q.try);
  }
  const tryList = $('r-try');
  tryList.innerHTML = '';
  for (const t of tries.slice(0, 3)) tryList.appendChild(phrase(h('li'), t));
  $('r-try-wrap').hidden = !tries.length;

  // when each card from this sitting comes back, soonest first; the latest
  // answer to a card decides it, so a missed card answered again counts once
  const last = new Map();
  s.answers.forEach((a) => { if (a) last.set(a.q.id, a); });
  const at = (a) => readyAt(S.qstate.get(a.q.id)) || 0;
  const groups = new Map();
  for (const a of [...last.values()].sort((x, y) => at(x) - at(y))) {
    const label = fromNow(at(a));
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(a);
  }
  const dl = $('r-schedule');
  dl.innerHTML = '';
  for (const [label, arr] of groups) {
    const names = [...new Set(arr.map((a) => {
      const full = S.bank.items.find((x) => x.id === a.q.item);
      return (full && full.short_name) || a.q.item_name;
    }))];
    const shown = names.slice(0, 5);
    dl.appendChild(h('div', { class: 'schedule-row' },
      h('dt', { text: label === 'あす' ? 'あす' : label }),
      h('dd', {}, h('b', { text: `${arr.length}問` }),
        ...shown.map((n) => h('span', { class: 'name', text: n })),
        names.length > shown.length ? h('span', { class: 'name more', text: `ほか${names.length - shown.length}件` }) : null)));
  }

  paintCalendar($('r-cal'));

  // While today still has questions, the next sitting is the main button and
  // the score steps back; going home is the link. A finished day ends here.
  const more = buildQueue().list.length;
  const c = counts();
  const left = c.due + Math.min(c.fresh, newRoom());
  S.resultGoesOn = more > 0;
  $('screen-result').classList.toggle('goes-on', more > 0);
  $('btn-home').textContent = more ? `続けて${Math.min(more, SESSION_LEN)}問を解く` : 'ホームに戻る';
  $('btn-again').hidden = !more;
  // after a sitting over all sets, the way on is another one
  S.resultTour = !!tourLine;
  if (tourLine) {
    $('btn-home').textContent = '全部のセットからもう12問';
    $('btn-again').hidden = false;
    S.resultGoesOn = true;
    $('screen-result').classList.add('goes-on');
  }
  // ending here weighs the same as going on: the choice is the learner's
  $('btn-again').textContent = 'ここで終える';
  if (tourLine) phrase($('r-note'), `${tourLine}${mins}分でした。`);
  else if (more) phrase($('r-note'), `${mins}分で解きました。今日はあと${left}問あります。`);
  $('r-kicker').textContent = `今回の${first.length}問`;
  $('r-side-title').textContent = S.bank.cover_title || S.bank.short_title || '';
  S.resultAt = Date.now();
  show('result');
  paintSyncNote();
  pushEvents();
}

/* ---------- primer ---------- */

function paintPrimer() {
  const b = S.bank;
  const host = $('primer-body');
  host.innerHTML = '';
  host.appendChild(h('h1', { class: 'title', id: 'primer-title', text: b.short_title || b.title }));
  const seen = new Set();
  for (const block of b.primer || []) {
    if (typeof block === 'string') {
      host.appendChild(phrase(h('p'), block, { terms: setTerms(), seen }));
    } else if (block.h) {
      host.appendChild(h('h2', { class: 'section-title', text: block.h }));
    } else if (block.p) {
      host.appendChild(phrase(h('p'), block.p, { terms: setTerms(), seen }));
    } else if (block.pair) {
      // two families side by side, and the rule that joins them
      const col = (side) => h('div', { class: 'pair-col' },
        h('p', { class: 'pair-head', text: side.title }),
        side.note ? phrase(h('p', { class: 'pair-note' }), side.note) : null,
        h('ul', {}, side.items.map((x) => {
          const [name, level, note] = Array.isArray(x) ? x : [x, 0, ''];
          return h('li', {},
            level ? h('span', { class: 'amount', role: 'img', 'aria-label': `量は3段階の${level}` },
              ...Array.from({ length: 3 }, (_, i) => h('i', { class: i < level ? 'on' : '' }))) : null,
            h('span', { class: 'pair-name', text: name }),
            note ? phrase(h('span', { class: 'pair-tag' }), note) : null);
        })));
      host.appendChild(h('figure', { class: 'pair' },
        block.pair.legend ? h('p', { class: 'pair-legend', text: block.pair.legend }) : null,
        h('div', { class: 'pair-cols' }, col(block.pair.left), h('span', { class: 'pair-x', 'aria-hidden': 'true', text: '×' }), col(block.pair.right)),
        block.pair.caption ? h('figcaption', { text: block.pair.caption }) : null,
        block.pair.key ? h('p', { class: 'pair-key', text: block.pair.key }) : null));
    } else if (block.rows) {
      host.appendChild(h('dl', { class: 'rows' }, block.rows.map(([k, v]) =>
        h('div', { class: 'rows-row' }, h('dt', { text: k }), phrase(h('dd'), v)))));
    }
  }
  if (S.primerThenStart) {
    host.appendChild(h('section', { class: 'primer-start' },
      phrase(h('p'), '知らない問題は見当で選んでも「わからない」でもかまいません。見当で選ぶと、答えを見たときに覚えやすくなります。'),
      h('button', { class: 'btn btn-ink', id: 'btn-primer-start', type: 'button', text: '問題を始める' })));
    $('btn-primer-start').addEventListener('click', () => startSession({ afterPrimer: true }));
  }
}

/* ---------- browse ---------- */

function filterBrowse() {
  const q = $('browse-q').value.trim();
  for (const li of $('browse-list').querySelectorAll('.entries > li')) {
    li.hidden = !!q && !li.textContent.includes(q);
  }
  for (const g of $('browse-list').querySelectorAll('.section-title, .group-title')) g.hidden = !!q;
}

function paintBrowse() {
  const b = S.bank;
  $('browse-q').value = '';
  phrase($('browse-key'), `点1つが1問。塗った点は${boxLabel(READY_FROM)}以上の箱にある問題。`);
  const label = b.item_label || '項目';
  $('browse-title').textContent = `${label}の一覧`;
  const order = Object.keys(b.type_labels || {});
  const host = $('browse-list');
  host.innerHTML = '';
  // how many of a group's questions are known, beside its title
  const tally = (pred) => {
    const qs = b.questions.filter(pred);
    const n = qs.filter((q) => Schedule.known(S.qstate.get(q.id))).length;
    return h('span', { class: 'group-count' }, h('span', { 'aria-hidden': 'true', text: `${n}/${qs.length}` }),
      h('span', { class: 'sr', text: `${qs.length}問のうち${n}問をおぼえた` }));
  };
  for (const t of order) {
    const items = b.items.filter((x) => x.type === t);
    if (!items.length) continue;
    const known = b.category_order || [];
    const cats = [...new Set(items.map((x) => x.category))]
      .sort((x, y) => (known.indexOf(x) + 1 || 999) - (known.indexOf(y) + 1 || 999));
    const grouped = cats.length > 1 && cats.length < items.length;
    host.appendChild(h('h2', { class: 'section-title browse-type' }, h('span', { text: b.type_labels[t] }),
      grouped ? null : tally((q) => q.type === t)));
    let ul = null;
    let lastCat = null;
    for (const it of items.slice().sort((x, y) => cats.indexOf(x.category) - cats.indexOf(y.category))) {
      if (!ul || (grouped && it.category !== lastCat)) {
        if (grouped) {
          host.appendChild(h('h3', { class: 'group-title' }, h('span', { text: it.category }),
            tally((q) => q.type === t && q.category === it.category)));
        }
        ul = h('ul', { class: 'entries' });
        host.appendChild(ul);
        lastCat = it.category;
      }
      const qs = b.questions.filter((q) => q.item === it.id);
      const dots = h('span', { class: 'dots', 'aria-hidden': 'true' }, qs.map((q) => {
        const st = S.qstate.get(q.id);
        return h('i', { class: Schedule.known(st) ? 'on' : st ? 'seen' : '' });
      }));
      const done = qs.filter((q) => Schedule.known(S.qstate.get(q.id))).length;
      const townName = it.town ? (b.items.find((x) => x.id === it.town) || {}).name : '';
      const meta = [townName, it.kind].filter(Boolean).join('・');
      // a row that says what another row already said is left out (the map
      // question of a prefecture borrows the words of where it lies)
      const said = new Set();
      const facets = Object.entries(it.facets || {}).filter(([, fx]) => {
        if (!fx || !fx.answer) return false;
        const words = fx.text || fx.answer;
        if (said.has(words)) return false;
        said.add(words);
        return true;
      });
      const shape = it.diagram ? h('div', { class: 'chord-fig entry-chord' }) : null;
      if (shape) paintChord(shape, { ...it.diagram, at: 'after' }, true);
      const place = it.map && self.JAPAN_MAP ? h('div', { class: 'chord-fig entry-chord entry-map' }) : null;
      if (place) paintMap(place, it.map, true);
      const body = h('div', { class: 'entry-body' }, shape, place,
        h('dl', { class: 'rows' }, facets.map(([key, fx]) =>
          h('div', { class: 'rows-row' }, h('dt', { text: fx.label || key }), phrase(h('dd'), fx.text || fx.answer)))),
        it.hitokoto ? phrase(h('p', { class: 'entry-note' }), it.hitokoto) : null,
        it.links && it.links.length ? h('p', { class: 'entry-links' }, it.links.map((l) =>
          h('a', { href: l.url, target: '_blank', rel: 'noopener', text: l.title }))) : null);
      const details = h('details', { class: 'entry' },
        h('summary', {},
          h('span', { class: 'entry-name', text: it.short_name || it.name }),
          meta ? h('span', { class: 'entry-meta', text: meta }) : null,
          h('span', { class: 'entry-score' }, dots, h('span', { class: 'sr', text: `${qs.length}問のうち${done}問をおぼえた` }))),
        body);
      ul.appendChild(h('li', {}, details));
    }
  }
  // the set's words at the end, in the order they were written, for looking
  // one up again after its meaning was opened in a question
  const words = (b.terms || []);
  if (words.length) {
    host.appendChild(h('h2', { class: 'section-title browse-type' }, h('span', { text: '言葉' })));
    host.appendChild(h('dl', { class: 'rows words' }, words.map((w) =>
      h('div', { class: 'rows-row' }, h('dt', { text: w.term }), phrase(h('dd'), w.def)))));
  }
}

/* ---------- boot ---------- */

/** A link can carry the repository and the set so only the token has to be
 *  typed on a phone. The token itself never goes in a URL. */
function prefillFromHash() {
  const hash = location.hash.replace(/^#/, '');
  if (!hash) return null;
  const p = new URLSearchParams(hash);
  const repo = p.get('repo');
  const domain = p.get('domain');
  if (!repo && !domain) return null;
  return { repo: repo || '', domain: domain || '', token: '' };
}

/* ---------- sets ---------- */

async function fetchSetIndex() {
  const res = await api('domains/index.json', {
    headers: { Accept: 'application/vnd.github.raw+json' },
  });
  if (!res.ok) throw new Error(await describe(res));
  const body = await res.json();
  return body.sets || [];
}

/** The set screen is printed on no set's paper. Leaving it puts the set back. */
function plainTheme() {
  const root = document.documentElement;
  for (const v of ['--t-paper', '--t-ink', '--t-mark']) root.style.removeProperty(v);
}

async function paintSets() {
  plainTheme();
  const host = $('sets-list');
  const goals = $('sets-goals');
  const msg = $('sets-msg');
  host.innerHTML = '';
  goals.innerHTML = '';
  msg.textContent = '読み込んでいます。';
  msg.dataset.tone = '';
  let sets;
  try {
    sets = await fetchSetIndex();
    writeLS(LS.sets, sets);
  } catch (e) {
    sets = readLS(LS.sets, []) || [];
    if (!sets.length) {
      msg.textContent = e.message || String(e);
      msg.dataset.tone = 'bad';
      return;
    }
  }
  msg.textContent = '';
  // Above the shelf, the sets with reviews waiting today, most first, so a
  // review left in another set is seen without opening each one
  const today = $('sets-today');
  today.innerHTML = '';
  const rows = sets.map((s) => ({ set: s, n: dueIn(s.id) })).filter((r) => r.n > 0).sort((a, b) => b.n - a.n);
  today.append(h('h2', { class: 'section-title', text: '今日の復習' }),
    rows.length
      ? h('ul', { class: 'today-list' }, rows.map((r) => h('li', {}, h('button', { type: 'button', class: 'today-row',
        onclick: () => switchSet(r.set.id) }, h('span', { class: 'today-name', text: r.set.title }),
        h('span', { class: 'today-n', text: `${r.n}問` })))))
      : h('p', { class: 'fine', text: 'いま復習が来ているセットはありません。' }));
  // The sets stand on a shelf as spines, each printed in its own two colours
  // with its title upright. The one being learned is taken out a little, as
  // the card being asked is lifted out of its box.
  for (const set of sets) {
    const current = set.id === S.cfg.domain;
    const btn = h('button', { type: 'button', class: 'set spine', 'aria-current': current ? 'true' : null,
      'aria-label': [set.title, set.goal, `${set.questions}問`, current ? 'いま学習中' : ''].filter(Boolean).join('。') },
      set.art && set.art.length
        ? h('span', { class: 'set-mark has-art', 'aria-hidden': 'true' }, paintArt(set.art))
        : h('span', { class: 'set-mark', 'aria-hidden': 'true', text: set.emblem || set.title.slice(0, 1) }),
      phrase(h('span', { class: 'set-title', 'aria-hidden': 'true' }), set.title));
    const t = set.theme || {};
    const paper = t.paper;
    const ink = t.ink;
    // the emblem is printed in reverse, the drawing in the paper colour on the
    // ink; on that dark tile the red is between the set's two reds, as the one
    // made for a dark ground alone turns salmon beside the gold
    const red = t.mark && t.mark_dark ? `color-mix(in srgb, ${t.mark} 40%, ${t.mark_dark})` : t.mark || t.mark_dark;
    if (paper) btn.style.setProperty('--s-paper', paper);
    if (ink) btn.style.setProperty('--s-ink', ink);
    if (red) btn.style.setProperty('--s-mark', red);
    btn.addEventListener('click', () => switchSet(set.id));
    host.appendChild(h('li', { class: 'spine-slot' }, btn,
      h('span', { class: 'set-meta', 'aria-hidden': 'true' }, `${set.questions}問`,
        current ? h('span', { class: 'now', text: '学習中' }) : null)));
    // under the shelf, what each one is for, so a first choice has more to go on
    if (set.goal) {
      const sw = h('span', { class: 'swatch', 'aria-hidden': 'true' });
      if (paper) sw.style.setProperty('--s-paper', paper);
      if (ink) sw.style.setProperty('--s-ink', ink);
      goals.appendChild(h('div', {}, h('dt', {}, sw, set.title), phrase(h('dd'), set.goal)));
    }
  }
}

/** This month, with a mark on each day answers were given in this set, on any
 *  device. Days run from 4am as the reviews do. The empty days are left plain
 *  and no run of days is counted: a broken run, shown, makes people stop. */
function paintCalendar(host) {
  if (!host) return;
  const key = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const learned = new Set();
  for (const e of [...S.events, ...S.remote]) {
    const ms = Date.parse(e.ts);
    if (!Number.isNaN(ms)) learned.add(key(new Date(Schedule.dayStart(ms, 0))));
  }
  const today = new Date(Schedule.dayStart(Date.now(), 0));
  const y = today.getFullYear();
  const m = today.getMonth();
  const days = new Date(y, m + 1, 0).getDate();
  const lead = (new Date(y, m, 1).getDay() + 6) % 7;     // the week starts on Monday
  let count = 0;
  const grid = h('div', { class: 'cal-grid' });
  for (const w of ['月', '火', '水', '木', '金', '土', '日']) grid.appendChild(h('span', { class: 'cal-dow', text: w }));
  for (let i = 0; i < lead; i++) grid.appendChild(h('span', { class: 'cal-day' }));
  for (let d = 1; d <= days; d++) {
    const on = learned.has(key(new Date(y, m, d)));
    count += on ? 1 : 0;
    grid.appendChild(h('span', { class: 'cal-day' + (on ? ' on' : '') + (d === today.getDate() ? ' today' : ''), text: String(d) }));
  }
  host.innerHTML = '';
  host.setAttribute('role', 'img');
  host.setAttribute('aria-label', `${m + 1}月に学んだ日は${count}日`);
  host.append(h('p', { class: 'cal-month', 'aria-hidden': 'true', text: `${m + 1}月` }), grid);
}

/* ---------- a sitting over all sets ---------- */

// Twelve questions drawn from every set in use: the reviews waiting first,
// three at most from a set, then new questions two to a set, the sets taken
// in turn from where the last such sitting stopped. A day with little time
// can stop after one; a day that goes well can run it again and again
// (asked for on 2026-10-15). Each set's part runs as its own sitting, one
// after another, so its answers stay in its own file.
const TOUR_LEN = 12;
const TOUR_REVIEW_MAX = 6;   // reviews in one sitting over all sets (2026-12-01)

function planTour(sets) {
  // 2026-12-01 changed: reviews took three a set from the sets with the most
  // waiting, so three sets with old backlogs filled the twelve and the other
  // sets never came (asked to fix on 2026-12-01). Now reviews are two a set
  // and six at most, the sets taken in turn, and the rest are new questions
  // from sets not yet in this sitting.
  const pool = sets.filter((s) => s.mix !== false);
  const parts = new Map();
  let left = TOUR_LEN;
  const at = (readLS(LS.tourAt, 0) || 0) % Math.max(1, pool.length);
  const order = pool.slice(at).concat(pool.slice(0, at));
  let reviewLeft = Math.min(TOUR_REVIEW_MAX, left);
  for (const s of order) {
    if (reviewLeft <= 0) break;
    const n = dueIn(s.id) || 0;
    if (!n) continue;
    const k = Math.min(2, n, reviewLeft);
    parts.set(s.id, k);
    reviewLeft -= k;
    left -= k;
  }
  let reached = 0;
  for (let pass = 0; pass < 2 && left > 0; pass++) {
    for (let i = 0; i < order.length && left > 0; i++) {
      const s = order[i];
      if (pass === 0 && parts.has(s.id)) continue;
      const k = Math.min(2, left);
      parts.set(s.id, (parts.get(s.id) || 0) + k);
      left -= k;
      reached = Math.max(reached, i + 1);
    }
  }
  writeLS(LS.tourAt, at + Math.max(1, reached));
  return [...parts].map(([id, n]) => ({ id, n }));
}

async function startTour() {
  let sets = readLS(LS.sets, []) || [];
  try {
    sets = await fetchSetIndex();
    writeLS(LS.sets, sets);
  } catch (e) { /* the list kept from last time */ }
  const parts = planTour(sets);
  if (!parts.length) return;
  S.tour = { parts, i: 0, carry: 0, total: 0, sets: 0, plan: parts.reduce((n, p) => n + p.n, 0) };
  runTourPart();
}

/** Open the part's set and ask its questions. A set with fewer to give than
 *  its share passes the rest on to the next one. */
async function runTourPart() {
  const tour = S.tour;
  const part = tour.parts[tour.i];
  if (part.id !== S.cfg.domain) {
    // the last answer is usually still on its way: wait for it a little
    for (let k = 0; k < 50 && S.syncing; k++) await new Promise((r) => setTimeout(r, 200));
    if (S.dirty && !S.syncing) await pushEvents();
    if (S.syncing || S.dirty) {
      // an answer not yet sent stays with its set; the sitting ends here
      S.tour = null;
      paintHome();
      show('home');
      $('home-msg').textContent = '記録をまだ送れていないので、ほかのセットへ移れません。つながってからもう一度。';
      return;
    }
    S.cfg.domain = part.id;
    writeLS(LS.cfg, S.cfg);
    S.bank = null;
    S.events = [];
    S.remote = [];
    S.qstate = new Map();
    S.session = null;
    await loadAndShow({ quiet: true });
    if (!S.bank) return;
  }
  const want = part.n + tour.carry;
  const ok = startSession({ limit: want, tour: true, afterPrimer: true });
  const got = ok === false ? 0 : S.session ? S.session.queue.length : 0;
  tour.carry = Math.max(0, want - got);
  if (ok === false) {
    if (tour.i < tour.parts.length - 1) {
      tour.i += 1;
      runTourPart();
    } else {
      S.tour = null;
      paintHome();
      show('home');
    }
  }
}

/** Answers belong to the set they were given in. An unsent answer is sent
 *  before the switch; if it cannot be, the switch waits, so no answer is left
 *  behind or written into the wrong set's file. */
async function switchSet(id) {
  if (id === S.cfg.domain) {
    paintHome();
    show('home', { back: true });
    return;
  }
  const msg = $('sets-msg');
  if (S.dirty && !S.syncing) await pushEvents();
  if (S.syncing || S.dirty) {
    msg.textContent = '前の学習セットの記録をまだ送れていません。つながってからもう一度選んでください。';
    msg.dataset.tone = 'bad';
    return;
  }
  msg.textContent = '読み込んでいます。';
  msg.dataset.tone = '';
  S.cfg.domain = id;
  writeLS(LS.cfg, S.cfg);
  S.bank = null;
  S.events = [];
  S.remote = [];
  S.qstate = new Map();
  S.session = null;
  S.lastSyncError = '';
  await loadAndShow();
}

function paintSetup() {
  for (const el of document.querySelectorAll('[data-phrase]')) phrase(el, el.textContent);
  const cfg = S.cfg || prefillFromHash() || {};
  $('in-repo').value = cfg.repo || '';
  $('in-token').value = cfg.token || '';
  const pick = !cfg.domain;
  // the way back exists only once there is a set to go back to
  $('setup-bar').hidden = !(S.bank && S.cfg && S.cfg.domain);
  $('setup-next').hidden = !pick;
  $('btn-save-setup').textContent = pick ? '保存して学習セットを選ぶ' : '保存して読み込む';
  // a page added to the home screen keeps its own storage, apart from the
  // browser's (Apple, WWDC23), so the values typed in a tab are not there
  const where = $('setup-where');
  where.hidden = !!cfg.token;
  if (!cfg.token) {
    phrase(where, standalone()
      ? 'ホーム画面のアプリは、ブラウザとは別に設定を保存します。ブラウザで入れた値はここにないので、もう一度入れてください。'
      : 'ホーム画面に追加して使うなら、先に追加してアイコンから開いて入れてください。ブラウザで入れた値はホーム画面のアプリに引き継がれません。');
  }
}

/** Opened from a home-screen icon rather than a browser tab. */
function standalone() {
  try {
    return navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  } catch (e) {
    return false;
  }
}

async function loadAndShow(opts) {
  // within a sitting over all sets the next part's questions follow at once,
  // so the home is not shown between them
  const quiet = !!(opts && opts.quiet);
  const cached = await loadBank(S.cfg.domain);
  if (cached) {
    S.bank = cached;
    S.events = readLS(LS.events + S.cfg.domain, []) || [];
    rebuildState();
    if (!quiet) {
      paintHome();
      show('home');
    }
  }
  try {
    const bank = await fetchBank();
    S.bank = bank;
    await saveBank(S.cfg.domain, bank);
    S.events = readLS(LS.events + S.cfg.domain, []) || [];
    S.dirty = !!readLS(LS.dirty + S.cfg.domain, false);
    // with nothing waiting, every answer here has been sent
    if (!S.dirty) writeLS(LS.sent + S.cfg.domain, S.events.length);
    await pullRemoteEvents();
    rebuildState();
    if (!quiet) {
      paintHome();
      show('home');
    }
    if (S.dirty) pushEvents();
  } catch (err) {
    if (!S.bank) {
      $('setup-msg').textContent = err.message || String(err);
      $('setup-msg').dataset.tone = 'bad';
      paintSetup();
      show('setup');
      return;
    }
    S.lastSyncError = err.message || String(err);
    paintSyncNote();
  }
}

async function boot() {
  document.getElementById('app').hidden = false;
  S.cfg = readLS(LS.cfg, null);
  await adoptOldBanks();

  // A bank.json sitting next to the page means local use: no token, no sync.
  if (!S.cfg || !S.cfg.token) {
    try {
      const probe = await fetch('bank.json', { method: 'GET', cache: 'no-cache' });
      if (probe.ok) {
        const bank = await probe.json();
        S.mode = 'local';
        S.cfg = { repo: '', token: '', domain: bank.domain || 'local' };
        S.bank = bank;
        await saveBank(S.cfg.domain, bank);
        S.events = readLS(LS.events + S.cfg.domain, []) || [];
        rebuildState();
        paintHome();
        show('home');
        return;
      }
    } catch (e) { /* no local bank; ask for a token */ }
  }

  if (!S.cfg || !S.cfg.repo || !S.cfg.token || !S.cfg.domain) {
    paintSetup();
    show('setup');
    return;
  }
  await loadAndShow();
}

function goHome() {
  if (!S.bank) {
    // reached from the first setup, before any set is loaded
    paintSetup();
    show('setup', { back: true });
    return;
  }
  paintHome();
  show('home', { back: true });
}

function wire() {
  $('btn-save-setup').addEventListener('click', async () => {
    const prev = S.cfg || prefillFromHash() || {};
    const cfg = {
      repo: $('in-repo').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, ''),
      token: $('in-token').value.trim(),
      domain: prev.domain || '',
    };
    if (!cfg.repo.includes('/') || !cfg.token) {
      $('setup-msg').textContent = 'リポジトリとトークンを入れてください。';
      $('setup-msg').dataset.tone = 'bad';
      return;
    }
    S.cfg = cfg;
    S.mode = 'remote';
    writeLS(LS.cfg, cfg);
    $('setup-msg').textContent = '読み込んでいます。';
    $('setup-msg').dataset.tone = '';
    if (!cfg.domain) {
      // no set named yet: show the list to pick from, which also proves the token
      try {
        await fetchSetIndex();
      } catch (err) {
        $('setup-msg').textContent = err.message || String(err);
        $('setup-msg').dataset.tone = 'bad';
        return;
      }
      $('setup-msg').textContent = '';
      $('sets-title').textContent = '最初の学習セット';
      show('sets');
      paintSets();
      return;
    }
    await loadAndShow();
  });

  $('btn-start').addEventListener('click', () => startSession());
  // a marked word opens its meaning; a tap anywhere else, or Escape, closes it
  document.addEventListener('click', (e) => {
    const word = e.target.closest('.term');
    if (word) return openTerm(word);
    if (!e.target.closest('#term-sheet')) closeTerm();
  });
  $('term-close').addEventListener('click', closeTerm);
  $('report-close').addEventListener('click', closeReport);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeTerm(); });
  $('btn-more').addEventListener('click', () => startSession({ extra: true }));
  $('btn-short').addEventListener('click', () => startSession({ short: true }));
  $('btn-relearn').addEventListener('click', () => startSession({ relearn: true }));
  $('btn-tour').addEventListener('click', () => startTour());
  $('btn-tour-sets').addEventListener('click', () => startTour());
  $('btn-next').addEventListener('click', next);
  $('btn-dunno').addEventListener('click', () => { if (!tooSoon()) answer(null, null); });
  $('btn-send').addEventListener('click', async () => {
    S.lastSyncError = '';
    const p = pushEvents();
    paintSyncNote();
    await p;
    paintSyncNote();
  });
  $('btn-quit').addEventListener('click', goHome);
  $('btn-again').addEventListener('click', goHome);
  $('btn-home').addEventListener('click', () => {
    // a second tap on the last "次の問題" must not start the next sitting
    if (Date.now() - (S.resultAt || 0) < TAP_GUARD_MS) return;
    if (S.screen === 'result' && S.resultTour) startTour();
    else if (S.screen === 'result' && S.resultGoesOn && buildQueue().list.length) startSession();
    else goHome();
  });
  $('btn-primer').addEventListener('click', () => {
    paintPrimer();
    show('primer');
  });
  $('btn-primer-back').addEventListener('click', goHome);
  $('btn-browse').addEventListener('click', () => {
    paintBrowse();
    show('browse');
  });
  $('btn-browse-back').addEventListener('click', goHome);
  $('v-cue').addEventListener('click', () => {
    $('q-verdict').scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'center' });
  });
  $('browse-q').addEventListener('input', filterBrowse);
  $('btn-sets').addEventListener('click', () => {
    $('sets-title').textContent = '学習セット';
    show('sets');
    paintSets();
  });
  $('btn-sets-back').addEventListener('click', () => {
    applyTheme();
    goHome();
  });
  $('btn-settings').addEventListener('click', () => {
    paintSetup();
    show('setup');
  });
  $('btn-setup-back').addEventListener('click', goHome);

  // Keys 1 to 4 answer, Enter goes on. For a laptop; the phone never sees it.
  document.addEventListener('keydown', (e) => {
    if (S.screen !== 'quiz' || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target && /INPUT|TEXTAREA/.test(e.target.tagName)) return;
    const s = S.session;
    if (!s) return;
    if (!s.answered && /^[1-9]$/.test(e.key)) {
      const btn = $('q-choices').querySelector(`[data-key="${e.key}"]`);
      if (btn) { e.preventDefault(); btn.click(); }
    } else if (s.answered && (e.key === 'Enter' || e.key === ' ')) {
      if (document.activeElement === $('btn-next')) return;
      e.preventDefault();
      next();
    }
  });

  window.addEventListener('online', () => pushEvents());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') pushEvents();
  });
}

wire();
boot();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline cache is optional */ });
  });
}
