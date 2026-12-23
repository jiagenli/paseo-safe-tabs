import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { messages } from "./i18n";

export function SubagentBadge({ theme }: { theme: PluginTheme }) {
  const { t } = useTranslation(messages);
  return (
    <View style={{
      paddingHorizontal: 5,
      paddingVertical: 1,
      borderRadius: 4,
      backgroundColor: theme.colors.surface1,
      borderWidth: 1,
      borderColor: theme.colors.border,
    }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
        {t("common.subagent")}
      </Text>
    </View>
  );
}
