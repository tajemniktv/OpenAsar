(() => {
  const supported = PerformanceObserver.supportedEntryTypes;
  const frames = supported.includes('long-animation-frame');
  if (!frames && !supported.includes('longtask')) return;

  let sample, timer;
  const observer = new PerformanceObserver(entries => {
    for (const entry of entries.getEntries()) {
      if (entry.duration < 120) continue;
      sample ??= { count: 0, longestMs: 0, scriptMs: 0, renderMs: 0 };
      sample.count++;
      sample.longestMs = Math.max(sample.longestMs, Math.round(entry.duration));
      for (const script of entry.scripts ?? []) sample.scriptMs += Math.round(script.duration);
      if (entry.styleAndLayoutStart > 0) {
        sample.renderMs += Math.round(Math.max(0, entry.startTime + entry.duration - entry.styleAndLayoutStart));
      }
    }
    if (!sample || timer) return;
    timer = setTimeout(() => {
      try { window.DiscordNative?.ipc.send('DISCORD_UPDATED_QUOTES', { openAsarDiagnostics: sample }); } catch { }
      sample = null;
      timer = null;
    }, 1000);
  });
  observer.observe({ type: frames ? 'long-animation-frame' : 'longtask' });
})();
