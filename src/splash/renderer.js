const statusText = document.getElementById('status');
const spinner = document.getElementById('spinner');
const progressBar = document.getElementById('progress');
const manualUpdate = document.getElementById('manual');
let retryTimer;

Splash.onState(({ status, current, total, progress, seconds, details }) => {
  clearTimeout(retryTimer);
  const updating = status === 'downloading' || status === 'installing';
  spinner.hidden = status === 'manual';
  progressBar.hidden = !updating;
  manualUpdate.hidden = status !== 'manual';
  if (updating) {
    statusText.textContent = `${status === 'downloading' ? 'Downloading' : 'Installing'} update ${current} of ${total}`;
    progressBar.value = progress;
  } else if (status === 'fail') {
    const tick = remaining => {
      statusText.textContent = remaining > 0 ? `Update failed. Retrying in ${remaining}s…` : 'Checking for updates…';
      if (remaining > 0) retryTimer = setTimeout(() => tick(remaining - 1), 1000);
    };
    tick(seconds);
  } else if (status === 'manual') {
    statusText.textContent = 'Discord update available';
    let version;
    try { version = JSON.parse(details).name; } catch { }
    document.getElementById('version').textContent = version ?? '';
  } else {
    statusText.textContent = status === 'starting' ? 'Starting Discord…' : 'Checking for updates…';
  }
});

document.getElementById('skip').addEventListener('click', Splash.skip);
document.getElementById('quit').addEventListener('click', Splash.quit);
