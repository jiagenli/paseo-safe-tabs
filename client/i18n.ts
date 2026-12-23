import { defineTranslations } from "@getpaseo/plugin/client";

export const messages = defineTranslations({
  resources: {
    en: {
      common: {
        untitledSession: "Untitled session",
        newSession: "New session",
        currentWorkspace: "Current workspace",
        cancel: "Cancel",
        archiveFailed: "Failed to archive",
        subagent: "Sub",
      },
      contributions: {
        sidebarTitle: "Session tree (safe tab close)",
        sidebarDescription:
          "Browse root sessions by project and workspace, click a session to reopen its tab, and archive only from the explicit archive icon.",
        blankPanelTitle: "Session overview",
        headerButtonTitle: "Session windows (open and hidden)",
        hideCommandTitle: "Hide current session window (keep active)",
        reopenCommandTitle: "Reopen last hidden session window",
        hideSlashDescription:
          "Hide this session tab without archiving the agent or detaching its subagents",
      },
      toast: {
        reopened: "Reopened window: {{title}}",
        noHiddenWindows: "No hidden session windows to reopen",
        archivedSession: "Archived session: {{title}}",
        archivedWorkspace: "Archived workspace: {{title}}",
      },
      sidebar: {
        openSessionA11y: "Open session {{title}}",
        archiveSessionA11y: "Archive session {{title}}",
        expandWorkspaceA11y: "Expand workspace sessions",
        collapseWorkspaceA11y: "Collapse workspace sessions",
        openWorkspaceA11y: "Open workspace {{title}}",
        archiveWorkspaceA11y: "Archive workspace {{title}}",
        newWorkspaceInProjectA11y: "New workspace in {{name}}",
        subagentBadge: "{{count}} sub",
        confirmWorkspaceTitle: "Archive workspace?",
        confirmSessionTitle: "Archive root session?",
        confirmWorkspaceBody:
          "Archive workspace \"{{title}}\" along with all of its sessions and terminals?",
        confirmSessionLead: "Archive session \"{{title}}\"?",
        confirmSessionRunning:
          "This session is still running. Archiving will stop its active process immediately.",
        confirmSessionSubagents:
          "This session owns {{total}} subagent(s) ({{running}} currently running). Archiving a parent session cascades to or detaches its subagents. To merely close the tab view, press Cmd/Ctrl+W or click the tab close button instead.",
        archivingButton: "Archiving…",
        confirmArchiveButton: "Archive",
      },
      blank: {
        subtitle:
          "All session tabs in this pane are hidden while background turns and subagent links stay active. Select the workspace in the sidebar, pick a session below, or press Cmd/Ctrl+Shift+T to restore.",
        reopenCardA11y: "Reopen session window {{title}}",
        statusRunning: "Running in background",
        statusIdle: "Idle",
        subagentsMeta: " · {{count}} subagent(s)",
        hiddenMeta: " · Window hidden",
        emptyWorkspace:
          "No active sessions in this workspace. Press Cmd/Ctrl+T or Cmd/Ctrl+Shift+A to start one.",
      },
      popover: {
        heading: "Workspace session windows",
        hiddenSummary: "{{count}} hidden",
        allVisible: "All visible",
        openWindowA11y: "Open session window {{title}}",
        hideWindowA11y: "Hide window {{title}}",
        restoreWindowA11y: "Restore window {{title}}",
        archiveSessionA11y: "Archive session {{title}}",
        sectionOpen: "Open · {{count}}",
        sectionHidden: "Hidden · {{count}}",
        stateHidden: "Hidden",
        stateOpen: "Open",
        empty: "No active sessions",
      },
    },
    "zh-CN": {
      common: {
        untitledSession: "未命名会话",
        newSession: "新会话",
        currentWorkspace: "当前工作区",
        cancel: "取消",
        archiveFailed: "归档失败",
        subagent: "子",
      },
      contributions: {
        sidebarTitle: "会话树（窗口与归档分离）",
        sidebarDescription:
          "按项目和工作区展示主会话列表，点击打开窗口，点击右侧归档图标才真正归档。",
        blankPanelTitle: "会话概览",
        headerButtonTitle: "会话窗口管理（已收起 / 打开中）",
        hideCommandTitle: "仅关闭当前会话窗口（不归档）",
        reopenCommandTitle: "恢复最近关闭的会话窗口",
        hideSlashDescription: "仅关闭当前会话窗口（保留运行态与子 Agent 关联，不归档）",
      },
      toast: {
        reopened: "已恢复窗口：{{title}}",
        noHiddenWindows: "当前没有已收起的会话窗口",
        archivedSession: "已归档会话：{{title}}",
        archivedWorkspace: "已归档工作区：{{title}}",
      },
      sidebar: {
        openSessionA11y: "打开会话 {{title}}",
        archiveSessionA11y: "归档会话 {{title}}",
        expandWorkspaceA11y: "展开工作区会话",
        collapseWorkspaceA11y: "折叠工作区会话",
        openWorkspaceA11y: "打开工作区 {{title}}",
        archiveWorkspaceA11y: "归档整个工作区 {{title}}",
        newWorkspaceInProjectA11y: "在 {{name}} 中新建工作区",
        subagentBadge: "{{count}} 子",
        confirmWorkspaceTitle: "归档工作区？",
        confirmSessionTitle: "确认归档主会话？",
        confirmWorkspaceBody: "确定归档工作区「{{title}}」及其下属的所有会话与终端吗？",
        confirmSessionLead: "确定要真正归档会话「{{title}}」吗？",
        confirmSessionRunning: "该主会话当前正在运行，归档会立即终止其进程。",
        confirmSessionSubagents:
          "该主会话关联了 {{total}} 个子 Agent（其中 {{running}} 个仍在运行），归档主会话会导致子 Agent 被连带归档或解除父子关联。如果只想关闭右侧窗口，请直接按 Cmd/Ctrl+W 或点标签 ×。",
        archivingButton: "归档中…",
        confirmArchiveButton: "确认归档",
      },
      blank: {
        subtitle:
          "会话窗口已收起（后台运行与子 Agent 关联完好保留）。点击左侧栏工作区、下方会话卡片，或按 Cmd/Ctrl+Shift+T 即可恢复原窗口。",
        reopenCardA11y: "重新打开会话窗口 {{title}}",
        statusRunning: "正在后台运行",
        statusIdle: "空闲待命",
        subagentsMeta: " · 关联 {{count}} 个子 Agent",
        hiddenMeta: " · 窗口已收起",
        emptyWorkspace: "当前工作区暂无活跃会话，按 Cmd/Ctrl+T 或 Cmd/Ctrl+Shift+A 新建对话。",
      },
      popover: {
        heading: "本工作区会话窗口",
        hiddenSummary: "{{count}} 个已收起",
        allVisible: "全部已显示",
        openWindowA11y: "打开会话窗口 {{title}}",
        hideWindowA11y: "仅收起窗口 {{title}}",
        restoreWindowA11y: "恢复窗口 {{title}}",
        archiveSessionA11y: "真正归档会话 {{title}}",
        sectionOpen: "打开中 · {{count}}",
        sectionHidden: "已收起 · {{count}}",
        stateHidden: "已收起",
        stateOpen: "打开中",
        empty: "暂无活跃会话",
      },
    },
  },
});
