let projectList = [];
const selectedProjectIds = new Set();
let projectBatchRunning = false;
let serverInfo = {};
let storageSort = "size_desc";
let storagePage = 1;
let sidebarMenuClickTimer = null;
let terminal = null;
let terminalSocket = null;
let terminalFitAddon = null;
let terminalConnectionReady = false;
let dependencyStatusTimer = null;
let terminalFontSize = Number(localStorage.getItem("release-lite-terminal-font-size")) || 17;
let terminalColumns = null;
let terminalRows = null;
const TERMINAL_MAX_COLUMNS = 500;
const TERMINAL_MAX_ROWS = 120;
const $ = (s) => document.querySelector(s);
const bytes = (n) => (n == null ? "-" : (n / 1024 / 1024 / 1024).toFixed(1) + " GB");
const fileSize = (n = 0) => {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
};
function toast(message, type = "info") {
  const item = document.createElement("div");
  item.className = "toast-message " + type;
  item.textContent = message;
  $("#toastContainer").appendChild(item);
  setTimeout(() => item.classList.add("visible"), 10);
  setTimeout(() => {
    item.classList.remove("visible");
    setTimeout(() => item.remove(), 180);
  }, 3000);
}
async function copyText(value) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const input = document.createElement("textarea");
  const activeElement = document.activeElement;
  input.value = value;
  input.style.cssText = "position:fixed;opacity:0;pointer-events:none";
  input.setAttribute("readonly", "");
  (activeElement?.closest("dialog[open]") || $("dialog[open]") || document.body).appendChild(input);
  try {
    input.select();
    if (!document.execCommand("copy")) throw new Error("Copy failed");
  } finally {
    input.remove();
    activeElement?.focus();
  }
}
async function copyServerIp() {
  const ip = serverInfo.local_ip;
  if (!ip) return toast("暂未获取到 IP", "info");
  try {
    await copyText(ip);
    toast("IP 已复制", "success");
  } catch {
    toast("复制失败，请手动复制 IP", "error");
  }
}
const api = ReleaseLite.request;
const esc = ReleaseLite.escapeHtml;
function parseSubprojectOptions(value) {
  return String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((display) => ({
      command: display.split(/\s+/, 1)[0],
      display,
    }));
}
function activatePage(page) {
  if (page !== "detail") closeTerminal();
  if (page !== "issues") document.querySelectorAll("[data-issue-kind]").forEach((item) => item.classList.remove("active"));
  document.querySelectorAll(".page-view").forEach((x) => x.classList.toggle("active", x.id === page + "-page"));
  document.querySelectorAll("[data-page]").forEach((x) => x.classList.toggle("active", x.dataset.page === page));
  window.scrollTo({
    top: 0,
    behavior: "smooth",
  });
  if (page === "tmux") setTimeout(loadTmuxSessions, 0);
  if (page === "storage") setTimeout(loadStorageLogs, 0);
  if (page === "operations") loadSystemRecords();
  if (page === "overview") HomeIssues.refresh();
  if (page === "settings") window.ReleaseLiteSettings?.loadAutoSyncInterval();
}
function navigate(route) {
  clearTimeout(sidebarMenuClickTimer);
  const hash = "#/" + route;
  if (location.hash === hash) applyRoute();
  else location.hash = hash;
}
function showPage(page) {
  navigate(page);
}
const pageTabLabels = new Map([
  ["overview", "首页"],
  ["projects", "项目管理"],
  ["issues", "需求与 Bug 管理"],
  ["requirements", "需求管理"],
  ["bugs", "Bug 管理"],
  ["tmux", "Tmux 管理"],
  ["storage", "日志管理"],
  ["operations", "系统记录"],
  ["settings", "设置"],
]);
const openedPageTabs = new Map();
const detailTabLabels = { info: "项目信息", config: "项目配置", logs: "日志", errors: "告警管理", terminal: "终端" };
const projectErrorAlerts = new Map();
const projectDiagnosticLevels = new Map();
let projectDiagnosticsView = null;
const pinnedPagesStorageKey = "release-lite-pinned-pages";
const pinnedGroupThresholdStorageKey = "release-lite-pinned-group-threshold";
let pinnedGroupThreshold = 5;
const pinnedGroupEnabledStorageKey = "release-lite-pinned-group-enabled";
let pinnedGroupEnabled = true;
try {
  pinnedGroupEnabled = localStorage.getItem(pinnedGroupEnabledStorageKey) !== "false";
} catch {}
try {
  const saved = localStorage.getItem(pinnedGroupThresholdStorageKey);
  const value = Number(saved);
  if (saved !== null && saved.trim() !== "" && Number.isSafeInteger(value) && value >= 0) pinnedGroupThreshold = value;
} catch {}
let pinnedPages = [];
let currentPinTarget = null;
let openedPinnedGroup = null;
let pinnedGroupSnapshot = null;
let pinnedGroupPopover = null;
let pinnedProjectsLoaded = false;
const pinnedBugAvailability = new Map();
let pinnedBugValidationRunning = false;
const lastPinnedPagesStorageKey = "release-lite-last-pinned-pages";
let lastPinnedPages = {};
try {
  const saved = JSON.parse(localStorage.getItem(lastPinnedPagesStorageKey) || "{}");
  for (const key of ["bugs", "projects"]) {
    if (typeof saved?.[key] === "string") lastPinnedPages[key] = saved[key];
  }
} catch {}
try {
  const saved = JSON.parse(localStorage.getItem(pinnedPagesStorageKey) || "[]");
  if (Array.isArray(saved)) {
    pinnedPages = saved.filter((item) => item && typeof item.route === "string" && (/^detail\/\d+\/(info|config|logs|errors|terminal)(\?subproject=[^&]*)?$/.test(item.route) || (item.route.startsWith("bugs?") && new URLSearchParams(item.route.slice(5)).has("active_bug"))));
    pinnedPages = [...new Map(pinnedPages.map((item) => [item.route, { route: item.route, label: typeof item.label === "string" ? item.label : undefined }])).values()];
  }
} catch {}
function initializePinnedSettings() {
  const input = $("#pinnedGroupThreshold");
  if (!input) return;
  input.value = pinnedGroupThreshold;
  const toggle = $("#pinnedGroupEnabled");
  const decrease = $("#decreasePinnedGroupThreshold");
  const increase = $("#increasePinnedGroupThreshold");
  const updateControls = () => {
    toggle.checked = pinnedGroupEnabled;
    input.disabled = !pinnedGroupEnabled;
    decrease.disabled = !pinnedGroupEnabled || pinnedGroupThreshold <= 0;
    increase.disabled = !pinnedGroupEnabled || pinnedGroupThreshold >= Number.MAX_SAFE_INTEGER;
  };
  updateControls();
  toggle.addEventListener("change", () => {
    pinnedGroupEnabled = toggle.checked;
    updateControls();
    try {
      localStorage.setItem(pinnedGroupEnabledStorageKey, String(pinnedGroupEnabled));
    } catch {
      toast("设置无法保存，刷新后可能丢失", "error");
    }
    renderPinnedPages();
  });
  for (const [button, delta] of [[decrease, -1], [increase, 1]]) {
    button.addEventListener("click", () => {
      input.value = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, pinnedGroupThreshold + delta));
      input.dispatchEvent(new Event("change"));
    });
  }
  input.addEventListener("input", () => input.setCustomValidity(""));
  input.addEventListener("change", () => {
    const value = input.valueAsNumber;
    input.setCustomValidity(Number.isSafeInteger(value) && value >= 0 ? "" : "请输入大于或等于 0 的整数");
    if (!input.reportValidity()) return;
    pinnedGroupThreshold = value;
    updateControls();
    try {
      localStorage.setItem(pinnedGroupThresholdStorageKey, String(value));
    } catch {
      toast("设置无法保存，刷新后可能丢失", "error");
    }
    renderPinnedPages();
  });
}
function pageTabKey(route) {
  const parts = route.split("?")[0].split("/");
  return parts[0] === "detail" ? `detail/${parts[1]}` : parts[0] || "overview";
}
function projectPageLabel(route) {
  const id = Number(route.split("/")[1]);
  return `项目-${projectList.find((project) => project.id === id)?.name || "新建项目"}`;
}
function updatePageTabs(page, route) {
  const target = route || page;
  const key = pageTabKey(target);
  if (pageTabLabels.has(page) || page === "detail") openedPageTabs.set(key, target);
  renderPageTabs(key);
  renderPinnedPages();
}
function renderPageTabs(activeKey = pageTabKey(location.hash.replace(/^#\/?/, ""))) {
  const container = $("#pageTabs");
  if (!container) return;
  container.replaceChildren();
  for (const [key, target] of openedPageTabs) {
    const label = key.startsWith("detail/") ? (key === "detail/new" ? "新建项目" : projectPageLabel(target)) : pageTabLabels.get(key);
    const item = document.createElement("div");
    item.className = "page-tab";
    item.classList.toggle("active", key === activeKey);
    const entry = document.createElement("button");
    entry.type = "button";
    entry.className = "page-tab-entry";
    entry.textContent = label;
    entry.title = label;
    if (key === activeKey) entry.setAttribute("aria-current", "page");
    entry.addEventListener("click", () => navigate(target));
    const close = document.createElement("button");
    close.type = "button";
    close.className = "page-tab-close";
    close.setAttribute("aria-label", `移除${label}标签`);
    close.title = "关闭标签";
    close.innerHTML = '<i class="bi bi-x" aria-hidden="true"></i>';
    close.addEventListener("click", () => {
      const next = item.nextElementSibling || item.previousElementSibling;
      openedPageTabs.delete(key);
      item.remove();
      container.hidden = openedPageTabs.size === 0;
      if (next) next.querySelector(".page-tab-entry").focus();
    });
    item.append(entry, close);
    container.appendChild(item);
  }
  container.hidden = openedPageTabs.size === 0;
  const active = container.querySelector(".page-tab.active");
  if (active) {
    if (active.offsetLeft < container.scrollLeft) container.scrollLeft = active.offsetLeft;
    else if (active.offsetLeft + active.offsetWidth > container.scrollLeft + container.clientWidth) {
      container.scrollLeft = active.offsetLeft + active.offsetWidth - container.clientWidth;
    }
  }
}
function savePinnedPages() {
  try {
    localStorage.setItem(pinnedPagesStorageKey, JSON.stringify(pinnedPages));
  } catch {
    toast("钉住设置无法保存，刷新后可能丢失", "error");
  }
}
function pinnedPageLabel(route) {
  if (route.startsWith("bugs?")) return (pinnedPages.find((item) => item.route === route)?.label || "Bug 操作台").replace(/^Bug-/, "");
  const [path, query = ""] = route.split("?");
  const [, id, tab] = path.split("/");
  const project = projectList.find((item) => item.id === Number(id));
  if (!project) {
    const savedLabel = pinnedPages.find((item) => item.route === route)?.label;
    if (savedLabel) return savedLabel;
  }
  const subproject = new URLSearchParams(query).get("subproject");
  return `${project?.name || "项目"}${subproject ? `-${subproject}` : ""}-${detailTabLabels[tab]}`;
}
function createPinButton(route, label) {
  const pinned = pinnedPages.some((item) => item.route === route);
  const button = document.createElement("button");
  button.type = "button";
  button.className = `pin-button${pinned ? " pinned" : ""}`;
  button.title = `${pinned ? "取消钉住" : "钉住"}${label}`;
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-pressed", String(pinned));
  button.innerHTML = `<i class="bi bi-pin-angle${pinned ? "-fill" : ""}" aria-hidden="true"></i>`;
  button.addEventListener("click", () => {
    if (pinned) pinnedPages = pinnedPages.filter((item) => item.route !== route);
    else pinnedPages.push({ route, label });
    savePinnedPages();
    renderPinnedPages();
    renderCurrentPinButton();
    IssueManagement.renderPinButton();
  });
  return button;
}
function renderCurrentPinButton() {
  const target = $("#detailPinButton");
  if (!target || !currentPinTarget) return;
  target.replaceChildren(createPinButton(currentPinTarget.route, currentPinTarget.label));
}
function createPinnedPageItem({ route }, onActivate, label = pinnedPageLabel(route)) {
  const isBug = route.startsWith("bugs?");
  const item = document.createElement("div");
  item.className = "pinned-page";
  const unavailableReason = pinnedPageUnavailableReason(route);
  item.classList.toggle("unavailable", Boolean(unavailableReason));
  const entry = document.createElement("button");
  entry.type = "button";
  entry.className = "nav-link";
  entry.title = isBug ? `Bug：${label}` : label;
  if (unavailableReason) entry.title += `（${unavailableReason}）`;
  entry.setAttribute("aria-label", entry.title);
  const activeRoute = /^#\/?bugs(?:\?|$)/.test(location.hash) ? IssueManagement.getBugPinTarget()?.route : location.hash.replace(/^#\/?/, "");
  entry.classList.toggle("active", activeRoute === route);
  if (activeRoute === route) entry.setAttribute("aria-current", "page");
  entry.innerHTML = `<span class="nav-icon"><i class="bi ${isBug ? "bi-bug" : "bi-box-seam"}" aria-hidden="true"></i></span><span class="nav-label"></span>`;
  entry.querySelector(".nav-label").textContent = label;
  entry.addEventListener("click", () => {
    if (onActivate) return onActivate(entry);
    lastPinnedPages[isBug ? "bugs" : "projects"] = route;
    try {
      localStorage.setItem(lastPinnedPagesStorageKey, JSON.stringify(lastPinnedPages));
    } catch {}
    closePinnedGroup();
    renderPinnedPages();
    navigate(route);
  });
  item.appendChild(entry);
  if (!onActivate) item.appendChild(createPinButton(route, label));
  return item;
}
function pinnedPageUnavailableReason(route) {
  if (route.startsWith("bugs?")) {
    return pinnedBugAvailability.get(route)?.available === false ? "Bug 已不存在或不再符合保存的筛选条件" : "";
  }
  return pinnedProjectsLoaded && !projectList.some((project) => project.id === Number(route.split("/")[1])) ? "项目已不存在" : "";
}
async function refreshPinnedBugAvailability() {
  if (pinnedBugValidationRunning) return;
  const now = Date.now();
  const pages = pinnedPages.filter((item) => item.route.startsWith("bugs?") && now - (pinnedBugAvailability.get(item.route)?.checkedAt || 0) >= 10000);
  if (!pages.length) return;
  pinnedBugValidationRunning = true;
  try {
    const results = await Promise.allSettled(pages.map(async ({ route }) => {
      pinnedBugAvailability.set(route, { ...pinnedBugAvailability.get(route), checkedAt: now });
      const parameters = new URLSearchParams(route.slice(5));
      parameters.set("kind", "bugs");
      // active_bug locates its page within the saved filters without narrowing them.
      const result = await api(`/api/issues/data?${parameters}`);
      if (result.sync?.ready && !result.sync.stale && Array.isArray(result.items)) {
        return { route, available: result.items.some((item) => item.id === parameters.get("active_bug")) };
      }
      return null;
    }));
    let changed = false;
    for (const result of results) {
      if (result.status !== "fulfilled" || !result.value) continue;
      const { route, available } = result.value;
      if (!pinnedPages.some((item) => item.route === route)) continue;
      const previous = pinnedBugAvailability.get(route);
      if (previous?.available !== available) changed = true;
      pinnedBugAvailability.set(route, { ...previous, available });
    }
    if (changed) renderPinnedPages();
  } finally {
    pinnedBugValidationRunning = false;
  }
}
function closePinnedGroup() {
  const wasOpen = openedPinnedGroup !== null;
  openedPinnedGroup = null;
  pinnedGroupSnapshot = null;
  if (pinnedGroupPopover?.matches(":popover-open")) pinnedGroupPopover.hidePopover();
  document.querySelectorAll("[data-pinned-group]").forEach((button) => button.setAttribute("aria-expanded", "false"));
  if (wasOpen) renderPinnedPages();
}
function showPinnedGroup(key, anchor) {
  if (openedPinnedGroup === key && pinnedGroupPopover?.matches(":popover-open")) return closePinnedGroup();
  if (!pinnedGroupPopover) {
    pinnedGroupPopover = document.createElement("nav");
    pinnedGroupPopover.id = "pinnedGroupPopover";
    pinnedGroupPopover.className = "pinned-group-popover";
    pinnedGroupPopover.setAttribute("popover", "auto");
    document.body.appendChild(pinnedGroupPopover);
    pinnedGroupPopover.addEventListener("toggle", () => {
      if (!pinnedGroupPopover.matches(":popover-open")) closePinnedGroup();
    });
    window.addEventListener("resize", closePinnedGroup);
    $("#sidebar").addEventListener("scroll", closePinnedGroup);
  }
  if (!pinnedGroupSnapshot) {
    pinnedGroupSnapshot = new Map();
    for (const page of pinnedPages) {
      const group = page.route.startsWith("bugs?") ? "bugs" : "projects";
      if (!pinnedGroupSnapshot.has(group) || page.route === lastPinnedPages[group]) {
        pinnedGroupSnapshot.set(group, { ...page, label: pinnedPageLabel(page.route) });
      }
    }
  }
  openedPinnedGroup = key;
  updatePinnedGroupPopover(anchor);
  pinnedGroupPopover.showPopover();
  positionPinnedGroupPopover(anchor);
  pinnedGroupPopover.querySelector(".nav-link")?.focus();
}
function positionPinnedGroupPopover(anchor) {
  const rect = anchor.getBoundingClientRect();
  const sidebarRight = $("#sidebar").getBoundingClientRect().right;
  const left = Math.max(8, Math.min(sidebarRight + 6, window.innerWidth - pinnedGroupPopover.offsetWidth - 8));
  const top = Math.max(8, Math.min(rect.top, window.innerHeight - pinnedGroupPopover.offsetHeight - 8));
  pinnedGroupPopover.style.left = `${left}px`;
  pinnedGroupPopover.style.top = `${top}px`;
}
function updatePinnedGroupPopover(anchor) {
  const scrollTop = pinnedGroupPopover.querySelector(".pinned-group-list")?.scrollTop || 0;
  const pages = pinnedPages.filter((item) => (item.route.startsWith("bugs?") ? "bugs" : "projects") === openedPinnedGroup);
  const label = openedPinnedGroup === "bugs" ? "Bug" : "项目详情";
  pinnedGroupPopover.setAttribute("aria-label", `钉住的${label}`);
  const heading = document.createElement("div");
  heading.className = "pinned-group-heading";
  heading.textContent = `${label} · ${pages.length}`;
  const list = document.createElement("div");
  list.className = "pinned-group-list";
  pages.forEach((page) => list.appendChild(createPinnedPageItem(page)));
  if (!pages.length) {
    const empty = document.createElement("div");
    empty.className = "pinned-group-heading";
    empty.textContent = "暂无钉住记录";
    list.appendChild(empty);
  }
  pinnedGroupPopover.replaceChildren(heading, list);
  list.scrollTop = scrollTop;
  document.querySelectorAll("[data-pinned-group]").forEach((button) => button.setAttribute("aria-expanded", String(button === anchor)));
  if (pinnedGroupPopover.matches(":popover-open")) positionPinnedGroupPopover(anchor);
}
function renderPinnedPages() {
  const container = $("#pinnedPages");
  if (!container) return;
  refreshPinnedBugAvailability();
  container.replaceChildren();
  container.hidden = pinnedPages.length === 0 && !openedPinnedGroup;
  if ((!pinnedGroupEnabled || pinnedPages.length <= pinnedGroupThreshold) && !openedPinnedGroup) {
    closePinnedGroup();
    pinnedPages.forEach((page) => container.appendChild(createPinnedPageItem(page)));
    return;
  }
  const groups = new Map();
  if (openedPinnedGroup && pinnedGroupSnapshot) {
    for (const key of pinnedGroupSnapshot.keys()) groups.set(key, []);
  }
  for (const page of pinnedPages) {
    const key = page.route.startsWith("bugs?") ? "bugs" : "projects";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(page);
  }
  for (const [key, pages] of groups) {
    const representative = pages.find((page) => page.route === lastPinnedPages[key]) || pages[0] || pinnedGroupSnapshot.get(key);
    const item = createPinnedPageItem(representative, (anchor) => showPinnedGroup(key, anchor), pages.length ? undefined : representative.label);
    const entry = item.querySelector(".nav-link");
    entry.dataset.pinnedGroup = key;
    entry.setAttribute("aria-haspopup", "true");
    entry.removeAttribute("aria-current");
    entry.setAttribute("aria-controls", "pinnedGroupPopover");
    entry.setAttribute("aria-expanded", String(openedPinnedGroup === key));
    const label = key === "bugs" ? "Bug" : "项目详情";
    entry.title = `${label}：${entry.querySelector(".nav-label").textContent}（共 ${pages.length} 条）`;
    const unavailableReason = pinnedPageUnavailableReason(representative.route);
    if (unavailableReason) entry.title += `（${unavailableReason}）`;
    entry.setAttribute("aria-label", entry.title);
    const badge = document.createElement("span");
    badge.className = "pinned-group-count";
    badge.textContent = pages.length;
    badge.setAttribute("aria-hidden", "true");
    entry.appendChild(badge);
    const activeRoute = /^#\/?bugs(?:\?|$)/.test(location.hash) ? IssueManagement.getBugPinTarget()?.route : location.hash.replace(/^#\/?/, "");
    entry.classList.toggle("active", pages.some((page) => page.route === activeRoute));
    container.appendChild(item);
  }
  if (openedPinnedGroup) {
    const anchor = container.querySelector(`[data-pinned-group="${openedPinnedGroup}"]`);
    if (anchor) updatePinnedGroupPopover(anchor);
    else closePinnedGroup();
  }
}
function initializeSidebar() {
  const toggle = $("#sidebarToggle");
  if (!toggle) return;
  const compactScreen = window.matchMedia("(max-width: 900px)");
  const storageKey = "release-lite-sidebar-collapsed";
  let preference = null;
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === "true" || saved === "false") preference = saved === "true";
  } catch {}
  const update = () => {
    const collapsed = preference ?? compactScreen.matches;
    document.documentElement.classList.toggle("sidebar-collapsed", collapsed);
    // const label = collapsed ? "展开侧栏" : "收起侧栏";
    toggle.setAttribute("aria-expanded", String(!collapsed));
    // toggle.setAttribute("aria-label", label);
    // toggle.title = label;
    toggle.querySelector("i").className = `bi bi-chevron-${collapsed ? "right" : "left"}`;
    resizeTerminal();
  };
  toggle.addEventListener("click", () => {
    preference = !document.documentElement.classList.contains("sidebar-collapsed");
    try {
      localStorage.setItem(storageKey, String(preference));
    } catch {}
    update();
  });
  compactScreen.addEventListener("change", update);
  bindSidebarSubmenu($("#issueMenuToggle"), "issues");
  bindSidebarSubmenu($(".more-menu-toggle"));
  update();
}
function bindSidebarSubmenu(button, page) {
  const menu = button && document.getElementById(button.getAttribute("aria-controls"));
  if (!menu) return;
  const storageKey = `release-lite-sidebar-submenu-${menu.id}-expanded`;
  let expanded = true;
  try {
    expanded = localStorage.getItem(storageKey) !== "false";
  } catch {}
  const render = () => {
    menu.hidden = !expanded;
    button.setAttribute("aria-expanded", String(expanded));
  };
  const setExpanded = (next) => {
    expanded = next;
    render();
    try {
      localStorage.setItem(storageKey, String(expanded));
    } catch {}
  };
  render();
  button.addEventListener("click", (event) => {
    clearTimeout(sidebarMenuClickTimer);
    if (event.detail === 0) {
      if (page) showPage(page);
      else setExpanded(!expanded);
    } else if (page && event.detail === 1) {
      // A pointer double-click emits a click before the dblclick event.
      sidebarMenuClickTimer = setTimeout(() => showPage(page), 350);
    }
  });
  button.addEventListener("dblclick", (event) => {
    clearTimeout(sidebarMenuClickTimer);
    event.preventDefault();
    setExpanded(!expanded);
  });
  button.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    clearTimeout(sidebarMenuClickTimer);
    event.preventDefault();
    setExpanded(event.key === "ArrowRight");
  });
}
async function applyRoute() {
  clearTimeout(sidebarMenuClickTimer);
  $("#projectDiagnosticDrawer")?.close();
  const route = location.hash.replace(/^#\/?/, "");
  const queryIndex = route.indexOf("?");
  const path = queryIndex < 0 ? route : route.slice(0, queryIndex);
  const parameters = new URLSearchParams(queryIndex < 0 ? "" : route.slice(queryIndex + 1));
  const parts = path.split("/").filter(Boolean);
  const page = parts[0] || "overview";
  const tabPage = pageTabLabels.has(page) || page === "detail" ? page : "overview";
  updatePageTabs(tabPage, tabPage === page ? route : "overview");
  if (["issues", "requirements", "bugs"].includes(page)) {
    activatePage("issues");
    return IssueManagement.open(page === "issues" ? "overview" : page, parameters);
  }
  if (page !== "detail") return activatePage(["overview", "projects", "operations", "tmux", "storage", "settings"].includes(page) ? page : "overview");
  const id = parts[1];
  const tab = Object.hasOwn(detailTabLabels, parts[2]) ? parts[2] : "info";
  if (id === "new") return openEditor(null, true);
  if (!projectList.some((p) => p.id === Number(id)) || parameters.has("subproject")) await refresh();
  details(Number(id), tab, true);
}
function status(p) {
  if (p.dependency_updating) return `<span class="status running">依赖更新中…</span>`;
  return `<span class="status ${p.process?.running ? "running" : "stopped"}">${p.process?.running ? "运行中" : "已停止"}</span>`;
}
function currentDetailTab(id) {
  const parts = location.hash.replace(/^#\/?/, "").split("?")[0].split("/");
  const tab = parts[2];
  return parts[0] === "detail" && Number(parts[1]) === Number(id) && Object.hasOwn(detailTabLabels, tab) ? tab : "info";
}
function currentDetailSubproject(id) {
  const [path, query = ""] = location.hash.replace(/^#\/?/, "").split("?");
  const parts = path.split("/");
  return parts[0] === "detail" && Number(parts[1]) === Number(id) ? new URLSearchParams(query).get("subproject") || "" : "";
}
function updateProjectErrorAlerts(projects, projectIds) {
  for (const [id, alert] of projectErrorAlerts) {
    if (projectIds.has(id)) continue;
    alert.notice?.remove?.();
    alert.notice?.close?.();
    projectErrorAlerts.delete(id);
  }
  for (const project of projects) {
    const updatedAt = project.diagnostic_alert_version || 0;
    const previous = projectErrorAlerts.get(project.id);
    if (!previous) {
      projectErrorAlerts.set(project.id, { updatedAt });
      continue;
    }
    if (!project.diagnostic_count) {
      previous.notice?.remove?.();
      previous.notice?.close?.();
      previous.notice = null;
      continue;
    }
    if (updatedAt <= previous.updatedAt) continue;
    previous.updatedAt = updatedAt;
    previous.notice?.remove?.();
    previous.notice?.close?.();
    previous.notice = BugNotifications.show({
      title: `${project.name} · 新增诊断`,
      tag: `project-errors-${project.id}`,
      onOpen: () => {
        previous.notice?.remove?.();
        projectDiagnosticLevels.delete(project.id);
        navigate(`detail/${project.id}/errors`);
      },
    });
  }
}
function renderProjectDiagnosticRows(view) {
  const level = projectDiagnosticLevels.get(view.id);
  const items = level ? view.items.filter((item) => item.level === level) : view.items;
  view.visibleItems = items;
  view.body.innerHTML = items.length ? items.map((item, index) => {
    const source = projectDiagnosticSource(item);
    const summary = ReleaseLite.projectDiagnosticSummary?.(item) ?? item.message;
    return `<tr data-diagnostic-index="${index}" class="project-diagnostic-row"><td>${projectDiagnosticBadge(item)}</td>` +
      `<td><button type="button" class="diagnostic-text-button diagnostic-summary text-break" aria-haspopup="dialog">${esc(summary)}</button></td>` +
      `<td>${source ? `<button type="button" class="diagnostic-text-button diagnostic-file text-break">${esc(source)}</button>` : "—"}</td>` +
      `<td class="text-nowrap">${esc(projectDiagnosticTime(item))}</td></tr>`;
  }).join("") : `<tr><td colspan="4" class="empty-row">${level ? "无匹配项" : "暂无诊断"}</td></tr>`;
}
function projectDiagnosticBadge(item) {
  const warning = item.level === "warning";
  return `<span class="badge rounded-pill ${warning ? "text-bg-warning" : "text-bg-danger"}">${warning ? "警告" : "错误"}</span>`;
}
function runningProjectErrorCount(project) {
  return project?.process?.running ? project.diagnostic_error_count || 0 : 0;
}
function projectDiagnosticCountBadge(project) {
  const count = runningProjectErrorCount(project);
  return count
    ? `<span class="diagnostic-count-badge" aria-hidden="true">${esc(count)}</span><span class="visually-hidden">，${esc(count)} 条错误</span>`
    : "";
}
function renderProjectDiagnosticCounts() {
  const total = projectList.reduce((count, project) => count + runningProjectErrorCount(project), 0);
  ReleaseLite.setCountBadge($("#projectMenuDiagnosticCount"), total, "项目管理", "错误");
  const detailBadge = $("#projectDetailDiagnosticCount");
  if (detailBadge) {
    const project = projectList.find((item) => item.id === Number(detailBadge.dataset.projectId));
    ReleaseLite.setCountBadge(detailBadge, runningProjectErrorCount(project), "告警管理", "错误");
  }
}
function updateProjectDiagnosticErrorCount(projectId, items) {
  const project = projectList.find((item) => item.id === projectId);
  if (!project?.process?.running) return;
  const count = items.filter((item) => item.level === "error").length;
  if (project.diagnostic_error_count === count) return;
  project.diagnostic_error_count = count;
  renderProjectDiagnosticCounts();
  renderProjects();
}
function projectDiagnosticTime(item) {
  return new Date(item.time).toLocaleString("zh-CN", { hour12: false });
}
function projectDiagnosticSource(item) {
  if (item.source) return item.source;
  const webpack = item.message.match(/^(?:ERROR|WARNING) in (.+?)(?:\s+(\d+):(\d+)(?:-\d+(?::\d+)?)?)?$/);
  if (!webpack) return "";
  return webpack[2] ? `${webpack[1]}:${webpack[2]}:${webpack[3]}` : webpack[1];
}
function splitDiagnosticLocation(source) {
  const position = source.match(/:(\d+)(?::(\d+))?$/);
  return { path: position ? source.slice(0, position.index) : source, line: position?.[1], column: position?.[2] };
}
function vscodeDiagnosticUrl(source, rootPath) {
  const file = splitDiagnosticLocation(source);
  const path = file.path.replaceAll("\\", "/");
  const absolute = /^(?:\/|[a-z]:\/)/i.test(path) ? path : `${rootPath.replaceAll("\\", "/").replace(/\/$/, "")}/${path}`;
  if (!/^(?:\/|[a-z]:\/)/i.test(absolute) || (!rootPath && absolute !== path) || !path || path.includes("://")) return "";
  const encoded = absolute.split("/").map((part, index) =>
    index === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part),
  ).join("/");
  const location = new URL(`file://${encoded.startsWith("/") ? "" : "/"}${encoded}`).pathname;
  const coordinates = [file.line, file.column].filter(Boolean).map((value) => `:${value.replace(/^0+$/, "1")}`).join("");
  return `vscode://file${location}${coordinates}`;
}
async function copyProjectDiagnosticValue(value, status) {
  const report = (message, type) => {
    if (status) status.textContent = message;
    else toast(message, type);
  };
  try {
    await copyText(value);
    report("已复制", "success");
  } catch {
    report("复制失败", "error");
  }
}
function useProjectDiagnosticFile(event, source, rootPath, status) {
  if (!event.ctrlKey && !event.metaKey) return copyProjectDiagnosticValue(source, status);
  const url = vscodeDiagnosticUrl(source, rootPath);
  if (url) location.href = url;
  else if (status) status.textContent = "无法定位文件";
  else toast("无法定位文件", "error");
}
function openProjectDiagnosticDrawer(view, index, trigger) {
  const drawer = $("#projectDiagnosticDrawer");
  renderProjectDiagnosticDrawer(view.visibleItems, index, view.rootPath);
  trigger.focus();
  drawer.showModal();
}
function renderProjectDiagnosticDrawer(items, index, rootPath) {
  const item = items[index];
  const source = projectDiagnosticSource(item);
  const summary = ReleaseLite.projectDiagnosticSummary?.(item) ?? item.message;
  const metadata = ReleaseLite.projectDiagnosticMetadata?.(item) ?? {};
  const time = projectDiagnosticTime(item);
  const { path, line, column } = splitDiagnosticLocation(source);
  const position = line ? `第 ${line} 行${column ? ` · 第 ${column} 列` : ""}` : "";
  const separator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const url = source ? vscodeDiagnosticUrl(source, rootPath) : "";
  const file = $("#projectDiagnosticDrawerFile");
  const status = $("#projectDiagnosticDrawerStatus");
  const openFile = $("#projectDiagnosticOpenFile");
  const copyLog = $("#projectDiagnosticCopyLog");
  const previous = $("#projectDiagnosticPrevious");
  const next = $("#projectDiagnosticNext");
  const translation = $("#projectDiagnosticDrawerTranslation");
  $("#projectDiagnosticDrawerSummary").dataset.level = item.level;
  $("#projectDiagnosticDrawerBadge").innerHTML = projectDiagnosticBadge(item);
  $("#projectDiagnosticDrawerMessage").textContent = translation ? item.message : summary;
  if (translation) {
    translation.hidden = summary === item.message;
    translation.textContent = translation.hidden ? "" : summary;
  }
  $("#projectDiagnosticDrawerTime").textContent = time;
  $("#projectDiagnosticDrawerTime").dateTime = item.time;
  $("#projectDiagnosticSourceField").hidden = !metadata.source;
  $("#projectDiagnosticDrawerSource").textContent = metadata.source || "";
  $("#projectDiagnosticRuleField").hidden = !metadata.rule;
  $("#projectDiagnosticDrawerRuleLabel").textContent = metadata.source === "TypeScript" ? "诊断代码" : "规则";
  $("#projectDiagnosticDrawerRule").textContent = metadata.rule || "";
  $("#projectDiagnosticPositionField").hidden = !position;
  $("#projectDiagnosticDrawerPosition").textContent = position;
  $("#projectDiagnosticDrawerRaw").textContent = item.raw || "暂无原始输出";
  $("#projectDiagnosticDrawerLocation").hidden = !source;
  $("#projectDiagnosticDrawerFilename").textContent = path.slice(separator + 1);
  $("#projectDiagnosticDrawerDirectory").textContent = path.slice(0, separator + 1);
  $("#projectDiagnosticDrawerCount").textContent = `第 ${index + 1} 条 / 共 ${items.length} 条`;
  $("#projectDiagnosticDrawerBody").scrollTop = 0;
  status.textContent = "";
  openFile.hidden = !url;
  if (url) openFile.href = url;
  else openFile.removeAttribute("href");
  file.onclick = (event) => useProjectDiagnosticFile(event, source, rootPath, status);
  file.oncontextmenu = (event) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    useProjectDiagnosticFile(event, source, rootPath, status);
  };
  $("#projectDiagnosticCopyLocation").onclick = () => copyProjectDiagnosticValue(source, status);
  copyLog.disabled = !item.raw;
  copyLog.onclick = () => copyProjectDiagnosticValue(item.raw, status);
  $("#projectDiagnosticCopyAll").onclick = () => copyProjectDiagnosticValue([
    summary,
    metadata.source && [metadata.source, metadata.rule].filter(Boolean).join(" · "),
    time,
    source,
    item.raw || item.message,
  ].filter(Boolean).join("\n"), status);
  previous.disabled = index === 0;
  next.disabled = index === items.length - 1;
  previous.onclick = () => renderProjectDiagnosticDrawer(items, index - 1, rootPath);
  next.onclick = () => renderProjectDiagnosticDrawer(items, index + 1, rootPath);
}
function filterProjectDiagnostics(level) {
  if (!projectDiagnosticsView) return;
  projectDiagnosticLevels.set(projectDiagnosticsView.id, level);
  renderProjectDiagnosticRows(projectDiagnosticsView);
}
async function refreshProjectDiagnostics() {
  const view = projectDiagnosticsView;
  if (!view?.body.isConnected || view.loading || currentDetailTab(view.id) !== "errors") return;
  view.loading = true;
  try {
    const { items, root_path: rootPath } = await api(`/api/projects/${view.id}/diagnostics`);
    if (projectDiagnosticsView !== view || currentDetailTab(view.id) !== "errors") return;
    updateProjectDiagnosticErrorCount(view.id, items);
    if (rootPath) view.rootPath = rootPath;
    const signature = JSON.stringify(items);
    if (signature === view.signature) return;
    view.items = items;
    view.signature = signature;
    renderProjectDiagnosticRows(view);
  } catch (e) {
    console.error(e);
  } finally {
    view.loading = false;
  }
}
async function enableProjectErrorBrowserNotifications(button) {
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "default") button.remove();
    if (permission === "granted") toast("浏览器通知已开启", "success");
    if (permission === "denied") toast("请在浏览器设置中允许通知", "info");
  } catch (e) {
    toast(e.message, "error");
  }
}
async function refresh() {
  try {
    const d = await api("/api/overview");
    IssueManagement.refreshForSnapshot(d.issue_snapshot_revision, d.issue_bug_sync);
    projectList = d.projects;
    renderProjectDiagnosticCounts();
    pinnedProjectsLoaded = true;
    const projectIds = new Set(projectList.map((project) => project.id));
    updateProjectErrorAlerts(projectList, projectIds);
    for (const key of openedPageTabs.keys()) {
      if (key.startsWith("detail/") && key !== "detail/new" && !projectIds.has(Number(key.split("/")[1]))) openedPageTabs.delete(key);
    }
    renderPageTabs();
    renderPinnedPages();
    const s = d.system;
    serverInfo = s;
    $("#sidebarIp").textContent = s.local_ip || "未获取";
    MemoryMonitor.render(s.memory);
    $("#metrics").innerHTML = [
      ["CPU 使用率", s.cpu_percent + "%", s.cpu_count + " 核心"],
      ["内存使用", s.memory_percent + "%", bytes(s.memory_used) + " / " + bytes(s.memory_total)],
      ["磁盘使用", s.disk_percent + "%", bytes(s.disk_used) + " / " + bytes(s.disk_total)],
      ["网络流量", bytes(s.network.bytes_sent) + " ↑", bytes(s.network.bytes_recv) + " ↓"],
    ]
      .map((x) => `<div class="col-12 col-sm-6 col-xl-3"><div class="metric"><small>${x[0]}</small><b>${x[1]}</b><span class="metric-detail muted">${x[2]}</span></div></div>`)
      .join("");
    $("#systemInfo").innerHTML = [
      ["主机名称", s.hostname],
      ["操作系统", s.os],
      ["CPU 核心数", s.cpu_count + " 核"],
      ["磁盘容量", bytes(s.disk_total)],
    ]
      .map((x) => `<div><b>${esc(x[0])}</b><span>${esc(x[1])}</span></div>`)
      .join("");
    $("#projectSummary").innerHTML = d.projects.length
      ? d.projects
          .map(
            (p) =>
              `<button type="button" class="summary-item" onclick="details(${p.id})" aria-label="查看项目 ${esc(p.name)} 详情">` +
              `<span>` +
              `<b>${esc(p.name)}</b>` +
              `<small>${p.is_git ? esc(p.branch) + " · " : ""}PID ${p.process.pid || "-"}</small>` +
              `<small>内存 ${bytes(p.process.memory)}</small></span>${status(p)}</button>`,
          )
          .join("")
      : '<span class="muted">暂无项目，请前往项目管理新建</span>';
    renderProjects();
    if ($("#operations-page").classList.contains("active")) await loadSystemRecords();
  } catch (e) {
    console.error(e);
  }
}
const systemRecordSections = {
  operations: { columns: ["操作", "项目", "详情", "PID", "操作时间", ""], empty: "暂无操作记录" },
  tasks: { columns: ["任务", "优先级", "状态", "入队时间", "排队耗时", "处理耗时", ""], empty: "暂无任务记录" },
};
const issueTaskLabels = {
  "submit-requirements": "需求提测",
  "requirement-status": "需求状态更新",
  "bug-status": "Bug 状态更新",
  "requirement-discussion": "创建需求讨论群",
  "bug-discussion": "创建 Bug 讨论群",
  "scheduled-bug-fix": "定时修复 Bug",
  "confirm-issues": "写后确认与缓存刷新",
  "sync-requirements": "同步需求",
  "sync-bugs": "同步 Bug",
  "sync-projects": "同步项目",
  "sync-versions": "同步版本",
  "sync-release_calendar": "同步发布日历",
};
const issueTaskStates = {
  queued: "排队中",
  running: "执行中",
  confirming: "确认中",
  completed: "已完成",
  failed: "失败",
  unconfirmed: "结果待确认",
  warning: "完成，有待处理事项",
  cancelled: "已取消",
  interrupted: "已中断",
};
const systemRecordPages = { operations: 1, tasks: 1 };
const systemRecordPageSizes = { operations: 10, tasks: 10 };
let systemRecordSection = "operations";
let systemRecordSort = "desc";
let systemRecordRequest = null;
let visibleSystemRecords = [];
const systemRecordDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium",
});

