const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./harness.cjs');
const { CredentialStore } = load('src/credentialStore.ts');
const refs = { accountId: 'a'.repeat(26), vaultId: 'b'.repeat(26), itemId: 'c'.repeat(26) };
const fixture = () => ({ id: refs.itemId, category: 'API_CREDENTIAL', fields: [
  { label: 'client_id', value: 'id-sentinel' }, { label: 'client_secret', type: 'CONCEALED', value: 'secret-sentinel' },
  { label: 'refresh_token', type: 'CONCEALED', value: 'refresh-sentinel' }, { label: 'note', value: 'keep' },
] });
function fakeStore(initial = fixture()) {
  let item = initial, calls = [], locked = false;
  const runner = async (exe, args, input) => {
    calls.push({ exe, args, input });
    if (locked) throw new Error('denied');
    if (args[1] === 'edit') item = JSON.parse(input);
    return JSON.stringify(item);
  };
  return { store: new CredentialStore(refs, runner, async () => 'trusted-op'), calls, lock: () => { locked = true; }, item: () => item };
}
test('reads, preserves fields, writes via stdin and verifies', async () => {
  const f = fakeStore();
  assert.equal((await f.store.read()).refreshToken, 'refresh-sentinel');
  await f.store.writeRefreshToken('replacement-sentinel');
  assert.equal(f.calls.length, 4);
  assert.equal(f.item().fields.find(x => x.label === 'note').value, 'keep');
  assert.ok(f.calls.every(x => !x.args.join(' ').includes('sentinel')));
  assert.match(f.calls.find(x => x.input).input, /replacement-sentinel/);
  await f.store.writeRefreshToken(null);
  assert.equal(f.item().fields.some(x => x.label === 'refresh_token'), false);
});
test('rejects unrelated secrets and passkeys', async () => {
  for (const field of [{ label: 'other', type: 'CONCEALED', value: 'private' }, { label: 'key', type: 'PASSKEY' }]) {
    const item = fixture(); item.fields.push(field);
    await assert.rejects(fakeStore(item).store.writeRefreshToken('new'), /dedicated item/);
  }
});
test('migration checks identity and handles denial', async () => {
  const f = fakeStore();
  assert.equal((await f.store.read()).clientId, 'id-sentinel');
  f.lock(); await assert.rejects(f.store.read());
});

test('plugin session uses in-memory credentials, coalesces renewal, and clears on unload', async () => {
  const { EventEmitter } = require('node:events');
  let item = fixture(), calls = [], requests = 0, locked = false, replacement;
  const fakeSpawn = (_exe, args, options) => {
    calls.push({ args, env: options.env });
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => {}; child.stdin = new EventEmitter();
    child.stdin.end = (input) => queueMicrotask(() => {
      if (locked) { child.emit('close', 1); return; }
      if (input) item = JSON.parse(input);
      child.stdout.emit('data', Buffer.from(JSON.stringify(item))); child.emit('close', 0);
    });
    return child;
  };
  class Plugin { async loadData() { return this.data; } async saveData(value) { this.saved = structuredClone(value); } }
  const obsidian = { Plugin, PluginSettingTab: class {}, FuzzySuggestModal: class {}, SuggestModal: class {}, Modal: class {}, Notice: class {}, requestUrl: async () => {
    requests++; await new Promise(resolve => setImmediate(resolve));
    return { json: { access_token: `access-${requests}`, expires_in: 3600, refresh_token: replacement } };
  } };
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const { default: Main } = load('src/main.ts', { obsidian, child_process: { spawn: fakeSpawn }, 'fs/promises': { access: async () => {} } });
    const p = new Main();
    p.data = { ...refs, connected: true, roots: [], accountEmail: 'user', unexpected: 'secret-sentinel' };
    await p.loadSettings(); await p.loadCredentialSession();
    assert.equal(calls.length, 1);
    locked = true;
    assert.deepEqual(await Promise.all([p.getAccessToken(), p.getAccessToken(), p.getAccessToken()]), ['access-1', 'access-1', 'access-1']);
    assert.equal(requests, 1); assert.equal(calls.length, 1);
    p.tokenExpiry = 1; await p.getAccessToken();
    assert.equal(requests, 2); assert.equal(calls.length, 1);
    replacement = 'new-refresh-sentinel'; p.tokenExpiry = 1;
    await assert.rejects(p.getAccessToken());
    assert.equal(p.credentials.refreshToken, 'refresh-sentinel');
    locked = false; p.tokenExpiry = 1; await p.getAccessToken();
    assert.equal(p.credentials.refreshToken, 'new-refresh-sentinel');
    assert.equal(calls.length, 5); // failed read, then read, edit, readback
    await p.saveSettings();
    assert.ok(!JSON.stringify(p.saved).includes('sentinel'));
    locked = true;
    p.onunload(); assert.equal(p.credentials, null); assert.equal(p.accessToken, null);
    await assert.rejects(p.getAccessToken(), /reload/);
    await assert.rejects(p.loadCredentialSession()); assert.equal(calls.length, 5); // unload forbids a new CLI read
  } finally { Object.defineProperty(process, 'platform', originalPlatform); }
});



