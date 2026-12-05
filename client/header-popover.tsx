import {
  useAgent,
  useAgents,
  usePaseo,
  useTranslation,
  type AgentRef,
  type PluginButtonContentProps,
} from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { Pressable, Text, View } from "react-native";
import { useHiddenAgentIds, useSafeTabsController } from "./controller";
import { messages } from "./i18n";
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
        <ProviderIcon provider={agent.provider} hostId={agent.hostId} size={14} />
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: theme.colors.foreground,
            fontSize: 12,
            opacity: isHidden ? 0.68 : 1,
          }}
        >
          {title}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {isHidden ? t("popover.stateHidden") : t("popover.stateOpen")}
        </Text>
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
          <Icon name="Eye" size={13} color={theme.colors.accent} />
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

  const hiddenCount = rootAgents.filter((ref) => hiddenIds.has(ref.id)).length;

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
        {rootAgents.length > 0 ? (
          rootAgents.map((ref) => (
            <PopoverAgentItem
              key={ref.key}
              reference={ref}
              workspaceId={workspaceId}
              isHidden={hiddenIds.has(ref.id)}
              close={close}
              theme={theme}
            />
          ))
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingVertical: 8 }}>
            {t("popover.empty")}
          </Text>
        )}
      </ScrollView>
    </View>
  );
}
