# OpenAsar &nbsp;<sup><sub>/ˈoʊpən ʌsɑr/ &nbsp;*(o-pen as-are)*</sup></sub>
![Rolling Nightly Status](https://github.com/tajemniktv/OpenAsar/actions/workflows/nightly.yml/badge.svg?branch=main) [![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://choosealicense.com/licenses/agpl-3.0/)

**An open-source alternative of Discord desktop's `app.asar`**

## Features
- **:rocket: Startup Speed**: ~2x faster startup times (up to ~4x with experimental config)
- **:chart_with_upwards_trend: Performance**: OpenAsar can make your client feel snappier (scrolling, switching channels, etc)
- **:paintbrush: Splash Theming**: Easy theming for your splash which works with most themes for any client mod
- **:electric_plug: Drop-in**: Replace one file and it's installed, that's it (same with uninstall)
- **:gear: Configurable**: Adds many config options for Discord and OpenAsar enhancements (see config section)
- **:cloud: Lightweight**: <1% of Discord's original size (9mb -> ~50kb)
- **:shield: No Tracking**: Removes Discord's built-in tracking for crashes and errors in the asar (not app itself)

### See [FAQ](faq.md) for more details

<br>

## [Install Guide](https://github.com/GooseMod/OpenAsar/wiki/Install-Guide)


## Local Build
See [docs/build.md](docs/build.md) for local build instructions, including local test builds with `--disable-autoupdate`.

## Config

You can configure OpenAsar by clicking the "OpenAsar..." version info in the bottom of your settings sidebar, which will open the config window.

The splash and settings windows load from the app archive. In settings, you can opt in to smaller Go Live picker previews. This caps thumbnail resolution at 480 × 270 without changing the resolution of the stream.

Advanced settings include a keyboard shortcut, optional code caches for repeat launches, a switch to keep Discord's content security policy with custom themes, and a fix for identical duplicate CORS response headers. **Cache compiled JavaScript** covers desktop code. **Keep Discord’s renderer code cache** lets Chromium reuse compiled page scripts on builds that support Discord's startup cache setting.

**Record freezes locally** keeps a rolling report and journal across up to eight Discord sessions. Use **Open latest report** or **Open history** in Advanced settings. The latest summary is `openasar-diagnostics.json` in the Discord profile. Session reports and bounded journals are under `openasar-diagnostics-history`.

The recorder links frames and input delays to navigation, preserves startup and process events, and retains script locations where Chromium exposes them. It requests CPU samples from one Discord renderer every 20 ms and prioritizes windows that overlap slow inputs and frames. It also keeps some of the busiest windows between recorded incidents. Sampling pauses when its window is hidden or minimized or when Chromium DevTools is opened. Sampled time estimates activity within each window. Native activity can lack a source location, and script and render timings can overlap.

Reports keep timings, categories, public bundle identifiers, and sanitized source locations. Raw URLs, channel IDs, messages, typed input, and raw CPU profiles stay out of the files.