test('migration failure keeps legacy settings and disconnect saves only allowlisted fields', async () => {
  const { EventEmitter } = require('node:events');
  let item = fixture(), writes = 0, googleFails = true;
  const spawn = (_exe, args) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter(); child.kill = () => {};
    child.stdin.end = (input) => queueMicrotask(() => {
      if (input) { writes++; item = JSON.parse(input); }
      child.stdout.emit('data', Buffer.from(JSON.stringify(item))); child.emit('close', 0);
    }); return child;
  };
  class Plugin { async loadData() { return this.data; } async saveData(value) { this.saved = structuredClone(value); } }
  const obsidian = { Plugin, PluginSettingTab: class {}, FuzzySuggestModal: class {}, SuggestModal: class {}, Notice: class {}, requestUrl: async () => {
    if (googleFails) throw new Error('private-sentinel');
    return { json: { access_token: 'access-sentinel', expires_in: 3600 } };
  } };
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const { default: Main } = load('src/main.ts', { obsidian, child_process: { spawn }, 'fs/promises': { access: async () => {} } });
    const p = new Main();
    p.data = { clientId: 'id-sentinel', clientSecret: 'secret-sentinel', refreshToken: 'refresh-sentinel', roots: [], ...refs };
    await p.loadSettings(); assert.equal(p.hasLegacyCredentials, true);
    await assert.rejects(p.saveSettings(), /Migrate/);
    await p.migrateLegacy(); assert.equal(p.hasLegacyCredentials, true); assert.equal(p.saved, undefined);
    googleFails = false; await p.migrateLegacy();
    assert.equal(p.hasLegacyCredentials, false); assert.equal(p.isConnected, true);
    assert.ok(!JSON.stringify(p.saved).includes('sentinel'));
    assert.equal(writes, 0);
    await p.disconnect(); assert.equal(p.saved.connected, false); assert.equal(p.credentials, null);
    assert.equal(item.fields.some(field => field.label === 'refresh_token'), false);
    assert.equal(item.fields.find(field => field.label === 'note').value, 'keep');
  } finally { Object.defineProperty(process, 'platform', originalPlatform); }
});

test('readback mismatch never reports successful write', async () => {
  const item = fixture(); let count = 0;
  const store = new CredentialStore(refs, async (_exe, args) => {
    count++; return JSON.stringify(item);
  }, async () => 'trusted-op');
  await assert.rejects(store.writeRefreshToken('replacement-sentinel'), /verify/);
  assert.equal(count, 3);
});

