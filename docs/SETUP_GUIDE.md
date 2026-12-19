# Step-by-step setup guide

This guide takes you from zero to controlling your Philips Hue lights from Claude, **from anywhere** (through the Hue Cloud), including lighting schedules that show up in the Philips Hue app.

It takes about 15 minutes. You need:

- A Philips Hue Bridge that is set up in the Philips Hue app (and its Hue account login)
- A Mac, Windows or Linux computer with [Claude Desktop](https://claude.ai/download) and/or [Claude Code](https://docs.claude.com/en/docs/claude-code)
- An internet connection. You do **not** need to be at home: pairing happens through the cloud.

> Only want to use it at home on the same network as the bridge? You can skip steps 1, 2 and 5 and use local mode instead; see [Local mode](#alternative-local-mode-same-network-only) at the end.

---

## Overview

| Step | What you do | Where |
|---|---|---|
| 1 | Create a Hue developer account | developers.meethue.com |
| 2 | Register a "Remote Hue API" app, get Client ID + Client Secret | developers.meethue.com |
| 3 | Install `uv` | your computer |
| 4 | Download hue-mcp and install its dependencies | your computer |
| 5 | Store the Client ID/Secret, log in with your Hue account, pair the bridge | your computer + browser |
| 6 | Register the MCP server in Claude Desktop and/or Claude Code | your computer |
| 7 | Try it: control lights and create a schedule | Claude |
| 8 | Optional: open the web app | your browser |

---

## Step 1: Create a Hue developer account

The Hue developer account is **separate** from the account you use in the Philips Hue app. You can use the same email address.

1. Open <https://developers.meethue.com>.
2. Click the **person icon** in the top right, then **Register** (or "Sign up").
3. Fill in name, email and a password, accept the terms and submit.
4. Open the confirmation email and click the link to activate the account.
5. Back on developers.meethue.com, log in with the new account.

If the site shows a cookie banner, "Only necessary" is enough.

## Step 2: Register a Remote Hue API app

This gives you the **Client ID** and **Client Secret** that hue-mcp uses to talk to the Hue Cloud.

1. While logged in, open the account menu (person icon, top right) and choose **Remote Hue API appids**
   (direct link: <https://developers.meethue.com/my-apps/>).
2. Click **Add new Remote Hue API app**.
3. Fill in the form:

   | Field | Value |
   |---|---|
   | App name | `claude-hue` (any name, letters/digits/dashes) |
   | Callback URL | `http://localhost:8765/callback` (**exactly** like this) |
   | Application description | e.g. `Private light control via Claude` |
   | Company name / Company url | optional, can stay empty |

4. Click **Submit**.
5. A dialog **"Application Created Successfully"** shows your **Client ID** and **Client Secret**.

> **Copy both values now.** The Client Secret is shown only once. If you lose it, delete the app and register a new one.

Treat the Client Secret like a password: don't paste it into chats, tickets or repositories.

## Step 3: Install uv

[uv](https://docs.astral.sh/uv/) installs the right Python version and all dependencies for you.

**macOS** (with [Homebrew](https://brew.sh)):

```bash
brew install uv
```

**macOS / Linux** (without Homebrew):

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh
```

**Windows** (PowerShell):

```powershell
powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
```

Check it works and note the full path, you need it in step 6:

```bash
uv --version
which uv        # macOS/Linux, e.g. /opt/homebrew/bin/uv
where uv        # Windows
```

## Step 4: Download hue-mcp and install dependencies

```bash
mkdir -p ~/mcp-servers
cd ~/mcp-servers
git clone https://github.com/fmierzwa/philips-hue-claude-mcp.git
cd philips-hue-claude-mcp
uv sync
```

`uv sync` downloads Python 3.10+ if needed and creates a `.venv` folder. Note the full path of the folder (`pwd`), e.g. `/Users/you/mcp-servers/hue-mcp`.

## Step 5: Connect to your bridge through the Hue Cloud

### 5a. Store your Client ID and Client Secret

> Prefer a form in the browser? Run `uv run python hue_web.py` and do 5a and 5b on its **Settings** page instead ([web app](WEB_UI.md#first-setup-in-the-browser)). Then continue with 5c.

Create the file `~/.hue-mcp/remote.json` (only readable by you):

```bash
mkdir -p ~/.hue-mcp && chmod 700 ~/.hue-mcp
cat > ~/.hue-mcp/remote.json <<'EOF'
{
  "client_id": "PASTE_CLIENT_ID_HERE",
  "client_secret": "PASTE_CLIENT_SECRET_HERE"
}
EOF
chmod 600 ~/.hue-mcp/remote.json
open -e ~/.hue-mcp/remote.json    # macOS: opens TextEdit; or use any editor
```

Replace the two placeholders with the values from step 2, keep the quotes, save.

On Windows the file is `%USERPROFILE%\.hue-mcp\remote.json` with the same content.

### 5b. Log in and pair the bridge

```bash
cd ~/mcp-servers/hue-mcp
uv run python hue_remote.py login
```

What happens:

1. Your browser opens a page on `api.meethue.com`.
2. Log in with your **normal Hue account**, the one you use in the Philips Hue app (not the developer account).
3. Click **Grant permission** / **Allow** for `claude-hue`.
4. The browser shows **"Hue connected. You can close this window."**
5. In the terminal you see:

   ```
   OAuth ok, pairing with the bridge ...
   Done: bridge paired via the Hue Cloud.
   ```

The script waits up to 5 minutes for the login. Pairing works remotely: you don't need to press the button on the bridge.

### 5c. Check the connection

```bash
uv run python hue_remote.py status
```

This prints your bridge name, model, API version and time zone. Your tokens are now stored in `~/.hue-mcp/remote_token.json` and are refreshed automatically.

## Step 6: Register the MCP server in Claude

Use the **full path** to `uv` (step 3) and to the hue-mcp folder (step 4). Replace the example paths below.

### Claude Desktop

1. Open the config file:
   - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
   - Windows: `%APPDATA%\Claude\claude_desktop_config.json`

   (In Claude Desktop: **Settings → Developer → Edit Config** opens the same file.)
2. Add `hue` under `mcpServers`. If the file already has other keys, keep them and only add this block:

   ```json
   {
     "mcpServers": {
       "hue": {
         "command": "/opt/homebrew/bin/uv",
         "args": ["--directory", "/Users/you/mcp-servers/hue-mcp", "run", "hue_server.py"]
       }
     }
   }
   ```

3. **Quit Claude Desktop completely** (macOS: ⌘Q) and open it again. The Hue tools then appear in the tools menu of a new chat.

### Claude Code

```bash
claude mcp add --scope user hue -- /opt/homebrew/bin/uv --directory /Users/you/mcp-servers/hue-mcp run hue_server.py
claude mcp list
```

`claude mcp list` should show `hue: ... ✔ Connected`. The server is available in every new Claude Code session.

## Step 7: Try it

Start a new chat and ask, for example:

- "Which Hue lights and rooms do I have?"
- "Turn on the living room at 40 % warm white."
- "Make the bedroom light blink briefly."
- "Show my Hue automations."

### Your first lighting schedule

> "Create a Hue schedule called *Evening*: all lights on from 16:15 to 22:45, every day."

Claude uses `create_app_schedule`. Open the Philips Hue app → **Automations**: the schedule appears under **Lighting schedule** and can be edited or switched off there. It runs on the bridge itself, also when your computer is off.

More examples:

- "Bedroom weekdays 6:30 to 7:30 at 80 %, 4000 K."
- "Living room on Saturdays and Sundays from 9:00 with my scene *Relax*."
- "Add 15 minutes randomization to the evening schedule" (like "Randomize times" in the app, useful while you are away).
- "Pause the *Evening* schedule." / "Delete the *Evening* schedule."

Good to know:

- Hue schedules have **weekdays, but no calendar date**. For a single date, pick that weekday and delete the schedule afterwards. Without days, it runs once at the next occurrence of the start time.
- Each schedule gets its own scene named "Bright" (that's how the Hue app does it too). Deleting the schedule through Claude also removes that scene.

Details: [APP_AUTOMATIONS.md](APP_AUTOMATIONS.md).

---

## Step 8 (optional): Open the web app

The project includes a local control panel for your browser. It shows rooms, lights, scenes, schedules and bridge details, similar to the Philips Hue app, and lets you manage your Client ID, Client Secret and Hue login.

```bash
uv run python hue_web.py
```

Your browser opens `http://localhost:8765/`. Press `Ctrl+C` in the terminal to stop it. The web app runs on your computer only and uses the same login as Claude.

You can also use the web app for steps 5a and 5b: enter the Client ID and Client Secret on the **Settings** page and click **Sign in with Hue**. The page is in English by default; switch the language under **Settings → Display**. Want to look around first without a Hue account? Run `uv run python hue_web.py --demo`.

Details: [WEB_UI.md](WEB_UI.md).

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `client_id/client_secret missing in ~/.hue-mcp/remote.json` | Step 5a: replace the placeholders, keep the JSON quotes. |
| Browser shows an error about the redirect / callback | The Callback URL of your developer app must be exactly `http://localhost:8765/callback` (step 2). |
| `Address already in use` during login | Something else uses port 8765. Close it and run `login` again. |
| `No login code received (timeout)` | You did not finish the browser login within 5 minutes. Run `login` again. |
| `401` errors after a long time | The refresh token expired or access was revoked. Run `uv run python hue_remote.py login` again. |
| Occasional `SSL: UNEXPECTED_EOF` / connection reset | Transient network issue (often proxies). Requests are retried automatically; try again if it persists. |
| Claude does not show the Hue tools | Use absolute paths in the config, restart Claude Desktop completely, check `claude mcp list`. |
| Schedule not visible in the Hue app | Use `create_app_schedule` with action `on` or `scene`; those recall a scene like the app does. "off"-only schedules may not be shown by the app. |
| Automations named "Custom AI behavior" show no times | They are created by the Hue app's AI assistant; the bridge does not expose their details. |

To disconnect: delete `~/.hue-mcp/remote_token.json`. To be sure the access cannot be used again, also delete the developer app (below), which invalidates its tokens. To remove the developer app, delete it on <https://developers.meethue.com/my-apps/>.

---

## Alternative: local mode (same network only)

If your computer is on the same network as the bridge you can skip the cloud:

1. Do steps 3, 4 and 6.
2. Make sure `~/.hue-mcp/remote_token.json` does **not** exist.
3. Optional: write the bridge IP (Hue app → Settings → Bridges → (i)) to `~/.hue-mcp/config.json`:

   ```bash
   echo '{"bridge_ip": "192.168.1.x"}' > ~/.hue-mcp/config.json
   ```

4. **Press the link button on the bridge**, then within 30 seconds run:

   ```bash
   uv run python hue_server.py
   ```

   The username is saved to `~/.hue-mcp/config.json`. Stop the server with Ctrl+C; Claude starts it on its own from now on.

In local mode all light, group and scene tools work. The Hue app schedule tools currently use the Hue Cloud and need remote mode.
