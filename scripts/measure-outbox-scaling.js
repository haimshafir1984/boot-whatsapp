'use strict';
/**
 * Does the per-message outbox cost still grow with the size of the history? Runs the per-message operations of a live campaign at
 * several outbox sizes against the ORIGINAL code (git HEAD built in a temp folder) and the current code, with persist() stubbed so only the
 * in-memory work is measured. Flat numbers across sizes = the fix works.
 *   node scripts/measure-outbox-scaling.js [--sizes 5000,20000,40000]
 */
process.env.NODE_ENV = 'test';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const argv = process.argv.slice(2);
const sizes = (argv.includes('--sizes') ? argv[argv.indexOf('--sizes') + 1] : '5000,20000,40000').split(',').map(Number);
const ORIG = process.env.ORIG_DIST || path.join(os.tmpdir(), 'fastpg-orig-src', 'dist');
const impls = { original: require(path.join(ORIG, 'storage')), current: require(path.join(__dirname, '..', 'dist', 'storage')) };

function build(mod, n) {
  const rows = []; let t = Date.now() - n * 1000;
  for (let i = 0; i < n; i += 1) {
    t += 1000;
    rows.push({ id: `h${i}`, kind: 'text', to: `whatsapp:97250${String(i % 3000).padStart(7, '0')}`, text: 't', status: 'sent', attempts: 1,
      createdAt: new Date(t).toISOString(), updatedAt: new Date(t).toISOString(), providerMessageId: `wamid.h${i}`, deliveryStatus: 'delivered' });
  }
  for (let i = 0; i < 25; i += 1) { const r = rows[n - 25 + i]; r.status = i % 3 === 0 ? 'processing' : 'queued'; r.providerMessageId = undefined; r.deliveryStatus = undefined; }
  const st = new mod.Storage(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scale-')), 's.json'), { initialData: { ...mod.emptyStorageData(), outboxMessages: rows } });
  st.persist = () => {};
  return st;
}
function time(fn, n) { fn(); const a = process.hrtime.bigint(); for (let i = 0; i < n; i += 1) fn(i); return Number(process.hrtime.bigint() - a) / 1e6 / n; }

const table = {};
for (const n of sizes) {
  for (const [name, mod] of Object.entries(impls)) {
    const st = build(mod, n);
    let k = 0;
    const per = {
      'enqueue': time(() => st.enqueueOutboxMessage({ kind: 'text', to: `whatsapp:9725${(k += 1) % 5000}`, text: 'x' }), 200),
      'getOutboxMessage (file wait poll)': time(() => st.getOutboxMessage(`h${n - 5}`), 200),
      'getPending': time(() => st.getPendingOutboxMessages(20, new Date()), 100),
      'claim (recent row)': time((i) => { const m = st.enqueueOutboxMessage({ kind: 'text', to: `whatsapp:97299${String(i).padStart(6, '0')}`, text: 'c' }); st.claimOutboxMessage(m.id); }, 100),
      'status webhook, known wamid': time(() => st.applyMetaStatus({ wamid: `wamid.h${n - 30}`, status: 'read' }), 200),
      'status webhook, foreign wamid': time((i) => st.applyMetaStatus({ wamid: `wamid.foreign${i}`, status: 'delivered' }), 200),
      'markSent': time((i) => { const m = st.enqueueOutboxMessage({ kind: 'text', to: `whatsapp:97288${String(i).padStart(6, '0')}`, text: 's' }); st.markOutboxSent(m.id, `wamid.new${n}.${i}`); }, 100),
    };
    table[`${name} @${n}`] = per;
  }
}
const ops = Object.keys(Object.values(table)[0]);
const pad = (s, w) => String(s).padEnd(w);
console.log(pad('ms per operation', 34) + Object.keys(table).map((k) => pad(k, 18)).join(''));
for (const op of ops) console.log(pad(op, 34) + Object.values(table).map((v) => pad(v[op].toFixed(3), 18)).join(''));
setTimeout(() => process.exit(0), 50);
