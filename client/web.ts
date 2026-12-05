import { Platform } from "react-native";
import { PASEO_AGENT_PANEL_ID, QUALIFIED_BLANK_PANEL_ID } from "../shared/constants";
import type { SafeTabsController, TabCloseScope } from "./controller";

interface DomRect {
  readonly width: number;
  readonly height: number;
}

interface DomElement {
  readonly tagName: string;
  readonly parentElement: DomElement | null;
  readonly style: Record<string, string>;
  textContent: string | null;
  id: string;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  closest(selector: string): DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  getClientRects(): ArrayLike<DomRect>;
  appendChild(child: DomElement): void;
  remove(): void;
  dispatchEvent?(event: unknown): boolean;
}

interface DomEvent {
  readonly target: unknown;
  readonly key?: string;
  readonly code?: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
  readonly button?: number;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation?(): void;
}

type DomListener = (event: DomEvent) => void;

interface DomEventTarget {
  addEventListener(type: string, listener: DomListener, capture?: boolean): void;
  removeEventListener(type: string, listener: DomListener, capture?: boolean): void;
}

interface DomDocument extends DomEventTarget {
  readonly head: DomElement | null;
  readonly body: DomElement;
  readonly activeElement: unknown;
  createElement(tag: string): DomElement;
  getElementById(id: string): DomElement | null;
  querySelector(selector: string): DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  dispatchEvent?(event: unknown): boolean;
}

interface DomWindow {
  readonly location?: { readonly pathname?: string };
  readonly navigator?: { readonly platform?: string; readonly userAgent?: string };
  addEventListener?(type: string, listener: DomListener, capture?: boolean): void;
  removeEventListener?(type: string, listener: DomListener, capture?: boolean): void;
}

declare const document: DomDocument;
declare const window: DomWindow;
declare const atob: ((encoded: string) => string) | undefined;
declare const TextDecoder:
  | {
      new (): { decode(input?: Uint8Array): string };
    }
  | undefined;
declare const KeyboardEvent:
  | {
      new (
        type: string,
        init?: {
          key?: string;
          code?: string;
          bubbles?: boolean;
          cancelable?: boolean;
        },
      ): unknown;
    }
  | undefined;

type CloseInterceptionIntent =
  | {
      readonly kind: "agent-close-button";
      readonly agentId: string;
      readonly workspaceHint: string | null;
    }
  | {
      readonly kind: "agent-tab-middle-click";
      readonly agentId: string;
      readonly workspaceHint: string | null;
    }
  | {
      readonly kind: "tab-menu-close";
      readonly workspaceId: string;
      readonly anchorTabId: string;
      readonly scope: TabCloseScope;
    };

const STYLE_ID = "paseo-safe-tabs-style";
const CLOSE_BTN_PREFIX = "workspace-agent-close-";
const CLOSE_BTN_SELECTOR = `[data-testid^="${CLOSE_BTN_PREFIX}"]`;
const AGENT_TAB_PREFIX = "workspace-tab-agent_";
const AGENT_TAB_SELECTOR = `[data-testid^="${AGENT_TAB_PREFIX}"]`;
const TAB_MENU_PREFIXES = ["workspace-tab-context-", "workspace-tab-menu-"] as const;
const TAB_MENU_SELECTOR =
  '[data-testid^="workspace-tab-context-"], [data-testid^="workspace-tab-menu-"]';
const TAB_MENU_SUFFIXES: readonly {
  readonly suffix: string;
  readonly scope: TabCloseScope;
}[] = [
  { suffix: "-close-others", scope: "others" },
  { suffix: "-close-left", scope: "before" },
  { suffix: "-close-above", scope: "before" },
  { suffix: "-close-right", scope: "after" },
  { suffix: "-close-below", scope: "after" },
  { suffix: "-close", scope: "single" },
];
const SIDEBAR_ROW_PREFIX = "sidebar-workspace-row-";
const SIDEBAR_ROW_SELECTOR = `[data-testid^="${SIDEBAR_ROW_PREFIX}"]`;
const SIDEBAR_ROW_TRAILING_SELECTOR =
  '[data-testid^="sidebar-workspace-archive-button-"], [data-testid^="sidebar-workspace-kebab-"], input, textarea, [contenteditable="true"]';
const BLANK_TAB_TEST_ID = "workspace-tab-plugin_workspace_15_paseo-safe-tabs_5_blank";
const MIDDLE_CLICK_DEDUP_MS = 300;

