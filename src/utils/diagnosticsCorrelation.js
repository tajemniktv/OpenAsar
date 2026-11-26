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

const overlap = (from, until, start, end) => Math.max(0, Math.min(until, end) - Math.max(from, start));

exports.presentationFor = (frame, input) => {
  const start = input.processingEndSinceStartMs;
  const end = input.sinceStartMs + input.durationMs;
  if (!Number.isFinite(start) || start >= end) return undefined;
  const frameStart = frame.sinceStartMs;
  const frameEnd = frameStart + frame.durationMs;
  const frameOverlapMs = overlap(start, end, frameStart, frameEnd);
  const paint = frame.paintSinceStartMs;
  const presented = frame.presentedSinceStartMs;
  const matchesPresentation = Number.isFinite(paint) && Number.isFinite(presented) && presented >= start && Math.abs(presented - end) <= 8;
  if (!frameOverlapMs && !matchesPresentation) return undefined;

  const renderStart = frameStart + frame.beforeRenderMs;
  const styleLayoutStart = frameEnd - frame.postLayoutStartMs;
  return {
    frameOverlapMs,
    beforeRenderOverlapMs: renderStart <= frameEnd ? overlap(start, end, frameStart, renderStart) : undefined,
    preStyleLayoutOverlapMs: frame.postLayoutStartMs > 0 && renderStart <= styleLayoutStart ? overlap(start, end, renderStart, styleLayoutStart) : undefined,
    afterStyleLayoutStartOverlapMs: frame.postLayoutStartMs > 0 ? overlap(start, end, styleLayoutStart, frameEnd) : undefined,
    frameEndToEstimatedNextPaintMs: Math.max(0, end - Math.max(frameEnd, start)),
    paintToMatchedPresentationMs: matchesPresentation ? presented - Math.max(paint, start) : undefined
  };
};

exports.matchCpuIncident = (buckets, incident) => {
  const start = incident.sinceStartMs;
  const end = start + incident.durationMs;
  const last = buckets[buckets.length - 1];
  if (!last || start >= last.at + last.detail.durationMs || end <= buckets[0].at) {
    return { matches: [], profiledOverlapMs: 0, profiledStageOverlapMs: 0 };
  }
  let stageStart = start, stageEnd = end;
  const handlerStart = incident.processingStartSinceStartMs;
  const handlerEnd = incident.processingEndSinceStartMs;
  if (handlerStart >= start && handlerEnd <= end) {
    if (incident.dominantDelay === 'input-queue') stageEnd = handlerStart;
    if (incident.dominantDelay === 'handler') { stageStart = handlerStart; stageEnd = handlerEnd; }
    if (incident.dominantDelay === 'presentation') stageStart = handlerEnd;
  }

  const matches = [];
  let profiledOverlapMs = 0;
  let profiledStageOverlapMs = 0;
  for (const bucket of buckets) {
    const until = bucket.at + bucket.detail.durationMs;
    const overlapMs = overlap(bucket.at, until, start, end);
    if (!overlapMs) continue;
    profiledOverlapMs += overlapMs;
    const stageOverlapMs = overlap(bucket.at, until, stageStart, stageEnd);
    profiledStageOverlapMs += stageOverlapMs;
    matches.push({ bucket, overlapMs, stageOverlapMs });
  }
  matches.sort((a, b) => b.stageOverlapMs - a.stageOverlapMs || b.overlapMs - a.overlapMs ||
    b.bucket.detail.sampledBusyMs - a.bucket.detail.sampledBusyMs);
  return { matches: matches.slice(0, 2), profiledOverlapMs, profiledStageOverlapMs };
};
