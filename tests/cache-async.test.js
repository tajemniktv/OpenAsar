const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const rendererFlag = 'DESKTOP_TTI_REMOVE_V8_CACHE_CLEAR';
const shaderFlag = 'DESKTOP_TTI_REMOVE_SHADER_CACHE_CLEAR';
const getSettingsInProfile = profile => {
  const code = readFileSync(join(__dirname, '../src/appSettings.js'), 'utf8');
  const configPath = join('profile', 'settings.json');
  let disk = JSON.stringify(profile);
  let staging;
  const fs = {
    readFileSync(path) { assert.equal(path, configPath); return disk; },
    writeFileSync(path, data) { assert.equal(path, configPath + '.1.tmp'); staging = data; },
    renameSync(_source, destination) { assert.equal(destination, configPath); disk = staging; }
  };
  const exports = {};
  runInNewContext(code, {
    exports,
    require: name => name === 'fs' ? fs : name === './paths' ? { getUserData: () => 'profile' } : require(name),
    process: { pid: 1 },
    log() {}
  });
  return { settings: exports.getSettings(), saved: () => JSON.parse(disk) };
};

test('renderer cache retention is opt-in and only overrides the code cache flag', () => {
  for (const retainRendererCodeCache of [undefined, false, 'true']) {
    const { settings } = getSettingsInProfile({ openasar: { retainRendererCodeCache }, [rendererFlag]: false });
    assert.equal(settings.get(rendererFlag, false), false);
  }
  const { settings } = getSettingsInProfile({ openasar: { retainRendererCodeCache: true }, [rendererFlag]: false, [shaderFlag]: false });
  assert.equal(settings.get(rendererFlag, false), true);
  assert.equal(settings.get(shaderFlag, false), false);
  assert.equal(settings.get('DESKTOP_TTI_HTTP_CDT', false), false);
});

test('retention preserves the stock flag on disk and exposes it again when disabled', () => {
  for (const original of [undefined, false, true]) {
    const { settings, saved } = getSettingsInProfile({ [rendererFlag]: original });
    settings.set('openasar', { retainRendererCodeCache: true });
    assert.equal(settings.save(), true);
    assert.equal(settings.get(rendererFlag, false), true);
    assert.equal(saved()[rendererFlag], original);

    settings.set('openasar', { retainRendererCodeCache: false });
    assert.equal(settings.save(), true);
    assert.equal(settings.get(rendererFlag, 'fallback'), original ?? 'fallback');
    assert.equal(saved()[rendererFlag], original);
  }
});
