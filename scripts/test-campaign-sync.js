'use strict';
/**
 * "Apply to the other campaigns" (src/campaignSync.ts + POST /api/campaigns/:id/apply-to-others).
 * The conversation of one link is copied onto the others in the chosen sections; name, trigger phrase, suffix, active flag and the
 * sections that were not chosen of every target stay exactly as they were.
 */
process.env.NODE_ENV = 'test';
process.env.PORT = String(41000 + Math.floor(Math.random() * 3000));
process.env.CLIENT_ACCESS_TOKEN = 'campaign-sync-test-token';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sync = require('../dist/campaignSync');
const { Storage } = require('../dist/storage');
const { startAdminServer } = require('../dist/adminServer');

const results = [];
const ok = (name) => { results.push(name); console.log('ok   ' + name); };

// ── pure ──────────────────────────────────────────────────────────────────────
{
  const ids = new Set(sync.CAMPAIGN_SYNC_SECTION_IDS);
  assert.ok(ids.has('flow') && ids.has('completion') && ids.has('contactCard'));
  assert.deepEqual(sync.parseCampaignSyncSections(['flow', 'flow', 'nope', 7, 'completion']), ['flow', 'completion']);
  assert.deepEqual(sync.parseCampaignSyncSections('flow'), []);
  // a field belongs to one section only
  const seen = new Map();
  for (const [section, def] of Object.entries(sync.CAMPAIGN_SYNC_SECTIONS)) for (const f of def.fields) { assert.ok(!seen.has(f), `${f} in two sections`); seen.set(f, section); }
  const merged = sync.mergeSyncSections({ replyText: 'old', askNameText: 'keep', followupMessages: ['x'] }, { replyText: 'new' }, ['completion']);
  assert.equal(merged.replyText, 'new');
  assert.equal(merged.askNameText, 'keep');
  assert.equal(merged.followupMessages, undefined, 'a field the source lacks is dropped so the target mirrors the source');
  ok('sections: parsing, no field in two sections, merge mirrors the source only in the chosen sections');
}

