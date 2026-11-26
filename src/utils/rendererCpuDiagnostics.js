const intervalMs = 20;
const bucketMs = 250;
const segmentMs = 8000;
const discordPage = url => /^https:\/\/(?:[a-z0-9-]+\.)?discord\.com(?:\/|$)/.test(url);

const safeLocation = frame => {
  const url = frame?.url ?? '';
  if (frame?.functionName === '(idle)') return null;
  let owner = 'unknown', id, sourceKind = 'unknown';
  if (frame?.functionName === '(garbage collector)') {
    owner = 'runtime-gc';
    sourceKind = 'runtime';
  } else if (frame?.functionName === '(program)') {
    owner = 'runtime-native';
    sourceKind = 'runtime';
  } else if (url === 'openasar://main-window.js' || url === 'openasar://custom-js.js' || url === 'openasar://diagnostics.js') {
    owner = url.endsWith('main-window.js') ? 'openasar' : url.endsWith('custom-js.js') ? 'openasar-custom' : 'openasar-diagnostics';
    sourceKind = 'script';
  } else if (/^file:\/\/\/(?:Vencord|Equicord)(?:Renderer|Preload)$/.test(url)) {
    owner = 'equicord-vencord';
    sourceKind = 'bundle';
  } else {
    const moduleId = /^file:\/\/\/(?:Extracted)?WebpackModule(\d{1,10})$/.exec(url)?.[1];
    if (moduleId) {
      owner = 'discord-webpack';
      id = moduleId;
      sourceKind = 'module';
    } else if (discordPage(url)) {
      owner = 'discord';
      sourceKind = 'script';
      const asset = /^\/assets\/((?:[a-z0-9_-]{1,24}\.)?[a-f0-9]{6,48})\.js$/i.exec(new URL(url).pathname);
      if (asset) {
        id = asset[1];
        sourceKind = 'asset';
      }
    } else if (url.startsWith('chrome-extension://')) owner = 'extension';
    else if (/^https?:\/\//.test(url)) owner = 'external';
  }
  const line = Number.isInteger(frame?.lineNumber) && frame.lineNumber >= 0 ? frame.lineNumber : undefined;
  const column = Number.isInteger(frame?.columnNumber) && frame.columnNumber >= 0 ? frame.columnNumber : undefined;
  return { owner, id, sourceKind, line, column };
};

function summarizeProfile(profile, clock) {
  if (!Number.isFinite(profile?.startTime) || !Number.isFinite(profile.endTime) || profile.endTime < profile.startTime ||
    !Array.isArray(profile.nodes) || profile.nodes.length > 16000 || !Array.isArray(profile.samples) || profile.samples.length > 16000 ||
    !Array.isArray(profile.timeDeltas) || profile.samples.length !== profile.timeDeltas.length) return [];

  const nodes = new Map(profile.nodes.map(node => [node.id, node]));
  const parents = new Map();
  for (const node of profile.nodes) {
    for (const child of node.children ?? []) parents.set(child, node.id);
  }
  const locations = new Map();
  const locationFor = id => {
    if (locations.has(id)) return locations.get(id);
    let location = safeLocation(nodes.get(id)?.callFrame);
    let parent = parents.get(id);
    for (let depth = 0; location?.owner === 'unknown' && parent !== undefined && depth < 16; depth++) {
      const candidate = safeLocation(nodes.get(parent)?.callFrame);
      if (candidate && candidate.owner !== 'runtime-native' && candidate.owner !== 'unknown') location = { ...candidate, sampledAncestor: true };
      parent = parents.get(parent);
    }
    locations.set(id, location);
    return location;
  };

  const buckets = new Map();
  const bucketUs = bucketMs * 1000;
  const durationUs = profile.endTime - profile.startTime;
  let elapsedUs = 0;
  for (const [index, id] of profile.samples.entries()) {
    const delta = profile.timeDeltas[index];
    if (!Number.isFinite(delta) || delta < 0) continue;
    elapsedUs += delta;
    if (elapsedUs > durationUs) break;
    const location = locationFor(id);
    if (!location || delta === 0) continue;
    // Chromium can sample faster than requested. A long gap only represents one sample's worth of work.
    const key = JSON.stringify(location);
    for (let fromUs = elapsedUs - Math.min(delta, intervalMs * 1000); fromUs < elapsedUs;) {
      const start = Math.floor(fromUs / bucketUs) * bucketMs;
      const untilUs = Math.min(elapsedUs, (start + bucketMs) * 1000);
      const weightUs = untilUs - fromUs;
      let bucket = buckets.get(start);
      if (!bucket) {
        bucket = { start, samples: 0, busyUs: 0, stacks: new Map() };
        buckets.set(start, bucket);
      }
      const stack = bucket.stacks.get(key) ?? { location, samples: 0, busyUs: 0 };
      stack.samples++;
      stack.busyUs += weightUs;
      bucket.samples++;
      bucket.busyUs += weightUs;
      bucket.stacks.set(key, stack);
      fromUs = untilUs;
    }
  }

  return [...buckets.values()].filter(bucket => bucket.busyUs >= 100000)
    .sort((a, b) => b.busyUs - a.busyUs).slice(0, 3)
    .map(bucket => ({
      at: Math.round(clock.start + bucket.start), durationMs: bucketMs, sampleCount: bucket.samples,
      sampledBusyMs: Math.floor(bucket.busyUs / 1000), samplingIntervalMs: intervalMs, clock: clock.kind,
      stacks: [...bucket.stacks.values()].sort((a, b) => b.busyUs - a.busyUs).slice(0, 6)
        .map(stack => ({ ...stack.location, samples: stack.samples, durationMs: Math.floor(stack.busyUs / 1000) }))
    }));
}

module.exports = (onSample, onState) => {
  let active;
  return win => {
    const contents = win.webContents;
    const channel = contents.debugger;
    if (!channel) return;
    let eligible = false, suspended = false, owned = false, busy = false, rotating = false, hasMetrics = false, generation = 0, timer, started;

    const release = detach => {
      clearTimeout(timer);
      generation++;
      busy = false;
      rotating = false;
      const hadAttachment = owned;
      owned = false;
      if (active === contents) active = null;
      if (detach && hadAttachment && !contents.isDestroyed() && channel.isAttached()) try { channel.detach(); } catch { }
    };

    const command = async (method, params) => {
      let timeout;
      try {
        return await Promise.race([
          channel.sendCommand(method, params),
          new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('CPU profiler command timed out')), 6000); timeout.unref(); })
        ]);
      } finally { clearTimeout(timeout); }
    };

    const fail = id => {
      if (id !== generation) return;
      release(true);
      onState('renderer-cpu-unavailable');
    };

    const schedule = id => {
      timer = setTimeout(() => rotate(id), segmentMs);
      timer.unref();
    };

    const rotate = async id => {
      if (id !== generation || !owned || busy || rotating) return;
      clearTimeout(timer);
      rotating = true;
      try {
        const { profile } = await command('Profiler.stop');
        if (id !== generation) return;
        const startWall = Date.now();
        const metrics = hasMetrics ? (await command('Performance.getMetrics').catch(() => null))?.metrics : undefined;
        const endWall = Date.now();
        if (id !== generation) return;
        const timestamp = metrics?.find(metric => metric.name === 'Timestamp')?.value * 1000;
        const midpoint = (startWall + endWall) / 2;
        const profileEnd = profile?.endTime / 1000;
        const synchronized = Number.isFinite(timestamp) && Number.isFinite(profileEnd) && endWall - startWall < 100 &&
          timestamp - profileEnd >= -25 && timestamp - profileEnd < 1500;
        const clock = synchronized ? { start: midpoint - timestamp + profile.startTime / 1000, kind: 'synchronized' } :
          { start: started, kind: 'estimated' };
        started = Date.now();
        await command('Profiler.start');
        if (id !== generation) return;
        schedule(id);
        for (const sample of summarizeProfile(profile, clock)) onSample(contents, sample);
      } catch { fail(id); }
      finally { if (id === generation) rotating = false; }
    };

    const start = async () => {
      if (!eligible || suspended || busy || owned || (active && active !== contents) || contents.isDestroyed()) return;
      if (contents.isDevToolsOpened() || channel.isAttached()) {
        onState('renderer-cpu-debugger-in-use');
        return;
      }
      const id = ++generation;
      active = contents;
      busy = true;
      try {
        channel.attach('1.3');
        owned = true;
        await command('Profiler.enable');
        if (id !== generation) return;
        await command('Profiler.setSamplingInterval', { interval: intervalMs * 1000 });
        if (id !== generation) return;
        hasMetrics = await command('Performance.enable').then(() => true, () => false);
        if (id !== generation) return;
        started = Date.now();
        await command('Profiler.start');
        if (id !== generation) return;
        busy = false;
        onState('renderer-cpu-started');
        schedule(id);
      } catch { fail(id); }
    };

    contents.on('did-start-navigation', (event, url, sameDocument, mainFrame) => {
      if (!(event.isMainFrame ?? mainFrame) || (event.isSameDocument ?? sameDocument)) return;
      if (!discordPage(event.url ?? url)) {
        eligible = false;
        release(true);
      }
    });
    const navigated = () => {
      eligible = discordPage(contents.getURL());
      start();
    };
    contents.on('did-navigate', navigated);
    contents.on('dom-ready', navigated);
    contents.on('unresponsive', () => rotate(generation));
    contents.on('devtools-opened', () => {
      if (!eligible) return;
      release(true);
      onState('renderer-cpu-devtools-open');
    });
    contents.on('devtools-closed', start);
    channel.on('detach', () => {
      if (!owned) return;
      release(false);
      onState('renderer-cpu-detached');
    });
    for (const event of ['hide', 'minimize']) win.on(event, () => { suspended = true; release(true); });
    for (const event of ['show', 'restore']) win.on(event, () => { suspended = false; start(); });
    contents.once('destroyed', () => release(false));
  };
};

module.exports.summarizeProfile = summarizeProfile;