let lastActiveWorkspaceId: string | null = null;

export function reportActiveWorkspaceId(workspaceId: string | null): void {
  if (workspaceId) {
    lastActiveWorkspaceId = workspaceId;
  }
}

function escapeTestIdValue(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_:-]/g, "\\$&");
}

function buildStyleSheet(hiddenIds: ReadonlySet<string>): string {
  const rules: string[] = [
    `[data-testid="workspace-tabs-scroll"] > div > *:has([data-testid="${BLANK_TAB_TEST_ID}"]) { display: none !important; }`,
  ];
  for (const id of hiddenIds) {
    const escaped = escapeTestIdValue(id);
    rules.push(
      `[data-testid="workspace-tabs-scroll"] > div > *:has([data-testid="${AGENT_TAB_PREFIX}${escaped}"]) { display: none !important; }`,
    );
  }
  return rules.join("\n");
}

function isMacPlatform(): boolean {
  const platform = window.navigator?.platform ?? "";
  const ua = window.navigator?.userAgent ?? "";
  return /Mac|iPhone|iPad|iPod/i.test(platform) || /Mac OS X/i.test(ua);
}

function primaryModifierPressed(event: DomEvent, mac: boolean): boolean {
  return mac
    ? Boolean(event.metaKey && !event.ctrlKey)
    : Boolean(event.ctrlKey && !event.metaKey);
}

function isTerminalFocused(): boolean {
  const active = document.activeElement as DomElement | null;
  if (!active || typeof active.closest !== "function") return false;
  return active.closest(".xterm, [data-testid*='terminal']") !== null;
}

function isCommandCenterOpen(): boolean {
  const input = document.querySelector('[data-testid="command-center-input"]');
  return Boolean(input && input.getClientRects().length > 0);
}

