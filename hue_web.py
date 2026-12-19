"""
Local web control panel for hue-mcp.

    uv run python hue_web.py           # http://localhost:8765, uses the Hue Cloud login in ~/.hue-mcp
    uv run python hue_web.py --demo    # sample home with made-up data, no Hue account needed

The server listens on 127.0.0.1 only. The browser never receives the client
secret, the OAuth tokens or the bridge application key. Every request that
changes something must come from the page itself (Host, Origin and a per-run
token are checked), so other websites cannot switch your lights.
Only the standard library is used.
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import re
import secrets
import sys
import threading
import time
import traceback
import urllib.parse
import uuid
import webbrowser
from collections import defaultdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import hue_app_automations as automations
import hue_remote
from hue_v2 import v2

WEB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")
STATIC_FILES = {
    "/app.css": "text/css; charset=utf-8",
    "/app.js": "text/javascript; charset=utf-8",
    "/icon.svg": "image/svg+xml",
    "/theme.js": "text/javascript; charset=utf-8",
    **{f"/locales/{code}.js": "text/javascript; charset=utf-8" for code in ("en", "de", "es", "fr", "pt", "it", "zh", "ja", "ru", "ar")},
}
SECURITY_HEADERS = {
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
        "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    ),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "no-store",
}
UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
TIME_RE = re.compile(r"([01]\d|2[0-3]):[0-5]\d")
CREDENTIAL_RE = re.compile(r"[\x21-\x7e]{1,200}")  # printable ASCII without spaces
LOGIN_TTL = 600
MAX_BODY = 64 * 1024


class BadRequest(ValueError):
    """The request is invalid. The page shows its translation of `code` (English message as fallback)."""

    def __init__(self, code: str, message: str, **params: Any) -> None:
        super().__init__(message)
        self.code = code
        self.params = params


class NotFound(LookupError):
    pass


# --- input validation ------------------------------------------------------------

def _uuid(value: Any) -> str:
    if not isinstance(value, str) or not UUID_RE.fullmatch(value):
        raise BadRequest("invalid_id", "Invalid ID.")
    return value


def _number(body: dict[str, Any], key: str, lo: float, hi: float) -> float:
    value = body.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not lo <= value <= hi:
        raise BadRequest("number_range", f"'{key}' must be a number between {lo:g} and {hi:g}.", key=key, lo=f"{lo:g}", hi=f"{hi:g}")
    return float(value)


def light_state_body(body: dict[str, Any], *, group: bool) -> dict[str, Any]:
    """Translate a UI request into a CLIP v2 light / grouped_light body."""
    out: dict[str, Any] = {}
    if "on" in body:
        if not isinstance(body["on"], bool):
            raise BadRequest("on_bool", "'on' must be true or false.")
        out["on"] = {"on": body["on"]}
    if "brightness" in body:
        out["dimming"] = {"brightness": round(_number(body, "brightness", 1, 100), 1)}
    if not group and "mirek" in body:
        out["color_temperature"] = {"mirek": int(_number(body, "mirek", 153, 500))}
    if not group and "xy" in body:
        xy = body["xy"]
        if not isinstance(xy, dict):
            raise BadRequest("xy_format", "'xy' must contain {x, y}.")
        out["color"] = {"xy": {"x": round(_number(xy, "x", 0, 1), 4), "y": round(_number(xy, "y", 0, 1), 4)}}
    if not out:
        raise BadRequest("no_change", "No change given.")
    if "on" not in out and any(k in out for k in ("dimming", "color_temperature", "color")):
        out["on"] = {"on": True}  # changing the light turns it on, like the Hue app
    return out


def schedule_args(body: dict[str, Any]) -> dict[str, Any]:
    """Validate the 'new lighting schedule' form."""
    name = body.get("name")
    if not isinstance(name, str) or not name.strip() or len(name.strip()) > 32:
        raise BadRequest("name_length", "Enter a name with at most 32 characters.")
    if any(ord(c) < 32 for c in name):
        raise BadRequest("name_chars", "The name contains invalid characters.")
    start = body.get("start_time")
    if not isinstance(start, str) or not TIME_RE.fullmatch(start):
        raise BadRequest("start_time", "Enter a start time as HH:MM.")
    end = body.get("end_time") or None
    if end is not None and (not isinstance(end, str) or not TIME_RE.fullmatch(end)):
        raise BadRequest("end_time", "Enter the end time as HH:MM.")
    days = body.get("days") or []
    if not isinstance(days, list) or any(d not in automations.DAYS for d in days):
        raise BadRequest("days", "Invalid weekdays.")
    target = body.get("target") or "all"
    if target != "all":
        target = _uuid(target)
    action = body.get("action") or "on"
    args: dict[str, Any] = {
        "name": name.strip(),
        "start_time": start,
        "end_time": end,
        "days": [d for d in automations.DAYS if d in days] or None,
        "target": target,
        "enabled": True,
    }
    if action == "on":
        args["action"] = "on"
        args["brightness_percent"] = _number(body, "brightness", 1, 100) if "brightness" in body else 100
        args["color_temperature"] = int(_number(body, "kelvin", 2000, 6500)) if "kelvin" in body else 2700
    elif action == "scene":
        args["action"] = "scene"
        args["scene"] = _uuid(body.get("scene"))
    else:
        raise BadRequest("light_mode", "Choose white light or a scene.")
    randomize = body.get("randomize_minutes") or 0
    if isinstance(randomize, bool) or not isinstance(randomize, int) or not 0 <= randomize <= 120:
        raise BadRequest("randomize", "The random window must be between 0 and 120 minutes.")
    args["randomize_minutes"] = randomize or None
    return args


# --- view model --------------------------------------------------------------------

def _scene_colors(scene: dict[str, Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    palette = scene.get("palette") or {}
    for c in palette.get("color", []):
        xy = (c.get("color") or {}).get("xy")
        if xy:
            out.append({"xy": xy})
    for c in palette.get("color_temperature", []):
        mirek = (c.get("color_temperature") or {}).get("mirek")
        if mirek:
            out.append({"mirek": mirek})
    if not out:
        for a in scene.get("actions", []):
            act = a.get("action") or {}
            if (act.get("color") or {}).get("xy"):
                out.append({"xy": act["color"]["xy"]})
            elif (act.get("color_temperature") or {}).get("mirek"):
                out.append({"mirek": act["color_temperature"]["mirek"]})
    return out[:5]


def _bridge_name(name: str | None) -> str | None:
    """The bridge's own name, or None while it still has the factory name.

    The name shown in the Hue app for a home lives in the Hue account and is not exposed by the
    bridge, so "Hue Bridge" would only be misleading.
    """
    name = (name or "").strip()
    return None if not name or name.lower() == "hue bridge" else name


def _scene_actions(scene: dict[str, Any]) -> list[dict[str, Any]]:
    """What the scene does to each light, so the page can preview it before recalling."""
    out: list[dict[str, Any]] = []
    for a in scene.get("actions", []):
        target = a.get("target") or {}
        if target.get("rtype") != "light":
            continue
        act = a.get("action") or {}
        item: dict[str, Any] = {"light": target.get("rid"), "on": bool((act.get("on") or {}).get("on", True))}
        if "brightness" in (act.get("dimming") or {}):
            item["brightness"] = round(float(act["dimming"]["brightness"]), 1)
        if (act.get("color_temperature") or {}).get("mirek"):
            item["mirek"] = act["color_temperature"]["mirek"]
        elif (act.get("color") or {}).get("xy"):
            item["xy"] = act["color"]["xy"]
        out.append(item)
    return out


def build_model(resources: list[dict[str, Any]], bridge_config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Turn the bridge's CLIP v2 resources into what the page shows. Contains no secrets."""
    by_type: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in resources:
        by_type[r.get("type", "")].append(r)
    index = {r["id"]: r for r in resources if "id" in r}

    connectivity = {}
    for zc in by_type["zigbee_connectivity"]:
        connectivity[(zc.get("owner") or {}).get("rid")] = zc.get("status")

    lights: dict[str, dict[str, Any]] = {}
    light_by_device: dict[str, str] = {}
    for lt in by_type["light"]:
        device = (lt.get("owner") or {}).get("rid", "")
        light_by_device[device] = lt["id"]
        ct = lt.get("color_temperature") or {}
        schema = ct.get("mirek_schema") or {}
        color = lt.get("color") or {}
        status = connectivity.get(device)
        lights[lt["id"]] = {
            "id": lt["id"],
            "name": (lt.get("metadata") or {}).get("name", "Licht"),
            "archetype": (lt.get("metadata") or {}).get("archetype"),
            "on": bool((lt.get("on") or {}).get("on")),
            "dimmable": "dimming" in lt,
            "brightness": round(float((lt.get("dimming") or {}).get("brightness", 100)), 1),
            "mirek": ct.get("mirek") if ct.get("mirek_valid") else None,
            "ct": {
                "min": max(153, int(schema.get("mirek_minimum", 153))),
                "max": min(500, int(schema.get("mirek_maximum", 500))),
            } if ct else None,
            "xy": color.get("xy") if color else None,
            "has_color": bool(color),
            "reachable": status in (None, "connected"),
        }

    def members(group: dict[str, Any]) -> list[str]:
        ids: list[str] = []
        for child in group.get("children", []):
            if child.get("rtype") == "light" and child.get("rid") in lights:
                ids.append(child["rid"])
            elif child.get("rtype") == "device" and child.get("rid") in light_by_device:
                ids.append(light_by_device[child["rid"]])
        return ids

    def grouped_state(group: dict[str, Any]) -> tuple[str | None, bool, float]:
        gid = next((s["rid"] for s in group.get("services", []) if s.get("rtype") == "grouped_light"), None)
        g = index.get(gid or "", {})
        return gid, bool((g.get("on") or {}).get("on")), float((g.get("dimming") or {}).get("brightness", 0))

    scenes = []
    for s in by_type["scene"]:
        status = (s.get("status") or {}).get("active", "inactive")
        scenes.append({
            "id": s["id"],
            "name": (s.get("metadata") or {}).get("name", "Szene"),
            "group": (s.get("group") or {}).get("rid"),
            "active": status not in ("inactive", None),
            "colors": _scene_colors(s),
            "actions": _scene_actions(s),
            "schedule_scene": (s.get("metadata") or {}).get("appdata") == automations.SCENE_APPDATA,
        })
    scenes.sort(key=lambda s: s["name"].lower())

    groups = []
    for rtype in ("room", "zone"):
        for g in by_type[rtype]:
            gid, on, brightness = grouped_state(g)
            groups.append({
                "id": g["id"],
                "type": rtype,
                "name": (g.get("metadata") or {}).get("name", "Raum"),
                "archetype": (g.get("metadata") or {}).get("archetype"),
                "grouped_light": gid,
                "on": on,
                "brightness": round(brightness, 1),
                "lights": members(g),
                "scenes": [s["id"] for s in scenes if s["group"] == g["id"]],
            })
    groups.sort(key=lambda g: (g["type"] != "room", g["name"].lower()))

    home: dict[str, Any] = {"id": None, "grouped_light": None, "on": False, "brightness": 0, "scenes": []}
    if by_type["bridge_home"]:
        bh = by_type["bridge_home"][0]
        gid, on, brightness = grouped_state(bh)
        home = {
            "id": bh["id"],
            "grouped_light": gid,
            "on": on,
            "brightness": round(brightness, 1),
            "scenes": [s["id"] for s in scenes if s["group"] == bh["id"]],
        }

    autos: list[dict[str, Any]] = []
    if by_type["bridge_home"]:
        names = {s["id"]: (s.get("metadata") or {}).get("name", "") for s in by_type["behavior_script"]}
        home_index = automations.Home(resources)
        for inst in by_type["behavior_instance"]:
            summary = automations.summarize(inst, home_index, names)
            summary["schedule"] = inst.get("script_id") == automations.SCHEDULE_SCRIPT_ID and "start" in summary
            randomization = (((inst.get("configuration") or {}).get("when_extended") or {}).get("randomization") or {})
            summary["randomize_minutes"] = randomization.get("minutes")
            settings = automations.schedule_settings(inst, home_index) if summary["schedule"] else None
            summary["edit"] = None
            if settings and settings["action"] in ("on", "scene"):
                summary["edit"] = {
                    "name": settings["name"], "start_time": settings["start_time"], "end_time": settings["end_time"],
                    "days": settings["days"], "target": settings["target"], "action": settings["action"],
                    "brightness": settings["brightness_percent"], "kelvin": settings["color_temperature"],
                    "scene": settings["scene"], "randomize_minutes": settings["randomize_minutes"],
                }
            autos.append(summary)
    autos.sort(key=lambda a: (a.get("start") or "99", (a.get("name") or "").lower()))

    bridge: dict[str, Any] = {}
    if by_type["bridge"]:
        b = by_type["bridge"][0]
        device = index.get((b.get("owner") or {}).get("rid", ""), {})
        product = device.get("product_data") or {}
        cfg = bridge_config or {}
        bridge = {
            "name": _bridge_name(cfg.get("name") or (device.get("metadata") or {}).get("name")),
            "product": product.get("product_name"),
            "model": product.get("model_id"),
            "software": product.get("software_version"),
            "api_version": cfg.get("apiversion"),
            "zigbee_channel": cfg.get("zigbeechannel"),
            "bridge_id": b.get("bridge_id"),
            "time_zone": (b.get("time_zone") or {}).get("time_zone"),
        }

    return {
        "home": home,
        "groups": groups,
        "lights": list(lights.values()),
        "scenes": scenes,
        "automations": autos,
        "bridge": bridge,
    }


