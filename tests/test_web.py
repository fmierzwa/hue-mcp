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
    assert set(rooms) == {"Wohnzimmer", "Küche", "Schlafzimmer", "Arbeitszimmer unterm Dach mit Blick auf den Hof"}
    assert [g["name"] for g in m["groups"] if g["type"] == "zone"] == ["Erdgeschoss"]

    living = rooms["Wohnzimmer"]
    assert len(living["lights"]) == 3
    assert living["on"] is True and living["grouped_light"]
    assert {m_["name"] for m_ in m["scenes"] if m_["id"] in living["scenes"]} == {
        "Entspannen", "Konzentrieren", "Savanne bei Sonnenuntergang"}

    lights = {lt["name"]: lt for lt in m["lights"]}
    assert lights["Schreibtischlampe"]["reachable"] is False
    assert lights["Arbeitsplatte"]["ct"] is None and lights["Arbeitsplatte"]["has_color"] is False
    assert lights["Deckenleuchte"]["mirek"] == 370
    assert lights["Stehlampe"]["mirek"] is None and lights["Stehlampe"]["xy"]

    autos = {a["name"]: a for a in m["automations"]}
    assert autos["Weihnachten Einbruchschutz"]["schedule"] is True
    assert autos["Weihnachten Einbruchschutz"]["randomize_minutes"] == 15
    assert autos["Feiertags-Lichtplan"]["schedule"] is False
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
    lid = light_id(server, "Stehlampe")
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
    assert status == 303 and headers["location"] == "/#zugang"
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
