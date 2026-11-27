const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { load } = require('./harness.cjs');
const { setup, refs } = require('./fixture.cjs');
function deferred() { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve }; }
function request(url, method = 'GET') { return new Promise((resolve, reject) => { const req = http.request(url, { method, agent: false }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); req.on('error', reject); req.end(); }); }
async function authFixture(identity = { user: { emailAddress: 'user@example.test' } }) {
  const opened = deferred(), requests = [];
  const oldWindow = global.window;
  global.window = { open: url => opened.resolve(new URL(url)) };
  const auth = load('src/auth.ts', { obsidian: { requestUrl: async options => {
    requests.push(options);
    return { json: options.url.includes('/about') ? identity : { access_token: 'access', refresh_token: 'refresh', expires_in: 3600 } };
  } } });
  return { auth, opened, requests, restore: () => { global.window = oldWindow; } };
}
test('state and S256 bind callback and token exchange; invalid requests leave attempt active', async () => {
  const f = await authFixture(); try {
    const flow = f.auth.startAuthFlow('client', 'secret'); const url = await f.opened.promise;
    assert.equal(url.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.readonly');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    const state = url.searchParams.get('state'), redirect = url.searchParams.get('redirect_uri');
    assert.match(state, /^[\w-]{43,}$/); assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/);
    for (const [path, method] of [['/wrong?state='+state+'&code=x','GET'], ['/oauth2callback?code=x','GET'], ['/oauth2callback?state=wrong&code=x','GET'], ['/oauth2callback?state='+state+'&code=x','POST'], ['/oauth2callback?state='+state+'&state='+state+'&code=x','GET']]) {
      assert.equal(await request(new URL(path, redirect), method), 400);
    }
    assert.equal(await request(redirect+'?state='+state+'&code=valid'), 200);
    const result = await flow; assert.equal(result.email, 'user@example.test');
    const body = new URLSearchParams(f.requests[0].body), verifier = body.get('code_verifier');
    assert.match(verifier, /^[\w-]{43,}$/); assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), url.searchParams.get('code_challenge'));
    assert.equal(body.get('redirect_uri'), redirect); assert.equal(body.get('code'), 'valid');
    await assert.rejects(request(redirect));
  } finally { f.restore(); }
});
test('matching denial and cancellation close listener with sanitized feedback', async () => {
  for (const deny of [true, false]) {
    const f = await authFixture(); try {
      const controller = new AbortController(), flow = f.auth.startAuthFlow('id','secret',controller.signal); flow.catch(() => {}); const url = await f.opened.promise;
      const redirect = url.searchParams.get('redirect_uri');
      if (deny) await request(redirect+'?state='+url.searchParams.get('state')+'&error=private-provider-value'); else controller.abort();
      await assert.rejects(flow, error => /denied|canceled/.test(error.message) && !error.message.includes('private-provider-value'));
      await assert.rejects(request(redirect)); assert.equal(f.requests.length, 0);
    } finally { f.restore(); }
  }
});
test('missing account identity cannot complete connection', async () => {
  const f = await authFixture({ user: {} }); try {
    const flow = f.auth.startAuthFlow('id','secret'); flow.catch(() => {}); const url = await f.opened.promise;
    await request(url.searchParams.get('redirect_uri')+'?state='+url.searchParams.get('state')+'&code=valid');
    await assert.rejects(flow, /identity/);
  } finally { f.restore(); }
});
test('concurrent Connect shares an attempt and disconnect wins at every async boundary', async () => {
  for (const boundary of ['read', 'token', 'about', 'edit', 'readback', 'save']) {
    const f = setup(), reached = deferred(), release = deferred(); let reads = 0, held = false;
    f.hook = async event => {
      if (event.type === 'op' && event.command === 'get') reads++;
      const match = boundary === 'read' && event.type === 'op' && event.command === 'get' && reads === 1 ||
        boundary === 'token' && event.type === 'request' && event.options.url.includes('/token') ||
        boundary === 'about' && event.type === 'request' && event.options.url.includes('/about') ||
        boundary === 'edit' && event.type === 'op' && event.command === 'edit' ||
        boundary === 'readback' && event.type === 'op' && event.command === 'get' && reads === 3 ||
        boundary === 'save' && event.type === 'save';
      if (!held && match) { held = true; reached.resolve(); await release.promise; }
    };
    try {
      await f.plugin.loadSettings(); const one = f.plugin.startDriveAuthFlow(), two = f.plugin.startDriveAuthFlow();
      await reached.promise; const disconnect = f.plugin.disconnect(); release.resolve(); await Promise.all([one, two, disconnect]);
      assert.equal(f.plugin.isConnected, false, boundary); assert.equal(f.plugin.saved.connected, false, boundary);
      assert.equal(f.item.fields.some(x => x.label === 'refresh_token'), false, boundary);
      assert.ok(!f.notices.some(x => x.startsWith('Connected as')), boundary);
      assert.ok(f.requests.filter(x => x.url.includes('/about')).length <= 1);
    } finally { release.resolve(); f.restore(); }
  }
});
test('shared Drive and folder listing preserve pagination and query options', async () => {
  const requests = [];
  const api = load('src/driveApi.ts', { obsidian: { requestUrl: async options => {
    requests.push(new URL(options.url)); const u = requests.at(-1);
    if (u.pathname.endsWith('/drives')) return { json: u.searchParams.has('pageToken') ? { drives: [{ id:'two', name:'Two' }] } : { drives: [{id:'one', name:'One'}], nextPageToken:'next' } };
    return { json: u.searchParams.has('pageToken') ? { files: [{id:'child2', name:'Second'}] } : { files: [{id:'child', name:'First', parents:['root']}], nextPageToken:'next' } };
  } } });
  assert.deepEqual((await api.listSharedDrives('access')).map(x=>x.id), ['one','two']);
  assert.equal((await api.listFolders('access','root','one')).length, 2);
  assert.equal(requests[2].searchParams.get('supportsAllDrives'), 'true'); assert.equal(requests[2].searchParams.get('corpora'), 'drive');
  await api.searchFoldersByName('access','folder','one'); assert.equal(requests.at(-1).searchParams.get('driveId'), 'one');
});

