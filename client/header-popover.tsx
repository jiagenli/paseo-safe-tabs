import {
  useAgent,
  usePaseo,
  useTranslation,
  type AgentRef,
  type PluginButtonContentProps,
} from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { Pressable, Text, View } from "react-native";
import { useHiddenAgentIds, useOpenAgentTabIds, useSafeTabsController } from "./controller";
import { messages } from "./i18n";
import { SubagentBadge } from "./subagent-badge";
import { useWorkspaceSessions } from "./use-workspace-sessions";
import { parentSessionId } from "./workspace-sessions";
import { reportActiveWorkspaceId } from "./web";

function PopoverAgentItem({
  reference,
  workspaceId,
  isHidden,
  close,
  theme,
}: {
  reference: AgentRef;
  workspaceId: string;
  isHidden: boolean;
  close: () => void;
  theme: PluginButtonContentProps["theme"];
}) {
  const { t } = useTranslation(messages);
  const agent = useAgent(reference);
  const controller = useSafeTabsController();
  const paseo = usePaseo();
  const toast = useToast();

  if (!agent) return null;

  const title = agent.title?.trim() || t("common.untitledSession");

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingVertical: 6,
        paddingHorizontal: 8,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: isHidden ? "transparent" : theme.colors.border,
        backgroundColor: isHidden ? "transparent" : theme.colors.surface2,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("popover.openWindowA11y", { title })}
        onPress={() => {
          void controller.showAgentWindow({ workspaceId, agentId: agent.id });
          close();
        }}
        style={{
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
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
        <View style={{ opacity: isHidden ? 0.45 : 1 }}>
          <ProviderIcon provider={agent.provider} hostId={agent.hostId} size={14} />
        </View>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: isHidden ? theme.colors.foregroundMuted : theme.colors.foreground,
            fontSize: 12,
            fontWeight: isHidden ? "400" : "600",
          }}
        >
          {title}
        </Text>
        {parentSessionId(agent) ? <SubagentBadge theme={theme} /> : null}
      </Pressable>

      {!isHidden ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("popover.hideWindowA11y", { title })}
          onPress={() => {
            void controller.hideAgentWindow({ workspaceId, agentId: agent.id });
          }}
          style={{ padding: 4 }}
        >
          <Icon name="EyeOff" size={13} color={theme.colors.foregroundMuted} />
        </Pressable>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("popover.restoreWindowA11y", { title })}
          onPress={() => {
            void controller.showAgentWindow({ workspaceId, agentId: agent.id });
            close();
          }}
          style={{ padding: 4 }}
        >
          <Icon name="Eye" size={13} color={theme.colors.foregroundMuted} />
        </Pressable>
      )}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("popover.archiveSessionA11y", { title })}
        onPress={() => {
          void paseo.agents
            .ref(reference)
            .archive()
            .then(() => {
              toast.show(t("toast.archivedSession", { title }));
            })
            .catch((err: unknown) => {
              toast.error(err instanceof Error ? err.message : t("common.archiveFailed"));
            });
        }}
        style={{ padding: 4 }}
      >
        <Icon name="Archive" size={13} color={theme.colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}

export function HeaderSessionsPopover({
  workspaceId,
  host,
  theme,
  close,
}: PluginButtonContentProps) {
  const { t } = useTranslation(messages);
  const hiddenIds = useHiddenAgentIds();
  const openAgentIds = useOpenAgentTabIds(workspaceId);
  const sessions = useWorkspaceSessions(host.id, workspaceId, hiddenIds, openAgentIds);

  useEffect(() => {
    reportActiveWorkspaceId(workspaceId);
  }, [workspaceId]);

  const openAgents = sessions.filter((ref) => !hiddenIds.has(ref.id));
  const hiddenAgents = sessions.filter((ref) => hiddenIds.has(ref.id));
  const hiddenCount = hiddenAgents.length;

  const renderSection = (title: string, references: readonly AgentRef[]) => (
    <View style={{ gap: 4 }}>
      <Text
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600",
          paddingHorizontal: 4,
          paddingTop: 2,
        }}
      >
        {title}
      </Text>
      {references.map((ref) => (
        <PopoverAgentItem
          key={ref.key}
          reference={ref}
          workspaceId={workspaceId}
          isHidden={hiddenIds.has(ref.id)}
          close={close}
          theme={theme}
        />
      ))}
    </View>
  );

  return (
    <View
      style={{
        minWidth: 290,
        maxWidth: 360,
        maxHeight: 380,
        padding: 12,
        gap: 8,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
          {t("popover.heading")}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {hiddenCount > 0
            ? t("popover.hiddenSummary", { count: hiddenCount })
            : t("popover.allVisible")}
        </Text>
      </View>

      <ScrollView contentContainerStyle={{ gap: 4 }}>
        {sessions.length > 0 ? (
          <>
            {openAgents.length > 0
              ? renderSection(t("popover.sectionOpen", { count: openAgents.length }), openAgents)
              : null}
            {hiddenAgents.length > 0 ? (
              <View
                style={{
                  gap: 4,
                  marginTop: openAgents.length > 0 ? 4 : 0,
                  paddingTop: openAgents.length > 0 ? 8 : 0,
                  borderTopWidth: openAgents.length > 0 ? 1 : 0,
                  borderTopColor: theme.colors.border,
                }}
              >
                {renderSection(
                  t("popover.sectionHidden", { count: hiddenAgents.length }),
                  hiddenAgents,
                )}
              </View>
            ) : null}
          </>
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingVertical: 8 }}>
            {t("popover.empty")}
          </Text>
        )}
      </ScrollView>
    </View>
  );
}
