import type { PluginAgentSnapshot, PluginTheme } from "@getpaseo/plugin";
import {
  useAgent,
  useAgents,
  usePaseo,
  useProjects,
  useTranslation,
  useWorkspace,
  useWorkspaces,
  type AgentRef,
  type PluginSidebarViewProps,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ProviderIcon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useHiddenAgentIds, useSafeTabsController } from "./controller";
import { messages } from "./i18n";
import { SubagentBadge } from "./subagent-badge";
import { useWorkspaceSessions } from "./use-workspace-sessions";
import { parentSessionId } from "./workspace-sessions";
import { reportActiveWorkspaceId } from "./web";

interface PendingArchiveTarget {
  readonly kind: "agent";
  readonly ref: AgentRef;
  readonly title: string;
  readonly isRunning: boolean;
  readonly subagentCount: number;
  readonly runningSubagentCount: number;
}

interface PendingWorkspaceArchive {
  readonly kind: "workspace";
  readonly ref: WorkspaceRef;
  readonly title: string;
}

type ConfirmTarget = PendingArchiveTarget | PendingWorkspaceArchive;

function statusColor(agent: PluginAgentSnapshot, theme: PluginTheme): string {
  if (agent.attentionReason === "permission" || agent.requiresAttention) {
    return theme.colors.statusWarning;
  }
  if (agent.status === "error") {
    return theme.colors.statusDanger;
  }
  if (
    agent.status === "running" ||
    agent.status === "initializing" ||
    agent.backgroundWork.count > 0
  ) {
    return theme.colors.statusSuccess;
  }
  return theme.colors.foregroundMuted;
}

function isAgentBusy(agent: PluginAgentSnapshot): boolean {
  return (
    agent.status === "running" ||
    agent.status === "initializing" ||
    agent.backgroundWork.count > 0
  );
}

function AgentSidebarRow({
  reference,
  view,
  hiddenIds,
  onRequestArchive,
}: {
  reference: AgentRef;
  view: PluginSidebarViewProps;
  hiddenIds: ReadonlySet<string>;
  onRequestArchive: (target: PendingArchiveTarget) => void;
}) {
  const { t } = useTranslation(messages);
  const agent = useAgent(reference);
  const controller = useSafeTabsController();
  const subagents = useAgents({
    hosts: [reference.hostId],
    where: (item) => !item.background && item.parentAgent?.key === reference.key,
    orderBy: "createdAt",
  });
  const runningSubagents = useAgents({
    hosts: [reference.hostId],
    where: (item) =>
      !item.background &&
      item.parentAgent?.key === reference.key &&
      (item.status === "running" ||
        item.status === "initializing" ||
        item.backgroundWork.count > 0),
  });

  const isHidden = agent ? hiddenIds.has(agent.id) : false;
  const isSelected = view.active.agent?.key === reference.key && !isHidden;

  const handleOpen = useCallback(() => {
    if (!agent) return;
    void controller.showAgentWindow({
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      navigate: () => view.navigation.openAgent(reference),
    });
  }, [agent, controller, reference, view.navigation]);

  const handleArchivePress = useCallback(() => {
    if (!agent) return;
    onRequestArchive({
      kind: "agent",
      ref: reference,
      title: agent.title?.trim() || t("common.untitledSession"),
      isRunning: isAgentBusy(agent),
      subagentCount: subagents.length,
      runningSubagentCount: runningSubagents.length,
    });
  }, [agent, onRequestArchive, reference, runningSubagents.length, subagents.length, t]);

  if (!agent) return null;

  const dotColor = statusColor(agent, view.theme);
  const titleText = agent.title?.trim() || t("common.newSession");

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: 30,
        marginHorizontal: 6,
        marginVertical: 1,
        paddingLeft: 22,
        paddingRight: 6,
        borderRadius: 6,
        backgroundColor: isSelected ? view.theme.colors.surface2 : "transparent",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("sidebar.openSessionA11y", { title: titleText })}
        onPress={handleOpen}
        style={{
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          paddingVertical: 5,
        }}
      >
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            backgroundColor: dotColor,
          }}
        />
        <View style={{ opacity: isHidden ? 0.45 : 1 }}>
          <ProviderIcon provider={agent.provider} hostId={agent.hostId} size={13} />
        </View>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: isHidden ? view.theme.colors.foregroundMuted : view.theme.colors.foreground,
            fontSize: 12,
            lineHeight: 16,
          }}
        >
          {titleText}
        </Text>
        {parentSessionId(agent) ? <SubagentBadge theme={view.theme} /> : null}
        {subagents.length > 0 ? (
          <View
            style={{
              paddingHorizontal: 5,
              paddingVertical: 1,
              borderRadius: 4,
              backgroundColor: view.theme.colors.surface1,
              borderWidth: 1,
              borderColor: view.theme.colors.border,
            }}
          >
            <Text style={{ color: view.theme.colors.foregroundMuted, fontSize: 10 }}>
              {t("sidebar.subagentBadge", { count: subagents.length })}
            </Text>
          </View>
        ) : null}
        {isHidden ? (
          <Icon name="EyeOff" size={12} color={view.theme.colors.foregroundMuted} />
        ) : null}
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("sidebar.archiveSessionA11y", { title: titleText })}
        onPress={handleArchivePress}
        style={{
          padding: 5,
          borderRadius: 5,
          marginLeft: 2,
        }}
      >
        <Icon name="Archive" size={13} color={view.theme.colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}

