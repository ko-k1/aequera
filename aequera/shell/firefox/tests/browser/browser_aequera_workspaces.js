/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

// Aequera workspaces in a real browser window: controller + dock
// (aequera/shell/firefox/workspaces). Model logic has node unit tests.

ChromeUtils.defineESModuleGetters(this, {
  TabStateFlusher: "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs",
});

const WINDOW_KEY = "aequera-workspaces";
const TAB_KEY = "aequera-workspace";
const SOURCE = "aequera-workspaces";

const ws = () => window.AequeraWorkspaces;
const memberOf = tab => SessionStore.getCustomTabValue(tab, TAB_KEY);
const dockButtons = () => [...document.querySelectorAll("#aequera-workspace-dock button[data-ws]")];

// Membership is assigned synchronously on TabOpen, so no load wait is needed
// (a new tab's initial about:blank never fires a load to wait for).
async function openTab(url = "about:blank") {
  return BrowserTestUtils.addTab(gBrowser, url);
}

/** Back to one workspace holding every tab, all visible. */
async function resetWorkspaces() {
  // Show everything and select the first tab before removing the rest, so
  // no removal is ever a "last visible tab" close. Removal is synchronous:
  // an un-awaited async close leaves tabs that leak into the next task.
  for (const tab of gBrowser.tabs) {
    gBrowser.showTab(tab);
  }
  gBrowser.selectedTab = gBrowser.tabs[0];
  for (const tab of gBrowser.tabs.slice(1)) {
    gBrowser.removeTab(tab, { animate: false, skipPermitUnload: true });
  }
  const first = gBrowser.tabs[0];
  if (first.pinned) {
    gBrowser.unpinTab(first);
  }
  gBrowser.showTab(first);
  SessionStore.deleteCustomWindowValue(window, WINDOW_KEY);
  SessionStore.deleteCustomTabValue(first, TAB_KEY);
  ws().reload();
  ws().render();
}

add_setup(async () => {
  await ws().ready;
  ok(document.getElementById("aequera-workspace-dock"), "dock is mounted");
  await resetWorkspaces();
  registerCleanupFunction(resetWorkspaces);
});

add_task(async function test_new_tabs_join_the_active_workspace() {
  const tab = await openTab();
  is(memberOf(tab), ws().state.active, "new tab belongs to the active workspace");
  BrowserTestUtils.removeTab(tab);
});

add_task(async function test_switch_hides_other_tabs_and_restores_selection() {
  const home = ws().state.active;
  const homeTab = gBrowser.selectedTab;

  ws().newWorkspace();
  const work = ws().state.active;
  isnot(work, home, "new workspace is active");
  const workTab = gBrowser.selectedTab;
  is(memberOf(workTab), work, "switching to an empty workspace opened a tab in it");
  ok(homeTab.hidden, "the previous workspace's tab is hidden");
  is(SessionStore.getCustomTabValue(homeTab, "hiddenBy"), SOURCE, "hidden by workspaces");

  ws().switchTo(home);
  is(gBrowser.selectedTab, homeTab, "switching back selects the home tab");
  ok(!homeTab.hidden, "home tab visible again");
  ok(workTab.hidden, "work tab hidden");

  ws().switchTo(work);
  is(gBrowser.selectedTab, workTab, "last selected tab of the workspace is restored");
  await resetWorkspaces();
});

add_task(async function test_inactive_workspace_tabs_unload_and_restore() {
  await SpecialPowers.pushPrefEnv({ set: [["aequera.workspaces.unloadAfterMs", 0]] });
  const home = ws().state.active;
  ws().newWorkspace();
  const work = ws().state.active;
  const workTab = gBrowser.selectedTab;
  BrowserTestUtils.startLoadingURIString(workTab.linkedBrowser, "data:text/html,<p>work page</p>");
  await BrowserTestUtils.browserLoaded(workTab.linkedBrowser);

  ws().switchTo(home);
  ok(workTab.hidden, "the work tab is parked");
  is(await ws().unloadInactiveWorkspaceTabs(), 1, "the parked tab is discarded");
  ok(workTab.hasAttribute("pending"), "it is now a lazy tab");
  ok(!workTab.linkedPanel, "its content browser is gone");

  ws().switchTo(work);
  is(gBrowser.selectedTab, workTab, "switching back selects the parked tab");
  await TestUtils.waitForCondition(() => !workTab.hasAttribute("pending"), "switching back reloads it");
  ok(workTab.linkedPanel, "with a live content browser");
  await SpecialPowers.popPrefEnv();
  await resetWorkspaces();
});

add_task(async function test_unload_runs_after_the_configured_delay() {
  await SpecialPowers.pushPrefEnv({ set: [["aequera.workspaces.unloadAfterMs", 50]] });
  const home = ws().state.active;
  ws().newWorkspace();
  const work = ws().state.active;
  const workTab = gBrowser.selectedTab;
  BrowserTestUtils.startLoadingURIString(workTab.linkedBrowser, "data:text/html,<p>later</p>");
  await BrowserTestUtils.browserLoaded(workTab.linkedBrowser);

  ws().switchTo(home);
  ok(!workTab.hasAttribute("pending"), "not discarded at once");
  await TestUtils.waitForCondition(() => workTab.hasAttribute("pending"), "discarded after the delay");
  ws().switchTo(work);
  await TestUtils.waitForCondition(() => !workTab.hasAttribute("pending"), "and restored on return");
  await SpecialPowers.popPrefEnv();
  await resetWorkspaces();
});

