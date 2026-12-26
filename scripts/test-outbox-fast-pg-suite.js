'use strict';
/**
 * Driver for scripts/test-outbox-fast-pg-failure-restart.js (needs `npm run build` first and TEST_DATABASE_URL, see that file).
 *   node scripts/test-outbox-fast-pg-suite.js [--repeat 10]
 *  1. N runs on the COUNTED build with OUTBOX_SNAPSHOT_SHADOW_EVERY=1  (must all pass; proves the fast path ran and was shadow-compared every batch)
 *  2. 1 run on the COUNTED build with the default shadow cadence (every 50th batch)                (must pass)
 *  3. 1 run on the NEUTRALIZED build (cloneOutboxRowsFast always null = fast path never used)       (must FAIL - otherwise the test proves nothing)
 */
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeVariant } = require('./lib/fastpg-dist-variants');

const root = path.join(__dirname, '..');
const repeatArg = process.argv.indexOf('--repeat');
const repeat = repeatArg >= 0 ? Math.max(1, Number(process.argv[repeatArg + 1]) || 3) : 3;
const counted = makeVariant(root, 'counted');
const neutralized = makeVariant(root, 'neutralized', { neutralize: true });

function run(label, dist, extraEnv) {
  const started = Date.now();
  const res = spawnSync(process.execPath, [path.join(__dirname, 'test-outbox-fast-pg-failure-restart.js')], {
    env: { ...process.env, NODE_PATH: path.join(root, 'node_modules'), FASTPG_DIST: dist, FASTPG_REQUIRE_COUNTER: '1', FASTPG_STRICT_UNCAUGHT: '1', ...extraEnv }, encoding: 'utf8', timeout: 600000,
  });
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  const lines = out.split('\n');
  const summary = lines.find((l) => /checks passed/.test(l)) || '';
  const proof = lines.find((l) => /^ok\s+P /.test(l)) || '';
  const failure = lines.find((l) => /AssertionError|Error:|never became|Refusing/.test(l)) || lines.filter(Boolean).slice(-1)[0] || '';
  const sec = ((Date.now() - started) / 1000).toFixed(0);
  return { label, status: res.status, sec, summary, proof, failure: failure.slice(0, 240), findings: lines.filter((l) => l.startsWith('FINDING')).map((l) => l.slice(0, 260)) };
}

let allGood = true;
const findings = new Set();
for (let i = 1; i <= repeat; i += 1) {
  const r = run(`counted, shadow every batch, run ${i}/${repeat}`, counted, {});
  r.findings.forEach((f) => findings.add(f));
  console.log(`${r.status === 0 ? 'PASS' : 'FAIL'}  ${r.label}  (${r.sec}s)  ${r.status === 0 ? r.summary.trim() : r.failure}`);
  if (i === 1 && r.proof) console.log(`      ${r.proof.trim()}`);
  if (r.status !== 0) allGood = false;
}
{
  const r = run('counted, default shadow cadence (every 50th)', counted, { FASTPG_SHADOW: 'default' });
  r.findings.forEach((f) => findings.add(f));
  console.log(`${r.status === 0 ? 'PASS' : 'FAIL'}  ${r.label}  (${r.sec}s)  ${r.status === 0 ? r.summary.trim() : r.failure}`);
  if (r.proof) console.log(`      ${r.proof.trim()}`);
  if (r.status !== 0) allGood = false;
}
{
  const r = run('NEUTRALIZED fast path (must fail)', neutralized, {});
  const failedAsRequired = r.status !== 0;
  console.log(`${failedAsRequired ? 'PASS' : 'FAIL'}  ${r.label}  (${r.sec}s)  ${failedAsRequired ? 'failed as required: ' + r.failure : 'it PASSED - the test cannot tell whether the fast path runs'}`);
  if (!failedAsRequired) allGood = false;
}
for (const f of findings) console.log(f);
console.log(allGood ? '\nSUITE OK' : '\nSUITE FAILED');
process.exit(allGood ? 0 : 1);
