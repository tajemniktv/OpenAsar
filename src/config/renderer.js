const config = Native.get();

for (const input of document.querySelectorAll('#settings input')) {
  input.checked = config[input.id] ?? input.checked;
  input.addEventListener('change', () => {
    config[input.id] = input.checked;
    Native.set(config);
  });
}

const preset = document.getElementById('cmdPreset');
preset.value = config.cmdPreset ?? 'perf';
if (!preset.value) preset.value = 'balanced';
preset.addEventListener('change', () => {
  config.cmdPreset = preset.value;
  Native.set(config);
});

const settingsTab = document.getElementById('settings-tab');
const themingTab = document.getElementById('theming-tab');
const general = document.getElementById('settings');
const theming = document.getElementById('theming');
const css = document.getElementById('css');
css.value = config.css ?? '';

const saveCss = () => {
  if (css.value === (config.css ?? '')) return;
  config.css = css.value;
  Native.set(config);
};

const showTheming = show => {
  if (!show) saveCss();
  general.hidden = show;
  theming.hidden = !show;
  settingsTab.setAttribute('aria-pressed', String(!show));
  themingTab.setAttribute('aria-pressed', String(show));
};

let clicks = 0;
let firstClick = 0;
settingsTab.addEventListener('click', () => {
  showTheming(false);
  if (Date.now() - firstClick > 5000) {
    clicks = 0;
    firstClick = Date.now();
  }
  if (++clicks === 10 && confirm('Opt in to skunkworks builds?')) Native.set('skunkworks');
});

themingTab.addEventListener('click', () => showTheming(true));
css.addEventListener('change', saveCss);
window.addEventListener('beforeunload', saveCss);
document.getElementById('close').addEventListener('click', () => window.close());
document.getElementById('restart').addEventListener('click', () => {
  saveCss();
  Native.restart();
});
