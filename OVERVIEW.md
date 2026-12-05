Safe Tabs separates closing a chat tab from archiving an agent session. In Paseo, closing a root agent tab normally archives the session, stops its live process, and detaches or cascades to its subagents. Safe Tabs hides the tab view instead so background turns and parent-subagent links stay intact.

## How it works

On desktop and web, pressing the close button on an agent tab, running `/hide`, or pressing <kbd>Cmd+W</kbd> on macOS and <kbd>Ctrl+W</kbd> on Windows and Linux hides that tab chip and records a hidden flag in the agent's metadata. Non-agent tabs such as files, diffs, terminals, and browsers keep their built-in close behavior.

When every session tab in a pane is hidden, Safe Tabs opens a session overview panel in that pane. To restore a hidden window:

- Click the workspace row in Paseo's default sidebar.
- Press <kbd>Cmd+Shift+T</kbd> on macOS or <kbd>Ctrl+Shift+T</kbd> on Windows and Linux to reopen the most recently hidden window.
- Open the **Layers** popover in the workspace header, or pick the session in the optional **Session tree** sidebar view.

Archiving stays explicit. Click the archive icon on a workspace row in Paseo's default sidebar, or use the archive icon in the **Layers** popover or **Session tree** sidebar view. When a session is running or owns subagents, the sidebar view asks for confirmation before archiving.

## Setup

Requires Paseo 0.19.1 or later. The interface follows the app language in English and Simplified Chinese.

1. Open **Settings → Shortcuts → Tabs & Panes**, find **Close current tab**, and select **Clear** so <kbd>Cmd+W</kbd> and <kbd>Ctrl+W</kbd> hide agent windows instead of triggering Paseo's built-in archive action.
2. Optional. Clear or rebind **New terminal** if you want <kbd>Cmd+Shift+T</kbd> and <kbd>Ctrl+Shift+T</kbd> to reopen the most recently hidden session window.
3. Optional. Open **Settings → Sidebar → Sidebar view** and select **Session tree (safe tab close)** if you manage multiple root sessions inside one workspace.

## Data and permissions

Safe Tabs runs in the Paseo client using Paseo's existing host connection. It reads active projects, workspaces, and agents, and writes two metadata keys on hidden agents: `safeTabs.hidden` and `safeTabs.hiddenAt`. It makes no external network requests, reads no local files or credentials, and runs no shell commands.

Tab strip hiding and keyboard or pointer interception apply on desktop and web clients. On iOS and Android, the `/hide` command, Command Center actions, header popover, and sidebar view remain available.
