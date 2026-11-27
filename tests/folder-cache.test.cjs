const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./harness.cjs');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const root = id => ({ id, name: id, driveId: null, driveName: null, enabled: true });
const child = (id, parent) => ({ id, name: id, parents: [parent] });

function fixture(handler) {
  const previousWindow = global.activeWindow;
  global.activeWindow = { setTimeout: fn => { queueMicrotask(fn); return 1; } };
  const notices = [];
  const controls = [];
  const opened = [];

  class Plugin { async saveData() {} }
  class Modal {
    constructor(app) {
      this.app = app;
      this.resultContainerEl = { scrollTop: 0 };
      this.chooser = {
        values: null, selectedItem: 0,
        setSelectedItem(index) { this.selectedItem = index; },
      };
    }
    setPlaceholder() {}
    setInstructions() {}
    onOpen() { this.query = ""; this.updateSuggestions(); }
    getSuggestions(query) {
      return this.getItems().filter(item => item.name.includes(query)).map(item => ({ item }));
    }
    onClose() {}
    open() { opened.push(this); }
    close() {}
    updateSuggestions() {
      if (this.getItems) {
        this.chooser.values = this.getSuggestions(this.query);
        this.renderedOptions = this.chooser.values.map(match => match.item);
        this.chooser.setSelectedItem(0);
        this.resultContainerEl.scrollTop = 0;
      }
    }
  }
  class Setting {
    constructor() { controls.push(this); }
    setName(name) { this.name = name; return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    addText() { return this; }
    addToggle(callback) {
      const toggle = {
        setValue() { return this; },
        onChange(handler) { this.change = handler; return this; },
      };
      callback(toggle);
      this.toggle = toggle;
      return this;
    }
    addExtraButton(callback) {
      const button = {
        setIcon() { return this; },
        setTooltip() { return this; },
        onClick(handler) { this.click = handler; return this; },
      };
      callback(button);
      this.extra = button;
      return this;
    }
    addButton(callback) {
      const button = {
        setButtonText() { return this; },
        setCta() { return this; },
        setWarning() { return this; },
        setDisabled() { return this; },
        onClick(handler) { this.click = handler; return this; },
      };
      callback(button);
      this.button = button;
      return this;
    }
  }
  const obsidian = {
    Plugin,
    PluginSettingTab: class {
      constructor(app) {
        this.app = app;
        this.containerEl = { empty() {}, createEl() {} };
      }
    },
    Setting,
    FuzzySuggestModal: Modal,
    SuggestModal: Modal,
    Notice: class { constructor(text) { notices.push(text); } },
    debounce: fn => fn,
    requestUrl: async options => {
      if (options.url.includes('/drives?')) return { json: { drives: [] } };
      const query = new URL(options.url).searchParams.get('q');
      const parentId = query.match(/'([^']+)' in parents/)[1];
      return { json: { files: await handler(parentId) } };
    },
  };
  const Main = load('src/main.ts', { obsidian }).default;
  const { AttachDriveFolderModal } = load('src/attachModal.ts', { obsidian });
  const { DriveLinkSettingsTab } = load('src/settings.ts', { obsidian });
  const plugin = new Main();
  plugin.settings = {
    accountId: '', vaultId: '', itemId: '', connected: true,
    accountEmail: null, roots: [root('A')],
  };
  plugin.credentials = { refreshToken: 'fixture' };
  plugin.getAccessToken = async () => 'token';
  const frontmatter = {};
  plugin.app = {
    metadataCache: { getFileCache: () => ({ frontmatter }) },
    fileManager: { processFrontMatter: async (_file, callback) => callback(frontmatter) },
  };
  const refresh = plugin.refreshFolderCache.bind(plugin);
  plugin.refreshFolderCache = () => {
    const operation = refresh();
    plugin.lastRefresh = operation;
    return operation;
  };
  const modal = new AttachDriveFolderModal(plugin, {});
  modal.onOpen();
  return {
    plugin, modal, notices, controls, opened, DriveLinkSettingsTab, frontmatter,
    restore() { modal.onClose(); global.activeWindow = previousWindow; },
  };
}
const items = fixture => fixture.modal.getItems().map(item => item.id).sort();

