import type {
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginSidebarViewProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { BLANK_PANEL_ID } from "./shared/constants";
import { WorkspaceSessionsPanel } from "./client/blank-panel";
import { SafeTabsController, SafeTabsControllerContext } from "./client/controller";
import { HeaderSessionsPopover } from "./client/header-popover";
import { messages } from "./client/i18n";
import { SessionsSidebarView } from "./client/sidebar-view";
import { installWebTabProtection, showWebToast } from "./client/web";

function contributeWorkspaceHeaderButtons(
  client: PluginClientContext,
  controller: SafeTabsController,
  Content: (props: PluginButtonContentProps) => React.JSX.Element,
): () => void {
  const buttons = new Map<string, PluginButtonRegistration>();
  let releaseSubscription: (() => void) | null = null;
  let stopped = false;

  const computeLabel = (workspaceId: string): string | undefined => {
    let hiddenCount = 0;
    for (const id of controller.getHiddenIds()) {
      const record = controller.getAgent(id);
      if (record && !record.archivedAt && record.workspaceId === workspaceId) {
        hiddenCount += 1;
      }
    }
    return hiddenCount > 0 ? String(hiddenCount) : undefined;
  };

  const syncLabels = () => {
    for (const [workspaceId, reg] of buttons) {
      reg.update({ label: computeLabel(workspaceId) });
    }
  };

  const ensureButton = (workspace: {
    id: string;
    archivedAt?: string | null;
    background?: boolean;
  }) => {
    if (stopped) return;
    if (workspace.archivedAt || workspace.background) {
      buttons.get(workspace.id)?.remove();
      buttons.delete(workspace.id);
      return;
    }
    if (buttons.has(workspace.id)) return;
    const reg = client.addHeaderButton({
      id: "safe-tabs-sessions",
      workspaceId: workspace.id,
      button: {
        title: messages.message("contributions.headerButtonTitle"),
        icon: "Layers",
        label: computeLabel(workspace.id),
        behavior: {
          kind: "popover",
          Content,
        },
      },
    });
    buttons.set(workspace.id, reg);
  };

  const unsubscribeController = controller.subscribe(syncLabels);

  void client.paseo.workspaces
    .list({ subscribe: {} })
    .then(({ entries, subscription }) => {
      if (stopped) {
        subscription?.release();
        return;
      }
      releaseSubscription = () => subscription?.release();
      for (const ws of entries) ensureButton(ws);
      subscription?.subscribe({
        snapshot: ({ entries: snap }) => {
          const live = new Set(snap.map((ws) => ws.id));
          for (const id of [...buttons.keys()]) {
            if (!live.has(id)) {
              buttons.get(id)?.remove();
              buttons.delete(id);
            }
          }
          for (const ws of snap) ensureButton(ws);
        },
        update: (message) => {
          if (message.type !== "workspace_update") return;
          const payload = message.payload;
          if (payload.kind === "remove") {
            buttons.get(payload.id)?.remove();
            buttons.delete(payload.id);
          } else {
            ensureButton(payload.workspace);
          }
        },
      });
    })
    .catch(() => {
      // Host may reconnect later.
    });

  return () => {
    stopped = true;
    releaseSubscription?.();
    unsubscribeController();
    for (const reg of buttons.values()) {
      reg.remove();
    }
    buttons.clear();
  };
}

export default function contribute(client: PluginClientContext) {
  const controller = new SafeTabsController(client);
  const removeWebProtection = installWebTabProtection(controller, {
    formatReopenedToast: (title) =>
      client.i18n.t(messages, "toast.reopened", {
        title: title?.trim() || client.i18n.t(messages, "common.untitledSession"),
      }),
  });

  function WrappedSidebarView(props: PluginSidebarViewProps) {
    return (
      <SafeTabsControllerContext.Provider value={controller}>
        <SessionsSidebarView {...props} />
      </SafeTabsControllerContext.Provider>
    );
  }

  function WrappedBlankPanel(props: PluginWorkspacePanelProps) {
    return (
      <SafeTabsControllerContext.Provider value={controller}>
        <WorkspaceSessionsPanel {...props} />
      </SafeTabsControllerContext.Provider>
    );
  }

  function WrappedHeaderPopover(props: PluginButtonContentProps) {
    return (
      <SafeTabsControllerContext.Provider value={controller}>
        <HeaderSessionsPopover {...props} />
      </SafeTabsControllerContext.Provider>
    );
  }

  const removeSidebarView = client.addSidebarView({
    id: "sessions",
    title: messages.message("contributions.sidebarTitle"),
    description: messages.message("contributions.sidebarDescription"),
    Component: WrappedSidebarView,
  });

  const removeBlankPanel = client.addWorkspacePanel({
    id: BLANK_PANEL_ID,
    title: messages.message("contributions.blankPanelTitle"),
    icon: "AppWindow",
    locations: ["workspace"],
    Component: WrappedBlankPanel,
  });

  const removeHeaderButtons = contributeWorkspaceHeaderButtons(
    client,
    controller,
    WrappedHeaderPopover,
  );

  const removeHideCommand = client.addCommandCenterItem({
    id: "hide-agent-window",
    title: messages.message("contributions.hideCommandTitle"),
    icon: "EyeOff",
    keywords: ["close", "hide", "tab", "window", "关闭", "隐藏"],
    context: "agent",
    async onSelect({ workspace, agent }) {
      await controller.hideAgentWindow({
        workspaceId: workspace.id,
        agentId: agent.id,
      });
    },
  });

  const removeReopenCommand = client.addCommandCenterItem({
    id: "reopen-hidden-window",
    title: messages.message("contributions.reopenCommandTitle"),
    icon: "RotateCcw",
    keywords: ["reopen", "restore", "tab", "window", "恢复", "重开"],
    context: "workspace",
    async onSelect({ workspace }) {
      const reopened = await controller.reopenLastHidden(workspace.id);
      if (reopened) {
        showWebToast(
          client.i18n.t(messages, "toast.reopened", {
            title: reopened.title?.trim() || client.i18n.t(messages, "common.untitledSession"),
          }),
        );
      } else {
        showWebToast(client.i18n.t(messages, "toast.noHiddenWindows"));
      }
    },
  });

  const removeHideSlash = client.addSlashCommand({
    name: "hide",
    description: messages.message("contributions.hideSlashDescription"),
    argumentHint: "",
    context: "agent",
    async onSubmit({ workspace, agent }) {
      await controller.hideAgentWindow({
        workspaceId: workspace.id,
        agentId: agent.id,
      });
    },
  });

  return () => {
    removeHideSlash();
    removeReopenCommand();
    removeHideCommand();
    removeHeaderButtons();
    removeBlankPanel();
    removeSidebarView();
    removeWebProtection();
    controller.dispose();
  };
}
