const normalize = headers => {
  if (!headers || typeof headers !== 'object') return null;
  const keys = Object.keys(headers).filter(key => key.toLowerCase() === 'access-control-allow-origin');
  if (!keys.length) return null;

  const values = keys.flatMap(key => Array.isArray(headers[key]) ? headers[key] : [headers[key]]);
  if (values.some(value => typeof value !== 'string') || keys.some(key => headers[key]?.length === 0)) return null;
  const origins = values.flatMap(value => value.split(',').map(part => part.trim()));
  const origin = origins[0];
  if (origins.length < 2 || origins.some(value => value !== origin) || !/^https?:\/\//.test(origin)) return null;
  try {
    if (new URL(origin).origin !== origin) return null;
  } catch { return null; }

  const result = { ...headers };
  for (const key of keys) delete result[key];
  result[keys[0]] = [origin];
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