test('child invocation isolates OP environment, bounds timeout, and hides provider errors', async () => {
  const { EventEmitter } = require('node:events');
  let captured, timeout, killed = false;
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
  child.kill = () => { killed = true; }; child.stdin.end = value => { captured.input = value; };
  const { runOp } = load('src/credentialStore.ts', { child_process: { spawn: (exe, args, options) => { captured = { exe, args, options }; return child; } } });
  const oldTimer = global.setTimeout, oldClear = global.clearTimeout, oldSecret = process.env.OP_SERVICE_ACCOUNT_TOKEN;
  global.setTimeout = fn => { timeout = fn; return 1; }; global.clearTimeout = () => {};
  process.env.OP_SERVICE_ACCOUNT_TOKEN = 'environment-sentinel';
  try {
    const promise = runOp('trusted-op', ['item', 'edit', refs.itemId], 'input-sentinel');
    assert.equal(captured.options.shell, false); assert.equal(captured.options.windowsHide, true);
    assert.equal(captured.options.env.OP_SERVICE_ACCOUNT_TOKEN, undefined);
    assert.equal(captured.options.env.OP_BIOMETRIC_UNLOCK_ENABLED, 'true');
    assert.equal(captured.input, 'input-sentinel'); assert.ok(!captured.args.join().includes('sentinel'));
    child.stderr.emit('data', Buffer.from('secret-sentinel')); timeout();
    await assert.rejects(promise, e => /timed out/.test(e.message) && !e.message.includes('sentinel'));
    assert.equal(killed, true);
  } finally {
    global.setTimeout = oldTimer; global.clearTimeout = oldClear;
    if (oldSecret === undefined) delete process.env.OP_SERVICE_ACCOUNT_TOKEN; else process.env.OP_SERVICE_ACCOUNT_TOKEN = oldSecret;
  }
});

test('missing required field and malformed references fail safely', async () => {
  const item = fixture(); item.fields = item.fields.filter(field => field.label !== 'client_secret');
  await assert.rejects(fakeStore(item).store.read(), /client_secret/);
  assert.throws(() => new CredentialStore({ ...refs, itemId: '--bad' }), /IDs/);
});

test('resolver uses only supported fixed locations and handles missing CLI', async () => {
  const { resolveOp } = load('src/credentialStore.ts');
  const home = 'C:\\Users\\fixture'; const seen = [];
  const probe = async value => { seen.push(value); if (seen.length === 1) throw new Error('missing'); };
  const result = await resolveOp('win32', home, probe);
  assert.equal(seen.length, 2); assert.match(seen[0], /^C:\\Program Files\\1Password CLI\\op\.exe$/);
  assert.match(result, /^C:\\Users\\fixture\\AppData\\Local\\Microsoft\\WinGet\\Packages\\AgileBits\.1Password\.CLI_Microsoft\.Winget\.Source_8wekyb3d8bbwe\\op\.exe$/);
  assert.equal(await resolveOp('win32', home, async () => {}), seen[0]);
  const tried = []; await assert.rejects(resolveOp('win32', home, async value => { tried.push(value); throw new Error('missing'); }), /not found/);
  assert.deepEqual(tried, seen); await assert.rejects(resolveOp('linux', home, async () => {}), /Windows/);
});

test('UTF-8 split across chunks is preserved exactly in JSON edits', async () => {
  const { EventEmitter } = require('node:events'); const item = fixture(); item.fields.find(field => field.label === 'note').value = 'architecture \u{1f600}';
  let edited;
  const spawn = () => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter(); child.kill = () => {};
    child.stdin.end = input => queueMicrotask(() => {
      if (input) { edited = JSON.parse(input); item.fields = edited.fields; }
      const bytes = Buffer.from(JSON.stringify(item)); const pos = bytes.indexOf(Buffer.from('\u{1f600}')) + 2;
      child.stdout.emit('data', bytes.subarray(0, pos)); child.stdout.emit('data', bytes.subarray(pos)); child.emit('close', 0);
    }); return child;
  };
  const { CredentialStore: Store, runOp } = load('src/credentialStore.ts', { child_process: { spawn } });
  await new Store(refs, runOp, async () => 'trusted').writeRefreshToken('new-sentinel');
  assert.equal(edited.fields.find(field => field.label === 'note').value, 'architecture \u{1f600}');
});

