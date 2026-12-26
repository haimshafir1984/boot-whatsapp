'use strict';
/**
 * OUTBOX_SNAPSHOT_FAST against a REAL PostgreSQL: COMMIT failures + restart recovery (the two checks Codex asked for before the flag is
 * enabled anywhere). Drives the real PostgresStorageBackend and the real Storage outbox methods (enqueue, claim, processing, sent, retry,
 * uncertain, cancel, applyMetaStatus, recordOutboxDelivery), not mocks.
 *
 *   A. COMMIT failures, three kinds, injected at the pg client (random mix, 0..3 in a row, many ops per round):
 *        rollback - the COMMIT becomes a real ROLLBACK + an error
 *        drop     - the server connection is killed (pg_terminate_backend) right before the COMMIT
 *        lostack  - the COMMIT really succeeds but the answer is "lost" (the writer thinks it failed and retries the same batch)
 *      After EVERY injected failure the committed database must be unchanged by the failed transaction (rollback / drop), or already
 *      contain the batch (lostack). After recovery the database must equal memory (rows + content, no duplicates).
 *   B1. Clean restart (close -> new backend -> load -> keep writing).
 *   B2. Hard kills (SIGKILL) of a child process: at random moments, just BEFORE a COMMIT, and just AFTER a COMMIT. The database must be
 *      ACK(last) or one of the whole-batch states of the batch in flight (one batch may be 2 transactions: the first change is written at
 *      once, the rest follows - so every intermediate OP state is valid), and a restarted process must continue correctly.
 *   Fast-path proof: with a counter build (scripts/lib/fastpg-dist-variants.js) the run must show that the fast path really served the
 *      batches (and, with OUTBOX_SNAPSHOT_SHADOW_EVERY=1, that every one was shadow-compared). The driver also runs a NEUTRALIZED build
 *      (fast path can never be used) and requires this test to FAIL on it.
 *
 * Needs TEST_DATABASE_URL (local server, never port 5432, also when the port is omitted). Creates and drops its own temporary database.
 * Run it through the driver:  node scripts/test-outbox-fast-pg-suite.js [--repeat 10]      (single run: node scripts/test-outbox-fast-pg-failure-restart.js)
 * Env: FASTPG_DIST (compiled dist to test; default ../dist), FASTPG_SHADOW=default (leave OUTBOX_SNAPSHOT_SHADOW_EVERY unset = every 50th),
 *      FASTPG_REQUIRE_COUNTER=1 (fail when the build has no counter), FASTPG_STRICT_UNCAUGHT=1 (fail on an uncaughtException).
 */
process.env.NODE_ENV = 'test';
process.env.OUTBOX_SNAPSHOT_FAST = '1';
if (process.env.FASTPG_SHADOW === 'default') delete process.env.OUTBOX_SNAPSHOT_SHADOW_EVERY;
else process.env.OUTBOX_SNAPSHOT_SHADOW_EVERY = '1';
const SHADOW_EVERY_1 = process.env.FASTPG_SHADOW !== 'default';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Pool, Client } = require('pg');
const DIST = process.env.FASTPG_DIST ? path.resolve(process.env.FASTPG_DIST) : path.join(__dirname, '..', 'dist');
const db = require(path.join(DIST, 'database'));
const { Storage, emptyStorageData } = require(path.join(DIST, 'storage'));

const IS_CHILD = process.argv.includes('--child');

