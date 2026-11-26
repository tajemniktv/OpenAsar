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
    window: { addEventListener() {} },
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
  observeMutations(Array.from({ length: 64 }, () => ({ type: 'childList', target, addedNodes: [] })));
  assert.equal(targetLookups, 0);
  assert.equal(idle.length, 0);
  const detached = { nodeType: 1, isConnected: false, matches: () => assert.fail('Ignored detached node was queried') };
  observeMutations(Array.from({ length: 64 }, () => ({ target, addedNodes: [detached] })));
  assert.equal(targetLookups, 1);
  assert.equal(idLookups, 0);
  assert.equal(idle.length, 0);

  let subtreeLookups = 0;
  const settings = {
    nodeType: 1, isConnected: true, matches: () => false, childElementCount: 1,
    querySelector() { subtreeLookups++; return null; }
  };
  observeMutations([{ target, addedNodes: [settings] }]);
  observeMutations([{ target, addedNodes: [settings] }]);
  assert.equal(idle.length, 1);
  assert.equal(subtreeLookups, 0);
  assert.equal(idLookups, 0);
  idle.shift()();
  assert.equal(subtreeLookups, 1);
});

test('renderer bounds overflow to one deferred lookup and widens it for mixed mutation targets', () => {
  const code = readFileSync(join(__dirname, '../src/mainWindow.js'), 'utf8')
    .replace('<version>', '"test"').replace('<notrack>', 'false').replace('<themesync>', 'false');
  const idle = [];
  let observeMutations, documentLookups = 0;
  runInNewContext(code, {
    window: { addEventListener() {} },
    document: {
      documentElement: {},
      hidden: false,
      querySelector() { documentLookups++; return null; },
      addEventListener() {}
    },
    MutationObserver: class {
      constructor(callback) { observeMutations = callback; }
      observe() {}
    },
    requestIdleCallback(callback) { idle.push(callback); }
  });

  let parentLookups = 0;
  const target = {
    nodeType: 1, isConnected: true, closest: () => null,
    querySelector() { parentLookups++; return null; }
  };
  const otherTarget = { ...target };
  const addedNodes = Array.from({ length: 64 }, () => ({
    nodeType: 1, isConnected: true, matches: () => false, childElementCount: 1,
    querySelector: () => assert.fail('Overflow must discard queued subtree queries')
  }));
  observeMutations([{ target, addedNodes }]);
  observeMutations([{ target, addedNodes }]);
  assert.equal(idle.length, 1);
  assert.equal(documentLookups, 1);
  assert.equal(parentLookups, 0);
  idle.shift()();
  assert.equal(documentLookups, 1);
  assert.equal(parentLookups, 1);

  observeMutations([{ target, addedNodes }]);
  observeMutations([{ target: otherTarget, addedNodes }]);
  assert.equal(idle.length, 1);
  idle.shift()();
  assert.equal(documentLookups, 2);
  assert.equal(parentLookups, 1);

  observeMutations([{ target, addedNodes }, { target: otherTarget, addedNodes }]);
  assert.equal(idle.length, 1);
  idle.shift()();
  assert.equal(documentLookups, 3);
  assert.equal(parentLookups, 1);
});

test('focus and visibility defer pending renderer work through a paint opportunity', async () => {
  const code = readFileSync(join(__dirname, '../src/mainWindow.js'), 'utf8')
    .replace('<version>', '"test"').replace('<notrack>', 'false').replace('<themesync>', 'true');
  const idle = [], frames = new Map(), timers = new Map(), windowEvents = new Map(), documentEvents = new Map();
  let scans = 0, styleReads = 0, nextId = 0;
  const schedule = (queue, callback) => {
    queue.set(++nextId, callback);
    return nextId;
  };
  const runFrame = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback();
  };
  const document = {
    documentElement: {}, body: {}, hidden: false,
    querySelector() { scans++; return null; },
    addEventListener(event, callback) { documentEvents.set(event, callback); }
  };
  runInNewContext(code, {
    window: { DiscordNative: { userDataCache: {} }, addEventListener(event, callback) { windowEvents.set(event, callback); } },
    document,
    MutationObserver: class { observe() {} },
    requestIdleCallback(callback) { idle.push(callback); },
    requestAnimationFrame: callback => schedule(frames, callback),
    cancelAnimationFrame: id => frames.delete(id),
    setTimeout: callback => schedule(timers, callback),
    clearTimeout: id => timers.delete(id),
    setInterval() {},
    getComputedStyle() { styleReads++; return { getPropertyValue: () => '#fff' }; }
  });

  windowEvents.get('focus')();
  idle.shift()(); // The initial theme read was already scheduled before focus changed.
  documentEvents.get('visibilitychange')();
  assert.equal(scans, 1);
  assert.equal(styleReads, 0);
  runFrame();
  await Promise.resolve();
  assert.equal(idle.length, 0);
  runFrame();
  await Promise.resolve();
  for (const callback of idle.splice(0)) callback();
  assert.equal(scans, 2);
  assert.equal(styleReads, 1);
  assert.equal(timers.size, 0);
  await Promise.resolve();
  await Promise.resolve();

  windowEvents.get('blur')();
  documentEvents.get('visibilitychange')();
  assert.equal(scans, 2);
  const [fallback] = timers.values();
  fallback(); // Occluded windows may not have another rendering opportunity.
  await Promise.resolve();
  for (const callback of idle.splice(0)) callback();
  assert.equal(scans, 3);
  assert.equal(frames.size, 0);
});
