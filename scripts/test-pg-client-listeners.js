'use strict';
/**
 * pg reuses the same client objects, so anything added per checkout piles up. After hundreds of real writes the number of 'error'
 * listeners on every pooled connection must stay small and constant (it was 3,006 on one connection with a per-checkout listener).
 * Needs TEST_DATABASE_URL (local, not 5432). Creates and drops its own temporary database.
 */
process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client, Pool } = require('pg');
const db = require('../dist/database');
const { Storage, emptyStorageData } = require('../dist/storage');
const baseUrl = process.env.TEST_DATABASE_URL;
const u = baseUrl && new URL(baseUrl);
if (!baseUrl || !['localhost', '127.0.0.1'].includes(u.hostname) || (u.port || '5432') === '5432') { console.error('Needs TEST_DATABASE_URL on a local server, not port 5432.'); process.exit(1); }
const name = `flowsbiz_listeners_${crypto.randomBytes(4).toString('hex')}`;
const url = (() => { const x = new URL(baseUrl); x.pathname = `/${name}`; return x.toString(); })();
const seen = new Set();
const original = Pool.prototype.connect;
const LEAK = process.argv.includes('--leak'); // sabotage: add a listener per checkout (the old guardClient); the test must then FAIL
Pool.prototype.connect = async function (...args) { const c = await original.apply(this, args); if (!args.length) { seen.add(c); if (LEAK) c.on('error', () => {}); } return c; };
(async () => {
  const admin = new Client({ connectionString: baseUrl }); await admin.connect(); await admin.query(`create database "${name}"`);
  let backend;
  try {
    backend = await db.createPostgresBackend(url);
    const st = new Storage(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lst-')), 's.json'), { initialData: emptyStorageData(), backend });
    for (let i = 0; i < 600; i += 1) { st.enqueueOutboxMessage({ kind: 'text', to: `whatsapp:9725${i}`, text: 'x' }); await st.flush(); }
    assert.ok(seen.size >= 1, 'no pooled connection observed');
    const counts = [...seen].map((c) => c.listenerCount('error'));
    // our own listener must exist while the connection is idle (without it a dropped connection kills the process): pg's pool adds one, we add one
    assert.ok(Math.min(...counts) >= 2, `no crash guard on a pooled connection: error listeners = ${counts.join(',')}`);
    assert.ok(Math.max(...counts) <= 3, `error listeners pile up on a pooled connection: ${counts.join(',')}`);
    console.log(`ok   600 writes over ${seen.size} pooled connection(s): error listeners per connection = ${counts.join(',')} (constant, not growing)`);
  } finally {
    try { await backend?.close(); } catch { /* ignore */ }
    await admin.query(`drop database if exists "${name}" with (force)`).catch(() => {}); await admin.end();
  }
})().then(() => setTimeout(() => process.exit(0), 50)).catch((e) => { console.error(e.message); setTimeout(() => process.exit(1), 50); });
