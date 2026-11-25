const { monitorEventLoopDelay } = require('perf_hooks');
const { writeFile, rename, unlink } = require('fs').promises;
const { readFileSync } = require('fs');
const { join } = require('path');

module.exports = (app, ipcMain, userData) => {
  const file = join(userData, 'openasar-diagnostics.json');
  const staging = file + '.' + process.pid + '.tmp';
  const sessionStartedAt = new Date().toISOString();
  const events = [];
  let pending, contents;
  let writes = Promise.resolve();
  const maxEvents = 128;

  const record = (type, details) => {
    if (events.length === maxEvents) events.shift();
    events.push({ time: new Date().toISOString(), type, ...details });
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      const report = JSON.stringify({ sessionStartedAt, events }, null, 2);
      writes = writes.then(async () => {
        try {
          await writeFile(staging, report, { mode: 0o600 });
          await rename(staging, file);
        } catch (e) {
          await unlink(staging).catch(() => {});
          log('Diagnostics', 'Could not write report', e.message);
        }
      });
    }, 1000);
    pending.unref();
  };

  const delay = monitorEventLoopDelay({ resolution: 50 });
  delay.enable();
  const sample = setInterval(() => {
    const ms = Math.round(delay.max / 1e6);
    delay.reset();
    if (ms >= 500) record('main-stall', { ms });
  }, 2000);
  sample.unref();
  app.once('will-quit', () => {
    clearInterval(sample);
    delay.disable();
  });
  app.on('child-process-gone', (_event, details) => {
    if (details.type === 'GPU' && details.reason !== 'clean-exit') {
      record('gpu-exit', { reason: details.reason, exitCode: details.exitCode });
    }
  });

  let lastRendererReport = 0;
  ipcMain.on('DISCORD_UPDATED_QUOTES', (event, message) => {
    if (!contents || event.sender !== contents || event.senderFrame?.parent !== null) return;
    const timing = message?.openAsarDiagnostics;
    if (!timing || Date.now() - lastRendererReport < 900) return;
    const { count, longestMs, scriptMs, renderMs } = timing;
    const values = [count, longestMs, scriptMs, renderMs];
    if (!values.every(value => Number.isInteger(value) && value >= 0 && value <= 1e7) || count < 1) return;
    lastRendererReport = Date.now();
    record('renderer-slow-frames', { count, longestMs, scriptMs, renderMs });
  });

  const rendererCode = readFileSync(join(__dirname, 'rendererDiagnostics.js'), 'utf8');
  return webContents => {
    if (contents) return;
    contents = webContents;
    contents.once('destroyed', () => { contents = null; });
    contents.on('dom-ready', () => {
      if (!/^https:\/\/(?:[a-z0-9-]+\.)?discord\.com\//.test(webContents.getURL())) return;
      webContents.executeJavaScript(rendererCode).catch(e => log('Diagnostics', 'Could not observe renderer', e.message));
    });
  };
};
