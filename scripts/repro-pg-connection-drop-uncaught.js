'use strict';
/**
 * Repro (NOT a fix): what happens to the process when PostgreSQL drops a connection of the storage pool?
 * Runs with OUTBOX_SNAPSHOT_FAST unset (flag OFF), so it shows the problem has nothing to do with the flag.
 *   idle   - an idle pooled connection is terminated (pg_terminate_backend), e.g. a PostgreSQL/network reset between two writes
 *   commit - the connection that is in the middle of a write transaction is terminated
 * For each scenario a child process (no uncaughtException handler, like src/index.ts, which only handles unhandledRejection) is observed:
 * does it survive, or does it exit with an uncaught error?
 * Needs TEST_DATABASE_URL (local, not port 5432). Creates and drops its own temporary database.
 */
process.env.NODE_ENV = 'test';
delete process.env.OUTBOX_SNAPSHOT_FAST;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Client } = require('pg');
const DIST = process.env.FASTPG_DIST ? path.resolve(process.env.FASTPG_DIST) : path.join(__dirname, '..', 'dist');

if (process.argv.includes('--child')) {
  const db = require(path.join(DIST, 'database'));
  const { Storage, emptyStorageData } = require(path.join(DIST, 'storage'));
  const mode = process.argv[process.argv.indexOf('--child') + 1];
  (async () => {
    const backend = await db.createPostgresBackend(process.env.REPRO_URL);
    const snapshot = await backend.loadSnapshot();
    const storage = new Storage(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'repro-')), 's.json'), { initialData: snapshot ?? emptyStorageData(), backend });
    const put = () => storage.enqueueOutboxMessage({ kind: 'text', to: `whatsapp:9725${Math.floor(Math.random() * 1e8)}`, text: 'x', campaignId: 'c' });
    put(); await storage.flush();
    fs.writeSync(1, 'READY\n');
    if (mode === 'idle') { setInterval(() => {}, 1000); return; }
    for (;;) { put(); try { await storage.flush(); } catch { await new Promise((r) => setTimeout(r, 50)); } }
  })().catch((e) => { console.error('child setup failed', e); process.exit(2); });
  return;
}

const baseUrl = process.env.TEST_DATABASE_URL;
const parsed = baseUrl && new URL(baseUrl);
if (!baseUrl || !['localhost', '127.0.0.1'].includes(parsed.hostname) || (parsed.port || '5432') === '5432') { console.error('Needs TEST_DATABASE_URL on a local server, not port 5432.'); process.exit(1); }
const name = `flowsbiz_repro_${crypto.randomBytes(4).toString('hex')}`;
const url = (() => { const u = new URL(baseUrl); u.pathname = `/${name}`; return u.toString(); })();

async function scenario(admin, mode) {
  const child = spawn(process.execPath, [__filename, '--child', mode], { env: { ...process.env, REPRO_URL: url }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  for (let i = 0; i < 100 && !out.includes('READY'); i += 1) await new Promise((r) => setTimeout(r, 100));
  if (!out.includes('READY')) { child.kill(); return { mode, result: `child never became ready: ${err.slice(0, 200)}` }; }
  await new Promise((r) => setTimeout(r, mode === 'commit' ? 300 : 200));
  const killed = await admin.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()', [name]);
  const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('alive'), 6000))]);
  if (code === 'alive') { child.kill('SIGKILL'); return { mode, terminated: killed.rowCount, result: 'process SURVIVED' }; }
  const firstLine = (err.split('\n').find((l) => /Error|terminat|Connection/.test(l)) || err.split('\n')[0] || '').slice(0, 200);
  return { mode, terminated: killed.rowCount, result: `process DIED (exit code ${code}): ${firstLine}` };
}

(async () => {
  const admin = new Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`create database "${name}"`);
  try {
    const control = new Client({ connectionString: baseUrl }); await control.connect();
    for (const mode of ['idle', 'commit']) {
      const r = await scenario(control, mode);
      console.log(`${mode.padEnd(7)} terminated ${r.terminated ?? '-'} connection(s) -> ${r.result}`);
    }
    await control.end();
  } finally {
    await admin.query(`drop database if exists "${name}" with (force)`).catch(() => {});
    await admin.end();
  }
})().catch((e) => { console.error(e); process.exit(1); });
