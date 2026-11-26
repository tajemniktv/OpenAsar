(() => {
  const initialized = Symbol.for('openasar.rendererInitialized');
  if (window[initialized]) return;
  window[initialized] = true;
  window.openasar ??= {};

  if ('<notrack>' === 'true') { // Disable sentry
    try {
      window.__SENTRY__.hub.getClient().getOptions().enabled = false;

      Object.keys(console).forEach(x => console[x] = console[x].__sentry_original__ ?? console[x]);
    } catch { }
  }

  let paintOpportunity, releasePaint;
  const letWindowPaint = () => {
    if (paintOpportunity || document.hidden || typeof requestAnimationFrame !== 'function') return;
    paintOpportunity = new Promise(resolve => {
      let frame, fallback;
      const finish = () => {
        if (releasePaint !== finish) return;
        cancelAnimationFrame(frame);
        clearTimeout(fallback);
        paintOpportunity = releasePaint = undefined;
        resolve();
      };
      releasePaint = finish;
      // The first callback runs before paint, so resume at the next rendering opportunity.
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(finish); });
      fallback = setTimeout(finish, 250);
    });
  };

  const whenIdle = (callback, timeout) => {
    const run = () => {
      if (paintOpportunity) paintOpportunity.then(schedule);
      else callback();
    };
    const schedule = () => {
      if (paintOpportunity) paintOpportunity.then(schedule);
      else if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout });
      else setTimeout(run, 0);
    };
    schedule();
  };
  window.addEventListener('focus', letWindowPaint);
  window.addEventListener('blur', letWindowPaint);

  let queueTheme;
  if ('<themesync>' === 'true') {
    const themeVariables = ['--background-primary', '--background-secondary', '--brand-experiment', '--header-primary', '--text-muted'];
    let lastTheme, themePending = false;
    const syncTheme = async () => {
      const cache = window.DiscordNative?.userDataCache;
      if (document.hidden || !document.body || !cache) return;

      const body = getComputedStyle(document.body);
      let root;
      const getVariable = name => body.getPropertyValue(name).trim() ||
        (root ??= getComputedStyle(document.documentElement)).getPropertyValue(name).trim();
      const primary = getVariable('--background-primary');
      if (!primary || primary === '#36393f' || primary === '#fff') return;

      const declarations = themeVariables.map(name => [name, name === '--background-primary' ? primary : getVariable(name)]);
      const value = 'body { ' + declarations.filter(([, value]) => value).map(([name, value]) => name + ': ' + value + ';').join(' ') + ' }';
      if (value === lastTheme) return;

      const cached = await cache.getCached() || {};
      if (value !== cached.openasarSplashCSS) await cache.cacheUserData(JSON.stringify({ ...cached, openasarSplashCSS: value }));
      lastTheme = value;
    };

    queueTheme = () => {
      if (themePending || document.hidden) return;
      themePending = true;
      whenIdle(() => syncTheme().catch(() => {}).finally(() => { themePending = false; }), 2000);
    };
    queueTheme();
    setInterval(queueTheme, 10000);
  }

  const openSettings = () => DiscordNative.ipc.send('DISCORD_UPDATED_QUOTES', 'o');
  let versionLink, itemLink;
  const injectVersion = () => {
    versionLink = document.getElementById('openasar-ver');
    if (versionLink) return;
    const versionInfo =
      document.querySelector('.bd-version-info > div:nth-child(2)') ??
      document.querySelector('.bd-version-info') ??
      document.querySelector('[class*="sidebar"] [class*="compactInfo"]') ??
      [...document.querySelectorAll('[class*="sidebar"] [class*="info"] [class*="line"]')].find(x => x.textContent?.startsWith('Host '));

    if (versionInfo) {
      const oaVersionInfo = versionInfo.cloneNode(false);
      const oaVersion = versionInfo.firstElementChild?.cloneNode(false) ?? oaVersionInfo;
      oaVersion.id = 'openasar-ver';
      oaVersion.textContent = 'OpenAsar ' + <version>;
      oaVersion.style.cursor = 'pointer';
      oaVersion.onclick = openSettings;

      if (oaVersionInfo !== oaVersion) oaVersionInfo.appendChild(oaVersion);

      const versionTarget = versionInfo.parentElement?.parentElement?.lastElementChild;
      if (versionTarget) versionTarget.insertAdjacentElement('beforebegin', oaVersionInfo);
      else versionInfo.insertAdjacentElement('afterend', oaVersionInfo);
      versionLink = oaVersion;
    }
  };

  const findAppSection = sidebar => {
    if (!sidebar) return null;
    const labeledList = sidebar.querySelector('ul[aria-label="App Settings"]');
    if (labeledList) return labeledList;
    const sections = [...sidebar.querySelectorAll('ul, [class*="section"]')];
    return sections.find(section => section.getAttribute('aria-label') === 'App Settings') ??
      sections.find(section => [...section.querySelectorAll('h1, h2, h3, [data-text-variant]')].some(x => x.textContent?.trim() === 'App Settings'));
  };

  const injectSettings = () => {
    injectVersion();
    itemLink = document.getElementById('openasar-item');
    if (itemLink) return;
    const sidebar = document.querySelector('[data-list-id="settings-sidebar"]') ?? document.querySelector('[class*="sidebar"] [class*="nav"]');
    const appSection = findAppSection(sidebar);
    let advanced = document.querySelector('[data-list-item-id="settings-sidebar___advanced_sidebar_item"]');
    if (appSection) {
      const items = appSection.querySelectorAll('[data-list-item-id^="settings-sidebar___"]');
      const listItems = items.length ? items : appSection.querySelectorAll('[role="listitem"]');
      advanced = listItems[listItems.length - 1] ?? advanced;
    }
    if (!advanced) advanced = document.querySelector('[class*="sidebar"] [class*="nav"] > [class*="section"]:nth-child(3) > :last-child');
    if (!advanced && sidebar) advanced = [...sidebar.querySelectorAll('[class*="item"]')].find(x => x.textContent === 'Advanced');
    if (!advanced) return;

    const oaSetting = advanced.cloneNode(true);
    const settingText = oaSetting.querySelector('[class*="text"], [data-text-variant], [class*="label"]');
    if (settingText) settingText.textContent = 'OpenAsar';
    else oaSetting.textContent = 'OpenAsar';
    oaSetting.id = 'openasar-item';
    oaSetting.onclick = openSettings;

    const icon = oaSetting.querySelector('svg');
    if (icon) icon.innerHTML = '<path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M4.911 6.762c-.89.37-2.092.522-3.516-.184-.412-.202-.334-.832.108-.94.665-.161 1.482-.397 2.158-.697q.064-.277.173-.616c.784-2.463 3.891-2.463 4.91-.909.271.42.442.893.535 1.367.225 1.088.078 2.23-.365 3.255-.691 1.608-.893 3.162-.598 4.21a.35.35 0 0 0 .528.194c1.173-.776 5.073-2.827 8.972 1.072 0 0 1.468 1.655 4.218 1.523.528-.023.862.428.84.955-.275 6.534-11.023 6.2-14.38 5.29-2.951-.799-4.73-2.757-4.668-6.766.023-1.367.575-2.648 1.375-3.76h.008c1.432-1.987.283-3.444-.298-3.994m1.65-2.958a.777.777 0 1 0 0 1.554.777.777 0 0 0 0-1.554"></path>';

    advanced.insertAdjacentElement('afterend', oaSetting);
    itemLink = oaSetting;
  };

  const settingsMarkers = '[data-list-id="settings-sidebar"], [data-list-item-id^="settings-sidebar___"], [data-settings-sidebar-item], .bd-version-info, [class*="compactInfo"]';
  const isInsideSettings = node => node.isConnected && node.nodeType === 1 && node.closest(settingsMarkers);
  const hasSettingsLinks = () => {
    if (!versionLink?.isConnected || versionLink.ownerDocument !== document || versionLink.id !== 'openasar-ver') versionLink = null;
    if (!itemLink?.isConnected || itemLink.ownerDocument !== document || itemLink.id !== 'openasar-item') itemLink = null;
    return versionLink && itemLink;
  };
  const pendingSubtrees = new Set();
  let settingsPending = false, knownSettings = false, pendingParent, scanRoot;

  const clearSettingsProbe = () => {
    knownSettings = false;
    pendingParent = scanRoot = null;
    pendingSubtrees.clear();
  };

  const hasSettingsBelow = node => (node === document || node.isConnected) && node.querySelector(settingsMarkers);
  const queueSettings = () => {
    if (settingsPending) return;
    settingsPending = true;
    whenIdle(() => {
      settingsPending = false;
      const found = !document.hidden && !hasSettingsLinks() &&
        (knownSettings || (scanRoot ? hasSettingsBelow(scanRoot) : [...pendingSubtrees].some(hasSettingsBelow)));
      clearSettingsProbe();
      if (found) injectSettings();
    }, 750);
  };
  const settingsFound = () => {
    knownSettings = true;
    pendingSubtrees.clear();
    queueSettings();
  };
  const queueDocumentProbe = () => {
    pendingSubtrees.clear();
    scanRoot = document;
    queueSettings();
  };
  const canRevealSettings = change => change.type === 'attributes' || change.addedNodes.length > 0;

  const settingsObserver = new MutationObserver(changes => {
    if (document.hidden) return;
    const hadVersion = versionLink, hadItem = itemLink;
    if (hasSettingsLinks()) return;
    if ((hadVersion && !versionLink) || (hadItem && !itemLink)) return queueDocumentProbe();
    if (knownSettings) return;
    if (scanRoot) {
      if (scanRoot !== document && changes.some(change => canRevealSettings(change) && change.target !== scanRoot)) {
        scanRoot = document;
      }
      return;
    }
    const checkedTargets = changes.length > 1 ? new Set() : null;
    for (const change of changes) {
      if (!canRevealSettings(change)) continue;
      if (!checkedTargets?.has(change.target)) {
        checkedTargets?.add(change.target);
        if (isInsideSettings(change.target)) return settingsFound();
      }
      for (const node of change.addedNodes) {
        if (!node.isConnected || node.nodeType !== 1 || pendingSubtrees.has(node)) continue;
        if (node.matches(settingsMarkers)) return settingsFound();
        if (!node.childElementCount) continue;
        // Descendant queries can walk an entire Discord view. Keep them out of the mutation microtask.
        if (!pendingSubtrees.size) pendingParent = change.target;
        else if (pendingParent !== change.target) pendingParent = document;
        if (pendingSubtrees.size >= 32) {
          pendingSubtrees.clear();
          scanRoot = pendingParent !== document && changes.every(({ target }) => target === pendingParent)
            ? pendingParent : document;
          return queueSettings();
        }
        pendingSubtrees.add(node);
      }
    }
    if (pendingSubtrees.size) queueSettings();
  });
  settingsObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-list-id', 'data-list-item-id', 'data-settings-sidebar-item']
  });

  if (!document.hidden && document.querySelector(settingsMarkers)) settingsFound();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      releasePaint?.();
      clearSettingsProbe();
      return;
    }
    letWindowPaint();
    queueTheme?.();
    if (!hasSettingsLinks()) queueDocumentProbe();
  });
})();
