const allowOrigin = 'access-control-allow-origin';

const normalize = headers => {
  if (!headers || typeof headers !== 'object') return null;
  let firstKey, duplicateKeys;
  for (const key of Object.keys(headers)) {
    if (key.length !== allowOrigin.length || key.toLowerCase() !== allowOrigin) continue;
    if (firstKey === undefined) firstKey = key;
    else (duplicateKeys ??= [firstKey]).push(key);
  }
  if (firstKey === undefined) return null;

  if (!duplicateKeys) {
    const value = headers[firstKey];
    const single = Array.isArray(value) && value.length === 1 ? value[0] : value;
    if (typeof single === 'string' && !single.includes(',')) return null;
  }

  let origin, count = 0;
  const keys = duplicateKeys ?? [firstKey];
  for (const key of keys) {
    const value = headers[key];
    const values = Array.isArray(value) ? value : [value];
    if (!values.length) return null;
    for (const entry of values) {
      if (typeof entry !== 'string') return null;
      for (const part of entry.split(',')) {
        const candidate = part.trim();
        if (count && candidate !== origin) return null;
        origin = candidate;
        count++;
      }
    }
  }
  if (count < 2 || !/^https?:\/\//.test(origin)) return null;
  try {
    if (new URL(origin).origin !== origin) return null;
  } catch { return null; }

  const result = { ...headers };
  for (const key of keys) delete result[key];
  result[firstKey] = [origin];
  return result;
};

// Electron keeps only one listener for this event. Wrap registrations so mods retain their own filter and callback.
exports.install = (app, session) => {
  const patched = new WeakSet();
  let registered = false;
  const decorate = target => {
    const request = target?.webRequest;
    if (!request || patched.has(request) || typeof request.onHeadersReceived !== 'function') return;
    const register = request.onHeadersReceived;
    request.onHeadersReceived = function(filter, listener) {
      if (!app.isReady() || this !== session.defaultSession.webRequest) return register.apply(this, arguments);
      const filtered = arguments.length > 1;
      const callback = filtered ? listener : filter;
      if (typeof callback !== 'function' && callback !== null) return register.apply(this, arguments);
      registered = true;
      if (!callback) return register.apply(this, arguments);

      const wrapped = (details, done) => callback(details, response => {
        if (!response || response.cancel) return done(response);
        const fixed = normalize(response.responseHeaders ?? details.responseHeaders);
        done(fixed ? { ...response, responseHeaders: fixed } : response);
      });
      return filtered ? register.call(this, filter, wrapped) : register.call(this, wrapped);
    };
    patched.add(request);
  };

  app.on('session-created', decorate);
  const ready = () => {
    decorate(session.defaultSession);
    if (!registered) session.defaultSession.webRequest.onHeadersReceived((_details, done) => done({}));
  };
  if (app.isReady()) ready();
  else app.once('ready', ready);
};

exports.normalize = normalize;