# --- backends ---------------------------------------------------------------------

class CloudBackend:
    """Talks to the real bridge through the Hue Remote API, like the MCP server."""

    mode = "cloud"

    def __init__(self) -> None:
        self._config: dict[str, Any] = {}
        self._config_at = 0.0

    def ready(self) -> bool:
        return hue_remote.remote_configured()

    def resources(self) -> list[dict[str, Any]]:
        return list(v2("GET", "")["data"])

    def bridge_config(self) -> dict[str, Any]:
        if time.time() - self._config_at > 300:
            try:
                user = hue_remote._read_json(hue_remote.TOKEN_FILE)["username"]
                cfg = hue_remote.remote_call("GET", f"/api/{user}/config")
                self._config = {k: cfg.get(k) for k in ("name", "apiversion", "zigbeechannel")}
                self._config_at = time.time()
            except Exception:  # the page still works without these extras
                pass
        return dict(self._config)

    def put(self, rtype: str, rid: str, body: dict[str, Any]) -> Any:
        return v2("PUT", f"{rtype}/{rid}", body)

    def create_schedule(self, **kwargs: Any) -> dict[str, Any]:
        return automations.create_schedule(**kwargs)

    def update_schedule(self, automation_id: str, **kwargs: Any) -> dict[str, Any]:
        return automations.update_schedule(automation_id, replace=True, **kwargs)

    def set_automation_enabled(self, automation_id: str, enabled: bool) -> Any:
        return automations.set_enabled(automation_id, enabled)

    def delete_automation(self, automation_id: str) -> Any:
        return automations.delete(automation_id)

    def access_status(self) -> dict[str, Any]:
        return hue_remote.access_status()

    def save_app(self, client_id: str, client_secret: str | None) -> None:
        hue_remote.save_app(client_id, client_secret)

    def authorize_url(self, state: str) -> str:
        return hue_remote.authorize_url(state)

    def finish_login(self, code: str) -> None:
        hue_remote.finish_login(code)
        self._config_at = 0.0

    def disconnect(self) -> None:
        hue_remote.disconnect()


