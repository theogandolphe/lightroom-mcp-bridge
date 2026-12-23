# Claude Lightroom Bridge

[![CI](https://github.com/theogandolphe/lightroom-mcp-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/theogandolphe/lightroom-mcp-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Edit photos in Lightroom Classic by talking to Claude.**

Claude sees each photo as Lightroom renders it, moves the real Develop sliders, checks the result and corrects itself.
It works through plugins, not by taking over the mouse, and every change stays an ordinary, editable Lightroom step.

> **Unofficial project.** Not affiliated with, endorsed by or connected to Adobe or Anthropic. Lightroom and Photoshop
> are trademarks of Adobe; Claude is a trademark of Anthropic. No Adobe SDK files are included.

<p align="center">
  <img src="docs/images/before-after.jpg" width="640" alt="Before and after of one photo: a kitesurfer in mid-jump against hazy hills, pale beige as the camera recorded it, then warm orange after the edit">
</p>
<p align="center">
  <sub>Before: straight from the camera, cropped to match. After: edited through the bridge, in Lightroom and Photoshop.</sub>
</p>

## What it does

You ask in plain words: "warm this up and keep the sky blue", "pick the best frames of this shoot", "make these ten
match". Claude then uses the bridge's 96 tools:

| Area | Examples |
|---|---|
| **See** | Exact previews, 1:1 zooms, exposure and color figures, before/after comparisons |
| **Develop** | Sliders, curves, color grading, crop, Upright, presets, profiles, AI Denoise |
| **Mask** | Subject, sky, people, landscape parts, gradients, brush, with local adjustments |
| **Retouch** | Sensor dust, spots, distracting people, reflections |
| **Organize** | Culling, ratings, keywords, collections, captions |
| **Deliver** | Export to a new folder, contact sheets, series consistency reports |
| **Photoshop** | Selections, adjustment layers, removals, dodge and burn, a wider frame (17 of the 96 tools) |

Two things build on those tools:

- An [editing skill](skill/lightroom-pro-edit/SKILL.md) gives Claude a method: how to read a photo, how far to push it,
  and what to check before calling it finished.
- A [shoot workflow](workflow/README.md) takes a whole shoot from the camera files to a finished album. It edits virtual
  copies only, writes down every step so an interrupted run never repeats one, and ties each review to the exact
  exported file.

## Architecture

```mermaid
flowchart TB
  user["You, in the Claude desktop app"] --> claude["<b>Claude</b><br/>decides what to do next"]
  skill["<b>Editing skill</b><br/>method and limits"] -.-> claude
  claude <-->|"MCP over stdio"| tools

  subgraph server["MCP server: TypeScript, Node.js"]
    tools["<b>96 tools</b><br/>every argument validated"] --> measure["<b>Image checks</b><br/>exposure, color, dust"]
    tools --> undo["<b>Undo record</b><br/>values before and after"]
  end

  undo <-->|"127.0.0.1, token<br/>TCP, JSON lines"| lua["<b>Lightroom plugin</b><br/>Lua, parallel lanes"]
  tools <-->|"127.0.0.1, token<br/>WebSocket"| uxp["<b>Photoshop plugin</b><br/>UXP JavaScript"]
  flow["<b>Shoot workflow</b><br/>Node.js engine, Python analysis"] <-->|"MCP over stdio"| tools
  lua <--> lr[("Lightroom Classic<br/>catalog and renders")]
  uxp <--> ps[("Photoshop<br/>layers")]
```

The plugins stay thin: they run commands and report back. Validation, image analysis and the undo record live in the
server, where they can be tested without Adobe software: its 526 tests run against a fake Lightroom and a fake
Photoshop. The workflow is an MCP client like Claude, and has 99 tests of its own.

- [Engineering notes](docs/engineering-notes.md): what was measured inside Lightroom, and the decisions that followed
- [Protocol](docs/protocol.md): the messages between the server and the plugins
- [Shoot workflow](workflow/README.md): the path of a shoot, the journal, and what the measurements may decide

## Install

You need Windows, Lightroom Classic 15 or later, the Claude desktop app, and Node.js 22.12 or later to build.
Photoshop 2026 (27.0 or later) is optional.

From a normal PowerShell window, not from inside Claude:

```powershell
git clone https://github.com/theogandolphe/lightroom-mcp-bridge.git
cd lightroom-mcp-bridge
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

The script installs the Lightroom plugin, offers the Photoshop one, builds the Claude extension and the skill, and
tells you where to add those two in the Claude app. It never overwrites an installed plugin. Then open Lightroom and
ask Claude: *"check the Lightroom connection"*.

## Safety model

**Local connection.** The server and the plugins talk on `127.0.0.1` only. Each connection needs a random token,
renewed at every start and kept in your user folder. The server makes no other network call and has no
telemetry.

**What does leave your computer.** The previews and photo details Claude looks at are sent to Anthropic, like any image
in a conversation. Adobe's generative features contact Adobe's servers: in Lightroom only when a request asks for
them, in Photoshop also when its Remove tool is set to use them.

**Your photos stay recoverable.**

- Each edit is a named step in Lightroom's History panel, and a snapshot is taken before the first change to a photo.
- `undo_last_write` restores one photo's earlier settings, and refuses if you changed them by hand since.
- The bridge has no tool to delete a photo file, a preset, a keyword or a collection. Removing a photo from the catalog
  is a dry run by default and leaves the file on disk.
- Exports go to a new folder, unless you ask for a file beside the original. In Photoshop, Claude works on its own layers and never paints on yours.

**Permissions to know about.** The Photoshop plugin asks for full file access and all network domains, because the
narrower network setting was refused in testing. It only connects to `127.0.0.1`.

## Limits

- Windows only. Tested with Lightroom Classic 15.6 and 16.0.1 and Photoshop 27.10, on one computer.
- Leave Lightroom alone while an edit runs: the plugin changes the module and the active photo by itself.
- AI Denoise, Enhance, and people or reflection removals are not covered by `undo_last_write`. Use a snapshot or
  Lightroom's own controls.
- Not available: color range and depth masks, Lens Blur, Guided Upright, and Photoshop's Generative Fill and Expand.
- Claude's taste is not yours. Look at the result before you deliver it.

## Development

```bash
cd server
npm ci
npm run build
npm test
npm run typecheck
npm run lint:lua && npm run lint:ps

cd ../workflow                              # after the server is built
python -m pip install -r requirements.txt
node --test
python -m unittest discover -s scripts -p "test_*.py"
```

Every push runs all of this on Windows, with Node.js 22 and 24.

| Path | What's in it |
|---|---|
| `server/` | The MCP server and its tests |
| `plugin/` | The Lightroom Classic plugin |
| `plugin-ps/` | The Photoshop plugin |
| `skill/` | The editing method Claude follows |
| `workflow/` | The shoot workflow: engine, analysis scripts, review pages and desktop app |
| `mcpb/` | The manifest of the Claude desktop extension |
| `scripts/` | Install and development scripts for Windows |

The Adobe SDK is not needed to build or test. If you download it from Adobe into `docs/lr-sdk/`, the Lua check also
verifies the names of the API calls.

## Credits

- [rxi/json.lua](https://github.com/rxi/json.lua) (MIT), bundled in the Lightroom plugin with one change: numbers always
  use a decimal point.
- [LrC-AVG](https://github.com/jimjohnbeebe-jpg/LrC_Autonomous_Gateway) by Jim Beebe (MIT), a reference for socket
  monitoring and the structure of masks.
- [fengari](https://github.com/fengari-lua/fengari) (MIT), used by the tests to run the plugin's Lua code.
- [OpenCV Zoo](https://github.com/opencv/opencv_zoo): the YuNet face detector and the YOLOX object detector used by the
  workflow. They are downloaded on request, not included.

## License

[MIT](LICENSE) © Theo Gandolphe

The before/after photo is © Théo Gandolphe, all rights reserved, and is not covered by the MIT license.

Built by Théo Gandolphe: [GitHub](https://github.com/theogandolphe) ·
[LinkedIn](https://www.linkedin.com/in/theogandolphe/) · [theogandolphe.com](https://theogandolphe.com/en/)