// ── helpers shared by parent and child ────────────────────────────────────────
function makeRng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function canon(value) {
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) if (value[key] !== undefined) out[key] = canon(value[key]);
    return out;
  }
  return value;
}
const canonRows = (rows) => rows.map((row) => canon(JSON.parse(JSON.stringify(row)))).sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
const hashRows = (rows) => crypto.createHash('sha1').update(JSON.stringify(canonRows(rows))).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One random real outbox operation. */
function oneOp(storage, rng) {
  const rows = storage.data.outboxMessages;
  const pick = (list) => list[Math.floor(rng() * list.length)];
  const r = rng();
  if (r < 0.25 || rows.length < 5) {
    storage.enqueueOutboxMessage({ kind: 'text', to: `whatsapp:97250${String(Math.floor(rng() * 40)).padStart(5, '0')}`, text: `m${Math.floor(rng() * 1e9)}`, campaignId: 'c1' });
  } else if (r < 0.40) {
    const queued = rows.filter((x) => x.status === 'queued');
    if (queued.length) storage.markOutboxProcessing(pick(queued).id);
  } else if (r < 0.50) {
    const queued = rows.filter((x) => x.status === 'queued');
    if (queued.length) storage.claimOutboxMessage(pick(queued).id); // the dispatcher's claim (FIFO per recipient)
  } else if (r < 0.64) {
    const processing = rows.filter((x) => x.status === 'processing');
    if (processing.length) { const x = pick(processing); storage.markOutboxSent(x.id, `wamid.${x.id}`); }
  } else if (r < 0.70) {
    const processing = rows.filter((x) => x.status === 'processing');
    if (processing.length) storage.markOutboxRetry(pick(processing).id, 'simulated send error', new Date(Date.now() + 60000).toISOString());
  } else if (r < 0.75) {
    const processing = rows.filter((x) => x.status === 'processing');
    if (processing.length) storage.markOutboxUncertain(pick(processing).id, 'simulated lost response');
  } else if (r < 0.90) {
    const sent = rows.filter((x) => x.providerMessageId);
    if (sent.length) storage.applyMetaStatus({ wamid: pick(sent).providerMessageId, status: pick(['sent', 'delivered', 'read']) });
  } else if (r < 0.94) {
    const sent = rows.filter((x) => x.providerMessageId);
    if (sent.length) storage.recordOutboxDelivery(pick(sent).providerMessageId, pick(['delivered', 'read']));
  } else {
    storage.cancelOutboxForRecipient(pick(rows).to);
  }
}
/** `ops` random operations, then one guaranteed enqueue (so the batch always has something to write). `after(j)` runs after each operation. */
function mutate(storage, rng, ops, after) {
  for (let i = 0; i < ops; i += 1) { oneOp(storage, rng); if (after) after(i); }
  storage.enqueueOutboxMessage({ kind: 'text', to: `whatsapp:97251${String(Math.floor(rng() * 90000)).padStart(5, '0')}`, text: `x${Math.floor(rng() * 1e9)}`, campaignId: 'c1' });
  if (after) after(ops);
}

async function bootStorage(databaseUrl) {
  const backend = await db.createPostgresBackend(databaseUrl);
  const snapshot = await backend.loadSnapshot();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastpg-'));
  const storage = new Storage(path.join(dir, 'storage.json'), { initialData: snapshot ?? emptyStorageData(), backend });
  return { storage, backend, dir };
}

// ── child: write batches until killed ─────────────────────────────────────────
if (IS_CHILD) {
  const { Pool: ChildPool } = require('pg');
  const phase = process.env.FASTPG_PHASE || ''; // 'before' | 'after' | ''
  let currentK = 0;
  const line = (text) => { for (;;) { try { fs.writeSync(1, text + '\n'); return; } catch (err) { if (err.code !== 'EAGAIN') throw err; } } };
  if (phase) {
    const original = ChildPool.prototype.connect;
    ChildPool.prototype.connect = async function patched(...args) {
      const client = await original.apply(this, args);
      if (args.length || client.__fastpgPatched) return client;
      client.__fastpgPatched = true;
      const query = client.query.bind(client);
      client.query = async (sql, ...rest) => {
        if (typeof sql === 'string' && sql.trim().toLowerCase() === 'commit' && currentK > 0) {
          if (phase === 'before') { line(`COMMITTING ${currentK}`); await sleep(150); return query(sql, ...rest); }
          const result = await query(sql, ...rest); line(`COMMITTED ${currentK}`); await sleep(150); return result;
        }
        return query(sql, ...rest);
      };
      return client;
    };
  }
  (async () => {
    const { storage } = await bootStorage(process.env.FASTPG_URL);
    const rng = makeRng(Number(process.env.FASTPG_SEED) || 1);
    mutate(storage, rng, 400);
    line(`PRE 0 ${hashRows(storage.data.outboxMessages)}`);
    await storage.flush();
    line(`ACK 0 ${hashRows(storage.data.outboxMessages)}`);
    for (let k = 1; k < 100000; k += 1) {
      currentK = k;
      mutate(storage, rng, 1 + Math.floor(rng() * 8), (j) => line(`OP ${k} ${j} ${hashRows(storage.data.outboxMessages)}`));
      line(`PRE ${k} ${hashRows(storage.data.outboxMessages)}`);
      await storage.flush();
      line(`ACK ${k} ${hashRows(storage.data.outboxMessages)}`);
    }
  })().catch((err) => { console.error('child failed', err); process.exit(2); });
  return;
}

