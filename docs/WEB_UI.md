# Web app (local control panel)

`hue_web.py` is a small control panel for your browser. It works like the everyday screens of the Philips Hue app and uses the same Hue Cloud connection as the MCP server. You control your lights from the browser on your computer, with no chat in between.

The interface is in German.

| Area | What you can do |
|---|---|
| **Zuhause** (home) | Rooms and zones as cards in their current light color. Switch a room on or off and set its brightness. Activate scenes. Per light: on/off, brightness, white tone (2000–6500 K) and color. "Alle ausschalten" turns everything off. |
| **Automationen** | Lighting schedules from the Hue app and from Claude. Pause and resume them, delete them (after a confirmation), and create new ones: name, room or all lights, start and optional end time, weekdays, white light or scene, optional random delay. New schedules show up in the Philips Hue app. |
| **Bridge** | Name, model, software and API version, time zone and local time, Zigbee channel, and how many lights, rooms, zones, scenes and automations there are. Unreachable lights are counted too. |
| **Zugang** (access) | The developer app's Client ID and Client Secret, Hue login status, bridge pairing and token expiry. Start the Hue login from the browser, log in again, or disconnect. |

## Start

You need a finished [setup](SETUP_GUIDE.md) (steps 3 and 4). Steps 5a and 5b can also be done in the web app, see [First setup in the browser](#first-setup-in-the-browser).

```bash
uv run python hue_web.py
```

This opens `http://localhost:8765/` in your browser. To stop it, press `Ctrl+C`.

| Option | Effect |
|---|---|
| `--demo` | Shows a made-up home with several rooms, scenes and automations. No Hue account needed and nothing is sent anywhere. Changes stay in memory and are lost when you stop the server. |
| `--port 8766` | Uses another port. The Hue login only works on port 8765, because that is the callback URL registered for your developer app. |
| `--no-browser` | Does not open the browser. |

The web app and `uv run python hue_remote.py login` both use port 8765, so only one of them can run at a time. The MCP server itself does not use a port and can keep running alongside the web app.

## First setup in the browser

You can do steps 5a and 5b of the setup guide in the web app instead of in the terminal:

1. Create the developer account and the Remote Hue API app ([steps 1 and 2](SETUP_GUIDE.md#step-1-create-a-hue-developer-account)). Use `http://localhost:8765/callback` as the callback URL. The **Zugang** page shows this address with a copy button.
2. Start the web app with `uv run python hue_web.py`. Without a login it opens on **Zugang**.
3. Enter the **Client ID** and **Client Secret** and click **Speichern** (save). They are stored in `~/.hue-mcp/remote.json`, which only your user can read.
4. Click **Bei Hue anmelden** (log in with Hue). A Hue page opens. Log in with your normal Hue account (the one from the Hue app) and click **Grant permission**.
5. You land back in the web app. The bridge is paired through the cloud, so you do not need to press the link button. All four status rows on **Zugang** turn green.

The MCP server in Claude uses the same files, so Claude can control the lights right away. Restart Claude Desktop once if it was already open.

### Changing keys later

- **New Client Secret:** enter it on **Zugang** and save. If you leave the secret field empty, the stored secret is kept.
- **Different developer app (new Client ID):** save it, then click **Neu anmelden** (log in again). Tokens are tied to the app that issued them.
- **Abmelden** (disconnect) deletes `~/.hue-mcp/remote_token.json`, which holds the login and the bridge key. Claude cannot control the lights until you log in again. Client ID and Client Secret stay stored.

## Security

The web app can switch your lights and change your Hue access, so it is locked down to your own computer:

- **Local only:** it listens on `127.0.0.1` only. Other devices on the network, including your phone, cannot reach it.
- **No secrets in the browser:** the Client Secret, the OAuth tokens and the bridge key never leave the server process. The page only sees whether they are set, the Client ID and the token expiry. The secret field can be written but is never filled in.
- **Other websites cannot use it:**
  - Requests must be addressed to `localhost` or `127.0.0.1`, which blocks DNS rebinding.
  - Requests that change something must come from the page itself (Origin check) and carry a random token that is new on every start.
  - Only JSON is accepted, and bodies are limited to 64 KB.
- **Login:** the OAuth `state` is random, can be used once, and expires after 10 minutes.
- **Browser hardening:** a strict Content Security Policy (no inline scripts or styles, no external resources). The page cannot be framed, and nothing is cached or sent as a referrer.
- **Input checks:** values are validated on the server (IDs must be UUIDs, brightness 1–100 %, white tone 2000–6500 K, times as `HH:MM`) before anything is sent to the Hue Cloud. Error messages never contain the bridge key.

## How it works

- `hue_web.py` uses only the Python standard library (`http.server`). There is no build step and no Node.js. The page is plain HTML, CSS and JavaScript in `web/`.
- On every refresh the server reads all resources with a single CLIP v2 request (`GET /route/clip/v2/resource`) and turns them into a compact view model: rooms, zones, lights, scenes, automations and bridge. The bridge name and Zigbee channel come from the v1 config and are cached for 5 minutes.
- The page refreshes every 12 seconds while it is visible. Changes show immediately and are confirmed or rolled back when the Hue Cloud answers. Sliders send at most about two requests per second.
- Schedules are created with the same code as the MCP tool `create_app_schedule` ([details](APP_AUTOMATIONS.md)). Deleting a schedule also removes the scene that was created for it.

### JSON API

The page uses this API. It is meant for the page only and needs the per-run token, so it is not a general remote-control API.

| Method and path | Purpose |
|---|---|
| `GET /api/state` | View model, access status, mode |
| `PUT /api/lights/<id>` | `{"on", "brightness", "mirek", "xy"}` |
| `PUT /api/groups/<grouped_light id>` | `{"on", "brightness"}` |
| `POST /api/scenes/<id>/recall` | Activate a scene |
| `POST /api/automations` | Create a lighting schedule |
| `PUT /api/automations/<id>` | `{"enabled": true\|false}` |
| `DELETE /api/automations/<id>` | Delete an automation |
| `PUT /api/access/app` | Save Client ID and, optionally, Client Secret |
| `POST /api/access/login` | Returns the Hue login URL |
| `POST /api/access/disconnect` | Remove the login |
| `GET /callback` | OAuth callback from Hue |

## Limitations

- Mac or PC only, no phone access, on purpose. For your phone's home screen, use the Philips Hue app's own widgets and Shortcuts actions, or Apple Home if the bridge is added there.
- The Hue Cloud is slower than the local network. A change usually takes a few hundred milliseconds.
- Automations made by the Hue app's AI assistant ("Custom AI behavior") can be paused and deleted, but their times are not exposed by the bridge.
- Hue schedules know weekdays but not calendar dates.
- Only lighting schedules can be created here. Wake up, Go to sleep, Timers and Coming home stay in the Hue app.
- Entertainment areas, sensors, switches and bridge settings are not covered.
