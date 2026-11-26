const { constants, monitorEventLoopDelay, performance, PerformanceObserver } = require('perf_hooks');
const { readFileSync } = require('fs');
const { join } = require('path');
const createJournal = require('./diagnosticsJournal');
const { viewForUrl, navigationFor, matchFrameInput, matchCpuIncident, presentationFor } = require('./diagnosticsCorrelation');

const ms = value => Number.isFinite(value) ? Math.max(0, Math.min(3600000, Math.round(value))) : undefined;
const pick = (value, allowed) => allowed.includes(value) ? value : 'unknown';
const owners = ['openasar', 'openasar-custom', 'openasar-diagnostics', 'equicord-vencord', 'discord-webpack', 'discord', 'other-client-mod', 'extension', 'external', 'runtime-gc', 'runtime-native'];
const entryPoints = ['classic-script', 'module-script', 'event-listener', 'user-callback', 'resolve-promise', 'reject-promise'];
const sourceKinds = ['asset', 'bundle', 'module', 'script', 'runtime', 'unknown', 'document', 'other-script'];
const views = ['settings', 'friends', 'direct-message', 'channel', 'popout', 'sign-in', 'other'];
const exitReasons = ['clean-exit', 'abnormal-exit', 'killed', 'crashed', 'oom', 'launch-failure', 'integrity-failure', 'memory-eviction'];
const rendererTypes = ['renderer-frame', 'renderer-task', 'renderer-input', 'renderer-resource', 'renderer-cadence'];

const decodeScript = source => {
  const owner = pick(source?.owner, owners);
  const id = typeof source?.id === 'string' && (
    (owner === 'discord' && /^(?:[0-9a-f]{6,48}|[a-z0-9][a-z0-9_-]{0,63}\.[0-9a-f]{8,48}|asset-[0-9a-f]{8})$/i.test(source.id)) ||
    (owner === 'discord-webpack' && /^\d{1,10}$/.test(source.id))
  ) ? source.id : undefined;
  return {
    owner, id, sourceKind: sourceKinds.includes(source?.sourceKind) ? source.sourceKind : undefined,
    offset: Number.isInteger(source?.offset) && source.offset >= 0 && source.offset <= 1e8 ? source.offset : undefined,
    line: Number.isInteger(source?.line) && source.line >= 0 && source.line <= 1e7 ? source.line : undefined,
    column: Number.isInteger(source?.column) && source.column >= 0 && source.column <= 1e8 ? source.column : undefined,
    entryPoint: pick(source?.entryPoint, entryPoints), sampledAncestor: source?.sampledAncestor === true || undefined,
    durationMs: ms(source?.durationMs),
    forcedLayoutMs: ms(source?.forcedLayoutMs),
    forcedStyleRecalcMs: ms(source?.forcedStyleRecalcMs), forcedReflowMs: ms(source?.forcedReflowMs),
    pauseMs: ms(source?.pauseMs)
  };
};

