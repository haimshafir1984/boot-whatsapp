'use strict';
/**
 * Differential test for the outbox index (src/outboxIndex.ts). The SAME random operations are run on
 *   A = the ORIGINAL code (built from commit bbe339d by `sh scripts/lib/build-original-dist.sh`, or ORIG_DIST=<path to its dist>)
 *   B = the current code (dist/)
 * and every result is compared (ids mapped by creation order): claims, pending queue, status webhooks, delivery records, lookups, retries,
 * uncertain/resolve, cancel, idempotent enqueue - including ties in createdAt, duplicate provider ids, unknown ids, rows that change state
 * and come back, and clock jumps that cross the index's safety rebuild. At the end every row must be identical.
 *   node scripts/test-outbox-index-differential.js [--seeds 30] [--ops 1500] [--break]      (--break sabotages the index: the test must then FAIL)
 */
process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const argv = process.argv.slice(2);
const arg = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? Number(argv[i + 1]) : fallback; };
const SEEDS = arg('seeds', 30); const OPS = arg('ops', 1500); const BREAK = argv.includes('--break');
const ORIG = process.env.ORIG_DIST || path.join(os.tmpdir(), 'fastpg-orig-src', 'dist');
if (!fs.existsSync(path.join(ORIG, 'storage.js'))) { console.error(`Original build not found at ${ORIG}. Run: sh scripts/lib/build-original-dist.sh`); process.exit(1); }
if (fs.existsSync(path.join(ORIG, 'outboxIndex.js'))) { console.error(`${ORIG} already contains outboxIndex.js: it is not the original code (rebuild with scripts/lib/build-original-dist.sh).`); process.exit(1); }

// A controllable clock (both implementations see the same time).
let fakeNow = Date.parse('2026-12-26T10:00:00.000Z');
const RealDate = Date;
class FakeDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(fakeNow); else super(...a); }
  static now() { return fakeNow; }
}
global.Date = FakeDate;

const A = require(path.join(ORIG, 'storage'));
const B = require(path.join(__dirname, '..', 'dist', 'storage'));
if (argv.includes('--break-last')) { const { OutboxIndex } = require(path.join(__dirname, '..', 'dist', 'outboxIndex')); OutboxIndex.prototype.byId = function (id) { const rows = this.getRows(); for (let i = rows.length - 1; i >= 0; i -= 1) if (rows[i].id === id) return rows[i]; return undefined; }; }
if (BREAK) { const { OutboxIndex } = require(path.join(__dirname, '..', 'dist', 'outboxIndex')); OutboxIndex.prototype.markOpen = () => {}; }

function makeRng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

function makeStore(mod, seedRows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idxdiff-'));
  const st = new mod.Storage(path.join(dir, 's.json'), { initialData: { ...mod.emptyStorageData(), outboxMessages: JSON.parse(JSON.stringify(seedRows)) } });
  st.persist = () => {}; // no file writes
  return st;
}