export function decodePaseoPathSegment(segment: string): string | null {
  if (!segment) return null;
  if (segment.startsWith("b64_")) {
    const encoded = segment.slice(4);
    if (!encoded || typeof atob !== "function" || typeof TextDecoder === "undefined") {
      return null;
    }
    try {
      const base64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
      const remainder = base64.length % 4;
      if (remainder === 1) return null;
      const padded = remainder === 0 ? base64 : `${base64}${"=".repeat(4 - remainder)}`;
      const binary = atob(padded);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      const decoded = new TextDecoder().decode(bytes);
      return decoded.length > 0 ? decoded : null;
    } catch {
      return null;
    }
  }
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function resolveCurrentWorkspaceId(controller: SafeTabsController): string | null {
  const pathname = window.location?.pathname ?? "";
  const pathMatch = /\/h\/[^/]+\/(?:w|workspace|workspaces)\/([^/?#]+)/.exec(pathname);
  if (pathMatch?.[1]) {
    const decoded = decodePaseoPathSegment(pathMatch[1]);
    if (decoded && controller.availableLayout(decoded)) {
      return decoded;
    }
  }

  const visibleAgentTabs = document.querySelectorAll(AGENT_TAB_SELECTOR);
  for (let i = 0; i < visibleAgentTabs.length; i += 1) {
    const el = visibleAgentTabs[i];
    if (!el || el.getClientRects().length === 0) continue;
    const testId = el.getAttribute("data-testid") ?? "";
    const agentId = testId.slice(AGENT_TAB_PREFIX.length);
    const wsId = controller.getAgent(agentId)?.workspaceId ?? null;
    if (wsId && controller.availableLayout(wsId)) return wsId;
  }

  if (lastActiveWorkspaceId && controller.availableLayout(lastActiveWorkspaceId)) {
    return lastActiveWorkspaceId;
  }

  const observed = controller.listObservedWorkspaceIds();
  for (const wsId of observed) {
    const state = controller.availableLayout(wsId)?.get();
    if (state && (state.focusedTabId !== null || state.focusedPaneId !== null)) {
      return wsId;
    }
  }
  for (const wsId of observed) {
    if (controller.availableLayout(wsId)) {
      return wsId;
    }
  }
  return null;
}

function parseTabMenuCloseTestId(
  testId: string,
): { readonly anchorTabId: string; readonly scope: TabCloseScope } | null {
  const matchedPrefix = TAB_MENU_PREFIXES.find((prefix) => testId.startsWith(prefix));
  if (!matchedPrefix) return null;
  const rest = testId.slice(matchedPrefix.length);
  for (const { suffix, scope } of TAB_MENU_SUFFIXES) {
    if (rest.endsWith(suffix)) {
      const anchorTabId = rest.slice(0, rest.length - suffix.length);
      return anchorTabId.length > 0 ? { anchorTabId, scope } : null;
    }
  }
  return null;
}

function resolveWorkspaceContainingTab(
  controller: SafeTabsController,
  anchorTabId: string,
): string | null {
  const current = resolveCurrentWorkspaceId(controller);
  if (current) {
    const state = controller.availableLayout(current)?.get();
    if (
      state &&
      (state.tabs.some((tab) => tab.id === anchorTabId) ||
        state.panes.some((pane) => pane.tabIds.includes(anchorTabId)))
    ) {
      return current;
    }
  }
  for (const wsId of controller.listObservedWorkspaceIds()) {
    const state = controller.availableLayout(wsId)?.get();
    if (
      state &&
      (state.tabs.some((tab) => tab.id === anchorTabId) ||
        state.panes.some((pane) => pane.tabIds.includes(anchorTabId)))
    ) {
      return wsId;
    }
  }
  return current;
}

function resolveTabMenuCloseIntentFromElement(
  el: DomElement | null,
  controller: SafeTabsController,
): Extract<CloseInterceptionIntent, { kind: "tab-menu-close" }> | null {
  if (!el || typeof el.closest !== "function") return null;
  const menuItem = el.closest(TAB_MENU_SELECTOR);
  if (!menuItem) return null;
  const testId = menuItem.getAttribute("data-testid");
  if (!testId) return null;
  const parsed = parseTabMenuCloseTestId(testId);
  if (!parsed) return null;
  const workspaceId = resolveWorkspaceContainingTab(controller, parsed.anchorTabId);
  if (
    !workspaceId ||
    !controller.targetsAgentTabInScope(workspaceId, parsed.anchorTabId, parsed.scope)
  ) {
    return null;
  }
  return {
    kind: "tab-menu-close",
    workspaceId,
    anchorTabId: parsed.anchorTabId,
    scope: parsed.scope,
  };
}

function resolveCloseInterceptionIntent(
  event: DomEvent,
  controller: SafeTabsController,
): CloseInterceptionIntent | null {
  const el = event.target as DomElement | null;
  if (!el || typeof el.closest !== "function") return null;
  const button = event.button ?? 0;

  if (button === 0) {
    const closeBtn = el.closest(CLOSE_BTN_SELECTOR);
    if (closeBtn) {
      const testId = closeBtn.getAttribute("data-testid") ?? "";
      const agentId = testId.slice(CLOSE_BTN_PREFIX.length);
      if (agentId.length > 0) {
        return {
          kind: "agent-close-button",
          agentId,
          workspaceHint: resolveCurrentWorkspaceId(controller),
        };
      }
    }

    return resolveTabMenuCloseIntentFromElement(el, controller);
  }

  if (button === 1) {
    const closeBtn = el.closest(CLOSE_BTN_SELECTOR);
    if (closeBtn) {
      const closeTestId = closeBtn.getAttribute("data-testid") ?? "";
      const closeAgentId = closeTestId.slice(CLOSE_BTN_PREFIX.length);
      if (closeAgentId.length > 0) {
        return {
          kind: "agent-tab-middle-click",
          agentId: closeAgentId,
          workspaceHint: resolveCurrentWorkspaceId(controller),
        };
      }
      return null;
    }

    const tabEl = el.closest(AGENT_TAB_SELECTOR);
    if (tabEl) {
      const testId = tabEl.getAttribute("data-testid") ?? "";
      const agentId = testId.slice(AGENT_TAB_PREFIX.length);
      if (agentId.length > 0) {
        return {
          kind: "agent-tab-middle-click",
          agentId,
          workspaceHint: resolveCurrentWorkspaceId(controller),
        };
      }
    }
  }

  return null;
}

function swallowEvent(event: DomEvent): void {
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation?.();
}

function dismissOpenMenu(): void {
  if (typeof KeyboardEvent !== "function") return;
  const escapeEvent = new KeyboardEvent("keydown", {
    key: "Escape",
    code: "Escape",
    bubbles: true,
    cancelable: true,
  });
  const target = (document.activeElement as DomElement | null) ?? document.body;
  if (typeof target?.dispatchEvent === "function") {
    target.dispatchEvent(escapeEvent);
  } else {
    document.dispatchEvent?.(escapeEvent);
  }
}

let activeToast: DomElement | null = null;
let activeToastTimer: ReturnType<typeof setTimeout> | null = null;

export function showWebToast(message: string): void {
  if (Platform.OS !== "web" || typeof document === "undefined") return;
  activeToast?.remove();
  if (activeToastTimer !== null) clearTimeout(activeToastTimer);

  const el = document.createElement("div");
  el.setAttribute("role", "status");
  el.textContent = message;
  Object.assign(el.style, {
    position: "fixed",
    zIndex: "2147483000",
    left: "50%",
    bottom: "28px",
    transform: "translateX(-50%)",
    padding: "8px 14px",
    borderRadius: "8px",
    background: "rgba(24, 24, 27, 0.92)",
    border: "1px solid rgba(255, 255, 255, 0.14)",
    color: "#f4f4f5",
    font: "13px/1.4 system-ui, -apple-system, sans-serif",
    boxShadow: "0 8px 24px rgba(0, 0, 0, 0.28)",
    pointerEvents: "none",
  });
  document.body.appendChild(el);
  activeToast = el;
  activeToastTimer = setTimeout(() => {
    el.remove();
    if (activeToast === el) activeToast = null;
  }, 2000);
}

export interface WebTabProtectionI18n {
  formatReopenedToast(title: string | null): string;
}

export function installWebTabProtection(
  controller: SafeTabsController,
  i18n: WebTabProtectionI18n,
): () => void {
  if (Platform.OS !== "web" || typeof document === "undefined") {
    return () => {};
  }

  const ensureStyleElement = (): DomElement => {
    const existing = document.getElementById(STYLE_ID);
    if (existing) return existing;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    (document.head ?? document.body).appendChild(style);
    return style;
  };

  const syncStyles = () => {
    const style = ensureStyleElement();
    style.textContent = buildStyleSheet(controller.getHiddenIds());
  };

  syncStyles();
  const unsubscribeStore = controller.subscribe(syncStyles);

  let lastMiddleClickHide: { agentId: string; at: number } | null = null;

  const executeMiddleClickHide = (agentId: string, workspaceHint: string | null) => {
    const now = Date.now();
    if (
      lastMiddleClickHide &&
      lastMiddleClickHide.agentId === agentId &&
      now - lastMiddleClickHide.at < MIDDLE_CLICK_DEDUP_MS
    ) {
      return;
    }
    lastMiddleClickHide = { agentId, at: now };
    void controller.hideAgentById(agentId, { workspaceHint });
  };

  const handlePressStart = (event: DomEvent) => {
    const intent = resolveCloseInterceptionIntent(event, controller);
    if (!intent) return;
    swallowEvent(event);
  };

  const handlePressEnd = (event: DomEvent) => {
    const intent = resolveCloseInterceptionIntent(event, controller);
    if (!intent) return;
    if (intent.kind === "agent-tab-middle-click") {
      swallowEvent(event);
      executeMiddleClickHide(intent.agentId, intent.workspaceHint);
      return;
    }
    event.stopPropagation();
    event.stopImmediatePropagation?.();
  };

  const handleAuxClick = (event: DomEvent) => {
    const intent = resolveCloseInterceptionIntent(event, controller);
    if (intent?.kind !== "agent-tab-middle-click") return;
    swallowEvent(event);
    executeMiddleClickHide(intent.agentId, intent.workspaceHint);
  };

  const handleClick = (event: DomEvent) => {
    const intent = resolveCloseInterceptionIntent(event, controller);
    if (intent) {
      swallowEvent(event);
      if (intent.kind === "agent-close-button") {
        void controller.hideAgentById(intent.agentId, {
          workspaceHint: intent.workspaceHint,
        });
      } else if (intent.kind === "tab-menu-close") {
        controller.hideOrCloseTabsInScope(
          intent.workspaceId,
          intent.anchorTabId,
          intent.scope,
        );
        dismissOpenMenu();
      }
      return;
    }

    if (event.button !== undefined && event.button !== 0) return;
    const el = event.target as DomElement | null;
    if (!el || typeof el.closest !== "function") return;
    if (el.closest(SIDEBAR_ROW_TRAILING_SELECTOR)) return;

    const row = el.closest(SIDEBAR_ROW_SELECTOR);
    if (!row) return;
    const testId = row.getAttribute("data-testid");
    if (!testId || !testId.startsWith(SIDEBAR_ROW_PREFIX)) return;

    const rawKey = testId.slice(SIDEBAR_ROW_PREFIX.length);
    const workspaceId = controller.resolveWorkspaceIdFromKey(rawKey);
    if (!workspaceId) return;

    const currentBeforeClick = resolveCurrentWorkspaceId(controller);
    const wasAlreadyActive = currentBeforeClick === workspaceId;
    void controller.handleSidebarWorkspaceClick(workspaceId, { wasAlreadyActive });
  };

  const handleKeyDown = (event: DomEvent) => {
    if (event.isComposing || event.repeat) return;

    if (
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      (event.key === "Enter" || event.key === " ")
    ) {
      const menuIntent = resolveTabMenuCloseIntentFromElement(
        document.activeElement as DomElement | null,
        controller,
      );
      if (menuIntent) {
        swallowEvent(event);
        controller.hideOrCloseTabsInScope(
          menuIntent.workspaceId,
          menuIntent.anchorTabId,
          menuIntent.scope,
        );
        dismissOpenMenu();
        return;
      }
    }

    if (isCommandCenterOpen()) return;

    const mac = isMacPlatform();
    const key = (event.key ?? "").toLowerCase();
    const code = event.code ?? "";
    const isPrimaryCloseShortcut =
      primaryModifierPressed(event, mac) &&
      !event.shiftKey &&
      !event.altKey &&
      (key === "w" || code === "KeyW");
    const isWebCloseShortcut =
      !event.metaKey &&
      !event.ctrlKey &&
      Boolean(event.altKey && event.shiftKey) &&
      (key === "w" || code === "KeyW");

    if (isPrimaryCloseShortcut || isWebCloseShortcut) {
      if (isPrimaryCloseShortcut && !mac && isTerminalFocused()) return;
      const workspaceId = resolveCurrentWorkspaceId(controller);
      if (!workspaceId) return;
      const layout = controller.availableLayout(workspaceId);
      if (!layout) return;

      const state = layout.get();
      const focusedTab = state.focusedTabId
        ? state.tabs.find((tab) => tab.id === state.focusedTabId)
        : null;
      if (!focusedTab) return;

      swallowEvent(event);

      if (focusedTab.panelId === QUALIFIED_BLANK_PANEL_ID) {
        return;
      }
      if (
        focusedTab.panelId === PASEO_AGENT_PANEL_ID &&
        typeof focusedTab.params.agentId === "string" &&
        focusedTab.params.agentId.length > 0
      ) {
        void controller.hideAgentWindow({
          workspaceId,
          agentId: focusedTab.params.agentId,
          paneId: focusedTab.paneId,
        });
        return;
      }

      layout.close(focusedTab.id);
      return;
    }

    if (
      primaryModifierPressed(event, mac) &&
      Boolean(event.shiftKey) &&
      !event.altKey &&
      (key === "t" || code === "KeyT")
    ) {
      if (!mac && isTerminalFocused()) return;
      const workspaceId = resolveCurrentWorkspaceId(controller);
      if (controller.getHiddenIds().size === 0) return;

      swallowEvent(event);

      void controller.reopenLastHidden(workspaceId).then((reopened) => {
        if (reopened) {
          showWebToast(i18n.formatReopenedToast(reopened.title));
        }
      });
    }
  };

  const keydownTarget: DomEventTarget =
    typeof window !== "undefined" && typeof window.addEventListener === "function"
      ? (window as DomEventTarget)
      : document;

  document.addEventListener("pointerdown", handlePressStart, true);
  document.addEventListener("mousedown", handlePressStart, true);
  document.addEventListener("pointerup", handlePressEnd, true);
  document.addEventListener("mouseup", handlePressEnd, true);
  document.addEventListener("auxclick", handleAuxClick, true);
  document.addEventListener("click", handleClick, true);
  keydownTarget.addEventListener("keydown", handleKeyDown, true);

  return () => {
    unsubscribeStore();
    document.removeEventListener("pointerdown", handlePressStart, true);
    document.removeEventListener("mousedown", handlePressStart, true);
    document.removeEventListener("pointerup", handlePressEnd, true);
    document.removeEventListener("mouseup", handlePressEnd, true);
    document.removeEventListener("auxclick", handleAuxClick, true);
    document.removeEventListener("click", handleClick, true);
    keydownTarget.removeEventListener("keydown", handleKeyDown, true);
    document.getElementById(STYLE_ID)?.remove();
    activeToast?.remove();
    if (activeToastTimer !== null) clearTimeout(activeToastTimer);
  };
}