const decodeRendererEvent = raw => {
  if (!raw || !Number.isFinite(raw.at) || !Number.isFinite(raw.durationMs) || raw.durationMs < 80) return null;
  const base = { durationMs: ms(raw.durationMs), view: pick(raw.view, views) };
  if (raw.type === 'renderer-frame') {
    const scriptMs = ms(raw.scriptMs) ?? 0;
    const postLayoutStartMs = Math.min(ms(raw.postLayoutStartMs) ?? 0, base.durationMs);
    const framePhase = value => Number.isFinite(value) && value >= 0 && value <= postLayoutStartMs + 2 ? ms(value) : undefined;
    const renderStyleMs = framePhase(raw.renderStyleMs);
    const renderLayoutMs = framePhase(raw.renderLayoutMs);
    const detailedStyleLayout = renderStyleMs !== undefined && renderLayoutMs !== undefined && renderStyleMs + renderLayoutMs <= postLayoutStartMs + 2;
    const renderOtherAfterLayoutStartMs = detailedStyleLayout ? Math.max(0, postLayoutStartMs - renderStyleMs - renderLayoutMs) : undefined;
    const dominantWork = (renderStyleMs ?? 0) >= base.durationMs / 2 ? 'render-style' :
      (renderLayoutMs ?? 0) >= base.durationMs / 2 ? 'render-layout' :
      !detailedStyleLayout && postLayoutStartMs >= base.durationMs / 2 ? 'style-layout-or-render' :
      scriptMs >= base.durationMs / 2 ? 'attributed-scripts' : 'mixed-or-unattributed';
    return {
      ...base, dominantWork, scriptMs, postLayoutStartMs, renderStyleMs, renderLayoutMs, renderOtherAfterLayoutStartMs,
      blockingMs: ms(raw.blockingMs), beforeRenderMs: ms(raw.beforeRenderMs), preLayoutMs: ms(raw.preLayoutMs),
      forcedLayoutMs: ms(raw.forcedLayoutMs), hadInput: raw.hadInput === true,
      scripts: Array.isArray(raw.scripts) ? raw.scripts.slice(0, 4).map(decodeScript) : []
    };
  }
  if (raw.type === 'renderer-task') {
    return { ...base, attribution: pick(raw.attribution, ['self', 'same-origin', 'same-origin-ancestor', 'same-origin-descendant', 'cross-origin-ancestor', 'cross-origin-descendant', 'multiple-contexts']) };
  }
  if (raw.type === 'renderer-input') {
    const inputDelayMs = ms(raw.inputDelayMs);
    const processingMs = ms(raw.processingMs);
    const presentationMs = ms(raw.presentationMs);
    const stages = [['input-queue', inputDelayMs], ['handler', processingMs], ['presentation', presentationMs]];
    const dominantDelay = stages.every(([, duration]) => duration !== undefined)
      ? stages.sort((a, b) => b[1] - a[1])[0][0] : 'unknown';
    return {
      ...base, input: pick(raw.input, ['keyboard', 'pointer', 'other']), inputDelayMs,
      processingMs, presentationMs, presentationPrecisionMs: 8, dominantDelay
    };
  }
  if (raw.type === 'renderer-resource' && raw.durationMs >= 1200) {
    return {
      ...base, resource: pick(raw.resource, ['discord-api', 'discord-assets', 'discord-media', 'external', 'other']),
      beforeRequestMs: ms(raw.beforeRequestMs), responseWaitMs: ms(raw.responseWaitMs), transferMs: ms(raw.transferMs)
    };
  }
  if (raw.type === 'renderer-cadence') {
    const max = (value, limit) => Math.min(ms(value) ?? 0, limit);
    const frameIntervals = max(raw.frameIntervals, 2000);
    if (frameIntervals === 0) return null;
    const gaps32 = max(raw.gaps32, frameIntervals);
    const gaps50 = max(raw.gaps50, gaps32);
    return {
      ...base, frameIntervals, gaps32, gaps50, gaps80: max(raw.gaps80, gaps50),
      longestGapMs: ms(raw.longestGapMs)
    };
  }
  return null;
};

