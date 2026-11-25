const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

function load(file, dependencies, globals = {}) {
  const code = readFileSync(join(__dirname, '..', 'src', file), 'utf8');
  const module = { exports: {} };
  runInNewContext(code, {
    module,
    exports: module.exports,
    require: name => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name),
    process: { platform: 'win32', execPath: 'discord.exe' },
    log() {},
    ...globals
  }, { filename: file });
  return module.exports;
}

test('performance preset preserves explicit feature lists and values containing equals', () => {
  const switches = new Map([
    ['enable-features', 'CanvasOopRasterization,UserFeature'],
    ['disable-features', 'DisableThis,Vulkan']
  ]);
  const commandLine = {
    getSwitchValue: key => switches.get(key) ?? '',
    appendSwitch: (key, value) => switches.set(key, value)
  };
  load('cmdSwitches.js', { electron: { app: { commandLine } }, './paths': {} }, {
    oaConfig: { cmdPreset: 'perf', customFlags: '--test=value=rest --enable-features=CustomFeature' }
  })();

  const enabled = switches.get('enable-features').split(',');
  assert.equal(switches.get('test'), 'value=rest');
  assert.ok(enabled.includes('UserFeature'));
  assert.ok(enabled.includes('CustomFeature'));
  assert.equal(enabled.filter(name => name === 'CanvasOopRasterization').length, 1);
  assert.ok(!enabled.includes('EnableDrDc'));
  assert.ok(switches.get('disable-features').split(',').includes('DisableThis'));
  assert.equal(switches.get('disable-features').split(',').filter(name => name === 'Vulkan').length, 1);
});

test('native updater records paths preloaded into the Node search list', () => {
  const host = join('root', 'app-1.0.0');
  const searchPath = join(host, 'modules', 'discord_voice-1');
  const nodeModule = { globalPaths: [searchPath] };
  const { Updater } = load('updater/updater.js', {
    module: nodeModule,
    electron: {},
    '../paths': {}
  });
  const updater = new Updater({ root_path: 'root', nativeUpdaterModule: { Updater: class {} } });
  updater.committedHostVersion = [1, 0, 0];
  updater._commitModulesInner({ current_modules: { discord_voice: 1, discord_media: 2 } });
  updater._commitModulesInner({ current_modules: { discord_voice: 1, discord_media: 2 } });

  assert.equal(updater.committedModulePaths.get('discord_voice'), join(searchPath, 'discord_voice'));
  assert.equal(updater.committedModulePaths.get('discord_media'), join(host, 'modules', 'discord_media-2', 'discord_media'));
  assert.deepEqual(nodeModule.globalPaths, [join(host, 'modules', 'discord_media-2'), searchPath]);
});

test('Discord module lookups keep parent paths bounded and see newly committed roots', () => {
  const lowerPriority = join('global', 'node_modules');
  const relativePaths = ['application'];
  const parent = { paths: ['local'] };
  const module = {
    globalPaths: ['discord-module', lowerPriority],
    _resolveLookupPaths(request, parent) {
      if (request === 'node:path') return null;
      if (request.startsWith('./')) return relativePaths;
      return [...parent.paths, lowerPriority];
    }
  };
  require('../src/utils/modulePaths')(module);
  const originalPaths = parent.paths;
  for (let i = 0; i < 1000; i++) {
    assert.deepEqual(module._resolveLookupPaths('discord_voice', parent), ['local', 'discord-module', lowerPriority]);
  }
  assert.equal(parent.paths, originalPaths);
  assert.deepEqual(parent.paths, ['local']);
  assert.equal(module._resolveLookupPaths('./splash', parent), relativePaths);
  assert.equal(module._resolveLookupPaths('node:path', parent), null);
  module.globalPaths.unshift('updated-module');
  assert.deepEqual(module._resolveLookupPaths('discord_voice', parent), ['local', 'updated-module', 'discord-module', lowerPriority]);
});

function legacyUpdater(skipModule, readOnly = false) {
  const pending = join('profile', 'modules', 'pending');
  const actions = [];
  const blocked = path => {
    actions.push(['mkdir', path]);
    if (readOnly) throw new Error('Read-only');
  };
  const autoUpdater = new EventEmitter();
  autoUpdater.setFeedURL = () => {};
  autoUpdater.quitAndInstall = () => {};
  const updater = load('updater/moduleUpdater.js', {
    fs: {
      mkdirSync: blocked,
      rmSync: path => actions.push(['purge', path]),
      readFileSync: () => '{"existing":{"installedVersion":1}}',
      createWriteStream: path => {
        actions.push(['write', path]);
        const file = new EventEmitter();
        queueMicrotask(() => file.emit('error', new Error('Test stops after opening the download file')));
        return file;
      }
    },
    module: { globalPaths: [] },
    electron: { autoUpdater },
    https: { get: (_url, respond) => respond({ headers: {} }) },
    '../paths': { getUserDataVersioned: () => 'profile' },
    '../utils/buildInfo': {}
  }, { settings: { get: () => skipModule } });
  updater.init('https://updates.invalid', { releaseChannel: 'stable', version: '1.0.0' });
  return { updater, actions, pending };
}

