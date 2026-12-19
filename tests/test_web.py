"""Tests for the local web UI (hue_web.py). Uses the demo backend and temp files; no network."""

import http.client
import json
import threading
from collections.abc import Iterator
from typing import Any

import pytest

import hue_remote
import hue_web

# --- view model -------------------------------------------------------------------

def test_build_model_from_demo_home() -> None:
    m = hue_web.build_model(hue_web.demo_resources(), {"name": "Demo", "apiversion": "1.78.0"})
    rooms = {g["name"]: g for g in m["groups"] if g["type"] == "room"}
    assert set(rooms) == {"Living room", "Kitchen", "Bedroom", "Study under the roof with a view of the courtyard"}
    assert [g["name"] for g in m["groups"] if g["type"] == "zone"] == ["Ground floor"]

    living = rooms["Living room"]
    assert len(living["lights"]) == 3
    assert living["on"] is True and living["grouped_light"]
    assert {m_["name"] for m_ in m["scenes"] if m_["id"] in living["scenes"]} == {
        "Relax", "Concentrate", "Savanna sunset"}

    lights = {lt["name"]: lt for lt in m["lights"]}
    assert lights["Desk lamp"]["reachable"] is False
    assert lights["Worktop"]["ct"] is None and lights["Worktop"]["has_color"] is False
    assert lights["Ceiling light"]["mirek"] == 370
    assert lights["Floor lamp"]["mirek"] is None and lights["Floor lamp"]["xy"]

    autos = {a["name"]: a for a in m["automations"]}
    assert autos["Christmas away mode"]["schedule"] is True
    assert autos["Christmas away mode"]["randomize_minutes"] == 15
    assert autos["Holiday light plan"]["schedule"] is False
    assert m["bridge"]["name"] == "Demo" and m["bridge"]["model"] == "BSB003"
    assert m["home"]["scenes"], "the schedule scene belongs to the whole home"


# --- validation -----------------------------------------------------------------------

def test_light_state_body() -> None:
    assert hue_web.light_state_body({"on": False}, group=False) == {"on": {"on": False}}
    body = hue_web.light_state_body({"brightness": 40, "mirek": 300, "xy": {"x": 0.5, "y": 0.4}}, group=False)
    assert body == {"dimming": {"brightness": 40.0}, "color_temperature": {"mirek": 300},
                    "color": {"xy": {"x": 0.5, "y": 0.4}}, "on": {"on": True}}
    with pytest.raises(hue_web.BadRequest):
        hue_web.light_state_body({"mirek": 300}, group=True)  # groups take on/brightness only
    for bad in ({"brightness": 0}, {"brightness": "50"}, {"on": "yes"}, {"mirek": 900}, {"xy": {"x": 2, "y": 0}}):
        with pytest.raises(hue_web.BadRequest):
            hue_web.light_state_body(bad, group=False)


def test_schedule_args() -> None:
    args = hue_web.schedule_args({"name": " Abend ", "start_time": "18:00", "end_time": "23:30",
                                  "days": ["sunday", "monday"], "brightness": 60, "kelvin": 3000,
                                  "randomize_minutes": 15})
    assert args["name"] == "Abend"
    assert args["days"] == ["monday", "sunday"]
    assert args["color_temperature"] == 3000 and args["randomize_minutes"] == 15
    assert hue_web.schedule_args({"name": "x", "start_time": "07:00"})["days"] is None  # once
    for bad in ({"name": "", "start_time": "18:00"}, {"name": "x" * 33, "start_time": "18:00"},
                {"name": "x", "start_time": "25:00"}, {"name": "x", "start_time": "18:00", "days": ["mo"]},
                {"name": "x", "start_time": "18:00", "target": "../light"},
                {"name": "x", "start_time": "18:00", "action": "scene", "scene": "nope"}):
        with pytest.raises(hue_web.BadRequest):
            hue_web.schedule_args(bad)


# --- HTTP server ------------------------------------------------------------------------

@pytest.fixture
def server() -> Iterator[Any]:
    srv = hue_web.make_server(hue_web.DemoBackend(), 0)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    yield srv
    srv.shutdown()
    srv.server_close()


def request(srv: Any, method: str, path: str, body: Any = None, *, token: bool = True,
            host: str | None = None, origin: str | None = None) -> tuple[int, dict[str, str], bytes]:
    port = srv.server_address[1]
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    headers = {"Host": host or f"localhost:{port}"}
    if token:
        headers["X-CSRF-Token"] = srv.app.csrf
    if origin:
        headers["Origin"] = origin
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    conn.request(method, path, body=data, headers=headers)
    res = conn.getresponse()
    out = (res.status, {k.lower(): v for k, v in res.getheaders()}, res.read())
    conn.close()
    return out


def light_id(srv: Any, name: str) -> str:
    _, _, raw = request(srv, "GET", "/api/state")
    return next(lt["id"] for lt in json.loads(raw)["model"]["lights"] if lt["name"] == name)


