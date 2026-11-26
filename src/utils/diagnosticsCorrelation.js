exports.viewForUrl = value => {
  try {
    const path = new URL(value).pathname;
    if (path === '/channels/@me') return 'friends';
    if (path.startsWith('/channels/@me/')) return 'direct-message';
    if (path.startsWith('/channels/')) return 'channel';
    if (path.startsWith('/popout') || path.startsWith('/stream')) return 'popout';
    if (path.startsWith('/login') || path.startsWith('/register')) return 'sign-in';
  } catch { }
  return 'other';
};

exports.navigationFor = (timeline, start, end, observedAt, observedView) => {
  const current = timeline.findLast(nav => nav.at <= start);
  const during = timeline.find(nav => nav.at > start && nav.at <= end);
  const observed = Number.isFinite(observedAt) && timeline.findLast(nav => nav.at <= observedAt);
  const view = current && observed && current !== observed ? current.view : observedView;
  return {
    navigation: current?.id, navigationDuring: during?.id,
    view: view === 'unknown' ? current?.view ?? view : view
  };
};

exports.matchFrameInput = (frame, input) => {
  if (frame.window !== input.window || frame.document !== input.document) return null;
  const start = frame.sinceStartMs;
  const end = start + frame.durationMs;
  if (frame.firstInputSinceStartMs !== undefined && Math.abs(frame.firstInputSinceStartMs - input.sinceStartMs) <= 4) return 'first-input-timestamp';
  if (input.processingStartSinceStartMs !== undefined && input.processingEndSinceStartMs > start && input.processingStartSinceStartMs < end) return 'handler-overlap';
  if (input.sinceStartMs < end && input.sinceStartMs + input.durationMs > start) return 'interaction-overlap';
  return null;
};
