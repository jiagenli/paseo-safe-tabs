import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { compileFunction } from "node:vm";
import React from "react";
import { act, create } from "react-test-renderer";
import ts from "typescript";
import { captureLayoutFocusSnapshot, planWorkspaceReconcile, resolveAgentVisibility } from "../client/layout-policy.ts";
import { PluginWorkspaceUnavailableError } from "@getpaseo/plugin/client";
import { SafeTabsController } from "../client/controller.ts";
import { installWebTabProtection } from "../client/web.ts";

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

  return { win, doc, head, dispatchCapture, docCaptureListeners };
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
  const filename = new URL("../client/blank-panel.tsx", import.meta.url);
  const source = readFileSync(filename, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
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
  const require = createRequire(filename);
  const exports = {};
  compileFunction(outputText, ["require", "exports"])((name) => modules[name] ?? require(name), exports);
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
  assert.equal(ctrl.isHidden("closed"), false, "Clicking the already active workspace row restores its hidden session");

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

console.log("\nALL REGRESSION TESTS PASSED!");
