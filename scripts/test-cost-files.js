'use strict';
/**
 * Cost "files" (message-cost report): the owner closes a client's running count ("create a new file") and counting restarts, nothing is deleted.
 *  - pure: costFilePeriods / normalizeCostCheckpoints
 *  - real admin server + a fake client: POST /owner/api/clients/:id/cost-file, GET /owner/api/usage?files=current, ?clientId=&from=&to=
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-files-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  WHATSAPP_PROVIDER: 'META_CLOUD_API',
  STORAGE_PATH: path.join(root, 'storage.json'),
  OWNER_STORAGE_PATH: path.join(root, 'owner.json'),
  CONVERSATION_STATE_PATH: path.join(root, 'state.json'),
  OWNER_ACCESS_TOKEN: 'cost-files-owner',
  CLIENT_ACCESS_TOKEN: 'cost-files-client',
  BOT_REPLY_DELAY_MS: '0',
});

const U = require('../dist/messageUsage');
const results = [];
const ok = (name) => { results.push(name); console.log('ok   ' + name); };

// ── pure ──────────────────────────────────────────────────────────────────────
{
  const none = U.costFilePeriods(undefined);
  assert.equal(none.length, 1);
  assert.deepEqual(none[0], { index: 1, fromIso: null, toIso: null, current: true });
  ok('no checkpoint: one open file that covers everything');

  const two = U.costFilePeriods(['2026-12-10T10:00:00Z', '2026-12-01T08:00:00Z', 'garbage', '2026-12-10T10:00:00Z']);
  assert.equal(two.length, 3);
  assert.deepEqual(two.map((p) => [p.index, p.fromIso, p.toIso, p.current]), [
    [1, null, '2026-12-01T08:00:00.000Z', false],
    [2, '2026-12-01T08:00:00.000Z', '2026-12-10T10:00:00.000Z', false],
    [3, '2026-12-10T10:00:00.000Z', null, true],
  ]);
  ok('checkpoints are sorted, de-duplicated, invalid ones dropped; files are contiguous');
}

const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

(async () => {
  // fake client: records the from/to it is asked for and answers with a fixed count
  const asked = [];
  const clientServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/owner-api/message-usage') {
      asked.push({ from: url.searchParams.get('from'), to: url.searchParams.get('to') });
      return json(res, 200, { provider: 'META_CLOUD_API', usage: { fromMs: null, toMs: null, rowsConsidered: 1, byDay: [], campaigns: [], totals: { delivered: 10, deliveredTemplate: 0, deliveredService: 10, sentOnly: 0, failed: 0, participants: 2 } } });
    }
    return json(res, 404, {});
  });
  await new Promise((r) => clientServer.listen(0, '127.0.0.1', r));
  const clientUrl = `http://127.0.0.1:${clientServer.address().port}`;

  const record = (id) => ({
    id, name: 'client ' + id, accessCode: id, ownerAccessToken: id + '-owner-token', plan: 'self_service', readonlyDashboard: false,
    maxCampaigns: 7, whatsappProvider: 'META_CLOUD_API', managementUrl: clientUrl, provisioningStatus: 'ready', createdAt: '2026-01-01T00:00:00.000Z',
  });
  fs.writeFileSync(process.env.OWNER_STORAGE_PATH, JSON.stringify([record('a'), record('b')], null, 2));

  const { Storage } = require('../dist/storage');
  const { config } = require('../dist/config');
  config.OWNER_STORAGE_PATH = process.env.OWNER_STORAGE_PATH;
  config.ADMIN_PORT = 0;
  const admin = require('../dist/adminServer').startAdminServer(new Storage(path.join(root, 'storage.json')));
  if (!admin.listening) await new Promise((r) => admin.once('listening', r));
  const base = `http://127.0.0.1:${admin.address().port}`;

  try {
    const login = await fetch(`${base}/auth/owner/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accessCode: 'cost-files-owner' }) });
    assert.equal(login.status, 200);
    const cookie = String(login.headers.get('set-cookie') || '').split(';')[0];
    const get = (p) => fetch(base + p, { headers: { cookie } }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const post = (p) => fetch(base + p, { method: 'POST', headers: { cookie } }).then(async (r) => ({ status: r.status, body: await r.json() }));

    // 1 - needs the owner session
    assert.equal((await fetch(`${base}/owner/api/clients/a/cost-file`, { method: 'POST', redirect: 'manual' })).status === 200, false);
    ok('creating a file requires the owner session');

    // 2 - a plain range query is unchanged and every client reports one open file
    let r = await get('/owner/api/usage');
    assert.equal(r.status, 200);
    assert.equal(r.body.mode, 'range');
    assert.deepEqual(r.body.clients.map((c) => c.files.length), [1, 1]);
    assert.deepEqual(asked.splice(0), [{ from: null, to: null }, { from: null, to: null }]);
    ok('range mode unchanged; each client has a single open file');

    // 3 - create a file for client a only
    const created = await post('/owner/api/clients/a/cost-file');
    assert.equal(created.status, 200);
    assert.equal(created.body.files.length, 2);
    const mark = created.body.files[1].fromIso;
    assert.ok(Date.parse(mark) > Date.now() - 5000);
    assert.equal(created.body.files[0].toIso, mark);
    const persisted = JSON.parse(fs.readFileSync(process.env.OWNER_STORAGE_PATH, 'utf8'));
    assert.deepEqual(persisted.find((c) => c.id === 'a').costCheckpoints, [mark]);
    assert.equal(persisted.find((c) => c.id === 'b').costCheckpoints, undefined);
    ok('a new file records "now" for that client only and is persisted');

    // 4 - double click is refused and creates nothing
    const again = await post('/owner/api/clients/a/cost-file');
    assert.equal(again.status, 409);
    assert.equal(JSON.parse(fs.readFileSync(process.env.OWNER_STORAGE_PATH, 'utf8')).find((c) => c.id === 'a').costCheckpoints.length, 1);
    assert.equal((await post('/owner/api/clients/nope/cost-file')).status, 404);
    ok('a second press within a minute is refused (409); unknown client is 404');

    // 5 - current-file mode: a counts from its checkpoint, b from the start
    r = await get('/owner/api/usage?files=current');
    assert.equal(r.status, 200);
    assert.equal(r.body.mode, 'currentFile');
    const byName = Object.fromEntries(asked.splice(0).map((q, i) => [i, q]));
    const froms = Object.values(byName).map((q) => q.from).sort((x, y) => String(x).localeCompare(String(y)));
    assert.deepEqual(froms.filter(Boolean), [mark]);
    assert.equal(froms.filter((f) => f === null).length, 1);
    const clientA = r.body.clients.find((c) => c.clientId === 'a');
    assert.equal(clientA.files.length, 2);
    assert.equal(clientA.files[1].current, true);
    ok('files=current: each client is counted from its own latest checkpoint');

    // 6 - opening an earlier file of one client
    r = await get(`/owner/api/usage?clientId=a&from=${encodeURIComponent('2026-01-01T00:00:00.000Z')}&to=${encodeURIComponent(mark)}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.clients.length, 1);
    assert.equal(r.body.clients[0].clientId, 'a');
    assert.deepEqual(asked.splice(0), [{ from: '2026-01-01T00:00:00.000Z', to: mark }]);
    ok('clientId + from/to shows just that client for an earlier file');
  } finally {
    admin.closeAllConnections();
    await new Promise((r) => admin.close(r));
    await new Promise((r) => clientServer.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log(`\n${results.length}/${results.length} passed`);
  process.exit(0);
})().catch((err) => { console.log('FAIL\n' + (err && err.stack || err)); process.exit(1); });
