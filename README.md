# THZH Lobster Desktop

Lobster Desktop is a macOS Electron app for operating an OpenClaw-based mail workspace. It provides an OpenClaw gateway control panel, Outlook-style mail workspace, plugin workbench entry points, and preset AI actions for sorting, summarizing, prioritizing, and drafting replies from mailbox context.

## Repository Layout

- `lobster-desktop/`: Electron + React + Vite desktop app.
- `openclaw_toggle.sh`: Shell gateway toggle script used by the app workflow.
- `openclaw_toggle.applescript` and `openclaw_toggle.scpt`: macOS automation entry points for toggling OpenClaw.

## Development

```bash
cd lobster-desktop
npm install
npm run dev
```

## Build macOS App

```bash
cd lobster-desktop
npm run package:mac
```

The generated app bundle is written to `lobster-desktop/release/`.

## Core Features

- OpenClaw gateway status and quick controls.
- Configurable mail account workspace with web login flow.
- Four-column mail UI for folders, message list, message content, and OpenClaw conversation.
- Preset AI commands for unread mail triage, reply draft generation, topic clustering, and priority extraction.
- Local desktop packaging for macOS.

