const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

function load(file, dependencies, globals) {
  const module = { exports: {} };
  const code = readFileSync(join(__dirname, '..', 'src', file), 'utf8');
  runInNewContext(code, {
    module,
    exports: module.exports,
    require: name => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name),
    __filename: join('resources', 'app.asar', file),
    Buffer, URL, setTimeout, clearTimeout,
    process: { platform: 'win32', env: {}, pid: 11, nextTick: process.nextTick },
    log() {},
    ...globals
  }, { filename: file });
  return module.exports;
}

async function desktopStartup({ savedEndpoint, environmentEndpoint } = {}) {
  const app = new EventEmitter();
  Object.assign(app, {
    setVersion() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve()
  });
  const splash = { events: new EventEmitter(), ready: 0,
    initSplash() { this.events.emit('APP_SHOULD_LAUNCH'); }, pageReady() { this.ready++; }
  };
  const coreGlobals = {};
  load('bootstrap.js', {
    electron: { app },
    fs: { readFileSync: () => '' },
    './utils/buildInfo': { version: '1.0.1', releaseChannel: 'stable' },
    './Constants': {},
    './splash': splash,
    './updater/updater': {},
    './updater/moduleUpdater': { init() {} },
    './autoStart': {},
    './appSettings': {},
    './paths': {},
    discord_desktop_core: { startup() {} }
  }, {
    __dirname: 'app', global: coreGlobals, oaVersion: '1.0.0', oaConfig: { noTrack: false },
    settings: { get: (key, fallback) => key === 'WEBAPP_ENDPOINT' ? savedEndpoint : fallback },
    process: { platform: 'win32', env: { DISCORD_WEBAPP_ENDPOINT: environmentEndpoint }, on() {} }
  })();
  await new Promise(setImmediate);
  return {
    splash, coreGlobals,
    createWindow(id) {
      const webContents = new EventEmitter();
      webContents.executeJavaScript = async () => {};
      app.emit('browser-window-created', {}, { id, resizable: true, webContents });
      return url => { webContents.getURL = () => url; webContents.emit('dom-ready'); };
    }
  };
}

test('only the desktop-core primary web app can dismiss the splash at DOM ready', async () => {
  const f = await desktopStartup();
  const primary = f.createWindow(1);
  const secondary = f.createWindow(2);
  secondary('https://example.org/');
  f.coreGlobals.mainWindowId = 1;
  secondary('https://discord.com/channels/@me');
  primary('about:blank');
  primary('https://discord.com.example.org/');
  assert.equal(f.splash.ready, 0);
  primary('https://discord.com/channels/@me');
  assert.equal(f.splash.ready, 1);
});

test('the splash keeps early web app readiness for legacy cores and custom endpoints', async () => {
  const legacy = await desktopStartup();
  legacy.createWindow(1)('https://discordapp.com/channels/@me');
  assert.equal(legacy.splash.ready, 1);

  const configured = await desktopStartup({ savedEndpoint: 'http://localhost:8000', environmentEndpoint: 'http://localhost:8080' });
  const mainFrame = configured.createWindow(1);
  mainFrame('http://localhost:8000/channels/@me');
  assert.equal(configured.splash.ready, 0);
  mainFrame('http://localhost:8080/channels/@me');
  assert.equal(configured.splash.ready, 1);
});

function splashFixture(checkForUpdates, quickstart = false) {
  const timers = new Map();
  const states = [];
  const counts = { created: 0, launch: 0, shown: 0, hide: 0, close: 0, quit: 0 };
  const win = new EventEmitter();
  win.webContents = new EventEmitter();
  win.webContents.send = (_name, state) => states.push(state);
  win.setSkipTaskbar = () => {};
  win.hide = () => counts.hide++;
  win.close = () => { counts.close++; win.emit('closed'); };

  const ipcMain = new EventEmitter();
  const updateEvents = new EventEmitter();
  const splash = load('splash/index.js', {
    electron: { ipcMain, app: { quit: () => counts.quit++ } },
    '../updater/moduleUpdater': { events: updateEvents, checkForUpdates: () => checkForUpdates(updateEvents, counts) },
    '../updater/updater': { getUpdater: () => null },
    '../utils/win': () => { counts.created++; return win; }
  }, {
    oaConfig: { quickstart },
    setTimeout: (callback, duration) => {
      const id = Symbol();
      timers.set(id, { callback, duration });
      return id;
    },
    clearTimeout: id => timers.delete(id)
  });
  splash.events.on('APP_SHOULD_LAUNCH', () => counts.launch++);
  splash.events.on('APP_SHOULD_SHOW', () => counts.shown++);
  const invokeTimers = duration => {
    for (const [id, timer] of timers) {
      if (timer.duration === duration) { timers.delete(id); timer.callback(); }
    }
  };
  return { splash, win, ipcMain, updateEvents, counts, timers, states, invokeTimers };
}

test('splash handles a synchronous update result and only announces the main window once', async () => {
  const f = splashFixture((events, counts) => {
    assert.equal(counts.created, 1);
    events.emit('checked', { count: 0 });
  });
  const otherListener = () => {};
  f.updateEvents.on('installed', otherListener);
  f.splash.initSplash(false);
  assert.equal(f.counts.launch, 1);
  assert.equal(f.states.at(-1).status, 'starting');
  assert.deepEqual(f.updateEvents.listeners('installed'), [otherListener]);
  assert.equal(f.timers.size, 0);
  f.splash.pageReady();
  f.splash.pageReady();
  await new Promise(setImmediate);
  f.invokeTimers(100);
  assert.equal(f.counts.shown, 1);
  assert.equal(f.counts.close, 1);
  assert.equal(f.counts.quit, 0);
});

