import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import {
  PluginWorkspaceUnavailableError,
  type PluginClientContext,
  type PluginLayoutTab,
  type PluginWorkspaceLayout,
  type PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";

type JsonValue = PluginAgentSnapshot["metadata"][string];
import { createContext, useContext, useSyncExternalStore } from "react";
import {
  BLANK_PANEL_ID,
  HIDDEN_AT_METADATA_KEY,
  HIDDEN_METADATA_KEY,
  PASEO_AGENT_PANEL_ID,
  QUALIFIED_BLANK_PANEL_ID,
} from "../shared/constants";
import { observeListWithRetry } from "./observe";

export type TabCloseScope = "single" | "others" | "before" | "after";

export interface ObservedAgentRecord {
  readonly id: string;
  readonly workspaceId: string | null;
  readonly title: string | null;
  readonly archivedAt: string | null;
  readonly parentAgentId: string | null;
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

function readMetadataHiddenAt(
  metadata: Readonly<Record<string, JsonValue>> | null | undefined,
): number | null {
  if (!metadata || metadata[HIDDEN_METADATA_KEY] !== true) return null;
  const raw = metadata[HIDDEN_AT_METADATA_KEY];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 1;
}

function tabAgentId(tab: PluginLayoutTab): string | null {
  if (tab.panelId !== PASEO_AGENT_PANEL_ID) return null;
  const id = tab.params.agentId;
  return typeof id === "string" && id.length > 0 ? id : null;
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
  private readonly watchedWorkspaces = new Map<string, () => void>();
  private readonly overrides = new Map<string, PendingOverride>();
  private readonly recentlyHiddenAt = new Map<string, number>();
  private readonly postHideGuardTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingClosingTabsUntil = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly lifetime = new AbortController();
  private releaseAgentSubscription: (() => void) | null = null;
  private overrideSweepTimer: ReturnType<typeof setTimeout> | null = null;
  private suppressLayoutReconcileDepth = 0;
  private hiddenSnapshot: ReadonlySet<string> = new Set();
  private stopped = false;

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
    let hiddenCount = 0;
    for (const id of this.hiddenSnapshot) {
      const record = this.agents.get(id);
      if (record) {
        if (!record.archivedAt && !record.parentAgentId && record.workspaceId === workspaceId) {
          hiddenCount += 1;
        }
        continue;
      }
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

  getKnownWorkspaceIds(): readonly string[] {
    return this.listObservedWorkspaceIds();
  }

  noteWorkspaceId(workspaceId: string): void {
    if (!workspaceId || this.stopped) return;
    this.workspaceIds.add(workspaceId);
    this.ensureWorkspaceWatched(workspaceId);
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
    const rootAgents: ObservedAgentRecord[] = [];
    for (const record of this.agents.values()) {
      if (record.archivedAt || record.parentAgentId) continue;
      if (record.workspaceId === workspaceId) {
        rootAgents.push(record);
      }
    }

    const visible = rootAgents.filter((record) => !this.isHidden(record.id));
    const hidden = rootAgents
      .filter((record) => this.isHidden(record.id))
      .sort((a, b) => this.resolveHiddenAt(b) - this.resolveHiddenAt(a));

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

    if (visible.length === 0 || options.wasAlreadyActive) {
      await this.showAgentWindow({ workspaceId, agentId: targetId });
      return true;
    }
    return false;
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

  safeLayout(workspaceId: string): PluginWorkspaceLayout | null {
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
        this.pendingClosingTabsUntil.set(tabId, now + CLOSING_TAB_TTL_MS);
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
            this.pendingClosingTabsUntil.delete(tabId);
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

    this.clearPostHideGuardTimer(agentId);
    this.recentlyHiddenAt.delete(agentId);

    if (workspaceId) {
      this.workspaceIds.add(workspaceId);
      this.knownWorkspaceByAgentId.set(agentId, workspaceId);
    }

    if (wasHidden) {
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

    const revealInLayout = () => {
      if (this.stopped) return;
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
        this.closeBlankPlaceholderTabs(layout);
      } finally {
        this.suppressLayoutReconcileDepth -= 1;
      }
    };

    revealInLayout();
    setTimeout(revealInLayout, 50);
    setTimeout(revealInLayout, 180);

    if (!wasHidden) return;

    await this.persistHiddenMetadata(agentId, false, {
      [HIDDEN_METADATA_KEY]: null,
      [HIDDEN_AT_METADATA_KEY]: null,
    });
  }

  async reopenLastHidden(preferredWorkspaceId?: string | null): Promise<ObservedAgentRecord | null> {
    let best: { record: ObservedAgentRecord; hiddenAt: number } | null = null;
    for (const record of this.agents.values()) {
      if (record.archivedAt || !record.workspaceId) continue;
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
    this.lifetime.abort();
    this.clearOverrideSweepTimer();
    for (const timer of this.postHideGuardTimers.values()) {
      clearTimeout(timer);
    }
    this.postHideGuardTimers.clear();
    this.pendingClosingTabsUntil.clear();
    this.releaseAgentSubscription?.();
    this.releaseAgentSubscription = null;
    for (const unsub of this.watchedWorkspaces.values()) {
      unsub();
    }
    this.watchedWorkspaces.clear();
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

  private isTabPendingClose(tabId: string): boolean {
    const until = this.pendingClosingTabsUntil.get(tabId);
    if (until === undefined) return false;
    if (until <= Date.now()) {
      this.pendingClosingTabsUntil.delete(tabId);
      return false;
    }
    return true;
  }

  private isAgentMarkedHiddenOrClosing(
    agentId: string,
    closingAgentIds: ReadonlySet<string>,
  ): boolean {
    if (closingAgentIds.has(agentId)) return true;
    if (this.hiddenSnapshot.has(agentId)) return true;
    const override = this.overrides.get(agentId);
    if (override && (override.inFlight || override.expiresAt > Date.now())) {
      return override.hidden;
    }
    return false;
  }

  private defocusHiddenAgentTabs(
    layout: PluginWorkspaceLayout,
    closingAgentIds: ReadonlySet<string>,
    options?: {
      paneHint?: string | null;
      closingTabIds?: ReadonlySet<string>;
    },
  ): boolean {
    const state = layout.get();
    const paneHint = options?.paneHint ?? null;
    const closingTabIds = options?.closingTabIds ?? new Set<string>();

    const matchingTabs = state.tabs.filter((tab) => {
      const aid = tabAgentId(tab);
      return aid !== null && closingAgentIds.has(aid);
    });

    if (matchingTabs.length === 0) {
      return true;
    }

    const affectedPaneIds = new Set<string>();
    for (const tab of matchingTabs) {
      if (tab.paneId) {
        affectedPaneIds.add(tab.paneId);
      }
    }
    if (affectedPaneIds.size === 0) {
      const fallbackPaneId = paneHint ?? state.focusedPaneId;
      if (fallbackPaneId) {
        affectedPaneIds.add(fallbackPaneId);
      }
    }

    if (affectedPaneIds.size === 0) {
      const opened = runSafeLayoutAction("open-blank-no-pane", () =>
        layout.open({ panelId: BLANK_PANEL_ID }, { intent: "reveal" }),
      );
      if (opened.ok) {
        runSafeLayoutAction("focus-blank-no-pane", () => {
          layout.focus(opened.value.tabId);
        });
      }
      return this.verifyMainPanesDefocused(layout, closingAgentIds);
    }

    const tabsById = new Map(state.tabs.map((tab) => [tab.id, tab]));

    for (const targetPaneId of affectedPaneIds) {
      const pane = state.panes.find((candidate) => candidate.id === targetPaneId);
      if (!pane) continue;

      const activeTab = pane.activeTabId ? tabsById.get(pane.activeTabId) : undefined;
      const activeAgentId = activeTab ? tabAgentId(activeTab) : null;
      const activeRemainsVisible =
        activeTab !== undefined &&
        !closingTabIds.has(activeTab.id) &&
        !this.isTabPendingClose(activeTab.id) &&
        activeTab.panelId !== QUALIFIED_BLANK_PANEL_ID &&
        (activeAgentId === null ||
          !this.isAgentMarkedHiddenOrClosing(activeAgentId, closingAgentIds));

      if (activeRemainsVisible) {
        continue;
      }

      const orderedTabs = pane.tabIds
        .map((id) => tabsById.get(id))
        .filter((tab): tab is PluginLayoutTab => tab !== undefined);

      const firstClosingIndex = orderedTabs.findIndex((tab) => {
        const aid = tabAgentId(tab);
        return (
          (aid !== null && closingAgentIds.has(aid)) ||
          closingTabIds.has(tab.id) ||
          this.isTabPendingClose(tab.id)
        );
      });

      const visibleCandidates = orderedTabs.filter((tab) => {
        if (closingTabIds.has(tab.id) || this.isTabPendingClose(tab.id)) return false;
        if (tab.panelId === QUALIFIED_BLANK_PANEL_ID) return false;
        const candidateAgentId = tabAgentId(tab);
        return (
          candidateAgentId === null ||
          !this.isAgentMarkedHiddenOrClosing(candidateAgentId, closingAgentIds)
        );
      });

      let switchedToSibling = false;
      if (visibleCandidates.length > 0) {
        const preferred =
          firstClosingIndex > 0
            ? (orderedTabs
                .slice(0, firstClosingIndex)
                .reverse()
                .find((tab) => visibleCandidates.some((v) => v.id === tab.id)) ??
              visibleCandidates[0])
            : visibleCandidates[0];
        if (preferred) {
          const focused = runSafeLayoutAction("focus-sibling-tab", () => {
            layout.focus(preferred.id);
          });
          if (focused.ok) {
            const refreshedPane = layout
              .get()
              .panes.find((candidate) => candidate.id === pane.id);
            if (refreshedPane?.activeTabId === preferred.id) {
              switchedToSibling = true;
              this.closeBlankPlaceholderTabs(layout, pane.id);
            }
          }
        }
      }

      if (!switchedToSibling && pane.kind === "main") {
        let opened = runSafeLayoutAction("open-blank-in-pane", () =>
          layout.open(
            { panelId: BLANK_PANEL_ID },
            { placement: { type: "pane", paneId: pane.id }, intent: "reveal" },
          ),
        );
        if (!opened.ok && !opened.unavailable) {
          opened = runSafeLayoutAction("open-blank-default", () =>
            layout.open({ panelId: BLANK_PANEL_ID }, { intent: "reveal" }),
          );
        }
        if (opened.ok) {
          runSafeLayoutAction("focus-blank-tab", () => {
            layout.focus(opened.value.tabId);
          });
        }
      }
    }

    return this.verifyMainPanesDefocused(layout, closingAgentIds);
  }

  private verifyMainPanesDefocused(
    layout: PluginWorkspaceLayout,
    closingAgentIds: ReadonlySet<string>,
  ): boolean {
    const after = layout.get();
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
    onlyPaneId?: string | null,
  ): void {
    const state = layout.get();
    const openTabIds = new Set(state.tabs.map((tab) => tab.id));
    for (const pendingId of this.pendingClosingTabsUntil.keys()) {
      if (!openTabIds.has(pendingId)) {
        this.pendingClosingTabsUntil.delete(pendingId);
      }
    }

    for (const tab of state.tabs) {
      if (tab.panelId !== QUALIFIED_BLANK_PANEL_ID) continue;
      if (onlyPaneId !== undefined && onlyPaneId !== null && tab.paneId !== onlyPaneId) continue;
      const siblingsInPane = state.tabs.filter(
        (other) =>
          other.paneId === tab.paneId &&
          other.id !== tab.id &&
          !this.isTabPendingClose(other.id) &&
          other.panelId !== QUALIFIED_BLANK_PANEL_ID &&
          (() => {
            const aid = tabAgentId(other);
            return aid === null || !this.isHidden(aid);
          })(),
      );
      if (siblingsInPane.length > 0) {
        runSafeLayoutAction("close-blank-placeholder", () => {
          layout.close(tab.id);
        });
      }
    }
  }

  private ensureWorkspaceWatched(workspaceId: string, layout?: PluginWorkspaceLayout | null): void {
    if (this.watchedWorkspaces.has(workspaceId)) return;
    const resolved = layout ?? this.safeLayout(workspaceId);
    if (!resolved) return;

    const unsubscribe = resolved.subscribe(() => {
      if (this.suppressLayoutReconcileDepth > 0) return;
      this.reconcileWorkspaceLayout(workspaceId);
    });
    this.watchedWorkspaces.set(workspaceId, unsubscribe);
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
      this.reconcileWorkspaceLayout(workspaceId);
    }, JUST_HIDDEN_GUARD_MS + 25);
    this.postHideGuardTimers.set(agentId, timer);
  }

  private collectActiveMainAgentIds(state: PluginWorkspaceLayoutState): readonly string[] {
    const tabsById = new Map(state.tabs.map((tab) => [tab.id, tab]));
    const activeIds = new Set<string>();

    if (state.focusedTabId) {
      const focusedTab = tabsById.get(state.focusedTabId);
      const aid = focusedTab ? tabAgentId(focusedTab) : null;
      if (aid) activeIds.add(aid);
    }

    for (const pane of state.panes) {
      if (pane.kind !== "main" || !pane.activeTabId) continue;
      const activeTab = tabsById.get(pane.activeTabId);
      const aid = activeTab ? tabAgentId(activeTab) : null;
      if (aid) activeIds.add(aid);
    }

    return [...activeIds];
  }

  private revealExternallyFocusedHiddenAgent(
    workspaceId: string,
    state: PluginWorkspaceLayoutState,
  ): boolean {
    const activeAgentIds = this.collectActiveMainAgentIds(state);
    let revealedAny = false;
    const now = Date.now();

    for (const focusedAgentId of activeAgentIds) {
      if (!this.isHidden(focusedAgentId)) continue;
      const hiddenAt = this.recentlyHiddenAt.get(focusedAgentId) ?? 0;
      if (now - hiddenAt <= JUST_HIDDEN_GUARD_MS) {
        this.schedulePostHideGuardCheck(workspaceId, focusedAgentId);
        continue;
      }
      revealedAny = true;
      void this.showAgentWindow({ workspaceId, agentId: focusedAgentId });
    }

    return revealedAny;
  }

  private reconcileWorkspaceLayout(workspaceId: string): void {
    if (this.stopped || this.suppressLayoutReconcileDepth > 0) return;
    const layout = this.availableLayout(workspaceId);
    if (!layout) return;
    const state = layout.get();

    if (this.revealExternallyFocusedHiddenAgent(workspaceId, state)) {
      return;
    }

    this.closeBlankPlaceholderTabs(layout);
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
      for (const workspaceId of this.watchedWorkspaces.keys()) {
        this.reconcileWorkspaceLayout(workspaceId);
      }
    }, delayMs);
  }

  private recomputeSnapshot(): void {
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

    if (setsEqual(this.hiddenSnapshot, next)) return;
    this.hiddenSnapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private upsertAgent(raw: {
    id: string;
    workspaceId?: string | null;
    title?: string | null;
    archivedAt?: string | null;
    parentAgentId?: string | null;
    labels?: Record<string, string> | null;
    metadata?: Record<string, JsonValue> | null;
  }): void {
    const workspaceId = raw.workspaceId ?? null;
    if (workspaceId) {
      this.workspaceIds.add(workspaceId);
      this.knownWorkspaceByAgentId.set(raw.id, workspaceId);
      this.ensureWorkspaceWatched(workspaceId);
    }
    const parentFromLabel = raw.labels?.["paseo.parent-agent-id"] ?? null;
    const record: ObservedAgentRecord = {
      id: raw.id,
      workspaceId,
      title: raw.title ?? null,
      archivedAt: raw.archivedAt ?? null,
      parentAgentId: raw.parentAgentId ?? parentFromLabel,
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
        for (const entry of snapEntries) {
          this.upsertAgent(entry.agent);
        }
        this.recomputeSnapshot();
        for (const workspaceId of this.watchedWorkspaces.keys()) {
          this.reconcileWorkspaceLayout(workspaceId);
        }
      },
      onUpdate: (message) => {
        if (message.type !== "agent_update") return;
        const payload = message.payload;
        if (payload.kind === "remove") {
          this.agents.delete(payload.agentId);
        } else {
          this.upsertAgent(payload.agent);
        }
        this.recomputeSnapshot();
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
