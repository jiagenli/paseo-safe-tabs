import { Platform } from "react-native";
import { PASEO_AGENT_PANEL_ID, QUALIFIED_BLANK_PANEL_ID } from "../shared/constants";
import type { SafeTabsController, TabCloseScope } from "./controller";
import { computeVisibleFlexSlotMaxWidth, computeVisibleTabWidths } from "./tab-widths";

interface DomRect {
  readonly width: number;
  readonly height: number;
}

interface DomElement {
  readonly tagName: string;
  readonly parentElement: DomElement | null;
  readonly style: Record<string, string>;
  readonly children: ArrayLike<DomElement>;
  readonly clientWidth: number;
  readonly scrollWidth: number;
  textContent: string | null;
  id: string;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  closest(selector: string): DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  getClientRects(): ArrayLike<DomRect>;
  getBoundingClientRect(): DomRect;
  appendChild(child: DomElement): void;
  remove(): void;
  dispatchEvent?(event: unknown): boolean;
}

interface DomEvent {
  readonly target: unknown;
  readonly type?: string;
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

interface DomMutation {
  readonly target: DomElement;
  readonly addedNodes?: ArrayLike<DomElement>;
  readonly removedNodes?: ArrayLike<DomElement>;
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
  getComputedStyle?(element: DomElement): Record<string, string>;
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(id: number): void;
  MutationObserver?: new (callback: (records: readonly DomMutation[]) => void) => {
    observe(target: DomElement, options: unknown): void;
    disconnect(): void;
  };
  ResizeObserver?: new (callback: () => void) => {
    observe(target: DomElement): void;
    unobserve(target: DomElement): void;
    disconnect(): void;
  };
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

const STYLE_ATTR = "data-paseo-safe-tabs-style";
let nextStyleInstanceId = 1;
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

function buildStyleSheet(hiddenIds: ReadonlySet<string>, hiddenAttr: string): string {
  const targets = [`[data-testid="${BLANK_TAB_TEST_ID}"]`];
  for (const id of hiddenIds) {
    const escaped = escapeTestIdValue(id);
    targets.push(`[data-testid="${AGENT_TAB_PREFIX}${escaped}"]:not([aria-selected="true"])`);
  }
  return targets.map((target) => {
    const slot = `*:not(:only-child):not(:has(${NEW_TAB_SELECTOR})):has(${target})`;
    // Only traverse single-child wrappers. A SortableList with multiple items
    // must never be mistaken for a slot in the overflow ScrollView.
    const selectors = [
      `${TABS_SCROLL_SELECTOR} > ${slot}`,
      `${TABS_SCROLL_SELECTOR} > div:only-child > ${slot}`,
      `${TABS_SCROLL_SELECTOR} > div:only-child > div:only-child > ${slot}`,
      `[${hiddenAttr}]:not(:has(${NEW_TAB_SELECTOR})):has(${target})`,
    ];
    return `${selectors.join(",\n")} { display: none !important; }`;
  }).join("\n");
}

const TABS_SCROLL_SELECTOR = '[data-testid="workspace-tabs-scroll"]';
const TABS_ROW_SELECTOR = '[data-testid="workspace-tabs-row"]';
const NEW_TAB_SELECTOR = '[data-testid="workspace-new-tab-button"]';
// aria-selected excludes context menus, tooltips and modified-dot test IDs.
const TAB_SELECTOR = '[data-testid^="workspace-tab-"][aria-selected]';

function isExternalWorkspaceRowPress(event: DomEvent): boolean {
  if (event.button !== undefined && event.button !== 0) return false;
  if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return false;
  const el = event.target as DomElement | null;
  if (!el || typeof el.closest !== "function") return false;
  if (el.closest(`${TABS_ROW_SELECTOR}, ${TABS_SCROLL_SELECTOR}, [role="tab"], [role="tablist"], [role="dialog"], [role="menu"], [data-testid*="popover"]`)) return false;
  const row = el.closest('[role="button"][aria-label]');
  if (!row || row.closest(SIDEBAR_ROW_SELECTOR)) return false;
  const label = row.getAttribute("aria-label")?.trim() ?? "";
  if (/^Open (conversation|session)\b/i.test(label) || /^打开(对话|会话)/.test(label) || /^대화\s/.test(label)) return false;
  return /^Open /i.test(label) || /^打开 /.test(label) || /\s열기$/.test(label) ||
    /^(Linked workspace|关联工作区|연결된 워크스페이스) /i.test(label);
}

function directChild(el: DomElement, parent: DomElement): DomElement | null {
  let child: DomElement | null = el;
  while (child && child.parentElement !== parent) child = child.parentElement;
  return child;
}

function resolveTabListContainer(scroll: DomElement): DomElement {
  let container = scroll;
  while (container.children.length === 1) {
    const child = container.children[0];
    if (child.getAttribute("aria-selected") !== null) break;
    const tabs = Array.from(child.querySelectorAll(TAB_SELECTOR));
    if (tabs.length === 0) break;
    if (tabs.length === 1 && child.querySelectorAll(NEW_TAB_SELECTOR).length === 0) {
      const style = window.getComputedStyle?.(child) ?? child.style;
      // Both SortableInlineList and SortableList transform the outer item.
      // The new flex item also has explicit min/max bounds. Stop before this
      // slot even when it is the only tab and liveRegion/footer are absent.
      if (style.transform && style.transform !== "none" ||
        Number.parseFloat(style.minWidth) > 0 && Number.parseFloat(style.maxWidth) > 0 ||
        tabs[0].parentElement === child) break;
    }
    container = child;
  }
  return container;
}

function tabWidthStyleSheet(widthAttr: string, slotMaxWidthAttr: string, scrollAttr: string): string {
  return Array.from({ length: 97 }, (_, index) => {
    const width = index + 64;
    return `[${widthAttr}="${width}"] { min-width: ${width}px !important; width: ${width}px !important; max-width: ${width}px !important; }\n` +
      `[${slotMaxWidthAttr}="${width}"] { max-width: ${width}px !important; }`;
  }).join("\n") + `\n[${scrollAttr}] { overflow-x: auto !important; touch-action: pan-x !important; }\n` +
    `[${scrollAttr}] [${slotMaxWidthAttr}] { flex-shrink: 0 !important; }`;
}

function installVisibleTabWidths(
  controller: SafeTabsController,
  widthAttr: string,
  slotMaxWidthAttr: string,
  scrollAttr: string,
  hiddenAttr: string,
): { sync(): void; dispose(): void } {
  const marked = new Set<DomElement>();
  const markedSlots = new Set<DomElement>();
  const scrolling = new Set<DomElement>();
  const hiddenSlots = new Set<DomElement>();
  const observed = new Set<DomElement>();
  let disposed = false;
  let frame: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const styles = (el: DomElement) => window.getComputedStyle?.(el);
  const isPixelWidth = (value: string | undefined) => /^\d+(?:\.\d+)?px$/.test(value ?? "");
  const px = (value: string | undefined) => Number.parseFloat(value ?? "") || 0;
  const width = (el: DomElement) => el.getBoundingClientRect().width;
  const outerWidth = (el: DomElement) => width(el) + px(styles(el)?.marginLeft) + px(styles(el)?.marginRight);
  const setMarker = (el: DomElement, attr: string, value: string) => {
    if (el.getAttribute(attr) !== value) el.setAttribute(attr, value);
  };
  const clearStale = (previous: Set<DomElement>, current: Set<DomElement>, attr: string) => {
    for (const el of previous) if (!current.has(el)) el.removeAttribute(attr);
    previous.clear();
    for (const el of current) previous.add(el);
  };

  const sync = () => {
    if (disposed) return;
    const nextMarked = new Set<DomElement>();
    const nextMarkedSlots = new Set<DomElement>();
    const nextScrolling = new Set<DomElement>();
    const nextHiddenSlots = new Set<DomElement>();
    const nextObserved = new Set<DomElement>();
    const hiddenIds = controller.getHiddenIds();
    // Read native class-based limits without our own !important rule masking them.
    for (const slot of markedSlots) {
      if (!isPixelWidth(slot.style.maxWidth)) slot.removeAttribute(slotMaxWidthAttr);
    }
    for (const scroll of Array.from(document.querySelectorAll(TABS_SCROLL_SELECTOR))) {
      const tabs = Array.from(scroll.querySelectorAll(TAB_SELECTOR));
      const hidden = (tab: DomElement) => {
        const id = tab.getAttribute("data-testid") ?? "";
        return id === BLANK_TAB_TEST_ID || (
          id.startsWith(AGENT_TAB_PREFIX) && hiddenIds.has(id.slice(AGENT_TAB_PREFIX.length)) &&
          tab.getAttribute("aria-selected") !== "true"
        );
      };
      if (!tabs.some(hidden)) continue;
      const content = resolveTabListContainer(scroll);
      // CSS's :not(:only-child) guards deliberately exclude singleton slots.
      // Mark only the resolved item, never a wrapper containing the + button.
      if (content.children.length === 1) {
        const slot = directChild(tabs.find(hidden)!, content);
        if (slot && slot.querySelectorAll(TAB_SELECTOR).length === 1 &&
          slot.querySelectorAll(NEW_TAB_SELECTOR).length === 0) {
          setMarker(slot, hiddenAttr, "true");
          nextHiddenSlots.add(slot);
        }
      }
      const visible = tabs.filter((tab) => !hidden(tab) && tab.getClientRects().length > 0);
      if (visible.length === 0) continue;
      const viewport = scroll.parentElement;
      const row = scroll.closest(TABS_ROW_SELECTOR);
      if (!viewport || !row) continue;
      // The fit-content ScrollView can already be compressed. Its flex:1
      // parent excludes Paseo's external toolbar actions.
      const viewportWidth = viewport.clientWidth;
      const contentStyle = styles(content);
      let reserved = px(contentStyle?.paddingLeft) + px(contentStyle?.paddingRight);
      const addButton = content.querySelectorAll(NEW_TAB_SELECTOR)[0];
      const addSlot = addButton && directChild(addButton, content);
      if (addSlot) reserved += outerWidth(addSlot);
      if (!visible.every((tab) => isPixelWidth(tab.style.width))) {
        // Paseo 0.23.2 reserves close-button space inside the tab. Only the
        // outer Animated.View may be resized, never the tab or its children.
        const slots = new Map<DomElement, number>();
        for (const tab of visible) {
          const slot = directChild(tab, content);
          if (!slot || slot === tab || isPixelWidth(tab.style.width)) break;
          const style = styles(slot);
          const limit = isPixelWidth(slot.style.maxWidth) ? slot.style.maxWidth : style?.maxWidth;
          const maxWidth = px(limit);
          if (!isPixelWidth(limit) || maxWidth <= 0 || maxWidth > 160) break;
          reserved += px(style?.marginLeft) + px(style?.marginRight);
          slots.set(slot, maxWidth);
        }
        if (slots.size !== visible.length) continue;
        nextObserved.add(viewport);
        if (!(viewportWidth > 0)) continue;
        const layout = computeVisibleFlexSlotMaxWidth(slots.size, viewportWidth - reserved);
        for (const [slot, maxWidth] of slots) {
          if (!layout.requiresHorizontalScroll && maxWidth === layout.maxWidth) continue;
          setMarker(slot, slotMaxWidthAttr, String(layout.maxWidth));
          nextMarkedSlots.add(slot);
        }
        if (layout.requiresHorizontalScroll) {
          setMarker(scroll, scrollAttr, "true");
          nextScrolling.add(scroll);
        }
        continue;
      }
      nextObserved.add(viewport);
      if (!(viewportWidth > 0)) continue;
      const measurementLayer = Array.from(row.children).find((child) => {
        const style = styles(child);
        // accessibilityElementsHidden is not forwarded as aria-hidden by RN Web.
        return style?.position === "absolute" && style.opacity === "0" && style.pointerEvents === "none";
      });
      const measurements = measurementLayer ? Array.from(measurementLayer.children) : [];
      const labelWidths = visible.map((tab) => {
        const handle = tab.querySelectorAll('[data-status-bucket]')[0];
        const label = handle && Array.from(handle.children).find((child) =>
          child.getAttribute("dir") === "auto",
        );
        const text = label?.textContent ?? "";
        // Match text rather than DOM order: SortableInlineList can reorder while
        // Paseo keeps its hidden label measurements in layout-state order.
        const measured = measurements.find((item) => item.textContent === text && width(item) > 0);
        if (measured) nextObserved.add(measured);
        let naturalWidth = measured ? width(measured) : label?.scrollWidth;
        if (!(naturalWidth && naturalWidth > 0)) {
          // Loading labels or a changed native DOM still get a bounded estimate.
          const title = text || tab.getAttribute("aria-label") || "";
          const fontSize = label ? px(styles(label)?.fontSize) || 14 : 14;
          naturalWidth = Array.from(title).reduce((sum, char) =>
            sum + fontSize * (/[^\u0000-\u00ff]/.test(char) ? 1 : 0.6), 0);
        }
        return naturalWidth + (tab.querySelectorAll('[data-testid^="workspace-tab-modified-"]').length ? 12 : 0);
      });
      for (const tab of visible) {
        const slot = directChild(tab, content);
        for (let el: DomElement | null = tab; el && el !== content; el = el.parentElement) {
          const style = styles(el);
          reserved += px(style?.marginLeft) + px(style?.marginRight);
          if (el === slot) break;
        }
      }
      const layout = computeVisibleTabWidths(labelWidths, viewportWidth - reserved);
      visible.forEach((tab, index) => {
        setMarker(tab, widthAttr, String(layout.widths[index]));
        nextMarked.add(tab);
      });
      if (layout.requiresHorizontalScroll) {
        setMarker(scroll, scrollAttr, "true");
        nextScrolling.add(scroll);
      }
    }
    clearStale(marked, nextMarked, widthAttr);
    clearStale(markedSlots, nextMarkedSlots, slotMaxWidthAttr);
    clearStale(scrolling, nextScrolling, scrollAttr);
    clearStale(hiddenSlots, nextHiddenSlots, hiddenAttr);
    for (const el of observed) if (!nextObserved.has(el)) resizeObserver?.unobserve(el);
    for (const el of nextObserved) if (!observed.has(el)) resizeObserver?.observe(el);
    observed.clear();
    for (const el of nextObserved) observed.add(el);
  };
  const schedule = () => {
    if (disposed || frame !== null || timer !== null) return;
    const run = () => { frame = null; timer = null; sync(); };
    if (window.requestAnimationFrame && window.cancelAnimationFrame) {
      frame = window.requestAnimationFrame(run);
    } else {
      timer = setTimeout(run, 0);
    }
  };
  const resizeObserver = window.ResizeObserver ? new window.ResizeObserver(schedule) : null;
  // All instance markers are deliberately absent. React's inline width,
  // title, selection, DOM replacement and theme changes still trigger a pass.
  const containsRow = (node: DomElement) => node.getAttribute?.("data-testid") === "workspace-tabs-row" ||
    Boolean(node.querySelectorAll?.(TABS_ROW_SELECTOR).length);
  const mutationObserver = window.MutationObserver ? new window.MutationObserver((records) => {
    // Terminal output and other unrelated body mutations do not need layout reads.
    if (records.some(({ target, addedNodes, removedNodes }) =>
      (typeof target.closest === "function" ? target : target.parentElement)?.closest(TABS_ROW_SELECTOR) ||
      containsRow(target) || Array.from(addedNodes ?? []).some(containsRow) ||
      Array.from(removedNodes ?? []).some(containsRow),
    )) sync();
  }) : null;
  mutationObserver?.observe(document.body, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ["data-testid", "aria-selected", "aria-label", "style", "class", "hidden", "dir"],
  });
  window.addEventListener?.("resize", schedule);
  return {
    sync,
    dispose() {
      disposed = true;
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
      window.removeEventListener?.("resize", schedule);
      if (frame !== null) window.cancelAnimationFrame?.(frame);
      if (timer !== null) clearTimeout(timer);
      clearStale(marked, new Set(), widthAttr);
      clearStale(markedSlots, new Set(), slotMaxWidthAttr);
      clearStale(scrolling, new Set(), scrollAttr);
      clearStale(hiddenSlots, new Set(), hiddenAttr);
      observed.clear();
    },
  };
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

function parseWorkspaceRouteSegment(): string | null {
  const pathname = window.location?.pathname ?? "";
  const pathMatch = /\/h\/[^/]+\/(?:w|workspace|workspaces)\/([^/?#]+)/.exec(pathname);
  if (!pathMatch?.[1]) return null;
  return decodePaseoPathSegment(pathMatch[1]);
}

function isViewingForeignHostRoute(controller: SafeTabsController): boolean {
  const routeWorkspaceId = parseWorkspaceRouteSegment();
  if (routeWorkspaceId !== null) {
    return controller.availableLayout(routeWorkspaceId) === null;
  }
  const pathname = window.location?.pathname ?? "";
  const agentMatch = /\/h\/[^/]+\/agent\/([^/?#]+)/.exec(pathname);
  if (agentMatch?.[1]) {
    const routeAgentId = decodePaseoPathSegment(agentMatch[1]);
    if (routeAgentId && !controller.canManageAgent(routeAgentId)) {
      return true;
    }
  }
  return false;
}

function resolveCurrentWorkspaceId(controller: SafeTabsController): string | null {
  const routeWorkspaceId = parseWorkspaceRouteSegment();
  if (routeWorkspaceId !== null) {
    return controller.availableLayout(routeWorkspaceId) ? routeWorkspaceId : null;
  }

  if (isViewingForeignHostRoute(controller)) {
    return null;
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
  if (isViewingForeignHostRoute(controller)) {
    return null;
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
  return null;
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
      const workspaceHint = resolveCurrentWorkspaceId(controller);
      if (agentId.length > 0 && controller.canManageAgent(agentId, workspaceHint)) {
        return {
          kind: "agent-close-button",
          agentId,
          workspaceHint,
        };
      }
      return null;
    }

    return resolveTabMenuCloseIntentFromElement(el, controller);
  }

  if (button === 1) {
    const closeBtn = el.closest(CLOSE_BTN_SELECTOR);
    if (closeBtn) {
      const closeTestId = closeBtn.getAttribute("data-testid") ?? "";
      const closeAgentId = closeTestId.slice(CLOSE_BTN_PREFIX.length);
      const workspaceHint = resolveCurrentWorkspaceId(controller);
      if (closeAgentId.length > 0 && controller.canManageAgent(closeAgentId, workspaceHint)) {
        return {
          kind: "agent-tab-middle-click",
          agentId: closeAgentId,
          workspaceHint,
        };
      }
      return null;
    }

    const tabEl = el.closest(AGENT_TAB_SELECTOR);
    if (tabEl) {
      const testId = tabEl.getAttribute("data-testid") ?? "";
      const agentId = testId.slice(AGENT_TAB_PREFIX.length);
      const workspaceHint = resolveCurrentWorkspaceId(controller);
      if (agentId.length > 0 && controller.canManageAgent(agentId, workspaceHint)) {
        return {
          kind: "agent-tab-middle-click",
          agentId,
          workspaceHint,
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

  const instanceStyleId = `paseo-safe-tabs-style-${nextStyleInstanceId++}`;
  const widthAttr = `data-${instanceStyleId}-width`;
  const slotMaxWidthAttr = `data-${instanceStyleId}-slot-max-width`;
  const scrollAttr = `data-${instanceStyleId}-scroll`;
  const hiddenAttr = `data-${instanceStyleId}-hidden-slot`;
  const widthStyles = tabWidthStyleSheet(widthAttr, slotMaxWidthAttr, scrollAttr);
  let styleElement: DomElement | null = null;
  const tabWidths = installVisibleTabWidths(controller, widthAttr, slotMaxWidthAttr, scrollAttr, hiddenAttr);

  const ensureStyleElement = (): DomElement => {
    if (styleElement && styleElement.parentElement) return styleElement;
    const existing = document.getElementById(instanceStyleId);
    if (existing) {
      styleElement = existing;
      return existing;
    }
    const style = document.createElement("style");
    style.id = instanceStyleId;
    style.setAttribute(STYLE_ATTR, "true");
    (document.head ?? document.body).appendChild(style);
    styleElement = style;
    return style;
  };

  const syncStyles = () => {
    const style = ensureStyleElement();
    const text = `${buildStyleSheet(controller.getHiddenIds(), hiddenAttr)}\n${widthStyles}`;
    if (style.textContent !== text) style.textContent = text;
    tabWidths.sync();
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
    void controller.hideAgentById(agentId, { workspaceHint }).catch((err: unknown) => {
      console.warn("[paseo-safe-tabs] Middle-click hide failed:", err);
    });
  };

  // Paseo commits sidebar navigation on pointer down, so the route and row selection already
  // point at the clicked workspace by the time `click` fires. Snapshot them before that.
  let sidebarPress: { workspaceId: string; wasAlreadyActive: boolean } | null = null;

  const noteNavigationIntent = (event: DomEvent) => {
    if (isExternalWorkspaceRowPress(event)) controller.noteExternalWorkspaceNavigation();
    else controller.clearExternalWorkspaceNavigation();
  };

  const resolveSidebarRowPress = (
    event: DomEvent,
  ): { workspaceId: string; wasAlreadyActive: boolean } | null => {
    if (event.button !== undefined && event.button !== 0) return null;
    if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return null;
    const el = event.target as DomElement | null;
    if (!el || typeof el.closest !== "function") return null;
    if (el.closest(SIDEBAR_ROW_TRAILING_SELECTOR)) return null;
    const row = el.closest(SIDEBAR_ROW_SELECTOR);
    if (!row) return null;
    if (row.getAttribute("role") === "checkbox" || row.getAttribute("aria-checked") !== null) {
      return null;
    }
    const testId = row.getAttribute("data-testid");
    if (!testId || !testId.startsWith(SIDEBAR_ROW_PREFIX)) return null;
    const workspaceId = controller.resolveWorkspaceIdFromKey(
      testId.slice(SIDEBAR_ROW_PREFIX.length),
    );
    if (!workspaceId) return null;
    const ariaSelected = row.getAttribute("aria-selected");
    const wasAlreadyActive =
      ariaSelected === "true"
        ? true
        : ariaSelected === "false"
          ? false
          : resolveCurrentWorkspaceId(controller) === workspaceId;
    return { workspaceId, wasAlreadyActive };
  };

  const handlePressStart = (event: DomEvent) => {
    noteNavigationIntent(event);
    const intent = resolveCloseInterceptionIntent(event, controller);
    if (intent) {
      swallowEvent(event);
      return;
    }
    if (event.type === "mousedown" && sidebarPress) return;
    sidebarPress = resolveSidebarRowPress(event);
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
    noteNavigationIntent(event);
    const intent = resolveCloseInterceptionIntent(event, controller);
    if (intent) {
      swallowEvent(event);
      if (intent.kind === "agent-close-button") {
        void controller
          .hideAgentById(intent.agentId, {
            workspaceHint: intent.workspaceHint,
          })
          .catch((err: unknown) => {
            console.warn("[paseo-safe-tabs] Close-button hide failed:", err);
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

    const press = sidebarPress;
    sidebarPress = null;
    const clicked = resolveSidebarRowPress(event);
    if (!clicked) return;
    if (press && press.workspaceId !== clicked.workspaceId) return;

    const wasAlreadyActive = press ? press.wasAlreadyActive : clicked.wasAlreadyActive;
    void controller.handleSidebarWorkspaceClick(clicked.workspaceId, { wasAlreadyActive });
  };

  const handleKeyDown = (event: DomEvent) => {
    if (event.isComposing || event.repeat) return;
    // A new explicit navigation must not inherit a prior workspace-row guard.
    if (event.key === "Enter" || event.key === " ") noteNavigationIntent(event);
    else if (!["Meta", "Control", "Alt", "Shift"].includes(event.key ?? "")) controller.clearExternalWorkspaceNavigation();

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
        void controller
          .hideAgentWindow({
            workspaceId,
            agentId: focusedTab.params.agentId,
            paneId: focusedTab.paneId,
          })
          .catch((err: unknown) => {
            console.warn("[paseo-safe-tabs] Shortcut hide failed:", err);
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
      if (isViewingForeignHostRoute(controller)) return;
      const workspaceId = resolveCurrentWorkspaceId(controller);
      if (!controller.hasHiddenSessions()) return;

      swallowEvent(event);

      void controller.reopenLastHidden(workspaceId).then((reopened) => {
        if (reopened) {
          showWebToast(i18n.formatReopenedToast(reopened.title));
        }
      });
    }
  };

  const captureTarget: DomEventTarget =
    typeof window !== "undefined" && typeof window.addEventListener === "function"
      ? (window as DomEventTarget)
      : document;

  captureTarget.addEventListener("pointerdown", handlePressStart, true);
  captureTarget.addEventListener("mousedown", handlePressStart, true);
  captureTarget.addEventListener("pointerup", handlePressEnd, true);
  captureTarget.addEventListener("mouseup", handlePressEnd, true);
  captureTarget.addEventListener("auxclick", handleAuxClick, true);
  captureTarget.addEventListener("click", handleClick, true);
  captureTarget.addEventListener("keydown", handleKeyDown, true);

  return () => {
    unsubscribeStore();
    tabWidths.dispose();
    captureTarget.removeEventListener("pointerdown", handlePressStart, true);
    captureTarget.removeEventListener("mousedown", handlePressStart, true);
    captureTarget.removeEventListener("pointerup", handlePressEnd, true);
    captureTarget.removeEventListener("mouseup", handlePressEnd, true);
    captureTarget.removeEventListener("auxclick", handleAuxClick, true);
    captureTarget.removeEventListener("click", handleClick, true);
    captureTarget.removeEventListener("keydown", handleKeyDown, true);
    styleElement?.remove();
    styleElement = null;
    activeToast?.remove();
    if (activeToastTimer !== null) clearTimeout(activeToastTimer);
  };
}
