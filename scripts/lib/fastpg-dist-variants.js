'use strict';
/**
 * Builds throw-away copies of dist/ for scripts/test-outbox-fast-pg-failure-restart.js, WITHOUT touching src or dist:
 *   counted     - dist + counters in cloneSnapshotForTablesPlanned (attempts / fast / fallback / shadow) and an exported
 *                 getOutboxFastStatsForTests(). Same behaviour, so the test can PROVE the fast path really ran.
 *   neutralized - counted + cloneOutboxRowsFast() always returns null (the fast path can never be used). The suite must FAIL on it.
 * The counters are exactly what we would add to src/database.ts if the owner approves (see docs/outbox-fast-pg-failure-restart-tests-2026-12-26.md).
 * Copies live in the OS temp folder; run them with NODE_PATH=<repo>/node_modules so require('pg') etc. resolve.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function replaceOnce(text, from, to, label) {
  const first = text.indexOf(from);
  if (first < 0 || text.indexOf(from, first + 1) >= 0) throw new Error(`variant patch: "${label}" must match exactly once (dist changed? rebuild or update the patch)`);
  return text.replace(from, () => to);
}

function makeVariant(repoRoot, name, { neutralize = false } = {}) {
  const dest = path.join(os.tmpdir(), `fastpg-dist-${name}`);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(path.join(repoRoot, 'dist'), dest, { recursive: true });
  const file = path.join(dest, 'database.js');
  let js = fs.readFileSync(file, 'utf8');
  js = replaceOnce(js, 'const fast = cloneOutboxRowsFast(rows, oldRows, tracked);',
    'const fast = cloneOutboxRowsFast(rows, oldRows, tracked);\n            __fastStats.attempts += 1; if (fast) __fastStats.fast += 1; else __fastStats.fallback += 1;', 'fast call');
  js = replaceOnce(js, 'if (outboxShadowDue()) {', 'if (outboxShadowDue()) {\n                    __fastStats.shadow += 1;', 'shadow due');
  if (neutralize) js = replaceOnce(js, 'function cloneOutboxRowsFast(live, oldRows, tracked) {', 'function cloneOutboxRowsFast(live, oldRows, tracked) {\n    return null; // neutralized variant', 'fast fn');
  js += '\nvar __fastStats = { attempts: 0, fast: 0, fallback: 0, shadow: 0 };\nexports.getOutboxFastStatsForTests = () => ({ ...__fastStats });\n';
  fs.writeFileSync(file, js);
  return dest;
}

module.exports = { makeVariant };