const { setup, makeItem } = require('./fixture.cjs');
function legacyData() { return { ...refs, roots: [], clientId: 'id-sentinel', clientSecret: 'secret-sentinel', refreshToken: 'legacy-sentinel' }; }
function token(item) { return item.fields.find(field => field.label === 'refresh_token')?.value; }

test('migration validates existing token without overwriting it with invalid legacy credentials', async () => {
  const f = setup(); try {
    f.plugin.data = legacyData(); f.validToken = 'stored-sentinel'; await f.plugin.loadSettings();
    await f.plugin.migrateLegacy(); assert.equal(f.plugin.isConnected, true); assert.equal(token(f.item), 'stored-sentinel');
    assert.equal(f.calls.filter(call => call.args[1] === 'edit').length, 0);
    assert.equal(new URLSearchParams(f.requests[0].body).get('refresh_token'), 'stored-sentinel');
  } finally { f.restore(); }
});

test('empty item: failed validation leaves it empty; successful migration writes, reads, and validates again', async () => {
  const f = setup(makeItem(null)); try {
    f.plugin.data = legacyData(); f.failGoogle = true; await f.plugin.loadSettings(); await f.plugin.migrateLegacy();
    assert.equal(token(f.item), undefined); assert.equal(f.plugin.saved, undefined); assert.equal(f.plugin.hasLegacyCredentials, true);
    f.failGoogle = false; f.validToken = 'legacy-sentinel'; await f.plugin.migrateLegacy();
    assert.equal(token(f.item), 'legacy-sentinel'); assert.equal(f.requests.length, 3);
    assert.deepEqual(f.calls.map(c => c.args[1]), ['get', 'get', 'get', 'edit', 'get']);
    assert.equal(f.plugin.isConnected, true); assert.ok(!JSON.stringify(f.plugin.saved).includes('sentinel'));
  } finally { f.restore(); }
});

test('rotation then failed local persistence retries using rotated 1Password token', async () => {
  const f = setup(); try {
    f.plugin.data = legacyData(); f.validToken = 'stored-sentinel'; f.rotate = 'rotated-sentinel'; f.failSave = true;
    await f.plugin.loadSettings(); await f.plugin.migrateLegacy();
    assert.equal(token(f.item), 'rotated-sentinel'); assert.equal(f.plugin.hasLegacyCredentials, true); assert.equal(f.plugin.saved, undefined); assert.equal(f.plugin.isConnected, false);
    f.validToken = 'rotated-sentinel'; f.rotate = null; f.failSave = false; await f.plugin.migrateLegacy();
    assert.equal(f.plugin.isConnected, true); assert.equal(f.plugin.hasLegacyCredentials, false);
    assert.equal(new URLSearchParams(f.requests.at(-1).body).get('refresh_token'), 'rotated-sentinel');
    assert.equal(f.calls.filter(call => call.args[1] === 'edit').length, 1);
  } finally { f.restore(); }
});

test('legacy disconnect cleans a copied token, denied cleanup stays disconnected and is reported', async () => {
  for (const denied of [false, true]) {
    const f = setup(); try {
      f.plugin.data = legacyData(); await f.plugin.loadSettings(); f.failGoogle = true; await f.plugin.migrateLegacy();
      f.failEdit = denied; await f.plugin.disconnect();
      assert.equal(f.plugin.saved.connected, false); assert.equal(f.plugin.credentials, null); assert.equal(f.plugin.hasLegacyCredentials, false);
      assert.equal(token(f.item), denied ? 'stored-sentinel' : undefined);
      assert.match(f.notices.at(-1), denied ? /could not be removed/ : /Disconnected/);
      assert.equal(f.item.fields.find(field => field.label === 'client_secret').value, 'secret-sentinel');
      assert.ok(!JSON.stringify(f.notices).includes('sentinel'));
    } finally { f.restore(); }
  }
});

