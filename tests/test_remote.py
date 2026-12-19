"""Offline tests for the Hue Remote API helpers (no network)."""

import io
import json
import urllib.error
from typing import Any

import pytest

import hue_remote
import hue_v2

KEY = "SeCrEtBrIdGeKeY-0123456789abcdef"


@pytest.fixture
def remote(tmp_path, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Fake token file and a cloud that answers every request with an HTTP error echoing the URL."""
    token_file = tmp_path / "remote_token.json"
    token_file.write_text(json.dumps({"username": KEY, "refresh_token": "r", "access_token": "a",
                                      "expires_at": 9e18}))
    monkeypatch.setattr(hue_remote, "TOKEN_FILE", str(token_file))
    monkeypatch.setattr(hue_v2, "TOKEN_FILE", str(token_file))
    monkeypatch.setattr(hue_remote, "get_access_token", lambda force_refresh=False: "a")
    monkeypatch.setattr(hue_v2, "get_access_token", lambda force_refresh=False: "a")
    urls: list[str] = []

    def fake_urlopen(req: Any, timeout: int = 20, attempts: int = 4) -> bytes:
        urls.append(req.full_url)
        body = json.dumps([{"error": {"type": 3, "address": req.full_url, "description": "not available"}}])
        raise urllib.error.HTTPError(req.full_url, 404, "Not Found", {}, io.BytesIO(body.encode()))  # type: ignore[arg-type]

    monkeypatch.setattr(hue_remote, "urlopen_retry", fake_urlopen)
    monkeypatch.setattr(hue_v2, "urlopen_retry", fake_urlopen)
    return urls


def test_remote_call_error_does_not_contain_the_bridge_key(remote: list[str]) -> None:
    with pytest.raises(RuntimeError) as exc:
        hue_remote.remote_call("GET", f"/api/{KEY}/lights/1")
    assert KEY in remote[0]  # the request itself still uses the key
    assert KEY not in str(exc.value)
    assert "/api/***/lights/1" in str(exc.value)


def test_v2_error_does_not_contain_the_bridge_key(remote: list[str]) -> None:
    with pytest.raises(RuntimeError) as exc:
        hue_v2.v2("GET", "light")
    assert KEY not in str(exc.value)


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (f"GET /api/{KEY}/lights", "GET /api/***/lights"),
        (f"/api/{KEY}", "/api/***"),
        (f"key={KEY} in body", "key=*** in body"),
        ("PUT /api/0/config", "PUT /api/0/config"),
        ("POST /api", "POST /api"),
    ],
)
def test_redact(remote: list[str], text: str, expected: str) -> None:
    assert hue_remote.redact(text) == expected
