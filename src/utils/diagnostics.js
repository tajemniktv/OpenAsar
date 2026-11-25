const { constants, monitorEventLoopDelay, performance, PerformanceObserver } = require('perf_hooks');
const { writeFile, rename, unlink } = require('fs').promises;
const { readFileSync } = require('fs');
const { join } = require('path');

const ms = value => Number.isFinite(value) ? Math.max(0, Math.min(3600000, Math.round(value))) : undefined;
const pick = (value, allowed) => allowed.includes(value) ? value : 'unknown';
const owners = ['openasar', 'openasar-custom', 'openasar-diagnostics', 'equicord-vencord', 'discord-webpack', 'discord', 'other-client-mod', 'extension', 'external'];
const entryPoints = ['classic-script', 'module-script', 'event-listener', 'user-callback', 'resolve-promise', 'reject-promise'];
const views = ['settings', 'friends', 'direct-message', 'channel', 'popout', 'sign-in', 'other'];
const exitReasons = ['clean-exit', 'abnormal-exit', 'killed', 'crashed', 'oom', 'launch-failure', 'integrity-failure', 'memory-eviction'];

const decodeScript = source => {
  const owner = pick(source?.owner, owners);
  const id = typeof source?.id === 'string' && (
    (owner === 'discord' && /^[0-9a-f]{6,48}$/i.test(source.id)) ||
    (owner === 'discord-webpack' && /^\d{1,10}$/.test(source.id))
  ) ? source.id : undefined;
  return {
    owner, id,
    offset: Number.isInteger(source?.offset) && source.offset >= 0 && source.offset <= 1e8 ? source.offset : undefined,
    entryPoint: pick(source?.entryPoint, entryPoints),
    durationMs: ms(source?.durationMs),
    forcedLayoutMs: ms(source?.forcedLayoutMs),
    pauseMs: ms(source?.pauseMs)
  };
};

const decodeRendererEvent = raw => {
  if (!raw || !Number.isFinite(raw.at) || !Number.isFinite(raw.durationMs) || raw.durationMs < 80) return null;
  const base = { durationMs: ms(raw.durationMs), view: pick(raw.view, views) };
  if (raw.type === 'renderer-frame') {
    const scriptMs = ms(raw.scriptMs) ?? 0;
    const layoutMs = ms(raw.postLayoutStartMs) ?? 0;
    const dominantWork = layoutMs >= base.durationMs / 2 ? 'style-layout-or-render' :
      scriptMs >= base.durationMs / 2 ? 'attributed-scripts' : 'mixed-or-unattributed';
    return {
      ...base, dominantWork, scriptMs, postLayoutStartMs: layoutMs,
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
      processingMs, presentationMs, dominantDelay
    };
  }
  if (raw.type === 'renderer-resource' && raw.durationMs >= 1200) {
    return {
      ...base, resource: pick(raw.resource, ['discord-api', 'discord-assets', 'discord-media', 'external', 'other']),
      beforeRequestMs: ms(raw.beforeRequestMs), responseWaitMs: ms(raw.responseWaitMs), transferMs: ms(raw.transferMs)
    };
  }
  return null;
};