def test_page_has_token_and_security_headers(server: Any) -> None:
    status, headers, body = request(server, "GET", "/")
    assert status == 200
    assert server.app.csrf.encode() in body
    assert "frame-ancestors 'none'" in headers["content-security-policy"]
    assert "script-src 'self'" in headers["content-security-policy"]
    assert headers["x-content-type-options"] == "nosniff"


def test_unknown_host_is_rejected(server: Any) -> None:
    # DNS rebinding: a foreign hostname pointing at 127.0.0.1
    assert request(server, "GET", "/api/state", host="evil.example:8765")[0] == 421


def test_writes_need_token_and_same_origin(server: Any) -> None:
    lid = light_id(server, "Floor lamp")
    assert request(server, "PUT", f"/api/lights/{lid}", {"on": False}, token=False)[0] == 403
    port = server.server_address[1]
    assert request(server, "PUT", f"/api/lights/{lid}", {"on": False}, origin="https://evil.example")[0] == 403
    status, _, _ = request(server, "PUT", f"/api/lights/{lid}", {"on": False}, origin=f"http://localhost:{port}")
    assert status == 200
    _, _, raw = request(server, "GET", "/api/state")
    assert next(lt for lt in json.loads(raw)["model"]["lights"] if lt["id"] == lid)["on"] is False


def test_bad_input_and_unknown_routes(server: Any) -> None:
    assert request(server, "PUT", "/api/lights/not-a-uuid", {"on": True})[0] == 400
    assert request(server, "PUT", "/api/lights/00000000-0000-0000-0000-000000000000", {"on": True})[0] == 404
    assert request(server, "POST", "/api/nothing", {})[0] == 404
    assert request(server, "GET", "/../hue_remote.py")[0] == 404


def test_schedule_create_and_delete(server: Any) -> None:
    status, _, raw = request(server, "POST", "/api/automations",
                             {"name": "Test", "start_time": "18:00", "end_time": "22:00", "days": ["saturday"]})
    assert status == 200, raw
    created = json.loads(raw)
    assert created["start"] == "18:00" and created["days"] == ["saturday"]
    _, _, raw = request(server, "GET", "/api/state")
    model = json.loads(raw)["model"]
    assert any(a["id"] == created["id"] for a in model["automations"])
    scenes_before = len(model["scenes"])
    assert request(server, "DELETE", f"/api/automations/{created['id']}")[0] == 200
    _, _, raw = request(server, "GET", "/api/state")
    model = json.loads(raw)["model"]
    assert not any(a["id"] == created["id"] for a in model["automations"])
    assert len(model["scenes"]) == scenes_before - 1, "the schedule's own scene is removed too"


def test_callback_with_unknown_state_does_not_log_in(server: Any) -> None:
    status, headers, _ = request(server, "GET", "/callback?code=abc&state=forged", token=False)
    assert status == 303 and headers["location"] == "/#settings"
    assert server.app.last_login["ok"] is False


# --- access helpers in hue_remote -------------------------------------------------------

