const { app, session, desktopCapturer, ipcMain } = require('electron');
const { readFileSync } = require('fs');
const { join } = require('path');

if (!settings.get('enableHardwareAcceleration', true)) app.disableHardwareAcceleration();
process.env.PULSE_LATENCY_MSEC = process.env.PULSE_LATENCY_MSEC ?? 30;

const buildInfo = require('./utils/buildInfo');
app.setVersion(buildInfo.version); // More global because discord / electron
global.releaseChannel = buildInfo.releaseChannel;

log('BuildInfo', buildInfo);

const Constants = require('./Constants');
app.setAppUserModelId(Constants.APP_ID);

if (buildInfo.releaseChannel !== 'stable' && process.platform === 'linux') {
  app.setName(app.getName() + '-' + buildInfo.releaseChannel);
}

const fatal = e => log('Fatal', e);
process.on('uncaughtException', console.error);

const splash = require('./splash');
const updater = require('./updater/updater');
const moduleUpdater = require('./updater/moduleUpdater');
const autoStart = require('./autoStart');
const diagnostics = oaConfig.performanceDiagnostics === true
  ? require('./utils/diagnostics')(app, ipcMain, require('./paths').getUserData(), {
    openAsar: oaVersion, discord: buildInfo.version, electron: process.versions.electron, chromium: process.versions.chrome,
    platform: process.platform, arch: process.arch
  }) : null;
const watchCpuDiagnostics = diagnostics ? require('./utils/rendererCpuDiagnostics')(diagnostics.recordCpu, diagnostics.mark) : null;
const measure = (operation, work) => diagnostics ? diagnostics.measure(operation, work) : work();

const formatOaVersion = () => {
  if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(oaVersion)) return oaVersion;
  if (!oaVersion.includes('-')) return oaVersion;

  const [ channel, ...detailParts ] = oaVersion.split('-');
  const detail = detailParts.join('-');
  return channel === 'nightly' ? `(${detail})` : `${channel} (${detail})`;
};

let desktopCore;
const startCore = () => {
  diagnostics?.mark('core-start');
  // Discord requests picker previews with window icons. Capture itself uses the chosen source ID.
  if (oaConfig.limitCaptureThumbnails === true) require('./utils/desktopCapture')(desktopCapturer);

  if (!oaConfig.preserveContentSecurityPolicy && (oaConfig.js || oaConfig.css)) {
    session.defaultSession.webRequest.onHeadersReceived({ urls: ['https://discord.com/*', 'https://*.discord.com/*'] }, (d, cb) => {
      if (d.resourceType !== 'mainFrame' && d.resourceType !== 'subFrame') return cb({});
      const responseHeaders = { ...d.responseHeaders };
      for (const key of Object.keys(responseHeaders)) {
        if (key.toLowerCase() === 'content-security-policy') delete responseHeaders[key];
      }
      cb({ responseHeaders });
    });
  }

  const injected = readFileSync(join(__dirname, 'mainWindow.js'), 'utf8')
    .replaceAll('<version>', JSON.stringify(formatOaVersion()))
    .replaceAll('<notrack>', oaConfig.noTrack !== false)
    .replaceAll('<themesync>', oaConfig.themeSync !== false);
  const rendererScript = diagnostics ? injected + '\n//# sourceURL=openasar://main-window.js' : injected;
  const customScript = diagnostics && oaConfig.js ? oaConfig.js + '\n//# sourceURL=openasar://custom-js.js' : oaConfig.js;
  const configuredEndpoint = process.env.DISCORD_WEBAPP_ENDPOINT ?? settings.get('WEBAPP_ENDPOINT');
  let configuredOrigin;
  try { configuredOrigin = new URL(configuredEndpoint).origin; } catch { }
  const isWebappPage = url => {
    let page;
    try { page = new URL(url); } catch { return false; }
    if (page.protocol !== 'https:' && page.protocol !== 'http:') return false;
    return page.origin === configuredOrigin || /^https:\/\/(?:[a-z0-9-]+\.)?discord(?:app)?\.com$/.test(page.origin);
  };

  app.on('browser-window-created', (e, bw) => { // Main window injection
    if (!bw.resizable) return;
    diagnostics?.watch(bw.webContents);
    watchCpuDiagnostics?.(bw);
    if (oaConfig.settingsShortcut === true) {
      bw.webContents.on('before-input-event', (event, input) => {
        const modifier = process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta;
        if (input.type !== 'keyDown' || !modifier || input.alt || !input.shift || input.code !== 'KeyO') return;
        event.preventDefault();
        if (!input.isAutoRepeat) require('./config').open();
      });
    }

    bw.webContents.on('dom-ready', () => {
      // Current desktop core publishes this ID before loading the main window's first document.
      const mainWindowId = global.mainWindowId;
      if ((!mainWindowId || bw.id === mainWindowId) && isWebappPage(bw.webContents.getURL())) {
        splash.pageReady(); // Show the main window before Core's load completion callback.
      }
      bw.webContents.executeJavaScript(rendererScript).catch(e => log('Window', 'Failed to initialize OpenAsar', e));
      if (oaConfig.css) bw.webContents.insertCSS(oaConfig.css).catch(e => log('Window', 'Failed to apply custom CSS', e));
      if (customScript) bw.webContents.executeJavaScript(customScript).catch(e => log('Window', 'Failed to apply custom JavaScript', e));
    });
  });

  desktopCore = measure('require-desktop-core', () => require('discord_desktop_core'));

  const desktopTTI = new Proxy({}, {
    get: (target, prop) => {
      if (typeof target[prop] === 'undefined') {
        target[prop] = () => { };
      }
      return target[prop];
    }
  });

  measure('desktop-core-startup', () => desktopCore.startup({
    splashScreen: splash,
    moduleUpdater,
    buildInfo,
    Constants,
    updater,
    autoStart,

    // Just requires
    appSettings: require('./appSettings'),
    paths: require('./paths'),

    // Stubs
    GPUSettings: {
      replace: () => {}
    },
    crashReporterSetup: {
      isInitialized: () => true,
      getGlobalSentry: () => null,
      metadata: {}
    },
    logger: {
      createLogger: () => ({
        error: () => {},
        info: () => {},
        warn: () => {}
      }),
      initializeLogging: () => {},
      ipcMainRendererLogger: () => {}
    },
    analytics: new Proxy({}, {
      get: (target, prop) => {
        if (prop === 'getDesktopTTI') return () => desktopTTI;
        if (typeof target[prop] === 'undefined') {
          target[prop] = () => { };
        }
        return target[prop];
      }
    })
  }));
};

