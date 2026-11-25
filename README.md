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

Advanced settings include a keyboard shortcut, a V8 compile cache for repeat launches, a switch to keep Discord's content security policy with custom themes, and a fix for identical duplicate CORS response headers.

**Record freezes locally** writes `openasar-diagnostics.json` in the Discord profile. It records startup checkpoints, main-process delays, slow frames and input, slow resources, renderer hangs, and process exits. The latest 128 events and the four longest examples of each timed event are retained for each session. Frame details include script owner and source offset where Chromium exposes them. The report stores categories and timings in place of URLs, channel IDs, message text, or keystrokes. Resource timing may coincide with a UI stall without causing it. Script and render timings can overlap.
