const { isAbsolute } = require('path');

const samePaths = (previous, current) => {
  if (previous.length !== current.length) return false;
  for (let i = 0; i < current.length; i++) {
    if (previous[i] !== current[i]) return false;
  }
  return true;
};

module.exports = Module => {
  const resolveLookupPaths = Module._resolveLookupPaths;
  const byParent = new Map();
  let previousParent;
  Module._resolveLookupPaths = function(request, parent) {
    const paths = resolveLookupPaths.call(this, request, parent);
    const local = parent?.paths;
    const globals = Module.globalPaths;
    if (!paths || !local?.length || !globals.length || /^\.(?:$|[.\\/])/.test(request) || isAbsolute(request)) return paths;

    const saved = byParent.get(parent);
    const repeated = previousParent === parent;
    previousParent = parent;
    if (saved && saved.localCount === local.length && samePaths(saved.paths, paths) && samePaths(saved.globals, globals)) {
      return saved.merged.slice();
    }

    // Node puts the parent's paths first, followed by its internal global search paths.
    const unique = new Set(paths.slice(0, local.length));
    for (const root of globals) unique.add(root);
    for (let i = local.length; i < paths.length; i++) unique.add(paths[i]);
    const merged = [...unique];

    // Avoid evicting saved paths for a sequence of one-off resolutions from different parents.
    if (!saved && byParent.size >= 32) {
      if (!repeated) return merged;
      byParent.delete(byParent.keys().next().value);
    }
    byParent.set(parent, { localCount: local.length, paths: paths.slice(), globals: globals.slice(), merged });
    return merged.slice();
  };
};