function runSeed(seed) {
  const rng = makeRng(seed);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const people = Array.from({ length: 7 }, (_, i) => `97250${String(2000000 + i * 91)}`);
  const fmts = [(n) => `whatsapp:${n}`, (n) => n, (n) => `+${n}`, (n) => `${n}@s.whatsapp.net`];
  const seedRows = [];
  const idsA = []; const idsB = [];
  const statuses = ['sent', 'sent', 'sent', 'failed', 'recoverable_failed', 'queued', 'processing', 'retry', 'uncertain'];
  let t = fakeNow - 1e7;
  for (let i = 0; i < 250; i += 1) {
    t += rng() < 0.3 ? 0 : rng() < 0.1 ? -4000 : 1000 + Math.floor(rng() * 3000);
    const status = pick(statuses);
    const wamid = status === 'sent' && rng() < 0.9 ? `wamid.seed${Math.floor(rng() * 200)}` : undefined; // some duplicated on purpose
    seedRows.push({
      id: `seed${i}`, kind: 'text', to: pick(fmts)(pick(people)), text: 't', status, attempts: status === 'queued' ? 0 : 1,
      createdAt: new Date(t).toISOString(), updatedAt: new Date(t).toISOString(), providerMessageId: wamid,
      idempotencyKey: rng() < 0.2 ? `idem${Math.floor(rng() * 60)}` : undefined,
      attemptLog: wamid && rng() < 0.5 ? [{ attemptId: `att${i}`, startedAt: new Date(t).toISOString(), status: 'accepted', providerMessageId: wamid }] : undefined,
    });
    idsA.push(`seed${i}`); idsB.push(`seed${i}`);
  }
  // rows that share an id (possible in an old store): the first one in array order must win, exactly as Array.find did
  for (let d = 0; d < 4; d += 1) {
    const src = seedRows[10 + d * 40];
    t += 1000;
    seedRows.push({ ...src, status: pick(['queued', 'sent', 'retry']), createdAt: new Date(t).toISOString(), updatedAt: new Date(t).toISOString(), providerMessageId: undefined, idempotencyKey: undefined, attemptLog: undefined });
    idsA.push(src.id); idsB.push(src.id);
  }
  const a = makeStore(A, seedRows); const b = makeStore(B, seedRows);
  const toToken = (obj, ids) => {
    let text = JSON.stringify(obj, (k, v) => (k === 'attemptId' || k === 'attemptLog' ? (k === 'attemptLog' && Array.isArray(v) ? v.map((e) => ({ ...e, attemptId: 'X' })) : 'X') : v));
    if (text === undefined) return 'undefined';
    ids.forEach((id, i) => { if (text.includes(id)) text = text.split(id).join(`#${i}#`); });
    return text;
  };
  const same = (label, ra, rb) => assert.equal(toToken(rb, idsB), toToken(ra, idsA), `seed ${seed}: ${label} differs`);
  const wamids = () => `wamid.${pick(['seed', 'live', 'live'])}${Math.floor(rng() * 200)}`;
  const idxOf = () => Math.floor(rng() * (idsA.length + 3)); // sometimes beyond the end = unknown id
  const both = (label, fn) => {
    let ra; let rb; let ea; let eb;
    try { ra = fn(a, idsA); } catch (e) { ea = String(e.message).replace(/\s+/g, ' '); }
    try { rb = fn(b, idsB); } catch (e) { eb = String(e.message).replace(/\s+/g, ' '); }
    assert.equal(eb, ea, `seed ${seed}: ${label} threw differently`);
    if (!ea) same(label, ra, rb);
  };
  let enq = 0;
  for (let op = 0; op < OPS; op += 1) {
    if (rng() < 0.4) fakeNow += rng() < 0.05 ? 45_000 : rng() < 0.5 ? 0 : 700; // ties, small steps, and jumps across the safety rebuild
    const r = rng();
    const i = idxOf();
    const idOf = (ids) => ids[i] ?? 'missing-id';
    if (r < 0.16) {
      const to = pick(fmts)(pick(people)); const key = rng() < 0.25 ? `idem${Math.floor(rng() * 80)}` : undefined; const text = `n${enq += 1}`;
      const ra = a.enqueueOutboxMessage({ kind: 'text', to, text, idempotencyKey: key }); const rb = b.enqueueOutboxMessage({ kind: 'text', to, text, idempotencyKey: key });
      const knownA = idsA.indexOf(ra.id); const knownB = idsB.indexOf(rb.id);
      assert.equal(knownB, knownA, `seed ${seed}: idempotent enqueue returned a different row`);
      if (knownA < 0) { idsA.push(ra.id); idsB.push(rb.id); }
    } else if (r < 0.30) both('claim', (s, ids) => { const x = s.claimOutboxMessage(ids[i] ?? 'missing-id'); return x; });
    else if (r < 0.40) both('getPending', (s) => s.getPendingOutboxMessages(1 + Math.floor((i % 7)), new Date(fakeNow), undefined, i % 3 === 0 ? ((to) => normalizeLast(to) % 2 === 0) : undefined).map((m) => m.id));
    else if (r < 0.46) both('markProcessing', (s, ids) => { s.markOutboxProcessing(ids[i] ?? 'missing-id'); return s.getOutboxMessage(ids[i] ?? 'missing-id'); });
    else if (r < 0.54) { const w = rng() < 0.7 ? `wamid.live${Math.floor(rng() * 150)}` : undefined; both('markSent', (s, ids) => { s.markOutboxSent(ids[i] ?? 'missing-id', w); return s.getOutboxMessage(ids[i] ?? 'missing-id'); }); }
    else if (r < 0.60) { const next = rng() < 0.5 ? new Date(fakeNow + 1000).toISOString() : undefined; both('markRetry', (s, ids) => { s.markOutboxRetry(ids[i] ?? 'missing-id', 'boom', next); return s.getOutboxMessage(ids[i] ?? 'missing-id'); }); }
    else if (r < 0.64) both('markUncertain', (s, ids) => { const x = s.markOutboxUncertain(ids[i] ?? 'missing-id', 'lost'); return [x, s.getOutboxMessage(ids[i] ?? 'missing-id')]; });
    else if (r < 0.67) both('markFailed', (s, ids) => { s.markOutboxFailed(ids[i] ?? 'missing-id', 'nope'); return s.getOutboxMessage(ids[i] ?? 'missing-id'); });
    else if (r < 0.70) { const res = rng() < 0.5 ? 'sent' : 'not_sent'; both('resolveUncertain', (s, ids) => s.resolveOutboxUncertain(ids[i] ?? 'missing-id', res, `wamid.res${i}`)); }
    else if (r < 0.80) { const w = wamids(); const st = pick(['sent', 'delivered', 'read', 'failed']); both('applyMetaStatus', (s) => { const x = s.applyMetaStatus({ wamid: w, status: st, error: 'e' }, {}); return { result: x.result, id: x.message?.id, att: x.attemptId ? 'A' : undefined }; }); }
    else if (r < 0.86) { const w = wamids(); const st = pick(['sent', 'delivered', 'read', 'failed']); both('recordOutboxDelivery', (s) => s.recordOutboxDelivery(w, st, 'e')); }
    else if (r < 0.90) both('getOutboxMessage', (s, ids) => s.getOutboxMessage(ids[i] ?? 'missing-id'));
    else if (r < 0.93) { const to = pick(fmts)(pick(people)); both('hasOutstanding', (s) => s.hasOutstandingOutboxForRecipient(to)); }
    else if (r < 0.96) { const to = pick(fmts)(pick(people)); both('cancelForRecipient', (s) => s.cancelOutboxForRecipient(to)); }
    else if (r < 0.975) { const kind = pick(['advance', 'orphans', 'supersede', 'tagged', 'replace']);
      if (kind === 'advance') both('advanceUncertainRecovery', (s) => s.advanceUncertainRecovery(new Date(fakeNow + 3_600_000)));
      else if (kind === 'orphans') both('recoverOrphaned', (s) => s.recoverOrphanedOutboxProcessing().map((m) => m.id));
      else if (kind === 'supersede') both('supersede', (s, ids) => [s.supersedeRecoveryOutbox(ids[i] ?? 'missing-id', 'r'), s.getOutboxMessage(ids[i] ?? 'missing-id')]);
      else if (kind === 'tagged') { const w = wamids(); both('taggedStatus', (s, ids) => { const att = s.getOutboxAttemptId(ids[i] ?? 'missing-id'); const x = s.applyMetaStatus({ wamid: w, status: 'delivered', attemptId: att }, {}); return { result: x.result, id: x.message?.id }; }); }
      else { a.data.outboxMessages = a.data.outboxMessages.slice(); b.data.outboxMessages = b.data.outboxMessages.slice(); } // the array object is replaced (index must notice)
    }
    else both('getOutboxAttemptId', (s, ids) => (s.getOutboxAttemptId(ids[i] ?? 'missing-id') ? 'has' : 'none'));
  }
  assert.equal(b.data.outboxMessages.length, a.data.outboxMessages.length, `seed ${seed}: row counts differ`);
  for (let k = 0; k < a.data.outboxMessages.length; k += 1) same(`final row ${k}`, a.data.outboxMessages[k], b.data.outboxMessages[k]);
  same('counts', a.getOutboxCounts ? a.getOutboxCounts() : null, b.getOutboxCounts ? b.getOutboxCounts() : null);
}
function normalizeLast(to) { return Number(String(to).replace(/\D/g, '').slice(-1)); }

let done = 0;
try {
  for (let seed = 1; seed <= SEEDS; seed += 1) { runSeed(seed); done += 1; }
  console.log(`ok   ${done} seeds x ${OPS} random operations: every result and every final row identical to the original code`);
} catch (err) {
  console.log(`FAIL after ${done} seed(s): ${String(err.message).split('\n')[0].slice(0, 260)}`);
  process.exitCode = 1;
}
global.Date = RealDate;
setTimeout(() => process.exit(process.exitCode || 0), 50);
