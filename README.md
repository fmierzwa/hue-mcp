# Philips Hue MCP Server for Claude

[![Python Version](https://img.shields.io/badge/python-3.10+-blue.svg)](https://www.python.org/downloads/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![MCP](https://img.shields.io/badge/MCP-Compatible-green.svg)](https://modelcontextprotocol.io)

A Model Context Protocol (MCP) server for controlling Philips Hue smart lighting from Claude and other MCP clients, from anywhere via the Hue Cloud, with a local web app.

> **Fork notice:** This is a fork of [thomasrohde/hue-mcp](https://github.com/thomasrohde/hue-mcp) by Thomas Rohde (MIT).
> It adds:
>
> - **Remote mode via the Hue Remote API**: control your lights from anywhere, no need to be on the bridge's network. Pairing works remotely, without pressing the bridge button.
> - **Lighting schedules that appear in the Philips Hue app** (Automations → *Lighting schedule*), created, listed, paused and deleted from Claude.
> - **Local web app** (`hue_web.py`): rooms, lights, scenes, schedules, bridge info and Hue access keys in your browser.
> - Fixes: stdio-safe startup output, network retries, packaging of all modules.

## Start here

**👉 [Step-by-step setup guide](docs/SETUP_GUIDE.md)**: from creating the Hue developer account to your first schedule (about 15 minutes).

More documentation:

- [Remote mode (Hue Remote API)](docs/REMOTE_API.md): how the cloud connection, login and tokens work
- [Hue app automations](docs/APP_AUTOMATIONS.md): schedule tools, parameters, format and limitations
- [Web app](docs/WEB_UI.md): local control panel in the browser (`uv run python hue_web.py`)
- [Changelog](CHANGELOG.md)

Example requests once it is set up:

- "Which lights and rooms do I have?"
- "Living room on at 40 % warm white."
- "Create a schedule *Evening*: all lights from 16:15 to 22:45 every day."
- "Show my Hue automations." / "Pause the *Evening* schedule."

## Table of Contents

- [Philips Hue MCP Server for Claude](#philips-hue-mcp-server-for-claude)
  - [Start here](#start-here)
  - [Table of Contents](#table-of-contents)
  - [Overview](#overview)
  - [Features](#features)
  - [Quick Start](#quick-start)
  - [Setup](#setup)
    - [Prerequisites](#prerequisites)
    - [Installation](#installation)
    - [First Run](#first-run)
  - [Using with Claude](#using-with-claude)
    - [Install in Claude Desktop](#install-in-claude-desktop)
    - [Install in Claude Code](#install-in-claude-code)
    - [Manual Configuration](#manual-configuration)
    - [Test with MCP Inspector](#test-with-mcp-inspector)
  - [API Reference](#api-reference)
    - [Resources](#resources)
    - [Tools](#tools)
    - [Prompts](#prompts)
  - [Examples](#examples)
    - [Controlling Single Lights](#controlling-single-lights)
    - [Working with Groups](#working-with-groups)
    - [Creating Scenes](#creating-scenes)
  - [Advanced Options](#advanced-options)
    - [Command Line Arguments](#command-line-arguments)
    - [Development Mode](#development-mode)
  - [Troubleshooting](#troubleshooting)
  - [How It Works](#how-it-works)
  - [Contributing](#contributing)
    - [Project Structure](#project-structure)
    - [Development](#development)
  - [License](#license)

## Overview

This server leverages the Model Context Protocol (MCP) to provide a seamless integration between AI assistants like Claude and your Philips Hue lighting system. With it, you can control your smart lights using natural language, access detailed lighting information, and create advanced lighting setups through a standardized AI-friendly interface.

## Features

- **Complete Light Control**: Turn on/off, adjust brightness, change colors, set color temperature
- **Comprehensive Group Management**: Control multiple lights together, create custom groups
- **Scene Handling**: Apply existing scenes, create quick custom lighting scenes
- **Activity-Based Presets**: Ready-made settings for reading, relaxation, concentration, and more
- **Special Effects**: Access dynamic lighting effects like color loops
- **Natural Language Control**: Specialized prompts for lighting control through conversation
- **Secure Local Integration**: Connects directly to your Hue bridge on your local network
- **Remote Mode (fork)**: Optional connection through the Hue Remote API, see [docs/REMOTE_API.md](docs/REMOTE_API.md)
- **Hue App Schedules (fork)**: Lighting schedules that show up in the Philips Hue app, see [docs/APP_AUTOMATIONS.md](docs/APP_AUTOMATIONS.md)

## Quick Start

```bash
# Install dependencies using uv (recommended)
uv sync

# Test with MCP Inspector
uv run mcp dev hue_server.py

# Install in Claude Desktop
uv run mcp install hue_server.py --name "Philips Hue"
```

Then in Claude, start with: "I'd like to control my Philips Hue lights. Can you show me which lights I have available?"

## Setup

### Prerequisites

- Python 3.10 or higher
- [uv](https://docs.astral.sh/uv/) package manager (recommended)
- A Philips Hue bridge on your local network
- Philips Hue lights paired with your bridge

### Installation

**Using uv (recommended):**

```bash
# Clone the repository
git clone https://github.com/fmierzwa/philips-hue-claude-mcp.git
cd philips-hue-claude-mcp

# Install dependencies and create virtual environment automatically
uv sync

# Activate the virtual environment (optional, uv run handles this automatically)
source .venv/bin/activate  # On Windows: .venv\Scripts\activate
```

**Using pip:**

```bash
# Clone the repository
git clone https://github.com/fmierzwa/philips-hue-claude-mcp.git
cd philips-hue-claude-mcp

# Create and activate a virtual environment
python -m venv .venv
source .venv/bin/activate  # On Windows: .venv\Scripts\activate

# Install dependencies
pip install -e ".[dev]"
```

### First Run

1. Test the server with the MCP Inspector:

```bash
uv run mcp dev hue_server.py
```

2. When prompted, press the link button on your Hue bridge to authorize the connection
3. Your connection details will be saved in `~/.hue-mcp/config.json` for future use

Not on the same network as the bridge? Use remote mode instead: see the [setup guide](docs/SETUP_GUIDE.md).

## Using with Claude

### Install in Claude Desktop

The easiest way to use this server with Claude Desktop:

```bash
# Install with default name
uv run mcp install hue_server.py

# Or with custom name
uv run mcp install hue_server.py --name "Philips Hue Controller"

# With environment variables if needed
uv run mcp install hue_server.py --name "Hue" -v DEBUG=1
```

### Install in Claude Code

```bash
claude mcp add --scope user hue -- $(which uv) --directory /absolute/path/to/hue-mcp run hue_server.py
claude mcp list
```

### Manual Configuration

Alternatively, you can manually configure Claude Desktop by editing the configuration file:

**macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`

**Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

Add the following configuration:

**macOS:**
```json
{
  "mcpServers": {
    "hue": {
      "command": "uv",
      "args": [
        "--directory",
        "/Users/username/Projects/hue-mcp",
        "run",
        "hue_server.py"
      ]
    }
  }
}
```

**Windows:**
```json
{
  "mcpServers": {
    "hue": {
      "command": "uv",
      "args": [
        "--directory",
        "c:\\Users\\username\\Projects\\hue-mcp",
        "run",
        "hue_server.py"
      ]
    }
  }
}
```

Tip: Claude Desktop may not find `uv` on its `PATH`; use the absolute path from `which uv` (e.g. `/opt/homebrew/bin/uv`) as `command`.

Replace `/Users/username/Projects/hue-mcp` (macOS) or `c:\\Users\\username\\Projects\\hue-mcp` (Windows) with the actual path to your cloned repository. The `--directory` flag ensures `uv` runs in the correct project directory and can find the dependencies defined in `pyproject.toml`.

After updating the configuration, restart Claude Desktop for the changes to take effect.

### Test with MCP Inspector

For development and testing, use the MCP Inspector:

```bash
uv run mcp dev hue_server.py

# With additional dependencies
uv run mcp dev hue_server.py --with pandas

# With debug logging
uv run mcp dev hue_server.py --log-level debug
```

## API Reference

### Resources

| Resource | Description |
|----------|-------------|
| `hue://lights` | Information about all lights |
| `hue://lights/{light_id}` | Detailed information about a specific light |
| `hue://groups` | Information about all light groups |
| `hue://groups/{group_id}` | Information about a specific group |
| `hue://scenes` | Information about all scenes |

### Tools

| Tool | Description |
|------|-------------|
| `get_all_lights` | Get information about all lights |
| `get_light` | Get detailed information about a specific light |
| `get_all_groups` | Get information about all light groups |
| `get_group` | Get information about a specific group |
| `get_all_scenes` | Get information about all scenes |
| `turn_on_light` | Turn on a specific light |
| `turn_off_light` | Turn off a specific light |
| `set_brightness` | Adjust light brightness (0-254) |
| `set_color_rgb` | Set light color using RGB values |
| `set_color_temperature` | Set light color temperature (2000-6500K) |
| `turn_on_group` | Turn on all lights in a group |
| `turn_off_group` | Turn off all lights in a group |
| `set_group_brightness` | Adjust group brightness (0-254) |
| `set_group_color_rgb` | Set color for all lights in a group |
| `set_scene` | Apply a scene to a group |
| `find_light_by_name` | Search for lights by name |
| `create_group` | Create a new light group |
| `quick_scene` | Apply custom settings to create a scene |
| `refresh_lights` | Update light information cache |
| `set_color_preset` | Apply a color preset to a light |
| `set_group_color_preset` | Apply a color preset to a group |
| `alert_light` | Make a light flash briefly |
| `set_light_effect` | Set dynamic effects like color loops |
| `list_app_automations` | List Hue app automations (schedules, wake up, AI behaviors …) |
| `create_app_schedule` | Create a lighting schedule visible in the Hue app (remote mode) |
| `set_app_automation_enabled` | Pause or resume a Hue app automation |
| `delete_app_automation` | Delete a Hue app automation and the scene created for it |

### Prompts

| Prompt | Description |
|--------|-------------|
| `control_lights` | Natural language light control |
| `create_mood` | Setup mood lighting for activities |
| `light_schedule` | Learn about scheduling options |

## Examples

### Controlling Single Lights

```python
# Turn on a light
turn_on_light(1)

# Set a light to 50% brightness
set_brightness(1, 127)

# Change a light color to purple
set_color_rgb(1, 128, 0, 128)

# Set reading mode
set_color_preset(1, "reading")
```

### Working with Groups

```python
# Turn off all lights in living room (group 2)
turn_off_group(2)

# Create a new group
create_group("Bedroom", [3, 4, 5])

# Set all kitchen lights to energizing mode
set_group_color_preset(3, "energize")
```

### Creating Scenes

```python
# Apply an existing scene
set_scene(2, "abc123")  # Group 2, scene ID abc123

# Create a quick relaxing scene for the living room
quick_scene("Evening Relaxation", group_id=2, rgb=[255, 147, 41], brightness=120)
```

## Advanced Options

### Command Line Arguments

The server supports the following command line arguments when run directly:

```bash
# Run with stdio transport (default, for MCP clients)
python hue_server.py

# Run with a custom port (HTTP/SSE mode, reachable from this computer only)
python hue_server.py --sse --port 8888

# Enable debug logging
python hue_server.py --log-level debug

# Show all available options
python hue_server.py --help
```

| Argument | Description | Default |
|----------|-------------|---------|
| `--host` | Host to bind the server to (SSE mode only) | `127.0.0.1` |
| `--port` | Port to run the server on (SSE mode only) | `8080` |
| `--log-level` | Logging level (debug, info, warning, error, critical) | `info` |
| `--sse` | Run server using SSE transport instead of stdio | `False` |

> **Security note:** SSE mode has no authentication, so it is meant for this computer only. Keep the default `--host 127.0.0.1`. The server only accepts requests addressed to `localhost` / `127.0.0.1` (DNS rebinding protection of the MCP SDK); requests from other devices are rejected with `421`, even when you bind to `0.0.0.0`. To use it from another machine, put an authenticating reverse proxy or an SSH tunnel in front.

### Development Mode

When developing or testing:

```bash
# Use MCP dev command for automatic reloading
uv run mcp dev hue_server.py --log-level debug

# Or run directly with uv (stdio is default)
uv run python hue_server.py --log-level debug
```

## Troubleshooting

- **Bridge not found**: If automatic discovery doesn't work, you have two options:
  1. Manually edit the `BRIDGE_IP` variable in the script with your bridge's IP address
  2. Manually create a config file:
     ```bash
     # Create the config directory
     mkdir -p ~/.hue-mcp
     
     # Create a config.json file with your bridge IP
     echo '{"bridge_ip": "192.168.1.x"}' > ~/.hue-mcp/config.json
     ```
     Replace "192.168.1.x" with your actual Hue bridge IP address
     
- **Connection issues**: Delete `~/.hue-mcp/config.json` and restart the server to re-authenticate
- **Light control not working**: Use `refresh_lights` tool to update the light information cache
- **Groups or scenes not showing up**: Restart the bridge and server to sync all data
- **Remote mode / schedules**: see the troubleshooting table in the [setup guide](docs/SETUP_GUIDE.md#troubleshooting)

## How It Works

This server connects to your Philips Hue bridge using the `phue` Python library and exposes functionality through the Model Context Protocol. When an AI like Claude connects:

1. The server authenticates with your bridge using stored credentials
2. It provides resources that describe your lighting setup
3. It exposes tools that Claude can use to control your lights
4. It offers prompts that help Claude understand how to interact with your lights

All communication with your Hue system happens locally within your network for security and privacy.

## Contributing

We are passionate about supporting contributors of all levels of experience and would love to see you get involved in the project. See the [contributing guide](CONTRIBUTING.md) to get started.

### Project Structure

```
philips-hue-claude-mcp/
├── hue_server.py            # Main MCP server implementation
├── hue_remote.py            # Hue Remote API: OAuth login, tokens, RemoteBridge (fork)
├── hue_v2.py                # Minimal CLIP v2 client over the Remote API (fork)
├── hue_app_automations.py   # Hue app lighting schedules (fork)
├── hue_web.py               # Local web app: server and JSON API (fork)
├── web/                     # Web app page, styles and script (fork)
├── docs/
│   ├── SETUP_GUIDE.md       # Step-by-step setup
│   ├── REMOTE_API.md        # Remote mode internals
│   ├── APP_AUTOMATIONS.md   # Schedule tools and format
│   └── WEB_UI.md            # Web app
├── pyproject.toml           # Project configuration and dependencies
├── README.md                # This file
├── CONTRIBUTING.md          # Contribution guidelines
├── CHANGELOG.md             # Version history
├── LICENSE                  # MIT License
└── tests/                   # Test suite
```

### Development

```bash
# Install development dependencies
uv sync

# Run tests
uv run pytest

# Format code
uv run ruff check --fix hue_server.py

# Type check
uv run mypy hue_server.py

# Test with MCP Inspector
uv run mcp dev hue_server.py --log-level debug
```

## License

This project is available under the MIT license. See [LICENSE](LICENSE) for details.

Original work © Thomas Rohde ([thomasrohde/hue-mcp](https://github.com/thomasrohde/hue-mcp)). Remote mode and Hue app schedules were added in this fork.