module.exports = (app, ipcMain, userData, client) => {
  const file = join(userData, 'openasar-diagnostics.json');
  const staging = file + '.' + process.pid + '.tmp';
  const started = Math.round(performance.timeOrigin);
  const events = [];
  const startup = [];
  const counts = {};
  const worst = {};
  const windows = new Map();
  let shownAt, gpu, pending, primary, writing = false, dirty = false, omitted = 0, nextWindow = 0;

  const flush = async () => {
    pending = null;
    if (writing) return;
    dirty = false;
    writing = true;
    const report = JSON.stringify({
      schemaVersion: 2, sessionStartedAt: new Date(started).toISOString(), client, gpu,
      counts, omittedByRenderer: omitted, startup, worst,
      events: [...events].sort((a, b) => a.sinceStartMs - b.sinceStartMs)
    }, null, 2);
    try {
      await writeFile(staging, report, { mode: 0o600 });
      await rename(staging, file);
    } catch (e) {
      await unlink(staging).catch(() => {});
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
    type, time: new Date(at).toISOString(), sinceStartMs: at - started,
    phase: at < Math.max(started + 15000, (shownAt ?? started) + 5000) ? 'startup' : 'running',
    ...details
  });

  const record = (type, details, at = Date.now()) => {
    const event = stamp(type, details, at);
    counts[type] = (counts[type] ?? 0) + 1;
    if (events.length === 128) events.shift();
    events.push(event);
    if (event.durationMs > 0) {
      const peaks = worst[type] ??= [];
      peaks.push(event);
      peaks.sort((a, b) => b.durationMs - a.durationMs);
      if (peaks.length > 4) peaks.pop();
    }
    queueWrite();
  };

  const mark = (operation, details = {}) => {
    const at = Date.now();
    if (operation === 'main-window-shown') shownAt = at;
    const event = stamp('checkpoint', { process: 'main', operation, ...details }, at);
    if (startup.length < 24 && event.phase === 'startup') startup.push(event);
    else record('checkpoint', { process: 'main', operation, ...details }, at);
    queueWrite();
  };

  const measure = (operation, work) => {
    const begin = performance.now();
    const at = Date.now();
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
    const durationMs = ms(Math.max(delay.max / 1e6, windowMs - 1000));
    const newCpu = process.cpuUsage();
    const newElu = performance.eventLoopUtilization();
    delay.reset();
    if (durationMs >= 100) record('main-stall', {
      process: 'main', durationMs, sampleWindowMs: ms(windowMs),
      loopActivePercent: ms(100 * performance.eventLoopUtilization(newElu, elu).utilization),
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
  app.once('will-quit', () => { clearInterval(sample); delay.disable(); gc.disconnect(); });

  app.on('gpu-info-update', () => {
    const features = app.getGPUFeatureStatus();
    const status = value => typeof value === 'string' && /^[a-z_]{1,40}$/.test(value) ? value : 'unknown';
    const next = { compositing: status(features.gpu_compositing), rasterization: status(features.rasterization), videoDecode: status(features.video_decode) };
    if (gpu && Object.keys(next).every(key => next[key] === gpu[key])) return;
    gpu = next;
    queueWrite();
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
    ipcMain.prependListener(bundleChannel, event => { begins.set(event, { now: performance.now(), at: Date.now() }); });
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

  ipcMain.on('DISCORD_UPDATED_QUOTES', (event, message) => {
    const window = windows.get(event.sender);
    if (!window?.role || event.senderFrame?.parent !== null || !discordPage(event.senderFrame.url)) return;
    const batch = message?.openAsarDiagnostics;
    if (!Array.isArray(batch?.events) || batch.events.length > 16) return;
    const now = Date.now();
    if (now - window.lastReport < 500) return;
    window.lastReport = now;
    omitted += Math.min(ms(batch.omitted) ?? 0, 10000);
    for (const raw of batch.events) {
      const item = decodeRendererEvent(raw);
      if (!item || raw.at < started - 1000 || raw.at > now + 1000) continue;
      record(raw.type, { process: 'renderer', window: window.id, role: window.role, navigation: window.navigation, ...item }, Math.min(now, raw.at));
    }
  });

  const discordPage = url => /^https:\/\/(?:[a-z0-9-]+\.)?discord\.com\//.test(url);
  const renderer = readFileSync(join(__dirname, 'rendererDiagnostics.js'), 'utf8') + '\n//# sourceURL=openasar://diagnostics.js';
  const watch = contents => {
    if (windows.has(contents) || windows.size >= 4) return;
    const state = { id: ++nextWindow, role: null, navigation: 0, lastReport: 0 };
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
      state.navigation++;
      state.lastReport = 0;
      record('navigation', { ...details(), sameDocument: event.isSameDocument ?? sameDocument });
    });
    contents.on('dom-ready', () => {
      if (!discordPage(contents.getURL())) return;
      identify();
      mark('renderer-dom-ready', details());
      contents.executeJavaScript(renderer).catch(e => log('Diagnostics', 'Could not observe renderer', e.message));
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
      state.unresponsiveAt = Date.now();
      record('renderer-unresponsive', details());
    });
    contents.on('responsive', () => {
      if (!state.unresponsiveAt) return;
      record('renderer-recovered', { ...details(), durationMs: Date.now() - state.unresponsiveAt });
      state.unresponsiveAt = undefined;
    });
    contents.on('render-process-gone', (_event, reason) => {
      if (!state.role || reason.reason === 'clean-exit') return;
      record('renderer-exit', { ...details(), reason: pick(reason.reason, exitReasons), exitCode: Number.isSafeInteger(reason.exitCode) ? reason.exitCode : undefined });
      state.unresponsiveAt = undefined;
    });
  };

  mark('diagnostics-started');
  return { mark, measure, watch };
};

module.exports.decodeRendererEvent = decodeRendererEvent;
