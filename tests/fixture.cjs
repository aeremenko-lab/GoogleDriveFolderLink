const { EventEmitter } = require('node:events');
const { load } = require('./harness.cjs');
const refs = { accountId: 'a'.repeat(26), vaultId: 'b'.repeat(26), itemId: 'c'.repeat(26) };
const makeItem = (token = 'stored-sentinel') => ({ id: refs.itemId, category: 'API_CREDENTIAL', fields: [
  { label: 'client_id', value: 'id-sentinel' }, { label: 'client_secret', type: 'CONCEALED', value: 'secret-sentinel' },
  ...(token ? [{ label: 'refresh_token', type: 'CONCEALED', value: token }] : []), { label: 'note', value: 'note 😀' }
] });
function setup(item = makeItem()) {
  const state = { item, calls: [], requests: [], notices: [], failEdit: false, failSave: false, failGoogle: false, rotate: null };
  const spawn = (_exe, args, options) => {
    state.calls.push({ args, options });
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter(); child.kill = () => {};
    child.stdin.end = (input) => queueMicrotask(async () => {
      if (state.hook) await state.hook({ type: 'op', command: args[1], args });
      if (state.locked) { child.emit('close', 1); return; }
      if (input && state.failEdit) { child.stderr.emit('data', Buffer.from('provider-secret-sentinel')); child.emit('close', 1); return; }
      if (input) state.item = JSON.parse(input);
      child.stdout.emit('data', Buffer.from(JSON.stringify(state.item))); child.emit('close', 0);
    }); return child;
  };
  class Plugin { async loadData() { return this.data; } async saveData(value) { if (state.hook) await state.hook({ type: 'save', value: structuredClone(value) }); if (state.failSave) throw new Error('private-save-sentinel'); this.saved = structuredClone(value); } }
  let callback;
  const http = { createServer(handler) { callback = handler; return { listen(_port, _host, cb) { cb(); }, address() { return { port: 34567 }; }, close() {}, on() {} }; } };
  const obsidian = { Plugin, PluginSettingTab: class {}, FuzzySuggestModal: class {}, SuggestModal: class {}, Notice: class { constructor(text) { state.notices.push(text); } }, requestUrl: async options => {
    state.requests.push(options);
    if (state.hook) await state.hook({ type: 'request', options });
    if (options.url.includes('/token')) {
      if (state.failGoogle || state.requests.filter(r => r.url.includes('/token')).length === state.failGoogleAt) throw new Error('private-google-sentinel');
      const request = new URLSearchParams(options.body);
      if (request.get('grant_type') === 'authorization_code') return { json: { access_token: 'access-sentinel', refresh_token: 'connect-sentinel', expires_in: 3600 } };
      const token = request.get('refresh_token');
      if (state.validToken && token !== state.validToken) throw new Error('invalid-grant-sentinel');
      const rotation = state.rotate;
      if (rotation) { state.validToken = rotation; state.rotate = null; }
      return { json: { access_token: 'access-sentinel', expires_in: 3600, refresh_token: rotation || undefined } };
    }
    if (options.url.includes('/about')) return { json: { user: { emailAddress: 'user@example.test' } } };
    return { json: { files: [] } };
  } };
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const oldWindow = global.window, oldActive = global.activeWindow;
  global.window = { open(authUrl) { const state = new URL(authUrl).searchParams.get('state'); queueMicrotask(() => callback({ method: 'GET', url: '/oauth2callback?code=fixture-code&state=' + state }, { writeHead() {}, end() {} })); } };
  global.activeWindow = { setTimeout() { return 1; } };
  const { default: Main } = load('src/main.ts', { obsidian, http, child_process: { spawn }, 'fs/promises': { access: async () => {} } });
  state.plugin = new Main(); state.plugin.data = { ...refs, roots: [], connected: false };
  state.restore = () => { Object.defineProperty(process, 'platform', original); global.window = oldWindow; global.activeWindow = oldActive; };
  return state;
}
module.exports = { setup, refs, makeItem };