function selectSystemRecordSection(section) {
  if (!Object.hasOwn(systemRecordSections, section) || section === systemRecordSection) return;
  systemRecordSection = section;
  for (const button of document.querySelectorAll("[data-record-section]")) {
    const selected = button.dataset.recordSection === section;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
  }
  $("#systemRecordsBody").replaceChildren();
  $("#systemRecordsPageInfo").textContent = "";
  $("#systemRecordsPages").replaceChildren();
  $("#systemRecordsPageSize").value = systemRecordPageSizes[section];
  loadSystemRecords();
}

function turnSystemRecordPage(page) {
  systemRecordPages[systemRecordSection] = page;
  loadSystemRecords();
}

function systemRecordTimestamp(value) {
  if (value == null) return "—";
  const date = new Date(typeof value === "number" ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? value : systemRecordDate.format(date);
}

function issueTaskRow(task) {
  const duration = (start, end) => start != null && end != null
    ? `${Math.max(0, end - start).toFixed(1)} 秒`
    : "—";
  return [
    issueTaskLabels[task.name] || task.name,
    `P${task.priority}`,
    issueTaskStates[task.state] || task.state,
    systemRecordTimestamp(task.queued_at),
    duration(task.queued_at, task.started_at),
    duration(task.started_at, task.finished_at),
  ];
}

function operationRecordRow(item) {
  const pid = /^(?:原 )?PID (\d+)$/.exec(item.details || "")?.[1];
  return [item.action, item.project_name || "—", pid ? "—" : item.details || "—",
    pid || "—", systemRecordTimestamp(item.created_at)];
}

function systemRecordIcon(action) {
  if (action === "启动") return '<i class="bi bi-play-fill record-action-icon start-button" aria-hidden="true"></i>';
  if (action === "停止") return '<i class="bi bi-stop-fill record-action-icon stop-button" aria-hidden="true"></i>';
  const icon = /更新|重启/.test(action) ? "arrow-repeat" : "file-earmark-text";
  return `<i class="bi bi-${icon} record-action-icon" aria-hidden="true"></i>`;
}

function renderSystemRecordPages(page, pages) {
  const button = (target, label, description, disabled = false) =>
    `<button class="btn btn-sm ${target === page && !disabled ? "btn-primary" : "btn-outline-secondary"}" type="button" aria-label="${description}" ${target === page && !disabled ? 'aria-current="page"' : ""} ${disabled ? "disabled" : ""} onclick="turnSystemRecordPage(${target})">${label}</button>`;
  const start = Math.max(1, Math.min(page - 2, pages - 4));
  const end = Math.min(pages, start + 4);
  const numbers = [];
  if (start > 1) numbers.push(1);
  if (start > 2) numbers.push(null);
  for (let number = start; number <= end; number++) numbers.push(number);
  if (end < pages - 1) numbers.push(null);
  if (end < pages) numbers.push(pages);
  $("#systemRecordsPages").innerHTML =
    button(page - 1, '<i class="bi bi-chevron-left" aria-hidden="true"></i>', "上一页", page <= 1) +
    numbers.map(number => number === null
      ? '<span class="system-records-ellipsis" aria-hidden="true">…</span>'
      : button(number, number, `第 ${number} 页`)).join("") +
    button(page + 1, '<i class="bi bi-chevron-right" aria-hidden="true"></i>', "下一页", page >= pages);
}

function viewSystemRecord(index) {
  const item = visibleSystemRecords[index];
  if (!item) return;
  const section = systemRecordSection;
  let fields = systemRecordSections[section].columns.slice(0, -1);
  let values = section === "tasks" ? issueTaskRow(item) : operationRecordRow(item);
  if (section === "tasks") {
    fields = [...fields, "开始时间", "结束时间"];
    values = [...values, systemRecordTimestamp(item.started_at), systemRecordTimestamp(item.finished_at)];
  } else {
    fields = [...fields, "操作人"];
    values = [...values, item.operator || "—"];
  }
  $("#systemRecordDetailsFields").innerHTML = fields.map((field, i) =>
    `<dt>${field}</dt><dd>${esc(values[i])}</dd>`).join("");
  $("#systemRecordDetails").showModal();
}

function toggleSystemRecordSort() {
  systemRecordSort = systemRecordSort === "desc" ? "asc" : "desc";
  turnSystemRecordPage(1);
}

$("#systemRecordsPageSize").addEventListener("change", event => {
  systemRecordPageSizes[systemRecordSection] = Number(event.target.value);
  turnSystemRecordPage(1);
});

async function loadSystemRecords() {
  const section = systemRecordSection;
  const page = systemRecordPages[section];
  const params = new URLSearchParams({ section, page, page_size: systemRecordPageSizes[section] });
  if (section === "operations") params.set("sort", systemRecordSort);
  const pending = params.toString();
  if (systemRecordRequest?.key === pending) return;
  const requestState = { key: pending };
  systemRecordRequest = requestState;
  const { columns, empty } = systemRecordSections[section];
  const body = $("#systemRecordsBody");
  const status = $("#systemRecordsPageInfo");
  $("#systemRecordsHeading").innerHTML = `<tr>${columns.map(column => {
    if (column === "操作时间") {
      const direction = systemRecordSort === "desc" ? "descending" : "ascending";
      return `<th scope="col" aria-sort="${direction}"><button class="storage-sort-button" type="button" onclick="toggleSystemRecordSort()">${column} <i class="bi bi-sort-${direction === "descending" ? "down" : "up"}" aria-hidden="true"></i></button></th>`;
    }
    return column ? `<th scope="col">${column}</th>` : '<th scope="col"><span class="visually-hidden">查看</span></th>';
  }).join("")}</tr>`;
  if (!body.childElementCount) {
    body.innerHTML = `<tr><td colspan="${columns.length}" class="empty-row">读取中…</td></tr>`;
  }
  try {
    const records = await api(`/api/system-records?${params}`);
    if (systemRecordRequest !== requestState) return;
    systemRecordPages[section] = records.page;
    visibleSystemRecords = records.items;
    body.innerHTML = records.items.map((item, index) => {
      const cells = section === "tasks" ? issueTaskRow(item) : operationRecordRow(item);
      return `<tr>${cells.map((value, column) => {
        const icon = column === 0 && section === "operations" ? systemRecordIcon(item.action) : "";
        return `<td class="${column === 0 ? "system-record-name" : ""}">${icon}${esc(value)}</td>`;
      }).join("")}<td><button type="button" class="action-link text-nowrap" onclick="viewSystemRecord(${index})"><i class="bi bi-file-earmark-text" aria-hidden="true"></i> 查看</button></td></tr>`;
    }).join("") || `<tr><td colspan="${columns.length}" class="empty-row">${empty}</td></tr>`;
    status.textContent = `共 ${records.total} 条记录`;
    renderSystemRecordPages(records.page, records.pages);
  } catch (error) {
    if (systemRecordRequest === requestState) status.textContent = `读取系统记录失败：${error.message}`;
  } finally {
    if (systemRecordRequest === requestState) systemRecordRequest = null;
  }
}
function card(p) {
  const x = p.process;
  const updating = p.dependency_updating;
  const startStop = x.running
    ? `<button class="icon-button stop-button" title="停止" onclick="act(${p.id},'stop')"><i class="bi bi-stop-circle"></i></button>`
    : `<button class="icon-button start-button" title="${updating ? "依赖更新中，不能启动" : "启动"}" ${updating ? "disabled" : `onclick="act(${p.id},'start')"`}><i class="bi bi-play-circle"></i></button>`;
  return (
    `<tr class="project-row" onclick="openProjectRow(event,${p.id})">` +
    `<td class="project-select-cell"><input class="form-check-input project-select" type="checkbox" data-project-id="${p.id}" aria-label="选择项目 ${esc(p.name)}" ${selectedProjectIds.has(p.id) ? "checked" : ""} ${projectBatchRunning ? "disabled" : ""} onchange="toggleProjectSelection(${p.id},this.checked)"></td>` +
    `<td>` +
    `<div class="project-name">${esc(p.name)}${projectDiagnosticCountBadge(p)}</div>` +
    `<div class="project-path">${esc(p.root_path)}</div></td>` +
    `<td>${p.is_git ? esc(p.branch) : ""}</td>` +
    `<td>${status(p)}</td>` +
    `<td>` +
    `<div class="resource">PID ${x.pid || "-"}<br>CPU ${x.cpu || 0}% · ${bytes(x.memory)}</div></td>` +
    `<td>${x.ports.join(", ") || "-"}</td>` +
    `<td>` +
    `<div class="row-actions">${startStop}<button class="icon-button restart-button" title="${updating ? "依赖更新中，不能重启" : "重启"}" ${updating ? "disabled" : `onclick="act(${p.id},'restart')"`}>` +
    `<i class="bi bi-arrow-clockwise"></i>` +
    `</button>` +
    `<button class="action-link" onclick="details(${p.id})">详情` +
    `</button>` +
    `<button class="action-link delete-link" onclick="removeProject(${p.id})">删除` +
    `</button>` +
    `</div></td>` +
    `</tr>`
  );
}
function filteredProjects() {
  const query = $("#projectNameFilter")?.value.trim().toLocaleLowerCase() || "";
  const runtime = $("#projectRuntimeFilter")?.value || "";
  return projectList.filter((project) => {
    const matchesName =
      !query ||
      String(project.name || "")
        .toLocaleLowerCase()
        .includes(query);
    const matchesRuntime = !runtime || (project.runtime || "python") === runtime;
    return matchesName && matchesRuntime;
  });
}
function updateProjectSelection() {
  const projects = filteredProjects();
  const visibleIds = new Set(projects.map((project) => project.id));
  for (const id of selectedProjectIds) {
    if (!visibleIds.has(id)) selectedProjectIds.delete(id);
  }
  const selectAll = $("#projectSelectAll");
  if (selectAll) {
    selectAll.checked = projects.length > 0 && selectedProjectIds.size === projects.length;
    selectAll.indeterminate = selectedProjectIds.size > 0 && !selectAll.checked;
    selectAll.disabled = projectBatchRunning || projects.length === 0;
  }
  const actions = $("#projectBatchActions");
  if (actions) {
    actions.hidden = selectedProjectIds.size === 0;
    actions.querySelectorAll("button").forEach((button) => (button.disabled = projectBatchRunning));
  }
  document.querySelectorAll(".project-select").forEach((checkbox) => {
    checkbox.checked = selectedProjectIds.has(Number(checkbox.dataset.projectId));
    checkbox.disabled = projectBatchRunning;
  });
}
function toggleProjectSelection(id, checked) {
  if (projectBatchRunning) return;
  if (checked) selectedProjectIds.add(id);
  else selectedProjectIds.delete(id);
  updateProjectSelection();
}
function openProjectRow(event, id) {
  if (event.target.closest("button, a, input, select, textarea, label, .row-actions")) return;
  if (!window.getSelection()?.toString()) details(id);
}
function toggleAllProjects(checked) {
  if (projectBatchRunning) return;
  selectedProjectIds.clear();
  if (checked) filteredProjects().forEach((project) => selectedProjectIds.add(project.id));
  updateProjectSelection();
}
function renderProjects() {
  const target = $("#projects");
  if (!target) return;
  const projects = filteredProjects();
  target.innerHTML = projects.length
    ? projects.map(card).join("")
    : `<tr><td colspan="7" class="empty-row">${projectList.length ? "无匹配项目" : "暂无项目，点击“新建项目”添加"}</td></tr>`;
  updateProjectSelection();
}
function filterProjects() {
  selectedProjectIds.clear();
  renderProjects();
}
async function batchProjectAction(action) {
  const label = { start: "启动", stop: "停止", restart: "重启" }[action];
  if (!label || projectBatchRunning) return;
  const projects = filteredProjects().filter((project) => selectedProjectIds.has(project.id));
  if (!projects.length) return;
  projectBatchRunning = true;
  updateProjectSelection();
  let succeeded = 0;
  const failures = [];
  try {
    for (const project of projects) {
      try {
        await api(`/api/projects/${project.id}/action/${action}`, {
          method: "POST",
          body: JSON.stringify({}),
        });
        succeeded++;
      } catch (e) {
        failures.push(`${project.name}：${e.message}`);
      }
    }
    toast(`${label}完成：成功 ${succeeded} 个${failures.length ? `，失败 ${failures.length} 个（${failures.join("；")}）` : ""}`, failures.length ? "error" : "success");
    await refresh();
    if (["start", "restart"].includes(action)) setTimeout(refresh, 1200);
  } finally {
    projectBatchRunning = false;
    updateProjectSelection();
  }
}
async function loadTmuxSessions() {
  const target = $("#tmuxSessions");
  if (!target) return;
  try {
    const result = await api("/api/tmux/sessions");
    const tmuxSessions = result.sessions;
    target.innerHTML = tmuxSessions.length
      ? tmuxSessions
          .map(
            (session) =>
              `<article class="tmux-card">` +
              `<div class="tmux-card-head">` +
              `<div>` +
              `<b>${esc(session.project_name || "全局 Shell")}</b>` +
              `<small>${esc(session.name)}</small>` +
              `</div>` +
              `<span class="status running">${session.kind === "dependencies" ? "依赖更新中…" : session.attached ? "已连接" : "后台运行"}</span>` +
              `</div>` +
              `<div class="tmux-meta">` +
              `<span>` +
              `<i class="bi bi-grid-1x2"></i> ${session.windows} 个窗口</span>` +
              `<span>` +
              `<i class="bi bi-folder2-open"></i> ${esc(session.root_path || "用户主目录")}</span>` +
              `<span>` +
              `<i class="bi bi-clock"></i> ${esc(session.created_at || "-")}</span>` +
              `</div>` +
              `<div class="tmux-actions">${
                session.project_id
                  ? `<button class="btn btn-outline-primary btn-sm" onclick="navigate('detail/${session.project_id}/terminal')"><i class="bi bi-terminal"></i> ${session.kind === "dependencies" ? "查看依赖更新" : "打开终端"}</button>`
                  : ""
              }<button class="icon-button danger" title="关闭会话" aria-label="关闭会话" onclick="closeTmuxSession('${esc(session.name)}')">` +
              `<i class="bi bi-trash3"></i>` +
              `</button>` +
              `</div></article>`,
          )
          .join("")
      : '<section class="content-card tmux-empty"><i class="bi bi-terminal"></i><p>暂无项目终端会话</p></section>';
  } catch (e) {
    target.innerHTML = `<section class="content-card tmux-empty text-danger">${esc(e.message)}</section>`;
  }
}
async function closeTmuxSession(name) {
  if (!confirm(`关闭会话「${name}」？运行中的命令也会停止。`)) return;
  try {
    await api(`/api/tmux/sessions/${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
    toast("终端会话已关闭");
    await loadTmuxSessions();
  } catch (e) {
    toast(e.message, "error");
  }
}
function updateStorageDeleteButton() {
  const selected = document.querySelectorAll(".storage-log-select:checked").length;
  const button = $("#deleteStorageLogsButton");
  if (button) {
    button.disabled = !selected;
    button.textContent = selected ? `删除选中（${selected}）` : "删除选中";
  }
}
function toggleAllStorageLogs(checked) {
  document.querySelectorAll(".storage-log-select").forEach((item) => (item.checked = checked));
  updateStorageDeleteButton();
}
function toggleStorageLogSelection() {
  const checks = [...document.querySelectorAll(".storage-log-select")];
  const selectAll = $("#storageSelectAll");
  if (selectAll) selectAll.checked = checks.length > 0 && checks.every((item) => item.checked);
  updateStorageDeleteButton();
}
function resetStorageFilters() {
  $("#storageProjectFilter").value = "";
  $("#storageTypeFilter").value = "";
  storageSort = "size_desc";
  storagePage = 1;
  loadStorageLogs();
}
function resetStorageLogPage() {
  storagePage = 1;
  loadStorageLogs();
}
function toggleStorageSizeSort() {
  storageSort = storageSort === "size_desc" ? "size_asc" : "size_desc";
  storagePage = 1;
  loadStorageLogs();
}
function setStoragePage(page) {
  storagePage = page;
  loadStorageLogs();
}
async function loadStorageLogs() {
  const target = $("#storageLogs");
  const projectFilter = $("#storageProjectFilter");
  if (!target || !projectFilter) return;
  const selectedProject = projectFilter.value;
  projectFilter.innerHTML = `<option value="">全部项目</option>${projectList.map((project) => `<option value="${project.id}">${esc(project.name)}</option>`).join("")}`;
  projectFilter.value = selectedProject;
  const kind = $("#storageTypeFilter")?.value || "";
  const params = new URLSearchParams({
    kind,
    sort: storageSort,
    page: storagePage,
    page_size: 20,
  });
  if (projectFilter.value) params.set("project_id", projectFilter.value);
  try {
    const result = await api(`/api/storage/logs?${params}`);
    const storageLogEntries = result.items;
    storagePage = result.page;
    target.innerHTML = storageLogEntries.length
      ? storageLogEntries
          .map(
            (item) =>
              `<tr>` +
              `<td>` +
              `<input class="storage-log-select" type="checkbox" value="${esc(item.name)}" aria-label="选择 ${esc(item.name)}" onchange="toggleStorageLogSelection()"></td>` +
              `<td>${esc(item.project_name)}</td>` +
              `<td>${esc(item.kind_label)}</td>` +
              `<td>${fileSize(item.size)}</td>` +
              `<td>${esc(item.updated_at)}</td>` +
              `<td class="mono">${esc(item.name)}</td>` +
              `</tr>`,
          )
          .join("")
      : '<tr><td colspan="6" class="empty-row">无匹配日志</td></tr>';
    const selectAll = $("#storageSelectAll");
    if (selectAll) selectAll.checked = false;
    document.querySelectorAll(".storage-sort-icon i").forEach((icon) => icon.classList.toggle("active", icon.dataset.direction === (storageSort === "size_asc" ? "asc" : "desc")));
    const totalPages = Math.max(1, Math.ceil(result.total / result.page_size));
    $("#storagePaginationInfo").textContent = `共 ${result.total} 条，第 ${result.page} / ${totalPages} 页`;
    $("#storagePagination").innerHTML =
      `<button class="btn btn-outline-secondary btn-sm" type="button" onclick="setStoragePage(${result.page - 1})" ${result.page <= 1 ? "disabled" : ""}>上一页` +
      `</button>` +
      `<button class="btn btn-outline-secondary btn-sm" type="button" onclick="setStoragePage(${result.page + 1})" ${result.page >= totalPages ? "disabled" : ""}>下一页` +
      `</button>`;
    updateStorageDeleteButton();
  } catch (e) {
    target.innerHTML = `<tr><td colspan="6" class="empty-row text-danger">${esc(e.message)}</td></tr>`;
  }
}
async function deleteSelectedStorageLogs() {
  const names = [...document.querySelectorAll(".storage-log-select:checked")].map((item) => item.value);
  if (!names.length) return;
  if (!confirm(`确认删除选中的 ${names.length} 个日志文件吗？此操作不可恢复。`)) return;
  try {
    const result = await api("/api/storage/logs/delete", {
      method: "POST",
      body: JSON.stringify({
        names,
      }),
    });
    toast(`已删除 ${result.deleted} 个日志文件`);
    await loadStorageLogs();
  } catch (e) {
    toast(e.message, "error");
  }
}
function setupProjectTerminal(projectId, sessionType = "project") {
  if (currentDetailTab(projectId) !== "terminal") return;
  if (!terminal) openTerminal(projectId, sessionType);
  if (sessionType === "dependencies") watchDependencyUpdate(projectId, $("#terminalScreen"));
}
async function watchDependencyUpdate(projectId, screen) {
  const isCurrentTerminal = () => screen?.isConnected && currentDetailTab(projectId) === "terminal";
  if (!isCurrentTerminal()) return;
  try {
    const result = await api(`/api/projects/${projectId}/dependency-update`);
    if (!isCurrentTerminal()) return;
    if (!result.dependency_updating) {
      const project = projectList.find((item) => item.id === projectId);
      if (project) {
        Object.assign(project, result);
        $("#projectDetailStatus").innerHTML = status(project);
        $("#projectDetailStartStop").innerHTML = projectDetailStartStop(project);
        renderProjects();
      }
      return;
    }
  } catch (e) {
    console.error(e);
  }
  if (isCurrentTerminal()) dependencyStatusTimer = setTimeout(() => watchDependencyUpdate(projectId, screen), 1000);
}
function closeTerminal() {
  clearTimeout(dependencyStatusTimer);
  dependencyStatusTimer = null;
  if (terminalSocket) terminalSocket.disconnect();
  terminalSocket = null;
  terminalConnectionReady = false;
  if (terminal) terminal.dispose();
  terminal = null;
  terminalFitAddon = null;
}
function terminalCellSize() {
  const dimensions = terminal?._core?._renderService?.dimensions?.css?.cell;
  return {
    width: dimensions?.width || terminalFontSize * 0.6,
    height: dimensions?.height || terminalFontSize * 1.2,
  };
}
function syncTerminalPanelHeight() {
  const card = $(".terminal-card");
  if (!card) return;
  if (!terminalRows) {
    card.style.removeProperty("height");
    card.style.removeProperty("min-height");
    return;
  }
  const { height: cellHeight } = terminalCellSize();
  // 让可见区域与设置的行数一致；28px 是终端卡片上下内边距。
  card.style.height = `${Math.ceil(terminalRows * cellHeight) + 28}px`;
  card.style.minHeight = "0";
}
function resizeTerminal() {
  const screen = $("#terminalScreen");
  if (!terminal || !screen) return;
  syncTerminalPanelHeight();
  if (!terminalColumns && !terminalRows && terminalFitAddon) {
    terminalFitAddon.fit();
    if (terminalSocket?.connected && terminalConnectionReady)
      terminalSocket.emit("terminal_resize", {
        cols: terminal.cols,
        rows: terminal.rows,
      });
    updateTerminalControls();
    return;
  }
  const { width: cellWidth, height: cellHeight } = terminalCellSize();
  const cols = terminalColumns || Math.max(1, Math.floor(screen.clientWidth / cellWidth));
  const rows = terminalRows || Math.max(1, Math.floor(screen.clientHeight / cellHeight));
  terminal.resize(cols, rows);
  if (terminalSocket?.connected && terminalConnectionReady)
    terminalSocket.emit("terminal_resize", {
      cols,
      rows,
    });
  updateTerminalControls();
}
function updateTerminalControls() {
  const font = $("#terminalFontSize");
  const columns = $("#terminalColumns");
  const rows = $("#terminalRows");
  if (font) font.value = terminalFontSize;
  if (columns && terminal) columns.value = terminal.cols;
  if (rows && terminal) rows.value = terminal.rows;
}
function setTerminalFont(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size <= 0) return updateTerminalControls();
  terminalFontSize = size;
  localStorage.setItem("release-lite-terminal-font-size", terminalFontSize);
  if (terminal) terminal.options.fontSize = terminalFontSize;
  setTimeout(resizeTerminal, 0);
}
function adjustTerminalFont(delta) {
  setTerminalFont(terminalFontSize + delta);
}
function adjustTerminalWindow(columnsDelta, rowsDelta) {
  const screen = $("#terminalScreen");
  if (!terminal || !screen) return;
  terminalColumns = Math.min(TERMINAL_MAX_COLUMNS, Math.max(1, (terminalColumns || terminal.cols || Math.floor(screen.clientWidth / 9)) + columnsDelta));
  terminalRows = Math.min(TERMINAL_MAX_ROWS, Math.max(1, (terminalRows || terminal.rows || Math.floor(screen.clientHeight / 18)) + rowsDelta));
  resizeTerminal();
}
function setTerminalWindow() {
  const columns = Number($("#terminalColumns")?.value);
  const rows = Number($("#terminalRows")?.value);
  if (!Number.isFinite(columns) || columns <= 0 || !Number.isFinite(rows) || rows <= 0) return updateTerminalControls();
  terminalColumns = Math.min(TERMINAL_MAX_COLUMNS, Math.floor(columns));
  terminalRows = Math.min(TERMINAL_MAX_ROWS, Math.floor(rows));
  if (columns > TERMINAL_MAX_COLUMNS || rows > TERMINAL_MAX_ROWS) toast(`终端最大支持 ${TERMINAL_MAX_COLUMNS} 列 × ${TERMINAL_MAX_ROWS} 行`, "info");
  resizeTerminal();
}
function resetTerminalWindow() {
  terminalColumns = null;
  terminalRows = null;
  resizeTerminal();
}
function openTerminal(projectId, sessionType = "project") {
  const screen = $("#terminalScreen");
  if (!screen) return;
  const missing = [];
  if (typeof Terminal === "undefined") missing.push("终端组件");
  if (typeof io === "undefined") missing.push("连接组件");
  if (missing.length) return toast(`${missing.join("、")}加载失败，请刷新页面`, "error");
  closeTerminal();
  screen.innerHTML = "";
  terminal = new Terminal({
    cursorBlink: true,
    scrollback: 10000,
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
    fontSize: terminalFontSize,
    lineHeight: 1.2,
    theme: {
      background: "#101828",
      foreground: "#d0d5dd",
      cursor: "#f2f4f7",
    },
  });
  if (typeof FitAddon !== "undefined") {
    terminalFitAddon = new FitAddon.FitAddon();
    terminal.loadAddon(terminalFitAddon);
  }
  terminal.open(screen);
  screen.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      event.stopPropagation();
    },
    {
      passive: false,
      capture: true,
    },
  );
  terminal.write("\x1b[36m正在连接终端…\x1b[0m\r\n");
  terminalSocket = io();
  terminalSocket.on("connect", () => {
    terminalConnectionReady = false;
    resizeTerminal();
    terminalSocket.emit("terminal_open", {
      project_id: projectId,
      session_type: sessionType,
      cols: terminal.cols,
      rows: terminal.rows,
    });
  });
  terminalSocket.on("terminal_ready", (data) => {
    terminalConnectionReady = true;
    terminal.write(`\x1b[32m已连接会话：${data.session}\x1b[0m\r\n`);
  });
  terminalSocket.on("terminal_output", (data) => terminal.write(data.data));
  terminalSocket.on("terminal_error", (data) => {
    terminal.write(`\r\n\x1b[31m${data.message}\x1b[0m\r\n`);
    toast(data.message, "error");
  });
  terminalSocket.on("terminal_closed", () => {
    terminalConnectionReady = false;
    const message = sessionType === "dependencies" ? "依赖更新终端连接已断开。" : "连接已断开，会话仍在后台运行。";
    terminal.write(`\r\n\x1b[33m${message}\x1b[0m\r\n`);
  });
  terminal.onData((data) =>
    terminalSocket?.emit("terminal_input", {
      data,
    }),
  );
  terminal.onResize(({ cols, rows }) => {
    if (terminalSocket?.connected && terminalConnectionReady)
      terminalSocket.emit("terminal_resize", {
        cols,
        rows,
      });
  });
  setTimeout(resizeTerminal, 50);
}
async function act(id, a) {
  try {
    const subproject = $("#subprojectSelect")?.value || "";
    const project = projectList.find((item) => item.id === id);
    const detailTab = currentDetailTab(id);
    if (a === "update-dependencies" && project?.process?.running) {
      const confirmed = confirm("停止项目并更新依赖？期间服务不可用，完成后需手动启动。");
      if (!confirmed) return;
      await api(`/api/projects/${id}/action/stop`, {
        method: "POST",
        body: JSON.stringify({
          subproject,
        }),
      });
    }
    const r = await api(`/api/projects/${id}/action/${a}`, {
      method: "POST",
      body: JSON.stringify({
        subproject,
      }),
    });
    if (r.deployment_id) toast("代码更新已开始");
    if (r.dependency_update) toast("依赖更新已开始");
    await refresh();
    if ($("#detail-page").classList.contains("active") && a !== "deploy") details(id, detailTab, true);
    if (["start", "restart"].includes(a)) {
      setTimeout(async () => {
        await refresh();
        if ($("#detail-page").classList.contains("active")) details(id, detailTab, true);
      }, 1200);
    }
  } catch (e) {
    toast(e.message, "error");
  }
}
async function details(id, tab = "info", fromRoute = false) {
  if (!fromRoute) return navigate(`detail/${id}/${tab}`);
  const p = projectList.find((x) => x.id === id);
  if (!p) return;
  const [run, dep, summary, errors] = await Promise.all([
    api(`/api/projects/${id}/logs/runtime`),
    api(`/api/projects/${id}/deployments`),
    api(`/api/projects/${id}/logs/summary`),
    tab === "errors" ? api(`/api/projects/${id}/diagnostics`) : null,
  ]);
  if (tab === "errors") {
    if (currentDetailTab(id) !== tab) return;
    updateProjectDiagnosticErrorCount(id, errors.items);
  }
  renderDetail(p, tab, run.text, dep, summary, false, errors?.items, errors?.root_path);
  activatePage("detail");
}
function openEditor(id, fromRoute = false) {
  if (!fromRoute) return navigate(id ? `detail/${id}/config` : "detail/new/config");
  if (id) return details(id, "config", true);
  renderDetail(
    {
      id: "",
      name: "",
      root_path: "",
      branch: "main",
      start_command: "",
      stop_command: "",
      pre_deploy_hook: "",
      post_deploy_hook: "",
      env_vars: "",
      git_webhook_secret: "",
      auto_deploy: 0,
      auto_restart: 0,
      is_git: 1,
      runtime: "generic",
      python_executable: "python3",
      venv_path: ".venv",
      requirements_file: "requirements.txt",
      auto_install_dependencies: 1,
      node_version: "",
      node_dependency_command: "",
      subprojects_enabled: 0,
      subprojects: "",
      process: {
        running: false,
      },
    },
    "config",
    "",
    [],
    {
      runtime_size: 0,
      deploy_size: 0,
      dependencies_size: 0,
    },
    true,
  );
  activatePage("detail");
}
function projectDetailStartStop(project) {
  if (project.dependency_updating) {
    return `<button class="icon-button start-button" title="依赖更新中，不能启动" aria-label="依赖更新中，不能启动" disabled><i class="bi bi-play-circle"></i></button>`;
  }
  return project.process?.running
    ? `<button class="icon-button stop-button" title="停止" aria-label="停止" onclick="act(${project.id},'stop')"><i class="bi bi-stop-circle"></i></button>`
    : `<button class="icon-button start-button" title="启动" aria-label="启动" onclick="act(${project.id},'start')"><i class="bi bi-play-circle"></i></button>`;
}
function renderDetail(p, tab, runtime, deps, logSummary, isNew, diagnostics = [], diagnosticRootPath = p.root_path) {
  closeTerminal();
  const x = p.process || {};
  if (tab === "terminal" && !x.running && !p.dependency_updating) tab = "info";
  const history =
    p.is_git && deps.length
      ? deps
          .map(
            (d) =>
              `<div class="deploy">` +
              `<b>${esc(d.action)} · ${esc(d.status)}</b> ${esc(d.revision || "-")} ` +
              `<small>${esc(d.started_at)}</small> ${d.status === "success" ? `<button onclick="rollback(${p.id},${d.id})">回退到此版本</button>` : ""}<br>` +
              `<span class="muted">${esc(d.message || "")}</span>` +
              `</div>`,
          )
          .join("")
      : '<p class="muted">暂无代码更新记录</p>';
  const subprojectOptions = parseSubprojectOptions(p.subprojects);
  const hasSubprojects = Boolean(p.subprojects_enabled);
  const selectedSubproject = subprojectOptions.find((item) => item.command === x.subproject);
  const preferredSubproject = subprojectOptions.find((item) => item.command === currentDetailSubproject(p.id))?.command || x.subproject;
  const subprojectControl = hasSubprojects
    ? `<select id="subprojectSelect" class="form-select subproject-picker" aria-label="选择子项目">${subprojectOptions.map((item) => `<option value="${esc(item.command)}" ${item.command === preferredSubproject ? "selected" : ""}>${esc(item.display)}</option>`).join("")}</select>`
    : "";
  const actionSize = hasSubprojects ? "" : " btn-sm";
  const updating = p.dependency_updating;
  const updateDependencies =
    p.runtime === "node" && String(p.node_dependency_command || "").trim()
      ? `<button class="btn btn-outline-secondary${actionSize}" ${updating ? "disabled" : `onclick="act(${p.id},'update-dependencies')"`}>${updating ? "依赖更新中…" : "更新依赖"}</button>`
      : "";
  const runActions = !isNew
    ? `<div class="runtime-actions">` +
      `<div class="runtime-actions-left ${hasSubprojects ? "has-subprojects" : ""}">${subprojectControl}${
        x.running
          ? `<button class="btn btn-outline-danger${actionSize}" onclick="act(${p.id},'stop')"><i class="bi bi-stop-circle"></i> 停止</button>`
          : `<button class="btn btn-outline-success${actionSize}" ${updating ? "disabled" : `onclick="act(${p.id},'start')"`}><i class="bi bi-play-circle"></i> 启动</button>`
      }<button class="btn btn-outline-primary${actionSize}" ${updating ? "disabled" : `onclick="act(${p.id},'restart')"`}>` +
      `<i class="bi bi-arrow-clockwise"></i> 重启` +
      `</button>${updateDependencies}</div>` +
      `</div>`
    : "";
  const gitInfo = p.is_git ? `<div><small>Git 分支</small><b>${esc(p.branch || "main")}</b></div>` : "";
  const subprojectInfo = hasSubprojects ? `<div><small>当前子项目</small><b>${esc(selectedSubproject?.display || x.subproject || "-")}</b></div>` : "";
  const info =
    `${runActions}<div class="detail-overview">` +
    `<div>` +
    `<small>项目名称</small>` +
    `<b>${esc(p.name || "未命名项目")}</b>` +
    `</div>` +
    `<div>` +
    `<small>运行状态</small>${status(p)}</div>${subprojectInfo}<div>` +
    `<small>运行环境</small>` +
    `<b>${runtimeLabel(p.runtime, p.node_version)}</b>` +
    `</div>${gitInfo}<div>` +
    `<small>项目目录</small>` +
    `<b class="mono">${esc(p.root_path || "-")}</b>` +
    `</div>` +
    `<div>` +
    `<small>运行进程</small>` +
    `<b>PID ${x.pid || "-"} · CPU ${x.cpu || 0}% · ${bytes(x.memory)}</b>` +
    `</div>` +
    `<div>` +
    `<small>监听端口</small>` +
    `<b>${x.ports?.join(", ") || "-"}</b>` +
    `</div>` +
    `<div class="service-addresses">` +
    `<small>服务地址</small>${accessLinks(x.ports || [])}</div>` +
    `</div>${p.is_git ? `<h3>代码更新历史</h3>${history}` : ""}`;
  const webhook = p.id ? `${location.origin}/webhook/${p.id}/${p.webhook_secret}` : "保存项目后自动生成";
  const hasDependencyLog = p.runtime === "node" && String(p.node_dependency_command || "").trim();
  const logs =
    `${p.is_git ? `<p class="muted">Webhook 地址（请妥善保管）</p><div class="log">${esc(webhook)}</div>` : ""}<div class="log-toolbar">` +
    `<span id="activeLogMeta">运行日志 · ${fileSize(logSummary.runtime_size)}</span>` +
    `<button id="clearLogButton" class="icon-button danger" title="清空运行日志" aria-label="清空运行日志" onclick="clearLog('runtime')">` +
    `<i class="bi bi-trash3"></i>` +
    `</button>` +
    `</div>` +
    `<div class="tabs">` +
    `<button onclick="showLog('runtime', ${logSummary.runtime_size})">运行日志` +
    `</button>${p.is_git ? `<button onclick="showLog('deploy', ${logSummary.deploy_size})">代码更新日志</button>` : ""}${hasDependencyLog ? `<button onclick="showLog('dependencies', ${logSummary.dependencies_size || 0})">依赖更新日志</button>` : ""}</div><pre class="log" id="log">${esc(runtime || "暂无运行日志")}</pre>`;
  const canRequestNotifications = window.isSecureContext && "Notification" in window && Notification.permission === "default";
  const diagnosticLevel = projectDiagnosticLevels.get(p.id) || "";
  const errorPanel =
    `<div class="d-flex flex-wrap align-items-center gap-2 mb-3">` +
    `<select class="form-select form-select-sm w-auto me-auto" aria-label="诊断级别" onchange="filterProjectDiagnostics(this.value)">` +
    `<option value="">全部级别</option><option value="warning"${diagnosticLevel === "warning" ? " selected" : ""}>警告</option>` +
    `<option value="error"${diagnosticLevel === "error" ? " selected" : ""}>错误</option></select>` +
    (canRequestNotifications ? `<button type="button" class="btn btn-outline-secondary btn-sm" onclick="enableProjectErrorBrowserNotifications(this)">开启浏览器通知</button>` : "") +
    `</div><div class="table-responsive"><table class="table align-middle mb-0" aria-label="本次运行诊断">` +
    `<thead class="table-light"><tr><th scope="col" class="text-nowrap">级别</th><th scope="col">描述</th>` +
    `<th scope="col">文件位置</th><th scope="col" class="text-nowrap">发现时间</th></tr></thead>` +
    `<tbody id="projectDiagnosticRows"></tbody></table></div>`;
  const terminal =
    !isNew && (x.running || updating)
      ? `<div class="terminal-toolbar">` +
        `<span class="muted">tmux 分屏：<code>Ctrl-b</code> 后按 <code>%</code>（纵向）或 <code>"</code>（横向）</span>` +
        `<div class="terminal-display-controls">` +
        `<span>字号</span>` +
        `<button class="icon-button" title="缩小字号" onclick="adjustTerminalFont(-1)">` +
        `<i class="bi bi-dash-lg"></i>` +
        `</button>` +
        `<input id="terminalFontSize" class="terminal-number-input" type="number" min="1" value="${terminalFontSize}" onchange="setTerminalFont(this.value)">` +
        `<button class="icon-button" title="放大字号" onclick="adjustTerminalFont(1)">` +
        `<i class="bi bi-plus-lg"></i>` +
        `</button>` +
        `<span class="terminal-control-divider"></span>` +
        `<span>终端尺寸</span>` +
        `<button class="icon-button" title="缩窄窗口" onclick="adjustTerminalWindow(-10,0)">` +
        `<i class="bi bi-arrows-collapse-horizontal"></i>` +
        `</button>` +
        `<input id="terminalColumns" class="terminal-number-input terminal-dimension-input" type="number" min="1" max="${TERMINAL_MAX_COLUMNS}" placeholder="列" onchange="setTerminalWindow()">` +
        `<span>×</span>` +
        `<input id="terminalRows" class="terminal-number-input terminal-dimension-input" type="number" min="1" max="${TERMINAL_MAX_ROWS}" placeholder="行" onchange="setTerminalWindow()">` +
        `<button class="icon-button" title="加宽窗口" onclick="adjustTerminalWindow(10,0)">` +
        `<i class="bi bi-arrows-expand-horizontal"></i>` +
        `</button>` +
        `<button class="icon-button" title="降低窗口" onclick="adjustTerminalWindow(0,-5)">` +
        `<i class="bi bi-arrows-collapse-vertical"></i>` +
        `</button>` +
        `<button class="icon-button" title="加高窗口" onclick="adjustTerminalWindow(0,5)">` +
        `<i class="bi bi-arrows-expand-vertical"></i>` +
        `</button>` +
        `<button class="action-link terminal-auto-size" onclick="resetTerminalWindow()">填满面板` +
        `</button>` +
        `</div>` +
        `</div>` +
        `<section class="terminal-card">` +
        `<div id="terminalScreen">` +
        `</div>` +
        `</section>`
      : "";
  const topRefresh = !isNew ? `<button class="btn btn-outline-secondary btn-sm" onclick="refreshProjectDetail(${p.id})">刷新</button>` : "";
  const topDeploy = !isNew && p.is_git ? `<button class="btn btn-primary btn-sm" onclick="act(${p.id},'deploy')">更新代码</button>` : "";
  const subproject = currentDetailSubproject(p.id);
  currentPinTarget = !isNew
    ? { route: `detail/${p.id}/${tab}${subproject ? `?subproject=${encodeURIComponent(subproject)}` : ""}`, label: `${p.name}-${detailTabLabels[tab]}` }
    : null;
  $("#details").innerHTML =
    `<div class="detail-topline">` +
    `<div>` +
    `<b>${esc(p.name || "新建项目")}</b>${!isNew ? `<span id="projectDetailStatus" role="status">${status(p)}</span>` : ""}</div>${!isNew ? `<div class="detail-topline-actions"><span id="detailPinButton"></span><span id="projectDetailStartStop">${projectDetailStartStop(p)}</span>${topRefresh}${topDeploy}</div>` : ""}</div>` +
    `<nav class="detail-tabs">` +
    `<button class="detail-tab ${tab === "info" ? "active" : ""}" onclick="showDetailTab('info')">项目信息` +
    `</button>` +
    `<button class="detail-tab ${tab === "config" ? "active" : ""}" onclick="showDetailTab('config')">项目配置` +
    `</button>` +
    `<button class="detail-tab ${tab === "logs" ? "active" : ""}" onclick="showDetailTab('logs')">日志` +
    `</button>${!isNew ? `<button class="detail-tab ${tab === "errors" ? "active" : ""}" onclick="showDetailTab('errors')">告警管理<span id="projectDetailDiagnosticCount" class="diagnostic-count-badge" data-project-id="${p.id}" aria-hidden="true" hidden></span></button>` : ""}${
      !isNew && (x.running || updating)
        ? `<button class="detail-tab ${tab === "terminal" ? "active" : ""}" onclick="showDetailTab('terminal')">${updating ? "依赖更新终端" : "终端"}</button>`
        : ""
    }</nav>` +
    `<section class="detail-panel ${tab === "info" ? "active" : ""}" data-tab="info">${info}</section>` +
    `<section class="detail-panel ${tab === "config" ? "active" : ""}" data-tab="config">${ProjectForms.render(p, isNew)}</section>` +
    `<section class="detail-panel ${tab === "logs" ? "active" : ""}" data-tab="logs">${logs}</section>` +
    (tab === "errors" ? `<section class="detail-panel active" data-tab="errors">${errorPanel}</section>` : "") +
    (!isNew && (x.running || updating) ? `<section class="detail-panel ${tab === "terminal" ? "active" : ""}" data-tab="terminal">${terminal}</section>` : "");
  renderCurrentPinButton();
  renderProjectDiagnosticCounts();
  projectDiagnosticsView = tab === "errors" ? {
    id: p.id,
    rootPath: diagnosticRootPath || "",
    body: $("#projectDiagnosticRows"),
    items: diagnostics,
    signature: JSON.stringify(diagnostics),
  } : null;
  if (projectDiagnosticsView) {
    const view = projectDiagnosticsView;
    const handleRow = (event) => {
      const row = event.target.closest("[data-diagnostic-index]");
      if (!row) return;
      const index = Number(row.dataset.diagnosticIndex);
      const item = view.visibleItems[index];
      const source = projectDiagnosticSource(item);
      if (event.target.closest(".diagnostic-file")) {
        if (event.type === "contextmenu" && !event.ctrlKey) return;
        event.preventDefault();
        useProjectDiagnosticFile(event, source, view.rootPath);
      } else if (event.type === "click" && (event.detail === 0 || !window.getSelection()?.toString())) {
        openProjectDiagnosticDrawer(view, index, row.querySelector(".diagnostic-summary"));
      }
    };
    view.body.onclick = handleRow;
    view.body.oncontextmenu = handleRow;
    renderProjectDiagnosticRows(view);
  }
  setupProjectOptions();
  if (!isNew && (x.running || updating) && tab === "terminal") setTimeout(() => setupProjectTerminal(p.id, updating ? "dependencies" : "project"), 0);
}
function accessLinks(ports) {
  if (!ports.length) return '<span class="muted">未检测到监听端口</span>';
  return ports
    .map(
      (port) =>
        `<div class="access-links"><a href="http://localhost:${port}" target="_blank" rel="noreferrer">localhost:${port}</a><a href="http://${esc(serverInfo.local_ip || "127.0.0.1")}:${port}" target="_blank" rel="noreferrer">${esc(serverInfo.local_ip || "127.0.0.1")}:${port}</a>` +
        `</div>`,
    )
    .join("");
}
function setupProjectOptions() {
  toggleRuntimeConfig();
  toggleSubprojectsConfig();
  toggleGitProject();
}
function toggleRuntimeConfig() {
  const runtime = $("#runtime")?.value || "python";
  $("#pythonRuntimeFields").hidden = runtime !== "python";
  $("#nodeRuntimeFields").hidden = runtime !== "node";
  $("#genericRuntimeHint").hidden = runtime !== "generic";
  if (runtime === "node") loadNodeVersions();
}
function toggleSubprojectsConfig() {
  const enabled = $("#subprojects_enabled")?.checked;
  const field = $("#subprojectsField");
  const input = $("#subprojects");
  const scriptsDiscovery = $("#scriptsDiscovery");
  if (field) field.hidden = !enabled;
  if (input) input.required = enabled;
  if (scriptsDiscovery) scriptsDiscovery.hidden = enabled;
}
async function loadNodeVersions() {
  const select = $("#node_version");
  if (!select || select.dataset.loaded) return;
  select.dataset.loaded = "true";
  const selectedVersion = select.value;
  try {
    const data = await api("/api/node-versions");
    const options = data.versions.length
      ? data.versions.map((version) => `<option value="${esc(version)}" ${version === selectedVersion ? "selected" : ""}>${esc(version)}</option>`).join("")
      : "";
    select.innerHTML = `<option value="">系统默认</option>${options}`;
    if (!data.versions.length) toast("未找到已安装的 Node.js 版本", "error");
  } catch (e) {
    delete select.dataset.loaded;
    toast(e.message, "error");
  }
}
function runtimeLabel(runtime, nodeVersion = "") {
  if (runtime === "node") return `Node.js${nodeVersion ? " " + esc(nodeVersion) : "（系统默认）"}`;
  return (
    {
      python: "Python",
      generic: "通用命令行",
    }[runtime] || "Python"
  );
}
function toggleGitProject() {
  const nonGit = $("#non_git")?.checked;
  document.querySelectorAll(".git-config-field").forEach((field) => (field.hidden = nonGit));
}
async function browseDirectories(path = "") {
  const picker = $("#directoryPicker");
  const dialog = $("#directoryDialog");
  if (!dialog.open) dialog.showModal();
  const addressInput = (value = "") =>
    `<input id="directoryPathInput" class="directory-path-input" type="text" value="${esc(value)}" data-path="${esc(value)}" placeholder="输入服务器目录" aria-label="服务器目录" onblur="browseDirectoryFromInput()" onkeydown="if (event.key === 'Enter') this.blur()">`;
  try {
    const data = await api("/api/directories" + (path ? "?path=" + encodeURIComponent(path) : ""));
    const rootButtons = data.roots.map((root) => `<button type="button" class="directory-root" onclick="browseDirectories('${esc(root)}')">${esc(root)}</button>`).join("");
    if (!data.path) {
      picker.innerHTML = `<div class="directory-picker-title">选择目录</div><div class="directory-roots">${rootButtons}</div>`;
      return;
    }
    const parent = data.parent ? `<button type="button" class="directory-nav" onclick="browseDirectories('${esc(data.parent)}')">..</button>` : "";
    const folders = data.directories.length
      ? data.directories
          .map((item) => `<button type="button" class="directory-item" onclick="browseDirectories('${esc(item.path)}')"><i class="bi bi-folder"></i> ${esc(item.name)}</button>`)
          .join("")
      : '<span class="muted">暂无子目录</span>';
    picker.innerHTML =
      `<div class="directory-picker-head">${addressInput(data.path)}<button type="button" class="btn btn-primary btn-sm" onclick="selectDirectory('${esc(data.path)}')">使用此目录` +
      `</button>` +
      `</div>` +
      `<div class="directory-nav-row">${parent}${rootButtons}</div>` +
      `<div class="directory-list">${folders}</div>`;
  } catch (e) {
    picker.innerHTML =
      addressInput(path) +
      `<span class="text-danger">${esc(e.message)}</span>`;
    toast(e.message, "error");
  }
}
function browseDirectoryFromInput() {
  const input = $("#directoryPathInput");
  if (!input || input.value.trim() === input.dataset.path) return;
  browseDirectories(input.value.trim());
}
function selectDirectory(path) {
  $("#root_path").value = path;
  $("#directoryDialog").close();
  toast("已选择项目目录");
}
function showDetailTab(tab) {
  const id = $("#id")?.value || "new";
  const subproject = currentDetailSubproject(id);
  navigate(`detail/${id}/${tab}${subproject ? `?subproject=${encodeURIComponent(subproject)}` : ""}`);
}
async function refreshProjectDetail(id) {
  await refresh();
  await details(id, currentDetailTab(id), true);
  toast("项目信息已刷新");
}
async function loadScripts() {
  const root = $("#root_path").value;
  if (!root) return toast("请先填写项目目录", "error");
  try {
    const list = await api("/api/discover-scripts", {
      method: "POST",
      body: JSON.stringify({
        root_path: root,
      }),
    });
    $("#scriptSelect").innerHTML = '<option value="">选择启动脚本（可选）</option>' + list.map((x) => `<option value="${esc(x)}">${esc(x)}</option>`).join("");
  } catch (e) {
    toast(e.message, "error");
  }
}
function useScript() {
  if ($("#scriptSelect").value) $("#start_command").value = $("#scriptSelect").value;
}
async function saveProject(e) {
  e.preventDefault();
  const data = {};
  [
    "id",
    "name",
    "root_path",
    "branch",
    "start_command",
    "stop_command",
    "pre_deploy_hook",
    "post_deploy_hook",
    "env_vars",
    "git_webhook_secret",
    "runtime",
    "python_executable",
    "venv_path",
    "requirements_file",
    "node_version",
    "node_dependency_command",
    "subprojects",
  ].forEach((k) => (data[k] = $("#" + k).value));
  data.auto_deploy = $("#auto_deploy").checked;
  data.auto_restart = $("#auto_restart").checked;
  data.subprojects_enabled = $("#subprojects_enabled").checked;
  data.non_git = $("#non_git").checked;
  data.auto_install_dependencies = $("#auto_install_dependencies").checked;
  try {
    const result = await api("/api/projects", {
      method: "POST",
      body: JSON.stringify(data),
    });
    await refresh();
    details(result.id);
  } catch (e) {
    toast(e.message, "error");
  }
}
async function removeProject(id) {
  if (confirm("确定删除此项目的管理配置吗？项目文件不会删除。")) {
    await api("/api/projects/" + id, {
      method: "DELETE",
    });
    showPage("projects");
    refresh();
  }
}
async function showLog(kind, size = 0) {
  const id = $("#id")?.value;
  if (!id) return;
  $("#log").textContent = (await api(`/api/projects/${id}/logs/${kind}`)).text;
  const label =
    {
      runtime: "运行日志",
      deploy: "代码更新日志",
      dependencies: "依赖更新日志",
    }[kind] || "日志";
  $("#activeLogMeta").textContent = `${label} · ${fileSize(size)}`;
  const clear = $("#clearLogButton");
  clear.title = `清空${label}`;
  clear.setAttribute("aria-label", `清空${label}`);
  clear.setAttribute("onclick", `clearLog('${kind}')`);
}
async function clearLog(kind) {
  const id = $("#id")?.value;
  if (!id) return;
  const label =
    {
      runtime: "运行日志",
      deploy: "代码更新日志",
      dependencies: "依赖更新日志",
    }[kind] || "日志";
  if (!confirm(`确认清空${label}吗？此操作不可恢复。`)) return;
  try {
    await api(`/api/projects/${id}/logs/${kind}/clear`, {
      method: "POST",
    });
    toast(`${label}已清空`);
    if (currentDetailTab(id) === "logs") await details(Number(id), "logs", true);
  } catch (e) {
    toast(e.message, "error");
  }
}
async function rollback(pid, did) {
  if (confirm("确认回退并重新启动？")) {
    await api(`/api/projects/${pid}/rollback/${did}`, {
      method: "POST",
    });
    toast("代码回退已开始");
    details(pid);
  }
}
initializePinnedSettings();
renderPinnedPages();
initializeSidebar();
if (/^#\/?(?:issues|requirements|bugs)(?:[/?]|$)/.test(location.hash)) {
  applyRoute();
  refresh();
} else {
  refresh().then(applyRoute);
}
window.addEventListener("hashchange", applyRoute);
window.addEventListener("resize", resizeTerminal);
setInterval(refresh, 10000);
setInterval(refreshProjectDiagnostics, 2000);
setInterval(MemoryMonitor.refresh, 1000);
setInterval(HomeIssues.refresh, 30000);
