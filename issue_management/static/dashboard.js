window.IssueDashboard = (() => {
  const escape = ReleaseLite.escapeHtml;
  const releaseProjectColors = new Map();
  const releaseColorPalette = [
    ["#e8efff", "#2959b8"],
    ["#f1eaff", "#7840bb"],
    ["#fff0df", "#a45a12"],
    ["#fce7f0", "#ae366c"],
    ["#e1f4f5", "#167780"],
    ["#ffe9e6", "#b94639"],
    ["#e9e8ff", "#5447b0"],
    ["#edf3df", "#5c761d"],
  ];
  let unusedReleaseColors = [...releaseColorPalette];
  function releaseProjectColor(project) {
    if (!releaseProjectColors.has(project)) {
      if (!unusedReleaseColors.length) unusedReleaseColors = [...releaseColorPalette];
      const index = Math.floor(Math.random() * unusedReleaseColors.length);
      releaseProjectColors.set(project, unusedReleaseColors.splice(index, 1)[0]);
    }
    return releaseProjectColors.get(project);
  }
  const colors = {
    overdue: "#ff595f",
    soon: "#ffc334",
    normal: "#5b91ff",
    later: "#c3c9d8",
    today: "#246bfe",
    submitted: "#20c78b",
    scheduled: "#c3c9d8",
  };
  const deadlineLabels = [
    ["overdue", "已逾期"],
    ["soon", "≤ 3 天"],
    ["normal", "4 - 7 天"],
    ["later", "> 7 天"],
  ];
  const weekLabels = [
    ["submitted", "已提测"],
    ["today", "今日提测"],
    ["soon", "临近截止（≤3天）"],
    ["overdue", "已逾期"],
    ["scheduled", "未到截止"],
  ];
  const calendarLabels = [
    ["submitted", "已提测"],
    ["normal", "正常"],
    ["today", "今日提测"],
    ["soon", "临近截止（≤3天）"],
    ["overdue", "已逾期"],
  ];
  function dot(color) {
    return `<i class="issue-dashboard-dot" style="--dot-color:${color}" aria-hidden="true"></i>`;
  }
  function entries(counts, labels, weekly = false) {
    return labels.map(([key, label]) => ({
      label,
      count: counts[key] || 0,
      color: colors[key],
      scope: weekly && key !== "submitted" ? `week_${key}` : key,
    }));
  }
  function legendDescription(item) {
    return `${item.label} ${item.count}`;
  }
  function legendEntry(item, total, index) {
    return (
      `<li>` +
      `<button type="button" data-donut-index="${index}" ${item.status ? `data-dashboard-bug-status="${escape(item.status)}"` : `data-dashboard-scope="${item.scope}"`} title="查看${escape(item.label)}记录">${dot(item.color)}<span class="issue-dashboard-legend-label">${escape(item.label)}</span>` +
      `<b>${item.count}</b>` +
      `<small>(${total ? Math.round((item.count / total) * 100) : 0}%)</small>` +
      `</button>` +
      `</li>`
    );
  }
  function donut(items, total, caption) {
    let position = 0;
    const segments = items
      .map((item, index) => {
        if (item.count <= 0 || total <= 0) return "";
        const start = position;
        position += (item.count / total) * 100;
        return `<span class="issue-dashboard-donut-segment" data-donut-index="${index}" data-donut-start="${start}" data-donut-end="${position}" style="--segment-fill:conic-gradient(transparent 0% ${start}%,${item.color} ${start}% ${position}%,transparent ${position}% 100%)" aria-hidden="true"></span>`;
      }).join("");
    return (
      `<div class="issue-dashboard-donut-layout">` +
      `<div class="issue-dashboard-donut${segments ? "" : " is-empty"}" role="img" aria-label="${escape(caption)}：${total}，${escape(items.map((item) => legendDescription(item)).join("，"))}">` +
      segments +
      `<div class="issue-dashboard-donut-center">` +
      `<b>${total}</b>` +
      `<span>${escape(caption)}</span>` +
      `</div>` +
      `</div>` +
      `<ul class="issue-dashboard-chart-legend">${items.map((item, index) => legendEntry(item, total, index)).join("")}</ul>` +
      `</div>`
    );
  }
  function bindDonutInteractions(root) {
    root.querySelectorAll(".issue-dashboard-donut-layout").forEach((layout) => {
      const chart = layout.querySelector(".issue-dashboard-donut");
      const segments = Array.from(chart.querySelectorAll(".issue-dashboard-donut-segment"));
      const buttons = Array.from(layout.querySelectorAll(".issue-dashboard-chart-legend button"));
      let hoveredIndex = null;
      let focusedIndex = null;
      let activeIndex = null;
      // Conic-gradient layers share a box, so hit-test the visible ring by angle.
      function segmentAt(event) {
        const bounds = chart.getBoundingClientRect();
        const x = (event.clientX - bounds.left) / bounds.width - 0.5;
        const y = (event.clientY - bounds.top) / bounds.height - 0.5;
        const radius = Math.hypot(x, y);
        if (radius < 0.29 || radius > 0.5) return null;
        const position = ((Math.atan2(x, -y) / (2 * Math.PI) + 1) % 1) * 100;
        return segments.find((item) => position >= Number(item.dataset.donutStart) && position < Number(item.dataset.donutEnd));
      }
      function update() {
        const index = hoveredIndex ?? focusedIndex;
        if (index === activeIndex) return;
        activeIndex = index;
        chart.classList.toggle("has-active-segment", segments.some((segment) => segment.dataset.donutIndex === index));
        segments.forEach((segment) => segment.classList.toggle("is-active", segment.dataset.donutIndex === index));
        buttons.forEach((button) => button.classList.toggle("is-active", button.dataset.donutIndex === index));
      }
      buttons.forEach((button) => {
        button.addEventListener("pointerenter", () => {
          hoveredIndex = button.dataset.donutIndex;
          update();
        });
        button.addEventListener("pointerleave", () => {
          hoveredIndex = null;
          update();
        });
        button.addEventListener("focus", () => {
          focusedIndex = button.dataset.donutIndex;
          update();
        });
        button.addEventListener("blur", () => {
          focusedIndex = null;
          update();
        });
      });
      chart.addEventListener("pointermove", (event) => {
        const segment = segmentAt(event);
        chart.classList.toggle("is-clickable", Boolean(segment));
        hoveredIndex = segment?.dataset.donutIndex ?? null;
        update();
      });
      chart.addEventListener("pointerleave", () => {
        chart.classList.remove("is-clickable");
        hoveredIndex = null;
        update();
      });
      chart.addEventListener("click", (event) => {
        const segment = segmentAt(event);
        if (segment) buttons.find((button) => button.dataset.donutIndex === segment.dataset.donutIndex)?.click();
      });
    });
  }
  function metric(title, value, detail, tone, icon, decoration, scope) {
    return (
      `<button type="button" class="issue-dashboard-metric" data-tone="${tone}" data-dashboard-scope="${scope}">` +
      `<i class="bi bi-${icon} issue-dashboard-metric-icon" aria-hidden="true"></i>` +
      `<span class="issue-dashboard-metric-content">` +
      `<span class="issue-dashboard-metric-title">${title}</span>` +
      `<b class="issue-dashboard-metric-value">${value}</b>` +
      `${detail ? `<span class="issue-dashboard-metric-detail">${detail}</span>` : ""}</span>` +
      `<i class="bi bi-${decoration} issue-dashboard-metric-decoration" aria-hidden="true"></i>` +
      `<i class="bi bi-arrow-right issue-dashboard-metric-arrow" aria-hidden="true"></i>` +
      `</button>`
    );
  }
  function calendarDay(day, index, maximum) {
    const segments = calendarLabels.map(([key, label]) => ({ key, label, count: day.counts[key] || 0 })).filter((item) => item.count > 0);
    const description = `${day.date}，${day.count} 个提测需求${day.today ? "，今天" : ""}${segments.map((item) => `，${item.label} ${item.count} 个`).join("")}`;
    const countColor = segments.length === 1 ? colors[segments[0].key] : "#3e4a61";
    return (
      `<button type="button" class="issue-dashboard-day${day.today ? " is-today" : ""}${day.count ? "" : " is-empty"}" data-dashboard-scope="weekly" data-dashboard-date="${day.date}" style="--bar-color:${countColor};--bar-height:${(day.count / maximum) * 82}px" aria-label="${escape(description)}" title="${escape(description)}">` +
      `<span class="issue-dashboard-day-name">周${"一二三四五六日"[index]}</span>` +
      `<time class="issue-dashboard-day-date" datetime="${day.date}">${day.date.slice(5)}</time>` +
      `<span class="issue-dashboard-day-plot">` +
      `<b class="issue-dashboard-day-count">${day.count}</b>` +
      `<span class="issue-dashboard-day-bar" aria-hidden="true">${segments.map((item) => `<span class="issue-dashboard-day-segment" style="--segment-height:${(item.count / day.count) * 100}%;--segment-color:${colors[item.key]}"></span>`).join("")}</span></span>` +
      `</button>`
    );
  }
  function releaseEvent(release, date) {
    const [background, color] = releaseProjectColor(release.project);
    const description = `${date} · ${release.project} ${release.version} · ${release.count} 个需求，点击查看需求列表`;
    return `<button type="button" class="issue-dashboard-release-event" data-release-projects="${escape(JSON.stringify(release.projects))}" data-release-versions="${escape(JSON.stringify(release.versions))}" style="--release-event-background:${background};--release-event-color:${color}" title="${escape(description)}" aria-label="${escape(description)}"><b>${escape(release.project)}</b><small>${escape(release.version)}</small></button>`;
  }
  function releaseCalendar(data) {
    const days = data.release_calendar;
    const total = days.reduce((sum, day) => sum + day.releases.length, 0);
    const status = data.release_dates_ready
      ? (total ? `${total} 个发布安排` : "本周暂无发布安排")
      : "请同步数据以获取本周发布安排";
    return (
      `<section class="issue-dashboard-release" aria-labelledby="issueReleaseCalendarTitle">` +
      `<header class="issue-dashboard-release-header"><h3 id="issueReleaseCalendarTitle"><i class="bi bi-calendar-week" aria-hidden="true"></i> 本周发布日历</h3>` +
      `<span>${escape(data.week_start.slice(5))} ~ ${escape(data.week_end.slice(5))}</span></header>` +
      `<p class="issue-dashboard-release-summary">${status}</p>` +
      `<div class="issue-dashboard-release-scroll"><div class="issue-dashboard-release-days">` +
      days.map((day, index) => (
        `<div class="issue-dashboard-release-day${day.today ? " is-today" : ""}">` +
        `<span class="issue-dashboard-release-weekday">周${"一二三四五六日"[index]}</span>` +
        `<time datetime="${escape(day.date)}"${day.today ? ' aria-current="date"' : ""}>${escape(day.date.slice(5))}</time>` +
        `<div class="issue-dashboard-release-events">${day.releases.length
          ? day.releases.map((release) => releaseEvent(release, day.date)).join("")
          : '<span class="issue-dashboard-release-empty" aria-label="暂无发布安排">—</span>'}</div>` +
        `</div>`
      )).join("") +
      `</div></div></section>`
    );
  }
  function projectRiskRow(project, projectMaximum) {
    return (
      `<button type="button" class="issue-dashboard-project-row" data-dashboard-scope="pending" data-dashboard-project="${escape(project.name || "__empty__")}" title="查看${escape(project.name || "未分配项目")}待提测需求">` +
      `<span class="issue-dashboard-project-name">${escape(project.name || "未分配项目")}</span>` +
      `<span class="issue-dashboard-project-track" role="img" aria-label="${escape(project.name || "未分配项目")}：${deadlineLabels.map(([key, label]) => `${label} ${project.buckets[key] || 0}`).join("，")}">${deadlineLabels.map(([key]) => `<span style="--segment-width:${((project.buckets[key] || 0) / projectMaximum) * 100}%;--segment-color:${colors[key]}"></span>`).join("")}</span>` +
      `<b>${project.total}</b>` +
      `</button>`
    );
  }
  function render(root, data) {
    const find = (selector) => root.querySelector(selector);
    const metrics = data.metrics;
    find("#issueDashboardMetrics").innerHTML = [
      metric(
        "本周待提测",
        metrics.weekly,
        `本周共 ${metrics.weekly_total} 个需求 · <strong>${metrics.weekly_overdue} 个逾期</strong>`,
        "red",
        "calendar3",
        "bar-chart-fill",
        "weekly_pending",
      ),
      metric("今日待提测", metrics.today, "", "blue", "calendar3", "calendar3", "today"),
      releaseCalendar(data),
    ].join("");
    find("#issueDashboardWeekRange").textContent = `${data.week_start} ~ ${data.week_end}`;
    const maximum = Math.max(1, ...data.calendar.map((day) => day.count));
    find("#issueDashboardCalendar").innerHTML = data.calendar.map((day, index) => calendarDay(day, index, maximum)).join("");
    find("#issueDashboardDeadlines").innerHTML = donut(entries(data.deadline_buckets, deadlineLabels), data.dated_pending, "未提测需求");
    find("#issueWeekStatusTitle").textContent = `本周提测状态（${data.week_total}）`;
    find("#issueDashboardWeekStatus").innerHTML = donut(entries(data.week_status, weekLabels, true), data.week_total, "本周需求");
    const bugLabels = {
      "新建": "#ff595f",
      "处理中": "#307cff",
      "重新打开": "#ffc334",
      "已修复待发布": "#9256ff",
      "已修复": "#20c78b",
      "挂起": "#99a6bb",
    };
    const bugNames = [
      ...Object.keys(bugLabels),
      ...Object.keys(data.bug_status)
        .filter((name) => !(name in bugLabels))
        .sort(),
    ];
    const extraColors = ["#80b6f5", "#df85bd", "#7f98b0"];
    const bugEntries = bugNames.map((name, index) => ({
      label: name,
      count: data.bug_status[name] || 0,
      color: bugLabels[name] || extraColors[index % extraColors.length],
      status: name,
    }));
    find("#issueBugStatusTitle").textContent = `关注 Bug（${data.bug_total}）`;
    find("#issueDashboardBugStatus").innerHTML = donut(bugEntries, data.bug_total, "关注 Bug");
    bindDonutInteractions(root);
    const projectMaximum = Math.max(1, ...data.projects.map((project) => project.total));
    find("#issueDashboardProjects").innerHTML = data.projects.length
      ? data.projects.map((project) => projectRiskRow(project, projectMaximum)).join("")
      : '<p class="issue-dashboard-empty">暂无待提测的项目</p>';
    const note = find("#issueDashboardNote");
    note.textContent = data.undated_pending ? `${data.undated_pending} 个待提测需求未设置有效提测日期` : "";
    note.hidden = !data.undated_pending;
  }
  return {
    render,
  };
})();
