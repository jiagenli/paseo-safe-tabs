import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { compileFunction } from "node:vm";
import React from "react";
import { act, create } from "react-test-renderer";
import ts from "typescript";
import { captureLayoutFocusSnapshot, planWorkspaceReconcile, resolveAgentVisibility } from "../client/layout-policy.ts";
import { PluginWorkspaceUnavailableError } from "@getpaseo/plugin/client";
import * as pluginClient from "@getpaseo/plugin/client";
import { PluginClientStateProvider } from "@getpaseo/plugin/client/host";
import { SafeTabsController, SafeTabsControllerContext } from "../client/controller.ts";
import { parentSessionId } from "../client/workspace-sessions.ts";
import { installWebTabProtection } from "../client/web.ts";
import { computeVisibleFlexSlotMaxWidth, computeVisibleTabWidths } from "../client/tab-widths.ts";

function loadTestModule(path, modules) {
  const filename = new URL(path, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
  const require = createRequire(filename);
  const exports = {};
  compileFunction(outputText, ["require", "exports"])((name) => {
    if (modules[name]) return modules[name];
    if (name === "./use-workspace-sessions" || name === "./subagent-badge") {
      return loadTestModule(`../client/${name.slice(2)}.${name === "./subagent-badge" ? "tsx" : "ts"}`, modules);
    }
    return require(name);
  }, exports);
  return exports;
}

function createMockDom(initialPathname) {
  const windowCaptureListeners = new Map();
  const docCaptureListeners = new Map();
  const elementsById = new Map();

  const head = {
    tagName: "HEAD",
    parentElement: null,
    style: {},
    textContent: "",
    id: "",
    children: [],
    getAttribute: () => null,
    setAttribute() {},
    closest: () => null,
    querySelectorAll: () => [],
    getClientRects: () => [],
    appendChild(child) {
      child.parentElement = head;
      if (child.id) elementsById.set(child.id, child);
      head.children.push(child);
    },
    remove() {},
  };

  const body = { ...head, tagName: "BODY", children: [] };

  const addListener = (map) => (type, fn) => {
    const arr = map.get(type) ?? [];
    arr.push(fn);
    map.set(type, arr);
  };
  const removeListener = (map) => (type, fn) => {
    const arr = map.get(type) ?? [];
    map.set(
      type,
      arr.filter((item) => item !== fn),
    );
  };

  const doc = {
    head,
    body,
    activeElement: null,
    createElement(tag) {
      const attrs = new Map();
      const el = {
        tagName: tag.toUpperCase(),
        parentElement: null,
        style: {},
        textContent: "",
        id: "",
        getAttribute: (k) => attrs.get(k) ?? null,
        setAttribute: (k, v) => attrs.set(k, v),
        closest: () => null,
        querySelectorAll: () => [],
        getClientRects: () => [{ width: 10, height: 10 }],
        appendChild() {},
        remove() {
          if (el.id) elementsById.delete(el.id);
          if (el.parentElement?.children) {
            el.parentElement.children = el.parentElement.children.filter((c) => c !== el);
          }
          el.parentElement = null;
        },
      };
      return el;
    },
    getElementById: (id) => elementsById.get(id) ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: addListener(docCaptureListeners),
    removeEventListener: removeListener(docCaptureListeners),
  };

  const win = {
    location: { pathname: initialPathname },
    navigator: { platform: "MacIntel", userAgent: "Mac OS X" },
    addEventListener: addListener(windowCaptureListeners),
    removeEventListener: removeListener(windowCaptureListeners),
  };

  // Dispatch following W3C capture order: window capture -> document capture
  function dispatchCapture(type, targetEl, init = {}) {
    let immediateStopped = false;
    let propagationStopped = false;
    let defaultPrevented = false;
    const event = {
      type,
      target: targetEl,
      button: init.button ?? 0,
      key: init.key,
      code: init.code,
      metaKey: init.metaKey ?? false,
      shiftKey: init.shiftKey ?? false,
      ctrlKey: init.ctrlKey ?? false,
      altKey: init.altKey ?? false,
      preventDefault() {
        defaultPrevented = true;
      },
      stopPropagation() {
        propagationStopped = true;
      },
      stopImmediatePropagation() {
        immediateStopped = true;
        propagationStopped = true;
      },
    };

    for (const fn of [...(windowCaptureListeners.get(type) ?? [])]) {
      fn(event);
      if (immediateStopped) return { defaultPrevented, propagationStopped };
    }
    if (propagationStopped) return { defaultPrevented, propagationStopped };

    for (const fn of [...(docCaptureListeners.get(type) ?? [])]) {
      fn(event);
      if (immediateStopped) return { defaultPrevented, propagationStopped };
    }
    return { defaultPrevented, propagationStopped };
  }

  return { win, doc, head, dispatchCapture, docCaptureListeners, windowCaptureListeners };
}

// Evaluate the emitted hiding selectors against the fixture tree. Reject syntax
// outside this subset rather than treating unsupported selectors as a match.
function matchesHideSelector(el, selector) {
  const parts = selector.trim().split(/\s+>\s+/);
  const compound = parts.pop();
  if (parts.length && (!el.parentElement || !matchesHideSelector(el.parentElement, parts.join(" > ")))) return false;
  let rest = compound;
  if (rest.startsWith("div")) {
    if (el.tagName !== "DIV") return false;
    rest = rest.slice(3);
  } else if (rest.startsWith("*")) rest = rest.slice(1);
  while (rest) {
    const attr = /^\[([^\]^=]+)(\^?=)?(?:"((?:\\.|[^"])*)")?\]/.exec(rest);
    if (attr) {
      const [, name, op, escaped] = attr;
      const value = escaped?.replace(/\\(.)/g, "$1");
      const actual = el.getAttribute(name);
      if (!(op === "^=" ? actual?.startsWith(value) : op === "=" ? actual === value : actual !== null)) return false;
      rest = rest.slice(attr[0].length);
      continue;
    }
    if (rest.startsWith(":only-child")) {
      if (el.parentElement?.children.length !== 1) return false;
      rest = rest.slice(":only-child".length);
      continue;
    }
    const pseudo = /^:(not|has)\(/.exec(rest);
    assert.ok(pseudo, `Unsupported hiding selector: ${rest}`);
    let depth = 1;
    let end = pseudo[0].length;
    for (; end < rest.length && depth; end++) {
      if (rest[end] === "(") depth++;
      if (rest[end] === ")") depth--;
    }
    assert.equal(depth, 0, "Functional pseudo-class must be balanced");
    const nested = rest.slice(pseudo[0].length, end - 1);
    const hasMatch = (node) => node.children.some((child) => matchesHideSelector(child, nested) || hasMatch(child));
    if (pseudo[1] === "not" ? matchesHideSelector(el, nested) : !hasMatch(el)) return false;
    rest = rest.slice(end);
  }
  return true;
}

function hidingMatches(dom, root, { includeFallback = true } = {}) {
  const selectors = dom.head.children.flatMap((style) =>
    [...style.textContent.matchAll(/([^{}]+)\{\s*display: none !important;\s*\}/g)]
      .flatMap(([, group]) => group.trim().split(/,\s*/)))
    .filter((selector) => includeFallback || !selector.startsWith("[data-paseo-safe-tabs-style-"));
  const visit = (node) => [node, ...node.children.flatMap(visit)];
  return visit(root).filter((node) => selectors.some((selector) => matchesHideSelector(node, selector)));
}

// Old ScrollView and new SortableList rows share measurement and tab fixtures.
function createTabWidthDom() {
  const dom = createMockDom("/h/local/workspace/widths");
  const mutationObservers = [];
  const resizeObservers = [];
  const frames = new Map();
  const stats = { layoutReads: 0, mutationCallbacks: 0 };
  let nextFrame = 1;
  const mutations = [];
  const descendants = (el) => (el.children ?? []).flatMap((child) => [child, ...descendants(child)]);
  const matches = (el, selector) => [...selector.matchAll(/\[([^\]^=]+)(\^?=)?(?:"([^"]*)")?\]/g)]
    .every(([, name, op, value]) => op === "^=" ? el.getAttribute(name)?.startsWith(value) :
      op === "=" ? el.getAttribute(name) === value : el.getAttribute(name) !== null);
  function element(attrs = {}, computed = {}, rectWidth = 0) {
    const el = dom.doc.createElement("div");
    const set = el.setAttribute;
    el.setAttribute = (name, value) => {
      set(name, value);
      mutations.push({ type: "attributes", attributeName: name, target: el });
    };
    el.removeAttribute = (name) => {
      if (el.getAttribute(name) === null) return;
      // createMockDom owns its attribute map; null models a removed attribute.
      set(name, null);
      mutations.push({ type: "attributes", attributeName: name, target: el });
    };
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    el.children = [];
    el.computed = computed;
    el.rectWidth = rectWidth;
    el.clientWidth = rectWidth;
    el.scrollWidth = rectWidth;
    el.getBoundingClientRect = () => { stats.layoutReads++; return { width: el.rectWidth, height: 28 }; };
    el.closest = (selector) => {
      for (let node = el; node; node = node.parentElement) if (matches(node, selector)) return node;
      return null;
    };
    el.querySelectorAll = (selector) => descendants(el).filter((node) => matches(node, selector));
    el.appendChild = (child) => {
      child.parentElement = el;
      el.children.push(child);
      mutations.push({ type: "childList", target: el, addedNodes: [child] });
    };
    return el;
  }
  dom.doc.querySelectorAll = (selector) => descendants(dom.doc.body).filter((node) => matches(node, selector));
  dom.doc.body.querySelectorAll = dom.doc.querySelectorAll;
  dom.win.getComputedStyle = (el) => el.computed ?? {};
  dom.win.requestAnimationFrame = (callback) => { const id = nextFrame++; frames.set(id, callback); return id; };
  dom.win.cancelAnimationFrame = (id) => frames.delete(id);
  dom.win.MutationObserver = class {
    constructor(callback) { this.callback = callback; this.connected = false; mutationObservers.push(this); }
    observe(target, options) { this.target = target; this.options = options; this.connected = true; }
    disconnect() { this.connected = false; }
  };
  dom.win.ResizeObserver = class {
    constructor(callback) { this.callback = callback; this.targets = new Set(); this.connected = true; resizeObservers.push(this); }
    observe(el) { this.targets.add(el); }
    unobserve(el) { this.targets.delete(el); }
    disconnect() { this.targets.clear(); this.connected = false; }
  };
  const hiddenIds = new Set();
  const subscribers = new Set();
  const controller = {
    getHiddenIds: () => hiddenIds,
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
  };
  const marker = (el, kind = "width") => {
    const style = dom.head.children.find((el) => el.id.startsWith("paseo-safe-tabs-style-"));
    return el.getAttribute(`data-${style.id}-${kind}`);
  };
  function row({ labels = [300, 40], hiddenCount = 11, fallback = false, railWidth = 964, blank = false,
    layout = "legacy", auxiliary = true, inlineAdd = !fallback, slotMaxWidth = "160px" } = {}) {
    const nativeRow = element({ "data-testid": "workspace-tabs-row" });
    const measurements = element({}, { position: "absolute", opacity: "0", pointerEvents: "none" });
    const rail = element({}, { flex: "1" }, railWidth);
    const scroll = element({ "data-testid": "workspace-tabs-scroll" }, { overflowX: fallback ? "auto" : "hidden" }, 180);
    const tabsContent = layout === "flex" ? null : element({}, { paddingLeft: "4px", paddingRight: "4px" });
    const content = layout === "flex" ? scroll : layout === "overflow" ? element() : tabsContent;
    nativeRow.appendChild(measurements);
    nativeRow.appendChild(rail);
    rail.appendChild(scroll);
    if (tabsContent) scroll.appendChild(tabsContent);
    if (layout === "overflow") tabsContent.appendChild(content);
    const tabs = [];
    const addTab = (id, labelWidth, selected = false, isHidden = false) => {
      const wrapper = element({}, { transform: "translate3d(0,0,0)" });
      const slot = element({}, layout === "legacy" ? { marginLeft: "2px", marginRight: "2px" } : {});
      if (layout !== "legacy") Object.assign(wrapper.computed,
        { minWidth: "64px", maxWidth: slotMaxWidth, flexShrink: fallback ? "0" : "1", marginLeft: "2px", marginRight: "2px" });
      const hover = element({}, { position: "relative" });
      const tab = element({ "data-testid": id, "aria-selected": String(selected), "aria-label": `title-${id}` });
      tab.style = layout === "legacy" ? { minWidth: "68px", width: "68px", maxWidth: "68px" } : {};
      const handle = element({ "data-status-bucket": "none" });
      const icon = element();
      const label = element({ dir: "auto" }, { fontSize: "14px" }, Math.min(labelWidth, 30));
      label.textContent = `title-${id}`;
      label.scrollWidth = labelWidth;
      const measure = element({}, {}, labelWidth);
      measure.textContent = label.textContent;
      measurements.appendChild(measure);
      content.appendChild(wrapper);
      wrapper.appendChild(slot);
      slot.appendChild(hover);
      hover.appendChild(tab);
      hover.appendChild(element({ "data-testid": `workspace-agent-close-${id}` }));
      tab.appendChild(handle);
      handle.appendChild(icon);
      handle.appendChild(label);
      tab.getClientRects = () => {
        const agentId = id.slice("workspace-tab-agent_".length);
        return (id.endsWith("15_paseo-safe-tabs_5_blank") || hiddenIds.has(agentId) && tab.getAttribute("aria-selected") !== "true")
          ? [] : [{ width: 68, height: 28 }];
      };
      if (isHidden) hiddenIds.add(id.slice("workspace-tab-agent_".length));
      const item = { tab, label, measure, wrapper, slot, hover };
      tabs.push(item);
      return item;
    };
    labels.forEach((width, i) => addTab(`workspace-tab-agent_visible${i}`, width, i === 0));
    for (let i = 0; i < hiddenCount; i++) addTab(`workspace-tab-agent_hidden${i}`, 300, false, true);
    if (blank) addTab("workspace-tab-plugin_workspace_15_paseo-safe-tabs_5_blank", 60);
    const addSlot = element({}, {}, 36);
    addSlot.appendChild(element({ "data-testid": "workspace-new-tab-button" }, {}, 28));
    if (inlineAdd) {
      content.appendChild(addSlot);
    } else {
      nativeRow.appendChild(addSlot);
    }
    if (layout !== "legacy" && auxiliary) {
      content.appendChild(element({ "data-testid": "sortable-insertion-indicator" }, { position: "absolute" }));
      content.appendChild(element({ "aria-live": "polite" }, { position: "absolute", width: "1px" }));
    }
    nativeRow.parentElement = dom.doc.body;
    dom.doc.body.children.push(nativeRow);
    mutations.push({ type: "childList", target: dom.doc.body, addedNodes: [nativeRow] });
    return { nativeRow, measurements, rail, scroll, tabsContent, content, tabs, addTab, addSlot };
  }
  const flushMutations = () => {
    let passes = 0;
    while (mutations.length) {
      assert.ok(++passes < 10, "Observer mutations must settle without a callback loop");
      const records = mutations.splice(0);
      for (const observer of mutationObservers) {
        const relevant = records.filter((record) => observer.connected &&
          (record.type !== "attributes" || observer.options.attributeFilter.includes(record.attributeName)));
        if (relevant.length) { stats.mutationCallbacks++; observer.callback(relevant); }
      }
    }
    return passes;
  };
  const flushFrames = () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const fn of pending) fn();
    flushMutations();
  };
  const notify = () => { for (const fn of subscribers) fn(); flushMutations(); };
  const start = () => {
    globalThis.window = dom.win;
    globalThis.document = dom.doc;
    mutations.length = 0;
    return installWebTabProtection(controller, { formatReopenedToast: String });
  };
  return { ...dom, row, marker, element, hiddenIds, subscribers, start, notify, mutations,
    flushMutations, flushFrames, mutationObservers, resizeObservers, frames, stats };
}

function createMockLayout(workspaceId, initialTabs, options = {}) {
  let tabs = [...initialTabs];
  let activeTabId = initialTabs[0]?.id ?? null;
  const listeners = new Set();
  const notify = () => {
    for (const l of [...listeners]) l({ type: "changed" });
  };
  return {
    workspaceId,
    get: () => ({
      panes: [{ id: "main", kind: "main", tabIds: tabs.map((t) => t.id), activeTabId }],
      tabs: [...tabs],
      focusedPaneId: "main",
      focusedTabId: activeTabId,
      explorer: { visible: false },
    }),
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    focus(tabId) {
      if (tabs.some((t) => t.id === tabId)) {
        activeTabId = tabId;
        notify();
      }
    },
    open(target, openOpts) {
      if (options.failOpenBlank && target.panelId === "blank") {
        throw new Error('Panel "paseo-safe-tabs/blank" is not registered');
      }
      const qualified = target.panelId.includes("/")
        ? target.panelId
        : `paseo-safe-tabs/${target.panelId}`;
      let existing = tabs.find(
        (t) =>
          t.panelId === qualified &&
          JSON.stringify(t.params) === JSON.stringify(target.params ?? {}),
      );
      if (!existing) {
        existing = {
          id:
            qualified === "paseo-safe-tabs/blank"
              ? "plugin_workspace_15_paseo-safe-tabs_5_blank"
              : `tab_${Math.random().toString(36).slice(2, 8)}`,
          paneId: "main",
          panelId: qualified,
          params: target.params ?? {},
          locations: ["workspace"],
          title: qualified,
          modified: false,
        };
        tabs = [...tabs, existing];
      }
      if ((openOpts?.intent ?? "reveal") !== "background") {
        activeTabId = existing.id;
      }
      notify();
      return { tabId: existing.id, paneId: "main" };
    },
    close(tabId) {
      Promise.resolve().then(() => {
        tabs = tabs.filter((t) => t.id !== tabId);
        if (activeTabId === tabId) activeTabId = tabs[0]?.id ?? null;
        notify();
      });
    },
    move() {
      throw new PluginWorkspaceUnavailableError();
    },
    closePane() {},
    explorer: { show() {}, hide() {}, toggle() {} },
  };
}

