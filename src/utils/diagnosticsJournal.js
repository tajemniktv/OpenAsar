const fs = require('fs');
const { randomBytes } = require('crypto');
const { join } = require('path');

const historyName = 'openasar-diagnostics-history';
const latestName = 'openasar-diagnostics.json';
const latestStagingPattern = /^openasar-diagnostics\.json\.(\d{13}-[0-9a-f]{12})\.tmp$/;
const sessionPattern = /^(\d{13}-[0-9a-f]{12})\.(?:report\.json(?:\.\d{13}-[0-9a-f]{12}\.tmp)?|\d+\.ndjson|tail\.ndjson)$/;
const segmentSize = 512 * 1024;
const segmentCount = 4;
const sessionCount = 8;
const queueLimit = 256;

const sessionId = start => String(start).padStart(13, '0') + '-' + randomBytes(6).toString('hex');

const atomicWrite = async (path, suffix, text) => {
  const pending = path + '.' + suffix + '.tmp';
  try {
    await fs.promises.writeFile(pending, text, { mode: 0o600 });
    await fs.promises.rename(pending, path);
  } catch (error) {
    await fs.promises.unlink(pending).catch(() => {});
    throw error;
  }
};

module.exports = (profile, started, reportError) => {
  const history = join(profile, historyName);
  const latest = join(profile, latestName);
  const id = sessionId(started);
  const files = [];
  let queue = [], inFlight = [], timer, writing = false, closed = false;
  let segment = 0, segmentBytes = 0, queuedBytes = 0, omitted = 0;

  const guard = async work => {
    try { await work(); }
    catch (error) { reportError(error); }
  };

  const ready = (async () => {
    await fs.promises.mkdir(history, { recursive: true });

    // A schema-2 report predates the archive. Preserve it before publishing this session.
    await (async () => {
      let prior;
      try {
        const stat = await fs.promises.stat(latest);
        if (!stat.isFile() || stat.size > segmentSize) return;
        prior = await fs.promises.readFile(latest, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      let parsed;
      try { parsed = JSON.parse(prior); } catch { return; }
      const at = Date.parse(parsed?.sessionStartedAt);
      if (parsed?.schemaVersion === 2 && Number.isSafeInteger(at) && at >= 0) {
        await atomicWrite(join(history, sessionId(at) + '.report.json'), id, prior);
      }
    })();

    const historyFiles = await fs.promises.readdir(history);
    const sessions = [...new Set(historyFiles.map(file => sessionPattern.exec(file)?.[1]).filter(Boolean))];
    sessions.sort().reverse();
    // Reserve one slot for this session. Unrelated files are left alone.
    const expired = new Set(sessions.filter(session => session !== id).slice(sessionCount - 1));
    for (const file of historyFiles) {
      if (expired.has(sessionPattern.exec(file)?.[1])) await guard(() => fs.promises.unlink(join(history, file)));
    }
    for (const file of await fs.promises.readdir(profile)) {
      if (expired.has(latestStagingPattern.exec(file)?.[1])) await guard(() => fs.promises.unlink(join(profile, file)));
    }
  })();
  ready.catch(reportError);

  const drain = async () => {
    clearTimeout(timer);
    timer = undefined;
    if (writing || closed || !queue.length) return;
    writing = true;
    inFlight = queue;
    queue = [];
    queuedBytes = 0;
    try {
      await ready;
      if (closed) return;
      const data = inFlight.map(line => line.text).join('');
      const bytes = Buffer.byteLength(data);
      if (segmentBytes && segmentBytes + bytes > segmentSize) {
        segment++;
        segmentBytes = 0;
      }
      const file = id + '.' + segment + '.ndjson';
      await fs.promises.appendFile(join(history, file), data, { mode: 0o600 });
      if (!files.includes(file)) files.push(file);
      segmentBytes += bytes;
      while (files.length > segmentCount) {
        await fs.promises.unlink(join(history, files[0]));
        files.shift();
      }
    } catch (error) {
      omitted += inFlight.length;
      reportError(error);
    } finally {
      inFlight = [];
      writing = false;
      if (queue.length && !closed) schedule(false);
    }
  };

  const schedule = urgent => {
    if (writing || closed) return;
    if (urgent) { void drain(); return; }
    if (!timer) {
      timer = setTimeout(drain, 200);
      timer.unref();
    }
  };

  const append = (entry, urgent = false) => {
    if (closed) return;
    const text = JSON.stringify(entry) + '\n';
    const bytes = Buffer.byteLength(text);
    if (bytes > 8192) { omitted++; return; }
    queue.push({ text, bytes });
    queuedBytes += bytes;
    // Limit pending unpublished bytes and leave room for each segment to rotate.
    while (queue.length > queueLimit || queuedBytes > segmentSize / 2) { queuedBytes -= queue.shift().bytes; omitted++; }
    schedule(urgent || queue.length >= 32);
  };

  const writeReport = async report => {
    await ready;
    if (closed) return;
    const encoded = JSON.stringify(report, null, 2);
    await guard(() => atomicWrite(join(history, id + '.report.json'), id, encoded));
    await guard(() => atomicWrite(latest, id, encoded));
  };

  const close = () => {
    closed = true;
    clearTimeout(timer);
    if (!queue.length && !inFlight.length) return;
    try {
      fs.mkdirSync(history, { recursive: true });
      // The tail may overlap a write that completed during shutdown. Sequence IDs distinguish duplicates.
      fs.writeFileSync(join(history, id + '.tail.ndjson'), [...inFlight, ...queue].map(line => line.text).join(''), { mode: 0o600 });
    } catch (error) { reportError(error); }
  };

  return { id, directory: historyName, append, writeReport, close, omitted: () => omitted };
};