test('toggle last root and refresh clear open picker and reject old choice', async () => {
  const f = fixture(async id => id === 'A' ? [child('one', 'A')] : []);
  try {
    await f.plugin.refreshFolderCache();
    const selected = f.modal.getItems()[0];
    assert.deepEqual(items(f), ['one']);
    assert.deepEqual(f.modal.renderedOptions.map(item => item.id), ['one']);
    const tab = new f.DriveLinkSettingsTab(f.plugin.app, f.plugin);
    tab.display();
    const toggle = f.controls.find(control => control.name === 'A').toggle;
    await toggle.change(false);
    assert.deepEqual(items(f), []);
    assert.match(f.modal.emptyStateText, /No Drive roots/);
    assert.deepEqual(f.modal.renderedOptions, []);
    await f.plugin.refreshFolderCache();
    f.modal.onChooseItem(selected);
    await Promise.resolve();
    assert.deepEqual(f.frontmatter, {});
    await toggle.change(true);
    await f.plugin.lastRefresh;
    assert.deepEqual(items(f), ['one']);
    await f.plugin.attachFolderToFile({}, f.modal.getItems()[0]);
    assert.equal(f.frontmatter.googleDriveFolderUrl, 'https://drive.google.com/drive/folders/one');
  } finally { f.restore(); }
});

test('removal, disconnect, refresh and unload discard pending results and stale errors', async () => {
  for (const action of ['remove', 'disconnect', 'refresh', 'unload']) {
    for (const failure of [false, true]) {
      const pending = deferred();
      const reached = deferred();
      let count = 0;
      const f = fixture(async id => {
        if (id === 'A' && ++count === 1) {
          reached.resolve();
          return pending.promise;
        }
        return id === 'A' ? [child('new', 'A')] : [];
      });
      try {
        const old = f.plugin.refreshFolderCache();
        await reached.promise;
        assert.equal(f.modal.emptyStateText, 'Loading folder tree...');
        if (action === 'remove') f.plugin.removeRoot('A');
        if (action === 'disconnect') {
          f.plugin.store = { writeRefreshToken: async () => {} };
          await f.plugin.disconnect();
        }
        if (action === 'unload') f.plugin.onunload();
        if (action === 'refresh') await f.plugin.refreshFolderCache();
        const expected = action === 'refresh' ? ['new'] : [];
        assert.deepEqual(items(f), expected);
        const state = f.plugin.folderCache.state;
        if (failure) pending.reject(new Error('old failure'));
        else pending.resolve([child('old', 'A')]);
        await old;
        assert.deepEqual(items(f), expected);
        assert.equal(f.plugin.folderCache.state, state);
        assert.equal(f.plugin.folderCache.error, null);
      } finally { pending.resolve([]); f.restore(); }
    }
  }
});

test('adding B during A restarts a complete crawl; overlapping roots survive removal', async () => {
  const pending = deferred();
  const reached = deferred();
  let first = true;
  const f = fixture(async id => {
    if (id === 'A' && first) {
      first = false;
      reached.resolve();
      return pending.promise;
    }
    const tree = {
      A: [child('shared', 'A'), child('onlyA', 'A')],
      B: [child('shared', 'B'), child('onlyB', 'B')],
      shared: [child('leaf', 'shared')], leaf: [],
    };
    return tree[id] || [];
  });
  try {
    const old = f.plugin.refreshFolderCache();
    await reached.promise;
    f.plugin.openRootPickerModal(() => {});
    const drive = f.opened.pop();
    drive.onChooseSuggestion({ id: null, name: 'My Drive' });
    const search = f.opened.pop();
    search.onChooseSuggestion({ id: 'B', name: 'B' });
    await f.plugin.lastRefresh;
    assert.deepEqual(items(f), ['leaf', 'onlyA', 'onlyB', 'shared']);
    pending.resolve([child('stale', 'A')]);
    await old;
    assert.deepEqual(items(f), ['leaf', 'onlyA', 'onlyB', 'shared']);
    f.plugin.removeRoot('B');
    await f.plugin.lastRefresh;
    assert.deepEqual(items(f), ['leaf', 'onlyA', 'shared']);
    assert.ok(f.modal.getItems().every(item => item.rootId === 'A'));
  } finally { pending.resolve([]); f.restore(); }
});