test('legacy sign-out does not remove a token from a different item', async () => {
  const unrelated = makeItem(); unrelated.fields.find(field => field.label === 'client_id').value = 'other-id-sentinel';
  const f = setup(unrelated); try {
    f.plugin.data = legacyData(); await f.plugin.loadSettings(); await f.plugin.disconnect();
    assert.equal(token(f.item), 'stored-sentinel'); assert.equal(f.plugin.saved.connected, false);
    assert.equal(f.calls.filter(call => call.args[1] === 'edit').length, 0);
    assert.match(f.notices.at(-1), /could not be removed/);
  } finally { f.restore(); }
});

test('Connect succeeds after readback; denied write keeps old item and never reports connected', async () => {
  for (const denied of [false, true]) {
    const f = setup(); try {
      await f.plugin.loadSettings(); f.failEdit = denied; await f.plugin.startDriveAuthFlow();
      assert.equal(f.plugin.isConnected, !denied); assert.equal(token(f.item), denied ? 'stored-sentinel' : 'connect-sentinel');
      assert.equal(f.plugin.saved?.connected, denied ? undefined : true);
      assert.equal(f.calls.filter(c => c.args[1] === 'edit').length, 1);
      assert.match(f.notices.at(-1), denied ? /Connection failed/ : /Connected as/);
      assert.ok(!JSON.stringify(f.notices).includes('sentinel'));
      assert.ok(!JSON.stringify(f.plugin.saved || {}).includes('sentinel'));
    } finally { f.restore(); }
  }
});

test('real folder crawl and repeated renewals use cached session even when op is locked', async () => {
  const f = setup(); try {
    f.plugin.data = { ...refs, connected: true, roots: [{ id: 'root', name: 'Root', driveId: null, driveName: null, enabled: true }] };
    await f.plugin.loadSettings(); await f.plugin.loadCredentialSession();
    assert.equal(f.calls.length, 1); f.failEdit = true;
    for (let i = 0; i < 3; i++) { f.plugin.tokenExpiry = 1; await f.plugin.refreshFolderCache(); }
    assert.equal(f.calls.length, 1);
    assert.equal(f.requests.filter(r => r.url.includes('/token')).length, 4); // startup validation plus three renewals
    assert.equal(f.requests.filter(r => r.url.includes('/files?')).length, 3);
    assert.equal(f.plugin.folderCache.state, 'idle');
  } finally { f.restore(); }
});

test('Connect local persistence denial restores the prior token and never reports connected', async () => {
  const f = setup(); try {
    await f.plugin.loadSettings(); f.failSave = true; await f.plugin.startDriveAuthFlow();
    assert.equal(f.plugin.isConnected, false); assert.equal(f.plugin.settings.connected, false);
    assert.equal(token(f.item), 'stored-sentinel'); assert.equal(f.plugin.saved, undefined);
    assert.match(f.notices.at(-1), /Connection failed/); assert.ok(!JSON.stringify(f.notices).includes('sentinel'));
  } finally { f.restore(); }
});

test('invalid existing token is never replaced by a different legacy token', async () => {
  const f = setup(); try {
    f.plugin.data = legacyData(); f.validToken = 'legacy-sentinel'; await f.plugin.loadSettings(); await f.plugin.migrateLegacy();
    assert.equal(token(f.item), 'stored-sentinel'); assert.equal(f.plugin.hasLegacyCredentials, true);
    assert.equal(f.plugin.saved, undefined); assert.equal(f.calls.filter(c => c.args[1] === 'edit').length, 0);
  } finally { f.restore(); }
});

