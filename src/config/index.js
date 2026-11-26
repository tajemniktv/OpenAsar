const { ipcMain, app, shell } = require('electron');
const { join } = require('path');
const { stat } = require('fs').promises;

ipcMain.on('DISCORD_UPDATED_QUOTES', (e, c) => {
  if (c === 'o') exports.open();
});

const restart = () => {
  app.relaunch();
  app.exit(0);
};

let win;
const fromConfig = event => win && !win.isDestroyed() && event.sender === win.webContents;

ipcMain.on('cs', (event, config) => {
  if (!fromConfig(event)) return;
  if (typeof config === 'string') {
    if (config === 'skunkworks') {
      require('../asarUpdate')(config).then(updated => { if (updated) restart(); });
    }
    return;
  }

  settings.set('openasar', { ...settings.get('openasar', {}), ...config });
  settings.save();
});

ipcMain.on('cg', event => {
  if (fromConfig(event)) event.returnValue = settings.get('openasar', {});
});

ipcMain.on('cr', event => {
  if (!fromConfig(event)) return;
  settings.save();
  restart();
});

ipcMain.on('of', event => {
  if (fromConfig(event)) shell.openPath(require('../paths').getUserData() + '/settings.json');
});

ipcMain.handle('openasar-diagnostics-open', async (event, kind) => {
  if (!fromConfig(event) || event.senderFrame?.parent !== null) return '';
  if (kind !== 'latest' && kind !== 'history') return '';

  const history = kind === 'history';
  const target = join(require('../paths').getUserData(), history ? 'openasar-diagnostics-history' : 'openasar-diagnostics.json');
  const info = await stat(target).catch(() => null);
  if (history ? !info?.isDirectory() : !info?.isFile()) {
    return history ? 'No diagnostics history yet.' : 'No diagnostics report yet.';
  }
  return (await shell.openPath(target)) ? 'OpenAsar could not open the diagnostics.' : '';
});

exports.open = () => {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    return win.focus();
  }

  const config = settings.get('openasar', {});
  config.setup = true;
  settings.set('openasar', config);
  settings.save();

  win = require('../utils/win')({
    width: 500,
    height: 650
  }, 'config');

  win.on('closed', () => {
    win = null;
  });
};
