import { useAgents } from "@getpaseo/plugin/client";
import { isActiveWorkspaceSession, workspaceSessionPredicate } from "./workspace-sessions";

export function useWorkspaceSessions(
  hostId: string,
  workspaceId: string,
  hiddenIds: ReadonlySet<string>,
  openAgentIds?: ReadonlySet<string>,
) {
  // Read all active members first so an in-workspace parent suppresses its
  // ordinary children, regardless of whether that parent has a tab open.
  const activeAgents = useAgents({
    hosts: [hostId],
    where: (agent) => isActiveWorkspaceSession(agent, workspaceId),
  });
  return useAgents({
    hosts: [hostId],
    where: workspaceSessionPredicate({
      workspaceId,
      activeAgentIds: new Set(activeAgents.map((agent) => agent.id)),
      hiddenIds,
      openAgentIds,
    }),
    orderBy: ["lastActivityAt", "desc"],
  });
}