test('timeout and listener errors settle and clean up', async () => {
  const { EventEmitter } = require('node:events');
  for (const failure of ['timeout', 'error', 'throw']) {
    let timeout, cleared = false, closed = false;
    const oldSet = global.setTimeout, oldClear = global.clearTimeout;
    global.setTimeout = fn => { timeout = fn; return 1; }; global.clearTimeout = () => { cleared = true; };
    const server = new EventEmitter(); server.close = () => { closed = true; };
    server.listen = () => { if (failure === 'throw') throw new Error('private'); };
    const auth = load('src/auth.ts', { obsidian: {}, http: { createServer: () => server } });
    try {
      const flow = auth.startAuthFlow('id', 'secret'); flow.catch(() => {});
      if (failure === 'timeout') timeout(); else if (failure === 'error') server.emit('error', new Error('private'));
      await assert.rejects(flow, failure === 'timeout' ? /timeout/ : /listener/);
      assert.equal(cleared, true); assert.equal(closed, true);
    } finally { global.setTimeout = oldSet; global.clearTimeout = oldClear; }
  }
});

test('unload fences pending Connect and restores an owned candidate after an edit', async () => {
  for (const boundary of ['token', 'edit', 'readback', 'save']) {
    const f = setup(), reached = deferred(), release = deferred(); let reads = 0, held = false;
    f.hook = async event => {
      if (event.type === 'op' && event.command === 'get') reads++;
      const match = boundary === 'token' && event.type === 'request' && event.options.url.includes('/token') ||
        boundary === 'edit' && event.type === 'op' && event.command === 'edit' ||
        boundary === 'readback' && event.type === 'op' && event.command === 'get' && reads === 3 ||
        boundary === 'save' && event.type === 'save';
      if (!held && match) { held = true; reached.resolve(); await release.promise; }
    };
    try {
      await f.plugin.loadSettings(); const connect = f.plugin.startDriveAuthFlow(); await reached.promise;
      f.plugin.onunload(); release.resolve(); await connect;
      assert.equal(f.plugin.isConnected, false, boundary); assert.notEqual(f.plugin.saved?.connected, true, boundary);
      assert.equal(f.item.fields.find(x => x.label === 'refresh_token')?.value, 'stored-sentinel', boundary);
      assert.ok(!f.notices.some(x => x.startsWith('Connected as')));
    } finally { release.resolve(); f.restore(); }
  }
});
test('replacement refresh is fenced during a pending write and disconnect removes it', async () => {
  const f = setup(), reached = deferred(), release = deferred(); let held = false;
  try {
    f.plugin.data = { ...refs, connected: true, roots: [] }; await f.plugin.loadSettings(); await f.plugin.loadCredentialSession();
    f.rotate = 'rotated-sentinel'; f.hook = async event => { if (!held && event.type === 'op' && event.command === 'edit') { held = true; reached.resolve(); await release.promise; } };
    f.plugin.tokenExpiry = 1; // startup now validates and caches an access token
    const renewal = f.plugin.getAccessToken(); renewal.catch(() => {}); await reached.promise;
    const disconnect = f.plugin.disconnect(); release.resolve(); await assert.rejects(renewal, /Session ended/); await disconnect;
    assert.equal(f.plugin.isConnected, false); assert.equal(f.item.fields.some(x => x.label === 'refresh_token'), false);
  } finally { release.resolve(); f.restore(); }
});
test('elapsed expirations renew in memory while 1Password is unavailable, and coalesce callers', async () => {
  const f = setup(), originalNow = Date.now; let now = 1000000;
  try {
    Date.now = () => now;
    f.plugin.data = { ...refs, connected: true, roots: [] }; await f.plugin.loadSettings(); await f.plugin.loadCredentialSession();
    const initialCalls = f.calls.length; f.locked = true;
    now += 3600001; // startup validation already obtained an access token
    for (let i = 0; i < 3; i++) {
      const before = f.requests.length;
      const results = await Promise.all([f.plugin.getAccessToken(), f.plugin.getAccessToken()]);
      assert.deepEqual(results, ['access-sentinel', 'access-sentinel']);
      assert.equal(f.requests.length, before + 1); now += 3600001;
    }
    assert.equal(f.calls.length, initialCalls);
  } finally { Date.now = originalNow; f.restore(); }
});
test('root picker lists personal and Shared Drives and saves selected folder metadata', async () => {
  let current, saved = 0, crawled = 0;
  class SuggestModal { constructor() { current = this; } setPlaceholder() {} open() {} close() {} }
  const obsidian = { SuggestModal, Notice: class {}, debounce: fn => fn,
    requestUrl: async options => ({ json: options.url.includes('/drives?') ? { drives: [{ id: 'shared', name: 'Team' }] } : { files: [{ id: 'folder', name: 'Folder', parents: ['parent'] }] } }) };
  const { DriveSelectModal } = load('src/rootPickerModal.ts', { obsidian });
  const plugin = { app: {}, getAccessToken: async () => 'access', settings: { roots: [] }, saveSettings: async () => { saved++; }, refreshFolderCache: async () => { crawled++; } };
  let done = 0; const modal = new DriveSelectModal(plugin, () => done++);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(modal.getSuggestions('').map(x => x.name), ['My Drive', 'Team']);
  modal.onChooseSuggestion(modal.getSuggestions('Team')[0]);
  current.getSuggestions('Folder'); await new Promise(resolve => setImmediate(resolve));
  const folder = current.getSuggestions('Folder')[0]; current.onChooseSuggestion(folder);
  assert.deepEqual(plugin.settings.roots[0], { id: 'folder', name: 'Folder', driveId: 'shared', driveName: 'Team', enabled: true });
  assert.equal(saved, 1); assert.equal(crawled, 1); assert.equal(done, 1);
});
test('provider errors cannot inject notices even when they contain trusted-looking words', async () => {
  const f = setup(); try {
    f.hook = async event => { if (event.type === 'request') throw new Error('listener failure private-fixture-secret'); };
    await f.plugin.loadSettings(); await f.plugin.startDriveAuthFlow();
    assert.match(f.notices.at(-1), /Connection failed/); assert.ok(!JSON.stringify(f.notices).includes('private-fixture-secret'));
  } finally { f.restore(); }
});
test('credential references cannot change through settings during Connect, and unanticipated changes cancel it', async () => {
  for (const boundary of ['token', 'save']) {
    const f = setup(), reached = deferred(), release = deferred(); let held = false;
    try {
      f.hook = async event => {
        if (!held && (boundary === 'token' && event.type === 'request' && event.options.url.includes('/token') || boundary === 'save' && event.type === 'save')) {
          held = true; reached.resolve(); await release.promise;
        }
      };
      await f.plugin.loadSettings(); const flow = f.plugin.startDriveAuthFlow(); await reached.promise;
      await f.plugin.setCredentialRef('itemId', 'z'.repeat(26)); assert.equal(f.plugin.settings.itemId, refs.itemId);
      f.plugin.settings.itemId = 'z'.repeat(26); release.resolve(); await flow;
      assert.equal(f.plugin.isConnected, false); assert.notEqual(f.plugin.saved?.connected, true);
      assert.equal(f.item.fields.find(x => x.label === 'refresh_token')?.value, 'stored-sentinel');
      assert.ok(!f.notices.some(x => x.startsWith('Connected as')));
    } finally { release.resolve(); f.restore(); }
  }
});
test('disconnect saves the durable flag before a pending Google renewal completes', async () => {
  const f = setup(), reached = deferred(), release = deferred();
  try {
    f.plugin.data = { ...refs, connected: true, roots: [] }; await f.plugin.loadSettings(); await f.plugin.loadCredentialSession();
    f.hook = async event => { if (event.type === 'request') { reached.resolve(); await release.promise; } };
    f.plugin.tokenExpiry = 1; // startup now validates and caches an access token
    const renewal = f.plugin.getAccessToken(); renewal.catch(() => {}); await reached.promise;
    const disconnect = f.plugin.disconnect(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.plugin.saved.connected, false); assert.equal(f.plugin.isConnected, false);
    release.resolve(); await assert.rejects(renewal, /Session ended/); await disconnect;
    assert.equal(f.plugin.saved.connected, false);
  } finally { release.resolve(); f.restore(); }
});
test('unloading during settings load prevents any later credential read or session', async () => {
  const f = setup(), reached = deferred(), release = deferred();
  try {
    f.plugin.data = { ...refs, connected: true, roots: [] };
    f.plugin.loadData = async () => { reached.resolve(); await release.promise; return f.plugin.data; };
    const loading = f.plugin.onload(); await reached.promise; f.plugin.onunload(); release.resolve(); await loading;
    assert.equal(f.calls.length, 0); assert.equal(f.plugin.isConnected, false); assert.equal(f.plugin.credentials, null);
    await assert.rejects(f.plugin.loadCredentialSession(), /Session ended/); assert.equal(f.calls.length, 0);
  } finally { release.resolve(); f.restore(); }
});
test('disconnect writes after an in-flight connected settings save and prevents a stale durable flag', async () => {
  const f = setup(), reached = deferred(), release = deferred(); let held = false;
  try {
    await f.plugin.loadSettings();
    f.hook = async event => { if (!held && event.type === 'save' && event.value.connected) { held = true; reached.resolve(); await release.promise; } };
    const connect = f.plugin.startDriveAuthFlow(); await reached.promise;
    const disconnect = f.plugin.disconnect(); release.resolve(); await Promise.all([connect, disconnect]);
    assert.equal(f.plugin.saved.connected, false); assert.equal(f.plugin.isConnected, false);
    assert.equal(f.item.fields.some(x => x.label === 'refresh_token'), false);
  } finally { release.resolve(); f.restore(); }
});
test('disconnect followed by unload wins over reconnect save even if token cleanup is denied', async () => {
  const f = setup(), reached = deferred(), release = deferred(); let held = false;
  try {
    f.plugin.data = { ...refs, connected: true, accountEmail: 'old@example.test', roots: [] };
    await f.plugin.loadSettings(); await f.plugin.loadCredentialSession();
    f.hook = async event => {
      if (!held && event.type === 'save' && event.value.connected) { held = true; reached.resolve(); await release.promise; }
    };
    const reconnect = f.plugin.startDriveAuthFlow(); await reached.promise;
    const disconnect = f.plugin.disconnect(); f.plugin.onunload(); f.failEdit = true;
    release.resolve(); await Promise.all([reconnect, disconnect]);
    assert.equal(f.plugin.saved.connected, false); assert.equal(f.plugin.isConnected, false);
    assert.equal(f.item.fields.find(x => x.label === 'refresh_token')?.value, 'connect-sentinel');
    assert.ok(f.notices.some(x => x.includes('could not be removed')));
  } finally { release.resolve(); f.restore(); }
});
