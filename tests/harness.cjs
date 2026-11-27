const { buildSync } = require('esbuild');
const Module = require('node:module');
function load(entry, mocks = {}) {
  const result = buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['obsidian'] });
  const mod = new Module(entry, module);
  mod.filename = require('node:path').resolve(entry);
  mod.paths = module.paths;
  mod.require = (name) => name in mocks ? mocks[name] : require(name);
  mod._compile(result.outputFiles[0].text, mod.filename);
  return mod.exports;
}
module.exports = { load };
