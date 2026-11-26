const { get } = require('https');
const fs = require('original-fs'); // Use original-fs for the archive itself
const { dirname } = require('path');

const maxArchiveSize = 32 * 1024 * 1024;

const requestArchive = (url, deadline) => {
  let timeout;
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new Error('Update download timed out'));
    const request = get(url, response => {
      response.once('error', reject);
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        return resolve(response.headers.location);
      }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error('Update download returned HTTP ' + response.statusCode));
      }

      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxArchiveSize) {
          const error = new Error('Update archive is too large');
          reject(error);
          request.destroy(error);
          return;
        }
        chunks.push(chunk);
      });
      response.once('end', () => resolve(Buffer.concat(chunks)));
    });
    request.once('error', reject);
    timeout = setTimeout(() => request.destroy(new Error('Update download timed out')), remaining);
  }).finally(() => clearTimeout(timeout));
};

const download = async url => {
  const deadline = Date.now() + 30000;
  for (let attempts = 0; attempts < 6; attempts++) {
    if (url.protocol !== 'https:') throw new Error('Update redirect is not HTTPS');
    const result = await requestArchive(url, deadline);
    if (Buffer.isBuffer(result)) return result;
    url = new URL(result, url);
  }
  throw new Error('Too many update redirects');
};

const isArchive = archive => {
  if (archive.length < 16 || archive.readUInt32LE(0) !== 4) return false;
  const dataStart = 8 + archive.readUInt32LE(4);
  const jsonLength = archive.readUInt32LE(12);
  if (dataStart < 16 || dataStart > archive.length || 16 + jsonLength > dataStart || archive.readUInt32LE(8) !== dataStart - 12) return false;
  const header = JSON.parse(archive.toString('utf8', 16, 16 + jsonLength));
  if (!header?.files?.['package.json'] || !header.files['index.js']) return false;

  const payloadSize = archive.length - dataStart;
  const pending = Object.values(header.files);
  while (pending.length) {
    const entry = pending.pop();
    if (entry?.files) {
      for (const child of Object.values(entry.files)) pending.push(child);
      continue;
    }
    if (typeof entry?.offset !== 'string' || !/^\d+$/.test(entry.offset) || !Number.isSafeInteger(entry.size) || entry.size < 0 || Number(entry.offset) + entry.size > payloadSize) return false;
  }
  return true;
};

const update = async (releaseChannel, updateRepo) => {
  const archivePath = dirname(__filename);
  const stagedPath = archivePath + '.' + process.pid + '.update';
  try {
    log('AsarUpdate', 'Updating...');
    const url = new URL('https://github.com/' + updateRepo + '/releases/download/' + releaseChannel + '/app.asar');
    const archive = await download(url);
    if (!isArchive(archive)) throw new Error('Invalid update archive');

    await fs.promises.writeFile(stagedPath, archive);
    await fs.promises.rename(stagedPath, archivePath);
    log('AsarUpdate', 'Downloaded');
    return true;
  } catch (e) {
    await fs.promises.unlink(stagedPath).catch(() => {});
    log('AsarUpdate', e.message);
    return false;
  }
};

let pipeline = Promise.resolve();
module.exports = async channel => {
  if (global.oaDisableAutoUpdate) {
    log('AsarUpdate', 'Skipping build-configured auto-update disable');
    return false;
  }
  if (!channel && !oaVersion.includes('-')) return false;
  const releaseChannel = channel || global.oaUpdateChannel || oaVersion.split('-')[0];
  const updateRepo = global.oaUpdateRepo || 'GooseMod/OpenAsar';
  pipeline = pipeline.then(() => update(releaseChannel, updateRepo));
  return pipeline;
};
