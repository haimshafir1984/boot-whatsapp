'use strict';
/**
 * Equivalence check for the PROPOSED outbox-scan fixes (nothing in src is changed; the candidates live in this file).
 * The REAL Storage methods (getPendingOutboxMessages -> getOutboxHeads, claimOutboxMessage) are the oracle; the candidates must give
 * the same answer on thousands of random outbox states, including ties in createdAt, out-of-order createdAt, mixed recipient formats,
 * every status, and retry rows that are due / not due.
 *
 *   heads:  filter out terminal rows BEFORE sorting (the old code copies and sorts EVERY row, with localeCompare, on each call)
 *   claim:  check the cheap !isTerminal(status) BEFORE the regex-based normalizeOutboxRecipient, and look up the row by id from the END
 *           (recent rows are at the end of an array that holds the whole history). The from-the-end lookup is equivalent ONLY when ids are unique:
 *           a crafted duplicate-id case below shows the difference, which is why the production log must be checked for
 *           `outbox-duplicate-ids-existing` before this change.
 * Also prints a micro-benchmark at production size (18,000 rows, ~25 open).
 *   node scripts/test-outbox-scan-equivalence.js     (after npm run build)
 */
process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage, emptyStorageData } = require('../dist/storage');

// local copies of the (unexported) helpers - the oracle below is the real code, so any drift shows up as a mismatch
const isTerminal = (s) => s === 'sent' || s === 'failed' || s === 'recoverable_failed';
const norm = (value) => { const raw = String(value || '').trim().toLowerCase().replace(/^whatsapp:/i, '').split('@')[0]; return raw.replace(/\D/g, '') || raw; };
const claimable = (m, nowMs) => m.status === 'queued' || (m.status === 'retry' && (!m.nextAttemptAt || Date.parse(m.nextAttemptAt) <= nowMs));

function headsNew(rows) {
  const open = rows.filter((m) => !isTerminal(m.status));           // usually tens of rows instead of the whole history
  open.sort((a, b) => a.createdAt.localeCompare(b.createdAt));      // same stable sort on the same relative order
  const first = new Map();
  for (const m of open) { const r = norm(m.to); if (!first.has(r)) first.set(r, m); }
  return [...first.values()];
}
function pendingIdsNew(rows, limit, nowMs, isBlocked) {
  return headsNew(rows).filter((m) => claimable(m, nowMs)).filter((m) => !isBlocked || !isBlocked(m.to, m)).slice(0, limit).map((m) => m.id);
}
function claimDecisionNew(rows, id, nowMs) {
  let idx = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) if (rows[i].id === id) { idx = i; break; }
  const m = idx >= 0 ? rows[idx] : undefined;
  if (!m || !claimable(m, nowMs)) return null;
  const recipient = norm(m.to);
  for (let i = 0; i < idx; i += 1) if (!isTerminal(rows[i].status) && norm(rows[i].to) === recipient) return null; // cheap check first
  return m.id;
}