const startUpdate = () => {
  diagnostics?.mark('app-ready');
  const urls = [
    oaConfig.noTrack !== false ? 'https://*/api/*/science' : '',
    oaConfig.noTrack !== false ? 'https://*/api/*/metrics' : '',
    oaConfig.noTyping === true ? 'https://*/api/*/typing' : ''
  ].filter(x => x);

  if (urls.length > 0) session.defaultSession.webRequest.onBeforeRequest({ urls }, (e, cb) => cb({ cancel: true }));

  const startMin = process.argv?.includes?.('--start-minimized');
  if (Constants.USE_NEW_UPDATER && measure('native-updater-init', () => updater.tryInitUpdater(buildInfo, Constants.NEW_UPDATE_ENDPOINT, Constants.USE_RUST_BSPATCH))) {
    diagnostics?.mark('updater-ready', { mode: 'native' });
    const inst = updater.getUpdater();

    inst.on('host-updated', () => autoStart.update(() => {}));
    inst.on('unhandled-exception', fatal);
    inst.on('InconsistentInstallerState', fatal);
    inst.on('update-error', console.error);

    require('./firstRun').do();
  } else {
    try {
      measure('legacy-updater-init', () => moduleUpdater.init(Constants.UPDATE_ENDPOINT, buildInfo));
      diagnostics?.mark('updater-ready', { mode: 'legacy' });
    } catch (e) {
      log('Modules', 'Failed to init module updater', e);
    }
  }

  splash.events.once('APP_SHOULD_LAUNCH', () => {
    if (!process.env.OPENASAR_NOSTART) startCore();
  });

  let done;
  splash.events.once('APP_SHOULD_SHOW', () => {
    if (done) return;
    done = true;

    desktopCore.setMainWindowVisible(!startMin);
    diagnostics?.mark(startMin ? 'main-window-minimized' : 'main-window-shown');

    setTimeout(() => { // Try to update our asar
      const config = require('./config');
      if (oaConfig.setup !== true) config.open();

      if (oaConfig.autoupdate !== false) {
        try {
          require('./asarUpdate')();
        } catch (e) {
          log('AsarUpdate', e);
        }
      }
    }, 3000);
  });

  diagnostics?.mark('splash-start');
  splash.initSplash(startMin);
};


module.exports = () => {
  app.on('second-instance', (e, a) => {
    desktopCore?.handleOpenUrl?.(a.includes('--url') && a[a.indexOf('--') + 1]); // Change url of main window if protocol is used (uses like "discord --url -- discord://example")
  });

  if (!app.requestSingleInstanceLock() && !(process.argv?.includes?.('--multi-instance') || oaConfig.multiInstance === true)) return app.quit();
  app.whenReady().then(startUpdate);
};
