"""
Hue Remote API (cloud) support for hue-mcp.

Lets the MCP server control a Hue Bridge through api.meethue.com instead of
the local network, so it works when you are not at home.

One-time setup:
    1. Create a Remote Hue API app at developers.meethue.com with the callback
       URL http://localhost:8765/callback
    2. Put its client_id / client_secret in ~/.hue-mcp/remote.json
    3. Run:  uv run python hue_remote.py login
       (opens the browser for the Hue login, then pairs with the bridge remotely)

Afterwards hue_server.py uses the cloud connection automatically.
Only the standard library is used.
"""

from __future__ import annotations

import base64
import json
import os
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

from phue import Bridge

CONFIG_DIR = os.path.expanduser("~/.hue-mcp")
APP_FILE = os.path.join(CONFIG_DIR, "remote.json")
TOKEN_FILE = os.path.join(CONFIG_DIR, "remote_token.json")

API_BASE = "https://api.meethue.com"
AUTHORIZE_URL = f"{API_BASE}/v2/oauth2/authorize"
TOKEN_URL = f"{API_BASE}/v2/oauth2/token"
ROUTE_BASE = f"{API_BASE}/route"

CALLBACK_PORT = 8765
DEVICE_TYPE = "hue-mcp#claude"
_lock = threading.Lock()


def urlopen_retry(req: urllib.request.Request, timeout: int = 20, attempts: int = 4) -> bytes:
    """urlopen with retries for transient network errors (SSL EOF, resets, timeouts)."""
    for i in range(attempts):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError:
            raise
        except (urllib.error.URLError, ConnectionError, TimeoutError, OSError):
            if i == attempts - 1:
                raise
            time.sleep(1.5 * (i + 1))
    raise RuntimeError("unreachable")


# --- file helpers -----------------------------------------------------------

def _read_json(path: str) -> dict[str, Any]:
    with open(path) as f:
        return json.load(f)


def _write_private_json(path: str, data: dict[str, Any]) -> None:
    os.makedirs(CONFIG_DIR, mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.chmod(tmp, 0o600)  # the mode above is ignored if a stale tmp file already exists
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, path)


def load_app() -> dict[str, str]:
    app = _read_json(APP_FILE)
    cid, secret = app.get("client_id", ""), app.get("client_secret", "")
    placeholders = ("PASTE_", "HIER_")  # values from the setup guide that were not replaced
    if not cid or not secret or cid.startswith(placeholders) or secret.startswith(placeholders):
        raise RuntimeError(f"client_id/client_secret missing in {APP_FILE}")
    return {"client_id": cid, "client_secret": secret}


def remote_configured() -> bool:
    """True when a cloud login with a bridge username exists."""
    try:
        tok = _read_json(TOKEN_FILE)
        return bool(tok.get("refresh_token") and tok.get("username"))
    except (OSError, ValueError):
        return False


# --- OAuth ------------------------------------------------------------------

def _token_request(form: dict[str, str]) -> dict[str, Any]:
    app = load_app()
    basic = base64.b64encode(f"{app['client_id']}:{app['client_secret']}".encode()).decode()
    req = urllib.request.Request(
        TOKEN_URL,
        data=urllib.parse.urlencode(form).encode(),
        headers={
            "Authorization": f"Basic {basic}",
            "Content-Type": "application/x-www-form-urlencoded",
        },
        method="POST",
    )
    try:
        data = json.loads(urlopen_retry(req).decode())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Token request failed: {e.code} {e.read().decode()[:300]}") from e
    data["expires_at"] = time.time() + int(data.get("expires_in", 0)) - 120
    return data


def _save_tokens(tokens: dict[str, Any], username: str | None = None) -> dict[str, Any]:
    old: dict[str, Any] = {}
    if os.path.exists(TOKEN_FILE):
        try:
            old = _read_json(TOKEN_FILE)
        except ValueError:
            old = {}
    merged = {
        "access_token": tokens["access_token"],
        "refresh_token": tokens.get("refresh_token", old.get("refresh_token")),
        "expires_at": tokens["expires_at"],
        "username": username or old.get("username"),
    }
    _write_private_json(TOKEN_FILE, merged)
    return merged


def get_access_token(force_refresh: bool = False) -> str:
    with _lock:
        tok = _read_json(TOKEN_FILE)
        if force_refresh or time.time() >= float(tok.get("expires_at", 0)):
            new = _token_request({"grant_type": "refresh_token", "refresh_token": tok["refresh_token"]})
            tok = _save_tokens(new)
        return str(tok["access_token"])


_API_KEY_IN_PATH = re.compile(r"(/api/)(?!0(?:/|$))[^/\s\"'?]+")


def redact(text: str) -> str:
    """Remove the bridge application key from text that may end up in logs or tool output.

    v1 paths look like /api/<key>/lights; the key grants full control of the bridge.
    """
    text = _API_KEY_IN_PATH.sub(r"\1***", text)
    try:
        key = _read_json(TOKEN_FILE).get("username")
    except (OSError, ValueError):
        key = None
    if key:
        text = text.replace(str(key), "***")
    return text


