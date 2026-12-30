import type {
  PluginLayoutTab,
  PluginPane,
  PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import { PASEO_AGENT_PANEL_ID, QUALIFIED_BLANK_PANEL_ID } from "../shared/constants";

export type AgentVisibility =
  | { readonly kind: "unknown" }
  | { readonly kind: "hidden"; readonly hiddenAt: number }
  | { readonly kind: "visible" };

export interface ActiveVisibilityOverride {
  readonly hidden: boolean;
  readonly hiddenAt: number;
}

export interface PaneFocusSnapshot {
  readonly activeTabId: string | null;
  readonly activeAgentId: string | null;
}

export interface LayoutFocusSnapshot {
  readonly panes: ReadonlyMap<string, PaneFocusSnapshot>;
  readonly focusedTabId: string | null;
  readonly focusedAgentId: string | null;
}

export type WorkspaceSyncState =
  | { readonly kind: "awaiting-sync" }
  | { readonly kind: "synced"; readonly baseline: LayoutFocusSnapshot };

export type ReconcileTrigger = "server-sync" | "layout-change";

export interface BlankTabResolution {
  readonly blankTabId: string;
  readonly paneId: string | null;
  readonly focusSiblingTabId: string | null;
}

export interface WorkspaceReconcilePlan {
  readonly revealAgentIds: readonly string[];
  readonly defocusAgentIds: readonly string[];
  readonly rearmGuardAgentIds: readonly string[];
  readonly blankResolutions: readonly BlankTabResolution[];
  readonly nextSyncState: WorkspaceSyncState;
}

export function tabAgentId(tab: PluginLayoutTab): string | null {
  if (tab.panelId !== PASEO_AGENT_PANEL_ID) return null;
  const id = tab.params.agentId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

export function resolveAgentVisibility(input: {
  readonly agentId: string;
  readonly snapshotReady: boolean;
  readonly archived: boolean;
  readonly metadataHiddenAt: number | null;
  readonly hasActiveRecord: boolean;
  readonly activeOverride: ActiveVisibilityOverride | null;
}): AgentVisibility {
  if (input.archived) {
    return { kind: "unknown" };
  }
  if (input.activeOverride !== null) {
    return input.activeOverride.hidden
      ? { kind: "hidden", hiddenAt: input.activeOverride.hiddenAt }
      : { kind: "visible" };
  }
  if (!input.snapshotReady || !input.hasActiveRecord) {
    return { kind: "unknown" };
  }
  if (input.metadataHiddenAt !== null) {
    return { kind: "hidden", hiddenAt: input.metadataHiddenAt };
  }
  return { kind: "visible" };
}

export function captureLayoutFocusSnapshot(
  state: PluginWorkspaceLayoutState,
): LayoutFocusSnapshot {
  const tabsById = new Map(state.tabs.map((tab) => [tab.id, tab]));
  const panes = new Map<string, PaneFocusSnapshot>();

  for (const pane of state.panes) {
    const activeTab = pane.activeTabId ? tabsById.get(pane.activeTabId) : undefined;
    panes.set(pane.id, {
      activeTabId: pane.activeTabId,
      activeAgentId: activeTab ? tabAgentId(activeTab) : null,
    });
  }

  const focusedTab = state.focusedTabId ? tabsById.get(state.focusedTabId) : undefined;
  return {
    panes,
    focusedTabId: state.focusedTabId,
    focusedAgentId: focusedTab ? tabAgentId(focusedTab) : null,
  };
}

export function pickVisibleSiblingTab(input: {
  readonly orderedTabs: readonly PluginLayoutTab[];
  readonly anchorIndex: number;
  readonly isVisibleCandidate: (tab: PluginLayoutTab) => boolean;
}): PluginLayoutTab | null {
  for (let i = input.anchorIndex - 1; i >= 0; i -= 1) {
    const candidate = input.orderedTabs[i];
    if (candidate && input.isVisibleCandidate(candidate)) return candidate;
  }
  return input.orderedTabs.find(input.isVisibleCandidate) ?? null;
}

function didFocusTransitionCleanlyOntoHiddenAgent(input: {
  readonly baseline: LayoutFocusSnapshot;
  readonly layoutState: PluginWorkspaceLayoutState;
  readonly tab: PluginLayoutTab;
  readonly pane: PluginPane | null;
  readonly agentId: string;
  readonly isTabPendingClose: (tabId: string) => boolean;
}): boolean {
  const { baseline, layoutState, tab, pane, agentId } = input;
  if (pane !== null) {
    const previous = baseline.panes.get(pane.id);
    return pane.activeTabId === tab.id &&
      previous?.activeTabId != null &&
      !input.isTabPendingClose(previous.activeTabId) &&
      previous.activeTabId !== tab.id &&
      previous.activeAgentId !== agentId &&
      pane.tabIds.includes(previous.activeTabId);
  }

  return baseline.focusedTabId !== null &&
    !input.isTabPendingClose(baseline.focusedTabId) &&
    baseline.focusedTabId !== tab.id &&
    baseline.focusedAgentId !== agentId &&
    layoutState.tabs.some((candidate) => candidate.id === baseline.focusedTabId);
}

export function planWorkspaceReconcile(input: {
  readonly layoutState: PluginWorkspaceLayoutState;
  readonly snapshotReady: boolean;
  readonly syncState: WorkspaceSyncState;
  readonly trigger: ReconcileTrigger;
  readonly getAgentVisibility: (agentId: string) => AgentVisibility;
  readonly isWithinPostHideGuard: (agentId: string) => boolean;
  readonly isTabPendingClose: (tabId: string) => boolean;
  readonly isPlaceholderBlank: (tabId: string) => boolean;
  readonly explicitlyRevealedAgentIds?: ReadonlySet<string>;
  readonly isExternalWorkspaceNavigation?: boolean;
}): WorkspaceReconcilePlan {
  if (!input.snapshotReady || input.layoutState.tabs.length === 0) {
    return {
      revealAgentIds: [],
      defocusAgentIds: [],
      rearmGuardAgentIds: [],
      blankResolutions: [],
      nextSyncState: { kind: "awaiting-sync" },
    };
  }

  const tabsById = new Map(input.layoutState.tabs.map((tab) => [tab.id, tab]));
  const panesById = new Map(input.layoutState.panes.map((pane) => [pane.id, pane]));
  const activeTargets: { readonly tab: PluginLayoutTab; readonly pane: PluginPane | null }[] =
    [];
  const coveredTabIds = new Set<string>();

  for (const pane of input.layoutState.panes) {
    if (pane.kind !== "main" || !pane.activeTabId) continue;
    const activeTab = tabsById.get(pane.activeTabId);
    if (!activeTab) continue;
    activeTargets.push({ tab: activeTab, pane });
    coveredTabIds.add(activeTab.id);
  }

  if (input.layoutState.focusedTabId && !coveredTabIds.has(input.layoutState.focusedTabId)) {
    const focusedTab = tabsById.get(input.layoutState.focusedTabId);
    if (focusedTab) {
      const pane =
        focusedTab.paneId !== null ? (panesById.get(focusedTab.paneId) ?? null) : null;
      if (pane === null || pane.kind === "main") {
        activeTargets.push({ tab: focusedTab, pane });
      }
    }
  }

  const revealSet = new Set<string>();
  const defocusSet = new Set<string>();
  const rearmSet = new Set<string>();

  for (const { tab, pane } of activeTargets) {
    const agentId = tabAgentId(tab);
    if (!agentId) continue;
    const visibility = input.getAgentVisibility(agentId);
    if (visibility.kind !== "hidden") continue;

    if (input.isWithinPostHideGuard(agentId)) {
      defocusSet.add(agentId);
      rearmSet.add(agentId);
      continue;
    }

    const canReveal =
      !input.isExternalWorkspaceNavigation &&
      input.trigger === "layout-change" &&
      input.syncState.kind === "synced" &&
      didFocusTransitionCleanlyOntoHiddenAgent({
        baseline: input.syncState.baseline,
        layoutState: input.layoutState,
        tab,
        pane,
        agentId,
        isTabPendingClose: input.isTabPendingClose,
      });

    if (canReveal) {
      revealSet.add(agentId);
    } else {
      defocusSet.add(agentId);
    }
  }

  for (const agentId of defocusSet) {
    revealSet.delete(agentId);
  }

  return {
    revealAgentIds: [...revealSet],
    defocusAgentIds: [...defocusSet],
    rearmGuardAgentIds: [...rearmSet],
    blankResolutions: planBlankClosures({ ...input, defocusAgentIds: defocusSet }),
    nextSyncState: {
      kind: "synced",
      baseline: captureLayoutFocusSnapshot(input.layoutState),
    },
  };
}

export function planBlankClosures(input: {
  readonly layoutState: PluginWorkspaceLayoutState;
  readonly getAgentVisibility: (agentId: string) => AgentVisibility;
  readonly isTabPendingClose: (tabId: string) => boolean;
  readonly isPlaceholderBlank: (tabId: string) => boolean;
  readonly explicitlyRevealedAgentIds?: ReadonlySet<string>;
  readonly defocusAgentIds?: ReadonlySet<string>;
}): readonly BlankTabResolution[] {
  const tabsById = new Map(input.layoutState.tabs.map((tab) => [tab.id, tab]));
  const panesById = new Map(input.layoutState.panes.map((pane) => [pane.id, pane]));
  const blankResolutions: BlankTabResolution[] = [];
  for (const tab of input.layoutState.tabs) {
    if (
      tab.panelId !== QUALIFIED_BLANK_PANEL_ID ||
      !input.isPlaceholderBlank(tab.id) ||
      input.isTabPendingClose(tab.id)
    ) {
      continue;
    }
    const pane = tab.paneId !== null ? panesById.get(tab.paneId) : undefined;
    const paneOrderedTabs = pane
      ? pane.tabIds
          .map((id) => tabsById.get(id))
          .filter((candidate): candidate is PluginLayoutTab => candidate !== undefined)
      : input.layoutState.tabs.filter((candidate) => candidate.paneId === tab.paneId);

    const paneHasDefocus = paneOrderedTabs.some((candidate) => {
      const aid = tabAgentId(candidate);
      return aid !== null && input.defocusAgentIds?.has(aid);
    });
    if (paneHasDefocus) continue;

    const isVisibleCandidate = (other: PluginLayoutTab): boolean => {
      if (
        other.paneId !== tab.paneId ||
        other.id === tab.id ||
        input.isTabPendingClose(other.id) ||
        other.panelId === QUALIFIED_BLANK_PANEL_ID
      ) {
        return false;
      }
      const aid = tabAgentId(other);
      if (aid === null) return true;
      if (input.explicitlyRevealedAgentIds?.has(aid)) return true;
      return input.getAgentVisibility(aid).kind === "visible";
    };

    const isActiveBlank =
      pane?.activeTabId === tab.id || input.layoutState.focusedTabId === tab.id;
    const sibling = pickVisibleSiblingTab({
      orderedTabs: paneOrderedTabs,
      anchorIndex: isActiveBlank ? paneOrderedTabs.indexOf(tab) : 0,
      isVisibleCandidate,
    });
    if (!sibling) continue;

    blankResolutions.push({
      blankTabId: tab.id,
      paneId: tab.paneId,
      focusSiblingTabId: isActiveBlank ? sibling.id : null,
    });
  }

  return blankResolutions;
}
