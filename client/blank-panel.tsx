import {
  useAgent,
  useAgents,
  useTranslation,
  useWorkspace,
  useWorkspaceLayout,
  type AgentRef,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { Pressable, Text, View } from "react-native";
import { PASEO_AGENT_PANEL_ID } from "../shared/constants";
import { useHiddenAgentIds, useSafeTabsController } from "./controller";
import { messages } from "./i18n";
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
        backgroundColor: theme.colors.surface1,
      }}
    >
      <ProviderIcon provider={agent.provider} hostId={agent.hostId} size={16} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text
          numberOfLines={1}
          style={{
            color: theme.colors.foreground,
            fontSize: 13,
            fontWeight: "600",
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
      <Icon name="AppWindow" size={15} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

export function WorkspaceSessionsPanel({
  workspaceId,
  host,
  theme,
  layout,
  tab,
}: PluginWorkspacePanelProps) {
  const { t } = useTranslation(messages);
  const controller = useSafeTabsController();
  const workspace = useWorkspace(workspaceId);
  const hiddenIds = useHiddenAgentIds();
  const layoutState = useWorkspaceLayout(workspaceId, (state) => state);
  const rootAgents = useAgents({
    hosts: [host.id],
    where: (item) =>
      !item.background &&
      item.workspaceId === workspaceId &&
      (item.parentAgent === null || item.parentAgent.id === ""),
    orderBy: ["lastActivityAt", "desc"],
  });

  useEffect(() => {
    reportActiveWorkspaceId(workspaceId);
  }, [workspaceId]);

  const unhiddenSiblingAgentId = (() => {
    const selfTab = layoutState.tabs.find((candidate) => candidate.id === tab.id);
    if (!selfTab) return null;
    for (const sibling of layoutState.tabs) {
      if (sibling.id === tab.id || sibling.paneId !== selfTab.paneId) continue;
      if (
        sibling.panelId === PASEO_AGENT_PANEL_ID &&
        typeof sibling.params.agentId === "string" &&
        !hiddenIds.has(sibling.params.agentId)
      ) {
        return sibling.params.agentId;
      }
    }
    return null;
  })();

  useEffect(() => {
    if (!unhiddenSiblingAgentId) return;
    void controller.showAgentWindow({
      workspaceId,
      agentId: unhiddenSiblingAgentId,
    });
  }, [controller, unhiddenSiblingAgentId, workspaceId]);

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

        {rootAgents.length > 0 ? (
          <View style={{ gap: 8 }}>
            {rootAgents.map((ref) => (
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
