const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./harness.cjs');

function setup() {
  const notices = [], controls = [];
  let handler = async () => ({ status: 200, json: { files: [] } });
  class Plugin { async saveData() {} }
  class Modal {
    constructor(app) { this.app = app; }
    setPlaceholder() {} setInstructions(value) { this.instructions = value; }
    onOpen() {} onClose() {} updateSuggestions() {}
  }
  class Setting {
    constructor() { controls.push(this); }
    setName(value) { this.name = value; return this; }
    setDesc(value) { this.desc = value; return this; }
    setHeading() { return this; } addText() { return this; }
    addToggle(fn) { fn({ setValue() { return this; }, onChange() { return this; } }); return this; }
    addExtraButton(fn) { fn({ setIcon() { return this; }, setTooltip() { return this; }, onClick() { return this; } }); return this; }
    addButton(fn) {
      const button = { disabled: false, setButtonText(v) { this.text = v; return this; }, setDisabled(v) { this.disabled = v; return this; }, setCta() { return this; }, setWarning() { return this; }, onClick(fn) { this.click = fn; return this; } };
      fn(button); this.button = button; return this;
    }
  }
  const obsidian = { Plugin, PluginSettingTab: class { constructor(app) { this.app = app; this.containerEl = { empty() { controls.length = 0; }, createEl() {} }; } }, Setting,
    FuzzySuggestModal: Modal, SuggestModal: Modal, Notice: class { constructor(text) { notices.push(text); } }, debounce: fn => fn,
    requestUrl: options => handler(options),
  };
  const Main = load('src/main.ts', { obsidian }).default;
  const { DriveLinkSettingsTab } = load('src/settings.ts', { obsidian });
  const { AttachDriveFolderModal } = load('src/attachModal.ts', { obsidian });
  const plugin = new Main();
  plugin.settings = { connected: true, accountEmail: 'person@example.com', roots: [{ id: 'A', name: 'A', enabled: true, driveId: null, driveName: null }] };
  plugin.credentials = { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' };
  plugin.accessToken = 'access'; plugin.tokenExpiry = Date.now() + 3600000;
  plugin.app = { metadataCache: { getFileCache: () => ({}) } };
  const old = global.activeWindow; global.activeWindow = { setTimeout: fn => { queueMicrotask(fn); } };
  const tab = new DriveLinkSettingsTab(plugin.app, plugin); tab.display();
  return { plugin, tab, notices, controls, AttachDriveFolderModal, respond(fn) { handler = fn; }, button(name) { return controls.find(x => x.name === name)?.button; }, restore() { global.activeWindow = old; } };
}

test('HTTP 401 produces Reconnect, never a success notice, and restores the button', async () => {
  const f = setup(); try {
    f.respond(async options => { assert.equal(options.throw, false); return { status: 401, json: { error: 'private provider details' } }; });
    const button = f.button('Refresh folder tree'); await button.click();
    assert.equal(button.disabled, false); assert.equal(button.text, 'Refresh');
    assert.ok(f.notices.some(x => /authorization expired or was revoked/.test(x)));
    assert.ok(!f.notices.some(x => /refreshed|private provider/.test(x)));
    assert.equal(f.button('Reconnect').text, 'Reconnect');
  } finally { f.restore(); }
});

test('partial results remain selectable and explicitly incomplete; Retry rebuilds current roots', async () => {
  const f = setup(); try {
    let failing = true;
    f.respond(async options => {
      const q = new URL(options.url).searchParams.get('q');
      if (q.includes("'A' in parents")) return { status: 200, json: { files: [{ id: 'child', name: 'child', parents: ['A'] }] } };
      if (failing) throw new Error('private network details');
      return { status: 200, json: { files: [] } };
    });
    const modal = new f.AttachDriveFolderModal(f.plugin, {}); modal.onOpen();
    await f.button('Refresh folder tree').click();
    assert.deepEqual(modal.getItems().map(x => x.id), ['child']);
    assert.match(modal.instructions.map(x => x.purpose).join(' '), /incomplete/i);
    assert.match(f.controls.find(x => x.name === 'Status').desc, /connection and retry/i);
    assert.ok(!f.notices.join(' ').includes('private'));
    failing = false; f.plugin.settings.roots = [{ id: 'B', name: 'B', enabled: true, driveId: null }];
    await f.button('Retry connection').click();
    assert.equal(f.plugin.folderCache.state, 'idle'); assert.deepEqual(modal.getItems(), []);
    assert.match(f.controls.find(x => x.name === 'Status').desc, /Connected as/);
    modal.onClose();
  } finally { f.restore(); }
});

test('canceled refresh cannot report success or overwrite newer settings', async () => {
  const f = setup(); try {
    let resolve; f.respond(() => new Promise(r => { resolve = r; }));
    const button = f.button('Refresh folder tree'); const pending = button.click();
    await new Promise(r => setImmediate(r)); f.plugin.folderCache.abort(); f.tab.hide();
    resolve({ status: 200, json: { files: [] } }); await pending;
    assert.equal(button.disabled, false); assert.ok(!f.notices.some(x => /refreshed/.test(x)));
  } finally { f.restore(); }
});

test('invalid_grant is classified without provider text; transient token errors are retryable', async () => {
  const f = setup(); try {
    f.plugin.tokenExpiry = 1;
    f.respond(async options => { assert.equal(options.throw, false); return { status: 400, json: { error: 'invalid_grant', error_description: 'private' } }; });
    await f.button('Refresh folder tree').click();
    assert.equal(f.button('Reconnect').text, 'Reconnect'); assert.ok(!f.notices.join(' ').includes('private'));
  } finally { f.restore(); }
});

test('startup validates saved session without roots and retries a transient failure without rereading 1Password', async () => {
  const f = setup(); try {
    f.plugin.settings.roots = []; f.plugin.credentials = null; f.plugin.accessToken = null;
    let reads = 0, requests = 0;
    f.plugin.newStore = () => ({ read: async () => { reads++; return { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' }; } });
    f.respond(async () => { requests++; if (requests === 1) throw new Error('offline'); return { status: 200, json: { access_token: 'new', expires_in: 3600 } }; });
    await assert.rejects(f.plugin.loadCredentialSession());
    assert.equal(f.plugin.isConnected, false); assert.equal(reads, 1);
    assert.match(f.controls.find(x => x.name === 'Status').desc, /retry/i);
    await f.button('Retry connection').click();
    assert.equal(reads, 1); assert.equal(requests, 2); assert.equal(f.plugin.isConnected, true);
  } finally { f.restore(); }
});

test('disconnected saved flag prevents loading a leftover refresh token', async () => {
  const f = setup(); try {
    f.plugin.settings.connected = false; let reads = 0;
    f.plugin.newStore = () => ({ read: async () => { reads++; } });
    await f.plugin.loadCredentialSession(); assert.equal(reads, 0); assert.equal(f.plugin.isConnected, false);
  } finally { f.restore(); }
});

test('Reconnect uses Google flow, saves replacement token, and crawls enabled roots', async () => {
  const { setup: setupAuth, refs } = require('./fixture.cjs');
  const f = setupAuth(); try {
    f.plugin.data = { ...refs, connected: true, roots: [
      { id: 'A', name: 'A', enabled: true, driveId: null },
      { id: 'B', name: 'B', enabled: false, driveId: null },
    ] };
    await f.plugin.loadSettings(); await f.plugin.loadCredentialSession();
    f.plugin.connectionProblem = 'authorization';
    await f.plugin.startDriveAuthFlow();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.plugin.isConnected, true);
    assert.equal(f.item.fields.find(x => x.label === 'refresh_token').value, 'connect-sentinel');
    assert.deepEqual(f.plugin.settings.roots.map(x => [x.id, x.enabled]), [['A', true], ['B', false]]);
    const folderRequests = f.requests.filter(x => x.url.includes('/files?'));
    assert.equal(folderRequests.length, 1);
    assert.match(new URL(folderRequests[0].url).searchParams.get('q'), /'A' in parents/);
  } finally { f.restore(); }
});

test('a stale retry after disconnect cannot restore connection or emit an error', async () => {
  const f = setup(); try {
    f.plugin.accessToken = null; let resolve;
    f.respond(() => new Promise(r => { resolve = r; }));
    f.plugin.connectionProblem = 'transient'; f.tab.display();
    const pending = f.button('Retry connection').click(); await new Promise(r => setImmediate(r));
    f.plugin.onunload(); resolve({ status: 200, json: { access_token: 'late', expires_in: 3600 } });
    await pending; assert.equal(f.plugin.isConnected, false); assert.equal(f.plugin.accessToken, null);
    assert.deepEqual(f.notices, []);
  } finally { f.restore(); }
});

test('new automatic failure updates settings while an older manual refresh is pending', async () => {
  const f = setup(); try {
    let release, calls = 0;
    f.respond(() => ++calls === 1 ? new Promise(resolve => { release = resolve; }) : Promise.reject(new Error('offline')));
    const pending = f.button('Refresh folder tree').click(); await new Promise(r => setImmediate(r));
    await f.plugin.refreshFolderCache();
    assert.equal(f.button('Retry connection').text, 'Retry');
    release({ status: 200, json: { files: [] } }); await pending;
    assert.equal(f.button('Retry connection').text, 'Retry');
    assert.ok(!f.notices.some(x => /refreshed/.test(x)));
  } finally { f.restore(); }
});

test('root refresh while authorization is invalid does not call Drive or erase Reconnect', async () => {
  const f = setup(); try {
    let requests = 0; f.respond(async () => { requests++; return { status: 200, json: {} }; });
    f.plugin.connectionProblem = 'authorization';
    assert.equal(await f.plugin.refreshFolderCache(), 'canceled');
    assert.equal(requests, 0); assert.equal(f.plugin.connectionProblem, 'authorization');
  } finally { f.restore(); }
});

test('old failed renewal cannot overwrite a newer successful empty-root crawl', async () => {
  const f = setup(); try {
    let reject; f.plugin.accessToken = null;
    f.respond(() => new Promise((_resolve, fail) => { reject = fail; }));
    const old = f.plugin.refreshFolderCache(); await new Promise(r => setImmediate(r));
    f.plugin.settings.roots = [];
    assert.equal(await f.plugin.refreshFolderCache(), 'success');
    reject(new Error('offline')); assert.equal(await old, 'canceled');
    assert.equal(f.plugin.connectionProblem, null);
  } finally { f.restore(); }
});

test('partial authorization failure tells picker users to reconnect', async () => {
  const f = setup(); try {
    const modal = new f.AttachDriveFolderModal(f.plugin, {}); modal.onOpen();
    f.respond(async options => new URL(options.url).searchParams.get('q').includes("'A' in parents")
      ? { status: 200, json: { files: [{ id: 'child', name: 'child', parents: ['A'] }] } }
      : { status: 401, json: {} });
    await f.button('Refresh folder tree').click();
    assert.deepEqual(modal.getItems().map(x => x.id), []); // invalid session blocks choosing until reconnect
    assert.match(modal.instructions.map(x => x.purpose).join(' '), /incomplete.*Reconnect/i);
    modal.onClose();
  } finally { f.restore(); }
});

test('Disconnect immediately clears Connected status while saving is pending', async () => {
  const f = setup(); try {
    let release; f.plugin.saveData = () => new Promise(resolve => { release = resolve; });
    const pending = f.button('Disconnect / sign out').click();
    await new Promise(r => setImmediate(r));
    assert.equal(f.plugin.isConnected, false);
    assert.ok(!f.controls.some(x => x.name === 'Status' && /Connected as/.test(x.desc)));
    release(); await pending;
  } finally { f.restore(); }
});

test('locked 1Password Retry preserves its status and recovers after unlock', async () => {
  const f = setup(); try {
    f.plugin.settings.roots = []; f.plugin.credentials = null; f.plugin.accessToken = null;
    let locked = true, reads = 0, googleCalls = 0;
    f.plugin.newStore = () => ({ read: async () => { reads++; if (locked) throw new Error('private provider details'); return { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' }; } });
    f.respond(async () => { googleCalls++; return { status: 200, json: { access_token: 'access', expires_in: 3600 } }; });
    await assert.rejects(f.plugin.loadCredentialSession());
    await f.button('Retry connection').click();
    assert.match(f.notices.at(-1), /1Password.*Unlock/i); assert.equal(googleCalls, 0);
    assert.match(f.controls.find(x => x.name === 'Status').desc, /1Password/i);
    locked = false; await f.button('Retry connection').click();
    assert.equal(reads, 3); assert.equal(googleCalls, 1); assert.equal(f.plugin.isConnected, true);
  } finally { f.restore(); }
});

test('concurrent session loads share one read and retain a rotated token', async () => {
  const f = setup(); try {
    f.plugin.credentials = null; f.plugin.accessToken = null;
    let reads = 0, writes = 0, release, requests = [];
    f.plugin.newStore = () => ({ read: async () => { reads++; return { clientId: 'id', clientSecret: 'secret', refreshToken: 'old' }; },
      writeRefreshToken: async token => { writes++; assert.equal(token, 'new'); return { clientId: 'id', clientSecret: 'secret', refreshToken: token }; } });
    f.respond(options => { requests.push(new URLSearchParams(options.body).get('refresh_token'));
      if (requests.length === 1) return new Promise(resolve => { release = resolve; });
      return Promise.resolve({ status: 200, json: { access_token: 'later', expires_in: 3600 } }); });
    const first = f.plugin.loadCredentialSession(), second = f.plugin.loadCredentialSession();
    await new Promise(r => setImmediate(r)); assert.equal(reads, 1);
    release({ status: 200, json: { access_token: 'access', refresh_token: 'new', expires_in: 3600 } });
    await Promise.all([first, second]); assert.equal(writes, 1); assert.equal(f.plugin.credentials.refreshToken, 'new');
    f.plugin.tokenExpiry = 1; await f.plugin.getAccessToken(); assert.deepEqual(requests, ['old', 'new']);
  } finally { f.restore(); }
});

test('changing item after transient startup failure reconnects using the new item', async () => {
  const { setup: setupAuth, refs } = require('./fixture.cjs');
  const f = setupAuth(); try {
    f.plugin.data = { ...refs, connected: true, roots: [] }; f.failGoogle = true;
    await f.plugin.loadSettings(); await assert.rejects(f.plugin.loadCredentialSession());
    assert.equal(f.plugin.connectionProblem, 'transient');
    const oldItem = structuredClone(f.item); const itemB = 'd'.repeat(26);
    await f.plugin.setCredentialRef('itemId', itemB);
    assert.equal(f.plugin.credentials, null); assert.equal(f.plugin.settings.connected, false);
    f.item = { ...structuredClone(oldItem), id: itemB }; f.failGoogle = false;
    await f.plugin.startDriveAuthFlow();
    const edits = f.calls.filter(call => call.args[1] === 'edit');
    assert.equal(edits.length, 1); assert.equal(edits[0].args[2], itemB);
    assert.equal(oldItem.fields.find(x => x.label === 'refresh_token').value, 'stored-sentinel');
    assert.equal(f.item.fields.find(x => x.label === 'refresh_token').value, 'connect-sentinel');
    assert.equal(f.plugin.saved.itemId, itemB); assert.equal(f.plugin.isConnected, true);
  } finally { f.restore(); }
});

test('changing references fences an in-flight credential read', async () => {
  const f = setup(); try {
    f.plugin.credentials = null; let release;
    f.plugin.newStore = () => ({ read: () => new Promise(resolve => { release = resolve; }) });
    const pending = f.plugin.loadCredentialSession();
    await f.plugin.setCredentialRef('itemId', 'new-item');
    release({ clientId: 'id', clientSecret: 'secret', refreshToken: 'old' }); await pending;
    assert.equal(f.plugin.credentials, null); assert.equal(f.plugin.settings.connected, false);
  } finally { f.restore(); }
});

test('Reconnect waits for a pending startup token rotation before writing its own token', async () => {
  const { setup: setupAuth, refs } = require('./fixture.cjs');
  const f = setupAuth(); let release, reachedResolve;
  const reached = new Promise(resolve => { reachedResolve = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  try {
    f.plugin.data = { ...refs, connected: true, roots: [{ id: 'A', name: 'A', enabled: true, driveId: null }] };
    f.rotate = 'rotated-sentinel'; let editCount = 0;
    f.hook = async event => {
      if (event.type === 'op' && event.command === 'edit' && ++editCount === 1) { reachedResolve(); await held; }
    };
    await f.plugin.loadSettings();
    const startup = f.plugin.loadCredentialSession(); await reached;
    const connect = f.plugin.startDriveAuthFlow();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(editCount, 1); assert.equal(f.plugin.isConnected, false);
    release(); await Promise.all([startup, connect]); await new Promise(resolve => setImmediate(resolve));
    assert.equal(editCount, 2); assert.equal(f.plugin.isConnected, true);
    assert.equal(f.item.fields.find(x => x.label === 'refresh_token').value, 'connect-sentinel');
    assert.equal(f.plugin.credentials.refreshToken, 'connect-sentinel');
    assert.ok(f.requests.some(x => x.url.includes('/files?') && new URL(x.url).searchParams.get('q').includes("'A' in parents")));
    f.validToken = 'connect-sentinel'; f.plugin.tokenExpiry = 1; await f.plugin.getAccessToken();
  } finally { release(); f.restore(); }
});

test('renewal requested during Connect waits for the new session instead of writing concurrently', async () => {
  const { setup: setupAuth, refs } = require('./fixture.cjs');
  const f = setupAuth(); let release, reachedResolve;
  const reached = new Promise(resolve => { reachedResolve = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  try {
    f.plugin.data = { ...refs, connected: true, roots: [] };
    await f.plugin.loadSettings(); await f.plugin.loadCredentialSession();
    let edits = 0;
    f.hook = async event => { if (event.type === 'op' && event.command === 'edit' && ++edits === 1) { reachedResolve(); await held; } };
    const connect = f.plugin.startDriveAuthFlow(); await reached;
    f.plugin.tokenExpiry = 1;
    const before = f.requests.filter(x => x.url.includes('/token')).length;
    const renewal = f.plugin.getAccessToken(); renewal.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.requests.filter(x => x.url.includes('/token')).length, before);
    release(); await connect; await assert.rejects(renewal, /Session ended/);
    assert.equal(edits, 1); assert.equal(f.item.fields.find(x => x.label === 'refresh_token').value, 'connect-sentinel');
  } finally { release(); f.restore(); }
});
