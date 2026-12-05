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
}

const OVERRIDE_TTL_MS = 8_000;
const JUST_HIDDEN_GUARD_MS = 400;

function readMetadataHiddenAt(metadata: Readonly<Record<string, JsonValue>> | null | undefined): number | null {
  if (!metadata || metadata[HIDDEN_METADATA_KEY] !== true) return null;
  const raw = metadata[HIDDEN_AT_METADATA_KEY];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 1;
}

function tabAgentId(tab: PluginLayoutTab): string | null {
  if (tab.panelId !== PASEO_AGENT_PANEL_ID) return null;
  const id = tab.params.agentId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function ignoreWorkspaceUnavailable(action: () => void): void {
  try {
    action();
  } catch (error) {
    if (error instanceof PluginWorkspaceUnavailableError) return;
    throw error;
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
  private readonly workspaceIds = new Set<string>();
  private readonly watchedWorkspaces = new Map<string, () => void>();
  private readonly overrides = new Map<string, PendingOverride>();
  private readonly recentlyHiddenAt = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly lifetime = new AbortController();
  private releaseAgentSubscription: (() => void) | null = null;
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
    return candidate.length > 0 ? candidate : null;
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

    const target = hidden[0];
    if (!target) return false;

    if (visible.length === 0 || options.wasAlreadyActive) {
      await this.showAgentWindow({ workspaceId, agentId: target.id });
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
    const fromTab = fromAgent ? null : this.findWorkspaceContainingAgentTab(agentId);
    const fromHint =
      !fromAgent &&
      !fromTab &&
      options?.workspaceHint &&
      this.availableLayout(options.workspaceHint)
        ? options.workspaceHint
        : null;
    const workspaceId = fromAgent ?? fromTab ?? fromHint;
    if (!workspaceId) return false;
    if (!fromAgent) {
      this.workspaceIds.add(workspaceId);
    }
    await this.hideAgentWindow({
      workspaceId,
      agentId,
      paneId: options?.paneId,
    });
    return true;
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

    this.workspaceIds.add(workspaceId);
    for (const tab of nonAgentTabs) {
      ignoreWorkspaceUnavailable(() => {
        layout.close(tab.id);
      });
    }
    for (const agentId of agentIds) {
      void this.hideAgentWindow({ workspaceId, agentId, paneId });
    }
    return true;
  }

  async hideAgentWindow(input: {
    workspaceId: string;
    agentId: string;
    paneId?: string | null;
  }): Promise<void> {
    const { workspaceId, agentId } = input;
    const existingRecord = this.agents.get(agentId);
    const existingOverride = this.overrides.get(agentId);
    const now = Date.now();
    const wasAlreadyHidden =
      this.hiddenSnapshot.has(agentId) &&
      existingOverride?.hidden !== false &&
      (existingOverride?.hidden === true ||
        readMetadataHiddenAt(existingRecord?.metadata) !== null);
    const hiddenAt = wasAlreadyHidden
      ? existingOverride?.hiddenAt ?? readMetadataHiddenAt(existingRecord?.metadata) ?? now
      : now;

    if (workspaceId) {
      this.workspaceIds.add(workspaceId);
    }
    this.recentlyHiddenAt.set(agentId, now);
    this.overrides.set(agentId, {
      hidden: true,
      hiddenAt,
      expiresAt: now + OVERRIDE_TTL_MS,
    });
    this.recomputeSnapshot();

    const layout = this.availableLayout(workspaceId);
    if (layout) {
      this.ensureWorkspaceWatched(workspaceId, layout);
      this.defocusHiddenAgentTab(layout, agentId, input.paneId ?? null);
    } else {
      this.ensureWorkspaceWatched(workspaceId);
    }

    if (wasAlreadyHidden) return;

    await this.persistHiddenMetadata(agentId, true, {
      [HIDDEN_METADATA_KEY]: true,
      [HIDDEN_AT_METADATA_KEY]: now,
    });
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

    this.recentlyHiddenAt.delete(agentId);
    if (wasHidden) {
      this.overrides.set(agentId, {
        hidden: false,
        hiddenAt: 0,
        expiresAt: Date.now() + OVERRIDE_TTL_MS,
      });
      this.recomputeSnapshot();
    }

    if (workspaceId) {
      this.workspaceIds.add(workspaceId);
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
      try {
        const opened = layout.open(
          { panelId: PASEO_AGENT_PANEL_ID, params: { agentId } },
          paneId
            ? { placement: { type: "pane", paneId }, intent: "reveal" }
            : { intent: "reveal" },
        );
        layout.focus(opened.tabId);
      } catch {
        const existing = layout.get().tabs.find((tab) => tabAgentId(tab) === agentId);
        if (existing) {
          layout.focus(existing.id);
        }
      }
      this.closeBlankPlaceholderTabs(layout);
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
    if (override && override.expiresAt > Date.now()) {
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

  private defocusHiddenAgentTab(
    layout: PluginWorkspaceLayout,
    agentId: string,
    paneHint: string | null,
  ): void {
    const state = layout.get();
    const closingTab = state.tabs.find(
      (tab) => tabAgentId(tab) === agentId && (paneHint === null || tab.paneId === paneHint),
    ) ?? state.tabs.find((tab) => tabAgentId(tab) === agentId);

    const targetPaneId = closingTab?.paneId ?? paneHint ?? state.focusedPaneId;
    const pane = targetPaneId ? state.panes.find((candidate) => candidate.id === targetPaneId) : null;

    if (pane) {
      const tabsById = new Map(state.tabs.map((tab) => [tab.id, tab]));
      const activeTab = pane.activeTabId ? tabsById.get(pane.activeTabId) : undefined;
      const activeAgentId = activeTab ? tabAgentId(activeTab) : null;
      const activeRemainsVisible =
        activeTab !== undefined &&
        activeTab.id !== closingTab?.id &&
        activeTab.panelId !== QUALIFIED_BLANK_PANEL_ID &&
        (activeAgentId === null || !this.isHidden(activeAgentId));
      if (activeRemainsVisible) {
        return;
      }
      const orderedTabs = pane.tabIds
        .map((id) => tabsById.get(id))
        .filter((tab): tab is PluginLayoutTab => tab !== undefined);
      const closingIndex = closingTab
        ? orderedTabs.findIndex((tab) => tab.id === closingTab.id)
        : -1;

      const visibleCandidates = orderedTabs.filter((tab) => {
        if (tab.panelId === QUALIFIED_BLANK_PANEL_ID) return false;
        const candidateAgentId = tabAgentId(tab);
        return candidateAgentId === null || !this.isHidden(candidateAgentId);
      });

      if (visibleCandidates.length > 0) {
        const preferred =
          closingIndex > 0
            ? orderedTabs
                .slice(0, closingIndex)
                .reverse()
                .find((tab) => visibleCandidates.some((v) => v.id === tab.id)) ?? visibleCandidates[0]
            : visibleCandidates[0];
        if (preferred) {
          layout.focus(preferred.id);
          this.closeBlankPlaceholderTabs(layout, pane.id);
          return;
        }
      }

      if (pane.kind === "main") {
        ignoreWorkspaceUnavailable(() => {
          layout.open(
            { panelId: BLANK_PANEL_ID },
            { placement: { type: "pane", paneId: pane.id }, intent: "reveal" },
          );
        });
      }
      return;
    }

    ignoreWorkspaceUnavailable(() => {
      layout.open({ panelId: BLANK_PANEL_ID }, { intent: "reveal" });
    });
  }

  private closeBlankPlaceholderTabs(layout: PluginWorkspaceLayout, onlyPaneId?: string | null): void {
    const state = layout.get();
    for (const tab of state.tabs) {
      if (tab.panelId !== QUALIFIED_BLANK_PANEL_ID) continue;
      if (onlyPaneId !== undefined && onlyPaneId !== null && tab.paneId !== onlyPaneId) continue;
      const siblingsInPane = state.tabs.filter(
        (other) =>
          other.paneId === tab.paneId &&
          other.id !== tab.id &&
          other.panelId !== QUALIFIED_BLANK_PANEL_ID &&
          (() => {
            const aid = tabAgentId(other);
            return aid === null || !this.isHidden(aid);
          })(),
      );
      if (siblingsInPane.length > 0) {
        layout.close(tab.id);
      }
    }
  }

  private ensureWorkspaceWatched(workspaceId: string, layout?: PluginWorkspaceLayout | null): void {
    if (this.watchedWorkspaces.has(workspaceId)) return;
    const resolved = layout ?? this.safeLayout(workspaceId);
    if (!resolved) return;

    const unsubscribe = resolved.subscribe(() => {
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
    } catch {
      const activeOverride = this.overrides.get(agentId);
      if (activeOverride && activeOverride.hidden === expectedHidden) {
        this.overrides.set(agentId, {
          ...activeOverride,
          expiresAt: Number.POSITIVE_INFINITY,
        });
      }
    }
  }

  private revealExternallyFocusedHiddenAgent(
    workspaceId: string,
    state: PluginWorkspaceLayoutState,
  ): boolean {
    if (!state.focusedTabId) return false;
    const focusedTab = state.tabs.find((tab) => tab.id === state.focusedTabId);
    const focusedAgentId = focusedTab ? tabAgentId(focusedTab) : null;
    if (!focusedAgentId || !this.isHidden(focusedAgentId)) return false;
    const hiddenAt = this.recentlyHiddenAt.get(focusedAgentId) ?? 0;
    if (Date.now() - hiddenAt <= JUST_HIDDEN_GUARD_MS) return false;
    void this.showAgentWindow({ workspaceId, agentId: focusedAgentId });
    return true;
  }

  private reconcileWorkspaceLayout(workspaceId: string): void {
    const layout = this.availableLayout(workspaceId);
    if (!layout) return;
    const state = layout.get();

    if (this.revealExternallyFocusedHiddenAgent(workspaceId, state)) {
      return;
    }

    this.closeBlankPlaceholderTabs(layout);
  }

  private recomputeSnapshot(): void {
    const now = Date.now();
    const next = new Set<string>();

    for (const [id, override] of this.overrides) {
      if (override.expiresAt <= now) {
        this.overrides.delete(id);
      }
    }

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
      if (override.hidden) next.add(id);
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
