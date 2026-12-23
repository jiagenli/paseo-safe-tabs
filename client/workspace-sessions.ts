export interface WorkspaceSession {
  readonly id: string;
  readonly workspaceId: string | null;
  readonly archivedAt?: string | null;
  readonly background: boolean;
  readonly parentAgentId?: string | null;
  readonly parentAgent?: { readonly id: string } | null;
  readonly labels?: Readonly<Record<string, string>> | null;
}

export function parentSessionId(agent: Pick<WorkspaceSession, "parentAgentId" | "parentAgent" | "labels">): string | null {
  return agent.parentAgent?.id || agent.parentAgentId || agent.labels?.["paseo.parent-agent-id"] || null;
}

export function isActiveWorkspaceSession(agent: WorkspaceSession, workspaceId: string): boolean {
  return agent.workspaceId === workspaceId && !agent.archivedAt && !agent.background;
}

/** All surfaces use this policy; only the popover supplies open tab IDs. */
export function workspaceSessionPredicate(input: {
  readonly workspaceId: string;
  readonly activeAgentIds: ReadonlySet<string>;
  readonly hiddenIds: ReadonlySet<string>;
  readonly openAgentIds?: ReadonlySet<string>;
}): (agent: WorkspaceSession) => boolean {
  return (agent) => {
    if (!isActiveWorkspaceSession(agent, input.workspaceId)) return false;
    const parentId = parentSessionId(agent);
    return !parentId ||
      !input.activeAgentIds.has(parentId) ||
      input.hiddenIds.has(agent.id) ||
      (input.openAgentIds?.has(agent.id) ?? false);
  };
}