add_task(async function test_unload_clock_is_per_tab_across_other_switches() {
  const delay = 1000;
  await SpecialPowers.pushPrefEnv({ set: [["aequera.workspaces.unloadAfterMs", delay]] });
  const home = ws().state.active;
  ws().newWorkspace();
  const work = ws().state.active;
  const workTab = gBrowser.selectedTab;
  BrowserTestUtils.startLoadingURIString(workTab.linkedBrowser, "data:text/html,<p>parked</p>");
  await BrowserTestUtils.browserLoaded(workTab.linkedBrowser);

  ws().newWorkspace();
  // `workTab` is parked by this switch; its clock starts here, not before.
  const parkedAt = Date.now();
  const otherTab = gBrowser.selectedTab;
  BrowserTestUtils.startLoadingURIString(otherTab.linkedBrowser, "data:text/html,<p>elsewhere</p>");
  await BrowserTestUtils.browserLoaded(otherTab.linkedBrowser);

  // Leave most of the delay, then switch again. That switch must not restart
  // the parked tab's clock.
  await new Promise(resolve => setTimeout(resolve, Math.round(delay * 0.75)));
  ws().switchTo(home);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, parkedAt + delay + 400 - Date.now())));
  ok(workTab.hasAttribute("pending"), "the tab unloaded at its original deadline");

  ws().switchTo(work);
  await TestUtils.waitForCondition(() => !workTab.hasAttribute("pending"), "switching back reloads it");
  await SpecialPowers.popPrefEnv();
  await resetWorkspaces();
});

add_task(async function test_unload_protects_tabs_a_user_or_page_keeps() {
  await SpecialPowers.pushPrefEnv({ set: [["aequera.workspaces.unloadAfterMs", 0]] });
  const home = ws().state.active;
  ws().newWorkspace();
  const tabs = [];
  for (const protect of ["soundplaying", "pictureinpicture", "undiscardable"]) {
    const tab = await openTab("data:text/html,<p>protected</p>");
    if (protect == "undiscardable") {
      tab.undiscardable = true;
    } else {
      tab.toggleAttribute(protect, true);
    }
    tabs.push([tab, protect]);
  }
  const pinned = await openTab("data:text/html,<p>pinned</p>");
  gBrowser.pinTab(pinned);

  ws().switchTo(home);
  is(await ws().unloadInactiveWorkspaceTabs(), 1, "only the workspace's unprotected tab is discarded");
  for (const [tab, why] of tabs) {
    ok(!tab.hasAttribute("pending"), `${why} tab stays loaded`);
  }

  for (const [tab, protect] of tabs) {
    if (protect == "undiscardable") {
      tab.undiscardable = false;
    } else {
      tab.toggleAttribute(protect, false);
    }
  }
  is(await ws().unloadInactiveWorkspaceTabs(), 3, "they unload once the protection is gone");
  ok(!pinned.hasAttribute("pending"), "pinned tabs are never discarded");
  await SpecialPowers.popPrefEnv();
  await resetWorkspaces();
});

add_task(async function test_extension_hidden_and_pinned_tabs_are_untouched() {
  const home = ws().state.active;
  const pinned = await openTab();
  gBrowser.pinTab(pinned);
  const extHidden = await openTab();
  gBrowser.hideTab(extHidden, "extension@example");

  ws().newWorkspace();
  ok(!pinned.hidden, "pinned tabs are global: visible in every workspace");
  ws().switchTo(home);
  ok(extHidden.hidden, "a tab hidden by an extension stays hidden after switching back");
  is(SessionStore.getCustomTabValue(extHidden, "hiddenBy"), "extension@example", "its owner is unchanged");
  await resetWorkspaces();
});

add_task(async function test_selecting_another_workspaces_tab_switches_workspace() {
  const home = ws().state.active;
  const homeTab = gBrowser.selectedTab;
  ws().newWorkspace();
  const work = ws().state.active;

  // Firefox's own paths to a hidden tab (switch-to-tab, all-tabs menu) show
  // it first and then select it; selecting a hidden tab directly is refused.
  gBrowser.showTab(homeTab);
  gBrowser.selectedTab = homeTab;
  is(ws().state.active, home, "reaching a home tab switched back to home");
  ok(!homeTab.hidden, "and it is visible");
  ok(gBrowser.tabs.filter(t => memberOf(t) === work).every(t => t.hidden), "work tabs hidden");
  await resetWorkspaces();
});

add_task(async function test_dock_renders_and_clicking_switches() {
  ws().newWorkspace();
  const [homeButton, workButton] = dockButtons();
  is(dockButtons().length, 2, "one dock button per workspace");
  is(workButton.getAttribute("aria-selected"), "true", "active workspace is marked selected");
  homeButton.click();
  is(ws().state.active, homeButton.dataset.ws, "clicking a dot switches workspace");
  is(dockButtons()[0], homeButton, "the dock updates its buttons in place");
  is(homeButton.getAttribute("aria-selected"), "true", "dock follows the switch");
  document.querySelector('#aequera-workspace-dock [data-action="new-workspace"]').click();
  is(dockButtons().length, 3, "the + button adds a workspace");
  await resetWorkspaces();
});

