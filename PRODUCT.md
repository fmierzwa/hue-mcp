# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Static HTML/CSS/JavaScript without a build step, served together with a small JSON API by a Python standard-library HTTP server inside this repository (`hue_web.py`). No new runtime dependencies. Confirmed by the user.

## Users

The owner of a Philips Hue setup who already controls it from Claude through this MCP server. They use the web UI at their Mac's browser to see and change their lights quickly, including when away from home (the connection goes through the Hue Remote API). Single user, single household.

## Product Purpose

A local control panel for the same Hue system the MCP server controls: see the state of the home at a glance and change it directly, without going through a chat. It mirrors what the Philips Hue iOS app offers for everyday control, so the owner does not need the phone at the desk.

## Positioning

Runs entirely on the owner's Mac on top of the MCP server's existing Hue Cloud connection, so it works from anywhere without pairing again, and it creates lighting schedules that also appear in the official Hue app.

## Operating Context

- Opened in a desktop browser on the Mac (`http://127.0.0.1:<port>`), often next to Claude.
- The bridge is usually not on the same network; every action is a Hue Cloud round trip, so changes take a few hundred milliseconds and can fail transiently.
- The official Philips Hue iOS app stays the reference for how things are named and grouped (rooms, zones, scenes, automations).

## Capabilities and Constraints

- First version: rooms and lights (on/off, brightness, color temperature, color), scenes per room, Hue app automations (list, enable/pause, create lighting schedules, delete), bridge information.
- Access management: enter or replace the Hue developer app's Client ID and Client Secret (stored in `~/.hue-mcp/remote.json`, the secret is write-only and never shown again), see login and token status, start the Hue login and remote bridge pairing from the browser, and disconnect.
- Local only: binds to `127.0.0.1`; never exposed to other devices. Phone access is out of scope.
- Control requires remote mode (`~/.hue-mcp/remote_token.json`); without it the UI leads through access setup. Secrets and the bridge key are never sent to the browser.
- Hue schedules know weekdays but no calendar dates; "Custom AI behavior" automations are read-only and their details are not exposed by the bridge.
- Terminology follows the Hue app: Room, Zone, Scene, Automation, Lighting schedule, Bridge.

## Evidence on Hand

- First-run and re-login happen in the browser: the OAuth callback `http://localhost:8765/callback` is served by the same local server.
- A real two-room household with one color light per room, a few scenes and one lighting schedule; used for verification only, never hard-coded.
- No brand assets of Philips/Signify may be used; this is an independent tool.

## Product Principles

1. State first: the current state of every room is readable at a glance before any control is touched.
2. Direct manipulation, honest latency: controls respond immediately, then confirm or roll back when the cloud answers.
3. Same words as the Hue app, so nothing has to be learned twice.
4. Safe by construction: local only, no credentials in the page, no action the MCP tools could not do.

## Accessibility & Inclusion

Keyboard operable, visible focus, sufficient contrast on the dark theme, and respects reduced-motion settings.
