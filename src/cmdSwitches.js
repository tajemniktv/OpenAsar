const { join } = require('path');
const { app } = require('electron');

const paths = require('./paths');

const presets = {
  'base': '--autoplay-policy=no-user-gesture-required --disable-features=WinRetrieveSuggestionsOnlyOnDemand,HardwareMediaKeyHandling,MediaSessionService,UseEcoQoSForBackgroundProcess,IntensiveWakeUpThrottling,AllowAggressiveThrottlingWithWebSocket --disable-background-timer-throttling --disable-renderer-backgrounding', // Base Discord
  // Leave EnableDrDc at Chromium's default. Forcing it can crash the GPU process (#257).
  'perf': `--enable-gpu-rasterization --enable-zero-copy --ignore-gpu-blocklist --enable-hardware-overlays=single-fullscreen,single-on-top,underlay --enable-features=CanvasOopRasterization,BackForwardCache:TimeToLiveInBackForwardCacheInSeconds/300/should_ignore_blocklists/true/enable_same_site/true,ThrottleDisplayNoneAndVisibilityHiddenCrossOriginIframes,UseSkiaRenderer,WebAssemblyLazyCompilation --disable-features=Vulkan --force_high_performance_gpu`, // Performance
  'battery': '--enable-features=TurnOffStreamingMediaCachingOnBattery --force_low_power_gpu' // Known to have better battery life for Chromium?
};

module.exports = () => {
  const flags = ('base,' + (oaConfig.cmdPreset || 'perf')).split(',').reduce((a, x) => a.concat(presets[x]?.split(' ')), (oaConfig.customFlags ?? '').split(' '));
  if (process.platform === 'linux' && settings.get('openH264Enabled', true))
    flags.push('--enable-libopenh264', '--openh264-library-path=' + join(paths.getAssetCachePath(), 'openh264', 'libopenh264-2.5.1-linux64.7.so'));

  const switches = new Map();
  for (const flag of flags) {
    if (!flag) continue;
    const separator = flag.indexOf('=');
    const name = (separator < 0 ? flag : flag.slice(0, separator)).replace(/^--/, '');
    const value = separator < 0 ? '' : flag.slice(separator + 1);
    const values = switches.get(name) ?? [];
    values.push(value);
    switches.set(name, values);
  }

  for (const [name, values] of switches) {
    if (name === 'enable-features' || name === 'disable-features') {
      const features = [app.commandLine.getSwitchValue(name), ...values].join(',').split(',').filter(Boolean);
      app.commandLine.appendSwitch(name, [...new Set(features)].join(','));
    } else {
      app.commandLine.appendSwitch(name, values.join(','));
    }
  }
};
