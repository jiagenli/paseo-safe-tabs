import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import {
  PluginWorkspaceUnavailableError,
  type PluginClientContext,
  type PluginLayoutTab,
  type PluginWorkspaceLayout,
  type PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";

type JsonValue = PluginAgentSnapshot["metadata"][string];
import { createContext, useContext, useEffect, useSyncExternalStore } from "react";
import {
  BLANK_PANEL_ID,
  HIDDEN_AT_METADATA_KEY,
  HIDDEN_METADATA_KEY,
  PASEO_AGENT_PANEL_ID,
  QUALIFIED_BLANK_PANEL_ID,
} from "../shared/constants";
import {
  captureLayoutFocusSnapshot,
  pickVisibleSiblingTab,
  planBlankClosures,
  planWorkspaceReconcile,
  type BlankTabResolution,
  resolveAgentVisibility,
  tabAgentId,
  type AgentVisibility,
  type LayoutFocusSnapshot,
  type ReconcileTrigger,
  type WorkspaceSyncState,
} from "./layout-policy";
import { observeListWithRetry } from "./observe";
import { isActiveWorkspaceSession, parentSessionId, workspaceSessionPredicate } from "./workspace-sessions";

export type TabCloseScope = "single" | "others" | "before" | "after";

export interface ObservedAgentRecord {
  readonly id: string;
  readonly workspaceId: string | null;
  readonly title: string | null;
  readonly archivedAt: string | null;
  readonly parentAgentId: string | null;
  readonly background: boolean;
  readonly metadata: Readonly<Record<string, JsonValue>>;
}

interface PendingOverride {
  readonly hidden: boolean;
  readonly hiddenAt: number;
  readonly expiresAt: number;
  readonly inFlight: boolean;
  readonly workspaceId: string | null;
}

const OVERRIDE_ECHO_TTL_MS = 8_000;
const JUST_HIDDEN_GUARD_MS = 400;
const CLOSING_TAB_TTL_MS = 600;
const EXTERNAL_WORKSPACE_NAVIGATION_GUARD_MS = 600;

function readMetadataHiddenAt(
  metadata: Readonly<Record<string, JsonValue>> | null | undefined,
): number | null {
  if (!metadata || metadata[HIDDEN_METADATA_KEY] !== true) return null;
  const raw = metadata[HIDDEN_AT_METADATA_KEY];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 1;
}

interface WorkspaceWatchEntry {
  readonly unsubscribe: () => void;
  syncState: WorkspaceSyncState;
  readonly placeholderBlankTabIds: Set<string>;
}

function runSafeLayoutAction<T>(
  label: string,
  action: () => T,
): { ok: true; value: T } | { ok: false; unavailable: boolean; error: unknown } {
  try {
    return { ok: true, value: action() };
  } catch (error) {
    if (error instanceof PluginWorkspaceUnavailableError) {
      return { ok: false, unavailable: true, error };
    }
    console.warn(`[paseo-safe-tabs] Layout action "${label}" failed:`, error);
    return { ok: false, unavailable: false, error };
  }
}

interface ScopedTabsResolution {
  readonly paneId: string | null;
  readonly tabs: readonly PluginLayoutTab[];
}

function resolveTabsInScope(
  state: PluginWorkspaceLayoutState,
  anchorTabId: string,
  scope: TabCloseScope,
): ScopedTabsResolution {
  const tabsById = new Map(state.tabs.map((tab) => [tab.id, tab]));
  const pane =
    state.panes.find((candidate) => candidate.tabIds.includes(anchorTabId)) ??
    (() => {
      const anchorTab = tabsById.get(anchorTabId);
      if (!anchorTab?.paneId) return undefined;
      return state.panes.find((candidate) => candidate.id === anchorTab.paneId);
    })();

  if (!pane) {
    if (scope === "single") {
      const singleTab = tabsById.get(anchorTabId);
      if (singleTab && singleTab.panelId !== QUALIFIED_BLANK_PANEL_ID) {
        return { paneId: singleTab.paneId, tabs: [singleTab] };
      }
    }
    return { paneId: null, tabs: [] };
  }

  const anchorIndex = pane.tabIds.indexOf(anchorTabId);
  if (anchorIndex < 0) {
    if (scope === "single") {
      const singleTab = tabsById.get(anchorTabId);
      if (singleTab && singleTab.panelId !== QUALIFIED_BLANK_PANEL_ID) {
        return { paneId: pane.id, tabs: [singleTab] };
      }
    }
    return { paneId: pane.id, tabs: [] };
  }

  let candidateIds: readonly string[];
  switch (scope) {
    case "single":
      candidateIds = [anchorTabId];
      break;
    case "others":
      candidateIds = pane.tabIds.filter((id) => id !== anchorTabId);
      break;
    case "before":
      candidateIds = pane.tabIds.slice(0, anchorIndex);
      break;
    case "after":
      candidateIds = pane.tabIds.slice(anchorIndex + 1);
      break;
  }

  const tabs = candidateIds
    .map((id) => tabsById.get(id))
    .filter(
      (tab): tab is PluginLayoutTab =>
        tab !== undefined && tab.panelId !== QUALIFIED_BLANK_PANEL_ID,
    );

  return { paneId: pane.id, tabs };
}

export class SafeTabsController {
  private readonly client: PluginClientContext;
  private readonly agents = new Map<string, ObservedAgentRecord>();
  private readonly knownWorkspaceByAgentId = new Map<string, string>();
  private readonly workspaceIds = new Set<string>();
  private readonly workspaceEntries = new Map<string, WorkspaceWatchEntry>();
  private readonly overrides = new Map<string, PendingOverride>();
  private readonly recentlyHiddenAt = new Map<string, number>();
  private readonly postHideGuardTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingRevealTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
  private readonly pendingClosingTabsUntil = new Map<string, Map<string, number>>();
  private readonly listeners = new Set<() => void>();
  private readonly lifetime = new AbortController();
  private releaseAgentSubscription: (() => void) | null = null;
  private overrideSweepTimer: ReturnType<typeof setTimeout> | null = null;
  private suppressLayoutReconcileDepth = 0;
  private snapshotReady = false;
  private hiddenSnapshot: ReadonlySet<string> = new Set();
  private revision = 0;
  private stopped = false;
  private externalWorkspaceNavigationUntil = 0;

  constructor(client: PluginClientContext) {
    this.client = client;
    this.startObservation();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getHiddenIds = (): ReadonlySet<string> => this.hiddenSnapshot;
  readonly getRevision = (): number => this.revision;

  getOpenAgentTabIds(workspaceId: string): ReadonlySet<string> {
    const state = this.availableLayout(workspaceId)?.get();
    if (!state) return new Set();
    const paneTabIds = new Set(state.panes.flatMap((pane) => pane.tabIds));
    return new Set(state.tabs.flatMap((tab) => {
      const id = tabAgentId(tab);
      const isShown = paneTabIds.has(tab.id) || state.focusedTabId === tab.id;
      return id && isShown && !this.isTabPendingClose(workspaceId, tab.id) ? [id] : [];
    }));
  }

  private notifySubscribers(): void {
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  private hiddenWorkspaceSessions(workspaceId: string): ObservedAgentRecord[] {
    const active = [...this.agents.values()].filter((agent) => isActiveWorkspaceSession(agent, workspaceId));
    const belongs = workspaceSessionPredicate({
      workspaceId,
      activeAgentIds: new Set(active.map((agent) => agent.id)),
      hiddenIds: this.hiddenSnapshot,
    });
    return active.filter((agent) => belongs(agent) && this.isHidden(agent.id));
  }

  isSnapshotReady(): boolean {
    return this.snapshotReady;
  }

  isHidden(agentId: string): boolean {
    return this.hiddenSnapshot.has(agentId);
  }

  getAgent(agentId: string): ObservedAgentRecord | undefined {
    return this.agents.get(agentId);
  }

  canManageAgent(agentId: string, workspaceHint?: string | null): boolean {
    if (!agentId) return false;
    if (this.agents.has(agentId) || this.knownWorkspaceByAgentId.has(agentId)) {
      return true;
    }
    if (this.findWorkspaceContainingAgentTab(agentId) !== null) {
      return true;
    }
    if (workspaceHint) {
      const layout = this.availableLayout(workspaceHint);
      if (layout && layout.get().tabs.some((tab) => tabAgentId(tab) === agentId)) {
        return true;
      }
    }
    return false;
  }

  hasHiddenSessions(): boolean {
    return this.hiddenSnapshot.size > 0;
  }

  countHiddenInWorkspace(workspaceId: string): number {
    if (!workspaceId) return 0;
    let hiddenCount = this.hiddenWorkspaceSessions(workspaceId).length;
    for (const id of this.hiddenSnapshot) {
      const record = this.agents.get(id);
      if (record) continue;
      const fallbackWorkspaceId =
        this.overrides.get(id)?.workspaceId ?? this.knownWorkspaceByAgentId.get(id) ?? null;
      if (fallbackWorkspaceId === workspaceId) {
        hiddenCount += 1;
      }
    }
    return hiddenCount;
  }

  listObservedWorkspaceIds(): readonly string[] {
    return [...this.workspaceIds];
  }

  noteWorkspaceId(workspaceId: string): void {
    if (!workspaceId || this.stopped) return;
    this.workspaceIds.add(workspaceId);
    this.ensureWorkspaceWatched(workspaceId);
    if (this.snapshotReady) {
      const entry = this.workspaceEntries.get(workspaceId);
      if (!entry || entry.syncState.kind === "awaiting-sync") {
        this.reconcileWorkspace(workspaceId, "server-sync");
      }
    }
  }

  resolveWorkspaceIdFromKey(workspaceKey: string): string | null {
    for (const id of this.workspaceIds) {
      if (workspaceKey === id || workspaceKey.endsWith(`:${id}`)) {
        return id;
      }
    }
    const colonIndex = workspaceKey.indexOf(":");
    const candidate = colonIndex >= 0 ? workspaceKey.slice(colonIndex + 1) : workspaceKey;
    if (candidate.length === 0) return null;
    return this.availableLayout(candidate) !== null ? candidate : null;
  }

  async handleSidebarWorkspaceClick(
    workspaceId: string,
    options: { wasAlreadyActive: boolean },
  ): Promise<boolean> {
    if (!options.wasAlreadyActive) return false;
    const state = this.availableLayout(workspaceId)?.get();
    const mainPaneIds = new Set(state?.panes.filter((pane) => pane.kind === "main").map((pane) => pane.id));
    if (state?.tabs.some((tab) => {
      // Explorer tabs can outlive their pane in the layout snapshot.
      if (tab.paneId !== null && !mainPaneIds.has(tab.paneId)) return false;
      if (tab.panelId === QUALIFIED_BLANK_PANEL_ID || this.isTabPendingClose(workspaceId, tab.id)) return false;
      const id = tabAgentId(tab);
      return id === null || this.resolveVisibility(id).kind === "visible";
    })) return false;

    const hidden = this.hiddenWorkspaceSessions(workspaceId);
    hidden.sort((a, b) => this.resolveHiddenAt(b) - this.resolveHiddenAt(a));

    let targetId: string | null = hidden[0]?.id ?? null;
    if (!targetId) {
      let bestFallback: { id: string; hiddenAt: number } | null = null;
      for (const id of this.hiddenSnapshot) {
        if (this.agents.has(id)) continue;
        const wsId =
          this.overrides.get(id)?.workspaceId ?? this.knownWorkspaceByAgentId.get(id) ?? null;
        if (wsId !== workspaceId) continue;
        const hiddenAt = this.overrides.get(id)?.hiddenAt ?? 0;
        if (!bestFallback || hiddenAt >= bestFallback.hiddenAt) {
          bestFallback = { id, hiddenAt };
        }
      }
      targetId = bestFallback?.id ?? null;
    }

    if (!targetId) return false;

    await this.showAgentWindow({ workspaceId, agentId: targetId });
    return true;
  }

  noteExternalWorkspaceNavigation(): void {
    if (!this.stopped) this.externalWorkspaceNavigationUntil = Date.now() + EXTERNAL_WORKSPACE_NAVIGATION_GUARD_MS;
  }

  clearExternalWorkspaceNavigation(): void {
    this.externalWorkspaceNavigationUntil = 0;
  }

  availableLayout(workspaceId: string): PluginWorkspaceLayout | null {
    if (!workspaceId) return null;
    try {
      const layout = this.client.workspaceLayout(workspaceId);
      const state = layout.get();
      return state.panes.length > 0 || state.tabs.length > 0 ? layout : null;
    } catch {
      return null;
    }
  }

  private safeLayout(workspaceId: string): PluginWorkspaceLayout | null {
    if (!workspaceId) return null;
    try {
      const layout = this.client.workspaceLayout(workspaceId);
      layout.get();
      return layout;
    } catch {
      return null;
    }
  }

  async hideAgentById(
    agentId: string,
    options?: { paneId?: string | null; workspaceHint?: string | null },
  ): Promise<boolean> {
    if (!agentId) return false;
    const fromAgent = this.agents.get(agentId)?.workspaceId ?? null;
    const fromKnown = fromAgent ? null : (this.knownWorkspaceByAgentId.get(agentId) ?? null);
    const fromTab =
      fromAgent || fromKnown ? null : this.findWorkspaceContainingAgentTab(agentId);
    const fromHint =
      !fromAgent &&
      !fromKnown &&
      !fromTab &&
      options?.workspaceHint &&
      this.availableLayout(options.workspaceHint)
        ? options.workspaceHint
        : null;
    const workspaceId = fromAgent ?? fromKnown ?? fromTab ?? fromHint;
    if (!workspaceId) return false;
    this.workspaceIds.add(workspaceId);
    this.knownWorkspaceByAgentId.set(agentId, workspaceId);
    return this.hideAgentWindow({
      workspaceId,
      agentId,
      paneId: options?.paneId,
    });
  }

  targetsAgentTabInScope(
    workspaceId: string,
    anchorTabId: string,
    scope: TabCloseScope,
  ): boolean {
    const layout = this.availableLayout(workspaceId);
    if (!layout) return false;
    const { tabs } = resolveTabsInScope(layout.get(), anchorTabId, scope);
    return tabs.some((tab) => tabAgentId(tab) !== null);
  }

  hideOrCloseTabsInScope(
    workspaceId: string,
    anchorTabId: string,
    scope: TabCloseScope,
  ): boolean {
    const layout = this.availableLayout(workspaceId);
    if (!layout) return false;
    const { paneId, tabs } = resolveTabsInScope(layout.get(), anchorTabId, scope);
    const agentIds: string[] = [];
    const nonAgentTabs: PluginLayoutTab[] = [];

    for (const tab of tabs) {
      const agentId = tabAgentId(tab);
      if (agentId !== null) {
        agentIds.push(agentId);
      } else {
        nonAgentTabs.push(tab);
      }
    }

    if (agentIds.length === 0) return false;

    const closingTabIds = new Set(nonAgentTabs.map((tab) => tab.id));
    void this.hideAgentBatch({
      workspaceId,
      agentIds,
      paneId,
      closingNonAgentTabIds: closingTabIds,
      closeNonAgentTabs: () => {
        for (const tab of nonAgentTabs) {
          runSafeLayoutAction("close-non-agent-tab", () => {
            layout.close(tab.id);
          });
        }
      },
    }).catch((err: unknown) => {
      console.warn("[paseo-safe-tabs] Scoped tab hide failed:", err);
    });
    return true;
  }

  async hideAgentWindow(input: {
    workspaceId: string;
    agentId: string;
    paneId?: string | null;
  }): Promise<boolean> {
    return this.hideAgentBatch({
      workspaceId: input.workspaceId,
      agentIds: [input.agentId],
      paneId: input.paneId ?? null,
    });
  }

  private async hideAgentBatch(input: {
    workspaceId: string;
    agentIds: readonly string[];
    paneId?: string | null;
    closingNonAgentTabIds?: ReadonlySet<string>;
    closeNonAgentTabs?: () => void;
  }): Promise<boolean> {
    const { workspaceId } = input;
    const uniqueAgentIds = [...new Set(input.agentIds.filter((id) => id.length > 0))];
    if (uniqueAgentIds.length === 0) return false;

    const now = Date.now();
    if (workspaceId) {
      this.workspaceIds.add(workspaceId);
    }

    const previousOverrides = new Map<string, PendingOverride | undefined>();
    const previousRecentlyHiddenAt = new Map<string, number | undefined>();
    const newlyHiddenIds: string[] = [];

    for (const agentId of uniqueAgentIds) {
      this.clearPendingRevealTimers(agentId);
      if (workspaceId) {
        this.knownWorkspaceByAgentId.set(agentId, workspaceId);
      }
      const existingRecord = this.agents.get(agentId);
      const existingOverride = this.overrides.get(agentId);
      previousOverrides.set(agentId, existingOverride);
      previousRecentlyHiddenAt.set(agentId, this.recentlyHiddenAt.get(agentId));

      const wasAlreadyHidden =
        this.hiddenSnapshot.has(agentId) &&
        existingOverride?.hidden !== false &&
        (existingOverride?.hidden === true ||
          readMetadataHiddenAt(existingRecord?.metadata) !== null);
      const hiddenAt = wasAlreadyHidden
        ? (existingOverride?.hiddenAt ?? readMetadataHiddenAt(existingRecord?.metadata) ?? now)
        : now;

      this.recentlyHiddenAt.set(agentId, now);
      this.overrides.set(agentId, {
        hidden: true,
        hiddenAt,
        expiresAt: now + OVERRIDE_ECHO_TTL_MS,
        inFlight: !wasAlreadyHidden,
        workspaceId: existingRecord?.workspaceId ?? workspaceId ?? null,
      });
      if (!wasAlreadyHidden) {
        newlyHiddenIds.push(agentId);
      }
    }

    if (input.closingNonAgentTabIds) {
      for (const tabId of input.closingNonAgentTabIds) {
        this.markTabPendingClose(workspaceId, tabId);
      }
    }

    this.recomputeSnapshot();

    const layout = this.availableLayout(workspaceId);
    if (layout) {
      this.ensureWorkspaceWatched(workspaceId, layout);
      let defocused = false;
      this.suppressLayoutReconcileDepth += 1;
      try {
        defocused = this.defocusHiddenAgentTabs(layout, new Set(uniqueAgentIds), {
          paneHint: input.paneId ?? null,
          closingTabIds: input.closingNonAgentTabIds,
        });
        if (defocused) {
          input.closeNonAgentTabs?.();
        }
      } finally {
        this.suppressLayoutReconcileDepth -= 1;
      }
      if (defocused) {
        this.refreshSyncedWorkspaceBaseline(workspaceId, layout);
      }

      if (!defocused) {
        for (const agentId of uniqueAgentIds) {
          const prevOverride = previousOverrides.get(agentId);
          if (prevOverride !== undefined) {
            this.overrides.set(agentId, prevOverride);
          } else {
            this.overrides.delete(agentId);
          }
          const prevRecent = previousRecentlyHiddenAt.get(agentId);
          if (prevRecent !== undefined) {
            this.recentlyHiddenAt.set(agentId, prevRecent);
          } else {
            this.recentlyHiddenAt.delete(agentId);
          }
        }
        if (input.closingNonAgentTabIds) {
          for (const tabId of input.closingNonAgentTabIds) {
            this.pendingClosingTabsUntil.get(workspaceId)?.delete(tabId);
          }
        }
        this.recomputeSnapshot();
        console.warn(
          "[paseo-safe-tabs] Aborted hiding session tab because pane focus could not move off the active session tab.",
          { workspaceId, agentIds: uniqueAgentIds },
        );
        return false;
      }
    } else {
      this.ensureWorkspaceWatched(workspaceId);
      input.closeNonAgentTabs?.();
    }

    for (const agentId of uniqueAgentIds) {
      this.schedulePostHideGuardCheck(workspaceId, agentId);
    }

    if (newlyHiddenIds.length === 0) return true;

    await Promise.all(
      newlyHiddenIds.map((agentId) =>
        this.persistHiddenMetadata(agentId, true, {
          [HIDDEN_METADATA_KEY]: true,
          [HIDDEN_AT_METADATA_KEY]: now,
        }),
      ),
    );
    return true;
  }

  async showAgentWindow(input: {
    workspaceId: string;
    agentId: string;
    paneId?: string | null;
    navigate?: () => void;
  }): Promise<void> {
    const { workspaceId, agentId, paneId, navigate } = input;
    const existingRecord = this.agents.get(agentId);
    const existingOverride = this.overrides.get(agentId);
    const wasHidden =
      this.hiddenSnapshot.has(agentId) ||
      existingOverride?.hidden === true ||
      readMetadataHiddenAt(existingRecord?.metadata) !== null;
    const mayBeHiddenOnServer = wasHidden || !this.snapshotReady;

    this.clearPostHideGuardTimer(agentId);
    this.clearPendingRevealTimers(agentId);
    this.recentlyHiddenAt.delete(agentId);

    if (workspaceId) {
      this.workspaceIds.add(workspaceId);
      this.knownWorkspaceByAgentId.set(agentId, workspaceId);
    }

    if (mayBeHiddenOnServer) {
      this.overrides.set(agentId, {
        hidden: false,
        hiddenAt: 0,
        expiresAt: Date.now() + OVERRIDE_ECHO_TTL_MS,
        inFlight: true,
        workspaceId: existingRecord?.workspaceId ?? workspaceId ?? null,
      });
      this.recomputeSnapshot();
    }

    if (navigate) {
      navigate();
    }

    const explicitlyRevealed = new Set([agentId]);
    const revealInLayout = () => {
      if (this.stopped || this.isHidden(agentId)) return;
      const layout = this.availableLayout(workspaceId);
      if (!layout) {
        this.ensureWorkspaceWatched(workspaceId);
        return;
      }
      this.ensureWorkspaceWatched(workspaceId, layout);
      this.suppressLayoutReconcileDepth += 1;
      try {
        const opened = runSafeLayoutAction("open-agent-panel", () =>
          layout.open(
            { panelId: PASEO_AGENT_PANEL_ID, params: { agentId } },
            paneId
              ? { placement: { type: "pane", paneId }, intent: "reveal" }
              : { intent: "reveal" },
          ),
        );
        if (opened.ok) {
          runSafeLayoutAction("focus-opened-agent-tab", () => {
            layout.focus(opened.value.tabId);
          });
        } else {
          const fallbackOpened = paneId
            ? runSafeLayoutAction("open-agent-panel-default", () =>
                layout.open(
                  { panelId: PASEO_AGENT_PANEL_ID, params: { agentId } },
                  { intent: "reveal" },
                ),
              )
            : null;
          if (fallbackOpened?.ok) {
            runSafeLayoutAction("focus-fallback-agent-tab", () => {
              layout.focus(fallbackOpened.value.tabId);
            });
          } else {
            const existing = layout.get().tabs.find((tab) => tabAgentId(tab) === agentId);
            if (existing) {
              runSafeLayoutAction("focus-existing-agent-tab", () => {
                layout.focus(existing.id);
              });
            }
          }
        }
        this.closeBlankPlaceholderTabs(layout, planBlankClosures({
          layoutState: layout.get(),
          explicitlyRevealedAgentIds: explicitlyRevealed,
          getAgentVisibility: (id) => this.resolveVisibility(id),
          isTabPendingClose: (id) => this.isTabPendingClose(workspaceId, id),
          isPlaceholderBlank: (id) => this.isPlaceholderBlank(workspaceId, id),
        }));
      } finally {
        this.suppressLayoutReconcileDepth -= 1;
      }
      this.refreshSyncedWorkspaceBaseline(workspaceId, layout);
    };

    revealInLayout();
    const timer50 = setTimeout(revealInLayout, 50);
    const timer180 = setTimeout(() => {
      this.pendingRevealTimers.delete(agentId);
      revealInLayout();
    }, 180);
    this.pendingRevealTimers.set(agentId, [timer50, timer180]);

    if (!mayBeHiddenOnServer) return;

    await this.persistHiddenMetadata(agentId, false, {
      [HIDDEN_METADATA_KEY]: null,
      [HIDDEN_AT_METADATA_KEY]: null,
    });
  }

  async reopenLastHidden(preferredWorkspaceId?: string | null): Promise<ObservedAgentRecord | null> {
    let best: { record: ObservedAgentRecord; hiddenAt: number } | null = null;
    for (const record of this.agents.values()) {
      if (!record.workspaceId || !isActiveWorkspaceSession(record, record.workspaceId)) continue;
      if (preferredWorkspaceId && record.workspaceId !== preferredWorkspaceId) continue;
      if (!this.isHidden(record.id)) continue;
      const hiddenAt = this.resolveHiddenAt(record);
      if (!best || hiddenAt >= best.hiddenAt) {
        best = { record, hiddenAt };
      }
    }

    for (const id of this.hiddenSnapshot) {
      if (this.agents.has(id)) continue;
      const override = this.overrides.get(id);
      const workspaceId = override?.workspaceId ?? this.knownWorkspaceByAgentId.get(id) ?? null;
      if (!workspaceId) continue;
      if (preferredWorkspaceId && workspaceId !== preferredWorkspaceId) continue;
      const hiddenAt = override?.hiddenAt ?? 0;
      if (!best || hiddenAt >= best.hiddenAt) {
        best = {
          record: {
            id,
            workspaceId,
            title: null,
            archivedAt: null,
            parentAgentId: null,
            background: false,
            metadata: {},
          },
          hiddenAt,
        };
      }
    }

    if (!best && preferredWorkspaceId) {
      return this.reopenLastHidden(null);
    }
    if (!best || !best.record.workspaceId) return null;

    await this.showAgentWindow({
      workspaceId: best.record.workspaceId,
      agentId: best.record.id,
    });
    return best.record;
  }

  dispose(): void {
    this.stopped = true;
    this.clearExternalWorkspaceNavigation();
    this.lifetime.abort();
    this.clearOverrideSweepTimer();
    for (const timer of this.postHideGuardTimers.values()) {
      clearTimeout(timer);
    }
    this.postHideGuardTimers.clear();
    for (const timers of this.pendingRevealTimers.values()) {
      for (const timer of timers) {
        clearTimeout(timer);
      }
    }
    this.pendingRevealTimers.clear();
    this.pendingClosingTabsUntil.clear();
    this.releaseAgentSubscription?.();
    this.releaseAgentSubscription = null;
    for (const entry of this.workspaceEntries.values()) {
      entry.unsubscribe();
    }
    this.workspaceEntries.clear();
    this.listeners.clear();
  }

  private resolveHiddenAt(record: ObservedAgentRecord): number {
    const override = this.overrides.get(record.id);
    if (override && (override.inFlight || override.expiresAt > Date.now())) {
      return override.hidden ? override.hiddenAt : 0;
    }
    return readMetadataHiddenAt(record.metadata) ?? 0;
  }

  private findWorkspaceContainingAgentTab(agentId: string): string | null {
    for (const workspaceId of this.workspaceIds) {
      const layout = this.availableLayout(workspaceId);
      if (!layout) continue;
      const hit = layout.get().tabs.find((tab) => tabAgentId(tab) === agentId);
      if (hit) return workspaceId;
    }
    return null;
  }

  private markTabPendingClose(workspaceId: string, tabId: string): void {
    let pending = this.pendingClosingTabsUntil.get(workspaceId);
    if (!pending) {
      pending = new Map();
      this.pendingClosingTabsUntil.set(workspaceId, pending);
    }
    pending.set(tabId, Date.now() + CLOSING_TAB_TTL_MS);
  }

  private isTabPendingClose(workspaceId: string, tabId: string): boolean {
    return (this.pendingClosingTabsUntil.get(workspaceId)?.get(tabId) ?? 0) > Date.now();
  }

  private prunePendingCloses(workspaceId: string, state: PluginWorkspaceLayoutState): void {
    const pending = this.pendingClosingTabsUntil.get(workspaceId);
    if (!pending) return;
    for (const [id, until] of pending) {
      if (until <= Date.now() || !state.tabs.some((tab) => tab.id === id)) pending.delete(id);
    }
    if (pending.size === 0) this.pendingClosingTabsUntil.delete(workspaceId);
  }

  private resolveVisibility(agentId: string): AgentVisibility {
    const record = this.agents.get(agentId);
    const override = this.overrides.get(agentId);
    return resolveAgentVisibility({
      agentId,
      snapshotReady: this.snapshotReady,
      archived: record?.archivedAt != null,
      hasActiveRecord: record !== undefined,
      metadataHiddenAt: readMetadataHiddenAt(record?.metadata),
      activeOverride: override && (override.inFlight || override.expiresAt > Date.now())
        ? override : null,
    });
  }

  private defocusHiddenAgentTabs(
    layout: PluginWorkspaceLayout,
    closingAgentIds: ReadonlySet<string>,
    options?: { paneHint?: string | null; closingTabIds?: ReadonlySet<string>; baseline?: LayoutFocusSnapshot },
  ): boolean {
    const state = layout.get();
    const closingTab = (tab: PluginLayoutTab) => {
      const id = tabAgentId(tab);
      return (id !== null && closingAgentIds.has(id)) ||
        options?.closingTabIds?.has(tab.id) || this.isTabPendingClose(layout.workspaceId, tab.id);
    };
    const visible = (tab: PluginLayoutTab) => {
      if (closingTab(tab) || tab.panelId === QUALIFIED_BLANK_PANEL_ID) return false;
      const id = tabAgentId(tab);
      if (id === null) return true;
      const visibility = this.resolveVisibility(id);
      return visibility.kind === "visible" ||
        (!this.snapshotReady && visibility.kind === "unknown" && !this.agents.get(id)?.archivedAt);
    };

    const moveFocus = (paneId: string | null, tabs: readonly PluginLayoutTab[], anchor: number) => {
      const previousIds = [paneId ? options?.baseline?.panes.get(paneId)?.activeTabId : null,
        options?.baseline?.focusedTabId];
      const previous = previousIds.map((id) => tabs.find((tab) => tab.id === id && visible(tab))).find(Boolean);
      const sibling = previous ?? pickVisibleSiblingTab({ orderedTabs: tabs, anchorIndex: anchor, isVisibleCandidate: visible });
      const target = sibling ?? tabs.find((tab) => tab.panelId === QUALIFIED_BLANK_PANEL_ID && !closingTab(tab));
      if (target) {
        runSafeLayoutAction("focus-sibling-tab", () => layout.focus(target.id));
        const after = layout.get();
        if (after.focusedTabId === target.id ||
          after.panes.some((pane) => pane.id === paneId && pane.activeTabId === target.id)) return;
      }
      let opened = runSafeLayoutAction("open-blank", () =>
        layout.open({ panelId: BLANK_PANEL_ID }, paneId
          ? { placement: { type: "pane", paneId }, intent: "reveal" }
          : { intent: "reveal" }),
      );
      if (!opened.ok && !opened.unavailable && paneId) {
        opened = runSafeLayoutAction("open-blank-default", () =>
          layout.open({ panelId: BLANK_PANEL_ID }, { intent: "reveal" }),
        );
      }
      if (opened.ok) {
        const { tabId } = opened.value;
        this.workspaceEntries.get(layout.workspaceId)?.placeholderBlankTabIds.add(tabId);
        runSafeLayoutAction("focus-blank-tab", () => layout.focus(tabId));
      }
    };

    const tabsById = new Map(state.tabs.map((tab) => [tab.id, tab]));
    for (const pane of state.panes) {
      if (pane.kind !== "main" || !pane.activeTabId) continue;
      const active = tabsById.get(pane.activeTabId);
      if (!active || !closingTab(active)) continue;
      const orderedTabs = pane.tabIds.map((id) => tabsById.get(id))
        .filter((tab): tab is PluginLayoutTab => tab !== undefined);
      moveFocus(pane.id, orderedTabs, orderedTabs.indexOf(active));
    }

    const after = layout.get();
    const focused = after.tabs.find((tab) => tab.id === after.focusedTabId);
    if (focused && closingTab(focused)) {
      const paneId = focused.paneId ?? options?.paneHint ?? after.focusedPaneId;
      const pane = after.panes.find((candidate) => candidate.id === paneId);
      const active = after.tabs.find((tab) => tab.id === pane?.activeTabId);
      const previous = after.tabs.find((tab) => tab.id === options?.baseline?.focusedTabId && visible(tab));
      if (previous) {
        runSafeLayoutAction("focus-previous-tab", () => layout.focus(previous.id));
      } else if (active && (visible(active) || (active.panelId === QUALIFIED_BLANK_PANEL_ID && !closingTab(active)))) {
        runSafeLayoutAction("focus-active-tab", () => layout.focus(active.id));
      } else if (!pane || active?.id !== focused.id) {
        const siblings = after.tabs.filter((tab) => tab.paneId === paneId);
        moveFocus(paneId, siblings, siblings.indexOf(focused));
      }
    }
    return this.verifyMainPanesDefocused(layout.get(), closingAgentIds);
  }

  private verifyMainPanesDefocused(
    after: PluginWorkspaceLayoutState,
    closingAgentIds: ReadonlySet<string>,
  ): boolean {
    const tabsById = new Map(after.tabs.map((tab) => [tab.id, tab]));

    if (after.focusedTabId) {
      const focusedTab = tabsById.get(after.focusedTabId);
      const focusedAgentId = focusedTab ? tabAgentId(focusedTab) : null;
      if (focusedAgentId !== null && closingAgentIds.has(focusedAgentId)) {
        return false;
      }
    }

    for (const pane of after.panes) {
      if (pane.kind !== "main" || !pane.activeTabId) continue;
      const activeTab = tabsById.get(pane.activeTabId);
      const activeAgentId = activeTab ? tabAgentId(activeTab) : null;
      if (activeAgentId !== null && closingAgentIds.has(activeAgentId)) {
        return false;
      }
    }

    return true;
  }

  private closeBlankPlaceholderTabs(
    layout: PluginWorkspaceLayout,
    resolutions: readonly BlankTabResolution[],
  ): void {
    for (const { blankTabId, focusSiblingTabId } of resolutions) {
      if (this.isTabPendingClose(layout.workspaceId, blankTabId)) continue;
      if (focusSiblingTabId) {
        runSafeLayoutAction("focus-blank-sibling", () => layout.focus(focusSiblingTabId));
      }
      const state = layout.get();
      if (state.focusedTabId === blankTabId || state.panes.some((pane) => pane.activeTabId === blankTabId)) continue;

      this.markTabPendingClose(layout.workspaceId, blankTabId);
      const closed = runSafeLayoutAction("close-blank-placeholder", () => layout.close(blankTabId));
      if (closed.ok) {
        this.workspaceEntries.get(layout.workspaceId)?.placeholderBlankTabIds.delete(blankTabId);
      } else {
        this.pendingClosingTabsUntil.get(layout.workspaceId)?.delete(blankTabId);
      }
    }
  }

  private ensureWorkspaceWatched(workspaceId: string, layout?: PluginWorkspaceLayout | null): void {
    if (this.workspaceEntries.has(workspaceId)) return;
    const resolved = layout ?? this.safeLayout(workspaceId);
    if (!resolved) return;
    const unsubscribe = resolved.subscribe(() => {
      if (this.workspaceEntries.has(workspaceId)) this.reconcileWorkspace(workspaceId, "layout-change");
      this.notifySubscribers();
    });
    const restoredBlankTabIds = resolved.get().tabs
      .filter((tab) => tab.panelId === QUALIFIED_BLANK_PANEL_ID)
      .map((tab) => tab.id);
    this.workspaceEntries.set(workspaceId, {
      unsubscribe,
      syncState: { kind: "awaiting-sync" },
      placeholderBlankTabIds: new Set(restoredBlankTabIds),
    });
  }

  private isPlaceholderBlank(workspaceId: string, tabId: string): boolean {
    return this.workspaceEntries.get(workspaceId)?.placeholderBlankTabIds.has(tabId) ?? false;
  }

  private async persistHiddenMetadata(
    agentId: string,
    expectedHidden: boolean,
    patch: Record<string, JsonValue>,
  ): Promise<void> {
    try {
      await this.client.paseo.agents.ref(agentId).setMetadata(patch);
      const activeOverride = this.overrides.get(agentId);
      if (activeOverride && activeOverride.hidden === expectedHidden) {
        const record = this.agents.get(agentId);
        const serverSynced =
          record !== undefined && (readMetadataHiddenAt(record.metadata) !== null) === expectedHidden;
        if (serverSynced) {
          this.overrides.delete(agentId);
        } else {
          this.overrides.set(agentId, {
            ...activeOverride,
            inFlight: false,
            expiresAt: Date.now() + OVERRIDE_ECHO_TTL_MS,
          });
        }
        this.recomputeSnapshot();
      }
    } catch (error) {
      console.warn("[paseo-safe-tabs] Failed to persist hidden metadata:", {
        agentId,
        expectedHidden,
        error,
      });
      const activeOverride = this.overrides.get(agentId);
      if (activeOverride && activeOverride.hidden === expectedHidden) {
        this.overrides.set(agentId, {
          ...activeOverride,
          inFlight: false,
          expiresAt: Number.POSITIVE_INFINITY,
        });
        this.scheduleOverrideExpirySweep();
      }
    }
  }

  private clearPostHideGuardTimer(agentId: string): void {
    const existing = this.postHideGuardTimers.get(agentId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.postHideGuardTimers.delete(agentId);
    }
  }

  private schedulePostHideGuardCheck(workspaceId: string, agentId: string): void {
    this.clearPostHideGuardTimer(agentId);
    const timer = setTimeout(() => {
      this.postHideGuardTimers.delete(agentId);
      if (this.stopped) return;
      this.reconcileWorkspace(workspaceId, "server-sync");
    }, JUST_HIDDEN_GUARD_MS + 25);
    this.postHideGuardTimers.set(agentId, timer);
  }

  private clearPendingRevealTimers(agentId: string): void {
    for (const timer of this.pendingRevealTimers.get(agentId) ?? []) clearTimeout(timer);
    this.pendingRevealTimers.delete(agentId);
  }

  private isWithinPostHideGuard(agentId: string): boolean {
    const hiddenAt = this.recentlyHiddenAt.get(agentId);
    return hiddenAt !== undefined && Date.now() - hiddenAt <= JUST_HIDDEN_GUARD_MS;
  }

  private refreshSyncedWorkspaceBaseline(workspaceId: string, layout: PluginWorkspaceLayout): void {
    const entry = this.workspaceEntries.get(workspaceId);
    if (!entry) return;
    const state = layout.get();
    const ready = this.snapshotReady && state.tabs.length > 0 &&
      this.verifyMainPanesDefocused(state, this.hiddenSnapshot);
    entry.syncState = ready
      ? { kind: "synced", baseline: captureLayoutFocusSnapshot(state) }
      : { kind: "awaiting-sync" };
  }

  private reconcileWorkspace(workspaceId: string, trigger: ReconcileTrigger): void {
    if (this.stopped || this.suppressLayoutReconcileDepth > 0) return;
    const entry = this.workspaceEntries.get(workspaceId);
    if (!entry) return;
    const layout = this.safeLayout(workspaceId);
    if (!layout) {
      entry.syncState = { kind: "awaiting-sync" };
      return;
    }
    const state = layout.get();
    this.prunePendingCloses(workspaceId, state);
    for (const tabId of entry.placeholderBlankTabIds) {
      if (!state.tabs.some((tab) => tab.id === tabId)) entry.placeholderBlankTabIds.delete(tabId);
    }
    const isExternalWorkspaceNavigation = Date.now() < this.externalWorkspaceNavigationUntil;
    const baseline = entry.syncState.kind === "synced" ? entry.syncState.baseline : undefined;
    const plan = planWorkspaceReconcile({
      layoutState: state,
      snapshotReady: this.snapshotReady,
      syncState: entry.syncState,
      trigger,
      isExternalWorkspaceNavigation,
      getAgentVisibility: (id) => this.resolveVisibility(id),
      isWithinPostHideGuard: (id) => this.isWithinPostHideGuard(id),
      isTabPendingClose: (id) => this.isTabPendingClose(workspaceId, id),
      isPlaceholderBlank: (id) => entry.placeholderBlankTabIds.has(id),
    });
    entry.syncState = plan.nextSyncState;
    if (!plan.defocusAgentIds.length && !plan.revealAgentIds.length && !plan.blankResolutions.length) return;
    for (const agentId of plan.rearmGuardAgentIds) this.schedulePostHideGuardCheck(workspaceId, agentId);
    this.suppressLayoutReconcileDepth += 1;
    try {
      for (const agentId of plan.revealAgentIds) void this.showAgentWindow({ workspaceId, agentId });
      if (plan.defocusAgentIds.length) this.defocusHiddenAgentTabs(layout, new Set(plan.defocusAgentIds), {
        baseline: isExternalWorkspaceNavigation ? baseline : undefined,
      });
      this.closeBlankPlaceholderTabs(layout, plan.blankResolutions);
    } finally {
      this.suppressLayoutReconcileDepth -= 1;
      this.refreshSyncedWorkspaceBaseline(workspaceId, layout);
    }
  }

  private clearOverrideSweepTimer(): void {
    if (this.overrideSweepTimer !== null) {
      clearTimeout(this.overrideSweepTimer);
      this.overrideSweepTimer = null;
    }
  }

  private scheduleOverrideExpirySweep(): void {
    this.clearOverrideSweepTimer();
    if (this.stopped) return;

    let earliestExpiry = Number.POSITIVE_INFINITY;
    for (const override of this.overrides.values()) {
      if (override.inFlight) continue;
      if (Number.isFinite(override.expiresAt) && override.expiresAt < earliestExpiry) {
        earliestExpiry = override.expiresAt;
      }
    }

    if (!Number.isFinite(earliestExpiry)) return;

    const delayMs = Math.max(10, earliestExpiry - Date.now() + 15);
    this.overrideSweepTimer = setTimeout(() => {
      this.overrideSweepTimer = null;
      if (this.stopped) return;
      this.recomputeSnapshot();
      for (const workspaceId of this.workspaceEntries.keys()) {
        this.reconcileWorkspace(workspaceId, "server-sync");
      }
    }, delayMs);
  }

  private recomputeSnapshot(recordsChanged = false): void {
    const now = Date.now();
    const next = new Set<string>();

    for (const [id, override] of this.overrides) {
      if (!override.inFlight && override.expiresAt <= now) {
        this.overrides.delete(id);
      }
    }

    this.scheduleOverrideExpirySweep();

    for (const [id, record] of this.agents) {
      if (record.archivedAt) continue;
      const override = this.overrides.get(id);
      if (override) {
        if (override.hidden) next.add(id);
        continue;
      }
      if (readMetadataHiddenAt(record.metadata) !== null) {
        next.add(id);
      }
    }

    for (const [id, override] of this.overrides) {
      if (override.hidden) {
        const record = this.agents.get(id);
        if (!record?.archivedAt) {
          next.add(id);
        }
      }
    }

    const hiddenChanged = !setsEqual(this.hiddenSnapshot, next);
    if (hiddenChanged) this.hiddenSnapshot = next;
    if (hiddenChanged || recordsChanged) this.notifySubscribers();
  }

  private upsertAgent(raw: {
    id: string;
    workspaceId?: string | null;
    title?: string | null;
    archivedAt?: string | null;
    parentAgentId?: string | null;
    background?: boolean;
    labels?: Record<string, string> | null;
    metadata?: Record<string, JsonValue> | null;
  }): void {
    const workspaceId = raw.workspaceId ?? null;
    if (workspaceId) {
      this.workspaceIds.add(workspaceId);
      this.knownWorkspaceByAgentId.set(raw.id, workspaceId);
      this.ensureWorkspaceWatched(workspaceId);
    }
    const record: ObservedAgentRecord = {
      id: raw.id,
      workspaceId,
      title: raw.title ?? null,
      archivedAt: raw.archivedAt ?? null,
      parentAgentId: parentSessionId(raw),
      background: raw.background ?? false,
      metadata: raw.metadata ?? {},
    };
    this.agents.set(raw.id, record);

    const override = this.overrides.get(raw.id);
    if (override) {
      const serverHidden = readMetadataHiddenAt(record.metadata) !== null;
      if (serverHidden === override.hidden) {
        this.overrides.delete(raw.id);
      }
    }
  }

  private startObservation(): void {
    this.releaseAgentSubscription = observeListWithRetry({
      signal: this.lifetime.signal,
      subscribe: (signal) =>
        this.client.paseo.agents.list({ subscribe: {}, signal }),
      onSnapshot: (snapEntries) => {
        this.agents.clear();
        for (const entry of this.workspaceEntries.values()) entry.syncState = { kind: "awaiting-sync" };
        for (const entry of snapEntries) {
          this.upsertAgent(entry.agent);
        }
        this.snapshotReady = true;
        this.recomputeSnapshot(true);
        for (const workspaceId of this.workspaceIds) {
          this.ensureWorkspaceWatched(workspaceId);
          this.reconcileWorkspace(workspaceId, "server-sync");
        }
      },
      onUpdate: (message) => {
        if (message.type !== "agent_update") return;
        const payload = message.payload;
        const agentId = payload.kind === "remove" ? payload.agentId : payload.agent.id;
        const affected = new Set<string>();
        const previous = this.agents.get(agentId)?.workspaceId;
        const known = this.knownWorkspaceByAgentId.get(agentId);
        if (previous) affected.add(previous);
        if (known) affected.add(known);
        if (payload.kind === "remove") {
          this.agents.delete(payload.agentId);
          this.overrides.delete(payload.agentId);
          this.knownWorkspaceByAgentId.delete(payload.agentId);
          this.recentlyHiddenAt.delete(payload.agentId);
          this.clearPostHideGuardTimer(payload.agentId);
          this.clearPendingRevealTimers(payload.agentId);
        } else {
          this.upsertAgent(payload.agent);
          if (payload.agent.workspaceId) affected.add(payload.agent.workspaceId);
        }
        this.recomputeSnapshot(true);
        if (!this.snapshotReady) return;
        for (const id of this.workspaceEntries.keys()) {
          if (!affected.has(id) && this.safeLayout(id)?.get().tabs.some((tab) => tabAgentId(tab) === agentId)) {
            affected.add(id);
          }
        }
        for (const id of affected) this.reconcileWorkspace(id, "server-sync");
      },
    });
  }
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const item of left) {
    if (!right.has(item)) return false;
  }
  return true;
}

export const SafeTabsControllerContext = createContext<SafeTabsController | null>(null);

export function useSafeTabsController(): SafeTabsController {
  const controller = useContext(SafeTabsControllerContext);
  if (!controller) {
    throw new Error("SafeTabsControllerContext is missing");
  }
  return controller;
}

export function useHiddenAgentIds(): ReadonlySet<string> {
  const controller = useSafeTabsController();
  return useSyncExternalStore(controller.subscribe, controller.getHiddenIds, controller.getHiddenIds);
}

export function useOpenAgentTabIds(workspaceId: string): ReadonlySet<string> {
  const controller = useSafeTabsController();
  useSyncExternalStore(controller.subscribe, controller.getRevision, controller.getRevision);
  useEffect(() => controller.noteWorkspaceId(workspaceId), [controller, workspaceId]);
  return controller.getOpenAgentTabIds(workspaceId);
}