def _demo_id(name: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "hue-mcp-demo/" + name))


DEMO_SIZES = ("small", "large", "empty")


def demo_resources(size: str = "small") -> list[dict[str, Any]]:
    """A made-up home for --demo and the tests.

    small: a typical flat. large: many rooms, lights, on/off plugs, scenes and schedules, to see
    how the layout copes. empty: a freshly paired bridge with nothing set up yet.
    """
    res: list[dict[str, Any]] = []

    def light(key: str, name: str, archetype: str, on: bool, brightness: float, *,
              mirek: int | None = None, xy: dict[str, float] | None = None,
              color: bool = True, ct: bool = True, connected: bool = True, dim: bool = True) -> str:
        device, lid, zc = _demo_id("device/" + key), _demo_id("light/" + key), _demo_id("zigbee/" + key)
        lt: dict[str, Any] = {
            "id": lid, "type": "light", "owner": {"rid": device, "rtype": "device"},
            "metadata": {"name": name, "archetype": archetype},
            "on": {"on": on},
        }
        if not dim:  # a smart plug: on/off only
            color = ct = False
        else:
            lt["dimming"] = {"brightness": brightness, "min_dim_level": 0.2}
        if ct:
            lt["color_temperature"] = {
                "mirek": mirek or 366, "mirek_valid": xy is None,
                "mirek_schema": {"mirek_minimum": 153, "mirek_maximum": 500},
            }
        if color:
            lt["color"] = {"xy": xy or {"x": 0.4578, "y": 0.41}, "gamut_type": "C"}
        res.append(lt)
        res.append({
            "id": device, "type": "device", "metadata": {"name": name, "archetype": archetype},
            "product_data": {"product_name": "Hue smart plug" if not dim else "Hue light", "model_id": "DEMO"},
            "services": [{"rid": lid, "rtype": "light"}, {"rid": zc, "rtype": "zigbee_connectivity"}],
        })
        res.append({
            "id": zc, "type": "zigbee_connectivity", "owner": {"rid": device, "rtype": "device"},
            "status": "connected" if connected else "connectivity_issue",
        })
        return lid

    def group(rtype: str, key: str, name: str, archetype: str, children: list[dict[str, str]]) -> str:
        gid, glid = _demo_id(f"{rtype}/{key}"), _demo_id(f"grouped_light/{key}")
        res.append({
            "id": gid, "type": rtype, "metadata": {"name": name, "archetype": archetype},
            "children": children, "services": [{"rid": glid, "rtype": "grouped_light"}],
        })
        res.append({"id": glid, "type": "grouped_light", "owner": {"rid": gid, "rtype": rtype},
                    "on": {"on": False}, "dimming": {"brightness": 0}})
        return gid

    def dev(key: str) -> dict[str, str]:
        return {"rid": _demo_id("device/" + key), "rtype": "device"}

    def scene(key: str, name: str, group_id: str, rtype: str, actions: list[tuple[str, dict[str, Any]]],
              *, appdata: str | None = None) -> str:
        sid = _demo_id("scene/" + key)
        palette: dict[str, list[Any]] = {"color": [], "color_temperature": []}
        for _, act in actions:
            if "color" in act:
                palette["color"].append({"color": act["color"], "dimming": act.get("dimming", {})})
            elif "color_temperature" in act:
                palette["color_temperature"].append(
                    {"color_temperature": act["color_temperature"], "dimming": act.get("dimming", {})})
        metadata: dict[str, Any] = {"name": name}
        if appdata:
            metadata["appdata"] = appdata
        res.append({
            "id": sid, "type": "scene", "metadata": metadata, "group": {"rid": group_id, "rtype": rtype},
            "actions": [{"target": {"rid": lid, "rtype": "light"}, "action": {"on": {"on": True}, **act}}
                        for lid, act in actions],
            "palette": palette, "status": {"active": "inactive"},
        })
        return sid

    def bridge() -> None:
        bridge_device = _demo_id("device/bridge")
        res.append({"id": bridge_device, "type": "device", "metadata": {"name": "Hue Bridge", "archetype": "bridge_v3"},
                    "product_data": {"product_name": "Hue Bridge", "model_id": "BSB003",
                                     "software_version": "6.7.2071656000"},
                    "services": [{"rid": _demo_id("bridge"), "rtype": "bridge"}]})
        res.append({"id": _demo_id("bridge"), "type": "bridge", "owner": {"rid": bridge_device, "rtype": "device"},
                    "bridge_id": "001788fffe0d3m0", "time_zone": {"time_zone": "Europe/Berlin"}})

    def home(rooms: list[str]) -> str:
        home_id, home_gl = _demo_id("bridge_home"), _demo_id("grouped_light/home")
        res.append({"id": home_id, "type": "bridge_home",
                    "children": [{"rid": g, "rtype": "room"} for g in rooms],
                    "services": [{"rid": home_gl, "rtype": "grouped_light"}]})
        res.append({"id": home_gl, "type": "grouped_light", "owner": {"rid": home_id, "rtype": "bridge_home"},
                    "on": {"on": False}, "dimming": {"brightness": 0}})
        return home_id

    if size == "empty":
        home([])
        res.append({"id": automations.SCHEDULE_SCRIPT_ID, "type": "behavior_script", "metadata": {"name": "Schedule"}})
        bridge()
        _sync_demo_groups(res)
        return res

    floor = light("floor", "Floor lamp", "floor_shade", True, 72, xy={"x": 0.5267, "y": 0.4133})
    ceiling = light("ceiling", "Ceiling light", "ceiling_round", True, 60, mirek=370, color=False)
    reading = light("reading", "Reading light", "table_shade", False, 40, xy={"x": 0.2151, "y": 0.1172})
    counter = light("counter", "Worktop", "under_cabinet", True, 100, color=False, ct=False)
    left = light("left", "Bedside left", "table_round", False, 30, xy={"x": 0.6, "y": 0.32})
    right = light("right", "Bedside right", "table_round", False, 30, xy={"x": 0.6, "y": 0.32})
    desk = light("desk", "Desk lamp", "desk_lamp", True, 85, mirek=233, color=False, connected=False)

    living = group("room", "living", "Living room", "living_room", [dev("floor"), dev("ceiling"), dev("reading")])
    kitchen = group("room", "kitchen", "Kitchen", "kitchen", [dev("counter")])
    bedroom = group("room", "bedroom", "Bedroom", "bedroom", [dev("left"), dev("right")])
    office = group("room", "office", "Study under the roof with a view of the courtyard", "office", [dev("desk")])
    group("zone", "ground", "Ground floor", "downstairs", [
        {"rid": floor, "rtype": "light"}, {"rid": ceiling, "rtype": "light"}, {"rid": counter, "rtype": "light"},
    ])

    rooms = [living, kitchen, bedroom, office]
    extra_lights: list[str] = []
    if size == "large":
        # More rooms, more lights and the on/off plugs many homes have.
        plugs = [
            ("plug-tree", "Christmas tree", "living"), ("plug-tv", "TV backlight", "living"),
            ("plug-speaker", "Speaker", "living"), ("plug-coffee", "Coffee machine", "kitchen"),
            ("plug-kettle", "Kettle", "kitchen"), ("plug-radio", "Kitchen radio", "kitchen"),
            ("plug-fan", "Fan", "guest"), ("plug-heater", "Space heater", "guest"),
            ("plug-dehum", "Dehumidifier", "basement"), ("plug-freezer", "Freezer light", "basement"),
            ("plug-pump", "Garden fountain pump", "garden"), ("plug-string", "String lights", "garden"),
            ("plug-xmas", "Outdoor Christmas lights with a long name", "garden"),
            ("plug-printer", "3D printer", "office2"),
        ]
        by_room: dict[str, list[dict[str, str]]] = {}
        for i, (key, name, room) in enumerate(plugs):
            extra_lights.append(light(key, name, "plug", i % 3 == 0, 100, dim=False, connected=key != "plug-freezer"))
            by_room.setdefault(room, []).append(dev(key))
        more = [
            ("hall1", "Hallway spot 1", "hallway", True, 40, {"mirek": 400, "color": False}),
            ("hall2", "Hallway spot 2", "hallway", True, 40, {"mirek": 400, "color": False}),
            ("hall3", "Hallway spot 3", "hallway", False, 40, {"mirek": 400, "color": False}),
            ("strip", "Desk light strip", "office2", True, 55, {"xy": {"x": 0.17, "y": 0.7}}),
            ("spot1", "Office spot", "office2", True, 90, {"mirek": 250, "color": False}),
            ("kid1", "Night light", "kids", True, 8, {"xy": {"x": 0.3, "y": 0.15}}),
            ("kid2", "Ceiling", "kids", False, 70, {"mirek": 330, "color": False}),
            ("out1", "Path light 1", "garden", True, 100, {"mirek": 370, "color": False}),
            ("out2", "Path light 2", "garden", True, 100, {"mirek": 370, "color": False}),
            ("out3", "Wall lantern", "garden", False, 80, {"mirek": 450, "color": False}),
            ("out4", "Terrace", "garden", True, 65, {"xy": {"x": 0.55, "y": 0.4}}),
        ]
        for key, name, room, on, bri, kw in more:
            extra_lights.append(light(key, name, "sultan_bulb", on, bri, **kw))
            by_room.setdefault(room, []).append(dev(key))
        names = {"hallway": ("Hallway", "hallway"), "office2": ("Office", "office"), "kids": ("Kids' room", "kids_bedroom"),
                 "garden": ("Garden", "garden"), "guest": ("Guest room", "guest_room"), "basement": ("Basement", "other")}
        for room in ("living", "kitchen"):
            target = next(r for r in res if r["id"] == (living if room == "living" else kitchen))
            target["children"].extend(by_room.pop(room))
        for key, (name, archetype) in names.items():
            rooms.append(group("room", key, name, archetype, by_room[key]))
        group("zone", "upstairs", "Upstairs", "upstairs", [{"rid": left, "rtype": "light"}, {"rid": right, "rtype": "light"},
                                                         {"rid": desk, "rtype": "light"}])
        group("zone", "outside", "Outside", "garden", [{"rid": lid, "rtype": "light"} for lid in extra_lights[-4:]])

    home_id = home(rooms)

    warm = {"color_temperature": {"mirek": 447}, "dimming": {"brightness": 56}}
    cool = {"color_temperature": {"mirek": 233}, "dimming": {"brightness": 100}}
    scene("relax", "Relax", living, "room", [(floor, warm), (ceiling, warm), (reading, warm)])
    scene("focus", "Concentrate", living, "room", [(floor, cool), (ceiling, cool), (reading, cool)])
    scene("savanna", "Savanna sunset", living, "room", [
        (floor, {"color": {"xy": {"x": 0.5797, "y": 0.3825}}, "dimming": {"brightness": 80}}),
        (ceiling, {"color_temperature": {"mirek": 454}, "dimming": {"brightness": 60}}),
        (reading, {"color": {"xy": {"x": 0.4934, "y": 0.3369}}, "dimming": {"brightness": 70}}),
    ])
    scene("cooking", "Cooking", kitchen, "room", [(counter, {"dimming": {"brightness": 100}})])
    night = scene("night", "Nightlight", bedroom, "room", [
        (left, {"color": {"xy": {"x": 0.6, "y": 0.32}}, "dimming": {"brightness": 5}}),
        (right, {"color": {"xy": {"x": 0.6, "y": 0.32}}, "dimming": {"brightness": 5}}),
    ])
    bright = scene("bright", "Bright", home_id, "bridge_home",
                   [(lid, {"color_temperature": {"mirek": 370}, "dimming": {"brightness": 100}})
                    for lid in (floor, ceiling, reading, counter, left, right, desk)],
                   appdata=automations.SCENE_APPDATA)
    if size == "large":
        for i, name in enumerate(["Read", "Dimmed", "Nightlight", "Energize", "Tokyo", "Arctic aurora",
                                  "Spring blossom", "Movie night with friends and popcorn"]):
            scene(f"living-{i}", name, living, "room",
                  [(floor, {"color": {"xy": {"x": 0.2 + i * 0.05, "y": 0.2 + i * 0.03}}, "dimming": {"brightness": 60}})])

    ai_script = _demo_id("script/ai")
    res.append({"id": automations.SCHEDULE_SCRIPT_ID, "type": "behavior_script", "metadata": {"name": "Schedule"}})
    res.append({"id": ai_script, "type": "behavior_script", "metadata": {"name": "Custom AI behavior"}})

    def tp(hhmm: str) -> dict[str, Any]:
        return {"time_point": automations._time_point(hhmm)}

    res.append({
        "id": _demo_id("auto/xmas"), "type": "behavior_instance", "script_id": automations.SCHEDULE_SCRIPT_ID,
        "enabled": True, "status": "running", "metadata": {"name": "Christmas away mode"},
        "configuration": {
            "where": [{"group": {"rid": home_id, "rtype": "bridge_home"}}],
            "when_extended": {"start_at": tp("16:13"), "end_at": tp("22:43"), "recurrence_days": automations.DAYS,
                              "randomization": {"minutes": 15}},
            "what": [{"group": {"rid": home_id, "rtype": "bridge_home"}, "recall": {"rid": bright, "rtype": "scene"}}],
        },
    })
    res.append({
        "id": _demo_id("auto/wake"), "type": "behavior_instance", "script_id": automations.SCHEDULE_SCRIPT_ID,
        "enabled": False, "status": "disabled", "metadata": {"name": "Weeknight nightlight"},
        "configuration": {
            "where": [{"group": {"rid": bedroom, "rtype": "room"}}],
            "when_extended": {"start_at": tp("22:30"), "end_at": tp("23:15"),
                              "recurrence_days": automations.DAYS[:5]},
            "what": [{"group": {"rid": bedroom, "rtype": "room"}, "recall": {"rid": night, "rtype": "scene"}}],
        },
    })
    res.append({
        "id": _demo_id("auto/ai"), "type": "behavior_instance", "script_id": ai_script, "enabled": True,
        "status": "running", "metadata": {"name": "Holiday light plan"}, "configuration": {"session": "demo"},
    })

    if size == "large":
        for i, (name, start, end, days) in enumerate([
            ("Morning kitchen", "06:30", "08:00", automations.DAYS[:5]),
            ("Garden lights at dusk", "16:30", "23:00", automations.DAYS),
            ("Weekend lie-in", "09:00", None, automations.DAYS[5:]),
            ("Hallway at night, very dim so nobody trips on the stairs", "23:00", "06:00", automations.DAYS),
            ("Office focus", "08:30", "12:30", ["monday", "wednesday", "friday"]),
            ("Once: party", "19:00", "02:00", []),
        ]):
            when: dict[str, Any] = {"start_at": tp(start), "recurrence_days": days}
            if end:
                when["end_at"] = tp(end)
            res.append({
                "id": _demo_id(f"auto/large-{i}"), "type": "behavior_instance", "script_id": automations.SCHEDULE_SCRIPT_ID,
                "enabled": i % 4 != 3, "status": "running", "metadata": {"name": name[:32]},
                "configuration": {"where": [{"group": {"rid": home_id, "rtype": "bridge_home"}}], "when_extended": when,
                                  "what": [{"group": {"rid": home_id, "rtype": "bridge_home"},
                                            "recall": {"rid": bright, "rtype": "scene"}}]},
            })
    bridge()
    _sync_demo_groups(res)
    return res


