import {
  useAgent,
  useAgents,
  useTranslation,
  useWorkspace,
  type AgentRef,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { Pressable, Text, View } from "react-native";
import { useHiddenAgentIds, useSafeTabsController } from "./controller";
import { messages } from "./i18n";
import { SubagentBadge } from "./subagent-badge";
import { useWorkspaceSessions } from "./use-workspace-sessions";
import { parentSessionId } from "./workspace-sessions";
import { reportActiveWorkspaceId } from "./web";

function SessionCard({
  reference,
  workspaceId,
  isHidden,
  theme,
}: {
  reference: AgentRef;
  workspaceId: string;
  isHidden: boolean;
  theme: PluginWorkspacePanelProps["theme"];
}) {
  const { t } = useTranslation(messages);
  const agent = useAgent(reference);
  const controller = useSafeTabsController();
  const subagents = useAgents({
    hosts: [reference.hostId],
    where: (item) => !item.background && item.parentAgent?.key === reference.key,
  });

  if (!agent) return null;

  const title = agent.title?.trim() || t("common.untitledSession");
  const running =
    agent.status === "running" ||
    agent.status === "initializing" ||
    agent.backgroundWork.count > 0;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("blank.reopenCardA11y", { title })}
      onPress={() => {
        void controller.showAgentWindow({
          workspaceId,
          agentId: agent.id,
        });
      }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 14,
        paddingVertical: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: isHidden ? theme.colors.surface0 : theme.colors.surface1,
      }}
    >
      <View
        style={{
          width: 6,
          height: 6,
          borderRadius: 3,
          backgroundColor: isHidden ? "transparent" : theme.colors.statusSuccess,
        }}
      />
      <View style={{ opacity: isHidden ? 0.5 : 1 }}>
        <ProviderIcon provider={agent.provider} hostId={agent.hostId} size={16} />
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <Text
          numberOfLines={1}
          style={{
            color: isHidden ? theme.colors.foregroundMuted : theme.colors.foreground,
            fontSize: 13,
            fontWeight: isHidden ? "500" : "600",
          }}
        >
          {title}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {running ? t("blank.statusRunning") : t("blank.statusIdle")}
          {subagents.length > 0 ? t("blank.subagentsMeta", { count: subagents.length }) : ""}
          {isHidden ? t("blank.hiddenMeta") : ""}
        </Text>
      </View>
      {parentSessionId(agent) ? <SubagentBadge theme={theme} /> : null}
      <Icon name="AppWindow" size={15} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

export function WorkspaceSessionsPanel({
  workspaceId,
  host,
  theme,
  layout,
}: PluginWorkspacePanelProps) {
  const { t } = useTranslation(messages);
  const controller = useSafeTabsController();
  const workspace = useWorkspace(workspaceId);
  const hiddenIds = useHiddenAgentIds();
  const sessions = useWorkspaceSessions(host.id, workspaceId, hiddenIds);

  useEffect(() => {
    reportActiveWorkspaceId(workspaceId);
    controller.noteWorkspaceId(workspaceId);
  }, [controller, workspaceId]);

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: theme.colors.surface0,
        padding: layout.compact ? 16 : 32,
      }}
    >
      <ScrollView
        contentContainerStyle={{
          maxWidth: 560,
          width: "100%",
          alignSelf: "center",
          gap: 16,
        }}
      >
        <View style={{ gap: 6 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: layout.compact ? 18 : 20,
              fontWeight: "600",
            }}
          >
            {workspace
              ? workspace.title?.trim() || workspace.name
              : t("common.currentWorkspace")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 }}>
            {t("blank.subtitle")}
          </Text>
        </View>

        {sessions.length > 0 ? (
          <View style={{ gap: 8 }}>
            {sessions.map((ref) => (
              <SessionCard
                key={ref.key}
                reference={ref}
                workspaceId={workspaceId}
                isHidden={hiddenIds.has(ref.id)}
                theme={theme}
              />
            ))}
          </View>
        ) : (
          <View
            style={{
              padding: 20,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              {t("blank.emptyWorkspace")}
            </Text>
          </View>
        )}
      </ScrollView>
    </View>
  );
}
