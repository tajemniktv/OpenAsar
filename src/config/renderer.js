const config = Native.get();

for (const input of document.querySelectorAll('main input[type="checkbox"]')) {
  input.checked = config[input.id] ?? input.checked;
  input.addEventListener('change', () => {
    config[input.id] = input.checked;
    Native.set({ [input.id]: input.checked });
  });
}

const preset = document.getElementById('cmdPreset');
preset.value = config.cmdPreset ?? 'perf';
if (!preset.value) preset.value = 'balanced';
preset.addEventListener('change', () => {
  config.cmdPreset = preset.value;
  Native.set({ cmdPreset: preset.value });
});

const settingsTab = document.getElementById('settings-tab');
const themingTab = document.getElementById('theming-tab');
const advancedTab = document.getElementById('advanced-tab');
const general = document.getElementById('settings');
const theming = document.getElementById('theming');
const advanced = document.getElementById('advanced');
const css = document.getElementById('css');
css.value = config.css ?? '';

const saveCss = () => {
  if (css.value === (config.css ?? '')) return;
  config.css = css.value;
  Native.set({ css: config.css });
};

const showSection = selected => {
  if (selected !== theming) saveCss();
  for (const [button, panel] of [[settingsTab, general], [themingTab, theming], [advancedTab, advanced]]) {
    panel.hidden = panel !== selected;
    button.setAttribute('aria-pressed', String(!panel.hidden));
  }
};

let clicks = 0;
let firstClick = 0;
settingsTab.addEventListener('click', () => {
  showSection(general);
  if (Date.now() - firstClick > 5000) {
    clicks = 0;
    firstClick = Date.now();
  }
  if (++clicks === 10 && confirm('Opt in to skunkworks builds?')) Native.set('skunkworks');
});

themingTab.addEventListener('click', () => showSection(theming));
advancedTab.addEventListener('click', () => showSection(advanced));
const diagnosticsStatus = document.getElementById('diagnostics-status');
const openDiagnostics = async kind => {
  let message;
  try { message = await Native.openDiagnostics(kind); }
  catch { message = 'OpenAsar could not open the diagnostics.'; }
  diagnosticsStatus.textContent = message ?? '';
  diagnosticsStatus.hidden = !message;
};
document.getElementById('diagnostics-report').addEventListener('click', () => openDiagnostics('latest'));
document.getElementById('diagnostics-history').addEventListener('click', () => openDiagnostics('history'));
css.addEventListener('change', saveCss);
window.addEventListener('beforeunload', saveCss);
document.getElementById('close').addEventListener('click', () => window.close());
document.getElementById('restart').addEventListener('click', () => {
  saveCss();
  Native.restart();
});
