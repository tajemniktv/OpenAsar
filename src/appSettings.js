const fs = require('fs');
const { isDeepStrictEqual } = require('util');

const isRecord = value => value != null && typeof value === 'object' && !Array.isArray(value);
const snapshot = value => JSON.parse(JSON.stringify(value));

const mergeEdits = (previous, edited, disk, mergeOpenAsar = false) => {
  const merged = new Map(Object.entries(disk));
  for (const key of new Set([...Object.keys(previous), ...Object.keys(edited)])) {
    if (!Object.hasOwn(edited, key)) merged.delete(key);
    else if (!isDeepStrictEqual(previous[key], edited[key])) {
      const value = edited[key];
      if (mergeOpenAsar && key === 'openasar' && isRecord(value)) {
        const base = isRecord(previous[key]) ? previous[key] : {};
        merged.set(key, mergeEdits(base, value, isRecord(disk[key]) ? disk[key] : {}));
      } else merged.set(key, value);
    }
  }
  return Object.fromEntries(merged);
};

class Settings { // Heavily based on original for compat, but simplified and tweaked
  constructor(path) {
    try {
      const store = JSON.parse(fs.readFileSync(path, 'utf8'));
      this.store = isRecord(store) ? store : {};
    } catch {
      this.store = {};
    }

    this.path = path;
    this.baseline = snapshot(this.store);
  }

  get(k, d) {
    // Discord reads this flag before clearing its Chromium JavaScript cache at startup.
    if (k === 'DESKTOP_TTI_REMOVE_V8_CACHE_CLEAR' && this.store.openasar?.retainRendererCodeCache === true) return true;
    return this.store[k] ?? d;
  }

  set(k, v) {
    this.store[k] = v;
  }

  save() {
    if (isDeepStrictEqual(this.baseline, this.store)) return true;
    const staging = this.path + '.' + process.pid + '.tmp';
    try {
      let disk;
      try { disk = JSON.parse(fs.readFileSync(this.path, 'utf8')); }
      catch (e) {
        if (e.code !== 'ENOENT') throw e;
        disk = {};
      }
      if (!isRecord(disk)) throw new Error('Settings file must contain a JSON object');
      const merged = mergeEdits(this.baseline, this.store, disk, true);
      fs.writeFileSync(staging, JSON.stringify(merged, null, 2), { mode: 0o600 });
      fs.renameSync(staging, this.path);
      for (const key of Object.keys(merged)) {
        if (Object.hasOwn(this.store, key) && isDeepStrictEqual(this.store[key], merged[key])) merged[key] = this.store[key];
      }
      this.store = merged;
      this.baseline = snapshot(merged);
      log('Settings', 'Saved');
      return true;
    } catch (e) {
      try { fs.unlinkSync(staging); } catch { }
      log('Settings', e);
      return false;
    }
  }
}

let inst; // Instance of class
exports.getSettings = () => inst = inst ?? new Settings(require('path').join(require('./paths').getUserData(), 'settings.json'));