add_task(async function test_dock_updates_keep_keyboard_focus() {
  ws().newWorkspace();
  const [homeButton, workButton] = dockButtons();
  homeButton.focus();
  // A background tab joins the active workspace, which updates the dock.
  const tab = BrowserTestUtils.addTab(gBrowser, "about:blank");
  is(workButton.querySelector(".aequera-ws-count").textContent, "2", "the dock updated its counts");
  is(document.activeElement, homeButton, "a dock update keeps keyboard focus on the focused button");
  BrowserTestUtils.removeTab(tab);
  gBrowser.selectedBrowser.focus();
  await resetWorkspaces();
});

add_task(async function test_state_persists_in_session_store() {
  ws().newWorkspace();
  const saved = JSON.parse(SessionStore.getCustomWindowValue(window, WINDOW_KEY));
  is(saved.workspaces.length, 2, "workspaces saved as a window value");
  is(saved.active, ws().state.active, "active workspace saved");
  is(memberOf(gBrowser.selectedTab), saved.active, "membership saved as a tab value");
  await resetWorkspaces();
});

add_task(async function test_corrupt_state_recovers() {
  SessionStore.setCustomWindowValue(window, WINDOW_KEY, "{not json");
  ws().reload();
  is(ws().state.workspaces.length, 1, "corrupt state recovers to one workspace");
  ok(gBrowser.tabs.every(t => !t.hidden), "every tab reachable after recovery");
  await resetWorkspaces();
});

add_task(async function test_closing_a_workspaces_last_tab_keeps_the_window() {
  await SpecialPowers.pushPrefEnv({ set: [["browser.tabs.closeWindowWithLastTab", true]] });
  const homeTab = gBrowser.selectedTab;
  ws().newWorkspace();
  const work = ws().state.active;
  const workTab = gBrowser.selectedTab;
  ok(homeTab.hidden, "home tab is parked");

  gBrowser.removeTab(workTab, { animate: false, skipPermitUnload: true });
  ok(!window.closed, "the window stays open");
  ok(gBrowser.tabs.includes(homeTab), "the other workspace's tab survives");
  is(ws().state.active, work, "still in the same workspace");
  is(memberOf(gBrowser.selectedTab), work, "a fresh tab replaced the closed one in this workspace");
  ok(!gBrowser.selectedTab.hidden, "and it is visible");

  await SpecialPowers.popPrefEnv();
  await resetWorkspaces();
});

add_task(async function test_dock_names_show_when_widened_and_dots_never_move() {
  ws().newWorkspace();
  const ROOT = document.documentElement;
  const container = document.getElementById("sidebar-container");
  const firstButton = () => dockButtons()[0];
  const dotLeft = () => firstButton().querySelector(".aequera-ws-dot").getBoundingClientRect().left;
  const nameOpacity = () => Number(getComputedStyle(firstButton().querySelector(".aequera-ws-name")).opacity);

  await SpecialPowers.pushPrefEnv({
    set: [
      ["aequera.hover.openDelayMs", 0],
      ["aequera.hover.closeDelayMs", 0],
    ],
  });
  window.windowUtils.disableNonTestMouseEvents(true);
  // The new workspace's new tab focuses the address bar, which widens the
  // rail (prototype unified search); start from the page instead.
  gBrowser.selectedBrowser.focus();
  EventUtils.synthesizeMouseAtCenter(document.getElementById("tabbrowser-tabbox"), { type: "mousemove" });
  await TestUtils.waitForCondition(
    () => !ROOT.hasAttribute("aequera-rail-content-expanded"),
    "starts collapsed"
  );
  // Names fade out after the collapse; wait for the fade to finish.
  await TestUtils.waitForCondition(() => nameOpacity() == 0, "collapsed: names are not shown");
  const collapsedDot = dotLeft();

  // Widen by hovering, as a user does (not the pinned pref).
  EventUtils.synthesizeMouse(container, 5, 60, { type: "mousemove" });
  await TestUtils.waitForCondition(
    () => ROOT.hasAttribute("aequera-rail-content-expanded"),
    "hover widens the rail"
  );
  Assert.less(nameOpacity(), 1, "names fade in rather than appear at once");
  await TestUtils.waitForCondition(() => nameOpacity() == 1, "names fully shown when widened");
  const name = firstButton().querySelector(".aequera-ws-name");
  is(name.textContent, ws().state.workspaces[0].name, "the row shows the workspace name");
  Assert.greater(name.getBoundingClientRect().width, 40, "with room to read it");
  Assert.less(Math.abs(dotLeft() - collapsedDot), 0.5, "the dot did not move");

  EventUtils.synthesizeMouseAtCenter(document.getElementById("tabbrowser-tabbox"), { type: "mousemove" });
  await TestUtils.waitForCondition(
    () => !ROOT.hasAttribute("aequera-rail-content-expanded"),
    "collapses"
  );
  window.windowUtils.disableNonTestMouseEvents(false);
  await SpecialPowers.popPrefEnv();
  await resetWorkspaces();
});

// Sort Tabs by Site (workspaces/site-sort-model.js has the node tests). Lazy
// tabs: their address comes from session data, so no network is needed.
const SORT_OVER_PREF = "aequera.tabs.sortBySite.over";
// The address each test tab was opened with: a selected lazy tab starts
// loading and reports about:blank until the load commits.
const urlOf = new WeakMap();
/** The visible tabs of the last lazyTabs() call, in order. */
const visibleUrls = () => gBrowser.tabs.filter(t => !t.hidden && urlOf.has(t)).map(t => urlOf.get(t));
const workspaceNamed = name => ws().state.workspaces.find(w => w.name === name);
/** Opens a test's tabs; tabs left from earlier tests (the window's first
 *  tab after resetWorkspaces) are no longer listed by visibleUrls. */