const msg = (id, text, nextStepId) => ({ id, kind: 'message', text, ...(nextStepId ? { nextStepId } : {}) });

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'campaign-sync-'));
  let server;
  try {
    const storage = new Storage(path.join(dir, 'storage.json'));
    server = startAdminServer(storage);
    await new Promise((r) => setTimeout(r, 200));
    const base = `http://127.0.0.1:${process.env.PORT}`;
    const login = await fetch(`${base}/auth/client/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accessCode: process.env.CLIENT_ACCESS_TOKEN }) });
    assert.equal(login.status, 200);
    const cookie = String(login.headers.get('set-cookie') || '').split(';')[0];
    const call = async (method, url, body) => {
      const r = await fetch(base + url, { method, headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const create = async (name, trigger, conversation) => {
      const r = await call('POST', '/api/campaigns', { name, triggerType: 1, triggerPhrase: trigger, contactNameSuffix: ' - (' + name + ')', conversation });
      assert.equal(r.status, 200, 'create ' + name + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
      return r.body.id;
    };
    const get = (id) => storage.getCampaigns().find((c) => c.id === id);
    const conv = (id) => storage.getCampaignConversationSettings(get(id));

    const main = await create('A - ראשי', 'טריגר א', { replyText: 'ברוכה הבאה חדשה', askNameText: 'מה שמך?', followupMessages: ['המשך 1'], decisionFlow: [msg('s1', 'שלב חדש 1', 's2'), msg('s2', 'שלב חדש 2')] });
    const b = await create('B - ברכי', 'טריגר ב', { replyText: 'ישן ב', askNameText: 'שם ב?', followupMessages: [], decisionFlow: [msg('x1', 'ישן')] });
    const c = await create('C - נאוה', 'טריגר ג', { replyText: 'ישן ג', askNameText: 'שם ג?', followupMessages: ['ישן'], decisionFlow: [msg('y1', 'ישן')] });
    // identity as stored before
    const identity = (id) => { const x = get(id); return JSON.stringify({ name: x.name, trigger: x.triggerPhrase, type: x.triggerType, suffix: x.suffix, active: x.active, startAt: x.startAt, endAt: x.endAt }); };
    const identityBefore = { b: identity(b), c: identity(c) };
    const askNameBefore = { b: conv(b).askNameText, c: conv(c).askNameText };

    // 1 - validation
    assert.equal((await call('POST', `/api/campaigns/${main}/apply-to-others`, { sections: [] })).status, 400);
    assert.equal((await call('POST', `/api/campaigns/${main}/apply-to-others`, { sections: ['nope'] })).status, 400);
    assert.equal((await call('POST', `/api/campaigns/missing/apply-to-others`, { sections: ['flow'] })).status, 404);
    ok('no sections / unknown section -> 400, unknown campaign -> 404');

    // 2 - dry run changes nothing and reports the plan
    const dry = await call('POST', `/api/campaigns/${main}/apply-to-others`, { sections: ['flow', 'completion'], dryRun: true });
    assert.equal(dry.status, 200);
    assert.equal(dry.body.dryRun, true);
    assert.equal(dry.body.targets.length, 2);
    for (const t of dry.body.targets) assert.deepEqual(t.changedSections.sort(), ['completion', 'flow']);
    assert.equal(conv(b).replyText, 'ישן ב');
    assert.equal(conv(c).decisionFlow[0].id, 'y1');
    ok('dry run reports both targets as changed and writes nothing');

    // 3 - apply flow + completion to everyone
    const applied = await call('POST', `/api/campaigns/${main}/apply-to-others`, { sections: ['flow', 'completion'] });
    assert.equal(applied.status, 200);
    assert.equal(applied.body.updated, 2);
    assert.equal(applied.body.unchanged, 0);
    for (const id of [b, c]) {
      assert.equal(conv(id).replyText, 'ברוכה הבאה חדשה');
      assert.deepEqual(conv(id).followupMessages, ['המשך 1']);
      assert.deepEqual(conv(id).decisionFlow.map((s) => [s.id, s.text]), [['s1', 'שלב חדש 1'], ['s2', 'שלב חדש 2']]);
    }
    assert.equal(identity(b), identityBefore.b);
    assert.equal(identity(c), identityBefore.c);
    ok('flow + completion copied to every target; name, trigger, suffix, active and dates untouched');

    // 4 - a section that was not chosen is not touched
    assert.equal(conv(b).askNameText, askNameBefore.b);
    assert.equal(conv(c).askNameText, askNameBefore.c);
    ok('a section that was not chosen (ask-name text) keeps each target\'s own value');

    // 5 - applying again is a no-op: nothing is rewritten
    const again = await call('POST', `/api/campaigns/${main}/apply-to-others`, { sections: ['flow', 'completion'] });
    assert.equal(again.body.updated, 0);
    assert.equal(again.body.unchanged, 2);
    ok('a second apply changes nothing (so nothing is rewritten and no button revision moves)');

    // 6 - only the chosen targets
    await call('PUT', `/api/campaigns/${main}`, { conversation: { ...conv(main), askNameText: 'שם חדש לכולם?' } });
    const onlyB = await call('POST', `/api/campaigns/${main}/apply-to-others`, { sections: ['name'], targetIds: [b] });
    assert.equal(onlyB.status, 200);
    assert.deepEqual(onlyB.body.targets.map((t) => t.id), [b]);
    assert.equal(conv(b).askNameText, 'שם חדש לכולם?');
    assert.equal(conv(c).askNameText, askNameBefore.c);
    ok('targetIds limits the change to the selected campaigns');

    // 7 - the source itself is never a target and keeps its own settings
    assert.equal(applied.body.targets.some((t) => t.id === main), false);
    assert.equal(conv(main).replyText, 'ברוכה הבאה חדשה');
    ok('the source campaign is not a target');

    // 8 - a read-only dashboard cannot use it (requireWritableClient) is covered by the shared middleware; unauthenticated is refused
    const anon = await fetch(`${base}/api/campaigns/${main}/apply-to-others`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sections: ['flow'] }), redirect: 'manual' });
    assert.notEqual(anon.status, 200);
    ok('not available without a session');
  } finally {
    if (server && server.close) server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${results.length}/${results.length} passed`);
  setTimeout(() => process.exit(process.exitCode || 0), 100);
})().catch((err) => { console.error(err); process.exitCode = 1; setTimeout(() => process.exit(1), 100); });
