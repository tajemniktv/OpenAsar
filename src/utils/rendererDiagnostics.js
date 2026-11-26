(() => {
  const armed = Symbol.for('openasar.diagnostics');
  if (window[armed] || typeof PerformanceObserver !== 'function') return;
  window[armed] = true;

  const supported = PerformanceObserver.supportedEntryTypes ?? [];
  const observing = new Set();
  const pending = new Map();
  const interactions = new Map();
  const interactionById = new Map();
  const omittedByType = {};
  const ms = n => Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
  const optionalMs = n => Number.isFinite(n) && n >= 0 ? ms(n) : undefined;
  const documentStartedAt = ms(performance.timeOrigin);
  let timer, omitted = 0, deduplicatedInputs = 0, nextInteraction = 0;

  const view = () => {
    if (document.getElementById('openasar-item')) return 'settings';
    const path = location.pathname;
    if (path === '/channels/@me') return 'friends';
    if (path.startsWith('/channels/@me/')) return 'direct-message';
    if (path.startsWith('/channels/')) return 'channel';
    if (path.startsWith('/popout') || path.startsWith('/stream')) return 'popout';
    if (path.startsWith('/login') || path.startsWith('/register')) return 'sign-in';
    return 'other';
  };

  const flush = () => {
    clearTimeout(timer);
    timer = null;
    if (!pending.size && !deduplicatedInputs) return;
    const events = [...pending.values()].flat();
    try {
      window.DiscordNative?.ipc.send('DISCORD_UPDATED_QUOTES', {
        openAsarDiagnostics: { events, omitted, omittedByType: { ...omittedByType }, deduplicatedInputs, documentStartedAt }
      });
    } catch { }
    for (const event of pending.get('renderer-input') ?? []) {
      const state = interactionById.get(event.interaction);
      if (state) state.sent = event;
    }
    pending.clear();
    omitted = 0;
    deduplicatedInputs = 0;
    for (const key of Object.keys(omittedByType)) delete omittedByType[key];
  };

  const queue = (type, entry, context, timings) => {
    let events = pending.get(type);
    if (!events) {
      events = [];
      pending.set(type, events);
    }
    const event = { type, at: ms(performance.timeOrigin + entry.startTime), observedAt: ms(performance.timeOrigin + (performance.now?.() ?? entry.startTime)), view: context, durationMs: ms(entry.duration), ...timings };
    if (type === 'renderer-input' && event.interaction) {
      const index = events.findIndex(item => item.interaction === event.interaction);
      if (index !== -1) {
        deduplicatedInputs++;
        const prior = events[index];
        const better = event.durationMs > prior.durationMs ||
          (event.durationMs === prior.durationMs && event.processingMs > prior.processingMs);
        if (better) events[index] = event;
        return;
      }
    }
    events.push(event);
    if (events.length > 4) {
      events.sort((a, b) => Math.max(b.blockingMs ?? 0, b.durationMs) - Math.max(a.blockingMs ?? 0, a.durationMs));
      events.pop();
      omitted++;
      omittedByType[type] = (omittedByType[type] ?? 0) + 1;
    }
    timer ??= setTimeout(flush, 900);
  };

  const fingerprint = text => {
    // Identifies only an already-public asset basename which was too unusual to store as text.
    let hash = 2166136261;
    for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
    return (hash >>> 0).toString(16).padStart(8, '0');
  };

  const scriptSource = source => {
    if (source === 'openasar://main-window.js') return { owner: 'openasar' };
    if (source === 'openasar://custom-js.js') return { owner: 'openasar-custom' };
    if (source === 'openasar://diagnostics.js') return { owner: 'openasar-diagnostics' };
    if (/^file:\/\/\/(?:Vencord|Equicord)(?:Renderer|Preload)$/.test(source)) return { owner: 'equicord-vencord' };
    const module = /^file:\/\/\/(?:Extracted)?WebpackModule(\d{1,10})$/.exec(source);
    if (module) return { owner: 'discord-webpack', id: module[1] };
    if (/^(?:betterdiscord|shelter|replugged):/.test(source)) return { owner: 'other-client-mod' };
    if (source?.startsWith('chrome-extension://')) return { owner: 'extension' };
    try {
      const url = new URL(source);
      if (url.protocol === 'https:' && (url.hostname === 'discord.com' || url.hostname.endsWith('.discord.com'))) {
        const asset = /^\/assets\/([0-9a-f]{6,48})\.js$/i.exec(url.pathname);
        if (asset) return { owner: 'discord', id: asset[1], sourceKind: 'asset' };
        const chunk = /^\/assets\/([a-z0-9][a-z0-9_-]{0,63}\.[0-9a-f]{8,48})\.js$/i.exec(url.pathname);
        if (chunk) return { owner: 'discord', id: chunk[1], sourceKind: 'asset' };
        const publicScript = /^\/assets\/([^/]{1,140}\.js)$/i.exec(url.pathname);
        if (publicScript) return { owner: 'discord', id: 'asset-' + fingerprint(publicScript[1]), sourceKind: 'asset' };
        return { owner: 'discord', sourceKind: url.pathname === location.pathname ? 'document' : 'other-script' };
      }
      if (url.protocol === 'http:' || url.protocol === 'https:') return { owner: 'external' };
    } catch { }
    return { owner: 'unknown' };
  };

  const observe = (type, visit, options = {}) => {
    if (!supported.includes(type)) return;
    const observer = new PerformanceObserver(list => {
      const context = view();
      for (const entry of list.getEntries()) visit(entry, context);
    });
    try {
      observer.observe({ type, buffered: true, ...options });
      observing.add(type);
    } catch { }
  };

  if (supported.includes('long-animation-frame')) {
    observe('long-animation-frame', (frame, context) => {
      if (frame.duration < 80) return;
      const end = frame.startTime + frame.duration;
      const scripts = frame.scripts ?? [];
      const selected = [...scripts].sort((a, b) => b.duration - a.duration).slice(0, 4);
      const paint = frame.paintTime > 0 && frame.paintTime >= frame.startTime && frame.paintTime <= end + 1 ? frame.paintTime : undefined;
      const presented = Number.isFinite(frame.presentationTime) && frame.presentationTime >= paint ? frame.presentationTime : undefined;
      const absoluteTime = stamp => stamp === undefined ? undefined : ms(performance.timeOrigin + stamp);
      queue('renderer-frame', frame, context, {
        blockingMs: ms(frame.blockingDuration),
        beforeRenderMs: ms(frame.renderStart ? frame.renderStart - frame.startTime : frame.duration),
        preLayoutMs: ms(frame.styleAndLayoutStart && frame.renderStart ? frame.styleAndLayoutStart - frame.renderStart : 0),
        postLayoutStartMs: ms(frame.styleAndLayoutStart ? end - frame.styleAndLayoutStart : 0),
        renderStyleMs: optionalMs(frame.styleDuration), renderLayoutMs: optionalMs(frame.layoutDuration),
        paintAt: absoluteTime(paint), presentedAt: absoluteTime(presented),
        scriptMs: ms(scripts.reduce((sum, script) => sum + script.duration, 0)),
        forcedLayoutMs: ms(scripts.reduce((sum, script) => sum + (script.forcedStyleAndLayoutDuration ?? 0), 0)),
        hadInput: frame.firstUIEventTimestamp > 0,
        firstInputAt: frame.firstUIEventTimestamp > 0 ? ms(performance.timeOrigin + frame.firstUIEventTimestamp) : undefined,
        scripts: selected.map(script => ({
          ...scriptSource(script.sourceURL),
          offset: Number.isInteger(script.sourceCharPosition) && script.sourceCharPosition >= 0 ? script.sourceCharPosition : undefined,
          entryPoint: script.invokerType,
          durationMs: ms(script.duration),
          forcedLayoutMs: ms(script.forcedStyleAndLayoutDuration),
          forcedStyleRecalcMs: optionalMs(script.forcedStyleDuration), forcedReflowMs: optionalMs(script.forcedLayoutDuration),
          pauseMs: ms(script.pauseDuration)
        }))
      });
    });
  }
  if (!observing.has('long-animation-frame')) {
    observe('longtask', (task, context) => {
      if (task.duration >= 80) queue('renderer-task', task, context, { attribution: task.name });
    });
  }

  observe('event', (entry, context) => {
    if (entry.duration < 80 || !entry.interactionId) return;
    let interaction = interactions.get(entry.interactionId);
    if (!interaction) {
      interaction = { id: ++nextInteraction };
      interactions.set(entry.interactionId, interaction);
      interactionById.set(interaction.id, interaction);
      if (interactions.size > 256) {
        const oldest = interactions.keys().next().value;
        interactionById.delete(interactions.get(oldest).id);
        interactions.delete(oldest);
      }
    }
    const input = entry.name.startsWith('key') ? 'keyboard' : entry.name.startsWith('pointer') || entry.name === 'click' ? 'pointer' : 'other';
    const delay = entry.processingStart - entry.startTime;
    const processing = entry.processingEnd - entry.processingStart;
    const sent = interaction.sent;
    if (sent && (ms(entry.duration) < sent.durationMs ||
      (ms(entry.duration) === sent.durationMs && ms(processing) <= sent.processingMs))) {
      deduplicatedInputs++;
      timer ??= setTimeout(flush, 900);
      return;
    }
    queue('renderer-input', entry, context, {
      input, interaction: interaction.id,
      processingAt: ms(performance.timeOrigin + entry.processingStart),
      processingEndAt: ms(performance.timeOrigin + entry.processingEnd),
      inputDelayMs: ms(delay),
      processingMs: ms(processing),
      presentationMs: ms(entry.duration - delay - processing)
    });
  }, { durationThreshold: 80 });

  observe('resource', (entry, context) => {
    if (entry.duration < 1200) return;
    let resource = 'other';
    try {
      const url = new URL(entry.name);
      const host = url.hostname;
      if (host === 'cdn.discordapp.com' || host === 'media.discordapp.net') resource = 'discord-media';
      else if (host === 'discord.com' || host.endsWith('.discord.com')) resource = url.pathname.startsWith('/api/') ? 'discord-api' : 'discord-assets';
      else if (url.protocol === 'https:' || url.protocol === 'http:') resource = 'external';
    } catch { }
    queue('renderer-resource', entry, context, {
      resource,
      beforeRequestMs: entry.requestStart > 0 ? ms(entry.requestStart - entry.startTime) : undefined,
      responseWaitMs: entry.requestStart > 0 && entry.responseStart > 0 ? ms(entry.responseStart - entry.requestStart) : undefined,
      transferMs: entry.responseStart > 0 ? ms(entry.responseEnd - entry.responseStart) : undefined
    });
  });

  // Sample visible animation cadence around input without scheduling frames while Discord is idle.
  const cadence = typeof requestAnimationFrame === 'function' && Boolean(document.addEventListener);
  if (cadence) {
    let raf, stopAt = 0, sample;
    const sampleFrame = now => {
      raf = undefined;
      if (document.hidden) { sample = undefined; return; }
      if (!sample) sample = { start: now, last: now, frameIntervals: 0, gaps32: 0, gaps50: 0, gaps80: 0, longestGapMs: 0 };
      else {
        const gap = now - sample.last;
        sample.last = now;
        sample.frameIntervals++;
        if (gap >= 32) sample.gaps32++;
        if (gap >= 50) sample.gaps50++;
        if (gap >= 80) sample.gaps80++;
        sample.longestGapMs = Math.max(sample.longestGapMs, ms(gap));
      }
      if (now - sample.start >= 1000 || now >= stopAt) {
        const { start, last, ...timings } = sample;
        if (timings.frameIntervals > 0) queue('renderer-cadence', { startTime: start, duration: last - start }, view(), timings);
        sample = undefined;
      }
      if (now < stopAt) raf = requestAnimationFrame(sampleFrame);
    };
    const startCadence = () => {
      if (document.hidden) return;
      stopAt = performance.now() + 1700;
      raf ??= requestAnimationFrame(sampleFrame);
    };
    document.addEventListener('pointerdown', startCadence, { passive: true, capture: true });
    document.addEventListener('keydown', startCadence, { passive: true, capture: true });
    window.navigation?.addEventListener('navigate', startCadence);
    startCadence();
  }

  window.addEventListener('pagehide', flush);
  const frameTiming = window.PerformanceLongAnimationFrameTiming?.prototype;
  return {
    frames: observing.has('long-animation-frame'), tasks: observing.has('longtask'),
    input: observing.has('event'), resources: observing.has('resource'), cadence,
    framePaint: Boolean(frameTiming && 'paintTime' in frameTiming),
    framePresentation: Boolean(frameTiming && 'presentationTime' in frameTiming),
    frameStyle: Boolean(frameTiming && 'styleDuration' in frameTiming),
    frameLayout: Boolean(frameTiming && 'layoutDuration' in frameTiming)
  };
})();