test('post-readback Google failure leaves legacy data intact and sign-out cleans copied token', async () => {
  const f = setup(makeItem(null)); try {
    f.plugin.data = legacyData(); f.failGoogleAt = 2; await f.plugin.loadSettings(); await f.plugin.migrateLegacy();
    assert.equal(token(f.item), 'legacy-sentinel'); assert.equal(f.plugin.hasLegacyCredentials, true); assert.equal(f.plugin.saved, undefined);
    await f.plugin.disconnect(); assert.equal(token(f.item), undefined); assert.equal(f.plugin.saved.connected, false);
  } finally { f.restore(); }
});

test('provider errors and logs do not disclose fixture secrets', async () => {
  const f = setup(); const oldError = console.error; const logs = []; console.error = (...args) => logs.push(args.join(' '));
  try {
    await f.plugin.loadSettings(); f.failEdit = true; await f.plugin.startDriveAuthFlow();
    assert.ok(!JSON.stringify([...logs, ...f.notices]).includes('sentinel'));
    assert.ok(!JSON.stringify(f.calls.map(call => call.args)).includes('sentinel'));
  } finally { console.error = oldError; f.restore(); }
});

test('wrong legacy item references cannot be used by a same-session or restarted retry', async () => {
  for (const restart of [false, true]) {
    const item = makeItem(); item.fields.find(field => field.label === 'client_id').value = 'other-id-sentinel';
    const f = setup(item); try {
      f.plugin.data = legacyData(); await f.plugin.loadSettings(); await f.plugin.disconnect();
      assert.equal(token(f.item), 'stored-sentinel'); assert.equal(f.plugin.saved.itemId, '');
      if (restart) { f.plugin.data = structuredClone(f.plugin.saved); await f.plugin.loadSettings(); }
      await f.plugin.disconnect();
      assert.equal(token(f.item), 'stored-sentinel');
      assert.equal(f.calls.filter(call => call.args[1] === 'edit').length, 0);
    } finally { f.restore(); }
  }
});

test('verified cleanup can be retried after denial and restart', async () => {
  const f = setup(); try {
    f.plugin.data = legacyData(); await f.plugin.loadSettings(); f.failEdit = true; await f.plugin.disconnect();
    assert.equal(f.plugin.saved.connected, false); assert.equal(f.plugin.saved.itemId, refs.itemId); assert.equal(token(f.item), 'stored-sentinel');
    f.plugin.data = structuredClone(f.plugin.saved); await f.plugin.loadSettings(); f.failEdit = false; await f.plugin.disconnect();
    assert.equal(token(f.item), undefined); assert.equal(f.plugin.saved.connected, false);
  } finally { f.restore(); }
});

test('legacy sign-out without a selected item clears local settings without claiming cleanup', async () => {
  const f = setup(); try {
    f.plugin.data = { ...legacyData(), accountId: '', vaultId: '', itemId: '' }; await f.plugin.loadSettings(); await f.plugin.disconnect();
    assert.equal(f.calls.length, 0); assert.equal(f.plugin.saved.connected, false); assert.equal(f.plugin.hasLegacyCredentials, false);
    assert.match(f.notices.at(-1), /No item was selected/);
  } finally { f.restore(); }
});

