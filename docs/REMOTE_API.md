# Remote mode: Hue Remote API (cloud)

Remote mode lets hue-mcp control a Hue Bridge through `api.meethue.com` instead of the local network, so it works when you are away from home. Setup instructions: [SETUP_GUIDE.md](SETUP_GUIDE.md).

## How mode selection works

At startup `hue_server.py` checks `~/.hue-mcp/remote_token.json`:

- File exists with a `refresh_token` and a bridge `username` → **remote mode** (`RemoteBridge`)
- Otherwise → **local mode** (original behaviour: `phue.Bridge` against the bridge IP)

To switch back to local mode, delete `remote_token.json`.

## Components

| File | Purpose |
|---|---|
| `hue_remote.py` | OAuth login, token storage/refresh, remote pairing, `RemoteBridge` (a `phue.Bridge` subclass) |
| `hue_v2.py` | Minimal CLIP v2 client over the Remote API (used for Hue app automations) |
| `hue_app_automations.py` | Hue app "Lighting schedule" automations, see [APP_AUTOMATIONS.md](APP_AUTOMATIONS.md) |

`RemoteBridge` overrides only `phue.Bridge.request()`: every v1 call such as `GET /api/<username>/lights` is sent to `https://api.meethue.com/route/api/<username>/lights` with a bearer token. All existing light, group and scene tools therefore work unchanged in both modes.

Only the Python standard library is used for HTTP (`urllib`); no new dependencies.

## Login flow (`uv run python hue_remote.py login`)

1. Reads `client_id` / `client_secret` from `~/.hue-mcp/remote.json`.
2. Starts a one-shot HTTP listener on `127.0.0.1:8765` and opens
   `https://api.meethue.com/v2/oauth2/authorize?client_id=…&response_type=code&state=…`.
3. After you log in and grant access, Hue redirects to `http://localhost:8765/callback?code=…&state=…`. The `state` value is checked against a random value generated for this login.
4. The code is exchanged at `https://api.meethue.com/v2/oauth2/token` (HTTP Basic auth with client id/secret).
5. Remote pairing (no button press needed):
   - `PUT /route/api/0/config {"linkbutton": true}`
   - `POST /route/api {"devicetype": "hue-mcp#claude"}` → bridge `username` (application key)
6. Access token, refresh token, expiry and username are written to `~/.hue-mcp/remote_token.json` (mode `0600`).

## Tokens

- The access token is refreshed automatically shortly before it expires (`grant_type=refresh_token`), and once more if a request returns `401`.
- If refreshing fails (refresh token expired or the developer app deleted), run `login` again.
- Writes are atomic (temp file + rename) and guarded by a lock.

## Network robustness

Requests retry up to 4 times with backoff on transient errors (TLS EOF, connection resets, timeouts). HTTP errors such as `4xx` are not retried, except a single token refresh on `401`.

Note: a request that reached the cloud but whose response was lost can be retried. For `POST` calls this could in theory create a duplicate; list your automations if in doubt.

## Commands

```bash
uv run python hue_remote.py login    # browser login + remote pairing
uv run python hue_remote.py status   # print bridge name, model, API version, time zone
```

## Files and security

| Path | Content | Permissions |
|---|---|---|
| `~/.hue-mcp/remote.json` | `client_id`, `client_secret` of your developer app | `0600` (set it yourself) |
| `~/.hue-mcp/remote_token.json` | access/refresh token, expiry, bridge username | `0600` (written by hue-mcp) |
| `~/.hue-mcp/config.json` | local mode only: bridge IP and username | `0600` (written by hue-mcp) |

- These files live outside the repository; never commit them.
- The callback listener binds to `127.0.0.1` only and stops after one request or 5 minutes.
- Anyone with these files can control your lights from anywhere. To revoke access, delete the developer app on <https://developers.meethue.com/my-apps/> and run `login` again with a new app.

## Limits

- The Remote API is slower than the local API (roughly a few hundred ms per call) and is rate-limited by Signify. Avoid tight loops (e.g. rapid color animations).
- Entertainment/streaming features are local-only and not available remotely.
