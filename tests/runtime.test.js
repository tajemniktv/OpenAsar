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