def remote_call(method: str, path: str, body: Any = None) -> Any:
    """Call https://api.meethue.com/route<path> with automatic token refresh."""
    for attempt in (0, 1):
        token = get_access_token(force_refresh=attempt == 1)
        req = urllib.request.Request(
            ROUTE_BASE + path,
            data=None if body is None else json.dumps(body).encode(),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            method=method,
        )
        try:
            raw = urlopen_retry(req).decode()
            return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            if e.code == 401 and attempt == 0:
                continue
            detail = e.read().decode(errors="replace")[:300]
            raise RuntimeError(redact(f"Hue Cloud {method} {path}: {e.code} {detail}")) from e
    raise RuntimeError("unreachable")


class RemoteBridge(Bridge):
    """phue Bridge that sends every request through the Hue Remote API."""

    def __init__(self) -> None:
        tok = _read_json(TOKEN_FILE)
        super().__init__(ip="api.meethue.com", username=tok["username"])

    def request(self, mode: str = "GET", address: str | None = None, data: Any = None) -> Any:
        return remote_call(mode, address or "/api", data if mode in ("PUT", "POST") else None)


# --- login flow ---------------------------------------------------------------

def authorize_url(state: str) -> str:
    """URL of the Hue login page for the developer app in ~/.hue-mcp/remote.json."""
    app = load_app()
    return AUTHORIZE_URL + "?" + urllib.parse.urlencode(
        {"client_id": app["client_id"], "response_type": "code", "state": state}
    )


def finish_login(code: str) -> None:
    """Exchange the OAuth code for tokens and pair with the bridge if not paired yet."""
    tokens = _token_request({"grant_type": "authorization_code", "code": code})
    _save_tokens(tokens)
    tok = _read_json(TOKEN_FILE)
    if not tok.get("username"):
        remote_call("PUT", "/api/0/config", {"linkbutton": True})
        resp = remote_call("POST", "/api", {"devicetype": DEVICE_TYPE})
        username = resp[0]["success"]["username"]
        _save_tokens(tokens, username=username)


def save_app(client_id: str, client_secret: str | None) -> None:
    """Store the developer app credentials; a None secret keeps the stored one."""
    old: dict[str, Any] = {}
    if os.path.exists(APP_FILE):
        try:
            old = _read_json(APP_FILE)
        except ValueError:
            old = {}
    secret = client_secret if client_secret else old.get("client_secret", "")
    _write_private_json(APP_FILE, {"client_id": client_id, "client_secret": secret})


def access_status() -> dict[str, Any]:
    """Login state without any secret: safe to show in a UI."""
    app: dict[str, Any] = {}
    tok: dict[str, Any] = {}
    try:
        app = _read_json(APP_FILE)
    except (OSError, ValueError):
        pass
    try:
        tok = _read_json(TOKEN_FILE)
    except (OSError, ValueError):
        pass
    placeholders = ("PASTE_", "HIER_")
    cid = str(app.get("client_id") or "")
    cid_ok = bool(cid) and not cid.startswith(placeholders)
    secret = str(app.get("client_secret") or "")
    return {
        "client_id": cid if cid_ok else "",
        "client_secret_set": bool(secret) and not secret.startswith(placeholders),
        "signed_in": bool(tok.get("refresh_token")),
        "paired": bool(tok.get("username")),
        "access_token_expires_at": tok.get("expires_at"),
        "callback_url": f"http://localhost:{CALLBACK_PORT}/callback",
    }


def disconnect() -> None:
    """Forget the Hue login and bridge pairing on this computer."""
    if os.path.exists(TOKEN_FILE):
        os.remove(TOKEN_FILE)


def login() -> None:
    state = secrets.token_urlsafe(16)
    result: dict[str, str] = {}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            if q.get("state", [""])[0] != state:
                self.send_response(400)
                self.end_headers()
                self.wfile.write(b"State mismatch.")
                return
            result["code"] = q.get("code", [""])[0]
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(b"<h2>Hue connected. You can close this window.</h2>")

        def log_message(self, *args: Any) -> None:
            pass

    server = HTTPServer(("127.0.0.1", CALLBACK_PORT), Handler)
    url = authorize_url(state)
    print("Open this URL to log in:", url, flush=True)
    webbrowser.open(url)
    server.timeout = 300
    deadline = time.time() + 300
    while "code" not in result and time.time() < deadline:
        server.handle_request()
    server.server_close()
    if not result.get("code"):
        sys.exit("No login code received (timeout).")

    print("OAuth ok, pairing with the bridge ...", flush=True)
    finish_login(result["code"])
    print("Done: bridge paired via the Hue Cloud.", flush=True)


def status() -> None:
    cfg = RemoteBridge().get_api()["config"]
    print(json.dumps({k: cfg.get(k) for k in ("name", "swversion", "apiversion", "modelid", "timezone", "localtime")}, indent=2))


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    {"login": login, "status": status}[cmd]()