@pytest.fixture
def config_dir(tmp_path: Any, monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.setattr(hue_remote, "CONFIG_DIR", str(tmp_path))
    monkeypatch.setattr(hue_remote, "APP_FILE", str(tmp_path / "remote.json"))
    monkeypatch.setattr(hue_remote, "TOKEN_FILE", str(tmp_path / "remote_token.json"))
    return tmp_path


def test_access_status_never_contains_secrets(config_dir: Any) -> None:
    hue_remote.save_app("my-client-id", "SUPERSECRET")
    (config_dir / "remote_token.json").write_text(json.dumps(
        {"access_token": "ACCESSTOKEN", "refresh_token": "REFRESHTOKEN", "username": "BRIDGEKEY", "expires_at": 1}))
    status = hue_remote.access_status()
    text = json.dumps(status)
    for secret in ("SUPERSECRET", "ACCESSTOKEN", "REFRESHTOKEN", "BRIDGEKEY"):
        assert secret not in text
    assert status["client_id"] == "my-client-id" and status["client_secret_set"] and status["paired"]
    assert oct((config_dir / "remote.json").stat().st_mode & 0o777) == "0o600"


def test_save_app_keeps_secret_and_disconnect_removes_login(config_dir: Any) -> None:
    hue_remote.save_app("id-1", "secret-1")
    hue_remote.save_app("id-2", None)
    assert json.loads((config_dir / "remote.json").read_text()) == {"client_id": "id-2", "client_secret": "secret-1"}
    (config_dir / "remote_token.json").write_text("{}")
    hue_remote.disconnect()
    assert not (config_dir / "remote_token.json").exists()
    assert (config_dir / "remote.json").exists()


def automation(srv: Any, name: str) -> dict[str, Any]:
    _, _, raw = request(srv, "GET", "/api/state")
    model = json.loads(raw)["model"]
    return next(a for a in model["automations"] if a["name"] == name)


def test_schedule_edit_keeps_the_entry(server: Any) -> None:
    before = automation(server, "Christmas away mode")
    assert before["edit"]["start_time"] == "16:13"
    form = {**{k: before["edit"][k] for k in ("target", "start_time", "days", "randomize_minutes")},
            "name": "Away mode", "end_time": "23:15", "action": "on",
            "brightness": before["edit"]["brightness"], "kelvin": before["edit"]["kelvin"]}
    _, _, raw = request(server, "GET", "/api/state")
    scenes_before = len(json.loads(raw)["model"]["scenes"])
    status, _, raw = request(server, "PUT", f"/api/automations/{before['id']}", form)
    assert status == 200, raw
    after = automation(server, "Away mode")
    assert after["id"] == before["id"] and after["end"] == "23:15"
    _, _, raw = request(server, "GET", "/api/state")
    assert len(json.loads(raw)["model"]["scenes"]) == scenes_before, "unchanged light: scene reused"

    form["brightness"] = 40
    assert request(server, "PUT", f"/api/automations/{before['id']}", form)[0] == 200
    _, _, raw = request(server, "GET", "/api/state")
    assert len(json.loads(raw)["model"]["scenes"]) == scenes_before, "old own scene replaced, not kept"


def test_errors_carry_a_code_for_translation(server: Any) -> None:
    a = automation(server, "Christmas away mode")
    status, _, raw = request(server, "PUT", f"/api/automations/{a['id']}",
                             {"name": "x", "start_time": "99:00", "target": "all"})
    assert status == 400
    err = json.loads(raw)
    assert err["code"] == "start_time" and err["error"]
    status, _, raw = request(server, "PUT", "/api/lights/not-a-uuid", {"on": True})
    assert json.loads(raw)["code"] == "invalid_id"


def test_old_address_and_locales_are_served(server: Any) -> None:
    status, headers, body = request(server, "GET", "/locales/de.js")
    assert status == 200 and headers["content-type"].startswith("text/javascript")
    assert b".de = {" in body
    assert request(server, "GET", "/locales/xx.js")[0] == 404


LOCALES = ("en", "de", "es", "fr", "pt", "it", "zh", "ja", "ru", "ar")


def test_every_language_has_every_key_and_placeholder() -> None:
    import re
    from pathlib import Path

    def load(code: str) -> dict[str, Any]:
        text = Path(hue_web.WEB_DIR, "locales", f"{code}.js").read_text(encoding="utf-8")
        body = text[text.index("= {") + 2: text.rindex("}") + 1]
        return dict(json.loads(re.sub(r",\s*([}\]])", r"\1", body)))

    def holes(value: Any) -> set[str]:
        texts = value.values() if isinstance(value, dict) else [value]
        return {h for t in texts for h in re.findall(r"\{(\w+)\}", t)}

    en = load("en")
    for code in LOCALES[1:]:
        other = load(code)
        assert set(other) == set(en), code
        for key, value in en.items():
            assert holes(other[key]) <= holes(value) | {"n"}, (code, key)


def test_theme_script_is_served_before_styles(server: Any) -> None:
    _, _, page = request(server, "GET", "/")
    assert page.index(b'src="/theme.js"') < page.index(b'href="/app.css"'), "no flash of the wrong theme"
    status, headers, body = request(server, "GET", "/theme.js")
    assert status == 200 and b"prefers-color-scheme" in body


def test_demo_sizes_build_valid_homes():
    """The large home (with on/off plugs) and the empty home both turn into a view model."""
    for size in hue_web.DEMO_SIZES:
        backend = hue_web.DemoBackend(size)
        model = hue_web.build_model(backend.resources(), backend.bridge_config())
        if size == "empty":
            assert model["lights"] == [] and model["groups"] == []
        else:
            assert model["lights"]
    large = hue_web.DemoBackend("large")
    plugs = [lt for lt in hue_web.build_model(large.resources(), large.bridge_config())["lights"] if not lt["dimmable"]]
    assert len(plugs) == 14


def test_scenes_carry_per_light_actions():
    """The page previews a scene and offers undo from these actions."""
    b = hue_web.DemoBackend()
    model = hue_web.build_model(b.resources(), b.bridge_config())
    savanna = next(s for s in model["scenes"] if s["name"] == "Savanna sunset")
    assert len(savanna["actions"]) == 3
    assert all(a["on"] and "brightness" in a for a in savanna["actions"])
    assert any("xy" in a for a in savanna["actions"]) and any("mirek" in a for a in savanna["actions"])


def test_factory_bridge_name_is_hidden():
    """'Hue Bridge' says nothing; the home name from the Hue app is not on the bridge."""
    assert hue_web._bridge_name("Hue Bridge") is None
    assert hue_web._bridge_name(" hue bridge ") is None
    assert hue_web._bridge_name(None) is None
    assert hue_web._bridge_name("Attic") == "Attic"
