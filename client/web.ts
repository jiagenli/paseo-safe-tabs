import { Platform } from "react-native";
import { PASEO_AGENT_PANEL_ID, QUALIFIED_BLANK_PANEL_ID } from "../shared/constants";
import type { SafeTabsController } from "./controller";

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

interface DomDocument {
  readonly head: DomElement | null;
  readonly body: DomElement;
  readonly activeElement: unknown;
  createElement(tag: string): DomElement;
  getElementById(id: string): DomElement | null;
  querySelector(selector: string): DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  addEventListener(type: string, listener: DomListener, capture?: boolean): void;
  removeEventListener(type: string, listener: DomListener, capture?: boolean): void;
}

interface DomWindow {
  readonly location: { readonly pathname: string };
  readonly navigator: { readonly platform?: string; readonly userAgent?: string };
}

declare const document: DomDocument;
declare const window: DomWindow;

const STYLE_ID = "paseo-safe-tabs-style";
const CLOSE_BTN_PREFIX = "workspace-agent-close-";
const CLOSE_BTN_SELECTOR = `[data-testid^="${CLOSE_BTN_PREFIX}"]`;
const SIDEBAR_ROW_PREFIX = "sidebar-workspace-row-";
const SIDEBAR_ROW_SELECTOR = `[data-testid^="${SIDEBAR_ROW_PREFIX}"]`;
const SIDEBAR_ROW_TRAILING_SELECTOR =
  '[data-testid^="sidebar-workspace-archive-button-"], [data-testid^="sidebar-workspace-kebab-"], input, textarea, [contenteditable="true"]';
const BLANK_TAB_TEST_ID = "workspace-tab-plugin_workspace_15_paseo-safe-tabs_5_blank";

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
      `[data-testid="workspace-tabs-scroll"] > div > *:has([data-testid="workspace-tab-agent_${escaped}"]) { display: none !important; }`,
    );
  }
  return rules.join("\n");
}

function isMacPlatform(): boolean {
  const platform = window.navigator.platform ?? "";
  const ua = window.navigator.userAgent ?? "";
  return /Mac|iPhone|iPad|iPod/i.test(platform) || /Mac OS X/i.test(ua);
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

function resolveCurrentWorkspaceId(controller: SafeTabsController): string | null {
  const pathMatch = /^\/h\/[^/]+\/(?:w|workspace|workspaces)\/([^/?#]+)/.exec(
    window.location.pathname,
  );
  if (pathMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(pathMatch[1]);
      if (controller.safeLayout(decoded)) return decoded;
    } catch {
      // Fall through to visible tab detection.
    }
  }

  const visibleAgentTabs = document.querySelectorAll('[data-testid^="workspace-tab-agent_"]');
  for (let i = 0; i < visibleAgentTabs.length; i += 1) {
    const el = visibleAgentTabs[i];
    if (!el || el.getClientRects().length === 0) continue;
    const testId = el.getAttribute("data-testid") ?? "";
    const agentId = testId.slice("workspace-tab-agent_".length);
    const wsId = controller.getAgent(agentId)?.workspaceId ?? null;
    if (wsId && controller.safeLayout(wsId)) return wsId;
  }

  if (lastActiveWorkspaceId && controller.safeLayout(lastActiveWorkspaceId)) {
    return lastActiveWorkspaceId;
  }

  const known = controller.getKnownWorkspaceIds();
  return known[0] ?? null;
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

  const findCloseButtonAgentId = (target: unknown): string | null => {
    const el = target as DomElement | null;
    if (!el || typeof el.closest !== "function") return null;
    const btn = el.closest(CLOSE_BTN_SELECTOR);
    if (!btn) return null;
    const testId = btn.getAttribute("data-testid");
    if (!testId || !testId.startsWith(CLOSE_BTN_PREFIX)) return null;
    const agentId = testId.slice(CLOSE_BTN_PREFIX.length);
    return agentId.length > 0 ? agentId : null;
  };

  const swallowClosePressStart = (event: DomEvent) => {
    if (event.button !== undefined && event.button !== 0) return;
    const agentId = findCloseButtonAgentId(event.target);
    if (!agentId) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
  };

  const handleCloseClick = (event: DomEvent) => {
    if (event.button !== undefined && event.button !== 0) return;
    const agentId = findCloseButtonAgentId(event.target);
    if (agentId) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      void controller.hideAgentById(agentId);
      return;
    }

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
    if (isCommandCenterOpen()) return;

    const mac = isMacPlatform();
    const modPressed = mac
      ? Boolean(event.metaKey && !event.ctrlKey)
      : Boolean(event.ctrlKey && !event.metaKey);
    if (!modPressed || event.altKey) return;

    const key = (event.key ?? "").toLowerCase();
    const code = event.code ?? "";

    if (!event.shiftKey && (key === "w" || code === "KeyW")) {
      if (!mac && isTerminalFocused()) return;
      const workspaceId = resolveCurrentWorkspaceId(controller);
      if (!workspaceId) return;
      const layout = controller.safeLayout(workspaceId);
      if (!layout) return;

      const state = layout.get();
      const focusedTab = state.focusedTabId
        ? state.tabs.find((tab) => tab.id === state.focusedTabId)
        : null;
      if (!focusedTab) return;

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();

      if (focusedTab.panelId === QUALIFIED_BLANK_PANEL_ID) {
        return;
      }
      if (
        focusedTab.panelId === PASEO_AGENT_PANEL_ID &&
        typeof focusedTab.params.agentId === "string"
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

    if (event.shiftKey && (key === "t" || code === "KeyT")) {
      if (!mac && isTerminalFocused()) return;
      const workspaceId = resolveCurrentWorkspaceId(controller);
      if (controller.getHiddenIds().size === 0) return;

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();

      void controller.reopenLastHidden(workspaceId).then((reopened) => {
        if (reopened) {
          showWebToast(i18n.formatReopenedToast(reopened.title));
        }
      });
    }
  };

  document.addEventListener("pointerdown", swallowClosePressStart, true);
  document.addEventListener("mousedown", swallowClosePressStart, true);
  document.addEventListener("click", handleCloseClick, true);
  document.addEventListener("keydown", handleKeyDown, true);

  return () => {
    unsubscribeStore();
    document.removeEventListener("pointerdown", swallowClosePressStart, true);
    document.removeEventListener("mousedown", swallowClosePressStart, true);
    document.removeEventListener("click", handleCloseClick, true);
    document.removeEventListener("keydown", handleKeyDown, true);
    document.getElementById(STYLE_ID)?.remove();
    activeToast?.remove();
    if (activeToastTimer !== null) clearTimeout(activeToastTimer);
  };
}