module.exports = (app, ipcMain, userData, client) => {
  const started = Math.round(performance.timeOrigin);
  const nowWall = () => Math.round(performance.timeOrigin + performance.now());
  const journal = createJournal(userData, started, error => log('Diagnostics', 'Could not write report', error.message));
  const events = [];
  const startup = [];
  const counts = {};
  const omittedByType = {};
  const worst = {};
  const windows = new Map();
  const cpuCoverage = { segments: 0, candidateWindows: 0, incidents: 0, linkedIncidents: 0 };
  const cpuLinked = new WeakSet();
  let shownAt, gpu, pending, primary, writing = false, dirty = false, omitted = 0, nextWindow = 0, nextEvent = 0;
  let deduplicatedInputs = 0, rejectedBatches = 0, omittedRecent = 0;

  const flush = async () => {
    pending = null;
    if (writing) return;
    dirty = false;
    writing = true;
    const report = {
      schemaVersion: 3, sessionStartedAt: new Date(started).toISOString(), client, gpu,
      sessionId: journal.id, historyDirectory: journal.directory,
      counts, omittedByRenderer: omitted, startup, worst,
      coverage: { deduplicatedInputs, rejectedBatches, omittedByType, evictedFromRecent: omittedRecent, omittedFromJournal: journal.omitted(), cpu: cpuCoverage },
      events: [...events].sort((a, b) => a.sinceStartMs - b.sinceStartMs)
    };
    try {
      await journal.writeReport(report);
    } catch (e) {
      log('Diagnostics', 'Could not write report', e.message);
    } finally {
      writing = false;
      if (dirty) queueWrite();
    }
  };

  const queueWrite = () => {
    dirty = true;
    if (pending || writing) return;
    pending = setTimeout(flush, 750);
    pending.unref();
  };

  const stamp = (type, details, at) => ({
    type, seq: ++nextEvent, time: new Date(at).toISOString(), sinceStartMs: at - started,
    phase: at < Math.max(started + 15000, (shownAt ?? started) + 5000) ? 'startup' : 'running',
    ...details
  });

  const record = (type, details, at = nowWall()) => {
    const event = stamp(type, details, at);
    counts[type] = (counts[type] ?? 0) + 1;
    if (events.length === 128) { events.shift(); omittedRecent++; }
    events.push(event);
    if (event.durationMs > 0) {
      const peaks = worst[type] ??= [];
      peaks.push(event);
      peaks.sort((a, b) => type === 'renderer-cpu' ? b.sampledBusyMs - a.sampledBusyMs : b.durationMs - a.durationMs);
      if (peaks.length > 4) peaks.pop();
    }
    journal.append(event, type.endsWith('-exit') || type === 'renderer-unresponsive' || type === 'session-ended');
    queueWrite();
    return event;
  };

  const mark = (operation, details = {}) => {
    const at = nowWall();
    if (operation === 'main-window-shown') shownAt = at;
    if (startup.length < 24 && at < Math.max(started + 15000, (shownAt ?? started) + 5000)) {
      const event = stamp('checkpoint', { process: 'main', operation, ...details }, at);
      startup.push(event);
      journal.append(event, operation === 'diagnostics-started');
    }
    else record('checkpoint', { process: 'main', operation, ...details }, at);
    queueWrite();
  };

  const measure = (operation, work) => {
    const begin = performance.now();
    const at = nowWall();
    try { return work(); }
    finally { record('main-work', { process: 'main', operation, durationMs: ms(performance.now() - begin) }, at); }
  };

  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  let lastTime = performance.now();
  let cpu = process.cpuUsage();
  let elu = performance.eventLoopUtilization();
  const sample = setInterval(() => {
    const now = performance.now();
    const windowMs = now - lastTime;
    const maxTimerDelayMs = ms(delay.max / 1e6);
    const sampleLatenessMs = ms(windowMs - 1000);
    const durationMs = Math.max(maxTimerDelayMs ?? 0, sampleLatenessMs ?? 0);
    const newCpu = process.cpuUsage();
    const newElu = performance.eventLoopUtilization();
    const loop = performance.eventLoopUtilization(newElu, elu);
    delay.reset();
    if (durationMs >= 100) record('main-stall', {
      process: 'main', durationMs, sampleWindowMs: ms(windowMs), maxTimerDelayMs, sampleLatenessMs,
      sampleStartSinceStartMs: Math.round(performance.timeOrigin + lastTime) - started,
      loopActivePercent: loop.active + loop.idle > 1 ? ms(100 * loop.utilization) : undefined,
      loopMeasuredMs: ms(loop.active + loop.idle),
      cpuPercentOfOneCore: ms((newCpu.user + newCpu.system - cpu.user - cpu.system) / (windowMs * 10)),
      rssMiB: Math.round(process.memoryUsage.rss() / 1048576)
    });
    lastTime = now;
    cpu = newCpu;
    elu = newElu;
  }, 1000);
  sample.unref();

  const gcKinds = {
    [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
    [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
    [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
    [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weak-callback'
  };
  const gc = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      if (entry.duration >= 20) record('main-gc', {
        process: 'main', durationMs: ms(entry.duration), kind: gcKinds[entry.detail?.kind] ?? 'unknown'
      }, Math.round(performance.timeOrigin + entry.startTime));
    }
  });
  gc.observe({ entryTypes: ['gc'] });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(sample);
    delay.disable();
    gc.disconnect();
    record('session-ended', { process: 'main' });
    clearTimeout(pending);
    journal.close();
  };
  app.once('will-quit', stop);
  app.once('quit', stop);

  app.on('gpu-info-update', () => {
    const features = app.getGPUFeatureStatus();
    const status = value => typeof value === 'string' && /^[a-z_]{1,40}$/.test(value) ? value : 'unknown';
    const next = { compositing: status(features.gpu_compositing), rasterization: status(features.rasterization), videoDecode: status(features.video_decode) };
    if (gpu && Object.keys(next).every(key => next[key] === gpu[key])) return;
    gpu = next;
    record('gpu-status', { process: 'gpu', ...next });
  });
  app.on('child-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit' || !['GPU', 'Utility'].includes(details.type)) return;
    record(details.type === 'GPU' ? 'gpu-exit' : 'utility-exit', {
      process: details.type === 'GPU' ? 'gpu' : 'utility', reason: pick(details.reason, exitReasons),
      exitCode: Number.isSafeInteger(details.exitCode) ? details.exitCode : undefined
    });
  });

  // Equicord and Vencord use this synchronous preload IPC. Bracket the existing handler without reading or changing its reply.
  const bundleChannel = 'VencordPreloadGetRendererJs';
  if (ipcMain.listenerCount(bundleChannel) > 0) {
    const begins = new WeakMap();
    ipcMain.prependListener(bundleChannel, event => { begins.set(event, { now: performance.now(), at: nowWall() }); });
    ipcMain.on(bundleChannel, event => {
      const begin = begins.get(event);
      if (!begin) return;
      const window = windows.get(event.sender);
      const durationMs = ms(performance.now() - begin.now);
      if (durationMs >= 80 || !counts['mod-preload-ipc']) {
        record('mod-preload-ipc', { process: 'main', owner: 'equicord-vencord', window: window?.id, durationMs }, begin.at);
      }
    });
  }

  const relativeTime = (at, now) => Number.isFinite(at) && at >= started - 1000 && at <= now + 1000
    ? Math.round(Math.min(now, at) - started) : undefined;
  const interactiveTypes = ['renderer-frame', 'renderer-input'];
  const cpuIncidentTypes = [...interactiveTypes, 'renderer-task'];

  const persistCpu = (bucket, incident) => {
    bucket.seq ??= record('renderer-cpu', {
      ...bucket.detail,
      relatedFrameSeq: incident?.type === 'renderer-frame' ? incident.seq : undefined,
      relatedInputSeq: incident?.type === 'renderer-input' ? incident.seq : undefined
    }, started + bucket.at).seq;
    return bucket.seq;
  };

  const correlateCpu = (window, incident, buckets) => {
    const { matches, profiledOverlapMs, profiledStageOverlapMs } = matchCpuIncident(buckets, incident);
    if (!matches.length) return;
    if (!cpuLinked.has(incident)) {
      cpuLinked.add(incident);
      cpuCoverage.linkedIncidents++;
    }
    const matchedWindows = matches.map(({ bucket, overlapMs, stageOverlapMs }) => ({
      cpuSeq: persistCpu(bucket, incident), overlapMs, stageOverlapMs
    }));
    record('renderer-cpu-correlation', {
      process: 'renderer', role: window.role, window: window.id, document: incident.document,
      view: incident.view, navigation: incident.navigation, incidentSeq: incident.seq, incidentType: incident.type,
      dominantDelay: incident.dominantDelay, profiledOverlapMs, profiledStageOverlapMs, windows: matchedWindows
    }, started + incident.sinceStartMs);
  };

  const captureCpuIncident = (window, incident) => {
    cpuCoverage.incidents++;
    for (const buckets of window.cpuSegments) correlateCpu(window, incident, buckets);
    window.cpuIncidents.push(incident);
    if (window.cpuIncidents.length > 128) window.cpuIncidents.shift();
  };

  const correlate = (window, fresh) => {
    const ranks = ['first-input-timestamp', 'handler-overlap', 'interaction-overlap'];
    for (const entry of fresh) {
      const matches = [];
      for (const other of window.recent) {
        if (entry.type === other.type) continue;
        const frame = entry.type === 'renderer-frame' ? entry : other;
        const input = entry.type === 'renderer-input' ? entry : other;
        const match = matchFrameInput(frame, input);
        const key = frame.seq + ':' + input.seq;
        if (match && !window.links.has(key)) matches.push({ frame, input, match, key });
      }
      matches.sort((a, b) => ranks.indexOf(a.match) - ranks.indexOf(b.match));
      for (const { frame, input, match, key } of matches.slice(0, 2)) {
        window.links.add(key);
        if (window.links.size > 96) window.links.delete(window.links.values().next().value);
        record('renderer-correlation', {
          process: 'renderer', role: window.role, window: window.id, document: frame.document,
          navigation: input.navigation ?? frame.navigation,
          frameSeq: frame.seq, inputSeq: input.seq, interaction: input.interaction, match,
          presentation: presentationFor(frame, input)
        }, started + input.sinceStartMs);
      }
      window.recent.push(entry);
      if (window.recent.length > 48) window.recent.shift();
    }
  };

  ipcMain.on('DISCORD_UPDATED_QUOTES', (event, message) => {
    const window = windows.get(event.sender);
    if (!window?.role || event.senderFrame?.parent !== null || !discordPage(event.senderFrame.url)) return;
    const batch = message?.openAsarDiagnostics;
    if (!Array.isArray(batch?.events) || batch.events.length > 24) return;
    const now = nowWall();
    const document = relativeTime(batch.documentStartedAt, now);
    if (now - window.lastReport < 300) { rejectedBatches++; queueWrite(); return; }
    window.lastReport = now;
    omitted += Math.min(ms(batch.omitted) ?? 0, 10000);
    for (const type of rendererTypes) {
      const skipped = Math.min(ms(batch.omittedByType?.[type]) ?? 0, 10000);
      if (skipped) omittedByType[type] = (omittedByType[type] ?? 0) + skipped;
    }
    deduplicatedInputs += Math.min(ms(batch.deduplicatedInputs) ?? 0, 10000);
    const fresh = [];
    for (const raw of batch.events) {
      const item = decodeRendererEvent(raw);
      const sinceStart = relativeTime(raw?.at, now);
      if (!item || sinceStart === undefined) continue;
      const at = started + sinceStart;
      const location = navigationFor(window.timeline, at, at + item.durationMs, raw.observedAt, item.view);
      const detail = { process: 'renderer', window: window.id, role: window.role, document, ...item, ...location };
      if (raw.type === 'renderer-frame') {
        const firstInput = relativeTime(raw.firstInputAt, now);
        if (firstInput <= sinceStart + item.durationMs) detail.firstInputSinceStartMs = firstInput;
        const paint = relativeTime(raw.paintAt, now);
        const presented = relativeTime(raw.presentedAt, now);
        if (paint >= sinceStart && paint <= sinceStart + item.durationMs + 2) {
          detail.paintSinceStartMs = paint;
          if (presented >= paint) {
            detail.presentedSinceStartMs = presented;
            detail.paintToPresentationMs = presented - paint;
          }
        }
      }
      if (raw.type === 'renderer-input') {
        if (Number.isSafeInteger(raw.interaction) && raw.interaction > 0) detail.interaction = raw.interaction;
        const processingStart = relativeTime(raw.processingAt, now);
        const processingEnd = relativeTime(raw.processingEndAt, now);
        if (processingStart >= sinceStart && processingEnd >= processingStart && processingEnd <= sinceStart + item.durationMs + 16) {
          detail.processingStartSinceStartMs = processingStart;
          detail.processingEndSinceStartMs = processingEnd;
        }
      }
      const entry = record(raw.type, detail, at);
      if (interactiveTypes.includes(raw.type)) fresh.push(entry);
      if (cpuIncidentTypes.includes(raw.type)) captureCpuIncident(window, entry);
    }
    correlate(window, fresh);
    queueWrite();
  });

  const recordCpu = (contents, segment) => {
    const window = windows.get(contents);
    if (stopped || !window?.role || !Array.isArray(segment?.buckets)) return;
    const now = nowWall();
    const buckets = [];
    for (const sample of segment.buckets.slice(0, 64)) {
      const at = relativeTime(sample?.at, now);
      const durationMs = ms(sample?.durationMs);
      if (at === undefined || !durationMs || durationMs > 250 || !Array.isArray(sample?.stacks)) continue;
      const location = navigationFor(window.timeline, started + at, started + at + durationMs, now, 'unknown');
      const stacks = sample.stacks.slice(0, 6).map(source => ({ ...decodeScript(source), samples: ms(source?.samples) }));
      buckets.push({ at, background: sample.background === true, detail: {
        process: 'renderer', window: window.id, role: window.role, ...location, stacks, durationMs,
        sampleCount: ms(sample.sampleCount) ?? 0, sampledBusyMs: ms(sample.sampledBusyMs) ?? 0,
        sampledIdleMs: ms(sample.sampledIdleMs), sampledNativeMs: ms(sample.sampledNativeMs),
        sampledGcMs: ms(sample.sampledGcMs), unsampledMs: ms(sample.unsampledMs),
        samplingIntervalMs: ms(sample.samplingIntervalMs), clock: pick(sample.clock, ['synchronized', 'estimated'])
      } });
    }
    if (!buckets.length) return;
    cpuCoverage.segments++;
    cpuCoverage.candidateWindows += buckets.length;
    const stopRoundTripMs = ms(segment.stopRoundTripMs);
    const mainSummaryMs = ms(segment.mainSummaryMs);
    if (stopRoundTripMs !== undefined) cpuCoverage.maxProfilerStopRoundTripMs = Math.max(cpuCoverage.maxProfilerStopRoundTripMs ?? 0, stopRoundTripMs);
    if (mainSummaryMs !== undefined) cpuCoverage.maxMainSummaryMs = Math.max(cpuCoverage.maxMainSummaryMs ?? 0, mainSummaryMs);
    window.cpuSegments.push(buckets);
    if (window.cpuSegments.length > 4) window.cpuSegments.shift();
    for (const incident of window.cpuIncidents) correlateCpu(window, incident, buckets);
    for (const bucket of buckets) {
      if (bucket.background) persistCpu(bucket);
    }
    if (cpuCoverage.segments === 1 || cpuCoverage.segments % 8 === 0) queueWrite();
  };

  const discordPage = url => /^https:\/\/(?:[a-z0-9-]+\.)?discord\.com\//.test(url);
  const renderer = readFileSync(join(__dirname, 'rendererDiagnostics.js'), 'utf8') + '\n//# sourceURL=openasar://diagnostics.js';
  const watch = contents => {
    if (windows.has(contents) || windows.size >= 4) return;
    const state = {
      id: ++nextWindow, role: null, navigation: 0, lastReport: 0, timeline: [], recent: [], links: new Set(),
      cpuIncidents: [], cpuSegments: []
    };
    windows.set(contents, state);
    const details = () => ({ process: 'renderer', window: state.id, role: state.role, navigation: state.navigation });
    const identify = () => {
      if (state.role) return;
      state.role = primary ? 'popout' : 'main';
      primary ??= contents;
    };
    contents.once('destroyed', () => {
      windows.delete(contents);
      if (primary === contents) primary = null;
    });
    contents.on('did-start-navigation', (event, url, sameDocument, mainFrame) => {
      if (!(event.isMainFrame ?? mainFrame) || !discordPage(event.url ?? url)) return;
      identify();
      const at = nowWall();
      const view = viewForUrl(event.url ?? url);
      const sameDocumentNavigation = (event.isSameDocument ?? sameDocument) === true;
      state.timeline.push({ id: ++state.navigation, at, view });
      if (state.timeline.length > 64) state.timeline.shift();
      if (!sameDocumentNavigation) state.lastReport = 0;
      record('navigation', { ...details(), view, sameDocument: sameDocumentNavigation }, at);
    });
    contents.on('dom-ready', () => {
      if (!discordPage(contents.getURL())) return;
      identify();
      mark('renderer-dom-ready', details());
      contents.executeJavaScript(renderer).then(features => {
        if (!features) return;
        record('renderer-capabilities', {
          ...details(), frames: features.frames === true, tasks: features.tasks === true,
          input: features.input === true, resources: features.resources === true, cadence: features.cadence === true,
          framePaint: features.framePaint === true, framePresentation: features.framePresentation === true,
          frameStyle: features.frameStyle === true, frameLayout: features.frameLayout === true
        });
      }).catch(e => log('Diagnostics', 'Could not observe renderer', e.message));
    });
    contents.on('did-finish-load', () => {
      if (discordPage(contents.getURL())) mark('renderer-loaded', details());
    });
    contents.on('did-fail-load', (_event, errorCode, _description, url, mainFrame) => {
      if (mainFrame && discordPage(url) && Number.isInteger(errorCode) && errorCode !== -3) {
        record('renderer-load-failed', { ...details(), errorCode });
      }
    });
    contents.on('unresponsive', () => {
      if (state.unresponsiveAt || !discordPage(contents.getURL())) return;
      state.unresponsiveAt = nowWall();
      record('renderer-unresponsive', details());
    });
    contents.on('responsive', () => {
      if (!state.unresponsiveAt) return;
      const incident = record('renderer-recovered', { ...details(), durationMs: nowWall() - state.unresponsiveAt }, state.unresponsiveAt);
      captureCpuIncident(state, incident);
      state.unresponsiveAt = undefined;
    });
    contents.on('render-process-gone', (_event, reason) => {
      if (!state.role || reason.reason === 'clean-exit') return;
      record('renderer-exit', { ...details(), reason: pick(reason.reason, exitReasons), exitCode: Number.isSafeInteger(reason.exitCode) ? reason.exitCode : undefined });
      state.unresponsiveAt = undefined;
    });
  };

  mark('diagnostics-started', { client });
  return { mark, measure, watch, recordCpu };
};

module.exports.decodeRendererEvent = decodeRendererEvent;