def _sync_demo_groups(res: list[dict[str, Any]]) -> None:
    """Recompute every grouped_light from its member lights, as the bridge does."""
    index = {r["id"]: r for r in res}
    light_by_device = {r["owner"]["rid"]: r["id"] for r in res if r["type"] == "light"}
    for g in res:
        if g["type"] not in ("room", "zone", "bridge_home"):
            continue
        if g["type"] == "bridge_home":
            ids = [r["id"] for r in res if r["type"] == "light"]
        else:
            ids = [c["rid"] if c["rtype"] == "light" else light_by_device.get(c["rid"], "") for c in g["children"]]
        lights = [index[i] for i in ids if i in index]
        on = [lt for lt in lights if lt["on"]["on"]]
        gl = index[g["services"][0]["rid"]]
        gl["on"] = {"on": bool(on)}
        dimmed = [lt for lt in on if "dimming" in lt]
        gl["dimming"] = {"brightness": round(sum(lt["dimming"]["brightness"] for lt in dimmed) / len(dimmed), 1)
                         if dimmed else (100 if on else 0)}


class DemoBackend:
    """Made-up home kept in memory. Changes are lost when the server stops."""

    mode = "demo"

    def __init__(self, size: str = "small") -> None:
        self.res = demo_resources(size)
        self.lock = threading.Lock()
        self.access = {"client_id": "demo-client-id-1234", "client_secret_set": True,
                       "signed_in": True, "paired": True}

    def _get(self, rid: str, rtype: str) -> dict[str, Any]:
        for r in self.res:
            if r["id"] == rid and r["type"] == rtype:
                return r
        raise NotFound(rid)

    def ready(self) -> bool:
        return bool(self.access["paired"])

    def resources(self) -> list[dict[str, Any]]:
        with self.lock:
            return copy.deepcopy(self.res)

    def bridge_config(self) -> dict[str, Any]:
        return {"name": "Demo-Bridge", "apiversion": "1.78.0", "zigbeechannel": 25}

    def _light_ids(self, owner: dict[str, Any]) -> list[str]:
        if owner["type"] == "bridge_home":
            return [r["id"] for r in self.res if r["type"] == "light"]
        by_device = {r["owner"]["rid"]: r["id"] for r in self.res if r["type"] == "light"}
        return [c["rid"] if c["rtype"] == "light" else by_device.get(c["rid"], "") for c in owner["children"]]

    def _apply(self, light: dict[str, Any], body: dict[str, Any]) -> None:
        if "on" in body:
            light["on"] = dict(body["on"])
        if "dimming" in body and "dimming" in light:
            light["dimming"]["brightness"] = body["dimming"]["brightness"]
        if "color_temperature" in body and "color_temperature" in light:
            light["color_temperature"]["mirek"] = body["color_temperature"]["mirek"]
            light["color_temperature"]["mirek_valid"] = True
        if "color" in body and "color" in light:
            light["color"]["xy"] = dict(body["color"]["xy"])
            if "color_temperature" in light:
                light["color_temperature"]["mirek_valid"] = False

    def _deactivate_scenes(self, light_ids: set[str]) -> None:
        for s in self.res:
            if s["type"] == "scene" and any(a["target"]["rid"] in light_ids for a in s["actions"]):
                s["status"]["active"] = "inactive"

    def put(self, rtype: str, rid: str, body: dict[str, Any]) -> Any:
        with self.lock:
            target = self._get(rid, rtype)
            if rtype == "light":
                self._apply(target, body)
                self._deactivate_scenes({rid})
            elif rtype == "grouped_light":
                owner = next(r for r in self.res if r["id"] == target["owner"]["rid"])
                ids = set(self._light_ids(owner))
                for lt in self.res:
                    if lt["type"] == "light" and lt["id"] in ids:
                        self._apply(lt, body)
                self._deactivate_scenes(ids)
            elif rtype == "scene":
                ids = set()
                for action in target["actions"]:
                    lt = self._get(action["target"]["rid"], "light")
                    self._apply(lt, action["action"])
                    ids.add(lt["id"])
                self._deactivate_scenes(ids)
                target["status"]["active"] = "static"
            _sync_demo_groups(self.res)
        return {"data": [{"rid": rid, "rtype": rtype}]}

    def _make_scene(self, group: dict[str, str], light_ids: list[str], brightness: float, kelvin: int,
                    name: str = "Bright") -> str:
        sid = str(uuid.uuid4())
        action = {"on": {"on": True}, "dimming": {"brightness": float(brightness)},
                  "color_temperature": {"mirek": max(153, min(500, round(1_000_000 / kelvin)))}}
        self.res.append({
            "id": sid, "type": "scene", "group": group, "status": {"active": "inactive"},
            "metadata": {"name": name, "appdata": automations.SCENE_APPDATA},
            "actions": [{"target": {"rid": lid, "rtype": "light"}, "action": copy.deepcopy(action)}
                        for lid in light_ids],
            "palette": {"color_temperature": [{"color_temperature": action["color_temperature"],
                                               "dimming": action["dimming"]}]},
        })
        return sid

    def _drop_our_scenes(self, scene_ids: set[str]) -> None:
        self.res = [r for r in self.res if not (
            r["type"] == "scene" and r["id"] in scene_ids
            and (r.get("metadata") or {}).get("appdata") == automations.SCENE_APPDATA)]

    def update_schedule(self, automation_id: str, **kwargs: Any) -> dict[str, Any]:
        with self.lock:
            inst = self._get(automation_id, "behavior_instance")
            before = len(self.res)
            try:
                body = automations.build_update(inst, automations.Home(self.res), kwargs, replace=True,
                                                make_scene=self._make_scene)
            except Exception:
                del self.res[before:]
                raise
            old_scenes = set(automations._our_scene_ids(inst))
            inst["metadata"] = body["metadata"]
            inst["configuration"] = body["configuration"]
            self._drop_our_scenes(old_scenes - set(automations._our_scene_ids(inst)))
            return automations.summarize(inst, automations.Home(self.res), {automations.SCHEDULE_SCRIPT_ID: "Schedule"})

    def create_schedule(self, **kwargs: Any) -> dict[str, Any]:
        with self.lock:
            home = automations.Home(self.res)
            payload = automations.build_schedule(home, **kwargs, make_scene=self._make_scene)
            inst = {"id": str(uuid.uuid4()), "status": "running", **payload}
            self.res.append(inst)
            return automations.summarize(inst, automations.Home(self.res), {automations.SCHEDULE_SCRIPT_ID: "Schedule"})

    def set_automation_enabled(self, automation_id: str, enabled: bool) -> Any:
        with self.lock:
            inst = self._get(automation_id, "behavior_instance")
            inst["enabled"] = enabled
            inst["status"] = "running" if enabled else "disabled"
        return {"data": [{"rid": automation_id}]}

    def delete_automation(self, automation_id: str) -> Any:
        with self.lock:
            inst = self._get(automation_id, "behavior_instance")
            self.res = [r for r in self.res if r is not inst]
            self._drop_our_scenes(set(automations._our_scene_ids(inst)))
        return {"data": [{"rid": automation_id}]}

    def access_status(self) -> dict[str, Any]:
        return {**self.access, "access_token_expires_at": time.time() + 6 * 86400,
                "callback_url": f"http://localhost:{hue_remote.CALLBACK_PORT}/callback"}

    def save_app(self, client_id: str, client_secret: str | None) -> None:
        self.access["client_id"] = client_id
        if client_secret:
            self.access["client_secret_set"] = True

    def authorize_url(self, state: str) -> str:
        raise BadRequest("demo_login", "There is no Hue sign-in in demo mode. Start the web app without --demo.")

    def finish_login(self, code: str) -> None:
        raise BadRequest("demo_login", "There is no Hue sign-in in demo mode. Start the web app without --demo.")

    def disconnect(self) -> None:
        self.access.update(signed_in=False, paired=False)