function WorkspaceSection({
  reference,
  view,
  hiddenIds,
  onRequestArchive,
}: {
  reference: WorkspaceRef;
  view: PluginSidebarViewProps;
  hiddenIds: ReadonlySet<string>;
  onRequestArchive: (target: ConfirmTarget) => void;
}) {
  const { t } = useTranslation(messages);
  const workspace = useWorkspace(reference);
  const [collapsed, setCollapsed] = useState(false);

  const sessions = useWorkspaceSessions(reference.hostId, reference.id, hiddenIds);

  const isActiveWorkspace = view.active.workspace?.key === reference.key;

  if (!workspace || workspace.background) return null;

  const workspaceTitle = workspace.title?.trim() || workspace.name;

  return (
    <View style={{ marginBottom: 4 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: 30,
          marginHorizontal: 6,
          paddingHorizontal: 8,
          borderRadius: 6,
          backgroundColor:
            isActiveWorkspace && view.active.agent === null
              ? view.theme.colors.surface2
              : "transparent",
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            collapsed ? t("sidebar.expandWorkspaceA11y") : t("sidebar.collapseWorkspaceA11y")
          }
          onPress={() => setCollapsed((prev) => !prev)}
          style={{ padding: 3, marginRight: 3 }}
        >
          <Icon
            name={collapsed ? "ChevronRight" : "ChevronDown"}
            size={13}
            color={view.theme.colors.foregroundMuted}
          />
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("sidebar.openWorkspaceA11y", { title: workspaceTitle })}
          onPress={() => view.navigation.openWorkspace(reference)}
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingVertical: 5,
          }}
        >
          <Icon name="FolderGit2" size={13} color={view.theme.colors.foregroundMuted} />
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              color: view.theme.colors.foreground,
              fontSize: 12,
              fontWeight: "600",
              lineHeight: 16,
            }}
          >
            {workspaceTitle}
          </Text>
          {workspace.branch && workspace.branch !== workspaceTitle ? (
            <Text
              numberOfLines={1}
              style={{
                maxWidth: 90,
                color: view.theme.colors.foregroundMuted,
                fontSize: 11,
              }}
            >
              {workspace.branch}
            </Text>
          ) : null}
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("sidebar.archiveWorkspaceA11y", { title: workspaceTitle })}
          onPress={() =>
            onRequestArchive({
              kind: "workspace",
              ref: reference,
              title: workspaceTitle,
            })
          }
          style={{ padding: 5, borderRadius: 5 }}
        >
          <Icon name="Archive" size={13} color={view.theme.colors.foregroundMuted} />
        </Pressable>
      </View>

      {!collapsed
        ? sessions.map((agentRef) => (
            <AgentSidebarRow
              key={agentRef.key}
              reference={agentRef}
              view={view}
              hiddenIds={hiddenIds}
              onRequestArchive={onRequestArchive}
            />
          ))
        : null}
    </View>
  );
}

function ProjectGroup({
  reference,
  view,
  hiddenIds,
  onRequestArchive,
}: {
  reference: ProjectRef;
  view: PluginSidebarViewProps;
  hiddenIds: ReadonlySet<string>;
  onRequestArchive: (target: ConfirmTarget) => void;
}) {
  const workspaces = useWorkspaces({
    hosts: [reference.hostId],
    where: (ws) => !ws.background && ws.project.key === reference.key,
    orderBy: ["lastPromptAt", "desc"],
  });
  const paseo = usePaseo();

  if (workspaces.length === 0) return null;

  return (
    <View style={{ marginTop: 8 }}>
      <ProjectHeader
        reference={reference}
        view={view}
        onNewWorkspace={() => {
          paseo.projects.ref(reference).open();
        }}
      />
      {workspaces.map((wsRef) => (
        <WorkspaceSection
          key={wsRef.key}
          reference={wsRef}
          view={view}
          hiddenIds={hiddenIds}
          onRequestArchive={onRequestArchive}
        />
      ))}
    </View>
  );
}

