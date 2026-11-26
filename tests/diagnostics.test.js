const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs').promises;
const { readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: wait } = require('node:timers/promises');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const createJournal = require('../src/utils/diagnosticsJournal');
const createDiagnostics = require('../src/utils/diagnostics');
const { navigationFor, matchFrameInput, matchCpuIncident, presentationFor } = require('../src/utils/diagnosticsCorrelation');

const within = async predicate => {
  for (let attempt = 0; attempt < 120; attempt++) {
    const result = await predicate();
    if (result) return result;
    await wait(20);
  }
  assert.fail('The diagnostics fixture did not publish in time');
};

const newProfile = async t => {
  const folder = await fs.mkdtemp(join(tmpdir(), 'openasar-diagnostics-test-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return folder;
};

test('diagnostic history keeps the prior schema-2 report and a bounded set of sessions', async t => {
  const profile = await newProfile(t);
  const latest = join(profile, 'openasar-diagnostics.json');
  const directory = join(profile, 'openasar-diagnostics-history');
  const started = Date.now();
  const oldReport = { schemaVersion: 2, sessionStartedAt: new Date(started - 1).toISOString(), counts: { 'renderer-frame': 15 } };
  await fs.mkdir(directory);
  await fs.writeFile(latest, JSON.stringify(oldReport));
  await fs.writeFile(join(directory, 'unrelated.txt'), 'keep');
  for (let i = 2; i <= 10; i++) await fs.writeFile(join(directory, (started - i) + '-010203040506.report.json'), '{}');

  const errors = [];
  const journal = createJournal(profile, started, error => errors.push(error));
  await journal.writeReport({ schemaVersion: 3, id: journal.id });
  journal.append({ seq: 1, type: 'renderer-exit' }, true);
  journal.close();
  const reports = (await fs.readdir(directory)).filter(name => name.endsWith('.report.json'));
  assert.equal(reports.length, 8);
  const preserved = reports.find(name => name.startsWith(String(started - 1) + '-'));
  assert.ok(preserved, 'the schema-2 report is archived before the latest report is replaced');
  assert.deepEqual(JSON.parse(await fs.readFile(join(directory, preserved), 'utf8')), oldReport);
  assert.equal(JSON.parse(await fs.readFile(latest, 'utf8')).schemaVersion, 3);
  assert.equal(await fs.readFile(join(directory, 'unrelated.txt'), 'utf8'), 'keep');
  const tail = await fs.readFile(join(directory, journal.id + '.tail.ndjson'), 'utf8');
  assert.equal(JSON.parse(tail.trim()).seq, 1);
  assert.deepEqual(errors, []);
});

test('journal rotates details and keeps the most recent complete segments', async t => {
  const profile = await newProfile(t);
  const directory = join(profile, 'openasar-diagnostics-history');
  const errors = [];
  const journal = createJournal(profile, Date.now(), error => errors.push(error));
  await journal.writeReport({ schemaVersion: 3 });

  const journalEntries = async () => {
    const files = (await fs.readdir(directory)).filter(name => /^.+\.\d+\.ndjson$/.test(name));
    const results = await Promise.allSettled(files.map(name => fs.readFile(join(directory, name), 'utf8')));
    return results.filter(result => result.status === 'fulfilled').map(result => result.value);
  };

  for (let group = 0; group < 11; group++) {
    const last = (group + 1) * 32;
    for (let seq = last - 31; seq <= last; seq++) journal.append({ seq, value: 'x'.repeat(7300) });
    await within(async () => (await journalEntries()).some(file => file.includes('"seq":' + last + ',')));
  }
  const segments = await within(async () => {
    const files = await journalEntries();
    return files.length === 4 && files;
  });
  assert.ok(segments.every(file => Buffer.byteLength(file) <= 512 * 1024));
  assert.ok(segments.some(file => file.includes('"seq":352,')));
  assert.ok(segments.every(file => !file.includes('"seq":1,')));
  assert.deepEqual(errors, []);
  journal.close();
});

test('navigation and renderer input correlation follow occurrence times', () => {
  const timeline = [{ id: 1, at: 50, view: 'channel' }, { id: 2, at: 200, view: 'friends' }];
  assert.deepEqual(navigationFor(timeline, 160, 350, 400, 'friends'), { navigation: 1, navigationDuring: 2, view: 'channel' });
  const frame = { window: 1, document: 2, sinceStartMs: 100, durationMs: 300, firstInputSinceStartMs: 90 };
  assert.equal(matchFrameInput(frame, { window: 1, document: 2, sinceStartMs: 90, durationMs: 320 }), 'first-input-timestamp');
  assert.equal(matchFrameInput(frame, { window: 1, document: 3, sinceStartMs: 90, durationMs: 320 }), null);
  assert.equal(matchFrameInput(frame, { window: 1, document: 2, sinceStartMs: 110, durationMs: 310, processingStartSinceStartMs: 120, processingEndSinceStartMs: 300 }), 'handler-overlap');
});

test('frame presentation correlation keeps measured paint, estimated next paint, and layout intervals distinct', () => {
  const frame = { sinceStartMs: 100, durationMs: 200, beforeRenderMs: 120, postLayoutStartMs: 50,
    paintSinceStartMs: 300, presentedSinceStartMs: 340 };
  const input = { sinceStartMs: 90, durationMs: 248, processingEndSinceStartMs: 200 };
  assert.deepEqual(presentationFor(frame, input), {
    frameOverlapMs: 100, beforeRenderOverlapMs: 20, preStyleLayoutOverlapMs: 30,
    afterStyleLayoutStartOverlapMs: 50, frameEndToEstimatedNextPaintMs: 38, paintToMatchedPresentationMs: 40
  });
  assert.equal(presentationFor({ ...frame, presentedSinceStartMs: 350 }, input).paintToMatchedPresentationMs, undefined);
  assert.equal(presentationFor(frame, { ...input, processingEndSinceStartMs: 338 }), undefined);
  const render = createDiagnostics.decodeRendererEvent({ type: 'renderer-frame', at: 100, durationMs: 150,
    postLayoutStartMs: 110, renderStyleMs: 12, renderLayoutMs: 42 });
  assert.equal(render.renderOtherAfterLayoutStartMs, 56);
  assert.equal(render.dominantWork, 'mixed-or-unattributed');
  const legacy = createDiagnostics.decodeRendererEvent({ type: 'renderer-frame', at: 100, durationMs: 150, postLayoutStartMs: 110 });
  assert.equal(legacy.renderLayoutMs, undefined);
  assert.equal(legacy.renderOtherAfterLayoutStartMs, undefined);
  assert.equal(legacy.dominantWork, 'style-layout-or-render');
});

test('CPU window selection prioritizes the dominant input stage and accounts for the full profile window', () => {
  const candidates = [0, 250, 500, 750].map(at => ({ at, detail: { durationMs: 250, sampledBusyMs: at ? 0 : 250 } }));
  const input = { sinceStartMs: 10, durationMs: 850, processingStartSinceStartMs: 150,
    processingEndSinceStartMs: 480, dominantDelay: 'presentation' };
  const { matches, profiledOverlapMs, profiledStageOverlapMs } = matchCpuIncident(candidates, input);
  assert.deepEqual(matches.map(({ bucket, stageOverlapMs }) => [bucket.at, stageOverlapMs]), [[500, 250], [750, 110]]);
  assert.equal(profiledOverlapMs, 850);
  assert.equal(profiledStageOverlapMs, 380);
});

test('renderer deduplicates interactions and preserves public chunk identity without retaining request URLs', () => {
  const observe = new Map();
  const timers = [];
  const batches = [];
  class Observer {
    static supportedEntryTypes = ['long-animation-frame', 'event'];
    constructor(callback) { this.callback = callback; }
    observe(options) { observe.set(options.type, entries => this.callback({ getEntries: () => entries })); }
  }
  const capabilities = runInNewContext(readFileSync(join(__dirname, '../src/utils/rendererDiagnostics.js'), 'utf8'), {
    PerformanceObserver: Observer, URL, location: { pathname: '/channels/private' },
    document: { getElementById: () => null }, performance: { timeOrigin: 10000, now: () => 250 },
    setTimeout(callback) { timers.push(callback); return timers.length; }, clearTimeout() {},
    window: { PerformanceLongAnimationFrameTiming: { prototype: { styleDuration: 0, layoutDuration: 0, paintTime: 0, presentationTime: 0 } },
      addEventListener() {}, DiscordNative: { ipc: { send(_channel, data) { batches.push(data.openAsarDiagnostics); } } } }
  });

  observe.get('long-animation-frame')([{
    startTime: 100, duration: 150, firstUIEventTimestamp: 90, styleAndLayoutStart: 200,
    styleDuration: 12, layoutDuration: 20, paintTime: 250, presentationTime: 290,
    scripts: [
      { sourceURL: 'https://discord.com/assets/240406.9249439b2436496b.js?token=private', duration: 110, forcedStyleDuration: 4, forcedLayoutDuration: 6 },
      { sourceURL: 'https://discord.com/assets/public-unhashed-file.js?x=private', duration: 10 },
      { sourceURL: 'https://discord.com/channels/private', duration: 6 }
    ]
  }]);
  observe.get('event')([
    { name: 'pointerdown', interactionId: 912346, startTime: 90, duration: 170, processingStart: 99, processingEnd: 100 },
    { name: 'click', interactionId: 912346, startTime: 90, duration: 170, processingStart: 100, processingEnd: 230 }
  ]);
  assert.equal(timers.length, 1);
  timers.shift()();
  const batch = batches[0];
  assert.equal(capabilities.frameStyle && capabilities.frameLayout && capabilities.framePaint && capabilities.framePresentation, true);
  assert.equal(batch.deduplicatedInputs, 1);
  assert.equal(batch.documentStartedAt, 10000);
  assert.equal(batch.events[0].firstInputAt, 10090);
  assert.equal(batch.events[0].paintAt, 10250);
  assert.equal(batch.events[0].presentedAt, 10290);
  assert.equal(batch.events[0].renderStyleMs, 12);
  assert.equal(batch.events[0].renderLayoutMs, 20);
  assert.equal(batch.events[0].scripts[0].forcedStyleRecalcMs, 4);
  assert.equal(batch.events[0].scripts[0].forcedReflowMs, 6);
  assert.equal(batch.events[0].scripts[1].forcedReflowMs, undefined);
  assert.equal(batch.events[0].scripts[0].id, '240406.9249439b2436496b');
  assert.match(batch.events[0].scripts[1].id, /^asset-[a-f0-9]{8}$/);
  assert.equal(batch.events[0].scripts[2].sourceKind, 'document');
  assert.equal(batch.events[1].interaction, 1);
  assert.equal(batch.events[1].processingMs, 130);
  assert.doesNotMatch(JSON.stringify(batch), /private|token|pointerdown|912346|public-unhashed-file/);
});

test('diagnostics links delayed renderer entries to the correct navigation and CPU window', async t => {
  const profile = await newProfile(t);
  const app = new EventEmitter();
  const ipc = new EventEmitter();
  const contents = new EventEmitter();
  contents.getURL = () => 'https://discord.com/channels/previous-route';
  contents.executeJavaScript = async () => {};
  const clock = () => Math.round(performance.timeOrigin + performance.now());
  const diagnostics = createDiagnostics(app, ipc, profile, { openAsar: 'fixture' });
  t.after(() => app.emit('quit'));
  diagnostics.watch(contents);
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: contents.getURL() });
  const start = clock();
  await wait(15);
  contents.getURL = () => 'https://discord.com/channels/@me';
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true, url: contents.getURL() });
  ipc.emit('DISCORD_UPDATED_QUOTES', { sender: contents, senderFrame: { parent: null, url: contents.getURL() } }, {
    openAsarDiagnostics: { documentStartedAt: start, events: [
      { type: 'renderer-frame', at: start, observedAt: clock(), durationMs: 145, firstInputAt: start, view: 'friends' },
      { type: 'renderer-input', at: start, observedAt: clock(), durationMs: 160, input: 'pointer', interaction: 1, view: 'friends' }
    ] }
  });
  // A renderer-supplied document marker cannot bypass the window's incoming IPC limit.
  ipc.emit('DISCORD_UPDATED_QUOTES', { sender: contents, senderFrame: { parent: null, url: contents.getURL() } }, {
    openAsarDiagnostics: { documentStartedAt: start + 1, events: [] }
  });
  diagnostics.recordCpu(contents, { buckets: [{ at: start, durationMs: 220, sampleCount: 4, sampledBusyMs: 65, samplingIntervalMs: 20, clock: 'synchronized',
    stacks: [{ owner: 'discord', id: '240406.9249439b2436496b', line: 1, column: 517830, sampledAncestor: true, durationMs: 65 }] }] });

  await wait(325);
  const later = clock();
  diagnostics.recordCpu(contents, { buckets: [{ at: later, durationMs: 220, sampleCount: 0,
    sampledBusyMs: 0, sampledIdleMs: 150, unsampledMs: 70, samplingIntervalMs: 20, clock: 'estimated', stacks: [] }] });
  ipc.emit('DISCORD_UPDATED_QUOTES', { sender: contents, senderFrame: { parent: null, url: contents.getURL() } }, {
    openAsarDiagnostics: { documentStartedAt: start, events: [
      { type: 'renderer-input', at: later, observedAt: clock(), durationMs: 160, input: 'pointer', interaction: 2, view: 'friends' }
    ] }
  });

  const latest = join(profile, 'openasar-diagnostics.json');
  const report = await within(async () => {
    const value = await fs.readFile(latest, 'utf8').then(JSON.parse, () => null);
    return value?.counts['renderer-cpu'] === 2 && value;
  });
  const frame = report.events.find(event => event.type === 'renderer-frame');
  assert.equal(report.coverage.rejectedBatches, 1);
  assert.equal(frame.view, 'channel');
  assert.equal(frame.navigation, 1);
  assert.equal(frame.navigationDuring, 2);
  const link = report.events.find(event => event.type === 'renderer-correlation');
  assert.equal(link.frameSeq, frame.seq);
  assert.equal(link.match, 'first-input-timestamp');
  const samples = report.events.find(event => event.type === 'renderer-cpu');
  assert.equal(samples.relatedFrameSeq, frame.seq);
  assert.equal(samples.stacks[0].id, '240406.9249439b2436496b');
  assert.equal(samples.stacks[0].sampledAncestor, true);
  const cpuLinks = report.events.filter(event => event.type === 'renderer-cpu-correlation');
  assert.equal(cpuLinks.length, 3);
  assert.deepEqual(cpuLinks.slice(0, 2).map(event => event.windows[0].cpuSeq), [samples.seq, samples.seq]);
  const lateInput = report.events.find(event => event.interaction === 2 && event.type === 'renderer-input');
  const lateLink = cpuLinks.find(event => event.incidentSeq === lateInput.seq);
  const idle = report.events.find(event => event.seq === lateLink.windows[0].cpuSeq);
  assert.equal(idle.sampledIdleMs, 150);
  assert.equal(idle.unsampledMs, 70);
  assert.equal(idle.clock, 'estimated');
  assert.equal(report.coverage.cpu.linkedIncidents, 3);
  assert.doesNotMatch(JSON.stringify(report), /previous-route|https:\/\/discord/);
  app.emit('will-quit');
});