# --- application ------------------------------------------------------------------

def _friendly_error(exc: Exception) -> dict[str, Any]:
    """Error for the page: a code it can translate, an English message, and parameters."""
    text = hue_remote.redact(str(exc))
    if "Token request failed" in text or "refresh_token" in text:
        return {"code": "auth_expired", "error": "The Hue sign-in has expired. Sign in again under Settings."}
    if isinstance(exc, (OSError, TimeoutError)) or "urlopen" in text:
        return {"code": "cloud_unreachable", "error": "The Hue Cloud cannot be reached right now. Trying again shortly."}
    return {"code": "cloud_rejected", "error": f"The Hue Cloud rejected the request: {text}", "params": {"detail": text}}


class App:
    def __init__(self, backend: Any, port: int) -> None:
        self.backend = backend
        self.port = port
        self.csrf = secrets.token_urlsafe(32)
        self.allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        self.allowed_origins = {f"http://{h}" for h in self.allowed_hosts}
        self.login_states: dict[str, float] = {}
        self.last_login: dict[str, Any] | None = None
        self.lock = threading.Lock()

    def index_html(self) -> bytes:
        with open(os.path.join(WEB_DIR, "index.html"), encoding="utf-8") as f:
            return f.read().replace("__CSRF_TOKEN__", self.csrf).encode()

    def state(self) -> dict[str, Any]:
        access = dict(self.backend.access_status())
        access["port"] = self.port
        access["callback_port_ok"] = self.backend.mode == "demo" or self.port == hue_remote.CALLBACK_PORT
        access["last_login"] = self.last_login
        out: dict[str, Any] = {"mode": self.backend.mode, "access": access, "ready": self.backend.ready(),
                               "model": None, "error": None, "fetched_at": time.time()}
        if out["ready"]:
            try:
                out["model"] = build_model(self.backend.resources(), self.backend.bridge_config())
            except Exception as exc:
                out["error"] = _friendly_error(exc)
        return out

    def start_login(self) -> dict[str, str]:
        state = secrets.token_urlsafe(24)
        url = self.backend.authorize_url(state)
        with self.lock:
            now = time.time()
            self.login_states = {s: t for s, t in self.login_states.items() if t > now}
            self.login_states[state] = now + LOGIN_TTL
        return {"url": url}

    def complete_login(self, state: str, code: str, error: str) -> None:
        with self.lock:
            expires = self.login_states.pop(state, 0)
        if expires < time.time():
            result = {"ok": False, "code": "login_expired", "message": "The sign-in had expired or was invalid. Please start it again."}
        elif error or not code:
            result = {"ok": False, "code": "login_denied", "message": "Hue did not grant the sign-in."}
        else:
            try:
                self.backend.finish_login(code)
                result = {"ok": True, "code": "login_ok", "message": "Signed in and paired with the bridge."}
            except Exception as exc:
                result = {"ok": False, "code": "login_failed", "message": hue_remote.redact(str(exc))[:300]}
        self.last_login = {**result, "at": time.time()}

    def dispatch(self, method: str, path: str, body: dict[str, Any]) -> Any:
        parts = path.strip("/").split("/")
        if parts[:1] != ["api"]:
            raise NotFound(path)
        route = parts[1:]
        b = self.backend
        if method == "PUT" and len(route) == 2 and route[0] == "lights":
            return b.put("light", _uuid(route[1]), light_state_body(body, group=False))
        if method == "PUT" and len(route) == 2 and route[0] == "groups":
            return b.put("grouped_light", _uuid(route[1]), light_state_body(body, group=True))
        if method == "POST" and len(route) == 3 and route[0] == "scenes" and route[2] == "recall":
            return b.put("scene", _uuid(route[1]), {"recall": {"action": "active"}})
        if route[:1] == ["automations"]:
            if method == "POST" and len(route) == 1:
                return b.create_schedule(**schedule_args(body))
            if method == "PUT" and len(route) == 2 and set(body) == {"enabled"}:
                if not isinstance(body.get("enabled"), bool):
                    raise BadRequest("enabled_bool", "'enabled' must be true or false.")
                return b.set_automation_enabled(_uuid(route[1]), body["enabled"])
            if method == "PUT" and len(route) == 2:
                args = schedule_args(body)
                args.pop("enabled", None)
                return b.update_schedule(_uuid(route[1]), **args)
            if method == "DELETE" and len(route) == 2:
                return b.delete_automation(_uuid(route[1]))
        if route[:1] == ["access"]:
            if method == "PUT" and route[1:] == ["app"]:
                cid = body.get("client_id")
                secret = body.get("client_secret") or None
                if not isinstance(cid, str) or not CREDENTIAL_RE.fullmatch(cid.strip()):
                    raise BadRequest("client_id", "The Client ID is missing or contains spaces.")
                if secret is not None and (not isinstance(secret, str) or not CREDENTIAL_RE.fullmatch(secret.strip())):
                    raise BadRequest("client_secret_chars", "The Client Secret contains invalid characters.")
                status = b.access_status()
                if not secret and not status.get("client_secret_set"):
                    raise BadRequest("client_secret_missing", "Enter the Client Secret.")
                b.save_app(cid.strip(), secret.strip() if secret else None)
                changed = bool(status.get("client_id")) and status.get("client_id") != cid.strip()
                return {"ok": True, "relogin": changed}
            if method == "POST" and route[1:] == ["login"]:
                return self.start_login()
            if method == "POST" and route[1:] == ["disconnect"]:
                b.disconnect()
                return {"ok": True}
        raise NotFound(path)