// ── parent ────────────────────────────────────────────────────────────────────
const baseUrl = process.env.TEST_DATABASE_URL;
if (!baseUrl) { console.error('TEST_DATABASE_URL is not set'); process.exit(1); }
const parsed = new URL(baseUrl);
const effectivePort = parsed.port || '5432'; // an omitted port IS 5432
if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname) || effectivePort === '5432') {
  console.error('Refusing to run: TEST_DATABASE_URL must be a local server and not port 5432 (an omitted port counts as 5432).');
  process.exit(1);
}
const tempName = `flowsbiz_fastpg_${crypto.randomBytes(4).toString('hex')}`;
const tempUrl = (() => { const u = new URL(baseUrl); u.pathname = `/${tempName}`; return u.toString(); })();

const uncaught = [];
process.on('uncaughtException', (err) => { uncaught.push(String(err && err.message || err)); });

// Fault injection at the pg client.
const fault = { queue: [], fired: { rollback: 0, drop: 0, lostack: 0 }, observations: [], checkPool: null };
async function committedHash() { const { rows } = await fault.checkPool.query('select data from outbox_messages'); return hashRows(rows.map((r) => r.data)); }
const originalConnect = Pool.prototype.connect;
Pool.prototype.connect = async function patchedConnect(...args) {
  const client = await originalConnect.apply(this, args);
  if (args.length || client.__fastpgPatched) return client; // pooled clients come back: wrap each one only once
  client.__fastpgPatched = true;
  const query = client.query.bind(client);
  client.query = async (sql, ...rest) => {
    if (typeof sql === 'string' && sql.trim().toLowerCase() === 'commit' && fault.queue.length > 0 && fault.checkPool) {
      const mode = fault.queue.shift(); fault.fired[mode] += 1;
      const pre = await committedHash(); // committed state, not including this transaction
      if (mode === 'rollback') {
        await query('rollback');
        fault.observations.push({ mode, pre, post: await committedHash() });
        throw new Error('injected commit failure');
      }
      if (mode === 'drop') {
        await fault.checkPool.query('select pg_terminate_backend($1)', [client.processID]);
        await sleep(50);
        const post = await committedHash();
        fault.observations.push({ mode, pre, post });
        return query(sql, ...rest); // rejects: the connection is gone
      }
      await query('commit'); // lostack: really committed...
      fault.observations.push({ mode, pre, post: await committedHash() });
      throw new Error('injected: commit succeeded but the answer was lost'); // ...but the writer is told it failed
    }
    return query(sql, ...rest);
  };
  return client;
};

const mismatchLogs = [];
const originalError = console.error;
const originalWarn = console.warn;
console.error = (...a) => { const t = a.map(String).join(' '); if (t.includes('SNAPSHOT_FAST_MISMATCH')) mismatchLogs.push(t); else if (!t.includes('PostgreSQL storage write failed')) originalError(...a); };
console.warn = (...a) => { const t = a.map(String).join(' '); if (!t.includes('POSTGRES_BATCH_SLOW')) originalWarn(...a); };

const results = [];
const ok = (name) => { results.push(name); console.log(`ok   ${name}`); };

async function dbRows(pool) { const { rows } = await pool.query('select data from outbox_messages'); return rows.map((r) => r.data); }
async function assertDbEqualsMemory(pool, storage, label) {
  const live = storage.data.outboxMessages;
  assert.equal(new Set(live.map((r) => r.id)).size, live.length, `${label}: duplicate ids in memory`);
  const stored = await dbRows(pool);
  assert.equal(stored.length, live.length, `${label}: row count db=${stored.length} memory=${live.length}`);
  assert.equal(hashRows(stored), hashRows(live), `${label}: database differs from memory`);
}
async function flushUntilDurable(storage, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { await storage.flush(); return; } catch (err) {
      if (Date.now() > deadline) throw new Error(`never became durable: ${err.message}`);
      await sleep(100);
    }
  }
}