test('quickstart can show a slow main window after the updater already requested launch', async () => {
  const f = splashFixture(events => events.emit('checked', { count: 0 }), true);
  const listener = () => {};
  f.updateEvents.on('installed', listener);
  f.splash.initSplash(false);
  assert.equal(f.counts.launch, 1);
  f.invokeTimers(300);
  f.invokeTimers(100);
  await new Promise(setImmediate);
  assert.equal(f.counts.launch, 1);
  assert.equal(f.counts.shown, 1);
  assert.equal(f.counts.close, 1);
  assert.deepEqual(f.updateEvents.listeners('installed'), [listener]);
});

test('splash deduplicates failed update retries and removes its IPC handlers on close', async () => {
  const f = splashFixture(() => Promise.reject(new Error('Unavailable')));
  f.splash.initSplash(false);
  await new Promise(setImmediate);
  f.updateEvents.emit('checked', { failed: true });
  assert.deepEqual([...f.timers.values()].map(timer => timer.duration), [10000]);
  assert.equal(f.states.at(-1).status, 'fail');
  f.ipcMain.emit('ss', { sender: {}, senderFrame: { parent: null } });
  f.ipcMain.emit('sq', { sender: f.win.webContents, senderFrame: { parent: {} } });
  assert.equal(f.counts.launch, 0);
  assert.equal(f.counts.quit, 0);
  f.ipcMain.emit('ss', { sender: f.win.webContents, senderFrame: { parent: null } });
  assert.equal(f.counts.launch, 1);
  assert.equal(f.timers.size, 0);
  f.splash.pageReady();
  f.invokeTimers(100);
  assert.equal(f.ipcMain.listenerCount('ss'), 0);
  assert.equal(f.ipcMain.listenerCount('sq'), 0);
});

function makeArchive() {
  const source = Buffer.from('{"main":"index.js"}');
  const index = Buffer.from('module.exports = 1;');
  const header = Buffer.from(JSON.stringify({ files: {
    'package.json': { size: source.length, offset: '0' },
    'index.js': { size: index.length, offset: String(source.length) }
  } }));
  const padded = Math.ceil(header.length / 4) * 4;
  const data = Buffer.alloc(16 + padded);
  data.writeUInt32LE(4);
  data.writeUInt32LE(8 + padded, 4);
  data.writeUInt32LE(4 + padded, 8);
  data.writeUInt32LE(header.length, 12);
  header.copy(data, 16);
  return Buffer.concat([data, source, index]);
}

function updaterFixture(replies, failRename = false, disable = false) {
  const actions = [];
  const requests = [];
  const updater = load('asarUpdate.js', {
    https: {
      get(url, callback) {
        requests.push(url);
        const reply = replies.shift();
        const request = new EventEmitter();
        request.destroy = error => request.emit('error', error);
        queueMicrotask(() => {
          if (reply instanceof Error) { request.emit('error', reply); return; }
          const response = new EventEmitter();
          response.statusCode = reply.status ?? 200;
          response.headers = reply.headers ?? {};
          response.resume = () => {};
          callback(response);
          if (reply.body) response.emit('data', reply.body);
          response.emit('end');
        });
        return request;
      }
    },
    'original-fs': { promises: {
      writeFile: async (path, buffer) => actions.push(['write', path, buffer]),
      rename: async (from, to) => {
        actions.push(['rename', from, to]);
        if (failRename) throw new Error('Archive is locked');
      },
      unlink: async path => actions.push(['unlink', path])
    } }
  }, { global: { oaDisableAutoUpdate: disable, oaUpdateChannel: 'rolling-nightly' }, oaVersion: 'dev-fixture' });
  return { updater, requests, actions };
}

test('OpenAsar update retries after a request failure and stages a valid redirected archive', async () => {
  const archive = makeArchive();
  const f = updaterFixture([
    new Error('Unavailable'),
    { status: 302, headers: { location: '/release-asset' } },
    { body: archive }
  ]);
  const first = f.updater();
  const second = f.updater('skunkworks');
  assert.equal(await first, false);
  assert.equal(await second, true);
  assert.match(f.requests[0].pathname, /\/rolling-nightly\/app\.asar$/);
  assert.match(f.requests[1].pathname, /\/skunkworks\/app\.asar$/);
  assert.equal(f.requests[2].pathname, '/release-asset');
  const archivePath = join('resources', 'app.asar');
  const stage = archivePath + '.11.update';
  assert.deepEqual(f.actions.slice(1), [['write', stage, archive], ['rename', stage, archivePath]]);
});

test('OpenAsar update leaves the installed archive alone on HTTP, truncation, and rename failures', async () => {
  const archive = makeArchive();
  for (const reply of [{ status: 404, body: archive }, { body: archive.subarray(0, -1) }]) {
    const f = updaterFixture([reply]);
    assert.equal(await f.updater(), false);
    assert.ok(f.actions.every(([action]) => action === 'unlink'));
  }
  const locked = updaterFixture([{ body: archive }], true);
  assert.equal(await locked.updater(), false);
  assert.deepEqual(locked.actions.map(([action]) => action), ['write', 'rename', 'unlink']);
  const disabled = updaterFixture([], false, true);
  assert.equal(await disabled.updater('skunkworks'), false);
  assert.deepEqual(disabled.requests, []);
});