test('disabled legacy updates skip pending cleanup and prepare explicit downloads lazily', async () => {
  const { updater, actions, pending } = legacyUpdater(true);
  assert.deepEqual(actions, []);
  assert.equal(updater.install('existing', false), true);
  assert.deepEqual(actions, []);
  await updater.install('optional', false, { version: 2 });
  assert.deepEqual(actions, [['mkdir', pending], ['write', join(pending, 'optional-2.zip')]]);
});

test('read-only legacy install reports an explicit download failure', async () => {
  const { updater, actions, pending } = legacyUpdater(true, true);
  const failures = [];
  updater.events.on('installed-module', ({ name, succeeded }) => failures.push([name, succeeded]));
  assert.deepEqual(actions, []);
  assert.equal(await updater.install('optional', false, { version: 2 }), false);
  assert.deepEqual(actions, [['mkdir', pending]]);
  assert.deepEqual(failures, [['optional', false]]);
});

test('enabled legacy updates keep the pending cleanup at startup', () => {
  const { actions, pending } = legacyUpdater(false);
  assert.deepEqual(actions, [['purge', pending], ['mkdir', pending]]);
});

test('thumbnail cap scales picker previews and leaves other requests alone', () => {
  const desktopCapturer = {
    getSources(options) { return { options, receiver: this }; }
  };
  require('../src/utils/desktopCapture')(desktopCapturer);
  const picker = { types: ['window'], fetchWindowIcons: true, thumbnailSize: { width: 1920, height: 1080 } };
  const capped = desktopCapturer.getSources(picker);
  assert.deepEqual(capped.options, { ...picker, thumbnailSize: { width: 480, height: 270 } });
  assert.equal(capped.receiver, desktopCapturer);
  assert.deepEqual(picker.thumbnailSize, { width: 1920, height: 1080 });

  for (const options of [
    { ...picker, fetchWindowIcons: false },
    { ...picker, thumbnailSize: { width: 0, height: 0 } },
    { ...picker, thumbnailSize: { width: 160, height: 90 } },
    { ...picker, thumbnailSize: undefined }
  ]) assert.equal(desktopCapturer.getSources(options).options, options);
  const portrait = desktopCapturer.getSources({ ...picker, thumbnailSize: { width: 600, height: 1200 } });
  assert.deepEqual(portrait.options.thumbnailSize, { width: 135, height: 270 });
});

test('saving OpenAsar settings merges pending edits with external writes and retries atomically', () => {
  const profile = 'profile';
  let disk = '{"openasar":{"css":"old","noTrack":true},"other":"old"}';
  let staged;
  let failRename = true;
  const { getSettings } = load('appSettings.js', {
    fs: {
      readFileSync: () => disk,
      writeFileSync(path, value) { assert.equal(path, join(profile, 'settings.json.1.tmp')); staged = value; },
      renameSync() { if (failRename) throw new Error('File locked'); disk = staged; },
      unlinkSync() { staged = null; }
    },
    './paths': { getUserData: () => profile }
  }, { process: { pid: 1 } });
  const settings = getSettings();
  settings.set('openasar', { ...settings.get('openasar'), css: 'new' });
  disk = '{"openasar":{"css":"old","noTrack":false},"other":"external"}';
  assert.equal(settings.save(), false);
  assert.equal(JSON.parse(disk).openasar.css, 'old');
  failRename = false;
  assert.equal(settings.save(), true);
  assert.deepEqual(JSON.parse(disk), { openasar: {css: 'new', noTrack: false}, other: 'external' });
  assert.equal(settings.get('openasar').noTrack, false);
});

test('CORS repair collapses only duplicate concrete matching origins', () => {
  const { normalize } = require('../src/utils/deduplicateCorsHeaders');
  const origin = 'https://example.test';
  const input = { 'Access-Control-Allow-Origin': [origin], 'access-control-allow-origin': [origin + ', ' + origin], 'X-Other': ['value'] };
  assert.deepEqual(normalize(input), { 'Access-Control-Allow-Origin': [origin], 'X-Other': ['value'] });
  assert.equal(input['access-control-allow-origin'].length, 1);
  for (const values of [[origin], [origin, 'https://other.test'], ['*', '*'], ['null', 'null'], [origin, ''], [origin, null]]) {
    assert.equal(normalize({ 'Access-Control-Allow-Origin': values }), null);
  }
});

