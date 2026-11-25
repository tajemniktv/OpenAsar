(() => {
  const armed = Symbol.for('openasar.diagnostics');
  if (window[armed] || typeof PerformanceObserver !== 'function') return;
  window[armed] = true;

  const supported = PerformanceObserver.supportedEntryTypes ?? [];
  const pending = new Map();
  const ms = n => Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
  let timer, omitted = 0;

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
    if (!pending.size) return;
    const events = [...pending.values()].flat();
    try { window.DiscordNative?.ipc.send('DISCORD_UPDATED_QUOTES', { openAsarDiagnostics: { events, omitted } }); } catch { }
    pending.clear();
    omitted = 0;
  };

  const queue = (type, entry, context, timings) => {
    let events = pending.get(type);
    if (!events) {
      events = [];
      pending.set(type, events);
    }
    events.push({ type, at: ms(performance.timeOrigin + entry.startTime), view: context, durationMs: ms(entry.duration), ...timings });
    if (events.length > 4) {
      events.sort((a, b) => Math.max(b.blockingMs ?? 0, b.durationMs) - Math.max(a.blockingMs ?? 0, a.durationMs));
      events.pop();
      omitted++;
    }
    timer ??= setTimeout(flush, 900);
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
        return asset ? { owner: 'discord', id: asset[1] } : { owner: 'discord' };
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
    } catch { }
  };

  if (supported.includes('long-animation-frame')) {
    observe('long-animation-frame', (frame, context) => {
      if (frame.duration < 80) return;
      const end = frame.startTime + frame.duration;
      const scripts = frame.scripts ?? [];
      const selected = [...scripts].sort((a, b) => b.duration - a.duration).slice(0, 4);
      queue('renderer-frame', frame, context, {
        blockingMs: ms(frame.blockingDuration),
        beforeRenderMs: ms(frame.renderStart ? frame.renderStart - frame.startTime : frame.duration),
        preLayoutMs: ms(frame.styleAndLayoutStart && frame.renderStart ? frame.styleAndLayoutStart - frame.renderStart : 0),
        postLayoutStartMs: ms(frame.styleAndLayoutStart ? end - frame.styleAndLayoutStart : 0),
        scriptMs: ms(scripts.reduce((sum, script) => sum + script.duration, 0)),
        forcedLayoutMs: ms(scripts.reduce((sum, script) => sum + (script.forcedStyleAndLayoutDuration ?? 0), 0)),
        hadInput: frame.firstUIEventTimestamp > 0,
        scripts: selected.map(script => ({
          ...scriptSource(script.sourceURL),
          offset: Number.isInteger(script.sourceCharPosition) && script.sourceCharPosition >= 0 ? script.sourceCharPosition : undefined,
          entryPoint: script.invokerType,
          durationMs: ms(script.duration),
          forcedLayoutMs: ms(script.forcedStyleAndLayoutDuration),
          pauseMs: ms(script.pauseDuration)
        }))
      });
    });
  } else {
    observe('longtask', (task, context) => {
      if (task.duration >= 80) queue('renderer-task', task, context, { attribution: task.name });
    });
  }

  observe('event', (entry, context) => {
    if (entry.duration < 80 || !entry.interactionId) return;
    const input = entry.name.startsWith('key') ? 'keyboard' : entry.name.startsWith('pointer') || entry.name === 'click' ? 'pointer' : 'other';
    const delay = entry.processingStart - entry.startTime;
    const processing = entry.processingEnd - entry.processingStart;
    queue('renderer-input', entry, context, {
      input,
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

  window.addEventListener('pagehide', flush);
})();