function deferred() {
  let resolve; const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

for (const boundary of ['read', 'refresh', 'edit', 'readback', 'save']) {
  for (const teardown of ['disconnect', 'unload']) {
    test(`migration interrupted at ${boundary} by ${teardown} cannot revive a session`, async () => {
      const f = setup(makeItem(null)); const reached = deferred(), release = deferred();
      let readCount = 0, held = false;
      f.hook = async event => {
        if (event.type === 'op' && event.command === 'get') readCount++;
        const match = (boundary === 'read' && event.type === 'op' && event.command === 'get' && readCount === 1) ||
          (boundary === 'refresh' && event.type === 'request') ||
          (boundary === 'edit' && event.type === 'op' && event.command === 'edit') ||
          (boundary === 'readback' && event.type === 'op' && event.command === 'get' && readCount === 3) ||
          (boundary === 'save' && event.type === 'save');
        if (!held && match) { held = true; reached.resolve(); await release.promise; }
      };
      try {
        f.plugin.data = legacyData(); await f.plugin.loadSettings();
        const migration = f.plugin.migrateLegacy(); await reached.promise;
        const before = f.calls.length;
        const stopping = teardown === 'disconnect' ? f.plugin.disconnect() : (f.plugin.onunload(), Promise.resolve());
        assert.equal(f.plugin.credentials, null); release.resolve(); await migration; await stopping;
        assert.equal(f.plugin.isConnected, false); assert.equal(f.plugin.credentials, null);
        assert.ok(!f.notices.some(notice => notice.includes('migrated')));
        if (teardown === 'disconnect') {
          assert.equal(f.plugin.saved.connected, false); assert.equal(token(f.item), undefined);
        } else {
          assert.equal(f.calls.length, before, 'unload must not start another op call');
          assert.notEqual(f.plugin.saved?.connected, true);
          assert.equal(f.plugin.hasLegacyCredentials, false);
        }
      } finally { release.resolve(); f.restore(); }
    });
  }
}

test('simultaneous migration and disconnect leave no connected session or saved token', async () => {
  const f = setup(); try {
    f.plugin.data = legacyData(); await f.plugin.loadSettings();
    await Promise.all([f.plugin.migrateLegacy(), f.plugin.disconnect()]);
    assert.equal(f.plugin.isConnected, false); assert.equal(f.plugin.saved.connected, false); assert.equal(token(f.item), undefined);
    assert.ok(!f.notices.some(notice => notice.includes('migrated')));
  } finally { f.restore(); }
});

test('new refresh field has a unique provider-compatible ID and survives update and removal', async () => {
  const item = fixture();
  item.fields = item.fields.filter(field => field.label !== 'refresh_token');
  item.fields[0].id = 'a'.repeat(26);
  item.fields[1].id = 'c'.repeat(26);
  item.fields[2].id = 'd'.repeat(26);
  let current = item, randomCalls = 0, edits = 0;
  const fakeCrypto = { randomBytes: size => Buffer.alloc(size, randomCalls++ === 0 ? 0 : 1) };
  const { CredentialStore: Store } = load('src/credentialStore.ts', { crypto: fakeCrypto });
  const runner = async (_exe, args, input) => {
    if (args[1] === 'edit') {
      const next = JSON.parse(input), ids = next.fields.map(field => field.id);
      if (ids.some(id => !id || !/^[a-z2-7]{26}$/.test(id)) || new Set(ids).size !== ids.length)
        throw new Error('provider rejected missing, malformed or duplicate field ID');
      edits++; current = next;
    }
    return JSON.stringify(current);
  };
  const omitted = structuredClone(item); omitted.fields.push({ label: 'refresh_token', value: 'new-sentinel' });
  await assert.rejects(runner('trusted', ['item', 'edit'], JSON.stringify(omitted)), /provider rejected/);
  const duplicate = structuredClone(item); duplicate.fields.push({ id: 'a'.repeat(26), label: 'refresh_token', value: 'new-sentinel' });
  await assert.rejects(runner('trusted', ['item', 'edit'], JSON.stringify(duplicate)), /provider rejected/);
  const store = new Store(refs, runner, async () => 'trusted');
  const saved = await store.writeRefreshToken('new-sentinel');
  assert.equal(saved.refreshToken, 'new-sentinel');
  assert.equal(randomCalls, 2, 'collision must trigger a new ID');
  assert.equal(current.fields.find(field => field.label === 'refresh_token').id, 'b'.repeat(26));
  assert.equal(current.fields.find(field => field.label === 'client_id').id, 'a'.repeat(26));
  await store.writeRefreshToken('replacement-sentinel');
  assert.equal(current.fields.find(field => field.label === 'refresh_token').id, 'b'.repeat(26));
  await store.writeRefreshToken(null);
  assert.equal(current.fields.some(field => field.label === 'refresh_token'), false);
  assert.equal((await store.read()).refreshToken, null); assert.equal(edits, 3);
});
