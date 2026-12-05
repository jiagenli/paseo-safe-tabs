# paseo-safe-tabs

Close chat tabs in [Paseo](https://paseo.sh) without archiving parent sessions or breaking subagent orchestration.

## Why

Closing a root agent tab in Paseo archives the agent, stops its live runtime, and cascades to or detaches its subagents. When you use a root agent to coordinate subagents, closing its tab with `Cmd+W` or the tab `×` button interrupts the run and permanently drops subagent parent links.

`paseo-safe-tabs` turns tab close into a non-destructive window hide:

- Clicking the `×` button on an agent tab, middle-clicking an agent tab, choosing close actions from the tab context or switcher menu, running `/hide`, or pressing `Cmd+W` / `Ctrl+W` (`Alt+Shift+W` on Paseo Web) hides the tab view while keeping the agent and all subagent links active.
- Clicking the workspace row in Paseo's default sidebar (or pressing `Cmd+Shift+T` / `Ctrl+Shift+T`) restores the hidden window immediately.
- Clicking the explicit archive icon on the sidebar row archives the workspace or session as usual.
- Includes an optional **Session tree** sidebar view and a workspace header **Layers** popover for managing multiple root sessions in one workspace.

## Install

From GitHub:

```bash
paseo plugin add git:jiagenli/paseo-safe-tabs
```

From a local clone:

```bash
paseo plugin install /path/to/paseo-safe-tabs
```

## Recommended shortcut setup

1. Open **Settings → Shortcuts → Tabs & Panes** on each Paseo Desktop or browser client you connect from (shortcut overrides are stored per client).
2. Clear **Close current tab** (`Cmd+W` / `Ctrl+W`, or `Alt+Shift+W` on Paseo Web) so the shortcut hides the window without archiving.
3. Optional: clear or rebind **New terminal** (`Cmd+Shift+T` / `Ctrl+Shift+T`) to use it for reopening hidden session windows.

## Development

```bash
npm install
npm run typecheck
paseo plugin reload paseo-safe-tabs
```

## License

MIT