test('frontmatter callback rejects a selection invalidated while awaiting the writer', async () => {
  const f = fixture(async id => id === 'A' ? [child('one', 'A')] : []);
  try {
    await f.plugin.refreshFolderCache();
    const selected = f.modal.getItems()[0];
    const reached = deferred();
    const release = deferred();
    Object.assign(f.frontmatter, { title: 'Existing', googleDriveFolderUrl: 'https://example.test/old' });
    const original = structuredClone(f.frontmatter);
    let writes = 0;
    f.plugin.app.fileManager.processFrontMatter = async (_file, callback) => {
      reached.resolve();
      await release.promise;
      const parsed = structuredClone(f.frontmatter);
      callback(parsed);
      Object.assign(f.frontmatter, parsed);
      writes++;
    };
    const attach = f.plugin.attachFolderToFile({}, selected);
    await reached.promise;
    f.plugin.settings.roots[0].enabled = false;
    await f.plugin.refreshFolderCache();
    release.resolve();
    await attach;
    assert.equal(writes, 0);
    assert.deepEqual(f.frontmatter, original);
    assert.ok(!f.notices.some(text => text.startsWith('Attached:')));
  } finally { f.restore(); }
});

test('old success cannot finish a newer pending crawl', async () => {
  const oldRequest = deferred();
  const newRequest = deferred();
  const firstReached = deferred();
  const secondReached = deferred();
  let calls = 0;
  const f = fixture(async id => {
    if (id !== 'A') return [];
    if (++calls === 1) {
      firstReached.resolve();
      return oldRequest.promise;
    }
    secondReached.resolve();
    return newRequest.promise;
  });
  try {
    const old = f.plugin.refreshFolderCache();
    await firstReached.promise;
    const current = f.plugin.refreshFolderCache();
    await secondReached.promise;
    oldRequest.resolve([child('old', 'A')]);
    await old;
    assert.equal(f.plugin.folderCache.state, 'crawling');
    assert.deepEqual(items(f), []);
    assert.equal(f.modal.emptyStateText, 'Loading folder tree...');
    newRequest.resolve([child('new', 'A')]);
    await current;
    assert.equal(f.plugin.folderCache.state, 'idle');
    assert.deepEqual(items(f), ['new']);
  } finally { oldRequest.resolve([]); newRequest.resolve([]); f.restore(); }
});


test('attachment propagates unrelated frontmatter errors', async () => {
  const f = fixture(async id => id === 'A' ? [child('one', 'A')] : []);
  try {
    await f.plugin.refreshFolderCache();
    const failure = new Error('writer failure');
    f.plugin.app.fileManager.processFrontMatter = async () => { throw failure; };
    await assert.rejects(f.plugin.attachFolderToFile({}, f.modal.getItems()[0]), error => error === failure);
    assert.ok(!f.notices.some(text => text.startsWith('Attached:')));
  } finally { f.restore(); }
});

test('background crawl preserves the highlighted folder until the search changes', async () => {
  const reached = deferred();
  const release = deferred();
  const f = fixture(async id => {
    if (id === 'A') return [child('first', id), child('second', id)];
    if (id !== 'first') return [];
    reached.resolve();
    await release.promise;
    return [child('later', id)];
  });
  try {
    const crawl = f.plugin.refreshFolderCache();
    await reached.promise;
    f.modal.chooser.setSelectedItem(1);
    f.modal.resultContainerEl.scrollTop = 40;
    release.resolve();
    await crawl;
    assert.equal(f.modal.renderedOptions[f.modal.chooser.selectedItem].id, 'second');
    f.plugin.folderCache.notify();
    assert.equal(f.modal.renderedOptions[f.modal.chooser.selectedItem].id, 'second');
    assert.equal(f.modal.resultContainerEl.scrollTop, 40);
    assert.ok(f.modal.renderedOptions.some(item => item.id === 'later'));
    f.modal.query = 'later';
    f.modal.updateSuggestions();
    assert.deepEqual(f.modal.renderedOptions.map(item => item.id), ['later']);
  } finally { release.resolve(); f.restore(); }
});
