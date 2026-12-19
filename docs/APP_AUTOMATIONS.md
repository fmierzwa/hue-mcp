# Hue app automations ("Lighting schedule")

hue-mcp can create schedules that the **Philips Hue app shows and can edit** (Automations → *Lighting schedule*). They run on the bridge itself, independent of Claude and of your computer.

Requires remote mode ([REMOTE_API.md](REMOTE_API.md)), because it uses the CLIP v2 API through the Hue Cloud.

## Tools

| Tool | Description |
|---|---|
| `list_app_automations` | List all automations (schedules, wake up, go to sleep, timers, AI behaviors …) with time, days, rooms and actions where readable |
| `create_app_schedule` | Create a lighting schedule |
| `update_app_schedule` | Change an existing schedule; only the fields you pass change |
| `set_app_automation_enabled` | Pause (`false`) or resume (`true`) an automation |
| `delete_app_automation` | Delete an automation (and the scene hue-mcp created for it) |

### `create_app_schedule` parameters

| Parameter | Default | Description |
|---|---|---|
| `name` | – | Name in the Hue app (max. 32 characters) |
| `start_time` | – | `"HH:MM"`, bridge time zone |
| `target` | `"all"` | `"all"` or a room/zone name (case-insensitive) or ID |
| `end_time` | none | `"HH:MM"`; the lights turn off at the end |
| `days` | none | `["monday", …]`, `["weekdays"]`, `["weekend"]`, `["daily"]`; German names work too (`werktags`, `mo`, `sonntag`, …). Empty = once |
| `action` | `"on"` | `"on"`, `"scene"` or `"off"` |
| `brightness_percent` | 100 | 1–100, with `action="on"` |
| `color_temperature` | 2700 | Kelvin 2000–6500, with `action="on"` |
| `scene` | – | Existing scene name or ID, with `action="scene"` |
| `randomize_minutes` | none | Random window like the app's "Randomize times", centred on the set time (e.g. `45` = up to 22.5 min earlier or later) |
| `enabled` | `true` | Create active or paused |

### `update_app_schedule`

Takes `automation_id` (UUID from `list_app_automations`) plus any of `name`, `start_time`, `end_time`, `days`, `target`, `action`, `brightness_percent`, `color_temperature`, `scene` and `randomize_minutes`, with the same meaning as above. Everything you leave out stays as it is.

- Works for lighting schedules created by the Hue app or by hue-mcp. Other automation types (wake up, timers, AI behaviors) are refused.
- Renaming or changing times keeps the schedule's own scene. A new brightness or white tone creates a fresh scene for it and removes the old one if hue-mcp made it.
- Unknown keys the Hue app stored in the schedule are kept, so the app keeps showing it correctly.
- `end_time=""` removes the end time; `randomize_minutes=0` turns randomization off.

## Limitations

- **No calendar dates.** The schedule format only knows weekdays. Without `days` it runs once, at the next occurrence of `start_time`. For a single date, use that weekday and delete the schedule afterwards.
- **"Custom AI behavior"** automations created by the Hue app's AI assistant are listed, but their times and actions are not exposed by the bridge.
- `action="off"` schedules are stored with per-light actions and may not be displayed by the Hue app.

## How it works

The Hue app stores automations as CLIP v2 `behavior_instance` resources. A lighting schedule uses the behavior script `7238c707-8693-4f19-9095-ccdc1444d228` ("Schedule"). The bridge only references its configuration schema (`schedule_config.json`) and does not publish it. The format below was derived from a schedule created in the Hue app (and from [uBruckhaus/omarchy-lights](https://github.com/uBruckhaus/omarchy-lights)):

```json
{
  "type": "behavior_instance",
  "script_id": "7238c707-8693-4f19-9095-ccdc1444d228",
  "enabled": true,
  "metadata": { "name": "Evening" },
  "configuration": {
    "where": [ { "group": { "rid": "<bridge_home | room | zone id>", "rtype": "bridge_home" } } ],
    "when_extended": {
      "start_at": { "time_point": { "type": "time", "time": { "hour": 16, "minute": 15 } } },
      "end_at":   { "time_point": { "type": "time", "time": { "hour": 22, "minute": 45 } } },
      "recurrence_days": ["monday", "tuesday"],
      "randomization": { "minutes": 15 }
    },
    "what": [
      { "group": { "rid": "<same group>", "rtype": "bridge_home" },
        "recall": { "rid": "<scene id>", "rtype": "scene" } }
    ]
  }
}
```

### Why a scene is created per schedule

The bridge also accepts `what` entries with per-light `actions` (`{"target": light, "action": {"on": …}}`) and runs them, but the **Hue app does not display such schedules**. The app itself creates a scene (named "Bright", 100 % at 2700 K for the default) and recalls it. hue-mcp does the same:

- For `action="on"` it creates a scene in the target group with the requested brightness and color temperature, using the app's "Bright" image.
- The scene is marked with `metadata.appdata = "hue-mcp"`.
- `delete_app_automation` deletes the automation and then only the scenes with that marker.
- `action="scene"` recalls an existing scene and creates nothing.

If you delete a schedule in the Hue app instead, its scene may remain; you can delete it in the app (or keep it, it does no harm).

## Legacy v1 schedules

The Hue v1 API (`/api/<user>/schedules`) still accepts schedules, but the current Hue app does not show them, so hue-mcp does not offer tools for them.
