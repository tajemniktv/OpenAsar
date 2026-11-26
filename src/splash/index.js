const { app, ipcMain } = require('electron');

const moduleUpdater = require("../updater/moduleUpdater");
const updater = require("../updater/updater");

let launched, shown, win, latestState, closeTimer, quickstartTimer, stopLegacyUpdates;


exports.initSplash = (startMin) => {
  launchSplash(startMin);

  const inst = updater.getUpdater();
  if (inst) initNew(inst);
  else initOld();


  if (!shown && (process.env.OPENASAR_QUICKSTART || oaConfig.quickstart)) {
    quickstartTimer = setTimeout(() => {
      if (!win || shown) return;
      launchMain();
      destroySplash();
      setTimeout(exports.pageReady, 100);
    }, 300);
  }
};

exports.focusWindow = () => win?.focus?.();
exports.pageReady = () => {
  if (!launched || shown) return;
  shown = true;
  clearTimeout(quickstartTimer);
  destroySplash();
  process.nextTick(() => events.emit('APP_SHOULD_SHOW'));
};

const destroySplash = () => {
  const splash = win;
  if (!splash || closeTimer) return;
  splash.setSkipTaskbar(true);

  closeTimer = setTimeout(() => {
    closeTimer = undefined;
    if (win !== splash) return;
    splash.hide();
    splash.close();
  }, 100);
};

const launchMain = () => {
  if (launched || !win) return;
  launched = true;
  stopLegacyUpdates?.();
  sendState('starting');
  events.emit('APP_SHOULD_LAUNCH');
};

const sendState = (status, s = {}) => {
  latestState = { status, ...s };
  try {
    win?.webContents.send('state', latestState);
  } catch { }
};


const launchSplash = (startMin) => {
  const splash = win = require('../utils/win')({
    show: false,
    width: 300,
    height: process.platform === 'darwin' ? 300 : 350
  }, 'splash');
  splash.webContents.once('did-finish-load', () => {
    if (latestState) splash.webContents.send('state', latestState);
  });

  const fromSplash = event => win === splash && event.sender === splash.webContents && event.senderFrame?.parent === null;
  const skip = event => { if (fromSplash(event)) launchMain(); };
  const quit = event => { if (fromSplash(event)) app.quit(); };
  ipcMain.on('ss', skip);
  ipcMain.on('sq', quit);

  splash.once('closed', () => {
    if (win === splash) win = null;
    clearTimeout(quickstartTimer);
    clearTimeout(closeTimer);
    closeTimer = undefined;
    stopLegacyUpdates?.();
    ipcMain.removeListener('ss', skip);
    ipcMain.removeListener('sq', quit);
    if (!launched && process.platform !== 'darwin') app.quit();
  });

  if (!startMin) splash.once('ready-to-show', () => { if (!closeTimer) splash.show(); });
};


const events = exports.events = new (require('events').EventEmitter)();

let toSend = 0; // Progress state to send for ModuleUpdater (0 = downloading, 1 = installing)
class UIProgress { // Generic class to track updating and sent states to splash
  constructor(st) {
    this.st = st;

    this.reset();
  }

  reset() {
    Object.assign(this, {
      progress: new Map(),
      done: new Set(),
      total: new Set()
    });
  }

  record(id, state, current, outOf) {
    this.total.add(id);

    if (current) this.progress.set(id, [ current, outOf ?? 100 ]);
    if (state === 'Complete') this.done.add(id);

    this.send();
  }

  send() {
    if ((toSend === -1 && this.progress.size > 0 && this.progress.size > this.done.size) || toSend === this.st) {
      const totals = [...this.progress.values()];
      const outOf = totals.reduce((a, x) => a + x[1], 0);
      const progress = outOf > 0 ? Math.min(100, totals.reduce((a, x) => a + x[0], 0) / outOf * 100) : 0;

      sendState(this.st ? 'installing' : 'downloading', {
        current: Math.min(this.total.size, this.done.size + 1),
        total: this.total.size,
        progress
      });

      return true;
    }
  }
}

const initNew = async (inst) => {
  toSend = -1;

  const retryOptions = {
    skip_host_delta: true,
    skip_module_delta: {},
    skip_all_module_delta: false,
    allow_optional_updates: settings.get('ALLOW_OPTIONAL_UPDATES', true)
  };

  while (true) {
    sendState('checking-for-updates');

    try {
      let installedAnything = false;
      const downloads = new UIProgress(0);
      const installs = new UIProgress(1);

      await inst.updateToLatestWithOptions(retryOptions, ({ task, state, percent }) => {
        const download = task.HostDownload || task.ModuleDownload;
        const install = task.HostInstall || task.ModuleInstall;

        installedAnything = true;

        const simpleRecord = (tracker, x) => tracker.record(x.package_sha256, state, percent);

        if (download != null) simpleRecord(downloads, download);

        if (!downloads.send()) installs.send();

        if (install == null) return;
        simpleRecord(installs, install);

        if (state === 'Failed') {
          if (task.HostInstall != null) {
            retryOptions.skip_host_delta = true;
          } else if (task.ModuleInstall != null) {
            retryOptions.skip_module_delta[install.version.module.name] = true;
          }
        }
      });

      if (!installedAnything) {
        await inst.startCurrentVersion({});
        inst.collectGarbage();

        return launchMain();
      }
    } catch (e) {
      log('Splash', e);
      await new Promise(r => fail(r));
    }
  }
};

const initOld = () => { // "Old" (not v2 / new, win32 only)
  const listeners = [];
  let retryTimer;
  const on = (name, listener) => {
    listeners.push([name, listener]);
    moduleUpdater.events.on(name, listener);
  };
  stopLegacyUpdates = () => {
    clearTimeout(retryTimer);
    for (const [name, listener] of listeners) moduleUpdater.events.removeListener(name, listener);
    stopLegacyUpdates = undefined;
  };

  const downloads = new UIProgress(0), installs = new UIProgress(1);

  const handleFail = () => {
    if (!stopLegacyUpdates || retryTimer) return;
    retryTimer = fail(() => {
      retryTimer = undefined;
      check();
    });
  };
  const check = async () => {
    if (!stopLegacyUpdates) return;
    try {
      await moduleUpdater.checkForUpdates();
    } catch (e) {
      log('Splash', e);
      handleFail();
    }
  };

  on('checked', ({ failed, count }) => { // Finished check
    installs.reset();
    downloads.reset();

    if (failed) handleFail();
      else if (!count) launchMain(); // Count is 0 / undefined
  });

  on('downloaded', ({ failed }) => { // Downloaded all modules
    toSend = 1;

    if (failed > 0) handleFail();
  });

  on('installed', check); // Installed all modules

  on('downloading-module', ({ name, cur, total }) => {
    downloads.record(name, '', cur, total);
    installs.record(name, 'Waiting');
  });

  on('installing-module', ({ name, cur, total }) => {
    installs.record(name, '', cur, total);
  });

  const segment = (tracker) => (({ name }) => {
    tracker.record(name, 'Complete');
  });

  on('downloaded-module', segment(downloads));
  on('installed-module', segment(installs));

  on('manual', (e) => sendState('manual', { details: e })); // Host manual update required

  sendState('checking-for-updates');

  check();
};

const fail = (c) => {
  sendState('fail', { seconds: 10 });

  return setTimeout(c, 10000);
};