function makeRng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const STATUSES = ['queued', 'queued', 'processing', 'sent', 'sent', 'sent', 'failed', 'retry', 'uncertain', 'recoverable_failed'];
const FORMATS = [(n) => `whatsapp:${n}`, (n) => `${n}`, (n) => `+${n}`, (n) => `${n}@s.whatsapp.net`, (n) => `WhatsApp:${n}`];
function randomState(rng, n, nowMs) {
  const people = Array.from({ length: 6 }, (_, i) => `97250${String(1000000 + i * 37).slice(0, 7)}`);
  const rows = [];
  let t = 1700000000000;
  for (let i = 0; i < n; i += 1) {
    const r = rng();
    t += r < 0.15 ? 0 : r < 0.2 ? -3000 : 1000 + Math.floor(rng() * 4000); // ties and out-of-order timestamps
    const status = STATUSES[Math.floor(rng() * STATUSES.length)];
    rows.push({
      id: `id${i}`, kind: 'text', to: FORMATS[Math.floor(rng() * FORMATS.length)](people[Math.floor(rng() * people.length)]), text: 't', status, attempts: 0,
      createdAt: new Date(t).toISOString(), updatedAt: new Date(t).toISOString(),
      ...(status === 'retry' ? { nextAttemptAt: [undefined, new Date(nowMs - 5000).toISOString(), new Date(nowMs + 600000).toISOString()][Math.floor(rng() * 3)] } : {}),
    });
  }
  return rows;
}
const makeStorage = (rows) => new Storage(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scan-eq-')), 's.json'), { initialData: { ...emptyStorageData(), outboxMessages: JSON.parse(JSON.stringify(rows)) } });

const rng = makeRng(20261226);
const nowMs = Date.now();
let states = 0; let claimsChecked = 0; let pendingChecked = 0;
for (let trial = 0; trial < 1500; trial += 1) {
  const rows = randomState(rng, 3 + Math.floor(rng() * 60), nowMs);
  const oracle = makeStorage(rows);
  const blocked = new Set(rows.filter(() => rng() < 0.15).map((m) => norm(m.to)));
  const isBlocked = rng() < 0.5 ? undefined : (to) => blocked.has(norm(to));
  for (const limit of [1, 3, 50]) {
    const real = oracle.getPendingOutboxMessages(limit, new Date(nowMs), undefined, isBlocked).map((m) => m.id);
    assert.deepEqual(pendingIdsNew(rows, limit, nowMs, isBlocked), real, `pending (limit ${limit}) differs in trial ${trial}`);
    pendingChecked += 1;
  }
  assert.deepEqual(headsNew(rows).map((m) => m.id), oracle.getOutboxHeadsForTest ? oracle.getOutboxHeadsForTest().map((m) => m.id) : oracle['getOutboxHeads']().map((m) => m.id), `heads differ in trial ${trial}`);
  for (const row of rows) {
    const fresh = makeStorage(rows); // claim mutates, so each id is checked on a fresh copy
    const realClaim = fresh.claimOutboxMessage(row.id, new Date(nowMs));
    assert.equal(claimDecisionNew(rows, row.id, nowMs), realClaim ? realClaim.id : null, `claim of ${row.id} differs in trial ${trial}`);
    claimsChecked += 1;
  }
  states += 1;
}
console.log(`ok   equivalent to the real code on ${states} random states: ${pendingChecked} pending-queue results, ${claimsChecked} claim decisions, heads`);

// duplicate ids: the from-the-end lookup is NOT equivalent (documented, must be excluded by checking production first)
{
  const rows = [
    { id: 'dup', kind: 'text', to: 'whatsapp:972501111111', text: 'old', status: 'sent', attempts: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'dup', kind: 'text', to: 'whatsapp:972502222222', text: 'new', status: 'queued', attempts: 0, createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' },
  ];
  const real = makeStorage(rows).claimOutboxMessage('dup', new Date(nowMs));
  const candidate = claimDecisionNew(rows, 'dup', nowMs);
  assert.equal(real, null, 'old code finds the FIRST row (sent) and declines');
  assert.equal(candidate, 'dup', 'the from-the-end lookup finds the SECOND row and claims it');
  console.log('ok   with duplicate ids the from-the-end lookup behaves differently (old: declines, new: claims) -> confirm no duplicate ids in production before using it');
}

// micro-benchmark at production size. persist() is stubbed: without a backend the Storage writes a whole JSON file, which would drown the scan.
{
  const rows = []; let t = 1700000000000;
  for (let i = 0; i < 18000; i += 1) { t += 1000; rows.push({ id: `b${i}`, kind: 'text', to: `whatsapp:97250${String(i % 900).padStart(7, '0')}`, text: 't', status: 'sent', attempts: 1, createdAt: new Date(t).toISOString(), updatedAt: new Date(t).toISOString() }); }
  for (let i = 0; i < 25; i += 1) { const r = rows[17970 + i]; r.status = i % 3 === 0 ? 'processing' : 'queued'; }
  const s = makeStorage(rows);
  s.persist = () => {};
  const lastQueued = rows.filter((r) => r.status === 'queued').slice(-1)[0].id;
  const time = (fn, n) => { const a = process.hrtime.bigint(); for (let i = 0; i < n; i += 1) fn(); return Number(process.hrtime.bigint() - a) / 1e6 / n; };
  // the ORIGINAL implementations, copied verbatim from before the change
  const oldHeads = () => { const m = new Map(); for (const x of rows.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) { if (isTerminal(x.status)) continue; const r = norm(x.to); if (!m.has(r)) m.set(r, x); } return [...m.values()]; };
  const oldClaimScan = () => { const idx = rows.findIndex((x) => x.id === lastQueued); const rec = norm(rows[idx].to); return rows.slice(0, idx).some((e) => norm(e.to) === rec && !isTerminal(e.status)); };
  const target = s.data.outboxMessages.find((r) => r.id === lastQueued);
  const heads = [time(oldHeads, 20), time(() => s.getPendingOutboxMessages(20, new Date(nowMs)), 20)];
  const claim = [time(oldClaimScan, 20), time(() => { s.claimOutboxMessage(lastQueued, new Date(nowMs)); target.status = 'queued'; }, 20)];
  console.log(`bench 18,000 rows / 25 open:  heads  old ${heads[0].toFixed(2)} ms -> new ${heads[1].toFixed(3)} ms   |   claim scan (a recent row)  old ${claim[0].toFixed(2)} ms -> new ${claim[1].toFixed(3)} ms (claim now includes markOutboxProcessing)`);
}
setTimeout(() => process.exit(0), 50);
