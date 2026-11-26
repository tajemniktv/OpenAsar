const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

test('reused module lookup order refreshes when any search root changes', () => {
  const parent = { paths: ['local', 'common'] };
  let nativePath = 'global';
  const nodeModule = {
    globalPaths: ['discord', 'common'],
    _resolveLookupPaths(_request, owner) {
      return [...owner.paths, nativePath];
    }
  };
  require('../src/utils/modulePaths')(nodeModule);

  const lookup = () => nodeModule._resolveLookupPaths('discord_voice', parent);
  const paths = lookup();
  assert.deepEqual(paths, ['local', 'common', 'discord', 'global']);
  paths.push('temporary');
  assert.deepEqual(lookup(), ['local', 'common', 'discord', 'global']);

  nodeModule.globalPaths[0] = 'updated-discord';
  nativePath = 'updated-global';
  assert.deepEqual(lookup(), ['local', 'common', 'updated-discord', 'updated-global']);
  parent.paths.reverse();
  assert.deepEqual(lookup(), ['common', 'local', 'updated-discord', 'updated-global']);
});

test('normal CORS responses bypass repair while exact allowed-origin duplicates are still normalized', () => {
  const normalize = require('../src/utils/deduplicateCorsHeaders').normalize;
  const origin = 'https://example.test';
  assert.equal(normalize({ 'x-custom-origin': [origin, origin] }), null);
  assert.equal(normalize({ 'Access-Control-Allow-Origin': origin }), null);
  assert.equal(normalize({ 'Access-Control-Allow-Origin': [origin] }), null);
  assert.deepEqual(normalize({ 'Access-Control-Allow-Origin': [origin + ', ' + origin], Vary: ['Origin'] }), {
    Vary: ['Origin'], 'Access-Control-Allow-Origin': [origin]
  });
  assert.equal(normalize({ 'Access-Control-Allow-Origin': [origin], 'access-control-allow-origin': 'https://other.test' }), null);
  assert.equal(normalize({ 'Access-Control-Allow-Origin': [origin + '/', origin + '/'] }), null);
  assert.equal(normalize({ 'Access-Control-Allow-Origin': [origin + ', ' + origin + ','] }), null);
});

test('renderer searches each connected mutation target once and keeps deferred settings detection', () => {
  const code = readFileSync(join(__dirname, '../src/mainWindow.js'), 'utf8')
    .replace('<version>', '"test"').replace('<notrack>', 'false').replace('<themesync>', 'false');
  let observeMutations, targetLookups = 0, idLookups = 0;
  const idle = [];
  runInNewContext(code, {
    window: {},
    document: {
      documentElement: {},
      hidden: false,
      querySelector() { return null; },
      getElementById() { idLookups++; return null; },
      addEventListener() {}
    },
    MutationObserver: class {
      constructor(callback) { observeMutations = callback; }
      observe() {}
    },
    requestIdleCallback(callback) { idle.push(callback); }
  });

  const target = { nodeType: 1, isConnected: true, closest() { targetLookups++; return null; } };
  const detached = { nodeType: 1, isConnected: false, matches: () => assert.fail('Ignored detached node was queried') };
  observeMutations(Array.from({ length: 64 }, () => ({ target, addedNodes: [detached] })));
  assert.equal(targetLookups, 1);
  assert.equal(idLookups, 0);
  assert.equal(idle.length, 0);

  const settings = { nodeType: 1, isConnected: true, matches: () => false, childElementCount: 1, querySelector: () => ({}) };
  observeMutations([{ target, addedNodes: [settings] }]);
  observeMutations([{ target, addedNodes: [settings] }]);
  assert.equal(idle.length, 1);
  assert.equal(idLookups, 0);
});
