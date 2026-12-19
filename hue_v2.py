"""Minimal Hue API v2 (CLIP v2) client over the Hue Remote API."""
from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any

from hue_remote import TOKEN_FILE, _read_json, get_access_token, redact, urlopen_retry

V2_BASE = "https://api.meethue.com/route/clip/v2/resource"


def v2(method: str, path: str, body: Any = None) -> Any:
    """Call a CLIP v2 resource path such as 'light' or 'scene/<id>'; '' returns every resource."""
    user = _read_json(TOKEN_FILE)["username"]
    url = V2_BASE + ("/" + path if path else "")
    for attempt in (0, 1):
        req = urllib.request.Request(
            url,
            data=None if body is None else json.dumps(body).encode(),
            headers={
                "Authorization": "Bearer " + get_access_token(force_refresh=attempt == 1),
                "hue-application-key": user,
                "Content-Type": "application/json",
            },
            method=method,
        )
        try:
            raw = urlopen_retry(req).decode()
            return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            if e.code == 401 and attempt == 0:
                continue
            detail = e.read().decode(errors="replace")[:500]
            raise RuntimeError(redact(f"Hue v2 {method} {path}: {e.code} {detail}")) from e
    raise RuntimeError("unreachable")
