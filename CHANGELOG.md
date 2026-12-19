# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Local web app (`hue_web.py`, `web/`): rooms and zones as cards in their current light color, per-light brightness, white tone and color, scenes, Hue app lighting schedules (list, pause, create, delete), bridge information, and access management (Client ID/Secret, Hue login and remote pairing from the browser, disconnect). Listens on `127.0.0.1` only, checks Host, Origin and a per-run token, and never sends secrets to the browser. `--demo` shows a made-up home. See `docs/WEB_UI.md`
- `hue_remote`: `authorize_url`, `finish_login`, `save_app`, `access_status` and `disconnect` for use outside the CLI login
- `hue_v2.v2("GET", "")` reads all resources in one request
- MCP tool `update_app_schedule`: change name, times, days, room, light or randomization of an existing Hue app schedule; the app shows the change
- Web app: edit schedules; "New schedule +" opens the form above the list; weekdays in one row with *Select all / Clear all*
- Web app: number fields next to every brightness slider (Enter, arrow keys, Escape; 0 switches off)
- Web app: ten languages (English default, German, Spanish, French, Portuguese, Italian, Chinese, Japanese, Russian, Arabic with right-to-left layout), chosen under Settings
- Web app: three themes (Carmine, Amber, Slate) in light and dark, following the system by default; glass surfaces, flat accent buttons, wide iOS-style switches and capsule slider knobs; floating tab bar at phone width; respects *Reduce motion* and *Reduce transparency*
- Web app: bridge name and a three-dot connection status in the sidebar
- Web app: scenes explain themselves: tiles show lights and brightness, hover previews the result on the light list, the active scene has a check mark, and an **Undo** button restores the lights after activating one
- Web app: the selected room has a clear ring and the whole card is clickable
- README and docs with preview screenshots from demo mode
- Web app: note on Automations that the Hue app's AI automations are not supported, hidden with *Don't show this again*
- `--demo large` (30+ lights, 14 smart plugs, 10 rooms) and `--demo empty` to check layouts with many devices and with none


### Security
- The bridge application key is no longer written to the log (`phue` logged it at INFO level on every start)
- `~/.hue-mcp/config.json` is written with owner-only permissions (`0600`), like the remote token file
- Automation IDs passed to `set_app_automation_enabled` / `delete_app_automation` must be UUIDs, so they cannot redirect the request to another resource path
- SSE mode prints a warning when bound to a non-loopback host; the README no longer suggests `--host 0.0.0.0`
- Error messages from the Hue Cloud no longer contain the bridge application key (`/api/<key>/…` is shown as `/api/***/…`); they reach logs and tool output
- Updated locked dependencies with known advisories (`mcp`, `starlette`, `h11`, `anyio`, `certifi` and others); `mcp` now requires `>=1.28.1,<2`

### Changed
- Project renamed to `philips-hue-claude-mcp` on GitHub
- Web app: the access page is now **Settings** (`#settings`; `#zugang` and `#access` still work) and the interface defaults to English
- Web app: random schedule windows are shown as half before and half after the set time (e.g. ±22.5 min for a 45-minute window)
- SSE mode only accepts requests addressed to `localhost` / `127.0.0.1` (DNS rebinding protection in the newer MCP SDK). Requests from other devices get `421`, also with `--host 0.0.0.0`

### Fixed
- Web app: the page no longer rebuilds itself on every refresh when nothing changed, which made buttons flicker under the mouse
- Unreplaced `PASTE_…` placeholders in `~/.hue-mcp/remote.json` are reported as missing credentials
- The `create_app_schedule` description no longer names a fixed time zone

## [0.4.0] - 2026-12-19 (fork: fmierzwa/philips-hue-claude-mcp)

### Added
- Remote mode via the Hue Remote API (`hue_remote.py`): OAuth login with a local callback, automatic token refresh, remote bridge pairing without pressing the link button, `RemoteBridge` so all existing tools work through the cloud
- Minimal CLIP v2 client over the Remote API (`hue_v2.py`)
- Hue app lighting schedules (`hue_app_automations.py`) and tools `list_app_automations`, `create_app_schedule`, `set_app_automation_enabled`, `delete_app_automation`; schedules recall a per-schedule scene so they are shown and editable in the Philips Hue app
- Documentation: step-by-step setup guide, remote mode and app automation docs (`docs/`)
- Offline tests for the schedule builder

### Fixed
- Startup messages are written to stderr, so they no longer corrupt the MCP stdio stream
- Transient network errors (TLS EOF, resets, timeouts) are retried with backoff
- Wheel packaging now includes all modules, not only `hue_server.py`

## [0.3.0] - 2025-10-30

### Changed
- **BREAKING**: Changed default transport from SSE to stdio. Now `--sse` flag is required for SSE transport instead of `--stdio` for stdio transport
- Updated documentation to reflect stdio as the default transport method

## [0.2.0] - 2025-10-30

### Changed
- **BREAKING**: Migrated from pip to [uv](https://docs.astral.sh/uv/) package manager
- **BREAKING**: Updated minimum Python version from 3.9 to 3.10
- Updated all development dependencies to latest versions:
  - pytest: 7.0.0 → 8.3.0
  - pytest-asyncio: 0.21.0 → 0.24.0
  - ruff: 0.1.0 → 0.8.0
  - mypy: 1.0.0 → 1.13.0
- Simplified dependency management with `uv sync` workflow
- Updated all documentation to use uv commands instead of pip/venv
- Updated pyproject.toml with uv-specific configuration sections

### Added
- `[tool.uv]` configuration section in pyproject.toml
- `[tool.uv.sources]` section for potential future dependency overrides
- Comprehensive uv usage instructions throughout README.md

### Removed
- Removed Python 3.9 support (now requires Python 3.10+)

## [0.1.0] - 2024

### Added
- Comprehensive docstrings for all functions and classes
- Type hints using modern Python syntax (list, dict instead of List, Dict)
- `set_color_temperature` tool for controlling white light temperature (2000K-6500K)
- Development dependencies in pyproject.toml (pytest, ruff, mypy)
- MIT License file
- CONTRIBUTING.md with development guidelines
- Basic test suite with pytest
- CHANGELOG.md for tracking changes

### Changed
- Updated Python version requirement from 3.13+ to 3.9+ for better compatibility
- Enhanced README with current MCP SDK best practices
- Improved `rgb_to_xy` function with better gamma correction and documentation
- Updated pyproject.toml with comprehensive project metadata
- Better error messages throughout the codebase
- Modernized all type hints to use built-in types

### Fixed
- Missing `set_color_temperature` tool that was documented in README
- Import ordering and code formatting issues
- Type hint inconsistencies

### Documentation
- Updated README with uv installation instructions
- Clarified MCP Inspector usage vs direct execution
- Added more detailed Quick Start guide
- Enhanced API reference with better examples

## [0.1.0] - 2024

### Added
- Initial release
- MCP server implementation for Philips Hue
- Support for light control (on/off, brightness, color, effects)
- Group management
- Scene handling
- Activity-based presets
- Natural language prompts for light control
- Automatic bridge discovery and authentication
- Configuration persistence in ~/.hue-mcp/config.json
