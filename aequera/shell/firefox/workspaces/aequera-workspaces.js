/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

"use strict";

// Aequera workspaces: window controller + dock. Loaded into each browser
// window by aequera-main.js. Decisions come from the pure model
// (workspace-model.js); this file only translates plans into gBrowser calls,
// persists with SessionStore, and renders the dock.
//
// Persistence: window value "aequera-workspaces" (JSON state), tab value
// "aequera-workspace" (membership). Firefox's own session restore carries
// both, plus each tab's native hidden flag.
//
// Sort tabs by site (site-sort-model.js) runs only on request: Ctrl+Alt+S
// (Cmd+Opt+S on macOS), the end of the tab context menu, or the
// command surface.
//
// Ctrl+1..8 switch to workspace 1..8 and Ctrl+9 to the last one (Alt+digit
// on Windows, where Firefox's tabs own Ctrl+digit). Middle-clicking a dock
// row closes that workspace and its tabs, asking first when it holds more
// than one.

var AequeraWorkspaces = (() => {
  const WINDOW_KEY = "aequera-workspaces";
  const TAB_KEY = "aequera-workspace";
  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const SORT_OVER_PREF = "aequera.tabs.sortBySite.over";
  const SORT_KEY_ID = "aequera-key-sort-tabs";
  const WARN_CLOSE_PREF = "aequera.workspaces.warnOnClose";
  const UNLOAD_PREF = "aequera.workspaces.unloadAfterMs";
  // Firefox's own floor for memory-pressure tab unloading. Leaving a
  // workspace for at least this long is what makes a reload acceptable.
  const UNLOAD_DEFAULT_MS = 10 * 60 * 1000;
  // A tab whose discard failed (a beforeunload prompt, a dialog) is tried
  // again after this long instead of immediately.
  const UNLOAD_RETRY_MS = 60 * 1000;
  // The active row stops this far from the list's edges, clear of their 10px
  // fade (scroll-padding-block in aequera-workspaces.css does it for focus).
  const EDGE_CLEARANCE_PX = 12;
  // The modifier Firefox's own tab digits leave free on this OS.
  const DIGIT_MODIFIER = AequeraPlatform.workspaceDigitModifier;

  // Loaded before this script by aequera-main.js.
  const {
    WORKSPACE_SOURCE,
    normalizeState,
    createWorkspace,
    withActive,
    workspaceForDigit,
    digitForWorkspace,
    planClose,
    removeWorkspace,
    membershipOf,
    planSwitch,
  } = AequeraWorkspaceModel;
  const { DEFAULT_OVER, planSort } = AequeraSiteSortModel;

  const controller = {
    state: null,
    dock: null,
    /** The dock's scrolling list of workspaces; New workspace sits under it. */
    list: null,
    /** Scroll-fade observer and the first and last rows it watches. */
    edges: null,
    edgeRows: [],
    /** The active workspace last scrolled into view. */
    revealed: null,
    /** workspace id -> its dock button, reused across renders. */
    buttons: new Map(),
    newButton: null,
    /** workspace id -> WeakRef(tab) last selected there (this session). */
    lastSelected: new Map(),
    /** digit -> { label (as menus show it), aria (aria-keyshortcuts) }. */
    digitShortcuts: new Map(),
    /** Pending discard pass for tabs in inactive workspaces (0: none). */
    unloadTimer: 0,
    /** tab -> when it was parked by an inactive workspace (ms). */
    parkedSince: new WeakMap(),
    /** tab -> when a failed discard may be tried again (ms). */
    unloadRetryAt: new WeakMap(),
    /** Set by the window's unload: no timers or passes after it. */
    unloaded: false,
    /** Resolves once state is loaded and the dock is mounted. */
    ready: null,

    async init() {
      await window.delayedStartupPromise;
      await SessionStore.promiseInitialized;
      this.reload();
      this.mountDock();
      this.mountKeys();
      this.mountSortMenuItem();
      gBrowser.tabContainer.addEventListener("TabOpen", this);
      gBrowser.tabContainer.addEventListener("TabSelect", this);
      gBrowser.tabContainer.addEventListener("TabClose", this);
      gBrowser.tabContainer.addEventListener("TabPinned", this);
      gBrowser.tabContainer.addEventListener("TabUnpinned", this);
      window.addEventListener("SSWindowRestored", this);
      window.addEventListener("unload", this, { once: true });
      this.render();
    },

    /** Re-read persisted state and make visibility match it. */
    reload() {
      this.state = normalizeState(SessionStore.getCustomWindowValue(window, WINDOW_KEY));
      for (const tab of gBrowser.tabs) {
        this.ensureMember(tab);
      }
      this.save();
      this.apply(this.state.active);
    },

    save() {
      SessionStore.setCustomWindowValue(window, WINDOW_KEY, JSON.stringify(this.state));
    },

    workspaceOf(tab) {
      return membershipOf({ workspace: SessionStore.getCustomTabValue(tab, TAB_KEY) || null }, this.state);
    },

    /** Give a tab without (valid) membership the active workspace. */
    ensureMember(tab) {
      if (tab.pinned) {
        return;
      }
      const current = SessionStore.getCustomTabValue(tab, TAB_KEY);
      if (!this.state.workspaces.some(w => w.id === current)) {
        SessionStore.setCustomTabValue(tab, TAB_KEY, this.state.active);
      }
    },

    tabInfo(tab) {
      return {
        key: tab,
        workspace: SessionStore.getCustomTabValue(tab, TAB_KEY) || null,
        pinned: tab.pinned,
        hidden: tab.hidden,
        hiddenBy: SessionStore.getCustomTabValue(tab, "hiddenBy") || null,
        selected: tab.selected,
        sharing: !!tab.linkedBrowser?._sharingState?.webRTC?.sharing,
      };
    },

    /** Make `id` the active workspace. Also used to repair visibility. */
    apply(id) {
      const tabs = gBrowser.tabs.filter(t => !t.closing);
      const plan = planSwitch(this.state, tabs.map(t => this.tabInfo(t)), id, {
        lastSelected: this.lastSelected.get(id)?.deref(),
      });
      this.state = withActive(this.state, id);
      this.save();
      // Selection first: Firefox refuses to hide the selected tab.
      if (plan.openNew) {
        gBrowser.selectedTab = gBrowser.addTrustedTab(BROWSER_NEW_TAB_URL);
      } else if (plan.select) {
        gBrowser.selectedTab = plan.select;
      }
      for (const tab of plan.show) {
        gBrowser.showTab(tab);
      }
      for (const tab of plan.hide) {
        gBrowser.hideTab(tab, WORKSPACE_SOURCE);
      }
      this.scheduleUnload();
    },

    switchTo(id) {
      if (id === this.state.active) {
        return;
      }
      this.apply(id);
      this.render();
    },

    /** Delay before a parked tab is discarded; 0 keeps every tab loaded. */
    unloadDelay() {
      return Math.max(0, Services.prefs.getIntPref(UNLOAD_PREF, UNLOAD_DEFAULT_MS));
    },

    /**
     * A tab parked by an inactive workspace: hidden by this feature and not
     * in the workspace on screen. Protected tabs are parked too; the time
     * they spend away is kept so they can unload when the protection goes.
     */
    isParked(tab) {
      return (
        !tab.closing &&
        !tab.pinned &&
        tab.hidden &&
        SessionStore.getCustomTabValue(tab, "hiddenBy") === WORKSPACE_SOURCE &&
        this.workspaceOf(tab) !== this.state.active
      );
    },

    /** Remember when each tab was parked; forget tabs shown again. */
    trackParkedTabs() {
      const now = Date.now();
      for (const tab of gBrowser.tabs) {
        if (this.isParked(tab)) {
          if (!this.parkedSince.has(tab)) {
            this.parkedSince.set(tab, now);
          }
        } else {
          this.parkedSince.delete(tab);
          this.unloadRetryAt.delete(tab);
        }
      }
    },

    /**
     * A parked tab may be discarded once its own delay has passed. Anything
     * a user is watching, listening to, or sharing, or that a page/extension
     * asked to keep loaded, stays live: the same protections as Firefox's own
     * TabUnloader.
     */
    canUnload(tab) {
      if (tab.selected || !this.isParked(tab)) {
        return false;
      }
      if (tab.undiscardable || tab.soundPlaying || tab.pictureinpicture || tab.hasAttribute("pending")) {
        return false;
      }
      const browser = tab.linkedBrowser;
      if (!browser?.isConnected || !browser.isRemoteBrowser) {
        return false;
      }
      if (browser._sharingState?.webRTC?.sharing) {
        return false;
      }
      try {
        if (browser.browsingContext?.currentWindowGlobal?.hasActivePeerConnections()) {
          return false;
        }
      } catch {
        // A browser going away: nothing to discard.
        return false;
      }
      return !(typeof PrivateBrowsingUtils != "undefined" && PrivateBrowsingUtils.isBrowserPrivate(browser));
    },

    /**
     * Arm the next discard pass for the earliest tab whose own delay has
     * passed. Switching workspaces only changes which tabs are parked; it
     * does not restart the clock for tabs that stayed hidden, so frequent
     * switching cannot keep them loaded forever.
     */
    scheduleUnload() {
      if (this.unloadTimer) {
        clearTimeout(this.unloadTimer);
        this.unloadTimer = 0;
      }
      if (this.unloaded) {
        return;
      }
      this.trackParkedTabs();
      const delay = this.unloadDelay();
      if (!delay) {
        return;
      }
      const now = Date.now();
      let nextAt = Infinity;
      for (const tab of gBrowser.tabs) {
        if (!this.isParked(tab) || tab.hasAttribute("pending") || !this.canUnload(tab)) {
          // A protected tab is not given a wake-up of its own: the next
          // workspace switch or sort checks it again once its protection is
          // gone. A due tab that failed to discard has a retry time below.
          continue;
        }
        const since = this.parkedSince.get(tab) ?? now;
        const due = Math.max(since + delay, this.unloadRetryAt.get(tab) ?? 0);
        if (due < nextAt) {
          nextAt = due;
        }
      }
      if (nextAt === Infinity) {
        return;
      }
      this.unloadTimer = setTimeout(() => {
        this.unloadTimer = 0;
        this.unloadInactiveWorkspaceTabs({ due: true })
          .catch(error => {
            console.error("aequera-workspaces: unloading parked tabs failed", error);
          })
          .finally(() => this.scheduleUnload());
      }, Math.max(0, nextAt - now));
    },

    /**
     * Discard parked tabs. With `due`, only tabs whose own delay has passed
     * are discarded (the timer's pass); without it, every candidate is
     * discarded (tests and the benchmark). Session state is flushed first,
     * so switching back restores the page; tabs that ask before being left
     * are skipped (no force discard). Returns the count.
     */
    async unloadInactiveWorkspaceTabs({ due = false } = {}) {
      let unloaded = 0;
      const delay = this.unloadDelay();
      if (due && !delay) {
        return 0;
      }
      const isDue = tab => {
        const since = this.parkedSince.get(tab);
        return since !== undefined && since + delay <= Date.now();
      };
      for (const tab of gBrowser.tabs) {
        if (this.unloaded) {
          break;
        }
        if (!this.isParked(tab) || tab.hasAttribute("pending")) {
          continue;
        }
        if (due && !isDue(tab)) {
          continue;
        }
        if (!this.canUnload(tab)) {
          continue;
        }
        try {
          await gBrowser.prepareDiscardBrowser(tab);
        } catch {
          this.unloadRetryAt.set(tab, Date.now() + UNLOAD_RETRY_MS);
          continue;
        }
        // Flushing is async: the tab may have been selected, closed, or
        // started playing media since the snapshot.
        if (!this.canUnload(tab) || (due && !isDue(tab))) {
          continue;
        }
        try {
          if (gBrowser.discardBrowser(tab)) {
            this.parkedSince.delete(tab);
            this.unloadRetryAt.delete(tab);
            unloaded++;
          } else {
            this.unloadRetryAt.set(tab, Date.now() + UNLOAD_RETRY_MS);
          }
        } catch (error) {
          this.unloadRetryAt.set(tab, Date.now() + UNLOAD_RETRY_MS);
          console.error("aequera-workspaces: discarding a parked tab failed", error);
        }
      }
      return unloaded;
    },

    newWorkspace() {
      const { state, workspace } = createWorkspace(this.state);
      this.state = state;
      this.save();
      this.switchTo(workspace.id);
    },

    planCloseOf(id) {
      const tabs = gBrowser.tabs.filter(t => !t.closing);
      return planClose(this.state, tabs.map(t => this.tabInfo(t)), id);
    },

    /**
     * Close workspace `id` and its tabs (they go to recently closed tabs,
     * like any closed tab). The window's only workspace never closes. With
     * more than one tab it asks first (aequera.workspaces.warnOnClose).
     * A page that asks before being left can keep its tab; the workspace then
     * stays with what remains.
     */
    async closeWorkspace(id) {
      let plan = this.planCloseOf(id);
      if (!plan) {
        return;
      }
      if (plan.close.length > 1 && Services.prefs.getBoolPref(WARN_CLOSE_PREF, true)) {
        if (!(await this.confirmClose(id, plan.close.length))) {
          return;
        }
        // The prompt is async: plan again from what is there now.
        plan = this.planCloseOf(id);
        if (!plan) {
          return;
        }
      }
      if (plan.switchTo) {
        // Park the closing tabs first: no visible tab closes, so Firefox
        // never walks the selection through them.
        this.switchTo(plan.switchTo);
      }
      if (plan.close.length) {
        const close = () => gBrowser.removeTabs(plan.close, { animate: false });
        if (window.AequeraTabs) {
          AequeraTabs.batch(close);
        } else {
          close();
        }
      }
      if (plan.close.some(tab => tab.isConnected && !tab.closing)) {
        this.render();
        return;
      }
      this.state = removeWorkspace(this.state, id);
      this.lastSelected.delete(id);
      this.save();
      // Repair: a beforeunload prompt may have switched to the closing
      // workspace while its tabs closed.
      this.apply(this.state.active);
      this.render();
    },

    /** "Close “Work” and its 9 tabs?" with Firefox's window-modal prompt;
     *  unchecking the box turns the question off. */
    async confirmClose(id, count) {
      const name = this.state.workspaces.find(w => w.id === id)?.name ?? "";
      const prompt = Services.prompt;
      const result = await prompt.asyncConfirmEx(
        window.browsingContext,
        prompt.MODAL_TYPE_INTERNAL_WINDOW,
        `Close “${name}” and its ${count} tabs?`,
        null,
        prompt.BUTTON_TITLE_IS_STRING * prompt.BUTTON_POS_0 + prompt.BUTTON_TITLE_CANCEL * prompt.BUTTON_POS_1,
        "Close Workspace",
        null,
        null,
        "Ask before closing a workspace with several tabs",
        true
      );
      const bag = result.QueryInterface(Ci.nsIPropertyBag2);
      const confirmed = bag.get("buttonNumClicked") == 0;
      if (confirmed && !bag.get("checked")) {
        Services.prefs.setBoolPref(WARN_CLOSE_PREF, false);
      }
      return confirmed;
    },

    /** Registrable domain of a web page (the host where there is none, as
     *  for localhost or an IP address); null for every other page. */
    siteOf(uri) {
      if (!uri?.schemeIs("http") && !uri?.schemeIs("https")) {
        return null;
      }
      try {
        return Services.eTLD.getBaseDomain(uri);
      } catch {
        return uri.asciiHost || null;
      }
    },

    /**
     * The page a tab shows, or the one it is about to: until a load commits
     * (as long as a slow server takes), the tab itself says about:blank. A page
     * being opened is in userTypedValue, which counts only once its load has
     * started (before that it is text in the address bar); one being restored
     * is in the session data.
     */
    uriOf(tab) {
      const browser = tab.linkedBrowser;
      const uri = browser?.currentURI;
      if (uri && uri.spec !== "about:blank") {
        return uri;
      }
      try {
        const opening = browser.didStartLoadSinceLastUserTyping() && browser.userTypedValue;
        const { entries, index } = JSON.parse(SessionStore.getTabState(tab));
        return Services.io.newURI(opening || entries[(index ?? entries.length) - 1].url);
      } catch {
        return uri;
      }
    },

    sortInfo(tab) {
      const uri = this.uriOf(tab);
      return {
        key: tab,
        url: uri?.spec ?? "",
        site: this.siteOf(uri),
        sortable: !tab.group && !tab.splitview,
        selected: tab.selected,
        sharing: !!tab.linkedBrowser?._sharingState?.webRTC?.sharing,
        lastAccessed: tab.lastAccessed,
      };
    },

    /**
     * Sort the active workspace's tabs by site, and move each site with more
     * than aequera.tabs.sortBySite.over tabs to a workspace named after it.
     * Tabs in a tab group or split view keep their place. The workspace
     * stays active; the dock shows where tabs went.
     */
    sortBySite() {
      const tabs = gBrowser.tabs.filter(t => !t.pinned && !t.hidden && !t.closing);
      const over = Services.prefs.getIntPref(SORT_OVER_PREF, DEFAULT_OVER);
      const plan = planSort(this.state.workspaces, this.state.active, tabs.map(t => this.sortInfo(t)), { over });
      for (const move of plan.moves) {
        if (!move.workspace) {
          const { state, workspace } = createWorkspace(this.state, move.name);
          this.state = state;
          move.workspace = workspace.id;
        }
      }
      this.save();
      // The rail lists the result once instead of after every move.
      const apply = () => this.applySort(plan);
      if (window.AequeraTabs) {
        AequeraTabs.batch(apply);
      } else {
        apply();
      }
      this.render();
    },

    applySort(plan) {
      // The sorted tabs stay where the first of them was (pinned tabs and
      // other workspaces' hidden tabs around them do not matter); a tab
      // already right after its predecessor is not moved.
      const anchor = plan.order.reduce((first, t) => (!first || t.index < first.index ? t : first), null);
      plan.order.forEach((tab, i) => {
        if (i === 0) {
          if (tab !== anchor) {
            gBrowser.moveTabBefore(tab, anchor);
          }
        } else if (tab.index !== plan.order[i - 1].index + 1) {
          gBrowser.moveTabAfter(tab, plan.order[i - 1]);
        }
      });

      // Selection first: Firefox refuses to hide the selected tab.
      if (plan.select) {
        gBrowser.selectedTab = plan.select;
      }
      for (const move of plan.moves) {
        for (const tab of move.keys) {
          SessionStore.setCustomTabValue(tab, TAB_KEY, move.workspace);
          // After the workspace's own tabs, in sorted order.
          gBrowser.moveTabToEnd(tab);
          gBrowser.hideTab(tab, WORKSPACE_SOURCE);
        }
        // Opening the site's workspace returns to the tab that was in use.
        const used = move.keys.reduce((best, t) => (!best || t.lastAccessed > best.lastAccessed ? t : best), null);
        this.lastSelected.set(move.workspace, new WeakRef(used));
      }
      this.scheduleUnload();
    },

    /**
     * The window's Aequera shortcuts, in a keyset of their own (as WebExtension
     * shortcuts are): Ctrl+Alt+S sorts tabs by site; Ctrl+1..8 switch to
     * workspace 1..8 and Ctrl+9 to the last one (Alt+digit on Windows).
     */
    mountKeys() {
      const keyset = document.createXULElement("keyset");
      keyset.id = "aequera-keyset";
      const addKey = (id, char, modifiers, run) => {
        const key = document.createXULElement("key");
        key.id = id;
        key.setAttribute("key", char);
        key.setAttribute("modifiers", modifiers);
        key.addEventListener("command", run);
        keyset.append(key);
        return key;
      };
      addKey(SORT_KEY_ID, "S", "accel,alt", () => this.sortBySite());
      for (let digit = 1; digit <= 9; digit++) {
        const key = addKey(`aequera-key-workspace-${digit}`, String(digit), DIGIT_MODIFIER, () => {
          const id = workspaceForDigit(this.state, digit);
          if (id) {
            this.switchTo(id);
          }
        });
        this.digitShortcuts.set(digit, {
          label: ShortcutUtils.prettifyShortcut(key),
          aria: `${DIGIT_MODIFIER == "alt" ? "Alt" : "Control"}+${digit}`,
        });
      }
      document.documentElement.append(keyset);
    },

    /**
     * "Sort Tabs by Site" at the end of the tab context menu. The end is the
     * menu's open section, where WebExtension items go: Firefox's menu layout
     * (TabContextMenu.MENU_SECTIONS) refuses unknown items anywhere else.
     */
    mountSortMenuItem() {
      const item = document.createXULElement("menuitem");
      item.id = "aequera-context-sort-tabs";
      item.setAttribute("label", "Sort Tabs by Site");
      item.setAttribute("key", SORT_KEY_ID);
      item.addEventListener("command", () => this.sortBySite());
      const separator = document.createXULElement("menuseparator");
      separator.id = "aequera-context-sort-separator";
      const menu = document.getElementById("tabContextMenu");
      if (menu) {
        menu.append(separator, item);
      } else {
        console.error("aequera-workspaces: tabContextMenu missing; sort menu item not added");
      }
    },

    handleEvent(event) {
      const tab = event.target;
      switch (event.type) {
        case "TabOpen":
          this.ensureMember(tab);
          this.render();
          break;
        case "TabSelect": {
          if (tab.pinned) {
            break;
          }
          const owner = this.workspaceOf(tab);
          // Reaching a tab of another workspace (tab search, all-tabs menu,
          // extension) switches to that workspace instead of stranding it.
          if (owner !== this.state.active) {
            this.switchTo(owner);
          }
          this.lastSelected.set(owner, new WeakRef(tab));
          break;
        }
        case "TabUnpinned":
          // A tab leaving the global pinned set joins the active workspace.
          SessionStore.setCustomTabValue(tab, TAB_KEY, this.state.active);
          this.render();
          break;
        case "TabClose":
        case "TabPinned":
          this.render();
          break;
        case "SSWindowRestored":
          this.reload();
          this.render();
          break;
        case "unload":
          this.unloaded = true;
          if (this.unloadTimer) {
            clearTimeout(this.unloadTimer);
            this.unloadTimer = 0;
          }
          gBrowser.tabContainer.removeEventListener("TabOpen", this);
          gBrowser.tabContainer.removeEventListener("TabSelect", this);
          gBrowser.tabContainer.removeEventListener("TabClose", this);
          gBrowser.tabContainer.removeEventListener("TabPinned", this);
          gBrowser.tabContainer.removeEventListener("TabUnpinned", this);
          window.removeEventListener("SSWindowRestored", this);
          break;
      }
    },

    mountDock() {
      const main = document.querySelector("sidebar-main");
      if (!main) {
        console.error("aequera-workspaces: sidebar-main missing; dock not mounted");
        return;
      }
      const dock = document.createElementNS(HTML_NS, "div");
      dock.id = "aequera-workspace-dock";
      // Same slot as the tab list, after it: the dock sits under the tabs.
      dock.slot = "tabstrip";
      const list = document.createElementNS(HTML_NS, "div");
      list.id = "aequera-workspace-list";
      list.setAttribute("role", "tablist");
      list.setAttribute("aria-label", "Workspaces");
      list.setAttribute("aria-orientation", "vertical");
      list.addEventListener("keydown", event => this.onListKeyDown(event));
      dock.addEventListener("click", event => {
        const button = event.target.closest("button");
        if (button?.dataset.ws) {
          this.switchTo(button.dataset.ws);
        } else if (button?.dataset.action === "new-workspace") {
          this.newWorkspace();
        }
      });
      // Middle-click closes a workspace, as it closes a tab.
      dock.addEventListener("auxclick", event => {
        const button = event.target.closest("button");
        if (event.button == 1 && button?.dataset.ws) {
          this.closeWorkspace(button.dataset.ws).catch(error => {
            console.error("aequera-workspaces: close failed", error);
          });
        }
      });
      const add = this.createButton("aequera-ws-name");
      add.classList.add("aequera-ws-new");
      add.dataset.action = "new-workspace";
      add.setAttribute("aria-label", "New workspace");
      add.title = "New workspace";
      add.querySelector(".aequera-ws-dot").textContent = "+";
      add.querySelector(".aequera-ws-name").textContent = "New workspace";
      dock.append(list, add);
      main.append(dock);
      this.dock = dock;
      this.list = list;
      this.newButton = add;
    },

    /**
     * Up, Down, Home and End move focus between workspaces: the list is one
     * Tab stop, however many there are. Enter and Space press the button.
     */
    onListKeyDown(event) {
      const row = event.target.closest("button");
      if (!row || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) {
        return;
      }
      const target = {
        ArrowUp: row.previousElementSibling,
        ArrowDown: row.nextElementSibling,
        Home: this.list.firstElementChild,
        End: this.list.lastElementChild,
      }[event.key];
      if (target === undefined) {
        return;
      }
      event.preventDefault();
      target?.focus({ focusVisible: true });
    },

    /** Scroll fades: an edge fades while a row is cut off past it. */
    observeEdges() {
      const rows = [this.list.firstElementChild, this.list.lastElementChild];
      if (rows.every((row, i) => row === this.edgeRows[i])) {
        return;
      }
      this.edges ??= new IntersectionObserver(
        entries => {
          for (const { target, intersectionRatio } of entries) {
            const cut = intersectionRatio < 0.99;
            if (target === this.edgeRows[0]) {
              this.list.toggleAttribute("fade-start", cut);
            }
            if (target === this.edgeRows[1]) {
              this.list.toggleAttribute("fade-end", cut);
            }
          }
        },
        { root: this.list, threshold: 0.99 }
      );
      this.edges.disconnect();
      this.edgeRows = rows;
      for (const row of new Set(rows)) {
        this.edges.observe(row);
      }
    },

    /** Scroll the active workspace's row into view when it changes. */
    revealActive() {
      const { active } = this.state;
      if (active === this.revealed) {
        return;
      }
      this.revealed = active;
      const list = this.list;
      window
        .promiseDocumentFlushed(() => {
          const row = this.buttons.get(this.state.active);
          if (!row) {
            return null;
          }
          // Past the list's own ends, scrollTop clamps.
          const above = row.offsetTop - EDGE_CLEARANCE_PX - list.scrollTop;
          const below = above + row.offsetHeight + 2 * EDGE_CLEARANCE_PX - list.clientHeight;
          return above < 0 || below > 0 ? list.scrollTop + (above < 0 ? above : below) : null;
        })
        .then(top => {
          if (top !== null) {
            list.scrollTop = top;
          }
        })
        .catch(() => {
          // The window closed before the flush.
        });
    },

    /** A dock row: dot, then text spans of the given classes. */
    createButton(...textClasses) {
      const button = document.createElementNS(HTML_NS, "button");
      button.className = "aequera-ws";
      const dot = document.createElementNS(HTML_NS, "span");
      dot.className = "aequera-ws-dot";
      button.append(dot);
      for (const className of textClasses) {
        const span = document.createElementNS(HTML_NS, "span");
        span.className = className;
        button.append(span);
      }
      return button;
    },

    buttonFor(workspace) {
      let button = this.buttons.get(workspace.id);
      if (!button) {
        button = this.createButton("aequera-ws-name", "aequera-ws-count");
        button.dataset.ws = workspace.id;
        button.setAttribute("role", "tab");
        this.buttons.set(workspace.id, button);
      }
      return button;
    },

    /**
     * Bring the dock in line with the state. Buttons are updated in place and
     * only moved when out of order, never re-created: a focused button (a
     * keyboard switch) keeps focus.
     */
    render() {
      if (!this.dock) {
        return;
      }
      const counts = new Map(this.state.workspaces.map(w => [w.id, 0]));
      for (const tab of gBrowser.tabs) {
        if (!tab.pinned && !tab.closing) {
          const id = this.workspaceOf(tab);
          counts.set(id, counts.get(id) + 1);
        }
      }
      const ids = new Set(this.state.workspaces.map(w => w.id));
      for (const [id, button] of this.buttons) {
        if (!ids.has(id)) {
          button.remove();
          this.buttons.delete(id);
        }
      }
      const setText = (node, text) => {
        if (node.textContent !== text) {
          node.textContent = text;
        }
      };
      const rows = this.state.workspaces.map(w => {
        const button = this.buttonFor(w);
        const count = counts.get(w.id);
        button.setAttribute("aria-selected", String(w.id === this.state.active));
        button.tabIndex = w.id === this.state.active ? 0 : -1;
        button.setAttribute("aria-label", `${w.name}, ${count} ${count === 1 ? "tab" : "tabs"}`);
        const shortcut = this.digitShortcuts.get(digitForWorkspace(this.state, w.id));
        button.title = shortcut ? `${w.name} (${shortcut.label})` : w.name;
        if (shortcut) {
          button.setAttribute("aria-keyshortcuts", shortcut.aria);
        } else {
          button.removeAttribute("aria-keyshortcuts");
        }
        setText(button.querySelector(".aequera-ws-name"), w.name);
        setText(button.querySelector(".aequera-ws-count"), String(count));
        return button;
      });
      rows.forEach((node, index) => {
        if (this.list.children[index] !== node) {
          this.list.insertBefore(node, this.list.children[index] ?? null);
        }
      });
      this.placeActive();
      this.observeEdges();
      this.revealActive();
    },

    /**
     * Tell the dock's CSS which row is active: it draws the accent circle and
     * the highlight there, and they travel when the row changes, the circle
     * stretching the way it is going (moving="up"|"down"). Rows are uniform,
     * so an index is all it needs; nothing is measured.
     */
    placeActive() {
      const { workspaces, active } = this.state;
      const { style } = this.list;
      const from = Number(style.getPropertyValue("--aequera-ws-index"));
      const index = workspaces.findIndex(w => w.id === active);
      if (index !== from) {
        this.list.setAttribute("moving", index < from ? "up" : "down");
      }
      style.setProperty("--aequera-ws-index", index);
      style.setProperty("--aequera-ws-count", workspaces.length);
    },
  };

  controller.ready = controller.init().catch(error => {
    console.error("aequera-workspaces: init failed", error);
  });
  return controller;
})();
