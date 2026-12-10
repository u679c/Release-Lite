/* Issue workspace; the host calls IssueManagement.open(kind, parameters). */
window.IssueManagement = (() => {
  const root = document.querySelector("#issues-page");
  const find = selector => root.querySelector(selector);
  const form = find("#issueFilters");
  const escape = ReleaseLite.escapeHtml;
  const labels = {
    overview: "需求与 Bug 管理",
    requirements: "需求管理",
    bugs: "Bug 管理"
  };
  const bugMenuCount = document.querySelector("#bugMenuCount");
  let bugCountParameters;
  let pendingBugCountRevision = null;
  let bugCountRevision = null;
  let queuedBugCountRevision = null;
  const dateFields = ["created_from", "created_to"];
  let explicitDateFields = new Set();
  const autoSyncControl = find("#issueAutoSync");
  const notificationControl = find("#issueBugNotifications");
  const bugNotifications = BugNotifications.create(notificationControl);
  let observedBugSyncId;
  let notificationSyncId;
  let autoSyncEnabled = false;
  let syncRequestPending = false;
  let latestSyncStatus = null;
  let snapshotStatusPending = false;
  let kind = "overview",
    filters = {},
    page = 1,
    data = null,
    sequence = 0,
    poll = null,
    searchTimer = null;
  let requirementProjects = [],
    activeRequirementProject = "";
  let projectBindings = null,
    bindingProjects = [],
    projectBindingLoading = false,
    projectBindingSaving = false,
    projectBindingModifier = false,
    bindingRequirementProject = "";
  const projectBindingDialog = find("#issueProjectBindingDialog");
  let conditionFilter = {
    logic: "and",
    rules: []
  };
  let preferenceQueue = Promise.resolve(),
    searchSavePending = false,
    openSequence = 0;
  let usingUrlFilters = false;
  let overviewParameters = "";
  let selectedBugId = "",
    restoringBugId = "",
    preserveBugStage = false,
    bugStage = "all",
    submittingBug = null,
    bugDetailKey = "";
  let creatingDiscussion = "";
  const fixPopover = find("#issueBugFixPopover");
  const fixForm = find("#issueBugFixForm");
  const fixDelayButton = find("#issueBugFixDelay");
  let scheduledFixes = {},
    fixClockOffset = 0,
    fixSaving = false,
    fixPollPending = false,
    fixNeedsReload = false,
    fixLastPoll = 0,
    fixRequestSequence = 0;
  let savingRequirementPriority = false;
  const selectedBugs = new Set();
  let bugSelectionScope = "";
  let attachmentViewer = null;
  const collapsedRequirements = new Set();
  const collapsedVersions = new Set();
  const submittingRequirements = new Set();
  let submittingRequirementStatus = "";
  const selectedRequirements = new Set();
  const canSubmitRequirement = row => row.can_submit_testing === true;
  let requirementSelectionScope = "";
  const preferenceKeys = ["q", "include_family", "sort_by", "sort_order", "date_to_today"];
  const conditionFields = ["project", "version", "person", "status", "priority", "environment", "hierarchy", "scope"];
  const urlFilterKeys = [
    "q",
    "created_from",
    "created_to",
    "date_to_today",
    "include_family",
    "version_desc",
    "sort_by",
    "sort_order",
    "dashboard_scope",
    "test_date",
    ...conditionFields
  ];
  const workspace = find("#issueWorkspace");
  const workspaceResizer = find("#issueWorkspaceResizer");
  const workspaceRatioKey = "release-lite-bug-workspace-ratio";
  const defaultWorkspaceRatio = 100 * 1.05 / 2.05;
  const workspaceDesktop = window.matchMedia("(min-width: 1051px)");
  let workspaceRatio = defaultWorkspaceRatio,
    workspaceDrag = null;
  try {
    const savedRatio = Number(localStorage.getItem(workspaceRatioKey));
    if (Number.isFinite(savedRatio) && savedRatio >= 25 && savedRatio <= 75) workspaceRatio = savedRatio;
  } catch {
    /* Keep resizing available when browser storage is restricted. */
  }
  function workspaceBounds() {
    const width = workspace.clientWidth - workspaceResizer.getBoundingClientRect().width;
    const minimum = width > 0 ? Math.max(25, Math.min(50, 320 / width * 100)) : 25;
    return {
      width,
      minimum,
      maximum: 100 - minimum
    };
  }
  function applyWorkspaceRatio() {
    const {
      minimum,
      maximum
    } = workspaceBounds();
    const ratio = Math.max(minimum, Math.min(maximum, workspaceRatio));
    workspace.style.setProperty("--issue-queue-fr", `${ratio}fr`);
    workspace.style.setProperty("--issue-desk-fr", `${100 - ratio}fr`);
    workspaceResizer.setAttribute("aria-valuemin", minimum.toFixed(1));
    workspaceResizer.setAttribute("aria-valuemax", maximum.toFixed(1));
    workspaceResizer.setAttribute("aria-valuenow", ratio.toFixed(1));
    workspaceResizer.setAttribute("aria-valuetext", `表格 ${Math.round(ratio)}%，操作台 ${Math.round(100 - ratio)}%`);
    return ratio;
  }
  function saveWorkspaceRatio() {
    try {
      localStorage.setItem(workspaceRatioKey, String(workspaceRatio));
    } catch {
      /* Retain the current ratio for this page if storage is unavailable. */
    }
  }
  function finishWorkspaceResize() {
    if (!workspaceDrag) return;
    const {
      pointerId
    } = workspaceDrag;
    workspaceDrag = null;
    workspaceResizer.classList.remove("is-dragging");
    document.body.classList.remove("issue-workspace-resizing");
    if (workspaceResizer.hasPointerCapture(pointerId)) workspaceResizer.releasePointerCapture(pointerId);
    saveWorkspaceRatio();
  }
  workspaceResizer.addEventListener(
    "pointerdown",
    event => {
    if (event.button !== 0 || !event.isPrimary || !workspaceDesktop.matches || workspaceDrag) return;
    event.preventDefault();
    workspaceDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      ratio: applyWorkspaceRatio()
    };
    workspaceResizer.setPointerCapture(event.pointerId);
    workspaceResizer.focus({
      preventScroll: true
    });
    workspaceResizer.classList.add("is-dragging");
    document.body.classList.add("issue-workspace-resizing");
  }
  );
  workspaceResizer.addEventListener(
    "pointermove",
    event => {
    if (!workspaceDrag || event.pointerId !== workspaceDrag.pointerId) return;
    const {
      width,
      minimum,
      maximum
    } = workspaceBounds();
    if (width <= 0) return;
    workspaceRatio = Math.max(minimum, Math.min(maximum, workspaceDrag.ratio + (event.clientX - workspaceDrag.startX) / width * 100));
    applyWorkspaceRatio();
  }
  );
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    workspaceResizer.addEventListener(type, event => {
      if (event.pointerId === workspaceDrag?.pointerId) finishWorkspaceResize();
    });
  }
  workspaceResizer.addEventListener(
    "keydown",
    event => {
    if (!workspaceDesktop.matches || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const ratio = applyWorkspaceRatio();
    const {
      minimum,
      maximum
    } = workspaceBounds();
    workspaceRatio = event.key === "Home" ? minimum : event.key === "End" ? maximum : Math.max(minimum, Math.min(maximum, ratio + (event.key === "ArrowLeft" ? -2 : 2)));
    applyWorkspaceRatio();
    saveWorkspaceRatio();
  }
  );
  workspaceResizer.addEventListener("dblclick", () => {
    workspaceRatio = defaultWorkspaceRatio;
    applyWorkspaceRatio();
    saveWorkspaceRatio();
  });
  workspaceDesktop.addEventListener("change", () => {
    finishWorkspaceResize();
    applyWorkspaceRatio();
  });
  window.addEventListener("blur", finishWorkspaceResize);
  const workspaceObserver = new ResizeObserver(() => {
    if (workspaceDesktop.matches && workspace.clientWidth > 0) applyWorkspaceRatio();
  });
  workspaceObserver.observe(workspace);
  applyWorkspaceRatio();
  const dropdownControls = IssueFilterControls.create(form, renderProjectOptions);
  const conditionBuilder = IssueConditionBuilder.create(
    find("#issueConditionRows"),
    value => {
    conditionFilter = value;
    form.elements.condition_logic.value = value.logic;
    dropdownControls.refresh();
    page = 1;
    savePreferences();
    load();
  }
  );
  const date = value => value ? escape(value.slice(0, 10)) : "";
  const names = people => (people || []).map(person => person.name || person.id).join("、");
  const list = values => values?.length ? values.join("、") : "";
  const badge = (value, tone = "") => value ? `<span class="issue-badge ${tone}">${escape(value)}</span>` : "";
  const priorityStyle = value => ReleaseLite.priorityStyle(data?.requirement_priority_colors?.[value]);
  const priorityBadge = (value, label = value) => value ? `<span class="issue-badge issue-priority-tag" data-priority="${escape(value)}" style="${priorityStyle(value)}">${escape(label)}</span>` : "";
  const statusTag = value => value ? `<span class="issue-status-tag" data-status="${escape(value)}">${escape(value)}</span>` : "";
  const testDeadline = row => row.test_deadline ? `<span class="issue-test-deadline" data-tone="${escape(row.test_deadline_tone || "")}">${date(row.test_deadline)}</span>` : "";
  function showActionStatus(element, message, failed = false, reveal = false) {
    element.textContent = message;
    element.classList.toggle("text-danger", failed);
    element.classList.toggle("text-success", !failed);
    if (reveal) element.hidden = false;
  }
  function recordTitle(row) {
    const raw = String(row.title || "无标题").trim();
    const markdown = raw.match(/^\[([\s\S]*)\]\((https?:\/\/[^\s]+)\)$/);
    const title = markdown?.[1] || raw;
    try {
      const url = new URL(markdown?.[2] || row.source_url);
      if (["http:", "https:"].includes(url.protocol)) {
        return `<a class="issue-title-link" href="${escape(url.href)}" target="_blank" rel="noopener noreferrer" data-detail="${escape(row.id)}" title="查看详情 · Ctrl / ⌘ + 点击打开链接">${escape(title)}</a>`;
      }
    } catch {
      /* Records without a valid external URL still open the detail dialog. */
    }
    return `<button class="issue-title-button" type="button" data-detail="${escape(row.id)}">${escape(title)}</button>`;
  }
  const safeLink = (value, label) => {
    if (!value) return "";
    // CLI text URL cells can contain either a plain URL or a Markdown link.
    const url = String(value).match(/^\[[^\]]*\]\((https?:\/\/[^\s]+)\)$/)?.[1] || String(value);
    try {
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol)) return escape(value);
      return `<a href="${escape(parsed.href)}" target="_blank" rel="noopener noreferrer">${escape(label || value)} <i class="bi bi-box-arrow-up-right"></i></a>`;
    } catch {
      return escape(value);
    }
  };
  function mediaAttachments(row) {
    return (row.attachments || []).filter(item => ["image", "video"].includes(item.media_kind) && item.preview_url).map(item => {
      const source = escape(item.preview_url),
        name = escape(item.name || "附件");
      const preview = item.media_kind === "image" ?
        `<button class="issue-media-image" type="button" data-preview-image aria-label="预览图片：${name}"><img src="${source}" alt="${name}" loading="lazy" decoding="async" data-attachment-media></button>` :
        `<video src="${source}" controls playsinline preload="none" aria-label="${name}" data-attachment-media>浏览器不支持播放此视频。</video>`;
      return `<figure class="issue-media">${preview}<figcaption>` +
        `<i class="bi bi-${item.media_kind === "image" ? "image" : "play-circle"}" aria-hidden="true"></i>` +
        `<span>${name}</span>${item.media_kind === "image" ? '<small class="muted">预览图片</small>' : ""}</figcaption>` +
        `<div class="issue-media-error" data-attachment-error hidden><p>附件无法显示，请重试或在飞书查看</p>` +
        `<button type="button" class="btn btn-outline-secondary btn-sm" data-retry-attachment>重试` +
        `</button> ${safeLink(row.source_url, "在飞书查看")}</div></figure>`;
    }).join("") || '<span class="muted">暂无图片或视频附件</span>';
  }
  function previewAttachment(button) {
    if (typeof window.Viewer !== "function") {
      toast("图片预览不可用，请刷新页面", "error");
      return;
    }
    const buttons = [...button.closest(".issue-desk-attachments").querySelectorAll("[data-preview-image]")];
    // Keep the gallery independent of desk updates during background synchronization.
    const gallery = document.createElement("div");
    for (const item of buttons) {
      const source = item.querySelector("img");
      const image = document.createElement("img");
      image.src = source.src;
      image.alt = source.alt;
      gallery.appendChild(image);
    }
    attachmentViewer?.destroy();
    const viewer = new window.Viewer(gallery, {
      toolbar: {
        zoomIn: true,
        zoomOut: true,
        oneToOne: true,
        reset: true,
        prev: true,
        next: true,
        rotateLeft: true,
        rotateRight: true
      },
      hidden() {
        viewer.destroy();
        if (attachmentViewer === viewer) attachmentViewer = null;
        if (button.isConnected) button.focus({
          preventScroll: true
        });
      }
    });
    attachmentViewer = viewer;
    viewer.view(buttons.indexOf(button));
  }
  async function request(url, options) {
    let result = await ReleaseLite.request(url, options);
    let missedChecks = 0;
    while (result.task_id) {
      const taskUrl = `/api/issues/tasks/${encodeURIComponent(result.task_id)}`;
      await new Promise(resolve => setTimeout(resolve, 1000));
      try {
        result = await ReleaseLite.request(taskUrl);
        missedChecks = 0;
      } catch (error) {
        if (!(error instanceof TypeError) || ++missedChecks >= 5) throw error;
      }
    }
    return result;
  }
  function preferenceError(message) {
    find("#issuePreferenceStatus").textContent = message;
    find("#issuePreferenceStatus").hidden = false;
  }
  function savePreferences() {
    if (usingUrlFilters) return Promise.resolve();
    const target = kind;
    const payload = {
      filters: Object.fromEntries(preferenceKeys.filter(key => filters[key] !== undefined).map(key => [key, Array.isArray(filters[key]) ? [...filters[key]] : filters[key]])),
      condition_filter: JSON.parse(JSON.stringify(conditionFilter)),
      requirement_projects: target === "requirements" ? [...requirementProjects] : [],
      active_project: target === "requirements" ? activeRequirementProject : ""
    };
    preferenceQueue = preferenceQueue.then(async () => {
      await request(
        `/api/issues/preferences/${target}`,
        {
        method: "PUT",
        body: JSON.stringify(payload)
      }
      );
      if (kind === target) find("#issuePreferenceStatus").hidden = true;
    }).catch(error => preferenceError(`${labels[target]}筛选保存失败：${error.message}`));
    return preferenceQueue;
  }
  function applyAutoSyncPreferences(preferences) {
    if (typeof preferences?.auto_sync !== "boolean") return;
    autoSyncEnabled = preferences.auto_sync;
    autoSyncControl.checked = autoSyncEnabled;
    autoSyncControl.setAttribute("aria-checked", String(autoSyncEnabled));
  }
  function setStatus(sync) {
    latestSyncStatus = sync;
    if (!autoSyncControl.disabled) applyAutoSyncPreferences(sync);
    form.elements.created_to.readOnly = filters.date_to_today === "1";
    const status = find("#issueSyncStatus");
    const range = sync.date_range;
    if (range) {
      for (const key of dateFields) {
        filters[key] = range[key];
        if (document.activeElement !== form.elements[key]) form.elements[key].value = range[key];
      }
    }
    const stamp = sync.updated_at ? `更新于 ${sync.updated_at.replace("T", " ").replace(/\+08:00$/, "")}` : "尚未同步";
    const cacheNote = sync.stale ? "数据未完整同步" : "";
    status.classList.toggle("issue-sync-error", Boolean(sync.error));
    status.textContent = [
      sync.error || (sync.syncing ? sync.progress || "同步中…" : ""),
      sync.outside_sync_range ? "所选日期超出数据同步范围，可前往设置调整" : cacheNote,
      sync.error && sync.ready ? "显示上次同步数据" : "",
      stamp,
    ].filter(Boolean).join(" · ");
    find("#issueSyncButton").disabled = sync.syncing || sync.submitting || submittingRequirements.size > 0 || Boolean(submittingBug || creatingDiscussion);
    find("#issueSyncButton").textContent = sync.syncing ? "同步中…" : "同步数据";
  }
  function savedBugScope(saved) {
    return new URLSearchParams({
      kind: "bugs",
      allow_stale: "1",
      bug_stage: "all",
      q: saved.filters.q || "",
      date_to_today: saved.filters.date_to_today || "0",
      condition_filter: JSON.stringify(saved.condition_filter),
    });
  }
  function liveBugScope() {
    const parameters = listFilterParameters();
    for (const field of dateFields) {
      if (!explicitDateFields.has(field)) parameters.delete(field);
    }
    return parameters;
  }
  async function notifyNewBugs(syncId) {
    if (!syncId || notificationSyncId === syncId) return;
    if (!bugNotifications.isEnabled()) {
      observedBugSyncId = syncId;
      return;
    }
    notificationSyncId = syncId;
    try {
      const parameters = ((kind === "overview" || kind === "bugs") && canCheckSnapshot())
        ? liveBugScope()
        : bugCountParameters !== undefined
          ? new URLSearchParams(bugCountParameters)
          : savedBugScope(await request("/api/issues/preferences/bugs"));
      parameters.set("kind", "bugs");
      parameters.set("notifications_only", "1");
      const result = await request("/api/issues/data?" + parameters);
      if (notificationSyncId !== syncId || result.bug_notifications?.sync_id !== syncId) return;
      observedBugSyncId = syncId;
      parameters.delete("notifications_only");
      bugNotifications.observe(result.bug_notifications, (id) => {
        const target = id ? new URLSearchParams({
          ...result.sync.date_range,
          date_to_today: parameters.get("date_to_today") || "0",
          q: id,
          condition_filter: JSON.stringify({ logic: "and", rules: [] }),
        }) : parameters;
        navigate(`bugs?${target}`);
      });
    } catch (error) {
      if (notificationSyncId === syncId) notificationSyncId = undefined;
      console.error(error);
    }
  }
  function syncParameters() {
    return new URLSearchParams({
      kind,
      created_from: filters.created_from || "",
      created_to: filters.created_to || "",
      date_to_today: filters.date_to_today || "0",
      include_family: kind === "requirements" ? filters.include_family || "0" : "0",
    });
  }
  function canCheckSnapshot() {
    return root.classList.contains("active") && root.getAttribute("aria-busy") !== "true" &&
      !form.inert && !syncRequestPending && !submittingRequirements.size && !submittingBug &&
      !creatingDiscussion && form.checkValidity() && !(filters.created_from > filters.created_to);
  }
  async function checkSnapshot() {
    if (snapshotStatusPending || !canCheckSnapshot()) return;
    const current = sequence;
    const parameters = syncParameters();
    parameters.set("status_only", "1");
    parameters.set("allow_stale", "1");
    snapshotStatusPending = true;
    try {
      const { sync } = await request("/api/issues/data?" + parameters);
      if (current !== sequence || !canCheckSnapshot()) return;
      const fields = ["revision", "ready", "stale", "error", "syncing", "submitting", "date_range", "outside_sync_range", "auto_sync"];
      if (fields.some(field => JSON.stringify(sync[field]) !== JSON.stringify(latestSyncStatus?.[field]))) await load();
    } catch (error) {
      console.error(error);
    } finally {
      snapshotStatusPending = false;
    }
  }
  function refreshForSnapshot(revision, bugSync) {
    if (typeof revision !== "string") return;
    if (latestSyncStatus?.revision !== revision) checkSnapshot();
    refreshBugMenuCount(revision);
    if (!bugSync) return;
    if (observedBugSyncId === undefined) {
      observedBugSyncId = bugSync.sync_id;
      return;
    }
    if (bugSync.automatic && observedBugSyncId !== bugSync.sync_id) notifyNewBugs(bugSync.sync_id);
  }
  if (typeof io === "function") {
    const issueSocket = io("/issues");
    issueSocket.on("issue_snapshot_changed", ({ revision }) => refreshForSnapshot(revision));
    issueSocket.on("issue_bug_snapshot_changed", ({ revision, sync_id, automatic }) => {
      refreshBugMenuCount(revision);
      if (automatic) notifyNewBugs(sync_id);
    });
    issueSocket.on("issue_sync_settings_changed", checkSnapshot);
  }
  setInterval(checkSnapshot, 10000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) checkSnapshot();
  });
  function setBugMenuCount(count) {
    ReleaseLite.setCountBadge(bugMenuCount, count, labels.bugs, "记录");
  }
  function bugPageActive() {
    return kind === "bugs" && root.classList.contains("active");
  }
  async function refreshBugMenuCount(revision) {
    if (!bugMenuCount || typeof revision !== "string" || bugPageActive() || revision === bugCountRevision) return;
    if (pendingBugCountRevision !== null) {
      if (revision !== pendingBugCountRevision) queuedBugCountRevision = revision;
      return;
    }
    pendingBugCountRevision = revision;
    try {
      if (bugCountParameters === undefined) {
        const saved = await request("/api/issues/preferences/bugs");
        if (bugCountParameters !== undefined || bugPageActive()) return;
        bugCountParameters = savedBugScope(saved).toString();
      }
      const scope = bugCountParameters;
      const parameters = new URLSearchParams(scope);
      parameters.set("count_only", "1");
      const result = await request("/api/issues/data?" + parameters);
      if (scope !== bugCountParameters || bugPageActive() || typeof result.total !== "number") return;
      bugCountRevision = result.sync.revision;
      setBugMenuCount(result.total);
    } catch (error) {
      console.error(error);
    } finally {
      pendingBugCountRevision = null;
      if (queuedBugCountRevision !== null) {
        const queued = queuedBugCountRevision;
        queuedBugCountRevision = null;
        refreshBugMenuCount(queued);
      }
    }
  }
  function listFilterParameters() {
    const parameters = new URLSearchParams({
      kind,
      allow_stale: "1",
      condition_filter: JSON.stringify(conditionFilter),
    });
    if (kind === "bugs") parameters.set("bug_stage", bugStage);
    for (const [key, value] of Object.entries(filters)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined && item !== null && item !== "") parameters.append(key, item);
      }
    }
    return parameters;
  }
  async function load() {
    clearTimeout(poll);
    const current = ++sequence;
    const selectionScope = bugSelectionKey();
    if (selectionScope !== bugSelectionScope) selectedBugs.clear();
    bugSelectionScope = selectionScope;
    if (selectionScope !== requirementSelectionScope) selectedRequirements.clear();
    requirementSelectionScope = selectionScope;
    if (filters.created_from !== undefined && (!filters.created_from || !filters.created_to || filters.created_from > filters.created_to)) {
      root.setAttribute("aria-busy", "false");
      find("#issueContent").hidden = true;
      find("#issueSyncStatus").textContent = "请选择完整日期，开始日期须不晚于结束日期";
      find("#issueSyncStatus").classList.add("issue-sync-error");
      find("#issueFilterError").textContent = "请选择完整日期，开始日期须不晚于结束日期";
      find("#issueFilterError").hidden = false;
      renderRequirementSelection();
      return;
    }
    find("#issueFilterError").hidden = true;
    root.setAttribute("aria-busy", "true");
    renderBugSelection();
    renderRequirementSelection();
    try {
      const parameters = listFilterParameters();
      const requestedFilters = parameters.toString();
      parameters.set("page", page);
      if (kind === "bugs" && restoringBugId) parameters.set("active_bug", restoringBugId);
      const result = await request("/api/issues/data?" + parameters);
      if (current !== sequence) return;
      const matchesBugCountScope = bugPageActive() && requestedFilters === listFilterParameters().toString();
      setStatus(result.sync);
      if (kind === "overview") overviewParameters = currentOverviewParameters();
      if (result.sync.ready) {
        if (kind === "bugs" && !preserveBugStage && bugStage !== "all" && !(result.bug_stages[bugStage] > 0)) {
          bugStage = "all";
          page = 1;
          selectedBugId = "";
          await load();
          return;
        }
        data = result;
        if (matchesBugCountScope) {
          bugCountParameters = liveBugScope().toString();
          bugCountRevision = requestedFilters === bugCountParameters ? result.sync.revision : null;
          setBugMenuCount(result.total);
        }
        if (kind === "requirements") {
          filters.sort_by = result.sort_by;
          filters.sort_order = result.sort_order;
        }
        page = result.page;
        restoringBugId = "";
        bugSelectionScope = bugSelectionKey();
        if (requirementSelectionScope !== bugSelectionKey()) selectedRequirements.clear();
        requirementSelectionScope = bugSelectionKey();
        render();
      } else {
        data = null;
        find("#issueContent").hidden = true;
      }
      if (result.sync.syncing || result.sync.submitting) {
        poll = setTimeout(() => {
          if (canCheckSnapshot()) load();
        }, 1000);
      }
    } catch (error) {
      if (current !== sequence) return;
      latestSyncStatus = null;
      find("#issueSyncStatus").textContent = `加载失败：${error.message}`;
      find("#issueSyncStatus").classList.add("issue-sync-error");
      find("#issueSyncButton").disabled = false;
      find("#issueSyncButton").textContent = "同步数据";
    } finally {
      if (current === sequence) {
        root.setAttribute("aria-busy", "false");
        renderBugSelection();
        renderRequirementSelection();
      }
    }
  }
  function renderFilters() {
    form.elements.condition_logic.value = conditionFilter.logic;
    form.elements.include_family.checked = filters.include_family === "1";
    form.elements.sort_by.value = filters.sort_by || "version";
    form.elements.sort_order.value = filters.sort_order || "asc";
    if (document.activeElement !== form.elements.q) form.elements.q.value = filters.q || "";
    conditionBuilder.updateOptions(data.options);
    if (kind === "requirements") renderProjectOptions();
    dropdownControls.refresh();
    renderProjectTabs();
  }
  function renderProjectOptions() {
    const projects = [...new Set(["__empty__", ...(data?.options.project || []), ...requirementProjects])];
    const query = find("#issueProjectSearch").value.trim().toLocaleLowerCase();
    const html = projects.filter(project => (project === "__empty__" ? "未填写" : project).toLocaleLowerCase().includes(query)).map(project => `<button type="button" class="issue-project-option" role="option" aria-selected="${requirementProjects.includes(project)}" data-requirement-project="${escape(project)}">` +
      `<span>${escape(project === "__empty__" ? "未填写" : project)}</span>` +
      `<i class="bi bi-check2" aria-hidden="true"></i>` +
      `</button>`).join("") || '<span class="issue-dropdown-empty">无匹配项目</span>';
    if (find("#issueProjectChoices").innerHTML !== html) find("#issueProjectChoices").innerHTML = html;
    const selectedText = requirementProjects.map(project => project === "__empty__" ? "未填写" : project).join("、") || "全部项目";
    find("#issueProjectSelectedText").textContent = selectedText;
    find("#issueProjectSelectedText").title = selectedText;
  }
  function applyRequirementProject() {
    if (activeRequirementProject) filters.project = activeRequirementProject;else if (requirementProjects.length) filters.project = [...requirementProjects];else delete filters.project;
  }
  function renderProjectTabs() {
    renderProjectBindingButton();
    const tabs = find("#issueProjectTabs");
    tabs.hidden = kind !== "requirements";
    if (tabs.hidden) return;
    const projects = ["", ...requirementProjects];
    tabs.innerHTML = projects.map(project => `<button type="button" class="issue-project-tab ${project === activeRequirementProject ? "active" : ""}" role="tab" aria-selected="${project === activeRequirementProject}" aria-controls="issueContent" tabindex="${project === activeRequirementProject ? 0 : -1}" data-requirement-project-tab="${escape(project)}">${escape(project === "" ? "全部" : project === "__empty__" ? "未填写" : project)}</button>`).join("");
  }
  function renderProjectBindingButton() {
    const button = find("#issueOpenProject");
    const binding = projectBindings?.get(activeRequirementProject);
    button.hidden = kind !== "requirements" || !activeRequirementProject;
    button.textContent = binding && !projectBindingModifier ? "打开项目" : "配置项目";
    button.disabled = projectBindingLoading || projectBindingSaving;
    button.title = binding ? `${bindingProjects.find(project => project.id === binding.project_id)?.name || ""}（按住 Command / Ctrl 修改配置）` : "";
  }
  async function loadProjectBindings(opening) {
    projectBindingLoading = true;
    renderProjectBindingButton();
    try {
      const result = await request("/api/issues/project-bindings");
      if (opening !== openSequence) return false;
      projectBindings = new Map(Object.entries(result.bindings));
      bindingProjects = result.projects;
      return true;
    } catch (error) {
      if (opening === openSequence) {
        const status = find("#issueActionStatus");
        status.textContent = `项目绑定读取失败：${error.message}`;
        status.className = "small text-danger";
        status.hidden = false;
      }
      return false;
    } finally {
      if (opening === openSequence) {
        projectBindingLoading = false;
        renderProjectBindingButton();
      }
    }
  }
  function renderBindingSubprojects(selected = "") {
    const project = bindingProjects.find(item => item.id === Number(find("#issueBindingProject").value));
    const options = project?.subprojects || [];
    find("#issueBindingSubprojectField").hidden = options.length === 0;
    const select = find("#issueBindingSubproject");
    select.innerHTML = '<option value="">整个项目</option>' + options.map(option =>
      `<option value="${escape(option.command)}">${escape(option.display)}</option>`).join("");
    select.value = options.some(option => option.command === selected) ? selected : "";
  }
  async function openBoundProject(event) {
    if (kind !== "requirements" || !activeRequirementProject || projectBindingLoading || projectBindingSaving) return;
    const opening = openSequence;
    const requirementProject = activeRequirementProject;
    const configure = event.metaKey || event.ctrlKey;
    if (!await loadProjectBindings(opening) || opening !== openSequence || requirementProject !== activeRequirementProject) return;
    const binding = projectBindings.get(requirementProject);
    if (binding && !configure) {
      const query = binding.subproject ? `?subproject=${encodeURIComponent(binding.subproject)}` : "";
      location.hash = `#/detail/${binding.project_id}/info${query}`;
      return;
    }
    bindingRequirementProject = requirementProject;
    find("#issueBindingRequirementProject").textContent = requirementProject === "__empty__" ? "未填写" : requirementProject;
    const select = find("#issueBindingProject");
    select.innerHTML = '<option value="">请选择项目</option>' + bindingProjects.map(project =>
      `<option value="${project.id}">${escape(project.name)}</option>`).join("");
    select.value = binding ? String(binding.project_id) : "";
    select.disabled = bindingProjects.length === 0;
    find("#issueSaveProjectBinding").disabled = bindingProjects.length === 0;
    renderBindingSubprojects(binding?.subproject || "");
    const status = find("#issueProjectBindingStatus");
    status.textContent = bindingProjects.length ? "" : "暂无项目，请先在项目管理中新建项目";
    status.hidden = bindingProjects.length > 0;
    projectBindingDialog.showModal();
  }
  async function saveProjectBinding(event) {
    event.preventDefault();
    if (projectBindingSaving || !find("#issueProjectBindingForm").reportValidity()) return;
    const opening = openSequence;
    const payload = {
      requirement_project: bindingRequirementProject,
      project_id: Number(find("#issueBindingProject").value),
      subproject: find("#issueBindingSubproject").value
    };
    projectBindingSaving = true;
    projectBindingDialog.setAttribute("aria-busy", "true");
    projectBindingDialog.querySelectorAll("button, select").forEach(control => control.disabled = true);
    find("#issueSaveProjectBinding").textContent = "保存中…";
    find("#issueProjectBindingStatus").hidden = true;
    renderProjectBindingButton();
    try {
      const saved = await request("/api/issues/project-bindings", { method: "PUT", body: JSON.stringify(payload) });
      if (opening !== openSequence) return;
      projectBindings.set(saved.requirement_project, { project_id: saved.project_id, subproject: saved.subproject });
      projectBindingDialog.close();
    } catch (error) {
      if (opening !== openSequence) return;
      const status = find("#issueProjectBindingStatus");
      status.textContent = `保存失败：${error.message}`;
      status.hidden = false;
    } finally {
      projectBindingSaving = false;
      projectBindingDialog.setAttribute("aria-busy", "false");
      projectBindingDialog.querySelectorAll("button, select").forEach(control => control.disabled = false);
      find("#issueSaveProjectBinding").textContent = "保存";
      renderProjectBindingButton();
    }
  }
  function tableHeader() {
    const columns = kind === "requirements" ? ["标题", filters.sort_by === "priority" ? "版本" : "优先级", "状态", "开发人员", "提测截止日期", "产品", "测试人员", "设计", "群聊"] : ["标题 / 项目", "状态", "优先级", "处理人"];
    return columns.map((label, index) => `<th>${kind === "bugs" && index === 0 ?
      `<label class="issue-bug-title-heading"><input class="issue-bug-checkbox" type="checkbox" data-bug-select-all aria-label="全选当前页 Bug"><span>${label}</span></label>` :
      label}</th>`).join("");
  }
  function renderTableHeader() {
    find("#issueTable").dataset.kind = kind;
    find("#issueTableHead").innerHTML = tableHeader();
  }
  function bugSelectionKey() {
    return JSON.stringify([kind, page, bugStage, filters, conditionFilter]);
  }
  function renderBugSelection() {
    const rows = kind === "bugs" ? data?.items || [] : [];
    const count = rows.filter(row => selectedBugs.has(row.id)).length;
    const busy = Boolean(!data || fixSaving || submittingBug || creatingDiscussion || data.sync.submitting || root.getAttribute("aria-busy") === "true");
    find("#issueBugBatchActions").hidden = kind !== "bugs" || count === 0;
    find("#issueBugSelectionCount").textContent = `已选 ${count} 条`;
    for (const checkbox of root.querySelectorAll("[data-bug-check]")) {
      checkbox.checked = selectedBugs.has(checkbox.dataset.bugCheck);
      checkbox.disabled = busy;
      checkbox.closest("tr").classList.toggle("issue-bug-checked", checkbox.checked);
    }
    const selectAll = find("[data-bug-select-all]");
    if (selectAll) {
      selectAll.checked = rows.length > 0 && count === rows.length;
      selectAll.indeterminate = count > 0 && count < rows.length;
      selectAll.disabled = busy || rows.length === 0;
    }
    for (const button of root.querySelectorAll("[data-bug-batch-status], [data-bug-stage]")) button.disabled = busy;
    if (kind === "bugs" && data) {
      find("#issuePrevious").disabled = busy || page <= 1;
      find("#issueNext").disabled = busy || page >= data.page_count;
    }
  }
  function renderRequirementSelection() {
    const rows = kind === "requirements" ? data?.items || [] : [];
    const count = rows.filter(row => selectedRequirements.has(row.id)).length;
    const busy = Boolean(!data || searchSavePending || submittingRequirements.size || creatingDiscussion || data.sync.submitting || root.getAttribute("aria-busy") === "true");
    for (const button of root.querySelectorAll("[data-requirement-status]")) {
      const status = button.dataset.requirementStatus;
      const label = status === "测试中" ? "提测" : status;
      button.hidden = kind !== "requirements" || count === 0;
      button.disabled = busy || count === 0 || !form.checkValidity() || filters.created_from > filters.created_to;
      button.textContent = submittingRequirements.size && submittingRequirementStatus === status ? status === "测试中" ? "提测中…" : "更新中…" : count ? `${label} (${count})` : label;
    }
    for (const checkbox of root.querySelectorAll("[data-requirement-check]")) {
      checkbox.checked = selectedRequirements.has(checkbox.dataset.requirementCheck);
      checkbox.indeterminate = false;
      checkbox.disabled = busy;
      checkbox.closest("tr").classList.toggle("issue-requirement-checked", checkbox.checked);
    }
    for (const checkbox of root.querySelectorAll("[data-version-check]")) {
      const versionRows = rows.filter(row => row.version_group === checkbox.dataset.versionCheck);
      const selectedCount = versionRows.filter(row => selectedRequirements.has(row.id)).length;
      checkbox.checked = versionRows.length > 0 && selectedCount === versionRows.length;
      checkbox.indeterminate = selectedCount > 0 && selectedCount < versionRows.length;
      checkbox.disabled = busy || versionRows.length === 0;
    }
    for (const container of root.querySelectorAll("[data-requirement-discussion]")) {
      const row = rows.find(item => item.id === container.dataset.requirementDiscussion);
      if (!row) continue;
      const chat = row.discussion;
      const link = chat ?
        `<a class="issue-discussion-link" href="${escape(chat.url)}" data-access-discussion="${escape(row.id)}" target="_blank" rel="noopener noreferrer" title="${escape(chat.name)}"><i class="bi bi-chat-dots" aria-hidden="true"></i>群聊<i class="bi bi-box-arrow-up-right" aria-hidden="true"></i></a>` :
        "";
      const label = creatingDiscussion === row.id ? "创建中…" : "创建群聊";
      const action = !chat ?
        `<button class="btn btn-outline-primary btn-sm" type="button" data-create-requirement-discussion="${escape(row.id)}" ${busy ? "disabled" : ""} title="邀请主需求及子需求的产品、开发、测试、设计人员">${label}</button>` :
        "";
      const html = link + action;
      if (container.innerHTML !== html) container.innerHTML = html;
    }
    if (kind === "requirements" && data) {
      find("#issuePrevious").disabled = busy || page <= 1;
      find("#issueNext").disabled = busy || page >= data.page_count;
    }
  }
  function bugRowHtml(row) {
    return `<tr data-select-bug="${escape(row.id)}" class="${row.id === selectedBugId ? "issue-bug-selected" : ""}">` +
      `<td>` +
      `<div class="issue-bug-row-heading">` +
      `<input class="issue-bug-checkbox" type="checkbox" data-bug-check="${escape(row.id)}" aria-label="选择 Bug：${escape(row.title || row.id)}" ${selectedBugs.has(row.id) ? "checked" : ""}>` +
      `<div class="issue-bug-row-content">` +
      `<div class="issue-bug-row-title">${recordTitle(row)}</div>` +
      `<small class="muted issue-bug-row-meta">${escape([list(row.project), list(row.version)].filter(Boolean).join(" · ") || "未填写项目 / 版本")}${row.overdue ? ' <span class="text-danger">逾期</span>' : ""}</small>` +
      `</div>` +
      `</div></td>` +
      `<td>${statusTag(row.status) || '<span class="muted">未填写</span>'}</td>` +
      `<td>${badge(row.priority, ["紧急", "高"].includes(row.priority) ? "red" : "")}</td>` +
      `<td>${escape(names(row.owners)) || '<span class="muted">未分配</span>'}</td>` +
      `</tr>`;
  }
  function rowHtml(row) {
    if (row.kind === "bugs") {
      return bugRowHtml(row);
    }
    const hasChildren = row.tree_child_count > 0;
    const collapsed = collapsedRequirements.has(row.id);
    const hidden = (row.tree_ancestors || []).some(id => collapsedRequirements.has(id));
    const toggle = hasChildren ?
      `<button type="button" class="issue-tree-toggle" data-toggle-requirement="${escape(row.id)}" aria-expanded="${!collapsed}" aria-label="${collapsed ? "展开" : "收起"}子需求"><i class="bi bi-chevron-${collapsed ? "right" : "down"}" aria-hidden="true"></i></button>` :
      '<span class="issue-tree-spacer" aria-hidden="true"></span>';
    const title = `${recordTitle(row)}${row.filter_match === false ? '<span class="issue-context-label">关联需求</span>' : ""}`;
    const priority = priorityBadge(row.priority);
    const cells = [
      filters.sort_by === "priority" ? escape(list(row.version)) : priority,
      statusTag(row.status),
      escape(names(row.developers)),
      testDeadline(row),
      escape(names(row.products)),
      escape(names(row.testers)),
      `<div class="issue-design-cell">${row.designers?.length ? `<span>${escape(names(row.designers))}</span>` : ""}${safeLink(row.design, "打开设计稿")}</div>`,
      !row.is_child ? `<div class="issue-requirement-discussion" data-requirement-discussion="${escape(row.id)}"></div>` : ""
    ];
    return `<tr${hidden ? " hidden" : ""}>` +
      `<td>` +
      `<div class="issue-requirement-row-heading">` +
      `<input class="issue-requirement-checkbox" type="checkbox" data-requirement-check="${escape(row.id)}" aria-label="选择需求：${escape(row.title || row.id)}">` +
      `<div class="issue-record-heading" style="--issue-depth:${row.tree_depth || 0}">${toggle}<div>${title}</div>` +
      `</div>` +
      `</div></td>${cells.map(cell => `<td>${cell}</td>`).join("")}</tr>`;
  }
  function requirementGroupHtml(group, rowsByVersion) {
    const count = `共 ${group.matched_total} 条`;
    const groupName = filters.sort_by === "priority" ? priorityBadge(group.key.slice("priority:".length), group.name) || escape(group.name) : escape(group.name);
    return `<details class="issue-version-group" data-version-group="${escape(group.key)}" ${collapsedVersions.has(group.key) ? "" : "open"}>` +
      `<summary>` +
      `<input class="issue-requirement-checkbox issue-version-checkbox" type="checkbox" data-version-check="${escape(group.key)}" aria-label="选择该分组全部需求：${escape(group.name)}">` +
      `<i class="bi bi-chevron-right" aria-hidden="true"></i>` +
      `<span class="issue-version-name">${groupName}</span>` +
      `<span class="muted issue-version-count">${count}</span>` +
      `</summary>` +
      `<div class="table-responsive">` +
      `<table class="table align-middle mb-0 issue-table" data-kind="requirements">` +
      `<thead>` +
      `<tr>${tableHeader()}</tr>` +
      `</thead>` +
      `<tbody>${rowsByVersion.get(group.key).map(rowHtml).join("")}</tbody>` +
      `</table>` +
      `</div>` +
      `</details>`;
  }
  function renderRows() {
    const versionLists = find("#issueVersionLists");
    const grouped = kind === "requirements";
    versionLists.hidden = !grouped;
    find("#issueFlatList").hidden = grouped;
    if (grouped) {
      for (const id of selectedRequirements) if (!data.items.some(row => row.id === id)) selectedRequirements.delete(id);
      const rowsByVersion = new Map(data.version_groups.map(group => [group.key, []]));
      for (const row of data.items) rowsByVersion.get(row.version_group).push(row);
      versionLists.innerHTML = data.version_groups.length ? data.version_groups.map(group => requirementGroupHtml(group, rowsByVersion)).join("") : '<p class="empty-row">无匹配记录</p>';
      for (const details of versionLists.querySelectorAll("[data-version-group]")) {
        details.addEventListener(
          "toggle",
          () => {
          if (!details.isConnected) return;
          if (details.open) collapsedVersions.delete(details.dataset.versionGroup);else collapsedVersions.add(details.dataset.versionGroup);
        }
        );
      }
      renderRequirementSelection();
      return;
    }
    if (kind === "bugs") {
      for (const id of selectedBugs) if (!data.items.some(row => row.id === id)) selectedBugs.delete(id);
      if (!data.items.some(row => row.id === selectedBugId)) selectedBugId = data.items[0]?.id || "";
    }
    find("#issueRows").innerHTML = data.items.length ? data.items.map(rowHtml).join("") : '<tr><td colspan="4" class="empty-row">无匹配记录</td></tr>';
    if (kind === "bugs") renderBugDesk();
  }
  function selectBug(id) {
    if (id === selectedBugId || !data?.items.some(row => row.id === id)) return;
    closeFixPopover();
    selectedBugId = id;
    find("#issueBugActionStatus").textContent = "";
    find("#issueBugDiscussionStatus").hidden = true;
    renderRows();
  }
  function renderBugDiscussion(row, busy) {
    const container = find("#issueBugDiscussion");
    if (!row) {
      container.innerHTML = "";
      return;
    }
    const chat = row.discussion;
    const link = chat ?
      `<a class="issue-discussion-link" href="${escape(chat.url)}" data-access-discussion="${escape(row.id)}" target="_blank" rel="noopener noreferrer" title="打开或加入：${escape(chat.name)}">` +
      `<i class="bi bi-chat-dots" aria-hidden="true"></i>` +
      `<span>群聊</span>` +
      `<i class="bi bi-box-arrow-up-right" aria-hidden="true"></i></a>` :
      "";
    const label = creatingDiscussion === row.id ? "处理中…" : "创建群聊";
    const button = !chat ?
      `<button class="btn btn-outline-primary btn-sm" type="button" data-create-bug-discussion ${busy ? "disabled" : ""} title="邀请你、创建人和处理人">${label}</button>` :
      "";
    const html = link + button;
    if (container.innerHTML !== html) container.innerHTML = html;
  }
  async function accessDiscussion(link) {
    if (link.dataset.loading) return;
    const targetKind = kind, opening = openSequence;
    const recordId = link.dataset.accessDiscussion;
    const status = find(targetKind === "bugs" ? "#issueBugDiscussionStatus" : "#issueActionStatus");
    // Open during the user gesture so the browser will not block the later navigation.
    const popup = window.open("about:blank", "_blank");
    if (popup) popup.opener = null;
    link.dataset.loading = "true";
    link.setAttribute("aria-busy", "true");
    showActionStatus(status, "正在检查入群状态…", false, true);
    try {
      const result = await request(`/api/issues/${targetKind}/${encodeURIComponent(recordId)}/discussion/access`, {method: "POST"});
      if (popup && !popup.closed) popup.location.replace(result.url);
      if (opening !== openSequence || targetKind !== kind) return;
      if (popup && !popup.closed) {
        showActionStatus(status, result.is_in_chat ? "正在打开群聊…" : "请在飞书中加入群聊；如需审批，请等待管理员通过", false, true);
      } else {
        status.replaceChildren();
        const action = document.createElement("a");
        action.href = result.url;
        action.target = "_blank";
        action.rel = "noopener noreferrer";
        action.textContent = "群聊";
        status.append(action);
        status.hidden = false;
      }
    } catch (error) {
      if (popup && !popup.closed) popup.close();
      if (opening === openSequence && targetKind === kind) showActionStatus(status, error.message, true, true);
    } finally {
      delete link.dataset.loading;
      link.removeAttribute("aria-busy");
    }
  }
  async function createRequirementDiscussion(id) {
    const row = data?.items.find(item => item.id === id);
    if (kind !== "requirements" || !row || row.is_child || creatingDiscussion || submittingRequirements.size || submittingBug || searchSavePending || data.sync.submitting || root.getAttribute("aria-busy") === "true" || row.discussion) return;
    const opening = openSequence;
    const showStatus = (message, failed = false) =>
      showActionStatus(find("#issueActionStatus"), message, failed, true);
    creatingDiscussion = row.id;
    form.inert = true;
    form.elements.q.disabled = true;
    renderRequirementSelection();
    find("#issueSyncButton").disabled = true;
    showStatus("正在创建群聊…");
    try {
      const result = await request(`/api/issues/requirements/${encodeURIComponent(row.id)}/discussion`, {
        method: "POST"
      });
      if (opening !== openSequence) return;
      const current = data?.items.find(item => item.id === row.id);
      if (current) Object.assign(current, {
        discussion: result.discussion
      });
      showStatus(result.warning || "群聊已就绪", Boolean(result.warning));
      renderRequirementSelection();
      await load();
    } catch (error) {
      if (opening !== openSequence) return;
      showStatus(`建群或关联失败：${error.message}`, true);
      await load();
    } finally {
      creatingDiscussion = "";
      if (opening === openSequence) {
        form.inert = false;
        form.elements.q.disabled = false;
        renderRequirementSelection();
        if (data) setStatus(data.sync);
      }
    }
  }
  async function createBugDiscussion() {
    const row = data?.items.find(item => item.id === selectedBugId);
    if (kind !== "bugs" || !row || creatingDiscussion || submittingBug || data.sync.submitting || row.discussion) return;
    const opening = openSequence;
    const showStatus = (message, failed = false) => {
      if (selectedBugId !== row.id) return;
      showActionStatus(find("#issueBugDiscussionStatus"), message, failed, true);
    };
    creatingDiscussion = row.id;
    renderBugDesk();
    find("#issueSyncButton").disabled = true;
    showStatus("正在创建群聊…");
    try {
      const result = await request(`/api/issues/bugs/${encodeURIComponent(row.id)}/discussion`, {
        method: "POST"
      });
      if (opening !== openSequence) return;
      const current = data?.items.find(item => item.id === row.id);
      if (current) Object.assign(current, {
        discussion: result.discussion
      });
      showStatus(result.warning || "群聊已就绪", Boolean(result.warning));
      await load();
    } catch (error) {
      if (opening !== openSequence) return;
      showStatus(`建群或关联失败：${error.message}`, true);
      await load();
    } finally {
      creatingDiscussion = "";
      if (data) {
        setStatus(data.sync);
        if (kind === "bugs") renderBugDesk();
      }
    }
  }
  function bugDeskContent(row) {
    const title = String(row.title || "无标题").replace(/^\[([\s\S]*)\]\(https?:\/\/[^\s]+\)$/, "$1");
    const pairs = [
      ["项目", escape(list(row.project))],
      ["版本", escape(list(row.version))],
      ["处理人", escape(names(row.owners))],
      ["创建人", escape(names(row.creators))],
      ["发现环境", escape(row.environment)]
    ];
    const related = (row.related || []).map(item => `<button class="issue-related-link" type="button" data-related-kind="${escape(item.kind)}" data-related-id="${escape(item.id)}">${escape(item.title)}</button>`).join("") || '<span class="muted">暂无关联需求</span>';
    const attachments = mediaAttachments(row);
    return `<div class="issue-desk-tags">${statusTag(row.status) || badge("状态未填")}${badge(row.priority, ["紧急", "高"].includes(row.priority) ? "red" : "")}${row.overdue ? badge("已逾期", "red") : ""}</div><h4 class="issue-desk-title">` +
      `<button type="button" data-copy-bug-title title="复制标题">${escape(title)}</button></h4>` +
      `<small class="muted">${escape(row.id)}</small><dl class="issue-detail-grid">${pairs.map(([label, value]) => `<div><dt>${label}</dt><dd>${value || "未填写"}</dd></div>`).join("")}</dl>` +
      `<section class="issue-desk-section"><h4>问题描述</h4>` +
      `<div class="issue-desk-text">${escape(row.notes) || '<span class="muted">暂无说明</span>'}</div>${row.link ? `<div class="issue-desk-link">${safeLink(row.link, "打开问题链接")}</div>` : ""}</section>` +
      `<section class="issue-desk-section"><h4>原因与解决方案</h4>` +
      `<div class="issue-desk-text">${escape(row.solution) || '<span class="muted">暂无记录</span>'}</div>` +
      `</section>` +
      `<section class="issue-desk-section"><h4>附件</h4>` +
      `<div class="issue-desk-attachments">${attachments}</div>` +
      `</section>` +
      `<section class="issue-desk-section"><h4>关联需求</h4>` +
      `<div class="issue-related">${related}</div>` +
      `</section>` +
      `<details class="issue-desk-more">` +
      `<summary>更多信息` +
      `</summary><dl class="issue-detail-grid">` +
      `<div><dt>创建时间</dt><dd>${escape(row.created_at?.replace("T", " ")) || "未填写"}</dd>` +
      `</div>` +
      `<div><dt>预计修复完成</dt><dd>${date(row.due_at) || "未填写"}</dd>` +
      `</div>` +
      `<div><dt>截止日期</dt><dd>${date(row.deadline) || "未填写"}</dd>` +
      `</div>` +
      `<div><dt>Bug 分类</dt><dd>${escape(row.category) || "未填写"}</dd>` +
      `</div>` +
      `<div><dt>Bug 属性</dt><dd>${escape(row.attribute) || "未填写"}</dd>` +
      `</div></dl>` +
      `</details>` +
      `<div class="issue-detail-footer">${safeLink(row.source_url, "在飞书打开详情")}</div>`;
  }
  function renderBugDesk() {
    const row = data.items.find(item => item.id === selectedBugId);
    renderPinButton();
    const index = data.items.indexOf(row);
    const busy = Boolean(submittingBug || creatingDiscussion || fixSaving || data.sync.submitting);
    renderBugDiscussion(row, busy);
    find("#issueBugPosition").textContent = row ? `${(page - 1) * data.page_size + index + 1} / ${data.total}` : "";
    const key = JSON.stringify(row || null);
    if (key !== bugDetailKey) {
      bugDetailKey = key;
      if (!row) {
        find("#issueBugDetail").innerHTML = '<div class="issue-desk-empty"><i class="bi bi-check2-circle" aria-hidden="true"></i><h4>暂无待处理 Bug</h4><p class="muted">试试其他处理阶段或筛选条件</p></div>';
      } else {
        find("#issueBugDetail").innerHTML = bugDeskContent(row);
      }
      find("#issueBugDetail").scrollTop = 0;
    }
    for (const button of root.querySelectorAll("[data-bug-status]")) {
      button.disabled = !row || busy || row.status === button.dataset.bugStatus;
      button.textContent = submittingBug?.id === row?.id && submittingBug?.status === button.dataset.bugStatus ? "保存中…" : button.dataset.bugStatusLabel || button.dataset.bugStatus;
    }
    find("#issueBugSkip").disabled = !row || busy || index === data.items.length - 1 && page >= data.page_count;
    for (const title of find("#issueRows").querySelectorAll("[data-detail]")) {
      if (title.dataset.detail === selectedBugId) title.setAttribute("aria-current", "true");
    }
    renderBugSelection();
    renderScheduledFix();
  }
  function closeFixPopover() {
    if (fixPopover.matches(":popover-open")) fixPopover.hidePopover();
  }
  function positionFixPopover() {
    if (!fixPopover.matches(":popover-open")) return;
    const anchor = fixDelayButton.getBoundingClientRect();
    const panel = fixPopover.getBoundingClientRect();
    const viewportHeight = window.innerHeight;
    const above = anchor.top - panel.height - 8;
    const below = anchor.bottom + 8;
    const top = above >= 8 ? above : below + panel.height <= viewportHeight - 8 ? below : Math.max(8, viewportHeight - panel.height - 8);
    fixPopover.style.left = `${Math.max(8, Math.min(anchor.right - panel.width, window.innerWidth - panel.width - 8))}px`;
    fixPopover.style.top = `${top}px`;
  }
  function renderScheduledFix() {
    const row = kind === "bugs" ? data?.items.find(item => item.id === selectedBugId) : null;
    const task = row && scheduledFixes[row.id];
    const active = task && ["pending", "running", "confirming"].includes(task.state);
    const busy = Boolean(fixSaving || submittingBug || creatingDiscussion || data?.sync.submitting);
    fixDelayButton.disabled = !row || busy || ["running", "confirming"].includes(task?.state) || ["已修复", "已关闭", "无需解决", "已取消", "重复bug", "转需求"].includes(row.status);
    const countdown = find("#issueBugFixCountdown");
    countdown.hidden = !active;
    let label = "延时修复";
    if (active) {
      const seconds = Math.max(0, Math.ceil(task.due_at - (Date.now() / 1000 + fixClockOffset)));
      const hours = Math.floor(seconds / 3600);
      const minutes = Math.floor(seconds / 60) % 60;
      const remaining = `${hours ? `${hours}:` : ""}${String(hours ? minutes : Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
      countdown.textContent = ["running", "confirming"].includes(task.state) ? "提交中…" : seconds ? remaining : "等待执行…";
      label = `定时修复：${countdown.textContent}，点击调整或取消`;
    }
    fixDelayButton.title = label;
    fixDelayButton.setAttribute("aria-label", label);
    const status = find("#issueBugFixStatus");
    const failed = task?.state === "failed";
    status.textContent = failed ? `定时修复失败：${task.error}。请检查状态后重新设置。` : task?.state === "completed" && row.status === "已修复" ? task.warning || "已按定时标记为“已修复”" : "";
    status.classList.toggle("text-danger", failed || Boolean(task?.warning));
    status.hidden = !status.textContent;
    if (fixPopover.matches(":popover-open")) {
      if (!row || fixPopover.dataset.recordId !== row.id || ["running", "confirming"].includes(task?.state)) closeFixPopover();
      else {
        find("#issueBugFixCancel").hidden = !active;
        positionFixPopover();
      }
    }
  }
  function acceptScheduledFixes(result) {
    scheduledFixes = result.tasks;
    fixClockOffset = result.server_time - Date.now() / 1000;
    renderScheduledFix();
  }
  async function refreshScheduledFixes() {
    if (fixPollPending || fixSaving) return;
    fixPollPending = true;
    fixLastPoll = Date.now();
    const current = ++fixRequestSequence;
    const opening = openSequence;
    try {
      const result = await request("/api/issues/bugs/scheduled-fixes");
      if (current !== fixRequestSequence || opening !== openSequence || kind !== "bugs") return;
      fixNeedsReload ||= Object.entries(result.tasks).some(([id, task]) => task.state === "completed" && (scheduledFixes[id]?.id !== task.id || scheduledFixes[id]?.state !== "completed"));
      acceptScheduledFixes(result);
      if (fixNeedsReload && !submittingBug && !creatingDiscussion && root.getAttribute("aria-busy") !== "true") {
        fixNeedsReload = false;
        await load();
      }
    } catch {
      // The durable task keeps running when this page temporarily loses connectivity.
    } finally {
      fixPollPending = false;
    }
  }
  fixPopover.addEventListener("beforetoggle", event => {
    if (event.newState !== "open") return;
    const row = data?.items.find(item => item.id === selectedBugId);
    if (!row || fixDelayButton.disabled) {
      event.preventDefault();
      return;
    }
    fixPopover.dataset.recordId = row.id;
    const task = scheduledFixes[row.id];
    const minutes = task && ["pending", "running", "confirming"].includes(task.state) ? task.minutes : 1;
    fixForm.elements.fix_delay.value = [1, 5, 10].includes(minutes) ? String(minutes) : "custom";
    find("#issueBugFixMinutes").value = [1, 5, 10].includes(minutes) ? 15 : minutes;
    find("#issueBugFixError").hidden = true;
    find("#issueBugFixCancel").hidden = task?.state !== "pending";
    find("#issueBugFixConfirm").textContent = task?.state === "pending" ? "重新计时" : "确认";
  });
  fixPopover.addEventListener("toggle", event => {
    if (event.newState === "open") positionFixPopover();
  });
  window.addEventListener("resize", positionFixPopover);
  document.addEventListener("scroll", positionFixPopover, true);
  for (const type of ["focus", "input"]) {
    find("#issueBugFixMinutes").addEventListener(type, () => {
      fixForm.elements.fix_delay.value = "custom";
    });
  }
  async function saveScheduledFix(cancel = false) {
    const row = data?.items.find(item => item.id === fixPopover.dataset.recordId);
    if (!row || row.id !== selectedBugId || fixSaving || fixDelayButton.disabled) return;
    const custom = find("#issueBugFixMinutes");
    const choice = fixForm.elements.fix_delay.value;
    if (!cancel && choice === "custom" && (!custom.value || !custom.reportValidity())) {
      if (!custom.value) {
        custom.required = true;
        custom.reportValidity();
        custom.required = false;
      }
      return;
    }
    const minutes = Number(choice === "custom" ? custom.value : choice);
    const opening = openSequence;
    fixSaving = true;
    ++fixRequestSequence;
    for (const control of fixForm.elements) control.disabled = true;
    find("#issueBugFixError").hidden = true;
    renderBugDesk();
    try {
      const result = await request(`/api/issues/bugs/${encodeURIComponent(row.id)}/scheduled-fix`, {
        method: cancel ? "DELETE" : "PUT",
        headers: { "Content-Type": "application/json" },
        ...(cancel ? {} : { body: JSON.stringify({ minutes, expected_status: row.status }) })
      });
      if (opening !== openSequence) return;
      acceptScheduledFixes(result);
      closeFixPopover();
    } catch (error) {
      if (opening !== openSequence) return;
      const message = find("#issueBugFixError");
      message.textContent = error.message;
      message.hidden = false;
      positionFixPopover();
    } finally {
      fixSaving = false;
      for (const control of fixForm.elements) control.disabled = false;
      if (data && kind === "bugs") renderBugDesk();
    }
  }
  fixForm.addEventListener("submit", event => {
    event.preventDefault();
    saveScheduledFix();
  });
  find("#issueBugFixCancel").addEventListener("click", () => saveScheduledFix(true));
  setInterval(() => {
    if (kind !== "bugs" || !root.classList.contains("active")) {
      closeFixPopover();
      return;
    }
    if (document.hidden) return;
    renderScheduledFix();
    if (Date.now() - fixLastPoll >= 3000) refreshScheduledFixes();
  }, 1000);
  async function copyBugTitle(button) {
    const title = button.textContent;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(title);
      } else {
        const input = document.createElement("textarea");
        input.value = title;
        input.readOnly = true;
        input.style.position = "fixed";
        input.style.opacity = "0";
        document.body.appendChild(input);
        const focused = document.activeElement;
        try {
          input.select();
          if (!document.execCommand("copy")) throw new Error("复制失败");
        } finally {
          input.remove();
          focused?.focus({
            preventScroll: true
          });
        }
      }
      toast("已复制", "success");
    } catch {
      toast("复制失败，请重试", "error");
    }
  }
  async function nextBug() {
    if (!data || submittingBug || creatingDiscussion) return;
    const index = data.items.findIndex(row => row.id === selectedBugId);
    if (index < data.items.length - 1) selectBug(data.items[index + 1].id);else if (page < data.page_count) {
      selectedBugId = "";
      page++;
      await load();
    }
  }
  async function updateBugStatus(status) {
    const row = data?.items.find(item => item.id === selectedBugId);
    if (kind !== "bugs" || !row || fixSaving || submittingBug || creatingDiscussion || data.sync.submitting || row.status === status) return;
    const opening = openSequence;
    closeFixPopover();
    const showStatus = (message, failed = false) =>
      showActionStatus(find("#issueBugActionStatus"), message, failed);
    submittingBug = {
      id: row.id,
      status
    };
    renderBugDesk();
    find("#issueSyncButton").disabled = true;
    showStatus(`正在标记为“${status}”…`);
    try {
      const result = await request(
        `/api/issues/bugs/${encodeURIComponent(row.id)}/status`,
        {
        method: "POST",
        body: JSON.stringify({
          status,
          expected_status: row.status
        })
      }
      );
      if (opening !== openSequence) return;
      showStatus(result.warning || `已标记为“${result.status}”`, Boolean(result.warning));
      await load();
      await refreshScheduledFixes();
    } catch (error) {
      if (opening !== openSequence) return;
      showStatus(`保存失败：${error.message}`, true);
      await load();
    } finally {
      submittingBug = null;
      if (data) {
        setStatus(data.sync);
        if (kind === "bugs") renderBugDesk();
      }
    }
  }
  async function updateSelectedBugStatuses(status) {
    if (kind !== "bugs" || !data || fixSaving || submittingBug || creatingDiscussion || data.sync.submitting || root.getAttribute("aria-busy") === "true") return;
    const records = data.items.filter(row => selectedBugs.has(row.id)).map(row => ({
      id: row.id,
      expected_status: row.status
    }));
    if (!records.length) return;
    const opening = openSequence;
    const showStatus = (message, failed = false) =>
      showActionStatus(find("#issueBugBatchStatus"), message, failed, true);
    submittingBug = {
      ids: records.map(row => row.id),
      status
    };
    form.inert = true;
    form.elements.q.disabled = true;
    renderBugDesk();
    find("#issueSyncButton").disabled = true;
    showStatus(`正在更新 ${records.length} 条 Bug…`);
    try {
      const result = await request(
        "/api/issues/bugs/status",
        {
        method: "POST",
        body: JSON.stringify({
          records,
          status
        })
      }
      );
      if (opening !== openSequence) return;
      selectedBugs.clear();
      showStatus(result.warning || `${result.updated_count} 条 Bug 已标记为“${result.status}”`, Boolean(result.warning));
      await load();
      await refreshScheduledFixes();
    } catch (error) {
      if (opening !== openSequence) return;
      showStatus(`批量更新失败：${error.message}`, true);
      await load();
    } finally {
      submittingBug = null;
      if (opening === openSequence) {
        form.inert = false;
        form.elements.q.disabled = false;
      }
      if (data) {
        setStatus(data.sync);
        if (kind === "bugs") renderBugDesk();
      }
    }
  }
  function renderOverview() {
    IssueDashboard.render(find("#issueDashboard"), data.dashboard);
  }
  function render() {
    find("#issueContent").hidden = false;
    renderFilters();
    const overview = kind === "overview";
    find("#issueDashboard").hidden = !overview;
    find("#issueList").hidden = overview;
    const source = find("#issueSource");
    source.hidden = overview;
    if (overview) return renderOverview();
    source.href = data.sources[kind];
    find("#issueWorkspace").classList.toggle("is-bug-workspace", kind === "bugs");
    workspaceResizer.hidden = kind !== "bugs";
    if (kind === "bugs") applyWorkspaceRatio();
    find("#issueBugDesk").hidden = kind !== "bugs";
    find("#issueBugToolbar").hidden = kind !== "bugs";
    find("#issueBugStages").hidden = kind !== "bugs";
    if (kind === "bugs") find("#issueBugStages").innerHTML = [["all", "全部"], ["pending", "待处理"], ["release", "已修复待发布"], ["fixed", "已修复"]].filter(([value]) => value === "all" || data.bug_stages[value] > 0).map(([value, label]) => `<button type="button"
              data-bug-stage="${value}"
              aria-pressed="${value === bugStage}"
              class="issue-bug-stage ${value === bugStage ? "active" : ""}">
                  ${["release", "fixed"].includes(value) ? statusTag(label) : escape(label)}
                  ` +
      `<span class="issue-bug-stage-count">${data.bug_stages[value]}</span>
              ` +
      `</button>`).join("");
    renderRows();
    const pages = data.page_count;
    const groupLabel = filters.sort_by === "priority" ? "优先级分组" : "版本";
    find("#issuePageInfo").textContent = `第 ${page} / ${pages} 页 · ${kind === "requirements" ? `共 ${data.total_versions} 个${groupLabel}` : `每页 ${data.page_size} 条`}`;
    find("#issuePrevious").disabled = page <= 1;
    find("#issueNext").disabled = page >= pages;
  }
  function readUrlFilters(parameters) {
    const urlFilters = {};
    for (const key of urlFilterKeys) {
      if (parameters.has(key)) urlFilters[key] = key === "project" ? parameters.getAll(key) : parameters.get(key);
    }
    const conditions = JSON.parse(parameters.get("condition_filter") || '{"logic":"and","rules":[]}');
    if (parameters.has("include_family") && !["0", "1"].includes(parameters.get("include_family"))) throw new Error("需求层级显示设置无效");
    if (parameters.has("version_desc") && !["0", "1"].includes(parameters.get("version_desc"))) throw new Error("版本排序设置无效");
    if (parameters.has("version_desc") && !parameters.has("sort_order")) urlFilters.sort_order = parameters.get("version_desc") === "1" ? "desc" : "asc";
    if (parameters.has("version_desc") && !parameters.has("sort_by")) urlFilters.sort_by = "version";
    delete urlFilters.version_desc;
    if (parameters.has("sort_by") && !["version", "priority"].includes(parameters.get("sort_by"))) throw new Error("需求排序方式无效");
    if (parameters.has("sort_order") && !["asc", "desc"].includes(parameters.get("sort_order"))) throw new Error("需求排列顺序无效");
    if (!conditions || !["and", "or"].includes(conditions.logic) || !Array.isArray(conditions.rules) || conditions.rules.length > 50 || conditions.rules.some(rule => !rule || !conditionFields.includes(rule.field) || !["includes", "excludes"].includes(rule.operator) || !Array.isArray(rule.values) || rule.values.some(value => typeof value !== "string"))) {
      throw new Error("链接中的筛选条件无效");
    }
    return {
      filters: urlFilters,
      condition_filter: conditions
    };
  }
  async function open(nextKind, parameters = new URLSearchParams()) {
    if (!(nextKind in labels)) return;
    closeFixPopover();
    fixLastPoll = 0;
    latestSyncStatus = null;
    if (kind === "overview" && filters.created_from && filters.created_to) {
      overviewParameters = currentOverviewParameters();
    }
    attachmentViewer?.destroy();
    attachmentViewer = null;
    autoSyncControl.disabled = true;
    finishWorkspaceResize();
    const opening = ++openSequence;
    ++sequence;
    clearTimeout(poll);
    clearTimeout(searchTimer);
    const dateFilters = !usingUrlFilters && filters.created_from && filters.created_to && filters.created_from <= filters.created_to ?
      {
      created_from: filters.created_from,
      created_to: filters.created_to
    } :
      {};
    if (searchSavePending) {
      searchSavePending = false;
      await savePreferences();
    } else await preferenceQueue;
    if (opening !== openSequence) return;
    kind = nextKind;
    projectBindings = null;
    bindingProjects = [];
    projectBindingLoading = false;
    find("#issueOpenProject").hidden = true;
    if (projectBindingDialog.open) projectBindingDialog.close();
    notificationControl.hidden = kind === "requirements";
    applyAutoSyncPreferences({ auto_sync: autoSyncEnabled });
    selectedBugId = nextKind === "bugs" ? parameters.get("active_bug") || "" : "";
    restoringBugId = selectedBugId;
    preserveBugStage = nextKind === "bugs" && parameters.has("active_bug");
    selectedBugs.clear();
    bugSelectionScope = "";
    selectedRequirements.clear();
    requirementSelectionScope = "";
    bugStage = nextKind === "bugs" && ["all", "pending", "release", "fixed"].includes(parameters.get("bug_stage")) ? parameters.get("bug_stage") : "all";
    bugDetailKey = "";
    find("#issueBugActionStatus").textContent = "";
    find("#issueBugBatchStatus").hidden = true;
    find("#issueBugBatchActions").hidden = true;
    find("#issueBugDiscussionStatus").hidden = true;
    collapsedRequirements.clear();
    collapsedVersions.clear();
    usingUrlFilters = parameters.has("condition_filter") || urlFilterKeys.some(key => parameters.has(key));
    page = 1;
    data = null;
    renderRequirementSelection();
    find("#issueActionStatus").hidden = true;
    find("#issueContent").hidden = true;
    find("#issueList").hidden = kind === "overview";
    if (find("#issueDetailDialog").open) find("#issueDetailDialog").close();
    if (find("#issueFilterDialog").open) find("#issueFilterDialog").close();
    find("#issueFilterButton").hidden = usingUrlFilters;
    dropdownControls.closeAll();
    form.inert = true;
    form.elements.q.disabled = true;
    find("#issueSyncButton").disabled = true;
    renderTableHeader();
    find("#issueProjectMultiFilter").hidden = kind !== "requirements";
    find("#issueFamilyFilter").hidden = kind !== "requirements";
    find("#issueRequirementSort").hidden = kind !== "requirements";
    find("#issueSource").hidden = true;
    document.querySelectorAll("[data-issue-kind]").forEach(button => button.classList.toggle("active", button.dataset.issueKind === kind));
    try {
      let preferences = null,
        autoSyncError = "";
      try {
        preferences = await request(`/api/issues/preferences/${kind}`);
      } catch (error) {
        if (!usingUrlFilters) throw error;
        autoSyncError = `读取页面配置失败：${error.message}`;
      }
      if (opening !== openSequence) return;
      applyAutoSyncPreferences(preferences);
      autoSyncControl.disabled = !preferences;
      const saved = usingUrlFilters ? readUrlFilters(parameters) : preferences;
      filters = usingUrlFilters ?
        saved.filters :
        {
        q: saved.filters.q || "",
        include_family: saved.filters.include_family || "0",
        sort_by: saved.filters.sort_by || "version",
        sort_order: saved.filters.sort_order || "asc",
        date_to_today: saved.filters.date_to_today || "0",
        ...dateFilters
      };
      if (usingUrlFilters || !Object.keys(dateFilters).length) {
        explicitDateFields = new Set(dateFields.filter(field => filters[field]));
      }
      conditionFilter = saved.condition_filter;
      if (kind === "requirements") {
        conditionFilter = {
          ...conditionFilter,
          rules: conditionFilter.rules.map(rule => rule.field === "scope" ? {
            ...rule,
            values: rule.values.filter(value => !["urgent", "urgent_overdue"].includes(value))
          } : rule).filter(rule => rule.values.length)
        };
        if (["urgent", "urgent_overdue"].includes(filters.scope)) delete filters.scope;
        if (usingUrlFilters && filters.include_family === undefined) {
          filters.include_family = preferences?.filters?.include_family || "0";
        }
        if (usingUrlFilters) {
          filters.sort_by ??= preferences?.filters?.sort_by || "version";
          filters.sort_order ??= preferences?.filters?.sort_order || "asc";
        }
        requirementProjects = usingUrlFilters ? [...(filters.project || [])] : saved.requirement_projects;
        activeRequirementProject = usingUrlFilters ? "" : saved.active_project;
      }
      if (autoSyncError) preferenceError(autoSyncError);else find("#issuePreferenceStatus").hidden = true;
    } catch (error) {
      if (opening !== openSequence) return;
      autoSyncEnabled = false;
      autoSyncControl.checked = false;
      autoSyncControl.setAttribute("aria-checked", "false");
      if (usingUrlFilters) {
        find("#issueProjectTabs").hidden = true;
        root.setAttribute("aria-busy", "false");
        preferenceError(`链接中的筛选条件加载失败：${error.message}`);
        return;
      }
      filters = {
        ...dateFilters
      };
      if (!Object.keys(dateFilters).length) explicitDateFields.clear();
      conditionFilter = {
        logic: "and",
        rules: []
      };
      if (kind === "requirements") {
        requirementProjects = [];
        activeRequirementProject = "";
      }
      preferenceError(`筛选设置加载失败：${error.message}`);
    }
    if (kind === "requirements") applyRequirementProject();else if (!usingUrlFilters) delete filters.project;
    for (const control of form.elements) {
      if (!control.name) continue;
      if (control.type === "checkbox") {
        control.checked = filters[control.name] === "1";
        continue;
      }
      const defaultValue = {
        sort_by: "version",
        sort_order: "asc"
      }[control.name] || "";
      const value = Array.isArray(filters[control.name]) ? filters[control.name][0] || defaultValue : filters[control.name] || defaultValue;
      if (control.tagName === "SELECT" && value && ![...control.options].some(option => option.value === value)) control.add(new Option(value, value));
      control.value = value;
    }
    form.inert = false;
    form.elements.created_to.readOnly = filters.date_to_today === "1";
    form.elements.q.disabled = false;
    conditionBuilder.set(kind, {}, conditionFilter);
    form.elements.condition_logic.value = conditionFilter.logic;
    dropdownControls.refresh();
    renderProjectOptions();
    renderProjectTabs();
    if (kind === "requirements") loadProjectBindings(opening);
    find("#issueSyncButton").disabled = false;
    load();
  }
  function jump(target, changes, resetFilters = false) {
    const jumpFilters = resetFilters ? {
      created_from: filters.created_from,
      created_to: filters.created_to,
      date_to_today: filters.date_to_today || "0"
    } : {
      ...filters
    };
    // Cross-page links inherit the requirement page's saved display settings.
    if (target === "requirements" && kind !== "requirements") {
      for (const key of ["include_family", "version_desc", "sort_by", "sort_order"]) delete jumpFilters[key];
    }
    const conditions = resetFilters ? {
      logic: "and",
      rules: []
    } : JSON.parse(JSON.stringify(conditionFilter));
    for (const [field, value] of Object.entries(changes)) {
      if (["q", "dashboard_scope", "test_date"].includes(field)) jumpFilters[field] = value;else {
        delete jumpFilters[field];
        conditions.rules = conditions.rules.filter(rule => rule.field !== field);
        if (value) conditions.rules.push({
          field,
          operator: "includes",
          values: Array.isArray(value) ? value : [value]
        });
      }
    }
    const parameters = new URLSearchParams({
      condition_filter: JSON.stringify(conditions)
    });
    for (const [key, value] of Object.entries(jumpFilters)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined && item !== null && item !== "") parameters.append(key, item);
      }
    }
    navigate(`${target === "overview" ? "issues" : target}?${parameters}`);
  }
  function requirementPriorityEditor(row) {
    const currentPriority = row.priority || "";
    const options = ["", ...(data.requirement_priorities || [])].map(priority => {
      const value = escape(priority);
      const selected = priority === currentPriority ? "selected" : "";
      return `<option value="${value}" data-priority="${value}" style="${priorityStyle(priority)}" ${selected}>${escape(priority || "未设置")}</option>`;
    }).join("");
    return `<div class="issue-priority-editor">
      <select
        id="issueRequirementPriority"
        class="form-select form-select-sm"
        data-record-id="${escape(row.id)}"
        data-priority="${escape(currentPriority)}"
        style="${priorityStyle(currentPriority)}"
        aria-label="设置需求优先级，选择后自动保存"
        ${savingRequirementPriority ? "disabled" : ""}
      >${options}</select>
      <p id="issueRequirementPriorityStatus" class="small mb-0" role="status" aria-live="polite"></p>
    </div>`;
  }
  function detail(id) {
    const row = data?.items.find(item => item.id === id);
    if (!row) return;
    if (kind === "bugs") {
      selectBug(id);
      return;
    }
    const pairs = [
      ["项目", escape(list(row.project))],
      ["版本", escape(list(row.version))],
      ["状态", statusTag(row.status)],
      ["优先级", requirementPriorityEditor(row)],
      ["开发人员", escape(names(row.developers))],
      ["创建时间", escape(row.created_at?.replace("T", " ") || "")],
      ["计划完成", date(row.due_at || row.deadline)],
      ["需求层级", row.is_child ? "子需求" : "主需求"],
      ["提测截止日期", testDeadline(row)],
      ["产品", escape(names(row.products))],
      ["测试人员", escape(names(row.testers))],
      ["预计开始", date(row.start_at)],
      ["需求分类", escape(row.category)],
      ["产品文档", safeLink(row.document)],
      ["设计稿", safeLink(row.design)],
      ["设计人员", escape(names(row.designers))]
    ];
    find("#issueDetailContent").innerHTML = `<div class="issue-detail-title">${recordTitle(row)}</div>` +
      `<small class="muted">${escape(row.id)}</small><dl class="issue-detail-grid">${pairs.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl>` +
      `<div class="issue-detail-footer">${safeLink(row.source_url, "在飞书打开详情")}</div>`;
    const dialog = find("#issueDetailDialog");
    if (!dialog.open) dialog.showModal();
  }
  async function saveRequirementPriority(recordId) {
    if (savingRequirementPriority || kind !== "requirements") return;
    const select = find("#issueRequirementPriority");
    if (!select || select.dataset.recordId !== recordId) return;
    const priority = select.value;
    const previousPriority = data?.items.find(row => row.id === recordId)?.priority || "";
    const opening = openSequence;
    savingRequirementPriority = true;
    select.disabled = true;
    const showStatus = (message, failed = false) => {
      if (opening !== openSequence || find("#issueRequirementPriority")?.dataset.recordId !== recordId) return;
      showActionStatus(find("#issueRequirementPriorityStatus"), message, failed);
    };
    try {
      const result = await request(
        `/api/issues/requirements/${encodeURIComponent(recordId)}/priority`,
        {
        method: "PUT",
        body: JSON.stringify({
          priority
        })
      }
      );
      if (opening !== openSequence) return;
      const family = new Set(result.record_ids);
      for (const row of data?.items || []) if (family.has(row.id)) row.priority = result.priority;
      const currentSelect = find("#issueRequirementPriority");
      if (currentSelect && family.has(currentSelect.dataset.recordId)) {
        currentSelect.value = result.priority;
        currentSelect.dataset.priority = result.priority;
        currentSelect.style.cssText = priorityStyle(result.priority);
      }
      selectedRequirements.clear();
      // showStatus("优先级已保存，父子需求已同步更新。");
      await load();
    } catch (error) {
      const currentSelect = find("#issueRequirementPriority");
      if (opening === openSequence && currentSelect?.dataset.recordId === recordId) {
        currentSelect.value = previousPriority;
        currentSelect.dataset.priority = previousPriority;
        currentSelect.style.cssText = priorityStyle(previousPriority);
      }
      showStatus(`保存失败：${error.message}`, true);
    } finally {
      savingRequirementPriority = false;
      const currentSelect = find("#issueRequirementPriority");
      if (currentSelect) currentSelect.disabled = false;
    }
  }
  async function updateSelectedRequirementStatuses(status) {
    if (kind !== "requirements" || !data || searchSavePending || submittingRequirements.size || creatingDiscussion || data.sync.submitting || root.getAttribute("aria-busy") === "true" || !form.checkValidity() || filters.created_from > filters.created_to) return;
    const selectedRows = data.items.filter(row => selectedRequirements.has(row.id));
    const records = selectedRows.map(row => ({
      id: row.id,
      expected_status: row.status
    }));
    if (!records.length) return;
    const opening = openSequence;
    const actionStatus = find("#issueActionStatus");
    const showStatus = (message, failed = false) =>
      showActionStatus(actionStatus, message, failed, true);
    const submittingTesting = status === "测试中";
    const action = submittingTesting ? "提测" : "状态更新";
    if (submittingTesting && selectedRows.some(row => !canSubmitRequirement(row))) {
      showStatus("部分需求当前无法提测，请取消勾选后重试", true);
      return;
    }
    for (const record of records) submittingRequirements.add(record.id);
    submittingRequirementStatus = status;
    form.inert = true;
    form.elements.q.disabled = true;
    renderRequirementSelection();
    find("#issueSyncButton").disabled = true;
    showStatus(submittingTesting ? `正在提测 ${records.length} 条需求…` : `正在将 ${records.length} 条需求标记为“${status}”…`);
    try {
      const result = await request(
        submittingTesting ? "/api/issues/requirements/submit-testing" : "/api/issues/requirements/status",
        {
        method: "POST",
        body: JSON.stringify({
          records,
          status
        })
      }
      );
      if (opening !== openSequence) return;
      selectedRequirements.clear();
      showStatus(result.warning || (submittingTesting ? `${result.updated_count} 条需求已提测` : `${result.updated_count} 条需求已标记为“${result.status}”`), Boolean(result.warning));
      await load();
    } catch (error) {
      if (opening !== openSequence) return;
      showStatus(`${action}失败：${error.message}`, true);
      await load();
    } finally {
      submittingRequirements.clear();
      submittingRequirementStatus = "";
      if (opening === openSequence) {
        form.inert = false;
        form.elements.q.disabled = false;
        renderRequirementSelection();
        if (data) setStatus(data.sync);
      }
    }
  }
  form.addEventListener(
    "change",
    event => {
    if (!event.target.name || event.target.name === "q") return;
    if (event.target.name === "condition_logic") return conditionBuilder.setLogic(event.target.value);
    filters[event.target.name] = event.target.type === "checkbox" ? event.target.checked ? "1" : "0" : event.target.value;
    if (event.target.name === "date_to_today") {
      form.elements.created_to.readOnly = event.target.checked;
      if (!event.target.checked) explicitDateFields.add("created_to");
    }
    if (["sort_by", "sort_order"].includes(event.target.name)) collapsedVersions.clear();
    if (dateFields.includes(event.target.name)) {
      explicitDateFields.add(event.target.name);
      data = null;
      find("#issueContent").hidden = true;
    } else savePreferences();
    page = 1;
    load();
  }
  );
  form.elements.q.addEventListener(
    "input",
    event => {
    filters.q = event.target.value;
    selectedBugs.clear();
    renderBugSelection();
    searchSavePending = true;
    selectedRequirements.clear();
    renderRequirementSelection();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchSavePending = false;
      page = 1;
      savePreferences();
      load();
    }, 300);
  }
  );
  find("#issueRecentDates").addEventListener(
    "click",
    () => {
    explicitDateFields.clear();
    delete filters.created_from;
    delete filters.created_to;
    form.elements.created_from.value = "";
    form.elements.created_to.value = "";
    data = null;
    find("#issueContent").hidden = true;
    page = 1;
    load();
  }
  );
  find("#issueReset").addEventListener(
    "click",
    () => {
    clearTimeout(searchTimer);
    searchSavePending = false;
    filters = {};
    explicitDateFields.clear();
    conditionFilter = {
      logic: "and",
      rules: []
    };
    requirementProjects = [];
    activeRequirementProject = "";
    renderProjectTabs();
    page = 1;
    data = null;
    find("#issueContent").hidden = true;
    form.reset();
    form.elements.created_to.readOnly = false;
    conditionBuilder.set(kind, {}, conditionFilter);
    dropdownControls.refresh();
    renderProjectOptions();
    savePreferences();
    load();
  }
  );
  find("#issuePrevious").addEventListener("click", () => {
    page--;
    load();
  });
  find("#issueNext").addEventListener("click", () => {
    page++;
    load();
  });
  find("#issueAddCondition").addEventListener("click", () => conditionBuilder.add());
  find("#issueFilterButton").addEventListener("click", () => {
    if (!find("#issueFilterDialog").open) find("#issueFilterDialog").showModal();
  });
  find("#issueCloseFilter").addEventListener("click", () => find("#issueFilterDialog").close());
  find("#issueFilterDialog").addEventListener("close", () => dropdownControls.closeAll());
  find("#issueFilterDone").addEventListener(
    "click",
    () => {
    if (!form.reportValidity()) return;
    if (filters.created_from > filters.created_to) return load();
    find("#issueFilterDialog").close();
  }
  );
  async function syncData() {
    if (syncRequestPending || form.inert || submittingRequirements.size || submittingBug || creatingDiscussion) return;
    if (!form.checkValidity() || filters.created_from > filters.created_to) {
      if (!find("#issueFilterDialog").open) find("#issueFilterDialog").showModal();
      form.reportValidity();
      return load();
    }
    const current = sequence;
    syncRequestPending = true;
    find("#issueSyncButton").disabled = true;
    try {
      await request("/api/issues/sync", { method: "POST" });
      if (current !== sequence) return;
      await load();
    } catch (error) {
      if (current !== sequence) return;
      find("#issueSyncStatus").textContent = `同步失败：${error.message}`;
      find("#issueSyncStatus").classList.add("issue-sync-error");
      find("#issueSyncButton").disabled = false;
    } finally {
      syncRequestPending = false;
    }
  }
  find("#issueSyncButton").addEventListener("click", () => syncData());
  autoSyncControl.addEventListener("change", () => {
    const target = kind;
    const opening = openSequence;
    const enabled = autoSyncControl.checked;
    autoSyncControl.disabled = true;
    preferenceQueue = preferenceQueue.then(async () => {
      const saved = await request(`/api/issues/preferences/${target}`, {
        method: "PATCH",
        body: JSON.stringify({ auto_sync: enabled }),
      });
      applyAutoSyncPreferences(saved);
      if (opening === openSequence) find("#issuePreferenceStatus").hidden = true;
    }).catch(error => {
      if (opening === openSequence) {
        applyAutoSyncPreferences({ auto_sync: autoSyncEnabled });
        preferenceError(`自动同步设置保存失败：${error.message}`);
      }
    }).finally(() => {
      if (opening === openSequence) autoSyncControl.disabled = false;
    });
  });
  find("#issueCloseDetail").addEventListener("click", () => find("#issueDetailDialog").close());
  find("#issueOpenProject").addEventListener("click", openBoundProject);
  for (const type of ["keydown", "keyup"]) {
    window.addEventListener(type, event => {
      const modifier = event.metaKey || event.ctrlKey;
      if (projectBindingModifier === modifier) return;
      projectBindingModifier = modifier;
      renderProjectBindingButton();
    });
  }
  window.addEventListener("blur", () => {
    projectBindingModifier = false;
    renderProjectBindingButton();
  });
  find("#issueBindingProject").addEventListener("change", () => renderBindingSubprojects());
  find("#issueProjectBindingForm").addEventListener("submit", saveProjectBinding);
  for (const id of ["issueCloseProjectBinding", "issueCancelProjectBinding"]) {
    find(`#${id}`).addEventListener("click", () => {
      if (!projectBindingSaving) projectBindingDialog.close();
    });
  }
  projectBindingDialog.addEventListener("cancel", event => {
    if (projectBindingSaving) event.preventDefault();
  });
  find("#issueBugSkip").addEventListener("click", nextBug);
  for (const button of root.querySelectorAll("[data-requirement-status]")) {
    button.addEventListener("click", () => updateSelectedRequirementStatuses(button.dataset.requirementStatus));
  }
  find("#issueBugDetail").addEventListener(
    "error",
    event => {
    if (!event.target.matches("[data-attachment-media]")) return;
    event.target.hidden = true;
    event.target.closest(".issue-media").querySelector("[data-attachment-error]").hidden = false;
  },
    true
  );
  root.addEventListener(
    "change",
    event => {
    if (event.target.matches("#issueRequirementPriority")) {
      event.target.dataset.priority = event.target.value;
      event.target.style.cssText = priorityStyle(event.target.value);
      saveRequirementPriority(event.target.dataset.recordId);
      return;
    }
    const checkbox = event.target;
    if (checkbox.matches("[data-version-check]")) {
      if (checkbox.disabled || kind !== "requirements" || !data) return;
      for (const row of data.items) {
        if (row.version_group !== checkbox.dataset.versionCheck) continue;
        if (checkbox.checked) selectedRequirements.add(row.id);else selectedRequirements.delete(row.id);
      }
      find("#issueActionStatus").hidden = true;
      renderRequirementSelection();
      return;
    }
    if (checkbox.matches("[data-requirement-check]")) {
      if (checkbox.disabled || kind !== "requirements" || !data) return;
      const id = checkbox.dataset.requirementCheck;
      for (const row of data.items) {
        if (row.id !== id && !(row.tree_ancestors || []).includes(id)) continue;
        if (checkbox.checked) selectedRequirements.add(row.id);else selectedRequirements.delete(row.id);
      }
      find("#issueActionStatus").hidden = true;
      renderRequirementSelection();
      return;
    }
    if (!checkbox.matches("[data-bug-check], [data-bug-select-all]") || checkbox.disabled || kind !== "bugs" || !data) return;
    const ids = checkbox.hasAttribute("data-bug-select-all") ? data.items.map(row => row.id) : [checkbox.dataset.bugCheck];
    for (const id of ids) {
      if (checkbox.checked) selectedBugs.add(id);else selectedBugs.delete(id);
    }
    find("#issueBugBatchStatus").hidden = true;
    renderBugSelection();
  }
  );
  root.addEventListener(
    "click",
    event => {
    const discussionLink = event.target.closest("[data-access-discussion]");
    if (discussionLink) {
      event.preventDefault();
      accessDiscussion(discussionLink);
      return;
    }
    if (event.target.closest("[data-bug-check], [data-bug-select-all], [data-version-check]")) return;
    const title = event.target.closest("[data-detail]");
    if (title) {
      if (title.tagName === "A" && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0)) return;
      event.preventDefault();
      detail(title.dataset.detail);
      return;
    }
    const button = event.target.closest("button");
    const bugRow = event.target.closest("[data-select-bug]");
    if (bugRow && !event.target.closest("a, button")) {
      selectBug(bugRow.dataset.selectBug);
      return;
    }
    if (!button) return;
    if (button.hasAttribute("data-preview-image")) {
      previewAttachment(button);
      return;
    }
    if (button.hasAttribute("data-copy-bug-title")) {
      copyBugTitle(button);
      return;
    }
    if (button.hasAttribute("data-create-bug-discussion")) {
      createBugDiscussion();
      return;
    }
    if (button.hasAttribute("data-create-requirement-discussion")) {
      createRequirementDiscussion(button.dataset.createRequirementDiscussion);
      return;
    }
    if (button.hasAttribute("data-retry-attachment")) {
      const card = button.closest(".issue-media");
      const media = card.querySelector("[data-attachment-media]");
      const source = new URL(media.src);
      source.searchParams.set("retry", String(Date.now()));
      card.querySelector("[data-attachment-error]").hidden = true;
      media.hidden = false;
      media.src = source.href;
      if (media.tagName === "VIDEO") media.load();
      return;
    }
    if (button.hasAttribute("data-bug-batch-status")) {
      updateSelectedBugStatuses(button.dataset.bugBatchStatus);
      return;
    }
    if (button.hasAttribute("data-bug-status")) {
      updateBugStatus(button.dataset.bugStatus);
      return;
    }
    if (button.hasAttribute("data-bug-stage")) {
      if (bugStage === button.dataset.bugStage || submittingBug || creatingDiscussion) return;
      bugStage = button.dataset.bugStage;
      page = 1;
      selectedBugId = "";
      find("#issueBugActionStatus").textContent = "";
      return load();
    }
    if (button.hasAttribute("data-toggle-requirement")) {
      const id = button.dataset.toggleRequirement;
      if (collapsedRequirements.has(id)) collapsedRequirements.delete(id);else collapsedRequirements.add(id);
      renderRows();
      [...root.querySelectorAll("[data-toggle-requirement]")].find(toggle => toggle.dataset.toggleRequirement === id)?.focus();
      return;
    }
    if (button.hasAttribute("data-requirement-project")) {
      if (submittingRequirements.size || creatingDiscussion) return;
      const project = button.dataset.requirementProject;
      requirementProjects = requirementProjects.includes(project) ? requirementProjects.filter(value => value !== project) : [...requirementProjects, project];
      if (!requirementProjects.includes(activeRequirementProject)) activeRequirementProject = "";
      applyRequirementProject();
      savePreferences();
      renderProjectOptions();
      renderProjectTabs();
      [...find("#issueProjectChoices").querySelectorAll("button")].find(option => option.dataset.requirementProject === project)?.focus();
      find("#issueContent").hidden = true;
      page = 1;
      return load();
    }
    if (button.hasAttribute("data-requirement-project-tab")) {
      if (submittingRequirements.size || creatingDiscussion) return;
      activeRequirementProject = button.dataset.requirementProjectTab;
      applyRequirementProject();
      savePreferences();
      renderProjectTabs();
      page = 1;
      find("#issueContent").hidden = true;
      return load();
    }
    if (button.hasAttribute("data-release-projects")) {
      const projects = JSON.parse(button.dataset.releaseProjects);
      const versions = JSON.parse(button.dataset.releaseVersions);
      jump("requirements", {
        project: projects.length ? projects : ["__empty__"],
        version: versions.length ? versions : ["__empty__"]
      }, true);
      return;
    }
    if (button.hasAttribute("data-dashboard-scope")) {
      jump(
          "requirements",
          {
        dashboard_scope: button.dataset.dashboardScope,
        test_date: button.dataset.dashboardDate || "",
        ...(button.hasAttribute("data-dashboard-project") ? {
          project: button.dataset.dashboardProject
        } : {})
      }
        );
      return;
    }
    if (button.hasAttribute("data-dashboard-bug-status")) {
      jump("bugs", {
        dashboard_scope: "bugs",
        test_date: "",
        status: button.dataset.dashboardBugStatus
      });
      return;
    }
    if (button.dataset.relatedId) {
      find("#issueDetailDialog").close();
      jump(button.dataset.relatedKind, {
        q: button.dataset.relatedId
      }, true);
    }
  }
  );
  find("#issueProjectTabs").addEventListener(
    "keydown",
    event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const tabs = [...find("#issueProjectTabs").querySelectorAll('[role="tab"]')];
    const index = tabs.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next].click();
    find('#issueProjectTabs [aria-selected="true"]')?.focus();
  }
  );
  function currentOverviewParameters() {
    if (kind !== "overview") return overviewParameters;
    const parameters = new URLSearchParams({ condition_filter: JSON.stringify(conditionFilter) });
    for (const [key, value] of Object.entries(filters)) {
      if (!["q", "created_from", "created_to", "date_to_today", "dashboard_scope", "test_date", ...conditionFields].includes(key)) continue;
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined && item !== null && item !== "") parameters.append(key, item);
      }
    }
    return parameters.toString();
  }
  function getOverviewParameters() {
    if (kind === "overview" && filters.created_from && filters.created_to) {
      overviewParameters = currentOverviewParameters();
    }
    return overviewParameters;
  }
  function getBugPinTarget() {
    const row = kind === "bugs" ? data?.items.find(item => item.id === selectedBugId) : null;
    if (!row) return null;
    const parameters = new URLSearchParams({ condition_filter: JSON.stringify(conditionFilter) });
    for (const [key, value] of Object.entries(filters).sort(([left], [right]) => left.localeCompare(right))) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined && item !== null && item !== "") parameters.append(key, item);
      }
    }
    parameters.set("bug_stage", bugStage);
    // The active record is navigation state, never a search filter.
    parameters.set("active_bug", selectedBugId);
    return { route: `bugs?${parameters}`, label: `Bug-${row.title || row.id}` };
  }
  function renderPinButton() {
    const target = find("#issueBugPinButton");
    const pin = getBugPinTarget();
    target.replaceChildren();
    if (pin) target.appendChild(createPinButton(pin.route, pin.label));
    renderPinnedPages();
  }
  return { open, getOverviewParameters, getBugPinTarget, renderPinButton, refreshForSnapshot };
})();