test('CORS repair preserves a mod filter, cancellation, and other sessions', () => {
  const { install } = require('../src/utils/deduplicateCorsHeaders');
  const app = new EventEmitter();
  app.isReady = () => true;
  const calls = [];
  const session = () => ({ webRequest: { onHeadersReceived(...args) { calls.push(args); } } });
  const defaultSession = session();
  const authSession = session();
  install(app, { defaultSession });
  app.emit('session-created', authSession);
  const filter = { urls: ['https://example.test/*'] };
  const blocked = (_details, done) => done({ cancel: true });
  authSession.webRequest.onHeadersReceived(filter, blocked);
  assert.equal(calls.at(-1)[1], blocked);
  defaultSession.webRequest.onHeadersReceived(filter, blocked);
  const [registeredFilter, listener] = calls.at(-1);
  assert.equal(registeredFilter, filter);
  listener({ responseHeaders: {} }, result => assert.deepEqual(result, { cancel: true }));
  defaultSession.webRequest.onHeadersReceived(null);
  assert.deepEqual(calls.at(-1), [null]);
});

test('renderer diagnostics retains timings and safe identifiers and drops raw content', () => {
  const { decodeRendererEvent } = require('../src/utils/diagnostics');
  const result = decodeRendererEvent({
    type: 'renderer-frame', durationMs: 680, at: 1234, view: '/channels/private',
    blockingMs: 600, postLayoutStartMs: 500, scriptMs: 160, inputText: 'discard-me',
    scripts: [
      { owner: 'discord-webpack', id: '123456', offset: 74, entryPoint: 'event-listener', durationMs: 116, sourceURL: 'https://external.invalid/private' },
      { owner: 'external', id: 'private', entryPoint: 'private', durationMs: 21 },
      { owner: 'discord', id: 'abcdef1234', durationMs: 20, offset: -1 }
    ]
  });
  assert.equal(result.view, 'unknown');
  assert.equal(result.dominantWork, 'style-layout-or-render');
  assert.equal(result.scripts[0].id, '123456');
  assert.equal(result.scripts[0].offset, 74);
  assert.equal(result.scripts[1].id, undefined);
  assert.equal(result.scripts[1].entryPoint, 'unknown');
  assert.equal(result.scripts[2].offset, undefined);
  assert.doesNotMatch(JSON.stringify(result), /private|discard-me/);

  const input = decodeRendererEvent({ type: 'renderer-input', durationMs: 280, at: 1234, input: 'keyboard', inputDelayMs: 200, processingMs: 50, presentationMs: 30 });
  assert.equal(input.dominantDelay, 'input-queue');
  assert.equal(decodeRendererEvent({ type: 'renderer-frame', at: 1234, durationMs: 79 }), null);
  assert.equal(decodeRendererEvent({ type: 'renderer-resource', at: 1234, durationMs: 800 }), null);
});

test('renderer recorder captures buffered entries, caps each batch and discards request paths', () => {
  const receive = new Map();
  const timers = [];
  const reports = [];
  class Observer {
    static supportedEntryTypes = ['long-animation-frame', 'event', 'resource'];
    constructor(callback) { this.callback = callback; }
    observe(options) {
      assert.equal(options.buffered, true);
      receive.set(options.type, entries => this.callback({ getEntries: () => entries }));
    }
  }
  load('utils/rendererDiagnostics.js', {}, {
    URL, PerformanceObserver: Observer, performance: { timeOrigin: 10000 },
    location: { pathname: '/channels/private' }, document: { getElementById: () => null },
    setTimeout(callback) { timers.push(callback); return timers.length; }, clearTimeout() {},
    window: { addEventListener() {}, DiscordNative: { ipc: { send(_name, batch) { reports.push(batch.openAsarDiagnostics); } } } }
  });
  receive.get('long-animation-frame')(Array.from({ length: 8 }, (_, i) => ({
    startTime: 300 + i * 100, duration: 80 + i * 20, renderStart: 340 + i * 100, styleAndLayoutStart: 350 + i * 100,
    blockingDuration: 44, firstUIEventTimestamp: 250,
    scripts: [{ sourceURL: 'file:///VencordRenderer', sourceCharPosition: 222, duration: 70, forcedStyleAndLayoutDuration: 30 }]
  })));
  receive.get('event')([{ name: 'keyup', startTime: 300, processingStart: 450, processingEnd: 470, interactionId: 19, duration: 200 }]);
  receive.get('resource')([{
    name: 'https://discord.com/api/v9/channels/private/messages?token=private', startTime: 400, duration: 1500,
    requestStart: 450, responseStart: 1750, responseEnd: 1900
  }]);
  assert.equal(timers.length, 1);
  timers[0]();
  const batch = reports[0];
  assert.equal(batch.omitted, 4);
  assert.equal(batch.events.length, 6);
  assert.equal(batch.events[0].durationMs, 220);
  assert.equal(batch.events[0].scripts[0].owner, 'equicord-vencord');
  assert.equal(batch.events[0].scripts[0].offset, 222);
  assert.equal(batch.events[4].inputDelayMs, 150);
  assert.equal(batch.events[5].resource, 'discord-api');
  assert.equal(batch.events[5].responseWaitMs, 1300);
  assert.doesNotMatch(JSON.stringify(batch), /token|private|keyup/);
});
