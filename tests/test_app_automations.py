"""Offline tests for the Hue app schedule builder (no bridge or network needed)."""

from typing import Any

import pytest

import hue_app_automations as aa

HOME_ID = "00000000-0000-0000-0000-000000000001"
ROOM_ID = "00000000-0000-0000-0000-000000000002"
LIGHT_A = "00000000-0000-0000-0000-00000000000a"
LIGHT_B = "00000000-0000-0000-0000-00000000000b"
SCENE_ID = "00000000-0000-0000-0000-0000000000c1"


class FakeHome(aa.Home):
    """Home snapshot without network access."""

    def __init__(self) -> None:  # noqa: D107 - do not call the real constructor
        self.home_id = HOME_ID
        self.light_names = {LIGHT_A: "Living room ceiling", LIGHT_B: "Bedroom ceiling"}
        self.groups = {ROOM_ID: {"name": "Wohnzimmer", "rtype": "room", "lights": [LIGHT_A]}}
        self.scenes: dict[str, Any] = {SCENE_ID: {"metadata": {"name": "Relax"}}}


@pytest.fixture
def created_scenes(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []

    def fake_create(group, light_ids, brightness, kelvin, name="Bright"):  # type: ignore[no-untyped-def]
        calls.append({"group": group, "lights": light_ids, "bri": brightness, "kelvin": kelvin})
        return "new-scene-id"

    monkeypatch.setattr(aa, "create_schedule_scene", fake_create)
    return calls


def test_normalize_days_aliases() -> None:
    assert aa.normalize_days(["weekdays"]) == aa.DAYS[:5]
    assert aa.normalize_days(["werktags"]) == aa.DAYS[:5]
    assert aa.normalize_days(["sa", "so"]) == ["saturday", "sunday"]
    assert aa.normalize_days(["Monday", "mon"]) == ["monday"]
    assert aa.normalize_days(None) == []
    with pytest.raises(ValueError):
        aa.normalize_days(["someday"])


def test_on_schedule_recalls_scene_like_the_app(created_scenes: list[dict[str, Any]]) -> None:
    payload = aa.build_schedule(
        FakeHome(), name="Evening", start_time="16:13", end_time="22:43", days=["daily"]
    )
    cfg = payload["configuration"]
    assert payload["script_id"] == aa.SCHEDULE_SCRIPT_ID
    assert cfg["where"] == [{"group": {"rid": HOME_ID, "rtype": "bridge_home"}}]
    assert cfg["what"] == [{"group": {"rid": HOME_ID, "rtype": "bridge_home"},
                            "recall": {"rid": "new-scene-id", "rtype": "scene"}}]
    when = cfg["when_extended"]
    assert when["start_at"]["time_point"] == {"type": "time", "time": {"hour": 16, "minute": 13}}
    assert when["end_at"]["time_point"] == {"type": "time", "time": {"hour": 22, "minute": 43}}
    assert when["recurrence_days"] == aa.DAYS
    assert created_scenes == [{"group": {"rid": HOME_ID, "rtype": "bridge_home"},
                               "lights": [LIGHT_A, LIGHT_B], "bri": 100, "kelvin": 2700}]


def test_room_target_brightness_and_randomization(created_scenes: list[dict[str, Any]]) -> None:
    payload = aa.build_schedule(
        FakeHome(), name="Morning", start_time="6:30", target="wohnzimmer",
        brightness_percent=40, color_temperature=4000, randomize_minutes=15,
    )
    cfg = payload["configuration"]
    assert cfg["where"] == [{"group": {"rid": ROOM_ID, "rtype": "room"}}]
    assert cfg["when_extended"]["randomization"] == {"minutes": 15}
    assert "recurrence_days" not in cfg["when_extended"]  # once
    assert created_scenes[0]["lights"] == [LIGHT_A]
    assert created_scenes[0]["bri"] == 40 and created_scenes[0]["kelvin"] == 4000


def test_existing_scene_is_recalled_without_creating_one(created_scenes: list[dict[str, Any]]) -> None:
    payload = aa.build_schedule(FakeHome(), name="x", start_time="20:00", action="scene", scene="relax")
    assert payload["configuration"]["what"][0]["recall"] == {"rid": SCENE_ID, "rtype": "scene"}
    assert created_scenes == []


@pytest.mark.parametrize(
    "kwargs",
    [
        {"start_time": "25:00"},
        {"start_time": "10:00", "end_time": "10:00"},
        {"start_time": "10:00", "target": "Garage"},
        {"start_time": "10:00", "action": "blink"},
        {"start_time": "10:00", "action": "scene"},
    ],
)
def test_invalid_input_is_rejected(created_scenes: list[dict[str, Any]], kwargs: dict[str, Any]) -> None:
    with pytest.raises(ValueError):
        aa.build_schedule(FakeHome(), name="x", **kwargs)


@pytest.mark.parametrize(
    "bad_id",
    ["", "1", "../scene/" + SCENE_ID, SCENE_ID + "/../../scene", SCENE_ID + "?x=1", "not-a-uuid"],
)
def test_automation_id_must_be_a_uuid(monkeypatch: pytest.MonkeyPatch, bad_id: str) -> None:
    def no_network(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("v2 must not be called with an invalid ID")

    monkeypatch.setattr(aa, "v2", no_network)
    with pytest.raises(ValueError):
        aa.set_enabled(bad_id, False)
    with pytest.raises(ValueError):
        aa.delete(bad_id)


def test_valid_automation_id_is_passed_through(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, str]] = []

    def fake_v2(method: str, path: str, body: Any = None) -> Any:
        calls.append((method, path))
        return {"data": []}

    monkeypatch.setattr(aa, "v2", fake_v2)
    aa.set_enabled(SCENE_ID.upper(), True)
    assert calls == [("PUT", f"behavior_instance/{SCENE_ID}")]