function ProjectHeader({
  reference,
  view,
  onNewWorkspace,
}: {
  reference: ProjectRef;
  view: PluginSidebarViewProps;
  onNewWorkspace: () => void;
}) {
  const { t } = useTranslation(messages);
  const workspaces = useWorkspaces({
    hosts: [reference.hostId],
    where: (ws) => ws.project.key === reference.key,
  });
  const firstWorkspace = useWorkspace(workspaces[0] ?? reference);
  const name =
    firstWorkspace && "projectDisplayName" in firstWorkspace
      ? firstWorkspace.projectDisplayName
      : reference.id;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 14,
        paddingVertical: 4,
      }}
    >
      <Text
        numberOfLines={1}
        style={{
          flex: 1,
          color: view.theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600",
        }}
      >
        {name}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("sidebar.newWorkspaceInProjectA11y", { name })}
        onPress={onNewWorkspace}
        style={{ padding: 3 }}
      >
        <Icon name="Plus" size={13} color={view.theme.colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}

export function SessionsSidebarView(view: PluginSidebarViewProps) {
  const { t } = useTranslation(messages);
  const projects = useProjects({ orderBy: "displayName" });
  const hiddenIds = useHiddenAgentIds();
  const paseo = usePaseo();
  const toast = useToast();
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(null);
  const [archiving, setArchiving] = useState(false);

  useEffect(() => {
    reportActiveWorkspaceId(view.active.workspace?.id ?? null);
  }, [view.active.workspace?.id]);

  const handleRequestArchive = useCallback(
    (target: ConfirmTarget) => {
      if (
        target.kind === "workspace" ||
        target.isRunning ||
        target.subagentCount > 0
      ) {
        setConfirmTarget(target);
        return;
      }
      void paseo.agents
        .ref(target.ref)
        .archive()
        .then(() => {
          toast.show(t("toast.archivedSession", { title: target.title }));
        })
        .catch((err: unknown) => {
          toast.error(err instanceof Error ? err.message : t("common.archiveFailed"));
        });
    },
    [paseo, t, toast],
  );

  const executeConfirmedArchive = useCallback(async () => {
    if (!confirmTarget || archiving) return;
    setArchiving(true);
    try {
      if (confirmTarget.kind === "workspace") {
        await paseo.workspaces.ref(confirmTarget.ref).archive();
        toast.show(t("toast.archivedWorkspace", { title: confirmTarget.title }));
      } else {
        await paseo.agents.ref(confirmTarget.ref).archive();
        toast.show(t("toast.archivedSession", { title: confirmTarget.title }));
      }
      setConfirmTarget(null);
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : t("common.archiveFailed"));
    } finally {
      setArchiving(false);
    }
  }, [archiving, confirmTarget, paseo, t, toast]);

  const modalDescription = useMemo(() => {
    if (!confirmTarget) return "";
    if (confirmTarget.kind === "workspace") {
      return t("sidebar.confirmWorkspaceBody", { title: confirmTarget.title });
    }
    const parts: string[] = [t("sidebar.confirmSessionLead", { title: confirmTarget.title })];
    if (confirmTarget.isRunning) {
      parts.push(t("sidebar.confirmSessionRunning"));
    }
    if (confirmTarget.subagentCount > 0) {
      parts.push(
        t("sidebar.confirmSessionSubagents", {
          total: confirmTarget.subagentCount,
          running: confirmTarget.runningSubagentCount,
        }),
      );
    }
    return parts.join("\n\n");
  }, [confirmTarget, t]);

  return (
    <View style={{ flex: 1, backgroundColor: view.theme.colors.surface0 }}>
      <ScrollView contentContainerStyle={{ paddingBottom: 16 }}>
        {projects.map((projectRef) => (
          <ProjectGroup
            key={projectRef.key}
            reference={projectRef}
            view={view}
            hiddenIds={hiddenIds}
            onRequestArchive={handleRequestArchive}
          />
        ))}
      </ScrollView>

      <Modal
        title={
          confirmTarget?.kind === "workspace"
            ? t("sidebar.confirmWorkspaceTitle")
            : t("sidebar.confirmSessionTitle")
        }
        open={confirmTarget !== null}
        onOpenChange={(open) => {
          if (!open && !archiving) setConfirmTarget(null);
        }}
      >
        <Modal.Content>
          <Text
            style={{
              color: view.theme.colors.foreground,
              fontSize: 13,
              lineHeight: 20,
            }}
          >
            {modalDescription}
          </Text>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              gap: 10,
              marginTop: 8,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("common.cancel")}
              disabled={archiving}
              onPress={() => setConfirmTarget(null)}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: view.theme.colors.border,
                backgroundColor: view.theme.colors.surface1,
              }}
            >
              <Text style={{ color: view.theme.colors.foreground, fontSize: 13 }}>
                {t("common.cancel")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("sidebar.confirmArchiveButton")}
              disabled={archiving}
              onPress={() => {
                void executeConfirmedArchive();
              }}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 8,
                backgroundColor: view.theme.colors.statusDanger,
                opacity: archiving ? 0.6 : 1,
              }}
            >
              <Text style={{ color: "#ffffff", fontSize: 13, fontWeight: "600" }}>
                {archiving ? t("sidebar.archivingButton") : t("sidebar.confirmArchiveButton")}
              </Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
