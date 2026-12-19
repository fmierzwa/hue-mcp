"""
Hue app automations (CLIP v2 behavior_instance) — these show up in the Philips Hue app.

Implements the "Schedule" automation type (script 7238c707-…, schedule_config.json):
    configuration = {
        "where": [{"group": {rid, rtype}}],                       # room / zone / bridge_home
        "when_extended": {"start_at": {"time_point": {...}},
                          "end_at": {"time_point": {...}},         # optional
                          "recurrence_days": ["monday", ...]},     # optional, none = once
        "what": [{"group": {...}, "actions": [{target, action}]}]  # or "recall": {scene}
    }
The Hue schedule format has no calendar date: without recurrence_days it runs once at the
next occurrence of the start time.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from typing import Any

from hue_v2 import v2

_UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")

SCHEDULE_SCRIPT_ID = "7238c707-8693-4f19-9095-ccdc1444d228"
# The Hue app only shows schedules whose "what" recalls a scene. Like the app, we create a
# scene per schedule ("Bright" image) and mark it via metadata.appdata so it can be cleaned up.
SCENE_APPDATA = "hue-mcp"
BRIGHT_IMAGE = {"rid": "732ff1d9-76a7-4630-aad0-c8acc499bb0b", "rtype": "public_image"}

DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
_DAY_ALIASES: dict[str, list[str]] = {
    "daily": DAYS, "everyday": DAYS, "täglich": DAYS, "taeglich": DAYS,
    "weekdays": DAYS[:5], "werktags": DAYS[:5], "weekend": DAYS[5:], "wochenende": DAYS[5:],
}
_DAY_NAMES: dict[str, str] = {}
for _full, _en3, _de2, _de_full in zip(
    DAYS,
    ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
    ["mo", "di", "mi", "do", "fr", "sa", "so"],
    ["montag", "dienstag", "mittwoch", "donnerstag", "freitag", "samstag", "sonntag"],
    strict=True,
):
    for _alias in (_full, _en3, _de2, _de_full):
        _DAY_NAMES[_alias] = _full


def normalize_days(days: list[str] | None) -> list[str]:
    """Accept English/German day names, 3-letter (mon) / 2-letter (mo) forms and group aliases."""
    out: set[str] = set()
    for d in days or []:
        key = d.strip().lower().rstrip(".")
        if key in _DAY_ALIASES:
            out.update(_DAY_ALIASES[key])
        elif key in _DAY_NAMES:
            out.add(_DAY_NAMES[key])
        else:
            raise ValueError(f"Unknown day '{d}' (use monday..sunday, weekdays, weekend or daily)")
    return [d for d in DAYS if d in out]


def _time_point(hhmm: str) -> dict[str, Any]:
    h, m = (int(x) for x in hhmm.strip().split(":")[:2])
    if not (0 <= h <= 23 and 0 <= m <= 59):
        raise ValueError(f"Invalid time '{hhmm}', expected HH:MM")
    return {"type": "time", "time": {"hour": h, "minute": m}}


def _fmt_tp(tp: dict[str, Any] | None) -> str | None:
    if not isinstance(tp, dict):
        return None
    if tp.get("type") == "time":
        t = tp.get("time", {})
        return f"{t.get('hour', 0):02d}:{t.get('minute', 0):02d}"
    off = (tp.get("offset") or {}).get("minutes", 0)
    return f"{tp.get('type')}{off:+d}min" if off else str(tp.get("type"))


class Home:
    """Snapshot of rooms, zones and lights with their v2 IDs."""

    def __init__(self, resources: list[dict[str, Any]] | None = None) -> None:
        """Read rooms, zones, lights and scenes from the bridge, or from an existing resource list."""

        def get(rtype: str) -> list[dict[str, Any]]:
            if resources is None:
                return list(v2("GET", rtype)["data"])
            return [r for r in resources if r.get("type") == rtype]

        self.home_id = get("bridge_home")[0]["id"]
        lights = get("light")
        self.light_names = {lt["id"]: lt["metadata"]["name"] for lt in lights}
        light_by_device = {lt["owner"]["rid"]: lt["id"] for lt in lights}
        self.groups: dict[str, dict[str, Any]] = {}
        for rtype in ("room", "zone"):
            for g in get(rtype):
                ids = []
                for c in g.get("children", []):
                    if c["rtype"] == "light":
                        ids.append(c["rid"])
                    elif c["rtype"] == "device" and c["rid"] in light_by_device:
                        ids.append(light_by_device[c["rid"]])
                self.groups[g["id"]] = {"name": g["metadata"]["name"], "rtype": rtype, "lights": ids}
        self.scenes = {s["id"]: s for s in get("scene")}

    def name_of(self, rid: str) -> str:
        if rid == self.home_id:
            return "All lights"
        if rid in self.groups:
            return self.groups[rid]["name"]
        if rid in self.scenes:
            return self.scenes[rid]["metadata"]["name"]
        return self.light_names.get(rid, rid)

    def resolve_target(self, target: str) -> tuple[dict[str, str], list[str]]:
        t = target.strip()
        if t.lower() in ("all", "alle", "alle lichter", "home", "zuhause", "") or t == self.home_id:
            return {"rid": self.home_id, "rtype": "bridge_home"}, list(self.light_names)
        for gid, g in self.groups.items():
            if t == gid or t.lower() == g["name"].lower():
                return {"rid": gid, "rtype": g["rtype"]}, g["lights"]
        names = ", ".join(g["name"] for g in self.groups.values())
        raise ValueError(f"Room/zone '{target}' not found. Available: all, {names}")

    def resolve_scene(self, scene: str, group: dict[str, str]) -> str:
        for sid, s in self.scenes.items():
            if scene in (sid, s["metadata"]["name"]) or scene.lower() == s["metadata"]["name"].lower():
                return sid
        raise ValueError(f"Scene '{scene}' not found")


def create_schedule_scene(
    group: dict[str, str], light_ids: list[str], brightness: float, kelvin: int, name: str = "Bright"
) -> str:
    """Create a scene for a schedule, the same way the Hue app does."""
    action: dict[str, Any] = {
        "on": {"on": True},
        "dimming": {"brightness": max(1.0, min(100.0, float(brightness)))},
        "color_temperature": {"mirek": max(153, min(500, round(1_000_000 / kelvin)))},
    }
    body = {
        "type": "scene",
        "metadata": {"name": name[:32], "image": BRIGHT_IMAGE, "appdata": SCENE_APPDATA},
        "group": group,
        "actions": [{"target": {"rid": lid, "rtype": "light"}, "action": dict(action)} for lid in light_ids],
    }
    return str(v2("POST", "scene", body)["data"][0]["rid"])


def build_schedule(
    home: Home,
    name: str,
    start_time: str,
    target: str = "all",
    end_time: str | None = None,
    days: list[str] | None = None,
    action: str = "on",
    brightness_percent: float | None = None,
    color_temperature: int | None = None,
    scene: str | None = None,
    randomize_minutes: int | None = None,
    enabled: bool = True,
    *,
    make_scene: Callable[..., str] | None = None,
) -> dict[str, Any]:
    """Build a behavior_instance payload; make_scene creates the scene (default: on the bridge)."""
    group, light_ids = home.resolve_target(target)
    if not light_ids and action != "scene":
        raise ValueError("The target contains no lights")

    if action == "scene":
        if not scene:
            raise ValueError("action='scene' requires the scene parameter")
        what = [{"group": group, "recall": {"rid": home.resolve_scene(scene, group), "rtype": "scene"}}]
    elif action == "on":
        scene_id = (make_scene or create_schedule_scene)(
            group, light_ids,
            brightness_percent if brightness_percent is not None else 100,
            color_temperature or 2700,
        )
        what = [{"group": group, "recall": {"rid": scene_id, "rtype": "scene"}}]
    elif action == "off":
        # Note: the Hue app may not display "off"-only schedules created like this.
        act: dict[str, Any] = {"on": {"on": False}}
        what = [{
            "group": group,
            "actions": [{"target": {"rid": lid, "rtype": "light"}, "action": dict(act)} for lid in light_ids],
        }]
    else:
        raise ValueError("action must be 'on', 'off' or 'scene'")

    when: dict[str, Any] = {"start_at": {"time_point": _time_point(start_time)}}
    if end_time:
        if end_time.strip() == start_time.strip():
            raise ValueError("end_time must differ from start_time")
        when["end_at"] = {"time_point": _time_point(end_time)}
    if randomize_minutes:
        when["randomization"] = {"minutes": int(randomize_minutes)}
    norm_days = normalize_days(days)
    if norm_days:
        when["recurrence_days"] = norm_days

    return {
        "type": "behavior_instance",
        "script_id": SCHEDULE_SCRIPT_ID,
        "enabled": enabled,
        "metadata": {"name": (name or "Schedule")[:32]},
        "configuration": {"where": [{"group": group}], "when_extended": when, "what": what},
    }


def summarize(inst: dict[str, Any], home: Home, script_names: dict[str, str]) -> dict[str, Any]:
    cfg = inst.get("configuration") or {}
    when = cfg.get("when_extended") or cfg.get("when") or {}
    start = (when.get("start_at") or {}).get("time_point") or when.get("time_point")
    end = (when.get("end_at") or {}).get("time_point")
    where = [home.name_of((w.get("group") or {}).get("rid", "")) for w in cfg.get("where", []) if isinstance(w, dict)]
    what = []
    for w in cfg.get("what", []) if isinstance(cfg.get("what"), list) else []:
        if "recall" in w:
            what.append("scene " + home.name_of(w["recall"].get("rid", "")))
        for a in w.get("actions", []):
            act = a.get("action", {})
            s = "on" if (act.get("on") or {}).get("on") else "off"
            if "dimming" in act:
                s += f" {act['dimming'].get('brightness')}%"
            what.append(f"{home.name_of(a['target']['rid'])}: {s}")
    out: dict[str, Any] = {
        "id": inst["id"],
        "name": (inst.get("metadata") or {}).get("name"),
        "type": script_names.get(inst.get("script_id", ""), inst.get("script_id")),
        "enabled": inst.get("enabled"),
        "status": inst.get("status"),
    }
    if start:
        out.update({
            "start": _fmt_tp(start),
            "end": _fmt_tp(end),
            "days": when.get("recurrence_days") or "once",
            "where": where,
            "what": what,
        })
    elif cfg:
        out["details"] = "managed by the Hue app; details are not exposed by the API"
    if inst.get("last_error"):
        out["last_error"] = inst["last_error"]
    return out


def list_automations() -> list[dict[str, Any]]:
    home = Home()
    scripts = {s["id"]: (s.get("metadata") or {}).get("name", "") for s in v2("GET", "behavior_script")["data"]}
    return [summarize(i, home, scripts) for i in v2("GET", "behavior_instance")["data"]]


def _our_scene_ids(inst: dict[str, Any]) -> list[str]:
    return [w["recall"]["rid"] for w in (inst.get("configuration") or {}).get("what", [])
            if isinstance(w, dict) and isinstance(w.get("recall"), dict)]


def _delete_scene_if_ours(scene_id: str) -> None:
    try:
        sc = v2("GET", f"scene/{scene_id}")["data"][0]
        if (sc.get("metadata") or {}).get("appdata") == SCENE_APPDATA:
            v2("DELETE", f"scene/{scene_id}")
    except Exception:
        pass


def create_schedule(**kwargs: Any) -> dict[str, Any]:
    home = Home()
    payload = build_schedule(home, **kwargs)
    try:
        res = v2("POST", "behavior_instance", payload)
    except Exception:
        for sid in _our_scene_ids(payload):
            _delete_scene_if_ours(sid)
        raise
    rid = res["data"][0]["rid"]
    inst = v2("GET", f"behavior_instance/{rid}")["data"][0]
    return summarize(inst, Home(), {SCHEDULE_SCRIPT_ID: "Schedule"})


_SETTING_KEYS = ("name", "start_time", "end_time", "days", "target", "action",
                 "brightness_percent", "color_temperature", "scene", "randomize_minutes")


def schedule_settings(inst: dict[str, Any], home: Home) -> dict[str, Any] | None:
    """Read a lighting schedule back into build_schedule() arguments; None if it cannot be edited.

    Schedules recalling a scene this tool created are reported as action 'on' with that scene's
    brightness and color temperature; other recalled scenes as action 'scene'.
    """
    if inst.get("script_id") != SCHEDULE_SCRIPT_ID:
        return None
    cfg = inst.get("configuration") or {}
    when = cfg.get("when_extended") or {}
    start = (when.get("start_at") or {}).get("time_point") or {}
    end = (when.get("end_at") or {}).get("time_point")
    if start.get("type") != "time" or (end is not None and end.get("type") != "time"):
        return None  # sunrise/sunset based: not supported here
    where = [w.get("group") or {} for w in cfg.get("where", []) if isinstance(w, dict)]
    what = [w for w in cfg.get("what", []) if isinstance(w, dict)] if isinstance(cfg.get("what"), list) else []
    if len(where) != 1 or len(what) != 1:
        return None
    group = where[0]
    target = "all" if group.get("rtype") == "bridge_home" else group.get("rid", "")
    if target != "all" and target not in home.groups:
        return None
    out: dict[str, Any] = {
        "name": (inst.get("metadata") or {}).get("name") or "Schedule",
        "start_time": _fmt_tp(start),
        "end_time": _fmt_tp(end),
        "days": list(when.get("recurrence_days") or []),
        "target": target,
        "action": "on",
        "brightness_percent": None,
        "color_temperature": None,
        "scene": None,
        "randomize_minutes": int((when.get("randomization") or {}).get("minutes") or 0),
    }
    recall = what[0].get("recall")
    if isinstance(recall, dict):
        scene = home.scenes.get(recall.get("rid", ""))
        if scene is None:
            return None
        if (scene.get("metadata") or {}).get("appdata") == SCENE_APPDATA:
            act = next((a.get("action") or {} for a in scene.get("actions", [])), {})
            mirek = (act.get("color_temperature") or {}).get("mirek")
            kelvin = round(1_000_000 / mirek / 100) * 100 if mirek else 2700
            out["brightness_percent"] = float((act.get("dimming") or {}).get("brightness") or 100)
            out["color_temperature"] = max(2000, min(6500, kelvin))
        else:
            out["action"] = "scene"
            out["scene"] = scene["id"]
        return out
    actions = what[0].get("actions") or []
    if actions and all(not ((a.get("action") or {}).get("on") or {}).get("on", True) for a in actions):
        out["action"] = "off"
        return out
    return None


def merge_settings(current: dict[str, Any], changes: dict[str, Any]) -> dict[str, Any]:
    """Apply partial changes: None keeps a value, end_time '' removes the end, days [] means once."""
    unknown = set(changes) - set(_SETTING_KEYS)
    if unknown:
        raise ValueError(f"Unknown schedule field(s): {', '.join(sorted(unknown))}")
    given = {k: v for k, v in changes.items() if v is not None}
    merged = {**current, **given}
    if given.get("end_time") == "":
        merged["end_time"] = None
    if "action" not in given:
        if "scene" in given:
            merged["action"] = "scene"
        elif ("brightness_percent" in given or "color_temperature" in given) and current["action"] != "on":
            merged["action"] = "on"
    if merged["action"] == "on":
        merged["scene"] = None
    return merged


def build_update(
    inst: dict[str, Any],
    home: Home,
    changes: dict[str, Any],
    *,
    replace: bool = False,
    make_scene: Callable[..., str] | None = None,
) -> dict[str, Any]:
    """New metadata + configuration for an existing schedule.

    replace=False merges changes into the current settings (for the MCP tool); replace=True takes
    changes as the complete form (for the web app). The schedule's own scene is reused when the
    room, brightness and color temperature stay the same. Unknown configuration keys are kept.
    """
    current = schedule_settings(inst, home)
    if current is None:
        raise ValueError("Only lighting schedules with a fixed time can be edited; change this one in the Hue app")
    settings = {**current, **changes} if replace else merge_settings(current, changes)
    if replace and settings.get("action") == "on":
        settings["scene"] = None
    old_scenes = _our_scene_ids(inst)
    create = make_scene or create_schedule_scene

    def scene_for(group: dict[str, str], light_ids: list[str], brightness: float, kelvin: int, **kw: Any) -> str:
        same = (current["action"] == "on" and old_scenes
                and (group.get("rid") == home.home_id if current["target"] == "all" else group.get("rid") == current["target"])
                and float(brightness) == current["brightness_percent"]
                and int(kelvin) == current["color_temperature"])
        return old_scenes[0] if same else create(group, light_ids, brightness, kelvin, **kw)

    args = {k: settings[k] for k in _SETTING_KEYS}
    args["days"] = args["days"] or None
    args["randomize_minutes"] = args["randomize_minutes"] or None
    payload = build_schedule(home, **args, enabled=bool(inst.get("enabled", True)), make_scene=scene_for)

    old_cfg = inst.get("configuration") or {}
    old_when = {k: v for k, v in (old_cfg.get("when_extended") or {}).items()
                if k not in ("start_at", "end_at", "recurrence_days", "randomization")}
    new_cfg = {k: v for k, v in old_cfg.items() if k not in ("where", "what", "when_extended")}
    new_cfg.update(payload["configuration"])
    new_when = payload["configuration"]["when_extended"]
    old_days = (old_cfg.get("when_extended") or {}).get("recurrence_days")
    if old_days and set(old_days) == set(new_when.get("recurrence_days") or []):
        new_when["recurrence_days"] = old_days  # same days: keep the bridge's own order
    new_cfg["when_extended"] = {**old_when, **new_when}
    return {"metadata": {**(inst.get("metadata") or {}), "name": payload["metadata"]["name"]},
            "configuration": new_cfg}


def _checked_id(resource_id: str) -> str:
    """IDs go into the request path, so accept only UUIDs (no '/', '..' or query strings)."""
    rid = resource_id.strip().lower()
    if not _UUID_RE.fullmatch(rid):
        raise ValueError(f"Invalid ID '{resource_id}': expected a UUID from list_app_automations")
    return rid


def update_schedule(automation_id: str, *, replace: bool = False, **changes: Any) -> dict[str, Any]:
    """Edit a lighting schedule in place: same ID, so it stays the same entry in the Hue app."""
    automation_id = _checked_id(automation_id)
    inst = v2("GET", f"behavior_instance/{automation_id}")["data"][0]
    home = Home()
    body = build_update(inst, home, changes, replace=replace)
    new_scenes = set(_our_scene_ids(body))
    old_scenes = set(_our_scene_ids(inst))
    try:
        v2("PUT", f"behavior_instance/{automation_id}", body)
    except Exception:
        for sid in new_scenes - old_scenes:
            _delete_scene_if_ours(sid)
        raise
    for sid in old_scenes - new_scenes:
        _delete_scene_if_ours(sid)  # only scenes this tool created
    inst = v2("GET", f"behavior_instance/{automation_id}")["data"][0]
    return summarize(inst, Home(), {SCHEDULE_SCRIPT_ID: "Schedule"})


def set_enabled(automation_id: str, enabled: bool) -> Any:
    automation_id = _checked_id(automation_id)
    return v2("PUT", f"behavior_instance/{automation_id}", {"enabled": enabled})


def delete(automation_id: str) -> Any:
    automation_id = _checked_id(automation_id)
    inst = v2("GET", f"behavior_instance/{automation_id}")["data"][0]
    res = v2("DELETE", f"behavior_instance/{automation_id}")
    for sid in _our_scene_ids(inst):
        _delete_scene_if_ours(sid)  # only scenes this tool created
    return res