class Handler(BaseHTTPRequestHandler):
    server_version = "hue-mcp-web"
    sys_version = ""

    @property
    def app(self) -> App:
        return self.server.app  # type: ignore[attr-defined, no-any-return]

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        pass  # keep the terminal quiet; errors are printed separately

    def _send(self, status: int, body: bytes, content_type: str, extra: dict[str, str] | None = None) -> None:
        self.send_response(status)
        for key, value in SECURITY_HEADERS.items():
            self.send_header(key, value)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: int, data: Any) -> None:
        self._send(status, json.dumps(data, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def _host_ok(self) -> bool:
        return self.headers.get("Host", "") in self.app.allowed_hosts

    def do_GET(self) -> None:  # noqa: N802
        if not self._host_ok():
            self._send(421, b"Unknown host", "text/plain; charset=utf-8")
            return
        url = urllib.parse.urlsplit(self.path)
        if url.path in ("/", "/index.html"):
            self._send(200, self.app.index_html(), "text/html; charset=utf-8")
        elif url.path in STATIC_FILES:
            with open(os.path.join(WEB_DIR, url.path.lstrip("/")), "rb") as f:
                self._send(200, f.read(), STATIC_FILES[url.path])
        elif url.path == "/callback":
            q = urllib.parse.parse_qs(url.query)
            self.app.complete_login(q.get("state", [""])[0], q.get("code", [""])[0], q.get("error", [""])[0])
            self._send(303, b"", "text/plain; charset=utf-8", {"Location": "/#settings"})
        elif url.path == "/api/state":
            self._json(200, self.app.state())
        else:
            self._send(404, b"Not found", "text/plain; charset=utf-8")

    def do_POST(self) -> None:  # noqa: N802
        self._write("POST")

    def do_PUT(self) -> None:  # noqa: N802
        self._write("PUT")

    def do_DELETE(self) -> None:  # noqa: N802
        self._write("DELETE")

    def _write(self, method: str) -> None:
        if not self._host_ok():
            self._json(421, {"code": "bad_host", "error": "Unknown host."})
            return
        origin = self.headers.get("Origin")
        if origin and origin not in self.app.allowed_origins:
            self._json(403, {"code": "foreign_origin", "error": "Request from another site rejected."})
            return
        if not secrets.compare_digest(self.headers.get("X-CSRF-Token", ""), self.app.csrf):
            self._json(403, {"code": "session_expired", "error": "The session has expired. Reload the page."})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if not 0 <= length <= MAX_BODY:
            self._json(413, {"code": "too_large", "error": "Request too large."})
            return
        raw = self.rfile.read(length) if length else b""
        if raw and not self.headers.get("Content-Type", "").startswith("application/json"):
            self._json(415, {"code": "json_only", "error": "Only JSON is accepted."})
            return
        try:
            body = json.loads(raw) if raw else {}
        except ValueError:
            body = None
        if not isinstance(body, dict):
            self._json(400, {"code": "bad_json", "error": "Invalid JSON."})
            return
        try:
            result = self.app.dispatch(method, urllib.parse.urlsplit(self.path).path, body)
            self._json(200, result if result is not None else {"ok": True})
        except NotFound:
            self._json(404, {"code": "not_found", "error": "Not found."})
        except BadRequest as exc:
            self._json(400, {"code": exc.code, "error": str(exc), "params": exc.params})
        except ValueError as exc:  # validation errors from the automation module (English)
            self._json(400, {"code": "rejected", "error": hue_remote.redact(str(exc)),
                             "params": {"detail": hue_remote.redact(str(exc))}})
        except Exception as exc:
            print("hue-web:", hue_remote.redact("".join(traceback.format_exception_only(type(exc), exc))).strip(),
                  file=sys.stderr)
            self._json(502, _friendly_error(exc))


def make_server(backend: Any, port: int) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.daemon_threads = True
    server.app = App(backend, server.server_address[1])  # type: ignore[attr-defined]
    return server


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Local web control panel for hue-mcp")
    parser.add_argument("--port", type=int, default=hue_remote.CALLBACK_PORT,
                        help=f"port on 127.0.0.1 (default {hue_remote.CALLBACK_PORT}, needed for the Hue login)")
    parser.add_argument("--demo", nargs="?", const="small", choices=DEMO_SIZES,
                        help="show a made-up home instead of your bridge: small (default), large or empty")
    parser.add_argument("--no-browser", action="store_true", help="do not open the browser")
    args = parser.parse_args(argv)

    backend = DemoBackend(args.demo) if args.demo else CloudBackend()
    try:
        server = make_server(backend, args.port)
    except OSError as exc:
        sys.exit(f"Port {args.port} is busy ({exc.strerror}). Is the web UI or 'hue_remote.py login' already running?")
    url = f"http://localhost:{args.port}/"
    print(f"hue-mcp web UI on {url} ({'demo data' if args.demo else 'Hue Cloud'}). Stop with Ctrl+C.",
          file=sys.stderr, flush=True)
    if not args.no_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