const lazyTabs = urls => {
  for (const tab of gBrowser.tabs) {
    urlOf.delete(tab);
  }
  return urls.map(url => {
    const tab = gBrowser.addTab(url, {
      createLazyBrowser: true,
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
    urlOf.set(tab, url);
    return tab;
  });
};
const exampleCom = count => Array.from({ length: count }, (_, i) => `https://test1.example.com/p${i}`);

add_task(async function test_shortcut_sorts_by_site_and_moves_busy_sites() {
  const home = ws().state.active;
  const first = gBrowser.tabs[0];
  lazyTabs([
    "about:robots",
    "https://example.org/b",
    ...exampleCom(4),
    "https://example.net/a",
    "https://www.example.com/x",
    ...exampleCom(8).slice(4),
    "https://example.org/a",
  ]);

  EventUtils.synthesizeKey("s", { accelKey: true, altKey: true });

  is(ws().state.active, home, "the workspace stays active");
  Assert.deepEqual(
    visibleUrls(),
    ["https://example.net/a", "https://example.org/a", "https://example.org/b", "about:robots"],
    "sorted by site, then host, then address; the non-web page last"
  );
  const site = workspaceNamed("example.com");
  ok(site, "9 example.com tabs (more than 7) got a workspace named after the site");
  const moved = gBrowser.tabs.filter(t => memberOf(t) == site.id);
  is(moved.length, 9, "all of them, subdomains included");
  ok(
    moved.every(t => t.hidden && SessionStore.getCustomTabValue(t, "hiddenBy") == SOURCE),
    "parked like any other workspace's tabs"
  );
  is(gBrowser.selectedTab, first, "the selected tab did not move");
  const button = document.querySelector(`#aequera-workspace-dock button[data-ws="${site.id}"]`);
  is(button?.querySelector(".aequera-ws-count").textContent, "9", "the dock shows where they went");

  ws().switchTo(site.id);
  Assert.deepEqual(
    visibleUrls(),
    ["https://www.example.com/x", ...exampleCom(8)],
    "the site's workspace holds them, sorted"
  );
  ws().switchTo(home);

  const before = [...gBrowser.tabs];
  const count = ws().state.workspaces.length;
  ws().sortBySite();
  Assert.deepEqual([...gBrowser.tabs], before, "sorting a sorted workspace moves nothing");
  is(ws().state.workspaces.length, count, "and creates no workspace");
  await resetWorkspaces();
});

add_task(async function test_context_menu_sort_reuses_a_workspace_and_moves_the_selected_tab() {
  const home = ws().state.active;
  const { state, workspace } = AequeraWorkspaceModel.createWorkspace(ws().state, "example.org");
  ws().state = state;
  ws().save();
  ws().render();
  const [net, ...org] = lazyTabs([
    "https://example.net/",
    ...Array.from({ length: 8 }, (_, i) => `https://example.org/${i}`),
  ]);
  gBrowser.selectedTab = net;
  gBrowser.selectedTab = org[5];

  const menu = document.getElementById("tabContextMenu");
  const item = document.getElementById("aequera-context-sort-tabs");
  is(item.parentNode, menu, "the item is in Firefox's tab context menu");
  is(item.getAttribute("key"), "aequera-key-sort-tabs", "and shows its shortcut");
  // MenuSectionLayout throws on an item it does not place, except in a
  // menu's open (trailing) section. Each structure arranges a detached copy:
  // reordering the real menu would move Firefox's share item away from where
  // SharingUtils looks for it, so the next popup would add a second one.
  for (const [name, layout] of Object.entries(TabContextMenu.MENU_SECTIONS)) {
    const copy = menu.cloneNode(true);
    new TabContextMenu.MenuSectionLayout(layout, {
      dynamicItemSelectors: TabContextMenu.DYNAMIC_MENU_ITEM_SELECTORS,
    }).arrange(copy);
    is(copy.lastElementChild.id, item.id, `Firefox's ${name} menu structure accepts it and keeps it last`);
  }
  const shown = BrowserTestUtils.waitForPopupEvent(menu, "shown");
  EventUtils.synthesizeMouseAtCenter(window.AequeraTabs.rows.get(net), { type: "contextmenu", button: 2 });
  await shown;
  ok(BrowserTestUtils.isVisible(item), "the item is shown");
  const hidden = BrowserTestUtils.waitForPopupEvent(menu, "hidden");
  menu.activateItem(item);
  await hidden;

  is(ws().state.workspaces.length, 2, "the existing example.org workspace was reused");
  ok(
    org.every(t => memberOf(t) == workspace.id && t.hidden),
    "the 8 example.org tabs moved there"
  );
  is(ws().state.active, home, "the workspace stays active");
  is(gBrowser.selectedTab, net, "the most recently used staying tab is selected");
  ws().switchTo(workspace.id);
  is(gBrowser.selectedTab, org[5], "the site's workspace opens on the tab that was in use");
  await resetWorkspaces();
});

add_task(async function test_sort_knows_tabs_that_are_still_loading() {
  await SpecialPowers.pushPrefEnv({ set: [[SORT_OVER_PREF, 1]] });
  const home = ws().state.active;

  // Restoring: no longer pending, and still about:blank.
  const org = lazyTabs(["https://example.org/1", "https://example.org/2"]);
  gBrowser.selectedTab = org[0];
  ok(!org[0].hasAttribute("pending"), "the selected tab started loading");
  is(org[0].linkedBrowser.currentURI.spec, "about:blank", "and has no address yet");
  ws().sortBySite();
  const orgSite = workspaceNamed("example.org");
  ok(orgSite && org.every(t => memberOf(t) == orgSite.id), "it moves with its site");

  // Opening: a server that takes the connection and never answers.
  const server = Cc["@mozilla.org/network/server-socket;1"].createInstance(Ci.nsIServerSocket);
  server.init(-1, true, -1);
  const slow = ["a", "b"].map(path =>
    gBrowser.addTab(`http://127.0.0.1:${server.port}/${path}`, {
      inBackground: true,
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    })
  );
  const typed = gBrowser.addTab("about:blank", {
    inBackground: true,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  typed.linkedBrowser.userTypedValue = `http://127.0.0.1:${server.port}/not-entered`;
  await TestUtils.waitForCondition(() => slow.every(t => t.hasAttribute("busy")), "both pages are loading");
  ok(
    slow.every(t => t.linkedBrowser.currentURI.spec == "about:blank"),
    "neither has an address yet"
  );
  ws().sortBySite();
  const slowSite = workspaceNamed("127.0.0.1");
  ok(slowSite && slow.every(t => memberOf(t) == slowSite.id), "they move to their site's workspace");
  is(memberOf(typed), home, "an address typed but not entered does not count");

  await resetWorkspaces();
  server.close();
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_sort_threshold_pref() {
  await SpecialPowers.pushPrefEnv({ set: [[SORT_OVER_PREF, 0]] });
  lazyTabs([...exampleCom(12), "https://example.org/"]);
  ws().sortBySite();
  is(ws().state.workspaces.length, 1, "0 sorts without moving");
  is(visibleUrls()[0], "https://test1.example.com/p0", "but still sorts");

  await SpecialPowers.pushPrefEnv({ set: [[SORT_OVER_PREF, 12]] });
  ws().sortBySite();
  is(ws().state.workspaces.length, 1, "12 tabs are not more than 12");
  await SpecialPowers.pushPrefEnv({ set: [[SORT_OVER_PREF, 11]] });
  ws().sortBySite();
  ok(workspaceNamed("example.com"), "but more than 11");
  await SpecialPowers.popPrefEnv();
  await SpecialPowers.popPrefEnv();
  await SpecialPowers.popPrefEnv();
  await resetWorkspaces();
});

add_task(async function test_grouped_tabs_keep_their_place() {
  const [grouped] = lazyTabs(["https://example.org/z", "https://example.net/", "https://example.org/a"]);
  const group = gBrowser.addTabGroup([grouped], { insertBefore: grouped });
  ws().sortBySite();
  is(grouped.group, group, "a grouped tab stays in its group");
  Assert.deepEqual(
    visibleUrls(),
    ["https://example.net/", "https://example.org/a", "https://example.org/z"],
    "the ungrouped tabs are sorted; the group follows them"
  );
  group.ungroupTabs();
  await resetWorkspaces();
});

add_task(async function test_sort_cost_with_many_tabs() {
  // 150 tabs on 30 sites (5 each, so none moves), interleaved.
  const urls = Array.from({ length: 150 }, (_, i) => `https://site${i % 30}.example/page${i}`);
  lazyTabs(urls.reverse());
  const start = ChromeUtils.now();
  ws().sortBySite();
  info(`sortBySite: 150 tabs in ${(ChromeUtils.now() - start).toFixed(1)} ms`);
  const sites = visibleUrls().map(url => ws().siteOf(Services.io.newURI(url)));
  is(new Set(sites).size, 30, "30 sites");
  ok(
    sites.every((site, i) => i == 0 || sites[i - 1] <= site),
    "150 tabs end up in site order"
  );
  await resetWorkspaces();
});

// Digit shortcuts and closing a workspace (the model's digit and close rules
// have node tests).
const DIGIT_MODIFIERS = AppConstants.platform == "win" ? { altKey: true } : { ctrlKey: true };
const dockButtonFor = id => document.querySelector(`#aequera-workspace-dock button[data-ws="${id}"]`);
/**
 * Three workspaces: Personal (with the window's first tab), Work, Play.
 * Starts from one workspace, so an earlier task that failed midway does not
 * fail this one too.
 */
async function threeWorkspaces() {
  await resetWorkspaces();
  for (const name of ["Work", "Play"]) {
    const { state } = AequeraWorkspaceModel.createWorkspace(ws().state, name);
    ws().state = state;
  }
  ws().save();
  ws().render();
  return ws().state.workspaces.map(w => w.id);
}

/**
 * A key pressed with focus in chrome: shortcuts run at once. (From web
 * content they run once the content process hands the key back.)
 */
function pressInChrome(key, modifiers) {
  document.querySelector("#aequera-workspace-dock button").focus();
  EventUtils.synthesizeKey(key, modifiers);
}

add_task(async function test_digit_shortcuts_switch_workspaces() {
  const [personal, work, play] = await threeWorkspaces();
  pressInChrome("2", DIGIT_MODIFIERS);
  is(ws().state.active, work, "digit 2: the second workspace");
  pressInChrome("9", DIGIT_MODIFIERS);
  is(ws().state.active, play, "digit 9: the last workspace");
  pressInChrome("1", DIGIT_MODIFIERS);
  is(ws().state.active, personal, "digit 1: the first workspace");
  pressInChrome("5", DIGIT_MODIFIERS);
  is(ws().state.active, personal, "no 5th workspace: nothing happens");

  // From a web page, as when reading one.
  const browser = gBrowser.selectedBrowser;
  BrowserTestUtils.startLoadingURIString(browser, "data:text/html,<p>page</p>");
  await BrowserTestUtils.browserLoaded(browser);
  browser.focus();
  EventUtils.synthesizeKey("2", DIGIT_MODIFIERS);
  await TestUtils.waitForCondition(() => ws().state.active == work, "works with focus in a web page");

  const label = ShortcutUtils.prettifyShortcut(document.getElementById("aequera-key-workspace-2"));
  is(dockButtonFor(work).title, `Work (${label})`, "the dock row names its shortcut");
  is(
    dockButtonFor(work).getAttribute("aria-keyshortcuts"),
    `${AppConstants.platform == "win" ? "Alt" : "Control"}+2`,
    "and exposes it to assistive technology"
  );

  if (AppConstants.platform == "linux") {
    // Firefox's own tab digits (Alt+1..9 on Linux) keep working.
    gBrowser.selectedTab = await openTab();
    isnot(gBrowser.selectedTab, gBrowser.visibleTabs[0], "a later tab is selected");
    pressInChrome("1", { altKey: true });
    is(gBrowser.selectedTab, gBrowser.visibleTabs[0], "Alt+1 still selects the first tab");
  }
  await resetWorkspaces();
});

/**
 * Waits for the close prompt, reads its title, sets "ask again", and accepts
 * or cancels it.
 */
async function answerClosePrompt({ accept, askAgain = true }) {
  const dialogWin = await BrowserTestUtils.promiseAlertDialogOpen();
  const doc = dialogWin.document;
  const title = doc.getElementById("infoTitle").textContent;
  // The dialog records the box on its command event, as a click sends it.
  const checkbox = doc.getElementById("checkbox");
  checkbox.checked = askAgain;
  checkbox.doCommand();
  const dialog = doc.querySelector("dialog");
  if (accept) {
    dialog.acceptDialog();
  } else {
    dialog.cancelDialog();
  }
  return title;
}

add_task(async function test_middle_click_closes_a_workspace_with_one_tab_at_once() {
  const [personal, work] = await threeWorkspaces();
  ws().switchTo(work);
  const workTab = gBrowser.selectedTab;
  BrowserTestUtils.startLoadingURIString(workTab.linkedBrowser, "data:text/html,<title>Work page</title>");
  // This page, not the new tab's own first one, which may still be on its way.
  await BrowserTestUtils.browserLoaded(workTab.linkedBrowser, { wantLoad: url => url.startsWith("data:") });
  // Without a flush, SessionStore may see only the initial about:blank at
  // close and keep the tab only once its final update arrives, which can
  // take longer than the wait below on a loaded machine.
  await TabStateFlusher.flush(workTab.linkedBrowser);
  ws().switchTo(personal);

  EventUtils.synthesizeMouseAtCenter(dockButtonFor(work), { button: 1 });
  await TestUtils.waitForCondition(() => !workspaceNamed("Work"), "the workspace closes without asking");
  ok(!workTab.isConnected, "its tab closed");
  // Membership, not position: other tabs' closed entries settle around it.
  const closedTitles = () => SessionStore.getClosedTabDataForWindow(window).map(t => t.title);
  await TestUtils.waitForCondition(
    () => closedTitles().includes("Work page"),
    "into recently closed tabs"
  ).catch(error => {
    info(`recently closed tabs: ${JSON.stringify(closedTitles())}`);
    throw error;
  });
  is(ws().state.active, personal, "the active workspace stays");
  ok(!dockButtonFor(work), "its dock row is gone");
  await resetWorkspaces();
});

add_task(async function test_closing_a_workspace_with_several_tabs_asks_first() {
  const [personal, work] = await threeWorkspaces();
  ws().switchTo(work);
  const workTabs = [gBrowser.selectedTab, await openTab(), await openTab()];

  let answered = answerClosePrompt({ accept: false });
  EventUtils.synthesizeMouseAtCenter(dockButtonFor(work), { button: 1 });
  is(await answered, "Close “Work” and its 3 tabs?", "the prompt names the workspace and its tabs");
  await TestUtils.waitForTick();
  ok(workspaceNamed("Work"), "cancel keeps the workspace");
  ok(workTabs.every(t => t.isConnected), "and its tabs");
  is(ws().state.active, work, "still active");

  answered = answerClosePrompt({ accept: true });
  EventUtils.synthesizeMouseAtCenter(dockButtonFor(work), { button: 1 });
  await answered;
  await TestUtils.waitForCondition(() => !workspaceNamed("Work"), "accept closes it");
  ok(workTabs.every(t => !t.isConnected), "with its tabs");
  is(ws().state.active, ws().state.workspaces[1].id, "the next workspace (Play) takes over");
  ok(!gBrowser.selectedTab.hidden, "with a visible selected tab");
  ok(Services.prefs.getBoolPref("aequera.workspaces.warnOnClose"), "asking stays on");
  ws().switchTo(personal);
  await resetWorkspaces();
});

add_task(async function test_unchecking_ask_turns_the_prompt_off() {
  const [, work, play] = await threeWorkspaces();
  ws().switchTo(work);
  await openTab();
  ws().switchTo(play);
  await openTab();

  const answered = answerClosePrompt({ accept: true, askAgain: false });
  EventUtils.synthesizeMouseAtCenter(dockButtonFor(work), { button: 1 });
  await answered;
  await TestUtils.waitForCondition(() => !workspaceNamed("Work"), "closed");
  ok(!Services.prefs.getBoolPref("aequera.workspaces.warnOnClose"), "asking is off");

  await ws().closeWorkspace(play);
  ok(!workspaceNamed("Play"), "the next one closes without a prompt");
  Services.prefs.clearUserPref("aequera.workspaces.warnOnClose");
  await resetWorkspaces();
});

add_task(async function test_the_only_workspace_never_closes() {
  await resetWorkspaces();
  const tab = gBrowser.selectedTab;
  const id = ws().state.active;
  EventUtils.synthesizeMouseAtCenter(dockButtonFor(id), { button: 1 });
  await TestUtils.waitForTick();
  is(ws().state.workspaces.length, 1, "it stays");
  ok(tab.isConnected, "with its tab");
  await resetWorkspaces();
});

add_task(async function test_many_workspaces_leave_the_tabs_their_room() {
  await resetWorkspaces();
  const box = node => node.getBoundingClientRect();
  const dock = document.getElementById("aequera-workspace-dock");
  const list = document.getElementById("aequera-workspace-list");
  for (let i = 0; i < 4; i++) {
    ws().state = AequeraWorkspaceModel.createWorkspace(ws().state, `Space ${i}`).state;
  }
  ws().save();
  ws().render();
  is(list.scrollHeight, list.clientHeight, "five workspaces fit without scrolling");

  for (let i = 4; i < 24; i++) {
    ws().state = AequeraWorkspaceModel.createWorkspace(ws().state, `Space ${i}`).state;
  }
  ws().save();
  ws().render();
  const add = document.querySelector('#aequera-workspace-dock [data-action="new-workspace"]');
  Assert.lessOrEqual(box(add).bottom, window.innerHeight, "New workspace stays in the window");
  Assert.less(box(dock).height, window.innerHeight * 0.45, "the dock stays small");
  Assert.greater(list.scrollHeight, list.clientHeight, "the workspaces scroll");

  const ids = ws().state.workspaces.map(w => w.id);
  const shown = id => {
    const row = box(dockButtonFor(id));
    return row.top >= box(list).top - 1 && row.bottom <= box(list).bottom + 1;
  };
  ws().switchTo(ids.at(-1));
  await TestUtils.waitForCondition(() => shown(ids.at(-1)), "the active workspace scrolls into view");
  await TestUtils.waitForCondition(
    () => list.hasAttribute("fade-start") && !list.hasAttribute("fade-end"),
    "at the end: only the start fades"
  );
  ws().switchTo(ids[0]);
  await TestUtils.waitForCondition(() => shown(ids[0]), "and back");
  await resetWorkspaces();
});

add_task(async function test_dock_by_keyboard() {
  const [personal, work, play] = await threeWorkspaces();
  const stops = () => dockButtons().filter(button => button.tabIndex == 0);
  Assert.deepEqual(stops(), [dockButtonFor(personal)], "one Tab stop: the active workspace");
  dockButtonFor(personal).focus();
  EventUtils.synthesizeKey("KEY_ArrowDown");
  is(document.activeElement, dockButtonFor(work), "Down: the next workspace");
  is(ws().state.active, personal, "moving focus switches nothing");
  EventUtils.synthesizeKey("KEY_End");
  is(document.activeElement, dockButtonFor(play), "End: the last one");
  EventUtils.synthesizeKey("KEY_ArrowDown");
  is(document.activeElement, dockButtonFor(play), "the end stays put");
  EventUtils.synthesizeKey("KEY_Home");
  is(document.activeElement, dockButtonFor(personal), "Home: the first one");
  dockButtonFor(work).focus();
  EventUtils.synthesizeKey("KEY_Enter");
  is(ws().state.active, work, "Enter switches");
  Assert.deepEqual(stops(), [dockButtonFor(work)], "and takes the Tab stop along");
  is(dockButtonFor(work).getAttribute("aria-label"), "Work, 1 tab", "one tab, in the singular");
  await resetWorkspaces();
});

add_task(async function test_revealed_rows_clear_the_edge_fade() {
  await resetWorkspaces();
  for (let i = 2; i < 10; i++) {
    ws().state = AequeraWorkspaceModel.createWorkspace(ws().state, `Space ${i}`).state;
  }
  ws().save();
  ws().render();
  const list = document.getElementById("aequera-workspace-list");
  const ids = ws().state.workspaces.map(w => w.id);
  const FADE = 10;
  const clear = id => {
    const row = dockButtonFor(id).getBoundingClientRect();
    const box = list.getBoundingClientRect();
    return row.top >= box.top + FADE && row.bottom <= box.bottom - FADE;
  };
  // Rows with more of the list past them, in both directions.
  ws().switchTo(ids[6]);
  await TestUtils.waitForCondition(() => clear(ids[6]), "the active row, scrolled to going down");
  ws().switchTo(ids[2]);
  await TestUtils.waitForCondition(() => clear(ids[2]), "and going up");
  dockButtonFor(ids[2]).focus();
  for (let i = 0; i < 4; i++) {
    EventUtils.synthesizeKey("KEY_ArrowDown");
  }
  is(document.activeElement, dockButtonFor(ids[6]), "the arrow keys moved focus");
  await TestUtils.waitForCondition(() => clear(ids[6]), "the focused row");
  await resetWorkspaces();
});

add_task(async function test_active_dot_travels_and_highlight_needs_the_widened_rail() {
  const ROOT = document.documentElement;
  const list = document.getElementById("aequera-workspace-list");
  /** The accent circle's top and bottom edges, in the list. */
  const edges = () => {
    const style = getComputedStyle(list, "::after");
    return ["top", "bottom"].map(edge => parseFloat(style.getPropertyValue(`--aequera-ws-dot-${edge}`)));
  };
  const length = () => edges()[1] - edges()[0];
  const highlight = () => Number(getComputedStyle(list, "::before").opacity);
  const moving = () => list.getAnimations({ subtree: true }).filter(a => a.effect.pseudoElement == "::after");
  const restsOn = id => {
    const row = dockButtonFor(id);
    const dot = row.querySelector(".aequera-ws-dot").getBoundingClientRect();
    const top = row.offsetTop + dot.top - row.getBoundingClientRect().top;
    const [from, to] = edges();
    return Math.abs(from - top) < 0.5 && Math.abs(to - top - dot.height) < 0.5;
  };
  await SpecialPowers.pushPrefEnv({
    set: [["aequera.motion.durationMs", 1000], ["aequera.rail.pinned", false]],
  });
  const [personal, work, play] = await threeWorkspaces();
  gBrowser.selectedBrowser.focus();
  EventUtils.synthesizeMouseAtCenter(document.getElementById("tabbrowser-tabbox"), { type: "mousemove" });
  await TestUtils.waitForCondition(() => !ROOT.hasAttribute("aequera-rail-content-expanded"), "collapsed");
  await TestUtils.waitForCondition(() => highlight() == 0, "collapsed: no highlight, the dot says it");
  await TestUtils.waitForCondition(() => !moving().length && restsOn(personal), "on the active row's dot");
  const { width } = getComputedStyle(dockButtonFor(work).querySelector(".aequera-ws-dot"));
  const circle = getComputedStyle(list, "::after");
  is(circle.width, width, "the active circle is as wide as the other dots");
  is(`${length()}px`, width, "and as tall");
  ok(circle.clipPath.endsWith(`round ${parseFloat(width) / 2}px)`), `and round: ${circle.clipPath}`);

  const dotOpacity = id => Number(getComputedStyle(dockButtonFor(id).querySelector(".aequera-ws-dot")).opacity);
  await TestUtils.waitForCondition(() => dotOpacity(personal) == 0, "the gray dot does not show around it");

  ws().switchTo(play);
  is(moving().length, 2, "a switch moves both edges");
  Assert.greater(dotOpacity(play), 0, "the next dot stays until the circle gets there");
  /** The first frame on which the circle is well stretched, as its edges. */
  const stretched = () =>
    new Promise(resolve => {
      const look = () => (length() > 20 ? resolve(edges()) : requestAnimationFrame(look));
      look();
    });
  const down = await stretched();
  const start = dockButtonFor(personal).offsetTop + 7;
  Assert.greater(down[1] - (start + 10), down[0] - start, "going down, its bottom edge is ahead");
  // Back up while it still travels: from where it is, not from either row.
  const before = edges();
  ws().switchTo(personal);
  edges().forEach((edge, i) => Assert.less(Math.abs(edge - before[i]), 12, "a switch during a switch does not jump"));
  await TestUtils.waitForCondition(() => !moving().length && restsOn(personal), "and lands on the last choice, a circle");

  ws().switchTo(play);
  await TestUtils.waitForCondition(() => !moving().length && restsOn(play), "down again");
  ws().switchTo(work);
  const up = await stretched();
  const end = dockButtonFor(play).offsetTop + 7;
  Assert.greater(end - up[0], end + 10 - up[1], "going up, its top edge is ahead");
  await TestUtils.waitForCondition(() => !moving().length && restsOn(work), "a circle again");

  await SpecialPowers.pushPrefEnv({ set: [["aequera.rail.pinned", true]] });
  await TestUtils.waitForCondition(() => highlight() == 1, "widened: the row is highlighted");
  is(getComputedStyle(list, "::before").translate, `0px ${dockButtonFor(work).offsetTop}px`, "the active one");
  await SpecialPowers.popPrefEnv();

  await SpecialPowers.pushPrefEnv({ set: [["ui.prefersReducedMotion", 1]] });
  await TestUtils.waitForCondition(() => matchMedia("(prefers-reduced-motion: reduce)").matches, "reduced motion");
  ws().switchTo(personal);
  is(moving().length, 0, "reduced motion: no travel");
  ok(restsOn(personal), "the circle is there at once");
  await SpecialPowers.popPrefEnv();
  await SpecialPowers.popPrefEnv();
  await resetWorkspaces();
});