function createMockClient({ layouts, initialAgents = [] }) {
  const metadataPatches = [];
  let subObserver = null;
  const agentMap = new Map(initialAgents.map((a) => [a.id, { ...a }]));
  return {
    metadataPatches,
    snapshot(agents) {
      agentMap.clear();
      for (const agent of agents) agentMap.set(agent.id, agent);
      subObserver.snapshot({ entries: agents.map((agent) => ({ agent })), subscriptionId: "sub_1" });
    },
    upsert(agent) {
      agentMap.set(agent.id, agent);
      subObserver.update({ type: "agent_update", payload: { kind: "upsert", agent } });
    },
    remove(agentId) {
      agentMap.delete(agentId);
      subObserver.update({ type: "agent_update", payload: { kind: "remove", agentId } });
    },
    client: {
      workspaceLayout(wsId) {
        const l = layouts.get(wsId);
        if (!l) throw new PluginWorkspaceUnavailableError();
        return l;
      },
      paseo: {
        agents: {
          list() {
            const entries = [...agentMap.values()].map((agent) => ({ agent }));
            return Promise.resolve({
              entries,
              subscription: {
                subscribe(obs) {
                  subObserver = obs;
                  obs.snapshot({ entries, subscriptionId: "sub_1" });
                  return () => {
                    subObserver = null;
                  };
                },
                release: async () => {},
              },
            });
          },
          ref(agentId) {
            return {
              async setMetadata(patch) {
                metadataPatches.push({ agentId, patch });
                const cur = agentMap.get(agentId);
                if (!cur) throw new Error(`Unknown agent on this host: ${agentId}`);
                const nextMeta = { ...(cur.metadata ?? {}) };
                for (const [k, v] of Object.entries(patch)) {
                  if (v === null) delete nextMeta[k];
                  else nextMeta[k] = v;
                }
                const updated = { ...cur, metadata: nextMeta };
                agentMap.set(agentId, updated);
                subObserver?.update({
                  type: "agent_update",
                  payload: { kind: "upsert", agent: updated },
                });
              },
            };
          },
        },
      },
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Test 1 (Regression): Multi-host isolation — Host A (remote, even legacy v1.0.2 on document capture)
// must NOT swallow or hijack close-button clicks on Host B (local workspace)!
{
  const dom = createMockDom("/h/srv_local/workspace/wks_local");
  globalThis.window = dom.win;
  globalThis.document = dom.doc;

  // Remote host (MeituanMac) has its own persisted workspace & agent
  const remoteLayout = createMockLayout("wks_remote", [
    {
      id: "tab_remote",
      paneId: "main",
      panelId: "paseo/agent",
      params: { agentId: "agent_remote" },
      locations: ["workspace"],
      title: "Remote Agent",
      modified: false,
    },
  ]);
  const remoteMock = createMockClient({
    layouts: new Map([["wks_remote", remoteLayout]]),
    initialAgents: [{ id: "agent_remote", workspaceId: "wks_remote", title: "Remote", metadata: {} }],
  });

  // Local host has wks_local & agent_local
  const localLayout = createMockLayout("wks_local", [
    {
      id: "tab_local",
      paneId: "main",
      panelId: "paseo/agent",
      params: { agentId: "agent_local" },
      locations: ["workspace"],
      title: "Local Agent",
      modified: false,
    },
  ]);
  const localMock = createMockClient({
    layouts: new Map([["wks_local", localLayout]]),
    initialAgents: [{ id: "agent_local", workspaceId: "wks_local", title: "Local", metadata: {} }],
  });

  // Simulate BOTH a legacy v1.0.2 listener on document capture (registered FIRST!)
  // AND two v1.0.3 plugin instances sharing the same window/document!
  let legacyDocSwallowed = false;
  dom.doc.addEventListener(
    "click",
    (e) => {
      legacyDocSwallowed = true;
      e.stopImmediatePropagation();
    },
    true,
  );

  const remoteCtrl = new SafeTabsController(remoteMock.client);
  const cleanupRemoteWeb = installWebTabProtection(remoteCtrl, {
    formatReopenedToast: (t) => String(t),
  });

  const localCtrl = new SafeTabsController(localMock.client);
  const cleanupLocalWeb = installWebTabProtection(localCtrl, {
    formatReopenedToast: (t) => String(t),
  });

  await sleep(15);

  // Click close button on agent_local while viewing /h/srv_local/workspace/wks_local
  const closeBtn = {
    getAttribute: (name) =>
      name === "data-testid" ? "workspace-agent-close-agent_local" : null,
    closest: (sel) => (sel.includes("workspace-agent-close-") ? closeBtn : null),
  };
  dom.dispatchCapture("click", closeBtn, { button: 0 });
  await sleep(20);

  assert.equal(legacyDocSwallowed, false, "Window capture must beat legacy document capture on owned host");
  assert.equal(remoteCtrl.isHidden("agent_local"), false, "Remote host must NOT mark local agent hidden");
  assert.equal(remoteMock.metadataPatches.length, 0, "Remote host must NOT receive metadata write");
  assert.equal(localCtrl.isHidden("agent_local"), true, "Local host MUST hide its own agent");
  assert.equal(localCtrl.countHiddenInWorkspace("wks_local"), 1);
  assert.equal(
    localLayout.get().focusedTabId,
    "plugin_workspace_15_paseo-safe-tabs_5_blank",
    "Local workspace must switch focus to blank overview panel",
  );
  assert.equal(localMock.metadataPatches.length, 1);

  // Verify each host maintains its own <style> element without overwriting the other
  assert.equal(dom.head.children.length, 2, "Each host instance must own a distinct <style> element");
  assert.equal(
    dom.head.children.some((s) => s.textContent.includes("agent_local")),
    true,
  );

  cleanupLocalWeb();
  cleanupRemoteWeb();
  localCtrl.dispose();
  remoteCtrl.dispose();
  console.log("PASS Test 1: Multi-host click & style isolation (including legacy v1.0.2 peer host)");
}

// Test 2 (Regression): Rollback when blank panel cannot open -> never leaves tab hidden while active
{
  const layout = createMockLayout(
    "wks_1",
    [
      {
        id: "tab_1",
        paneId: "main",
        panelId: "paseo/agent",
        params: { agentId: "agent_1" },
        locations: ["workspace"],
        title: "Agent 1",
        modified: false,
      },
    ],
    { failOpenBlank: true },
  );
  const { client, metadataPatches } = createMockClient({
    layouts: new Map([["wks_1", layout]]),
    initialAgents: [{ id: "agent_1", workspaceId: "wks_1", title: "Agent 1", metadata: {} }],
  });
  const ctrl = new SafeTabsController(client);
  await sleep(10);

  const ok = await ctrl.hideAgentById("agent_1", { workspaceHint: "wks_1" });
  assert.equal(ok, false);
  assert.equal(ctrl.isHidden("agent_1"), false);
  assert.equal(metadataPatches.length, 0);
  ctrl.dispose();
  console.log("PASS Test 2: Transactional rollback when active tab cannot be defocused");
}

{
  const layout = createMockLayout("wks_1", [
    {
      id: "agent_hidden",
      paneId: "main",
      panelId: "paseo/agent",
      params: { agentId: "agent_hidden" },
      locations: ["workspace"],
      title: "1207-创建开发任务",
      modified: false,
    },
  ]);
  const { client, metadataPatches } = createMockClient({
    layouts: new Map([["wks_1", layout]]),
    initialAgents: [
      {
        id: "agent_hidden",
        workspaceId: "wks_1",
        title: "1207-创建开发任务",
        metadata: { "safeTabs.hidden": true, "safeTabs.hiddenAt": 1796697000000 },
      },
    ],
  });

  const ctrl = new SafeTabsController(client);
  await sleep(25);

  assert.deepEqual(metadataPatches, [], "Must NOT clear safeTabs.hidden when stale local layout had hidden tab active");
  assert.equal(ctrl.isHidden("agent_hidden"), true);
  assert.equal(
    layout.get().focusedTabId,
    "plugin_workspace_15_paseo-safe-tabs_5_blank",
    "Stale active hidden tab must be defocused to blank overview panel",
  );
  ctrl.dispose();
  console.log("PASS Test 3: Stale local activeTabId on boot/reconnect defocuses locally without clearing server metadata");
}

{
  let hydratedTabs = [];
  let hydratedActiveId = null;
  const listeners = new Set();
  const lazyLayout = {
    workspaceId: "wks_lazy",
    get: () => ({
      panes:
        hydratedTabs.length > 0
          ? [{ id: "main", kind: "main", tabIds: hydratedTabs.map((t) => t.id), activeTabId: hydratedActiveId }]
          : [],
      tabs: [...hydratedTabs],
      focusedPaneId: hydratedTabs.length > 0 ? "main" : null,
      focusedTabId: hydratedActiveId,
      explorer: { visible: false },
    }),
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    hydrate(tabs, activeId) {
      hydratedTabs = [...tabs];
      hydratedActiveId = activeId;
      for (const l of [...listeners]) l({ type: "changed" });
    },
    focus(tabId) {
      if (hydratedTabs.some((t) => t.id === tabId)) {
        hydratedActiveId = tabId;
        for (const l of [...listeners]) l({ type: "changed" });
      }
    },
    open(target) {
      const qualified = target.panelId.includes("/")
        ? target.panelId
        : `paseo-safe-tabs/${target.panelId}`;
      let existing = hydratedTabs.find((t) => t.panelId === qualified);
      if (!existing) {
        existing = {
          id: "plugin_workspace_15_paseo-safe-tabs_5_blank",
          paneId: "main",
          panelId: qualified,
          params: target.params ?? {},
          locations: ["workspace"],
          title: qualified,
          modified: false,
        };
        hydratedTabs = [...hydratedTabs, existing];
      }
      hydratedActiveId = existing.id;
      for (const l of [...listeners]) l({ type: "changed" });
      return { tabId: existing.id, paneId: "main" };
    },
    close(tabId) {
      hydratedTabs = hydratedTabs.filter((t) => t.id !== tabId);
      if (hydratedActiveId === tabId) hydratedActiveId = hydratedTabs[0]?.id ?? null;
      for (const l of [...listeners]) l({ type: "changed" });
    },
    move() {
      throw new PluginWorkspaceUnavailableError();
    },
    closePane() {},
    explorer: { show() {}, hide() {}, toggle() {} },
  };

  const { client, metadataPatches } = createMockClient({
    layouts: new Map([["wks_lazy", lazyLayout]]),
    initialAgents: [
      {
        id: "agent_lazy_hidden",
        workspaceId: "wks_lazy",
        title: "Lazy Hidden",
        metadata: { "safeTabs.hidden": true, "safeTabs.hiddenAt": 1796697000000 },
      },
      {
        id: "agent_lazy_visible",
        workspaceId: "wks_lazy",
        title: "Lazy Visible",
        metadata: {},
      },
    ],
  });

  const ctrl = new SafeTabsController(client);
  await sleep(20);

  lazyLayout.hydrate(
    [
      {
        id: "tab_lazy_hidden",
        paneId: "main",
        panelId: "paseo/agent",
        params: { agentId: "agent_lazy_hidden" },
        locations: ["workspace"],
        title: "Lazy Hidden",
        modified: false,
      },
      {
        id: "tab_lazy_visible",
        paneId: "main",
        panelId: "paseo/agent",
        params: { agentId: "agent_lazy_visible" },
        locations: ["workspace"],
        title: "Lazy Visible",
        modified: false,
      },
    ],
    "tab_lazy_hidden",
  );
  await sleep(20);

  assert.deepEqual(metadataPatches, [], "Lazy hydration must NOT unhide stale active hidden tab");
  assert.equal(ctrl.isHidden("agent_lazy_hidden"), true);
  assert.equal(lazyLayout.get().focusedTabId, "tab_lazy_visible", "Must defocus onto visible sibling");
  ctrl.dispose();
  console.log("PASS Test 4: Lazy workspace hydration defocuses stale active hidden tab onto visible sibling");
}

{
  const layout = createMockLayout("wks_peer", [
    {
      id: "tab_peer_agent",
      paneId: "main",
      panelId: "paseo/agent",
      params: { agentId: "agent_peer" },
      locations: ["workspace"],
      title: "Peer Agent",
      modified: false,
    },
    {
      id: "tab_readme",
      paneId: "main",
      panelId: "paseo/file",
      params: { path: "README.md" },
      locations: ["workspace"],
      title: "README.md",
      modified: false,
    },
  ]);

  let pushedObserver = null;
  const metadataPatches = [];
  const agentStore = new Map([
    ["agent_peer", { id: "agent_peer", workspaceId: "wks_peer", title: "Peer Agent", metadata: {} }],
  ]);
  const client = {
    workspaceLayout(wsId) {
      if (wsId !== "wks_peer") throw new PluginWorkspaceUnavailableError();
      return layout;
    },
    paseo: {
      agents: {
        list() {
          const entries = [...agentStore.values()].map((agent) => ({ agent }));
          return Promise.resolve({
            entries,
            subscription: {
              subscribe(obs) {
                pushedObserver = obs;
                obs.snapshot({ entries, subscriptionId: "sub_peer" });
                return () => {
                  pushedObserver = null;
                };
              },
              release: async () => {},
            },
          });
        },
        ref(agentId) {
          return {
            async setMetadata(patch) {
              metadataPatches.push({ agentId, patch });
              const cur = agentStore.get(agentId);
              const nextMeta = { ...(cur.metadata ?? {}) };
              for (const [k, v] of Object.entries(patch)) {
                if (v === null) delete nextMeta[k];
                else nextMeta[k] = v;
              }
              const updated = { ...cur, metadata: nextMeta };
              agentStore.set(agentId, updated);
              pushedObserver?.update({
                type: "agent_update",
                payload: { kind: "upsert", agent: updated },
              });
            },
          };
        },
      },
    },
  };

  const ctrl = new SafeTabsController(client);
  await sleep(20);
  assert.equal(layout.get().focusedTabId, "tab_peer_agent");

  const hiddenRecord = {
    id: "agent_peer",
    workspaceId: "wks_peer",
    title: "Peer Agent",
    metadata: { "safeTabs.hidden": true, "safeTabs.hiddenAt": Date.now() - 5000 },
  };
  agentStore.set("agent_peer", hiddenRecord);
  pushedObserver.update({
    type: "agent_update",
    payload: { kind: "upsert", agent: hiddenRecord },
  });
  await sleep(20);

  assert.equal(ctrl.isHidden("agent_peer"), true);
  assert.equal(layout.get().focusedTabId, "tab_readme", "Peer client must defocus remotely hidden tab to README.md");
  assert.deepEqual(metadataPatches, [], "Remote hide must not bounce back an unhide write");

  layout.close("tab_readme");
  await sleep(25);

  assert.equal(ctrl.isHidden("agent_peer"), true, "Closing last visible file tab must NOT unhide hidden agent tab");
  assert.deepEqual(metadataPatches, [], "Close-tab fallback must NOT send setMetadata unhide");
  assert.equal(
    layout.get().focusedTabId,
    "plugin_workspace_15_paseo-safe-tabs_5_blank",
    "Close-tab fallback must open and focus blank overview panel",
  );

  layout.focus("tab_peer_agent");
  await sleep(30);

  assert.equal(ctrl.isHidden("agent_peer"), false, "Intentional post-sync external focus MUST unhide agent");
  assert.equal(metadataPatches.length, 1);
  assert.deepEqual(metadataPatches[0], {
    agentId: "agent_peer",
    patch: { "safeTabs.hidden": null, "safeTabs.hiddenAt": null },
  });

  ctrl.dispose();
  console.log("PASS Test 5: Live peer hide, non-agent tab close fallback, and intentional external focus restore");
}

{
  const layout = createMockLayout("wks_boot", [
    {
      id: "plugin_workspace_15_paseo-safe-tabs_5_blank",
      paneId: "main",
      panelId: "paseo-safe-tabs/blank",
      params: {},
      locations: ["workspace"],
      title: "paseo-safe-tabs/blank",
      modified: false,
    },
    {
      id: "tab_boot_hidden",
      paneId: "main",
      panelId: "paseo/agent",
      params: { agentId: "agent_boot_hidden" },
      locations: ["workspace"],
      title: "Boot Hidden",
      modified: false,
    },
  ]);

  let resolveList;
  let subObserver = null;
  const metadataPatches = [];
  const client = {
    workspaceLayout(wsId) {
      if (wsId !== "wks_boot") throw new PluginWorkspaceUnavailableError();
      return layout;
    },
    paseo: {
      agents: {
        list() {
          return new Promise((resolve) => {
            resolveList = resolve;
          });
        },
        ref(agentId) {
          return {
            async setMetadata(patch) {
              metadataPatches.push({ agentId, patch });
            },
          };
        },
      },
    },
  };

  const ctrl = new SafeTabsController(client);
  ctrl.noteWorkspaceId("wks_boot");
  await sleep(20);

  assert.equal(
    layout.get().focusedTabId,
    "plugin_workspace_15_paseo-safe-tabs_5_blank",
    "Blank panel must stay active while agents.list snapshot is in flight",
  );
  assert.deepEqual(metadataPatches, []);

  const entries = [
    {
      agent: {
        id: "agent_boot_hidden",
        workspaceId: "wks_boot",
        title: "Boot Hidden",
        metadata: { "safeTabs.hidden": true, "safeTabs.hiddenAt": 1796697000000 },
      },
    },
  ];
  resolveList({
    entries,
    subscription: {
      subscribe(obs) {
        subObserver = obs;
        obs.snapshot({ entries, subscriptionId: "sub_boot" });
        return () => {
          subObserver = null;
        };
      },
      release: async () => {},
    },
  });
  await sleep(25);

  assert.equal(ctrl.isHidden("agent_boot_hidden"), true);
  assert.equal(
    layout.get().focusedTabId,
    "plugin_workspace_15_paseo-safe-tabs_5_blank",
    "Blank panel must remain active when all sibling agent tabs are hidden",
  );
  assert.deepEqual(metadataPatches, []);

  subObserver.update({
    type: "agent_update",
    payload: {
      kind: "upsert",
      agent: {
        id: "agent_boot_hidden",
        workspaceId: "wks_boot",
        title: "Boot Hidden",
        metadata: {},
      },
    },
  });
  await sleep(25);

  assert.equal(ctrl.isHidden("agent_boot_hidden"), false);
  assert.equal(layout.get().focusedTabId, "tab_boot_hidden", "Blank tab must yield focus to peer-restored sibling");
  assert.equal(
    layout.get().tabs.some((t) => t.panelId === "paseo-safe-tabs/blank"),
    false,
    "Blank tab must close after yielding to visible sibling",
  );
  assert.deepEqual(metadataPatches, [], "Yielding blank tab to peer-restored agent must not write metadata");

  ctrl.dispose();
  console.log("PASS Test 6: Cold-boot delayed snapshot with active blank panel and peer-restore blank yield");
}

const blankId = "plugin_workspace_15_paseo-safe-tabs_5_blank";
const hiddenMetadata = { "safeTabs.hidden": true, "safeTabs.hiddenAt": 123 };
function agentTab(id, paneId = "main") {
  return { id, paneId, panelId: "paseo/agent", params: { agentId: id } };
}
const blank = { id: blankId, paneId: "main", panelId: "paseo-safe-tabs/blank", params: {} };
const fileTab = { id: "file", paneId: "main", panelId: "paseo/file", params: {} };

{
  const workspaceId = "ghosts";
  const layout = createMockLayout(workspaceId, [agentTab("hidden"), agentTab("ghost"), agentTab("archived"), blank]);
  const records = [
    { id: "hidden", workspaceId, metadata: hiddenMetadata },
    { id: "archived", workspaceId, archivedAt: "2026-12-01", metadata: {} },
  ];
  const fixture = createMockClient({ layouts: new Map([[workspaceId, layout]]), initialAgents: records });
  const opens = [];
  const closes = [];
  const { open, close } = layout;
  layout.open = (...args) => { opens.push(args); return open(...args); };
  layout.close = (id) => { closes.push(id); close(id); };

  const ctrl = new SafeTabsController(fixture.client);
  await Promise.resolve();
  assert.equal(layout.get().focusedTabId, blankId);
  assert.deepEqual(opens, [], "Reuse the blank in this pane");
  assert.deepEqual(closes, [], "Archived and unknown siblings must not displace the blank");

  const restored = [{ ...records[0], metadata: {} }, records[1]];
  fixture.snapshot(restored);
  fixture.snapshot(restored);
  await Promise.resolve();
  assert.deepEqual(closes, [blankId], "Queue only one close before the host microtask runs");
  assert.equal(layout.get().focusedTabId, "hidden");
  assert.deepEqual(fixture.metadataPatches, []);
  ctrl.dispose();
  console.log("PASS Test 7: Archived and unknown siblings preserve the existing blank, asynchronous close runs once");
}

{
  const workspaceId = "reconnect";
  const record = { id: "peer", workspaceId, metadata: {} };
  const layout = createMockLayout(workspaceId, [agentTab("peer"), fileTab]);
  const fixture = createMockClient({ layouts: new Map([[workspaceId, layout]]), initialAgents: [record] });
  const ctrl = new SafeTabsController(fixture.client);
  await Promise.resolve();
  assert.equal(ctrl.isSnapshotReady(), true);
  assert.equal(layout.get().focusedTabId, "peer");

  fixture.snapshot([{ ...record, metadata: hiddenMetadata }]);
  assert.equal(ctrl.isHidden("peer"), true);
  assert.equal(layout.get().focusedTabId, fileTab.id);
  assert.deepEqual(fixture.metadataPatches, []);
  ctrl.dispose();
  console.log("PASS Test 8: A reconnect snapshot defocuses the peer-hidden active tab in a previously synced workspace");
}

{
  const workspaceId = "rapid-hide";
  const layout = createMockLayout(workspaceId, [agentTab("rapid"), fileTab]);
  const fixture = createMockClient({
    layouts: new Map([[workspaceId, layout]]),
    initialAgents: [{ id: "rapid", workspaceId, metadata: hiddenMetadata }],
  });
  const ctrl = new SafeTabsController(fixture.client);
  await Promise.resolve();
  const request = { workspaceId, agentId: "rapid" };
  await ctrl.showAgentWindow(request);
  assert.equal(layout.get().focusedTabId, "rapid");
  await sleep(10);
  assert.equal(await ctrl.hideAgentWindow(request), true);
  await sleep(220);
  assert.equal(layout.get().focusedTabId, fileTab.id);
  assert.equal(ctrl.isHidden("rapid"), true);
  assert.deepEqual(fixture.metadataPatches.map(({ patch }) => patch["safeTabs.hidden"]), [null, true]);
  await ctrl.showAgentWindow(request);
  await ctrl.hideAgentWindow(request);
  fixture.snapshot([{ id: "rapid", workspaceId, metadata: {} }]);
  assert.equal(ctrl.isHidden("rapid"), false);
  await sleep(220);
  assert.equal(layout.get().focusedTabId, fileTab.id, "A peer restore must not rearm the canceled local focus timers");
  ctrl.dispose();
  console.log("PASS Test 9: Hiding immediately after restore keeps focus and metadata hidden past both reveal timers");
}

{
  const source = { agentId: "hidden", snapshotReady: true, hasActiveRecord: true, archived: false,
    metadataHiddenAt: 123, activeOverride: null };
  const visibility = (overrides = {}) => resolveAgentVisibility({ ...source, ...overrides });
  assert.deepEqual(visibility(), { kind: "hidden", hiddenAt: 123 });
  assert.deepEqual(visibility({ metadataHiddenAt: null }), { kind: "visible" });
  for (const change of [{ snapshotReady: false }, { archived: true }, { hasActiveRecord: false }]) {
    assert.deepEqual(visibility(change), { kind: "unknown" });
  }
  assert.deepEqual(visibility({ snapshotReady: false, activeOverride: { hidden: false, hiddenAt: 0 } }), { kind: "visible" });
  assert.deepEqual(visibility({ activeOverride: { hidden: true, hiddenAt: 321 } }), { kind: "hidden", hiddenAt: 321 });

  const tab = agentTab("hidden");
  function state(tabs, activeTabId, focusedTabId = activeTabId) {
    return { tabs, panes: [{ id: "main", kind: "main", activeTabId,
      tabIds: tabs.filter((t) => t.paneId === "main").map((t) => t.id) }],
      focusedTabId, focusedPaneId: "main" };
  }
  function plan(layoutState, previous, overrides) {
    return planWorkspaceReconcile({ layoutState, snapshotReady: true,
      syncState: previous ? { kind: "synced", baseline: captureLayoutFocusSnapshot(previous) } : { kind: "awaiting-sync" },
      trigger: "layout-change", getAgentVisibility: () => visibility(),
      isWithinPostHideGuard: () => false, isTabPendingClose: () => false, isPlaceholderBlank: () => true,
      ...overrides });
  }
  function assertDefocus(result) {
    assert.deepEqual(result.revealAgentIds, []);
    assert.deepEqual(result.defocusAgentIds, [tab.id]);
  }
  const fallback = state([tab], tab.id);
  for (const panelId of ["paseo/new_tab", "paseo/commit_diff", "paseo/file"]) {
    const previous = state([tab, { ...fileTab, panelId }], fileTab.id);
    assertDefocus(plan(fallback, previous));
  }
  assertDefocus(plan(fallback, null));
  assert.equal(plan(state([], null), fallback).nextSyncState.kind, "awaiting-sync");
  assert.equal(plan(fallback, null, { snapshotReady: false }).nextSyncState.kind, "awaiting-sync");

  const overlay = agentTab(tab.id, null);
  const before = state([fileTab, overlay], fileTab.id);
  const focused = state([fileTab, overlay], fileTab.id, overlay.id);
  assertDefocus(plan(focused, before, { trigger: "server-sync" }));
  assertDefocus(plan(state([overlay], null, overlay.id), before));
  assertDefocus(plan(state([fileTab, tab], fileTab.id, tab.id), before));
  assert.deepEqual(plan(focused, before).revealAgentIds, [overlay.id]);
  assertDefocus(plan(focused, before, { isTabPendingClose: (id) => id === fileTab.id }));
  const guarded = plan(focused, before, { isWithinPostHideGuard: () => true });
  assertDefocus(guarded);
  assert.deepEqual(guarded.rearmGuardAgentIds, [overlay.id]);

  const workspaceId = "mobile";
  const layout = createMockLayout(workspaceId, [fileTab, overlay]);
  let overlayId = overlay.id;
  const { get, focus } = layout;
  layout.get = () => state(get().tabs, fileTab.id, overlayId);
  layout.focus = (id) => { overlayId = id; focus(id); };
  const fixture = createMockClient({ layouts: new Map([[workspaceId, layout]]),
    initialAgents: [{ id: tab.id, workspaceId, metadata: hiddenMetadata }] });
  const ctrl = new SafeTabsController(fixture.client);
  await Promise.resolve();
  assert.equal(layout.get().focusedTabId, fileTab.id);
  assert.deepEqual(fixture.metadataPatches, []);
  ctrl.dispose();
  console.log("PASS Test 10: Visibility, hydration, removed tabs, stale global focus and mobile overlay transitions");
}

{
  const workspaceId = "panel-mount";
  const ref = { id: "hidden", hostId: "host", key: "host:hidden" };
  const agent = { ...ref, workspaceId, parentAgent: null, backgroundWork: { count: 0 } };
  const notes = [];
  const opened = [];
  const ctrl = { noteWorkspaceId: (id) => notes.push(id), showAgentWindow: (args) => opened.push(args) };
  const host = {
    useTranslation: () => ({ t: (key) => key }),
    useWorkspace: () => ({ name: "Panel" }),
    useWorkspaceLayout: () => createMockLayout(workspaceId, [blank, agentTab(ref.id)]).get(),
    useAgents: ({ where }) => where(agent) ? [ref] : [],
    useAgent: () => agent,
  };
  const modules = {
    "@getpaseo/plugin/client": host,
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ProviderIcon: "ProviderIcon", ScrollView: "ScrollView" },
    "react-native": { Pressable: "Pressable", Text: "Text", View: "View" },
    "./controller": { useSafeTabsController: () => ctrl, useHiddenAgentIds: () => new Set() },
    "../shared/constants": { PASEO_AGENT_PANEL_ID: "paseo/agent" },
    "./web": { reportActiveWorkspaceId() {} },
    "./i18n": { messages: {} },
  };
  const exports = loadTestModule("../client/blank-panel.tsx", modules);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let root;
  try {
    await act(() => {
      root = create(React.createElement(exports.WorkspaceSessionsPanel, {
        workspaceId, host: { id: ref.hostId }, layout: {}, theme: { colors: {} }, tab: blank,
      }));
    });
    assert.deepEqual(opened, [], "Cold mount with a cached sibling and no hidden snapshot must not restore it");
    assert.deepEqual(notes, [workspaceId]);
    await act(() => root.root.findByType("Pressable").props.onPress());
    assert.deepEqual(opened, [{ workspaceId, agentId: ref.id }]);
  } finally {
    await act(() => root?.unmount());
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
  console.log("PASS Test 11: Mounted session panel registers its workspace and restores only on a card press");
}

{
  const workspaceId = "menu-overview";
  const layout = createMockLayout(workspaceId, [agentTab("live")]);
  const fixture = createMockClient({
    layouts: new Map([[workspaceId, layout]]),
    initialAgents: [{ id: "live", workspaceId, metadata: {} }],
  });
  const ctrl = new SafeTabsController(fixture.client);
  await Promise.resolve();
  const hasBlank = () => layout.get().tabs.some((t) => t.id === blankId);

  layout.open({ panelId: "paseo-safe-tabs/blank" }, { intent: "reveal" });
  await sleep(10);
  assert.equal(hasBlank(), true, "Overview opened from the + menu must stay open beside a visible session");
  assert.equal(layout.get().focusedTabId, blankId, "Overview opened from the + menu must keep focus");
  layout.close(blankId);
  await sleep(10);

  assert.equal(await ctrl.hideAgentWindow({ workspaceId, agentId: "live" }), true);
  assert.equal(layout.get().focusedTabId, blankId, "Hiding the last session opens the placeholder overview");
  await ctrl.showAgentWindow({ workspaceId, agentId: "live" });
  await sleep(220);
  assert.equal(hasBlank(), false, "Placeholder overview yields once the session is visible again");

  layout.open({ panelId: "paseo-safe-tabs/blank" }, { intent: "reveal" });
  await sleep(10);
  assert.equal(hasBlank(), true, "Reopening the overview after a placeholder closed must stay open");
  assert.equal(layout.get().focusedTabId, blankId);
  ctrl.dispose();
  console.log("PASS Test 12: Overview opened from the + menu stays open; only plugin placeholders auto-close");
}

{
  const workspaceId = "sidebar-restore";
  const layout = createMockLayout(workspaceId, [agentTab("solo")]);
  const fixture = createMockClient({
    layouts: new Map([[workspaceId, layout]]),
    initialAgents: [{ id: "solo", workspaceId, metadata: {} }],
  });
  const ctrl = new SafeTabsController(fixture.client);
  await Promise.resolve();

  assert.equal(await ctrl.hideAgentWindow({ workspaceId, agentId: "solo" }), true);
  await sleep(10);
  assert.equal(layout.get().focusedTabId, blankId, "Closing the only session shows the overview");

  assert.equal(await ctrl.handleSidebarWorkspaceClick(workspaceId, { wasAlreadyActive: true }), true);
  await sleep(220);
  assert.equal(ctrl.isHidden("solo"), false, "Sidebar row click restores the hidden session");
  assert.equal(layout.get().focusedTabId, "solo", "Sidebar row click focuses the restored session");
  assert.equal(layout.get().tabs.some((t) => t.id === blankId), false, "Placeholder overview yields to the restored session");
  ctrl.dispose();
  console.log("PASS Test 13: Clicking the active workspace row in the sidebar restores its hidden session");
}

{
  // Paseo navigates on pointer down, so by `click` the route and `aria-selected` already show the clicked workspace.
  const dom = createMockDom("/h/srv_local/workspace/wks_other");
  globalThis.window = dom.win;
  globalThis.document = dom.doc;

  const workspaceId = "wks_daily";
  const otherLayout = createMockLayout("wks_other", [agentTab("other")]);
  const layout = createMockLayout(workspaceId, [agentTab("visible"), agentTab("closed")]);
  const fixture = createMockClient({
    layouts: new Map([
      [workspaceId, layout],
      ["wks_other", otherLayout],
    ]),
    initialAgents: [
      { id: "other", workspaceId: "wks_other", metadata: {} },
      { id: "visible", workspaceId, metadata: {} },
      { id: "closed", workspaceId, metadata: {} },
    ],
  });
  const ctrl = new SafeTabsController(fixture.client);
  const cleanup = installWebTabProtection(ctrl, { formatReopenedToast: (t) => String(t) });
  await sleep(15);
  assert.equal(await ctrl.hideAgentWindow({ workspaceId, agentId: "closed" }), true);
  await sleep(10);

  let rowSelected = false;
  let bulkSelectionMode = false;
  const row = {
    getAttribute: (name) => {
      if (name === "data-testid") return `sidebar-workspace-row-srv_local:${workspaceId}`;
      if (name === "role") return bulkSelectionMode ? "checkbox" : "button";
      if (name === "aria-checked") return bulkSelectionMode ? "false" : null;
      if (name === "aria-selected") return bulkSelectionMode ? null : String(rowSelected);
      return null;
    },
    closest: (sel) => (sel.includes("sidebar-workspace-row-") ? row : null),
  };
  const pressRow = async (init = {}) => {
    dom.dispatchCapture("pointerdown", row, init);
    if (!bulkSelectionMode && !init.shiftKey && !init.metaKey) {
      dom.win.location.pathname = `/h/srv_local/workspace/${workspaceId}`;
      rowSelected = true;
    }
    dom.dispatchCapture("mousedown", row, init);
    dom.dispatchCapture("click", row, init);
    await sleep(220);
  };

  await pressRow();
  assert.equal(ctrl.isHidden("closed"), true, "Switching into a workspace with a visible tab must not restore hidden sessions");

  // Navigating to a non-workspace route (e.g. /schedules) clears row selection even if lastActiveWorkspaceId remains set
  dom.win.location.pathname = "/schedules";
  rowSelected = false;
  await pressRow();
  assert.equal(ctrl.isHidden("closed"), true, "Switching back from a non-workspace screen must not restore hidden sessions");

  // Shift-clicking or bulk-selection clicks on an active row must not restore hidden sessions
  await pressRow({ shiftKey: true });
  assert.equal(ctrl.isHidden("closed"), true, "Modifier selection clicks must not restore hidden sessions");
  bulkSelectionMode = true;
  await pressRow();
  assert.equal(ctrl.isHidden("closed"), true, "Bulk selection mode clicks must not restore hidden sessions");
  bulkSelectionMode = false;

  await pressRow();
  assert.equal(ctrl.isHidden("closed"), true, "An active workspace with a visible tab must not restore hidden sessions");
  assert.equal(layout.get().focusedTabId, "visible", "Clicking the current workspace preserves its visible tab focus");

  cleanup();
  ctrl.dispose();
  console.log("PASS Test 14: Sidebar switch judges 'already active' before Paseo's pointer-down navigation");
}

{
  const dom = createMockDom("/h/srv_local/workspace/wks_solo");
  globalThis.window = dom.win;
  globalThis.document = dom.doc;

  const workspaceId = "wks_solo";
  const otherWorkspaceId = "wks_other";
  const layout = createMockLayout(workspaceId, [agentTab("solo")]);
  const otherLayout = createMockLayout(otherWorkspaceId, [agentTab("other")]);
  const fixture = createMockClient({
    layouts: new Map([
      [workspaceId, layout],
      [otherWorkspaceId, otherLayout],
    ]),
    initialAgents: [
      { id: "solo", workspaceId, metadata: {} },
      { id: "other", workspaceId: otherWorkspaceId, metadata: {} },
    ],
  });
  const ctrl = new SafeTabsController(fixture.client);
  const cleanup = installWebTabProtection(ctrl, { formatReopenedToast: (t) => String(t) });
  await sleep(15);

  assert.equal(await ctrl.hideAgentWindow({ workspaceId, agentId: "solo" }), true);
  await sleep(10);
  assert.equal(layout.get().focusedTabId, blankId, "Closing the last tab shows the overview placeholder");

  let soloRowSelected = false;
  dom.win.location.pathname = `/h/srv_local/workspace/${otherWorkspaceId}`;
  const soloRow = {
    getAttribute: (name) => {
      if (name === "data-testid") return `sidebar-workspace-row-srv_local:${workspaceId}`;
      if (name === "role") return "button";
      if (name === "aria-checked") return null;
      if (name === "aria-selected") return String(soloRowSelected);
      return null;
    },
    closest: (sel) => (sel.includes("sidebar-workspace-row-") ? soloRow : null),
  };
  const pressSoloRow = async () => {
    dom.dispatchCapture("pointerdown", soloRow);
    dom.win.location.pathname = `/h/srv_local/workspace/${workspaceId}`;
    soloRowSelected = true;
    dom.dispatchCapture("mousedown", soloRow);
    dom.dispatchCapture("click", soloRow);
    await sleep(220);
  };

  await pressSoloRow();
  assert.equal(
    ctrl.isHidden("solo"),
    true,
    "Switching back to a workspace whose last tab was closed must keep that tab hidden",
  );
  assert.equal(
    layout.get().focusedTabId,
    blankId,
    "Switching back to a workspace with no visible tabs must stay on the overview placeholder",
  );

  await pressSoloRow();
  assert.equal(
    ctrl.isHidden("solo"),
    false,
    "Clicking the already active workspace row restores its hidden session",
  );
  assert.equal(layout.get().focusedTabId, "solo", "Restoring focuses the reopened session");

  cleanup();
  ctrl.dispose();
  console.log("PASS Test 15: Switching back to a workspace whose last tab was closed keeps it hidden");
}

{
  assert.deepEqual(computeVisibleTabWidths([], 100), { widths: [], requiresHorizontalScroll: false });
  assert.deepEqual(computeVisibleTabWidths([300, 40, 0], 1000), {
    widths: [160, 78, 64], requiresHorizontalScroll: false,
  });
  assert.deepEqual(computeVisibleTabWidths([300, 40, 0], 240), {
    widths: [106, 70, 64], requiresHorizontalScroll: false,
  });
  assert.deepEqual(computeVisibleTabWidths(Array(10).fill(300), 880), {
    widths: Array(10).fill(88), requiresHorizontalScroll: false,
  });
  assert.deepEqual(computeVisibleTabWidths([300, 300], 128), {
    widths: [64, 64], requiresHorizontalScroll: false,
  });
  assert.deepEqual(computeVisibleTabWidths([300, 40], 127), {
    widths: [160, 78], requiresHorizontalScroll: true,
  });
  assert.deepEqual(computeVisibleTabWidths([NaN, -20, Infinity], NaN), {
    widths: [64, 64, 64], requiresHorizontalScroll: true,
  });
  // Fractional measurements and independent native rounding must never cause clipping.
  for (const count of [1, 2, 10, 25]) {
    for (const extra of [0, 0.4, 1.9, 40, 99, 400]) {
      const available = 64 * count + extra;
      const result = computeVisibleTabWidths(Array.from({ length: count }, (_, i) => 26.7 + i * 16.4), available);
      assert.equal(result.requiresHorizontalScroll, false);
      assert.ok(result.widths.every((width) => Number.isInteger(width) && width >= 64 && width <= 160));
      assert.ok(result.widths.reduce((sum, width) => sum + width, 0) <= available);
    }
  }
  console.log("PASS Test 16: Visible-width allocation preserves native bounds and proportions without rounding overflow");
}

{
  const dom = createTabWidthDom();
  const row = dom.row({ blank: true });
  const explorer = dom.row({ labels: [40, 60], hiddenCount: 0 });
  const blankOnly = dom.row({ labels: [40], hiddenCount: 0, blank: true });
  const removeWebProtection = dom.start();
  const [long, short] = row.tabs;
  assert.equal(dom.marker(long.tab), "160", "A: a 68px native long tab regains its desired width");
  assert.equal(dom.marker(short.tab), "78", "A: a short title fits its content, rather than always taking 160px");
  assert.equal(dom.marker(row.scroll, "scroll"), null);
  assert.deepEqual(long.tab.style, { minWidth: "68px", width: "68px", maxWidth: "68px" }, "Native inline styles stay intact");
  assert.equal(dom.marker(row.tabs.at(-1).tab), null, "Blank stays hidden even when selected");
  row.tabs.at(-1).tab.setAttribute("aria-selected", "true");
  dom.flushMutations();
  assert.equal(dom.marker(row.tabs.at(-1).tab), null);
  assert.equal(dom.marker(explorer.tabs[0].tab), null, "A pane without hidden tabs gets zero width intervention");
  assert.equal(dom.resizeObservers[0].targets.has(explorer.rail), false);
  assert.equal(dom.marker(blankOnly.tabs[0].tab), "78", "A hidden blank alone enables width correction");
  const sheet = dom.head.children[0].textContent;
  assert.match(sheet, /:not\(\[aria-selected="true"\]\)/, "Existing selected-tab hide protection is preserved");
  assert.match(sheet, /min-width: 160px !important; width: 160px !important; max-width: 160px !important/);
  assert.match(sheet, /overflow-x: auto !important/);
  const layoutReads = dom.stats.layoutReads;
  const terminal = dom.element();
  dom.mutations.push({ type: "characterData", target: terminal });
  dom.flushMutations();
  assert.equal(dom.stats.layoutReads, layoutReads, "Terminal output does not trigger tab layout reads");

  // Reordering must not map the short measurement to the long title.
  row.content.children.reverse();
  dom.mutations.push({ type: "childList", target: row.content });
  dom.flushMutations();
  assert.equal(dom.marker(long.tab), "160");
  assert.equal(dom.marker(short.tab), "78");
  assert.equal(long.wrapper.style.transform, undefined);
  assert.equal(long.wrapper.computed.transform, "translate3d(0,0,0)", "Sortable wrapper transforms are untouched");
  assert.equal(long.hover.children.length, 2, "Hover-close overlay is still a sibling of the tab");

  short.label.textContent = "renamed";
  short.measure.textContent = "renamed";
  short.measure.rectWidth = 100;
  dom.mutations.push({ type: "characterData", target: short.label });
  dom.flushMutations();
  assert.equal(dom.marker(short.tab), "138", "Title changes use fresh native measurement widths");
  const modified = dom.element({ "data-testid": "workspace-tab-modified-visible1" });
  short.tab.children[0].appendChild(modified);
  dom.flushMutations();
  assert.equal(dom.marker(short.tab), "150", "Modified indicator reserves the native extra 12px");
  row.measurements.children = [];
  short.label.scrollWidth = 50;
  dom.mutations.push({ type: "childList", target: row.measurements });
  dom.flushMutations();
  assert.equal(dom.marker(short.tab), "100", "Missing measurement layer falls back to untruncated label scrollWidth");
  assert.equal(dom.resizeObservers[0].targets.has(short.measure), false, "Removed measurements are unobserved");
  short.tab.children[0].children = [];
  short.tab.setAttribute("aria-label", "A very long loading title that needs the maximum tab width");
  dom.flushMutations();
  assert.equal(dom.marker(short.tab), "160", "Missing label uses a bounded title estimate");
  removeWebProtection();
  console.log("PASS Test 17: A, scoped DOM overrides, blank hiding, title measurement, modified labels and sorting");
}

{
  const dom = createTabWidthDom();
  const row = dom.row({ labels: Array(10).fill(300), hiddenCount: 5 });
  const removeWebProtection = dom.start();
  assert.deepEqual(row.tabs.slice(0, 10).map(({ tab }) => dom.marker(tab)), Array(10).fill("88"),
    "B: widths fit the actual rail minus padding, slot margins and inline +");
  assert.equal(dom.marker(row.scroll, "scroll"), null);
  const assertFits = () => {
    const total = row.tabs.slice(0, 10).reduce((sum, { tab }) => sum + Number(dom.marker(tab)), 0);
    assert.ok(total + 8 + 40 + 36 <= row.rail.clientWidth, "Every visible tab fits without clipping");
  };
  assertFits();
  row.rail.clientWidth = 724;
  dom.resizeObservers[0].callback();
  dom.resizeObservers[0].callback();
  dom.dispatchCapture("resize", row.rail);
  assert.equal(dom.frames.size, 1, "Resize notifications coalesce to one frame");
  dom.flushFrames();
  assert.deepEqual(row.tabs.slice(0, 10).map(({ tab }) => dom.marker(tab)), Array(10).fill("64"));
  assertFits();
  row.rail.clientWidth = 723;
  dom.dispatchCapture("resize", row.rail);
  dom.flushFrames();
  assert.equal(dom.marker(row.scroll, "scroll"), "true", "Below 64px per tab, scrolling overrides native scrollEnabled:false");
  assert.deepEqual(row.tabs.slice(0, 10).map(({ tab }) => dom.marker(tab)), Array(10).fill("160"));
  row.rail.clientWidth = 964;
  dom.resizeObservers[0].callback();
  dom.flushFrames();
  assert.equal(dom.marker(row.scroll, "scroll"), null, "Scroll override is removed once tabs fit again");
  assertFits();
  assert.equal(dom.flushMutations(), 0, "Own marker changes do not schedule more mutations");
  row.tabs[0].tab.setAttribute("style", "width: 68px");
  assert.ok(dom.flushMutations() <= 2, "Native style changes settle without observer feedback");
  removeWebProtection();
  console.log("PASS Test 18: B, proportional shrink, exact minimum, scrolling fallback, resize and observer stability");
}

{
  const dom = createTabWidthDom();
  const row = dom.row({ hiddenCount: 20, fallback: true });
  const removeWebProtection = dom.start();
  assert.equal(dom.marker(row.tabs[0].tab), "160");
  assert.equal(dom.marker(row.tabs[1].tab), "78", "C: native fallback's 160px short tab returns to its content width");
  assert.equal(dom.marker(row.scroll, "scroll"), null, "Native scroll behavior needs no override when visible tabs fit");
  assert.equal(row.scroll.computed.overflowX, "auto");
  assert.equal(row.content.children.length, 22, "External + remains outside the sortable content");
  removeWebProtection();
  console.log("PASS Test 19: C, many hidden tabs with native horizontal-scroll fallback and external +");
}

{
  const dom = createTabWidthDom();
  const row = dom.row({ labels: [300, 40], hiddenCount: 1 });
  const removeWebProtection = dom.start();
  const attr = `data-${dom.head.children[0].id}-width`;
  const scrollAttr = `data-${dom.head.children[0].id}-scroll`;
  dom.hiddenIds.add("visible0");
  dom.notify();
  assert.equal(dom.marker(row.tabs[0].tab), "160", "Selected hidden-ID tab remains visible");
  row.tabs[0].tab.setAttribute("aria-selected", "false");
  dom.flushMutations();
  assert.equal(dom.marker(row.tabs[0].tab), null, "Selection changes remove stale visible-tab widths");
  dom.hiddenIds.add("visible1");
  dom.notify();
  assert.ok(row.tabs.every(({ tab }) => dom.marker(tab) === null), "A bar with no visible tabs has no width override");
  dom.hiddenIds.clear();
  dom.notify();
  assert.ok(row.tabs.every(({ tab }) => dom.marker(tab) === null), "Unhide restores native widths for the whole bar");
  assert.equal(dom.resizeObservers[0].targets.size, 0);
  dom.hiddenIds.add("hidden0");
  dom.notify();
  assert.equal(dom.marker(row.tabs[0].tab), "160");
  row.rail.clientWidth = 0;
  dom.resizeObservers[0].callback();
  dom.flushFrames();
  assert.ok(row.tabs.every(({ tab }) => dom.marker(tab) === null), "Offscreen zero-width pane does not retain stale overrides");
  row.rail.clientWidth = 964;
  dom.resizeObservers[0].callback();
  dom.flushFrames();
  assert.equal(dom.marker(row.tabs[1].tab), "78");
  dom.doc.body.children = [];
  dom.mutations.push({ type: "childList", target: dom.doc.body, removedNodes: [row.nativeRow] });
  dom.flushMutations();
  assert.ok(row.tabs.every(({ tab }) => dom.marker(tab) === null), "Workspace replacement cleans detached tabs");
  assert.equal(dom.resizeObservers[0].targets.size, 0);
  const replacement = dom.row({ hiddenCount: 1, railWidth: 120 });
  dom.flushMutations();
  assert.equal(dom.marker(replacement.scroll, "scroll"), "true");
  dom.resizeObservers[0].callback();
  assert.equal(dom.frames.size, 1);
  const lateFrame = [...dom.frames.values()][0];
  removeWebProtection();
  assert.equal(dom.head.children.length, 0, "Dispose removes the stylesheet");
  assert.ok([...row.tabs, ...replacement.tabs].every(({ tab }) => tab.getAttribute(attr) === null));
  assert.equal(replacement.scroll.getAttribute(scrollAttr), null);
  assert.equal(dom.frames.size, 0, "Pending animation frame is canceled");
  assert.equal(dom.subscribers.size, 0);
  assert.ok(dom.mutationObservers.every((observer) => !observer.connected));
  assert.ok(dom.resizeObservers.every((observer) => !observer.connected && observer.targets.size === 0));
  assert.ok([...dom.windowCaptureListeners.values()].every((listeners) => listeners.length === 0), "All window listeners are removed");
  lateFrame();
  dom.mutationObservers[0].callback([{ target: replacement.nativeRow }]);
  assert.equal(dom.head.children.length, 0, "Queued callbacks cannot reapply after dispose");
  assert.equal(replacement.tabs[0].tab.getAttribute(attr), null);
  console.log("PASS Test 20: D, selection, hide/unhide, workspace replacement, offscreen pane and complete disposal");
}

{
  const dom = createTabWidthDom();
  const row = dom.row({ hiddenCount: 0 });
  const first = dom.start();
  const nativeStyles = JSON.stringify(row.tabs.map(({ tab }) => tab.style));
  dom.dispatchCapture("resize", row.rail);
  dom.flushFrames();
  row.tabs[1].tab.setAttribute("aria-label", "renamed native tab");
  dom.flushMutations();
  assert.equal(JSON.stringify(row.tabs.map(({ tab }) => tab.style)), nativeStyles);
  assert.ok(row.tabs.every(({ tab }) => dom.marker(tab) === null));
  assert.equal(dom.marker(row.scroll, "scroll"), null);
  dom.hiddenIds.add("visible0");
  dom.notify();
  assert.ok(row.tabs.every(({ tab }) => dom.marker(tab) === null), "Only a selected protected tab does not count as hidden");
  dom.hiddenIds.clear();
  dom.hiddenIds.add("visible1");
  dom.notify();
  const firstAttr = `data-${dom.head.children[0].id}-width`;
  const second = installWebTabProtection({
    getHiddenIds: () => dom.hiddenIds,
    subscribe(fn) { dom.subscribers.add(fn); return () => dom.subscribers.delete(fn); },
  }, { formatReopenedToast: String });
  const secondAttr = `data-${dom.head.children[1].id}-width`;
  assert.equal(row.tabs[0].tab.getAttribute(firstAttr), "160");
  assert.equal(row.tabs[0].tab.getAttribute(secondAttr), "160");
  first();
  assert.equal(row.tabs[0].tab.getAttribute(firstAttr), null);
  assert.equal(row.tabs[0].tab.getAttribute(secondAttr), "160", "One plugin instance cannot clean another instance's width marker");
  second();
  assert.equal(row.tabs[0].tab.getAttribute(secondAttr), null);
  assert.equal(dom.head.children.length, 0);
  console.log("PASS Test 21: Unaffected pane zero intervention and multiple plugin instances clean up independently");
}

{
  const dom = createTabWidthDom();
  const row = dom.row();
  delete dom.win.requestAnimationFrame;
  delete dom.win.cancelAnimationFrame;
  delete dom.win.ResizeObserver;
  const removeWebProtection = dom.start();
  const attr = `data-${dom.head.children[0].id}-width`;
  row.rail.clientWidth = 120;
  dom.dispatchCapture("resize", row.rail);
  await sleep(5);
  assert.equal(dom.marker(row.scroll, "scroll"), "true", "Window resize and timer work without ResizeObserver/rAF");
  dom.dispatchCapture("resize", row.rail);
  removeWebProtection();
  await sleep(5);
  assert.equal(row.tabs[0].tab.getAttribute(attr), null);
  assert.equal(dom.head.children.length, 0);
  console.log("PASS Test 22: Window-resize/timer fallback and disposal before pending timer executes");
}

{
  const { messages } = loadTestModule("../client/i18n.ts", {
    "@getpaseo/plugin/client": { defineTranslations: (translations) => translations },
  });
  const workspaceId = "popover-workspace";
  const agents = ["hidden-new", "open-new", "hidden-old", "open-old"].map((id, index) => ({
    id, title: id, provider: "codex", hostId: "host", workspaceId, background: false,
    parentAgent: null, lastActivityAt: String(4 - index),
    ref: { id, hostId: "host", key: `host:${id}` },
  }));
  let input = agents;
  const hiddenIds = new Set(["hidden-new", "hidden-old"]);
  const calls = { hidden: [], shown: [], archived: [], toast: [], errors: [], workspace: [] };
  let closed = 0;
  let archiveFailure;
  let locale = "en";
  const t = (key, values = {}) => key.split(".")
    .reduce((value, part) => value[part], messages.resources[locale])
    .replace(/\{\{(\w+)\}\}/g, (_, name) => String(values[name]));
  const controller = {
    hideAgentWindow: (args) => calls.hidden.push(args),
    showAgentWindow: (args) => calls.shown.push(args),
  };
  const { HeaderSessionsPopover } = loadTestModule("../client/header-popover.tsx", {
    "@getpaseo/plugin/client": {
      useTranslation: () => ({ t }),
      useAgent: (ref) => agents.find((agent) => agent.id === ref.id),
      useAgents: ({ hosts, where, orderBy }) => {
        assert.deepEqual(hosts, ["host"]);
        if (orderBy) assert.deepEqual(orderBy, ["lastActivityAt", "desc"]);
        assert.equal(where({ ...agents[0], background: true }), false);
        assert.equal(where({ ...agents[0], workspaceId: "other" }), false);
        assert.equal(where({ ...agents[0], parentAgent: { id: "parent" } }), true,
          "A child with no active parent in this workspace must remain visible");
        return input.filter(where).map((agent) => agent.ref);
      },
      usePaseo: () => ({ agents: { ref: (ref) => ({ archive: async () => {
        calls.archived.push(ref);
        if (archiveFailure !== undefined) throw archiveFailure;
      } }) } }),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon", ProviderIcon: "ProviderIcon", ScrollView: "ScrollView",
      useToast: () => ({ show: (value) => calls.toast.push(value), error: (value) => calls.errors.push(value) }),
    },
    "react-native": { Pressable: "Pressable", Text: "Text", View: "View" },
    "./controller": {
      useHiddenAgentIds: () => hiddenIds,
      useOpenAgentTabIds: () => new Set(),
      useSafeTabsController: () => controller,
    },
    "./i18n": { messages },
    "./web": { reportActiveWorkspaceId: (id) => calls.workspace.push(id) },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let root;
  try {
    for (locale of ["en", "zh-CN"]) {
      for (const appearance of ["light", "dark"]) {
        const colors = Object.fromEntries([
          "surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted",
          "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger",
        ].map((token) => [token, `${appearance}-${token}`]));
        const element = () => React.createElement(HeaderSessionsPopover, {
          workspaceId, host: { id: "host" }, theme: { colors }, close: () => { closed++; },
        });
        const textValues = () => root.root.findAllByType("Text").map((node) => node.props.children);
        const button = (key, title) => root.root.findByProps({
          accessibilityLabel: t(key, { title }),
        });
        const row = (id) => button("popover.openWindowA11y", id).parent;
        const separators = () => root.root.findAllByType("View")
          .filter((node) => node.props.style?.borderTopWidth === 1);
        const press = async (key, title) => { await act(() => { button(key, title).props.onPress(); }); };
        input = agents;
        await act(() => { root = create(element()); });
        assert.deepEqual(textValues(), [
          t("popover.heading"), t("popover.hiddenSummary", { count: 2 }),
          t("popover.sectionOpen", { count: 2 }), "open-new", "open-old",
          t("popover.sectionHidden", { count: 2 }), "hidden-new", "hidden-old",
        ], "Group headings carry translated counts; rows preserve the source order within groups without state text");
        assert.equal(separators().length, 1);
        assert.equal(separators()[0].props.style.borderTopColor, colors.border);
        assert.ok(separators()[0].props.style.marginTop > 0);
        assert.ok(separators()[0].props.style.paddingTop > 0);
        for (const agent of agents) {
          const hidden = hiddenIds.has(agent.id);
          const item = row(agent.id);
          const style = item.props.style;
          assert.equal(style.backgroundColor, hidden ? "transparent" : colors.surface2);
          assert.equal(style.borderColor, hidden ? "transparent" : colors.border);
          assert.equal(style.borderWidth, 1);
          assert.equal(style.borderRadius, 6);
          assert.equal(item.findByType("ProviderIcon").parent.props.style.opacity, hidden ? 0.45 : 1);
          const title = item.findByType("Text");
          assert.equal(title.props.style.color, hidden ? colors.foregroundMuted : colors.foreground);
          assert.equal(title.props.style.fontWeight, hidden ? "400" : "600");
          assert.equal(title.props.style.opacity, undefined);
          const dot = item.findAllByType("View").find((node) => node.props.style?.width === 6);
          assert.equal(dot.props.style.height, 6);
          assert.equal(dot.props.style.backgroundColor, hidden ? "transparent" : colors.statusSuccess);
          assert.deepEqual(item.findAllByType("Icon").map((node) => [node.props.name, node.props.color]), [
            [hidden ? "Eye" : "EyeOff", colors.foregroundMuted], ["Archive", colors.foregroundMuted],
          ]);
        }
        const openStyle = row("open-new").props.style;
        const hiddenStyle = row("hidden-new").props.style;
        for (const property of ["paddingHorizontal", "paddingVertical", "gap", "borderWidth"]) {
          assert.equal(openStyle[property], hiddenStyle[property], "Visible and hidden rows keep matching alignment");
        }
        const closeBefore = closed;
        await press("popover.hideWindowA11y", "open-new");
        assert.deepEqual(calls.hidden.at(-1), { workspaceId, agentId: "open-new" });
        assert.equal(closed, closeBefore, "Hiding leaves the popover open");
        await press("popover.restoreWindowA11y", "hidden-new");
        await press("popover.openWindowA11y", "hidden-old");
        await press("popover.openWindowA11y", "open-new");
        assert.deepEqual(calls.shown.slice(-3), ["hidden-new", "hidden-old", "open-new"]
          .map((agentId) => ({ workspaceId, agentId })));
        assert.equal(closed, closeBefore + 3, "Row and Eye clicks restore and close the popover");
        await press("popover.archiveSessionA11y", "hidden-new");
        assert.deepEqual(calls.archived.at(-1), agents[0].ref);
        assert.equal(calls.toast.at(-1), t("toast.archivedSession", { title: "hidden-new" }));
        for (archiveFailure of [new Error("archive failed"), "unknown failure"]) {
          await press("popover.archiveSessionA11y", "open-new");
          assert.equal(calls.errors.at(-1), archiveFailure instanceof Error ? archiveFailure.message : t("common.archiveFailed"));
        }
        archiveFailure = undefined;
        assert.equal(closed, closeBefore + 3, "Archiving leaves the popover open");
        for (const hidden of [false, true]) {
          input = agents.filter((agent) => hiddenIds.has(agent.id) === hidden).slice(0, hidden ? 2 : 1);
          await act(() => { root.update(element()); });
          assert.deepEqual(textValues(), [
            t("popover.heading"), hidden ? t("popover.hiddenSummary", { count: 2 }) : t("popover.allVisible"),
            t(hidden ? "popover.sectionHidden" : "popover.sectionOpen", { count: input.length }),
            ...input.map((agent) => agent.title),
          ], "Single groups display only their own heading and actual count");
          assert.equal(separators().length, 0, "A single group needs no separator");
        }
        input = [];
        await act(() => { root.update(element()); });
        assert.deepEqual(textValues(), [t("popover.heading"), t("popover.allVisible"), t("popover.empty")]);
        await act(() => { root.unmount(); });
        root = undefined;
      }
    }
    assert.deepEqual(calls.workspace, Array(4).fill(workspaceId), "The active workspace is reported once per mount");
  } finally {
    await act(() => root?.unmount());
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
  console.log("PASS Test 23: Popover groups, translations, theme tokens, alignment and hide/restore/archive interactions");
}

{
  const workspaceId = "visual-workspace";
  const workspace = { id: workspaceId, key: `host:${workspaceId}`, hostId: "host", name: "Workspace",
    project: { id: "project", key: "host:project", hostId: "host" } };
  const agents = ["open", "hidden"].map((id) => ({
    id, title: id, workspaceId, workspace, hostId: "host", provider: "codex", parentAgent: null,
    ref: { id, hostId: "host", key: `host:${id}` }, status: "idle", backgroundWork: { count: 0 },
  }));
  const colors = Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "statusSuccess"]
    .map((token) => [token, token]));
  const shown = [];
  const archived = [];
  const modules = {
    "@getpaseo/plugin/client": {
      useTranslation: () => ({ t: (key, values = {}) => `${key}:${values.title ?? ""}` }),
      useWorkspace: () => workspace,
      useProjects: () => [workspace.project],
      useWorkspaces: ({ where }) => where(workspace) ? [workspace] : [],
      useAgents: ({ where }) => agents.filter(where).map((agent) => agent.ref),
      useAgent: (ref) => agents.find((agent) => agent.id === ref.id),
      usePaseo: () => ({ agents: { ref: (ref) => ({ archive: async () => { archived.push(ref); } }) } }),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon", ProviderIcon: "ProviderIcon", ScrollView: "ScrollView",
      Modal: Object.assign((props) => React.createElement("Modal", props), { Content: "ModalContent" }),
      useToast: () => ({ show() {}, error() {} }),
    },
    "react-native": { Pressable: "Pressable", Text: "Text", View: "View" },
    "./controller": {
      useSafeTabsController: () => ({ noteWorkspaceId() {}, showAgentWindow: (args) => shown.push(args) }),
      useHiddenAgentIds: () => new Set(["hidden"]),
    },
    "./web": { reportActiveWorkspaceId() {} },
    "./i18n": { messages: {} },
  };
  const { WorkspaceSessionsPanel } = loadTestModule("../client/blank-panel.tsx", modules);
  const { SessionsSidebarView } = loadTestModule("../client/sidebar-view.tsx", modules);
  let root;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(() => { root = create(React.createElement(WorkspaceSessionsPanel, {
      workspaceId, host: { id: "host" }, theme: { colors }, layout: {},
    })); });
    for (const agent of agents) {
      const hidden = agent.id === "hidden";
      const card = root.root.findByProps({ accessibilityLabel: `blank.reopenCardA11y:${agent.id}` });
      assert.equal(card.props.style.backgroundColor, hidden ? colors.surface0 : colors.surface1);
      assert.equal(card.props.style.borderColor, colors.border);
      assert.equal(card.findByType("ProviderIcon").parent.props.style.opacity, hidden ? 0.5 : 1);
      const title = card.findAllByType("Text").find((node) => node.props.children === agent.id);
      assert.equal(title.props.style.color, hidden ? colors.foregroundMuted : colors.foreground);
      assert.equal(title.props.style.fontWeight, hidden ? "500" : "600");
      const dot = card.findAllByType("View").find((node) => node.props.style?.width === 6);
      assert.equal(dot.props.style.backgroundColor, hidden ? "transparent" : colors.statusSuccess);
      await act(() => { card.props.onPress(); });
      assert.deepEqual(shown.at(-1), { workspaceId, agentId: agent.id });
    }
    await act(() => { root.unmount(); });
    await act(() => { root = create(React.createElement(SessionsSidebarView, {
      active: { workspace, agent: agents[0].ref }, theme: { colors }, navigation: { openAgent() {} },
    })); });
    for (const agent of agents) {
      const hidden = agent.id === "hidden";
      const button = root.root.findByProps({ accessibilityLabel: `sidebar.openSessionA11y:${agent.id}` });
      const row = button.parent;
      const title = row.findAllByType("Text").find((node) => node.props.children === agent.id);
      assert.equal(title.props.style.color, hidden ? colors.foregroundMuted : colors.foreground);
      assert.equal(row.findByType("ProviderIcon").parent.props.style.opacity, hidden ? 0.45 : 1);
      const archive = row.findByProps({ accessibilityLabel: `sidebar.archiveSessionA11y:${agent.id}` });
      assert.equal(archive.findByType("Icon").props.color, colors.foregroundMuted);
      for (let ancestor = archive; ancestor; ancestor = ancestor.parent) {
        assert.ok(ancestor.props.style?.opacity === undefined || ancestor.props.style.opacity === 1,
          "The archive action must not inherit hidden-row opacity");
      }
      await act(() => { button.props.onPress(); });
      assert.equal(shown.at(-1).agentId, agent.id);
      assert.equal(shown.at(-1).workspaceId, workspaceId);
      assert.equal(typeof shown.at(-1).navigate, "function");
      await act(() => { archive.props.onPress(); });
      assert.deepEqual(archived.at(-1), agent.ref);
    }
  } finally {
    await act(() => root?.unmount());
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
  console.log("PASS Test 24: Overview cards and sidebar rows distinguish hidden sessions without dimming archive controls");
}

// Exercise the actual SDK collection/entity hooks and controller subscriptions.
// Only native widgets, translations and archive effects are replaced.
async function createSessionSurfaces({ agents, layouts, locale = "en" }) {
  const { messages } = loadTestModule("../client/i18n.ts", {
    "@getpaseo/plugin/client": { defineTranslations: (value) => value },
  });
  const t = (key, values = {}) => key.split(".")
    .reduce((value, part) => value[part], messages.resources[locale])
    .replace(/\{\{(\w+)\}\}/g, (_, name) => String(values[name]));
  const reference = (id) => ({ id, hostId: "host", key: `host:${id}` });
  const project = reference("project");
  const workspaces = ["W1", "W2"].map((id) => ({
    ...reference(id), ref: reference(id), name: id, project, background: false,
  }));
  const records = new Map(agents.map((agent) => [agent.id, agent]));
  const listeners = new Set();
  const readSnapshot = () => ({
    agents: [...records.values()].filter((agent) => !agent.archivedAt).map((agent) => ({
      ...agent, ref: reference(agent.id), hostId: "host", provider: "codex", title: agent.id,
      workspace: reference(agent.workspaceId), parentAgent: parentSessionId(agent) ? reference(parentSessionId(agent)) : null,
      background: agent.background ?? false, status: agent.status ?? "idle", backgroundWork: { count: 0 },
    })),
    workspaces, projects: [{ ...project, ref: project, displayName: "Project" }], terminals: [],
  });
  let snapshot = readSnapshot();
  const source = {
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot: () => snapshot,
    getAgent: (ref) => snapshot.agents.find((agent) => agent.id === (typeof ref === "string" ? ref : ref.id)) ?? null,
    getWorkspace: (ref) => workspaces.find((ws) => ws.id === (typeof ref === "string" ? ref : ref.id)) ?? null,
    getProject: () => snapshot.projects[0],
  };
  const mock = createMockClient({ layouts, initialAgents: agents });
  const ctrl = new SafeTabsController(mock.client);
  const archived = [];
  const modules = {
    "@getpaseo/plugin/client": {
      ...pluginClient,
      useTranslation: () => ({ t }),
      usePaseo: () => ({ agents: { ref: (ref) => ({ archive: async () => { archived.push(ref.id); } }) } }),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon", ProviderIcon: "ProviderIcon", ScrollView: "ScrollView",
      Modal: Object.assign((props) => React.createElement("Modal", props), { Content: "ModalContent" }),
      useToast: () => ({ show() {}, error() {} }),
    },
    "react-native": { Pressable: "Pressable", Text: "Text", View: "View" },
    "./i18n": { messages },
    "./web": { reportActiveWorkspaceId() {} },
  };
  const components = {
    header: loadTestModule("../client/header-popover.tsx", modules).HeaderSessionsPopover,
    panel: loadTestModule("../client/blank-panel.tsx", modules).WorkspaceSessionsPanel,
    sidebar: loadTestModule("../client/sidebar-view.tsx", modules).SessionsSidebarView,
  };
  const colors = Object.fromEntries([
    "surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted",
    "statusSuccess", "statusWarning", "statusDanger",
  ].map((name) => [name, name]));
  const roots = [];
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return {
    ctrl, archived, t, colors,
    async mount(kind, workspaceId = "W2") {
      let root;
      await act(async () => {
        root = create(React.createElement(PluginClientStateProvider, { source },
          React.createElement(SafeTabsControllerContext.Provider, { value: ctrl },
            React.createElement(components[kind], {
              workspaceId, host: { id: "host" }, theme: { colors }, layout: {}, close() {},
              active: { workspace: reference(workspaceId), agent: null },
              navigation: { openAgent() {}, openWorkspace() {} },
            }))));
      });
      roots.push(root);
      return root;
    },
    async upsert(agent) {
      await act(async () => {
        records.set(agent.id, agent);
        mock.upsert(agent);
        snapshot = readSnapshot();
        for (const listener of listeners) listener();
      });
    },
    async remove(id) {
      await act(async () => {
        records.delete(id);
        mock.remove(id);
        snapshot = readSnapshot();
        for (const listener of listeners) listener();
      });
    },
    workspaceSection(root, id = "W2") {
      return root.root.findByProps({ accessibilityLabel: t("sidebar.openWorkspaceA11y", { title: id }) }).parent.parent;
    },
    ids(root, kind) {
      const key = { header: "popover.openWindowA11y", panel: "blank.reopenCardA11y", sidebar: "sidebar.openSessionA11y" }[kind];
      const prefix = t(key, { title: "" });
      return (root.root ?? root).findAllByType("Pressable")
        .map((node) => node.props.accessibilityLabel)
        .filter((label) => label?.startsWith(prefix)).map((label) => label.slice(prefix.length)).sort();
    },
    async dispose() {
      await act(async () => { for (const root of roots) root.unmount(); });
      ctrl.dispose();
      assert.equal(listeners.size, 0, "SDK state subscriptions must be released on unmount");
      delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    },
  };
}

{
  for (const locale of ["en", "zh-CN"]) {
    const children = ["open", "hidden1", "hidden2", "hidden3"].map((id, i) => ({
      id, workspaceId: "W2", labels: { "paseo.parent-agent-id": "parent" },
      metadata: i ? { "safeTabs.hidden": true, "safeTabs.hiddenAt": i } : {},
    }));
    const layout = createMockLayout("W2", [agentTab("open")]);
    const fixture = await createSessionSurfaces({ locale, layouts: new Map([["W2", layout]]),
      agents: [{ id: "parent", workspaceId: "W1" }, ...children] });
    try {
      const header = await fixture.mount("header");
      const panel = await fixture.mount("panel");
      const sidebar = await fixture.mount("sidebar");
      const ids = children.map((agent) => agent.id).sort();
      assert.equal(fixture.ctrl.countHiddenInWorkspace("W2"), 3);
      assert.equal(fixture.ctrl.getAgent("hidden3").parentAgentId, "parent", "Read parent ID from daemon labels");
      assert.deepEqual(fixture.ids(header, "header"), ids);
      assert.deepEqual(fixture.ids(panel, "panel"), ids);
      assert.deepEqual(fixture.ids(fixture.workspaceSection(sidebar), "sidebar"), ids);
      const texts = () => header.root.findAllByType("Text").map((node) => node.props.children);
      assert.ok(texts().includes(fixture.t("popover.sectionOpen", { count: 1 })));
      assert.ok(texts().includes(fixture.t("popover.sectionHidden", { count: 3 })));
      for (const surface of [header.root, panel.root, fixture.workspaceSection(sidebar)]) {
        const badges = surface.findAllByType("Text").filter((node) => node.props.children === fixture.t("common.subagent"));
        assert.equal(badges.length, 4, "Every cross-workspace child carries a translated Sub badge");
        for (const badge of badges) {
          assert.equal(badge.props.style.fontSize, 10);
          assert.equal(badge.props.style.color, fixture.colors.foregroundMuted);
          assert.equal(badge.parent.props.style.backgroundColor, fixture.colors.surface1);
          assert.equal(badge.parent.props.style.borderWidth, 1);
        }
      }
      assert.equal(await fixture.ctrl.handleSidebarWorkspaceClick("W2", { wasAlreadyActive: false }), false);
      await act(async () => {
        assert.equal(await fixture.ctrl.handleSidebarWorkspaceClick("W2", { wasAlreadyActive: true }), false);
        const restored = await fixture.ctrl.reopenLastHidden("W2");
        assert.equal(restored.id, "hidden3", "Explicit reopen still chooses the most recently hidden child");
      });
      assert.equal(fixture.ctrl.isHidden("hidden3"), false, "Restore the most recently hidden child");
      assert.equal(layout.get().tabs.find((tab) => tab.id === layout.get().focusedTabId).params.agentId, "hidden3");
      await act(async () => {
        await fixture.ctrl.hideAgentWindow({ workspaceId: "W2", agentId: "hidden3" });
        await fixture.ctrl.hideAgentWindow({ workspaceId: "W2", agentId: "open" });
      });
      assert.equal(fixture.ctrl.countHiddenInWorkspace("W2"), 4);
      assert.ok(texts().includes(fixture.t("popover.sectionHidden", { count: 4 })));
      assert.ok(!texts().includes(fixture.t("popover.sectionOpen", { count: 1 })));
      assert.deepEqual(fixture.ids(panel, "panel"), ids, "An all-hidden workspace must retain its overview cards");
      assert.deepEqual(fixture.ids(fixture.workspaceSection(sidebar), "sidebar"), ids);
    } finally { await fixture.dispose(); }
  }
  console.log("PASS Test 25: Cross-workspace children stay visible, tagged and recoverable, including all-hidden workspaces");
}

{
  const agents = [
    { id: "parent", workspaceId: "W1" },
    ...["quiet", "opened", "hidden"].map((id) => ({ id, workspaceId: "W1", parentAgentId: "parent",
      metadata: id === "hidden" ? { "safeTabs.hidden": true, "safeTabs.hiddenAt": 10 } : {} })),
    { id: "background-hidden", workspaceId: "W1", background: true,
      metadata: { "safeTabs.hidden": true, "safeTabs.hiddenAt": 100 } },
    { id: "background-open", workspaceId: "W1", background: true },
  ];
  const layout = createMockLayout("W1", [agentTab("parent"), agentTab("opened"), agentTab("background-open")]);
  const fixture = await createSessionSurfaces({ agents, layouts: new Map([["W1", layout]]) });
  try {
    const header = await fixture.mount("header", "W1");
    const panel = await fixture.mount("panel", "W1");
    const sidebar = await fixture.mount("sidebar", "W1");
    const headerIds = () => fixture.ids(header, "header");
    const sidebarIds = () => fixture.ids(fixture.workspaceSection(sidebar, "W1"), "sidebar");
    assert.deepEqual(headerIds(), ["hidden", "opened", "parent"]);
    const headings = header.root.findAllByType("Text").map((node) => node.props.children);
    assert.ok(headings.includes(fixture.t("popover.sectionOpen", { count: 2 })));
    assert.ok(headings.includes(fixture.t("popover.sectionHidden", { count: 1 })));
    assert.deepEqual(fixture.ids(panel, "panel"), ["hidden", "parent"]);
    assert.deepEqual(sidebarIds(), ["hidden", "parent"]);
    assert.equal(fixture.ctrl.getAgent("background-hidden").background, true);
    assert.equal(fixture.ctrl.countHiddenInWorkspace("W1"), 1);
    await act(async () => {
      layout.open({ panelId: "paseo/agent", params: { agentId: "quiet" } }, { intent: "background" });
    });
    assert.deepEqual(headerIds(), ["hidden", "opened", "parent", "quiet"], "Layout subscriptions add a newly opened same-workspace child");
    assert.deepEqual(sidebarIds(), ["hidden", "parent"], "The sidebar does not opt into open nested tabs");
    await act(async () => {
      layout.close(layout.get().tabs.find((tab) => tab.params.agentId === "quiet").id);
    });
    assert.deepEqual(headerIds(), ["hidden", "opened", "parent"], "Closing a tab removes an ordinary child without a manual refresh");
    await act(async () => {
      header.root.findByProps({ accessibilityLabel: fixture.t("popover.hideWindowA11y", { title: "opened" }) }).props.onPress();
    });
    assert.equal(fixture.ctrl.countHiddenInWorkspace("W1"), 2);
    assert.deepEqual(fixture.ids(panel, "panel"), ["hidden", "opened", "parent"]);
    assert.deepEqual(sidebarIds(), ["hidden", "opened", "parent"]);
    await act(async () => {
      const restored = await fixture.ctrl.reopenLastHidden("W1");
      assert.equal(restored.id, "opened", "Reopen also excludes background sessions");
    });
    assert.equal(fixture.ctrl.countHiddenInWorkspace("W1"), 1);
    assert.deepEqual(sidebarIds(), ["hidden", "parent"]);
    await act(async () => {
      assert.equal(await fixture.ctrl.handleSidebarWorkspaceClick("W1", { wasAlreadyActive: true }), false);
      sidebar.root.findByProps({ accessibilityLabel: fixture.t("sidebar.openSessionA11y", { title: "hidden" }) }).props.onPress();
    });
    assert.equal(fixture.ctrl.isHidden("hidden"), false);
    assert.equal(fixture.ctrl.countHiddenInWorkspace("W1"), 0, "Hidden background agents are never counted or restored");
  } finally { await fixture.dispose(); }
  console.log("PASS Test 26: Nested tabs follow layout changes; hidden children are listed everywhere and background agents are excluded");
}

{
  const parent = { id: "parent", workspaceId: "W1" };
  const fixture = await createSessionSurfaces({ layouts: new Map([["W1", createMockLayout("W1", [])]]), agents: [
    parent,
    { id: "child", workspaceId: "W1", parentAgentId: "parent" },
    { id: "orphan", workspaceId: "W1", parentAgentId: "missing" },
    { id: "archived-child", workspaceId: "W1", parentAgentId: "missing", archivedAt: "2026-12-22" },
  ] });
  try {
    const header = await fixture.mount("header", "W1");
    const panel = await fixture.mount("panel", "W1");
    const sidebar = await fixture.mount("sidebar", "W1");
    const assertIds = (ids) => {
      assert.deepEqual(fixture.ids(header, "header"), ids);
      assert.deepEqual(fixture.ids(panel, "panel"), ids);
      assert.deepEqual(fixture.ids(fixture.workspaceSection(sidebar, "W1"), "sidebar"), ids);
    };
    assertIds(["orphan", "parent"]);
    await fixture.upsert({ ...parent, archivedAt: "2026-12-22" });
    assertIds(["child", "orphan"]);
    await fixture.upsert(parent);
    assertIds(["orphan", "parent"]);
    await fixture.upsert({ ...parent, workspaceId: "W2" });
    assertIds(["child", "orphan"]);
    await fixture.upsert({ ...parent, background: true });
    assertIds(["child", "orphan"]);
    await fixture.remove("parent");
    assertIds(["child", "orphan"]);
  } finally { await fixture.dispose(); }
  console.log("PASS Test 27: Parent archive, migration, background status and removal promote orphaned children in all surfaces");
}

{
  const fixture = await createSessionSurfaces({ layouts: new Map(), agents: [
    { id: "parent", workspaceId: "W1" },
    ...["busy-child", "owner-child", "idle-child"].map((id) => ({
      id, workspaceId: "W2", parentAgentId: "parent", status: id === "busy-child" ? "running" : "idle",
    })),
    { id: "grandchild", workspaceId: "W2", parentAgentId: "owner-child", status: "running" },
  ] });
  try {
    const sidebar = await fixture.mount("sidebar");
    const press = async (key, title) => {
      await act(async () => { await sidebar.root.findByProps({ accessibilityLabel: fixture.t(key, { title }) }).props.onPress(); });
    };
    await press("sidebar.archiveSessionA11y", "busy-child");
    assert.equal(sidebar.root.findByType("Modal").props.open, true);
    assert.ok(sidebar.root.findAllByType("Text").some((node) => node.props.children?.includes?.(fixture.t("sidebar.confirmSessionRunning"))));
    assert.deepEqual(fixture.archived, []);
    await press("common.cancel");
    await press("sidebar.archiveSessionA11y", "owner-child");
    assert.equal(sidebar.root.findByType("Modal").props.open, true);
    assert.ok(sidebar.root.findAllByType("Text").some((node) => node.props.children?.includes?.(
      fixture.t("sidebar.confirmSessionSubagents", { total: 1, running: 1 }))));
    assert.deepEqual(fixture.archived, [], "A child that owns subagents still requires confirmation");
    await press("sidebar.confirmArchiveButton");
    assert.deepEqual(fixture.archived, ["owner-child"]);
    assert.equal(sidebar.root.findByType("Modal").props.open, false);
    await press("sidebar.archiveSessionA11y", "idle-child");
    assert.deepEqual(fixture.archived, ["owner-child", "idle-child"]);
  } finally { await fixture.dispose(); }
  console.log("PASS Test 28: Cross-workspace child archive retains running and descendant confirmation guards");
}

{
  const child = { id: "hidden", workspaceId: "W1", parentAgentId: "remote-parent",
    metadata: { "safeTabs.hidden": true, "safeTabs.hiddenAt": 1 } };
  const mock = createMockClient({ layouts: new Map(), initialAgents: [child] });
  const originalList = mock.client.paseo.agents.list;
  let deliverAgents;
  mock.client.paseo.agents.list = () => new Promise((resolve) => {
    deliverAgents = async () => resolve(await originalList());
  });
  const labels = new Map();
  const updates = [];
  Object.assign(mock.client, {
    paseo: { ...mock.client.paseo, workspaces: { list: async () => ({ entries: [{ id: "W1" }, { id: "W2" }] }) } },
    addHeaderButton({ workspaceId, button }) {
      labels.set(workspaceId, button.label);
      return { update(patch) { labels.set(workspaceId, patch.label); updates.push(workspaceId); }, remove() {} };
    },
    addSidebarView: () => () => {}, addWorkspacePanel: () => () => {},
    addCommandCenterItem: () => () => {}, addSlashCommand: () => () => {},
  });
  let controller;
  const { default: contribute } = loadTestModule("../index.client.tsx", {
    "./client/controller": {
      SafeTabsController: class extends SafeTabsController { constructor(client) { super(client); controller = this; } },
      SafeTabsControllerContext,
    },
    "./client/blank-panel": { WorkspaceSessionsPanel: () => null },
    "./client/header-popover": { HeaderSessionsPopover: () => null },
    "./client/sidebar-view": { SessionsSidebarView: () => null },
    "./client/web": { installWebTabProtection: () => () => {}, showWebToast() {} },
  });
  const cleanup = contribute(mock.client);
  try {
    await Promise.resolve();
    assert.equal(labels.get("W1"), undefined, "Header registration may arrive before agents");
    await deliverAgents();
    await Promise.resolve();
    assert.equal(labels.get("W1"), "1", "The delayed cold-start snapshot refreshes an already registered header");
    mock.upsert(child);
    assert.equal(labels.get("W1"), "1", "Late agent records update actual header labels");
    const hiddenIds = controller.getHiddenIds();
    mock.upsert({ ...child, workspaceId: "W2" });
    assert.equal(controller.getHiddenIds(), hiddenIds, "Membership changes without changing the hidden snapshot");
    assert.equal(labels.get("W1"), undefined);
    assert.equal(labels.get("W2"), "1");
    mock.upsert({ ...child, workspaceId: "W2", background: true });
    assert.equal(controller.getHiddenIds(), hiddenIds);
    assert.equal(labels.get("W2"), undefined, "Background changes also refresh labels");
    mock.upsert(child);
    assert.equal(labels.get("W1"), "1");
    mock.upsert({ id: "remote-parent", workspaceId: "W1" });
    const beforeParentChange = updates.length;
    mock.upsert({ id: "remote-parent", workspaceId: "W2", archivedAt: "2026-12-22" });
    assert.equal(controller.getHiddenIds(), hiddenIds);
    assert.ok(updates.length > beforeParentChange, "Parent record changes notify label subscribers too");
    assert.equal(labels.get("W1"), "1");
    mock.upsert({ ...child, archivedAt: "2026-12-22" });
    assert.equal(labels.get("W1"), undefined);
    mock.upsert(child);
    assert.equal(labels.get("W1"), "1");
    mock.remove(child.id);
    assert.equal(labels.get("W1"), undefined);
    mock.snapshot([child]);
    assert.equal(labels.get("W1"), "1");
    const beforeReconnect = updates.length;
    mock.snapshot([{ ...child, background: true }]);
    assert.ok(updates.length > beforeReconnect, "Reconnect snapshots notify even if hidden IDs are unchanged");
    assert.equal(labels.get("W1"), undefined);
  } finally { cleanup(); }
  console.log("PASS Test 29: Header labels refresh for delayed records, workspace/background changes, parent changes, archive/remove and reconnect");
}

{
  const listeners = new Set();
  const mobileTab = { ...agentTab("mobile-child"), paneId: null };
  let state = {
    panes: [{ id: "main", kind: "main", tabIds: ["parent", "pane-child", "duplicate", "foreign-child", "file"], activeTabId: "parent" }],
    tabs: [agentTab("parent"), agentTab("pane-child"), { ...agentTab("pane-child"), id: "duplicate" },
      mobileTab, { ...agentTab("explorer-child"), paneId: "explorer" }, agentTab("foreign-child"),
      { ...agentTab("file-child"), id: "file", panelId: "paseo/file" }],
    focusedTabId: mobileTab.id, focusedPaneId: "main", explorer: { visible: false },
  };
  const layout = { workspaceId: "W1", get: () => state,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } };
  const fixture = await createSessionSurfaces({ layouts: new Map([["W1", layout]]), agents: [
    { id: "parent", workspaceId: "W1" },
    ...["mobile-child", "pane-child", "explorer-child", "file-child"].map((id) => ({ id, workspaceId: "W1", parentAgentId: "parent" })),
    { id: "foreign-child", workspaceId: "W2", parentAgentId: "parent" },
  ] });
  try {
    const header = await fixture.mount("header", "W1");
    assert.deepEqual(fixture.ids(header, "header"), ["mobile-child", "pane-child", "parent"],
      "Visible pane and phone overlay tabs are included; hidden Explorer, foreign workspace and non-agent panels are excluded");
    await act(async () => {
      state = { ...state, focusedTabId: "parent" };
      for (const listener of listeners) listener({ type: "changed" });
    });
    assert.deepEqual(fixture.ids(header, "header"), ["pane-child", "parent"]);
  } finally { await fixture.dispose(); }
  assert.equal(listeners.size, 0, "Controller releases layout subscriptions on dispose");
  console.log("PASS Test 30: Popover includes visible pane and phone tabs while preserving pane, workspace and panel boundaries");
}

{
  const child = { id: "removed-child", workspaceId: "W2", parentAgentId: "remote-parent" };
  const mock = createMockClient({ layouts: new Map(), initialAgents: [child] });
  let finishMetadata;
  mock.client.paseo.agents.ref = () => ({ setMetadata: () => new Promise((resolve) => { finishMetadata = resolve; }) });
  const ctrl = new SafeTabsController(mock.client);
  let pendingHide;
  try {
    await Promise.resolve();
    pendingHide = ctrl.hideAgentWindow({ workspaceId: "W2", agentId: child.id });
    assert.equal(ctrl.countHiddenInWorkspace("W2"), 1);
    mock.remove(child.id);
    assert.equal(ctrl.isHidden(child.id), false, "Removal must discard an optimistic hide whose metadata request is still in flight");
    assert.equal(ctrl.countHiddenInWorkspace("W2"), 0, "The missing-record fallback must not resurrect a removed child");
    assert.equal(await ctrl.handleSidebarWorkspaceClick("W2", { wasAlreadyActive: true }), false);
  } finally {
    finishMetadata?.();
    await pendingHide;
    ctrl.dispose();
  }
  console.log("PASS Test 31: Removing a hidden child during metadata persistence clears optimistic state and restore fallbacks");
}

{
  const dom = createTabWidthDom();
  const row = dom.row({ layout: "flex", hiddenCount: 2, blank: true, railWidth: 80 });
  dom.hiddenIds.add("visible0");
  const cleanup = dom.start();
  const hidden = row.tabs.slice(2).map(({ wrapper }) => wrapper);
  assert.deepEqual(hidingMatches(dom, row.nativeRow, { includeFallback: false }), hidden,
    "One-layer CSS hides Animated.View items, keeping DraggableHost, selected tab, footer and liveRegion unmatched");
  assert.equal(row.content, row.scroll);
  assert.ok(row.tabs.every(({ tab }) => dom.marker(tab) === null), "Native flex tabs get no width attributes even on a narrow rail");
  assert.equal(dom.marker(row.scroll, "scroll"), "true", "Two visible slots cannot fit on an 80px rail");
  assert.deepEqual(dom.resizeObservers[0].targets, new Set([row.rail]), "Flex only needs the viewport");
  const protectedItem = row.tabs[2];
  protectedItem.hover.appendChild(dom.element({ "data-testid": "workspace-new-tab-button" }));
  dom.flushMutations();
  assert.deepEqual(hidingMatches(dom, row.nativeRow), hidden.slice(1), "Any slot containing + is protected");
  row.tabs[3].tab.setAttribute("aria-selected", "true");
  row.tabs.at(-1).tab.setAttribute("aria-selected", "true");
  dom.flushMutations();
  assert.deepEqual(hidingMatches(dom, row.nativeRow), [row.tabs.at(-1).wrapper],
    "Selecting a hidden agent reveals it; selected blank stays hidden");
  cleanup();
  console.log("PASS Test 32: One-layer flex hides outer slots, protects selection and +, and scrolls without sizing inner tabs");
}

{
  const dom = createTabWidthDom();
  const row = dom.row({ layout: "overflow", fallback: true, hiddenCount: 3, blank: true, railWidth: 80 });
  const foreign = row.addTab("workspace-tab-agent_foreign", 40);
  const cleanup = dom.start();
  assert.equal(row.scroll.children[0], row.tabsContent);
  assert.deepEqual(row.tabsContent.children, [row.content]);
  assert.deepEqual(hidingMatches(dom, row.nativeRow, { includeFallback: false }), row.tabs.slice(2, -1).map(({ wrapper }) => wrapper),
    "Three-layer CSS matches only hidden items, never tabsContent, SortableList or a visible/foreign tab");
  assert.equal(dom.marker(foreign.tab), null);
  assert.ok(row.tabs.every(({ tab }) => dom.marker(tab) === null));
  assert.equal(dom.marker(row.scroll, "scroll"), "true");
  assert.equal(row.scroll.computed.overflowX, "auto");
  cleanup();
  console.log("PASS Test 33: Three-layer overflow hides only owned item slots, preserving the list, visible tabs and external +");
}

{
  const dom = createTabWidthDom();
  const row = dom.row({ hiddenCount: 2, blank: true });
  const onlyHiddenAndAdd = dom.row({ labels: [], hiddenCount: 1 });
  const cleanup = dom.start();
  assert.deepEqual(hidingMatches(dom, row.nativeRow, { includeFallback: false }), row.tabs.slice(2).map(({ wrapper }) => wrapper));
  assert.equal(onlyHiddenAndAdd.content.children.length, 2, "A legacy hidden tab and inline + are siblings");
  assert.deepEqual(hidingMatches(dom, onlyHiddenAndAdd.nativeRow, { includeFallback: false }), [onlyHiddenAndAdd.tabs[0].wrapper]);
  assert.equal(dom.marker(row.tabs[0].tab), "160");
  assert.equal(dom.marker(row.tabs[1].tab), "78");
  assert.deepEqual(row.tabs[0].tab.style, { minWidth: "68px", width: "68px", maxWidth: "68px" });
  cleanup();
  console.log("PASS Test 34: Legacy two-layer CSS and fixed-width restoration remain intact, including one hidden tab beside +");
}

{
  for (const layout of ["legacy", "flex", "overflow"]) {
    for (const blank of [false, true]) {
      const dom = createTabWidthDom();
      const row = dom.row({ layout, labels: [], hiddenCount: blank ? 0 : 1, blank,
        auxiliary: false, inlineAdd: false, railWidth: 0 });
      const item = row.tabs[0];
      if (layout !== "legacy") item.wrapper.computed.transform = "none";
      const cleanup = dom.start();
      const attr = `data-${dom.head.children[0].id}-hidden-slot`;
      assert.deepEqual(hidingMatches(dom, row.nativeRow, { includeFallback: false }), [], "Guarded structural CSS skips lone slots");
      assert.deepEqual(hidingMatches(dom, row.nativeRow), [item.wrapper], `${layout}: singleton fallback hides the real outer item`);
      assert.equal(item.wrapper.getAttribute(attr), "true");
      assert.equal(row.content.getAttribute(attr), null, "List containers are never marked");
      assert.ok(dom.mutationObservers.every((observer) => !observer.options.attributeFilter.includes(attr)));
      const callbacks = dom.stats.mutationCallbacks;
      assert.ok(dom.flushMutations() <= 1);
      assert.equal(dom.stats.mutationCallbacks, callbacks, "Own singleton markers cannot cause observer feedback");
      item.tab.setAttribute("aria-selected", "true");
      // Check the CSS selection guard even before the observer clears a stale marker.
      assert.deepEqual(hidingMatches(dom, row.nativeRow), blank ? [item.wrapper] : []);
      dom.flushMutations();
      assert.equal(item.wrapper.getAttribute(attr), blank ? "true" : null);
      item.tab.setAttribute("aria-selected", "false");
      dom.flushMutations();
      assert.equal(item.wrapper.getAttribute(attr), "true");
      dom.hiddenIds.clear();
      dom.notify();
      assert.equal(item.wrapper.getAttribute(attr), blank ? "true" : null);
      dom.hiddenIds.add("hidden0");
      dom.notify();
      dom.doc.body.children = [];
      dom.mutations.push({ type: "childList", target: dom.doc.body, removedNodes: [row.nativeRow] });
      dom.flushMutations();
      assert.equal(item.wrapper.getAttribute(attr), null, "Detached singleton markers are removed");
      dom.doc.body.children = [row.nativeRow];
      dom.mutations.push({ type: "childList", target: dom.doc.body, addedNodes: [row.nativeRow] });
      dom.flushMutations();
      assert.equal(item.wrapper.getAttribute(attr), "true");
      cleanup();
      assert.equal(item.wrapper.getAttribute(attr), null, "Dispose removes hidden-slot markers");
      assert.ok(dom.mutationObservers.every((observer) => !observer.connected));
      assert.equal(dom.frames.size, 0);
    }
  }
  console.log("PASS Test 35: Singleton hidden/blank slots in all layouts survive missing siblings and clean up on select, unhide, replacement and dispose");
}

{
  const dom = createTabWidthDom();
  const row = dom.row({ hiddenCount: 1, railWidth: 100 });
  const cleanup = dom.start();
  assert.equal(dom.marker(row.tabs[0].tab), "160");
  assert.equal(dom.marker(row.scroll, "scroll"), "true");
  for (const { tab } of row.tabs) { tab.style = {}; tab.setAttribute("style", ""); }
  dom.flushMutations();
  assert.ok(row.tabs.every(({ tab }) => dom.marker(tab) === null), "Switching to native flex removes stale legacy widths");
  assert.equal(dom.marker(row.scroll, "scroll"), null, "Switching to native flex removes stale scroll overrides");
  assert.equal(dom.resizeObservers[0].targets.size, 0);
  for (const value of ["auto", "100%", "calc(100px - 2px)"]) {
    for (const { tab } of row.tabs) { tab.style.width = value; tab.setAttribute("style", `width: ${value}`); }
    dom.flushMutations();
    assert.ok(row.tabs.every(({ tab }) => dom.marker(tab) === null), `${value} is not a legacy fixed pixel width`);
  }
  for (const { tab } of row.tabs) { tab.style.width = "68px"; tab.setAttribute("style", "width: 68px"); }
  dom.flushMutations();
  assert.equal(dom.marker(row.tabs[0].tab), "160", "Legacy width correction resumes if fixed widths return");
  cleanup();
  console.log("PASS Test 36: Width overrides follow legacy fixed pixels and are removed when native flex takes over");
}

{
  const dom = createTabWidthDom();
  const row = dom.row({ layout: "flex", labels: [], hiddenCount: 1, auxiliary: false, inlineAdd: false });
  const first = dom.start();
  const firstAttr = `data-${dom.head.children[0].id}-hidden-slot`;
  const second = dom.start();
  const secondAttr = `data-${dom.head.children[1].id}-hidden-slot`;
  const item = row.tabs[0];
  assert.equal(item.wrapper.getAttribute(firstAttr), "true");
  assert.equal(item.wrapper.getAttribute(secondAttr), "true");
  first();
  assert.equal(item.wrapper.getAttribute(firstAttr), null);
  assert.equal(item.wrapper.getAttribute(secondAttr), "true", "One instance cannot clear another's singleton marker");
  item.hover.appendChild(dom.element({ "data-testid": "workspace-new-tab-button" }));
  assert.deepEqual(hidingMatches(dom, row.nativeRow), [], "Even a stale fallback marker cannot hide +");
  dom.flushMutations();
  assert.equal(item.wrapper.getAttribute(secondAttr), null, "The fallback stops marking a slot containing +");
  second();
  assert.equal(dom.head.children.length, 0);
  assert.equal(dom.subscribers.size, 0);
  assert.ok(dom.mutationObservers.every((observer) => !observer.connected));
  console.log("PASS Test 37: Singleton fallback markers isolate plugin instances and protect + during DOM changes");
}

async function createSidebarNavigationFixture(tabs = [agentTab("visible"), agentTab("neighbor"), agentTab("primary")]) {
  const workspaceId = "sidebar-navigation";
  const dom = createMockDom(`/h/local/workspace/${workspaceId}`);
  globalThis.window = dom.win;
  globalThis.document = dom.doc;
  const layout = createMockLayout(workspaceId, tabs);
  const fixture = createMockClient({ layouts: new Map([[workspaceId, layout]]),
    initialAgents: tabs.filter((tab) => tab.panelId === "paseo/agent").map((tab) => ({
      id: tab.params.agentId, workspaceId, metadata: tab.id === "primary" ? hiddenMetadata : {},
    })) });
  const ctrl = new SafeTabsController(fixture.client);
  await Promise.resolve();
  assert.equal(ctrl.isSnapshotReady(), true);
  const frames = new Map();
  let nextFrame = 0;
  dom.win.requestAnimationFrame = (fn) => { frames.set(++nextFrame, fn); return nextFrame; };
  dom.win.cancelAnimationFrame = (id) => frames.delete(id);
  const cleanupWeb = installWebTabProtection(ctrl, { formatReopenedToast: String });
  const button = (label, { scopes = [], native = false } = {}) => {
    const row = {
      getAttribute: (name) => ({ role: "button", "aria-label": label,
        "data-testid": native ? `sidebar-workspace-row-local:${workspaceId}` : undefined,
        "aria-selected": native ? "true" : undefined })[name] ?? null,
      closest(selector) {
        if (selector.split(",").some((part) => scopes.includes(part.trim()))) return row;
        if (selector === '[role="button"][aria-label]') return row;
        if (native && selector === '[data-testid^="sidebar-workspace-row-"]') return row;
        return null;
      },
    };
    // Click the icon/text inside the Pressable to exercise ancestor resolution.
    return { closest: (selector) => row.closest(selector) };
  };
  const press = (label, { events = ["pointerdown", "click"], ...options } = {}) => {
    const target = button(label, options);
    for (const event of events) {
      assert.equal(dom.dispatchCapture(event, target).defaultPrevented, false, "Workspace navigation must still reach tree-sidebar");
    }
  };
  const focusNextFrame = async () => {
    dom.win.requestAnimationFrame(() => layout.focus("primary"));
    for (const [id, fn] of [...frames]) { frames.delete(id); fn(); }
    await Promise.resolve();
  };
  return { ...dom, ...fixture, workspaceId, layout, ctrl, button, press, focusNextFrame,
    cleanup() {
      cleanupWeb();
      ctrl.dispose();
      assert.equal(frames.size, 0);
      assert.ok([...dom.windowCaptureListeners.values()].every((listeners) => listeners.length === 0));
    } };
}

{
  for (const label of ["Open 日常工作", "打开 日常工作", "日常工作 열기",
    "Linked workspace 日常工作", "关联工作区 日常工作", "연결된 워크스페이스 日常工作"]) {
    for (const events of [["pointerdown"], ["click"], ["pointerdown", "mousedown", "click"]]) {
      const f = await createSidebarNavigationFixture();
      try {
        assert.equal(f.layout.get().focusedTabId, "visible");
        f.press(label, { events });
        await f.focusNextFrame();
        assert.equal(f.ctrl.isHidden("primary"), true, `${label}: workspace navigation must keep the primary hidden`);
        assert.equal(f.layout.get().focusedTabId, "visible", "Restore the baseline tab, not the nearer neighbor");
        assert.deepEqual(f.metadataPatches, [], "Workspace navigation must never clear safeTabs.hidden");
        await f.focusNextFrame();
        assert.equal(f.ctrl.isHidden("primary"), true, "Repeated layout events inside the guard remain protected");
        assert.equal(f.layout.get().focusedTabId, "visible");
      } finally { f.cleanup(); }
    }
  }
  console.log("PASS Test 38: External workspace and linked-workspace rows in all locales keep primary hidden and restore the baseline visible tab");
}

{
  for (const label of ["Open conversation 1212-ClashVerge", "打开对话 1212-ClashVerge", "대화 1212-ClashVerge 열기",
    "Open session 1212-ClashVerge", "打开会话 1212-ClashVerge", "Open session window 1212-ClashVerge", "打开会话窗口 1212-ClashVerge"]) {
    const f = await createSidebarNavigationFixture();
    try {
      f.press("Open 日常工作");
      f.press(label);
      await f.focusNextFrame();
      assert.equal(f.ctrl.isHidden("primary"), false, `${label}: explicit session navigation still reveals`);
      assert.equal(f.layout.get().focusedTabId, "primary");
      assert.deepEqual(f.metadataPatches, [{ agentId: "primary", patch: {
        "safeTabs.hidden": null, "safeTabs.hiddenAt": null,
      } }]);
    } finally { f.cleanup(); }
  }
  console.log("PASS Test 39: Explicit conversation/session rows reveal hidden sessions, including immediately after workspace navigation");
}

{
  for (const label of ["Open 日常工作", "打开 日常工作", "日常工作 열기"]) {
    const f = await createSidebarNavigationFixture([blank, agentTab("primary")]);
    try {
      assert.equal(f.layout.get().focusedTabId, blankId);
      f.press(label);
      await f.focusNextFrame();
      assert.equal(f.ctrl.isHidden("primary"), true);
      assert.equal(f.layout.get().focusedTabId, blankId, "An all-hidden workspace stays on its placeholder");
      assert.deepEqual(f.metadataPatches, []);
    } finally { f.cleanup(); }
  }
  console.log("PASS Test 40: External workspace navigation keeps all-hidden workspaces focused on their blank placeholder");
}

{
  for (const visible of [agentTab("visible"), fileTab]) {
    const f = await createSidebarNavigationFixture([visible, agentTab("primary")]);
    try {
      assert.equal(await f.ctrl.handleSidebarWorkspaceClick(f.workspaceId, { wasAlreadyActive: true }), false);
      f.press("Open 日常工作", { native: true });
      assert.equal(f.ctrl.isHidden("primary"), true);
      assert.equal(f.layout.get().focusedTabId, visible.id, "Native sidebar keeps the visible session or normal file focused");
      assert.deepEqual(f.metadataPatches, []);
    } finally { f.cleanup(); }
  }
  const empty = await createSidebarNavigationFixture([blank, agentTab("primary")]);
  try {
    empty.press("Open 日常工作", { native: true });
    await Promise.resolve();
    assert.equal(empty.ctrl.isHidden("primary"), false, "An active all-hidden workspace still supports quick restore");
    assert.equal(empty.layout.get().focusedTabId, "primary");
  } finally { empty.cleanup(); }
  const closing = await createSidebarNavigationFixture([fileTab, agentTab("closing"), agentTab("primary")]);
  try {
    assert.equal(closing.ctrl.hideOrCloseTabsInScope(closing.workspaceId, "primary", "others"), true);
    assert.equal(await closing.ctrl.handleSidebarWorkspaceClick(closing.workspaceId, { wasAlreadyActive: true }), true,
      "A pending-close normal tab must not prevent restoring an otherwise all-hidden workspace");
    assert.equal(closing.ctrl.isHidden("closing"), false);
  } finally { closing.cleanup(); }
  console.log("PASS Test 41: Native sidebar restores only when no visible nonblank tab remains, excluding pending closes");
}

{
  for (const scopes of [['[data-testid="workspace-tabs-row"]'], ['[data-testid="workspace-tabs-scroll"]'],
    ['[role="tab"]'], ['[role="tablist"]'], ['[role="dialog"]'], ['[role="menu"]'], ['[data-testid*="popover"]']]) {
    const f = await createSidebarNavigationFixture();
    try {
      f.press("Open 日常工作");
      f.press("Open 1212-ClashVerge", { scopes });
      await f.focusNextFrame();
      assert.equal(f.ctrl.isHidden("primary"), false, `${scopes}: explicit tab/popover actions bypass workspace protection`);
    } finally { f.cleanup(); }
  }
  for (const entry of ["command-center", "showAgentWindow", "reopen-shortcut"]) {
    const f = await createSidebarNavigationFixture();
    try {
      f.press("Open 日常工作");
      if (entry === "command-center") {
        f.dispatchCapture("keydown", f.button("Command Center"), { metaKey: true, key: "k", code: "KeyK" });
        await f.focusNextFrame();
      } else if (entry === "showAgentWindow") {
        await f.ctrl.showAgentWindow({ workspaceId: f.workspaceId, agentId: "primary" });
      } else {
        f.dispatchCapture("keydown", f.button("Reopen"), { metaKey: true, shiftKey: true, key: "t", code: "KeyT" });
        await sleep(0);
      }
      assert.equal(f.ctrl.isHidden("primary"), false, `${entry} must still reveal during a prior navigation guard`);
      assert.equal(f.layout.get().focusedTabId, "primary");
      assert.equal(f.metadataPatches.filter(({ patch }) => patch["safeTabs.hidden"] === null).length, 1);
    } finally { f.cleanup(); }
  }
  console.log("PASS Test 42: Tabs, dialogs, menus, popovers, Command Center, direct restore and Cmd+Shift+T retain explicit reveal behavior");
}

{
  const f = await createSidebarNavigationFixture();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    f.press("Open 日常工作");
    now += 599;
    await f.focusNextFrame();
    assert.equal(f.ctrl.isHidden("primary"), true, "The protection window covers delayed next-frame navigation");
    assert.equal(f.layout.get().focusedTabId, "visible");
    now += 1;
    await f.focusNextFrame();
    assert.equal(f.ctrl.isHidden("primary"), false, "The guard expires at 600ms and ordinary external focus can reveal again");
  } finally { f.cleanup(); Date.now = realNow; }
  console.log("PASS Test 43: External workspace navigation protection expires after 600ms without an extra timer");
}

{
  const overlay = await createSidebarNavigationFixture([
    agentTab("visible"), agentTab("previous-overlay", null), agentTab("primary", null),
  ]);
  try {
    const { get, focus } = overlay.layout;
    let focusedTabId = "previous-overlay";
    overlay.layout.get = () => ({ ...get(), focusedTabId,
      panes: [{ id: "main", kind: "main", tabIds: ["visible"], activeTabId: "visible" }] });
    overlay.layout.focus = (id) => { focusedTabId = id; focus(id); };
    overlay.layout.focus("previous-overlay");
    overlay.press("Open 日常工作");
    await overlay.focusNextFrame();
    assert.equal(overlay.ctrl.isHidden("primary"), true);
    assert.equal(overlay.layout.get().focusedTabId, "previous-overlay",
      "Global focus restores baseline.focusedTabId instead of a different active pane tab");
    assert.deepEqual(overlay.metadataPatches, []);
  } finally { overlay.cleanup(); }
  const removed = await createSidebarNavigationFixture();
  try {
    const { get } = removed.layout;
    removed.press("打开 日常工作");
    removed.layout.get = () => {
      const state = get();
      return { ...state, tabs: state.tabs.filter((tab) => tab.id !== "visible"),
        panes: state.panes.map((pane) => ({ ...pane, tabIds: pane.tabIds.filter((id) => id !== "visible") })) };
    };
    await removed.focusNextFrame();
    assert.equal(removed.ctrl.isHidden("primary"), true);
    assert.equal(removed.layout.get().focusedTabId, "neighbor", "A removed baseline tab falls back to a remaining visible sibling");
    assert.deepEqual(removed.metadataPatches, []);
  } finally { removed.cleanup(); }
  console.log("PASS Test 44: Focus recovery respects global overlay baselines and safely falls back when the previous tab disappears");
}

{
  const workspaceId = "sidebar-explorer";
  const explorerTabs = ["files", "changes_tree"].map((id) => ({
    id, paneId: "explorer", panelId: `paseo/${id}`, params: {},
  }));
  const explorer = { id: "explorer", kind: "explorer", tabIds: ["files", "changes_tree"], activeTabId: "files" };
  for (const includePane of [true, false]) {
    for (const visible of [null, agentTab("visible"), fileTab, { ...fileTab, paneId: null }]) {
      const layout = createMockLayout(workspaceId, [blank, agentTab("older"), agentTab("recent")]);
      const { get } = layout;
      layout.get = () => {
        const state = get();
        const main = state.panes[0];
        if (visible?.paneId === main.id) main.tabIds.push(visible.id);
        return { ...state, panes: includePane ? [main, explorer] : [main],
          tabs: [...state.tabs, ...explorerTabs, ...(visible ? [visible] : [])] };
      };
      const fixture = createMockClient({ layouts: new Map([[workspaceId, layout]]), initialAgents: [
        { id: "older", workspaceId, metadata: hiddenMetadata },
        { id: "recent", workspaceId, metadata: { ...hiddenMetadata, "safeTabs.hiddenAt": 456 } },
        { id: "visible", workspaceId, metadata: {} },
      ] });
      const ctrl = new SafeTabsController(fixture.client);
      try {
        await Promise.resolve();
        assert.equal(layout.get().focusedTabId, blankId);
        assert.equal(await ctrl.handleSidebarWorkspaceClick(workspaceId, { wasAlreadyActive: true }), !visible,
          `Explorer pane listed=${includePane}, visible=${visible?.id ?? "none"}`);
        assert.equal(ctrl.isHidden("older"), true);
        assert.equal(ctrl.isHidden("recent"), Boolean(visible));
        assert.equal(layout.get().focusedTabId, visible ? blankId : "recent");
      } finally { ctrl.dispose(); }
    }
  }
  console.log("PASS Test 45: Explorer tabs never block quick restore, while main tabs and top-level sheets do");
}

{
  const dom = createTabWidthDom();
  const pair = dom.row({ layout: "flex", hiddenCount: 6, railWidth: 900, slotMaxWidth: "112px" });
  const ten = dom.row({ layout: "flex", labels: Array(10).fill(300), hiddenCount: 6, slotMaxWidth: "80px" });
  Object.assign(ten.content.computed, { paddingLeft: "4px", paddingRight: "4px" });
  ten.addSlot.computed.marginRight = "2px";
  for (const { wrapper, tab } of ten.tabs) {
    wrapper.style.maxWidth = "80px";
    tab.computed.marginLeft = "10px"; // Internal spacing is already inside the flex item.
  }
  const twenty = dom.row({ layout: "flex", labels: Array(20).fill(300), hiddenCount: 6, slotMaxWidth: "56px" });
  const native = dom.row({ layout: "flex", hiddenCount: 0, slotMaxWidth: "112px" });
  const fallback = dom.row({ layout: "overflow", fallback: true, hiddenCount: 20 });
  const cleanup = dom.start();
  const style = dom.head.children[0];
  const slotAttr = `data-${style.id}-slot-max-width`;
  const scrollAttr = `data-${style.id}-scroll`;
  const cap = ({ wrapper }) => wrapper.getAttribute(slotAttr);
  assert.deepEqual(pair.tabs.map(cap), ["160", "160", ...Array(6).fill(null)]);
  assert.deepEqual(hidingMatches(dom, pair.nativeRow), pair.tabs.slice(2).map(({ wrapper }) => wrapper));
  assert.deepEqual(ten.tabs.map(cap), [...Array(10).fill("87"), ...Array(6).fill(null)],
    "floor((964 - 8 padding - 38 inline button - 40 slot margins) / 10)");
  assert.deepEqual(twenty.tabs.map(cap), [...Array(20).fill("160"), ...Array(6).fill(null)]);
  assert.equal(dom.marker(twenty.scroll, "scroll"), "true");
  assert.ok(style.textContent.includes(`[${slotAttr}="160"] { max-width: 160px !important; }`));
  assert.ok(style.textContent.includes(`[${slotAttr}="87"] { max-width: 87px !important; }`));
  assert.ok(style.textContent.includes(`[${scrollAttr}] [${slotAttr}] { flex-shrink: 0 !important; }`));
  assert.ok(style.textContent.includes(`[${scrollAttr}] { overflow-x: auto !important; touch-action: pan-x !important; }`));
  for (const row of [pair, ten, twenty, native, fallback]) {
    assert.ok(row.tabs.every(({ tab, slot }) => dom.marker(tab) === null && tab.style.width === undefined &&
      tab.getAttribute(slotAttr) === null && slot.getAttribute(slotAttr) === null));
    if (row !== twenty) assert.equal(dom.marker(row.scroll, "scroll"), null);
  }
  assert.ok(native.tabs.every((item) => cap(item) === null));
  assert.equal(dom.resizeObservers[0].targets.has(native.rail), false);
  assert.ok(fallback.tabs.every((item) => cap(item) === null), "A roomy native fallback already allows 160px");
  assert.equal(dom.mutationObservers[0].options.attributeFilter.includes(slotAttr), false);
  dom.flushMutations();
  assert.equal(dom.stats.mutationCallbacks, 0);
  // Like getComputedStyle in Electron, expose the plugin's !important cap while marked.
  const computed = dom.win.getComputedStyle;
  dom.win.getComputedStyle = (el) => {
    const applied = el.getAttribute(slotAttr);
    return applied ? { ...computed(el), maxWidth: `${applied}px` } : computed(el);
  };
  dom.notify();
  assert.equal(cap(pair.tabs[0]), "160", "Repeated sync must read the native 112px limit");
  assert.equal(dom.stats.mutationCallbacks, 0);
  pair.tabs[0].wrapper.computed.maxWidth = "160px";
  pair.tabs[0].wrapper.setAttribute("class", "native-wide");
  dom.flushMutations();
  assert.equal(cap(pair.tabs[0]), null, "Release a class-based cap once the native limit matches");
  assert.equal(cap(pair.tabs[1]), "160");
  ten.rail.clientWidth = 886;
  dom.resizeObservers[0].callback();
  dom.flushFrames();
  assert.ok(ten.tabs.every((item) => cap(item) === null), "Native 80px already matches the new budget");
  twenty.rail.clientWidth = 2000;
  dom.resizeObservers[0].callback();
  dom.flushFrames();
  assert.equal(dom.marker(twenty.scroll, "scroll"), null);
  assert.equal(cap(twenty.tabs[0]), "94");
  dom.hiddenIds.clear();
  dom.notify();
  assert.ok([...pair.tabs, ...twenty.tabs].every((item) => cap(item) === null));
  dom.hiddenIds.add("hidden0");
  twenty.rail.clientWidth = 964;
  dom.notify();
  assert.equal(cap(twenty.tabs[0]), "160");
  assert.equal(twenty.scroll.getAttribute(scrollAttr), "true");
  cleanup();
  assert.equal(twenty.scroll.getAttribute(scrollAttr), null);
  assert.ok([...pair.tabs, ...ten.tabs, ...twenty.tabs, ...fallback.tabs].every((item) => cap(item) === null));
  assert.equal(dom.head.children.length, 0);
  console.log("PASS Test 46: Flex slot caps use only visible tabs and release stale width and scrolling markers");
}

{
  const fit = { maxWidth: 160, requiresHorizontalScroll: false };
  const overflow = { maxWidth: 160, requiresHorizontalScroll: true };
  for (const count of [0, -1, NaN]) assert.deepEqual(computeVisibleFlexSlotMaxWidth(count, 0), fit);
  for (const width of [NaN, -1, 127.99]) assert.deepEqual(computeVisibleFlexSlotMaxWidth(2, width), overflow);
  assert.deepEqual(computeVisibleFlexSlotMaxWidth(2, 128), { maxWidth: 64, requiresHorizontalScroll: false });
  assert.deepEqual(computeVisibleFlexSlotMaxWidth(10, 889), { maxWidth: 88, requiresHorizontalScroll: false });
  assert.deepEqual(computeVisibleFlexSlotMaxWidth(2, 900), fit);
  console.log("PASS Test 47: Flex slot caps respect pixel rounding, the 64px boundary and invalid inputs");
}

console.log("\nALL REGRESSION TESTS PASSED!");