(async () => {
  const admin = new Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`create database "${tempName}"`);
  const keepAlive = setInterval(() => {}, 1000);
  let checkPool;
  const cleanup = [];
  try {
    const first = await bootStorage(tempUrl);
    cleanup.push(first.backend);
    checkPool = new Pool({ connectionString: tempUrl });
    fault.checkPool = checkPool;
    let { storage } = first;
    const rng = makeRng(20261226);

    // ── A. COMMIT failures ─────────────────────────────────────────────────────
    mutate(storage, rng, 600);
    await flushUntilDurable(storage);
    await assertDbEqualsMemory(checkPool, storage, 'A seed');
    ok('A0 seeded 600+ outbox rows (all operation kinds); database equals memory');

    const modes = ['rollback', 'drop', 'lostack'];
    let injected = 0; let failedRounds = 0;
    for (let round = 1; round <= 36; round += 1) {
      const before = hashRows(await dbRows(checkPool));
      mutate(storage, rng, 1 + Math.floor(rng() * 12));
      const wanted = Math.floor(rng() * 4); // 0..3 failures in a row
      const planned = Array.from({ length: wanted }, (_, i) => modes[(round + i + Math.floor(rng() * 3)) % 3]);
      fault.queue.push(...planned); const obsBefore = fault.observations.length;
      if (wanted > 0) {
        let threw = false;
        try { await storage.flush(); } catch { threw = true; }
        assert.equal(threw, true, `round ${round}: flush must surface the injected commit failure`);
        failedRounds += 1;
      }
      await flushUntilDurable(storage);
      injected += wanted;
      assert.equal(fault.queue.length, 0, `round ${round}: injected failures left unused`);
      const seen = fault.observations.slice(obsBefore);
      assert.equal(seen.length, wanted, `round ${round}: expected ${wanted} failure observations, saw ${seen.length}`);
      seen.forEach((o, i) => {
        // The first "commit ok, answer lost" of a round must have changed the database; a later one re-sends the same, already committed batch (idempotent).
        if (o.mode === 'lostack') { if (!seen.slice(0, i).some((e) => e.mode === 'lostack')) assert.notEqual(o.post, o.pre, `round ${round} failure ${i}: a committed batch must be visible in the database`); }
        else assert.equal(o.post, o.pre, `round ${round} failure ${i} (${o.mode}): a failed commit must not change the database`);
      });
      if (wanted > 0 && planned[0] !== 'lostack') assert.equal(seen[0].pre, before, `round ${round}: the first failed attempt must start from the state before the batch`);
      await assertDbEqualsMemory(checkPool, storage, `A round ${round}`);
    }
    for (const m of modes) assert.ok(fault.fired[m] >= 5, `weak run: only ${fault.fired[m]} "${m}" failures injected`);
    assert.equal(db.isOutboxFastDisabledForTests(), false, 'a commit failure must not switch the fast path off');
    assert.equal(mismatchLogs.length, 0, `SNAPSHOT_FAST_MISMATCH logged: ${mismatchLogs[0]}`);
    ok(`A1 36 random rounds, ${injected} injected failures (rollback ${fault.fired.rollback}, connection drop ${fault.fired.drop}, commit-ok-answer-lost ${fault.fired.lostack}), checked after EVERY failure; database equals memory after every recovery`);
    ok('A2 fast path still enabled afterwards, zero SNAPSHOT_FAST_MISMATCH');

    for (let i = 0; i < 6; i += 1) {
      fault.queue.push(modes[i % 3]);
      mutate(storage, rng, 5);
      const pendingFlush = storage.flush().catch(() => 'failed');
      mutate(storage, rng, 5); // a newer change arrives while the failing batch is in flight
      await pendingFlush;
      await flushUntilDurable(storage);
      await assertDbEqualsMemory(checkPool, storage, `A queued-behind ${i}`);
    }
    ok('A3 changes that arrive while a failing batch is in flight are not lost');

    // ── B1. clean restart ─────────────────────────────────────────────────────
    const expectedHash = hashRows(storage.data.outboxMessages);
    await storage.close();
    const second = await bootStorage(tempUrl);
    cleanup.push(second.backend);
    assert.equal(hashRows(second.storage.data.outboxMessages), expectedHash, 'B1: the outbox loaded after restart differs from what was in memory');
    storage = second.storage;
    for (let i = 0; i < 8; i += 1) {
      mutate(storage, rng, 1 + Math.floor(rng() * 10));
      await flushUntilDurable(storage);
      await assertDbEqualsMemory(checkPool, storage, `B1 continue ${i}`);
    }
    await storage.close();
    ok('B1 clean restart: loaded outbox equals the one in memory before; fast-path writes continue correctly from the loaded state');

    // ── B2. hard kill ─────────────────────────────────────────────────────────
    const plans = [
      { acks: 3, marker: null, extraMs: 0, seed: 11 }, { acks: 9, marker: null, extraMs: 7, seed: 12 },
      { acks: 17, marker: null, extraMs: 19, seed: 13 }, { acks: 6, marker: null, extraMs: 29, seed: 15 },
      { acks: 4, marker: 'COMMITTING', extraMs: 20, seed: 21 }, { acks: 8, marker: 'COMMITTING', extraMs: 90, seed: 22 }, { acks: 12, marker: 'COMMITTING', extraMs: 1, seed: 23 },
      { acks: 4, marker: 'COMMITTED', extraMs: 5, seed: 31 }, { acks: 9, marker: 'COMMITTED', extraMs: 60, seed: 32 }, { acks: 13, marker: 'COMMITTED', extraMs: 1, seed: 33 },
    ];
    const tally = { plainAhead: 0, plainSame: 0, beforeAhead: 0, beforeSame: 0, afterAhead: 0, afterSame: 0 };
    for (const [index, plan] of plans.entries()) {
      await checkPool.query('truncate outbox_messages');
      const phase = plan.marker === 'COMMITTING' ? 'before' : plan.marker === 'COMMITTED' ? 'after' : '';
      const child = spawn(process.execPath, [__filename, '--child'], { env: { ...process.env, FASTPG_URL: tempUrl, FASTPG_SEED: String(plan.seed), FASTPG_PHASE: phase }, stdio: ['ignore', 'pipe', 'pipe'] });
      const acks = new Map(); const pres = new Map(); const ops = new Map(); let buffer = ''; let stderr = ''; let killedAt = '';
      child.stderr.on('data', (d) => { stderr += d; });
      const finished = new Promise((resolve) => {
        let done = false;
        const killSoon = (why) => { if (done) return; done = true; killedAt = why; setTimeout(() => child.kill('SIGKILL'), plan.extraMs); };
        child.stdout.on('data', (chunk) => {
          buffer += chunk;
          let nl;
          while ((nl = buffer.indexOf('\n')) >= 0) {
            const parts = buffer.slice(0, nl).trim().split(' '); buffer = buffer.slice(nl + 1);
            if (parts[0] === 'PRE') pres.set(Number(parts[1]), parts[2]);
            else if (parts[0] === 'OP') { const k = Number(parts[1]); if (!ops.has(k)) ops.set(k, new Set()); ops.get(k).add(parts[3]); }
            else if (parts[0] === 'ACK') { acks.set(Number(parts[1]), parts[2]); if (!plan.marker && Number(parts[1]) >= plan.acks) killSoon('ACK'); }
            else if (plan.marker && parts[0] === plan.marker && Number(parts[1]) >= plan.acks) killSoon(parts[0]);
          }
        });
        child.on('close', resolve); // 'close' = the pipes are drained, so no line can still be in flight
      });
      await finished;
      assert.ok(acks.size >= 1 && killedAt, `kill ${index}: child never reached the kill point. stderr: ${stderr.slice(0, 300)}`);
      const lastAck = Math.max(...acks.keys());
      const ackHash = acks.get(lastAck);
      const allowed = new Set([ackHash]);
      for (const h of ops.get(lastAck + 1) ?? []) allowed.add(h);
      if (pres.has(lastAck + 1)) allowed.add(pres.get(lastAck + 1));
      const stored = await dbRows(checkPool);
      const storedHash = hashRows(stored);
      assert.ok(allowed.has(storedHash), `kill ${index} (${plan.marker ?? 'random'}): after SIGKILL the database is neither the last acknowledged state (${lastAck}) nor a whole-operation state of the batch in flight`);
      assert.equal(new Set(stored.map((r) => r.id)).size, stored.length, `kill ${index}: duplicate ids in database`);
      const ahead = storedHash !== ackHash;
      tally[`${plan.marker === 'COMMITTING' ? 'before' : plan.marker === 'COMMITTED' ? 'after' : 'plain'}${ahead ? 'Ahead' : 'Same'}`] += 1;
      const restarted = await bootStorage(tempUrl);
      cleanup.push(restarted.backend);
      assert.equal(hashRows(restarted.storage.data.outboxMessages), storedHash, `kill ${index}: loaded state differs from the database`);
      for (let i = 0; i < 5; i += 1) {
        mutate(restarted.storage, makeRng(900 + index * 10 + i), 1 + i * 2);
        await flushUntilDurable(restarted.storage);
        await assertDbEqualsMemory(checkPool, restarted.storage, `kill ${index} continue ${i}`);
      }
      await restarted.storage.close();
    }
    assert.ok(tally.afterAhead >= 2, `weak run: only ${tally.afterAhead} of the kills "just after a COMMIT" found the commit in the database`);
    assert.equal(tally.afterSame + tally.afterAhead, 3);
    assert.equal(mismatchLogs.length, 0, 'SNAPSHOT_FAST_MISMATCH after restart');
    ok(`B2 ${plans.length} hard kills (SIGKILL): random x4 [ahead ${tally.plainAhead}/same ${tally.plainSame}], just before a COMMIT x3 [ahead ${tally.beforeAhead}/same ${tally.beforeSame}], just after a COMMIT x3 [ahead ${tally.afterAhead}/same ${tally.afterSame}]; the database was always a whole-operation state, restart recovered and kept writing correctly`);

    // ── the fast path really ran ──────────────────────────────────────────────
    const stats = typeof db.getOutboxFastStatsForTests === 'function' ? db.getOutboxFastStatsForTests() : null;
    if (stats) {
      assert.ok(stats.attempts >= 100, `fast path barely exercised: ${JSON.stringify(stats)}`);
      assert.ok(stats.fast / stats.attempts >= 0.7, `the fast path served only ${stats.fast} of ${stats.attempts} outbox batches (the rest fell back to the full copy): ${JSON.stringify(stats)}`);
      if (SHADOW_EVERY_1) assert.equal(stats.shadow, stats.fast, `SHADOW_EVERY=1 must shadow-compare every fast batch: ${JSON.stringify(stats)}`);
      else assert.ok(stats.shadow >= 1 && stats.shadow <= Math.ceil(stats.fast / 50) + 2, `default shadow cadence (every 50th) off: ${JSON.stringify(stats)}`);
      ok(`P fast path really served the batches: ${stats.fast}/${stats.attempts} outbox batches fast (${stats.fallback} fell back), ${stats.shadow} shadow comparisons (${SHADOW_EVERY_1 ? 'every batch' : 'default every 50th'})`);
    } else if (process.env.FASTPG_REQUIRE_COUNTER === '1') {
      throw new Error('this build has no getOutboxFastStatsForTests(): cannot prove the fast path ran (use scripts/test-outbox-fast-pg-suite.js)');
    } else {
      console.log('WARN fast-path usage NOT verified: this build has no counter (run via scripts/test-outbox-fast-pg-suite.js)');
    }

    if (uncaught.length) {
      console.log(`FINDING ${uncaught.length} uncaughtException(s) raised by the connection-drop scenario (a connection killed while checked out and mid-COMMIT): ${[...new Set(uncaught)].join(' | ')}`);
      if (process.env.FASTPG_STRICT_UNCAUGHT === '1') throw new Error('uncaughtException during the connection-drop scenario');
    }
    console.log(`\n${results.length} checks passed (injected failures: ${fault.fired.rollback + fault.fired.drop + fault.fired.lostack}).`);
  } finally {
    clearInterval(keepAlive);
    fault.queue.length = 0; fault.checkPool = null;
    for (const backend of cleanup) { try { await backend.close(); } catch { /* ignore */ } }
    try { await checkPool?.end(); } catch { /* ignore */ }
    try { await admin.query(`drop database if exists "${tempName}" with (force)`); } catch (err) { originalError('could not drop the temporary database', tempName, err.message); }
    await admin.end();
  }
})().then(() => setTimeout(() => process.exit(0), 100)).catch((err) => { originalError(err); setTimeout(() => process.exit(1), 100); });
