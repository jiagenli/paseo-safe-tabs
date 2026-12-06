import assert from "node:assert/strict";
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

console.log("\nALL REGRESSION TESTS PASSED!");
