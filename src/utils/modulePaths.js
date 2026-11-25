const { isAbsolute } = require('path');

module.exports = Module => {
  const resolveLookupPaths = Module._resolveLookupPaths;
  Module._resolveLookupPaths = function(request, parent) {
    const paths = resolveLookupPaths.call(this, request, parent);
    const local = parent?.paths;
    if (!paths || !local?.length || !Module.globalPaths.length || /^\.(?:$|[.\\/])/.test(request) || isAbsolute(request)) return paths;

    // Node puts the parent's paths first, followed by its internal global search paths.
    // Keep Discord's dynamic module roots between those groups without mutating the parent.
    return [...new Set(paths.slice(0, local.length).concat(Module.globalPaths, paths.slice(local.length)))];
  };
};
