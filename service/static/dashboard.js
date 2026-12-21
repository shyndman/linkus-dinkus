/* Client-side dashboard behavior: relative timestamps, table filtering/sorting, clipboard copy, details toggle, in-place actions, and auto-refresh. */

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86400;
const JUST_NOW_THRESHOLD_SECONDS = 45;
const TIMESTAMP_REFRESH_MS = 30000;
const COPY_FEEDBACK_MS = 1400;
const TOAST_DURATION_MS = 3500;
const REFRESH_ACTIVE_MS = 5000;
const REFRESH_IDLE_MS = 30000;
const AUTOREFRESH_STORAGE_KEY = "ld-autorefresh";

const localDateFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

const fullDateFormatter = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "short",
});

function initDashboard() {
  initMainBehaviors();
  setInterval(updateTimestamps, TIMESTAMP_REFRESH_MS);
  const syncAutoRefresh = initAutoRefresh();
  initInPlaceActions(syncAutoRefresh);
}

function initMainBehaviors(filterStates = [], sortStates = []) {
  updateTimestamps();
  initFilterGroups(filterStates);
  initSortableTables(sortStates);
  initCopyButtons();
  initDetailsToggles();
  scrollLogTailsToBottom();
}

function updateTimestamps() {
  document.querySelectorAll("time[datetime]").forEach((el) => {
    const raw = el.getAttribute("datetime");
    if (!raw) {
      return;
    }
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) {
      return;
    }
    el.title = fullDateFormatter.format(date);
    if (el.hasAttribute("data-relative")) {
      el.textContent = formatRelative(date);
    } else if (el.hasAttribute("data-local")) {
      el.textContent = localDateFormatter.format(date);
    }
  });
}

function formatRelative(date) {
  const diffSec = Math.round((date.getTime() - Date.now()) / 1000);
  const abs = Math.abs(diffSec);
  const future = diffSec > 0;
  if (abs < JUST_NOW_THRESHOLD_SECONDS) {
    return future ? "in <1m" : "just now";
  }

  let text;
  if (abs < SECONDS_PER_HOUR) {
    text = `${Math.round(abs / SECONDS_PER_MINUTE)}m`;
  } else if (abs < SECONDS_PER_DAY) {
    text = `${Math.round(abs / SECONDS_PER_HOUR)}h`;
  } else {
    text = `${Math.round(abs / SECONDS_PER_DAY)}d`;
  }
  return future ? `in ${text}` : `${text} ago`;
}

function applyTableFilters(rows, emptyRow, activeFilter, query) {
  let visible = 0;
  rows.forEach((row) => {
    const statuses = (row.getAttribute("data-status") || "").split(" ");
    const haystack = (row.getAttribute("data-search-text") || row.textContent || "").toLowerCase();
    const show =
      (activeFilter === "all" || statuses.includes(activeFilter)) &&
      (!query || haystack.includes(query));
    row.style.display = show ? "" : "none";
    if (show) {
      visible += 1;
    }
  });
  if (emptyRow) {
    emptyRow.style.display = visible === 0 ? "table-row" : "none";
  }
}

function initFilterGroup(section, saved) {
  const table = section.querySelector("table");
  if (!table) {
    return;
  }
  const rows = Array.from(table.querySelectorAll("tbody tr[data-status]"));
  const emptyRow = table.querySelector(".table-empty-filter");
  const searchInput = section.querySelector("[data-search]");
  const pills = Array.from(section.querySelectorAll("[data-filter]"));
  let activeFilter = "all";

  const applyFilters = () => {
    const query = searchInput ? searchInput.value.trim().toLowerCase() : "";
    applyTableFilters(rows, emptyRow, activeFilter, query);
  };

  pills.forEach((pill) => {
    pill.addEventListener("click", () => {
      activeFilter = pill.getAttribute("data-filter") || "all";
      pills.forEach((p) => p.classList.toggle("active", p === pill));
      applyFilters();
    });
  });
  if (searchInput) {
    searchInput.addEventListener("input", applyFilters);
  }

  if (saved) {
    if (searchInput && saved.query) {
      searchInput.value = saved.query;
    }
    const matchingPill =
      saved.filter !== "all" && pills.find((p) => p.getAttribute("data-filter") === saved.filter);
    if (matchingPill) {
      matchingPill.click();
    } else if (saved.query) {
      applyFilters();
    }
  }
}

function initFilterGroups(savedStates = []) {
  document.querySelectorAll("[data-filter-group]").forEach((section, idx) => {
    initFilterGroup(section, savedStates[idx]);
  });
}

function initSortableTables(savedStates = []) {
  document.querySelectorAll("table").forEach((table, idx) => {
    const headers = table.querySelectorAll("th[data-sort]");
    headers.forEach((th, colIdx) => {
      th.addEventListener("click", () => sortTableByColumn(table, headers, th, colIdx));
    });
    const saved = savedStates[idx];
    if (saved && headers[saved.colIdx]) {
      sortTableByColumn(table, headers, headers[saved.colIdx], saved.colIdx, saved.dir);
    }
  });
}

function sortTableByColumn(table, headers, th, colIdx, forcedDir = null) {
  const tbody = table.querySelector("tbody");
  if (!tbody) {
    return;
  }
  const sortType = th.getAttribute("data-sort");
  const nextDir = forcedDir || (th.getAttribute("data-sort-dir") === "asc" ? "desc" : "asc");
  headers.forEach((header) => header.removeAttribute("data-sort-dir"));
  th.setAttribute("data-sort-dir", nextDir);

  const dataRows = Array.from(tbody.querySelectorAll("tr[data-status]"));
  const emptyRow = tbody.querySelector(".table-empty-filter");
  dataRows.sort((a, b) => {
    const valA = readCellSortValue(a.children[colIdx]);
    const valB = readCellSortValue(b.children[colIdx]);
    const cmp =
      sortType === "num"
        ? (parseFloat(valA) || 0) - (parseFloat(valB) || 0)
        : valA.localeCompare(valB, undefined, { numeric: true, sensitivity: "base" });
    return nextDir === "asc" ? cmp : -cmp;
  });
  dataRows.forEach((row) => tbody.appendChild(row));
  if (emptyRow) {
    tbody.appendChild(emptyRow);
  }
}

function readCellSortValue(cell) {
  if (!cell) {
    return "";
  }
  return cell.getAttribute("data-sort-val") || cell.textContent.trim();
}

function initCopyButtons() {
  document.querySelectorAll("[data-copy-text], [data-copy-prev]").forEach((btn) => {
    btn.addEventListener("click", () => {
      let text = btn.getAttribute("data-copy-text");
      if (text === null) {
        const pre = btn.closest(".pre-wrap")?.querySelector("pre");
        text = pre ? pre.textContent : "";
      }
      if (!navigator.clipboard) {
        return;
      }
      navigator.clipboard
        .writeText(text)
        .then(() => {
          const original = btn.textContent;
          btn.textContent = "Copied";
          setTimeout(() => {
            btn.textContent = original;
          }, COPY_FEEDBACK_MS);
        })
        .catch(() => {});
    });
  });
}

function initDetailsToggles() {
  document.querySelectorAll("[data-toggle-details]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const scope = btn.closest("section") || document;
      const list = scope.querySelectorAll("details");
      const anyClosed = Array.from(list).some((d) => !d.open);
      list.forEach((d) => {
        d.open = anyClosed;
      });
      btn.textContent = anyClosed ? "Collapse all details" : "Expand all details";
    });
  });
}

function scrollLogTailsToBottom() {
  document.querySelectorAll(".log-tail-pre").forEach((pre) => {
    pre.scrollTop = pre.scrollHeight;
  });
}

/**
 * Intercepts `.inline-form` POSTs and `Show more runs` clicks to swap `<main>`
 * in place without resetting scroll, falling back to native navigation on error.
 */
function initInPlaceActions(syncAutoRefresh) {
  const showToast = createToastController();

  document.addEventListener("submit", async (event) => {
    const form = event.target;
    if (!form.classList?.contains("inline-form")) {
      return;
    }
    event.preventDefault();
    const submitBtn = form.querySelector("button[type='submit']");
    if (submitBtn?.disabled) {
      return;
    }
    if (submitBtn) {
      submitBtn.disabled = true;
    }

    const outcome = await fetchAndSwap(
      form.action,
      { method: form.method, body: new URLSearchParams(new FormData(form)) },
      syncAutoRefresh,
      showToast,
    );
    if (outcome === "fallback") {
      form.submit();
    }
  });

  document.addEventListener("click", async (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    const link = event.target.closest?.(".show-more-wrap a");
    if (!link) {
      return;
    }
    event.preventDefault();
    if (link.getAttribute("aria-busy") === "true") {
      return;
    }
    link.setAttribute("aria-busy", "true");

    const outcome = await fetchAndSwap(link.href, undefined, syncAutoRefresh, showToast);
    if (outcome === "swapped") {
      window.history.replaceState(null, "", link.href);
    } else if (outcome === "fallback") {
      window.location.assign(link.href);
    }
  });
}

/**
 * Fetches an HTML view and swaps `<main>` in place. If a POST already redirected
 * and only the followed GET failed, navigates to `response.url` instead of re-POSTing.
 */
async function fetchAndSwap(url, init, syncAutoRefresh, showToast) {
  try {
    const response = await fetch(url, init);
    if (response.ok && swapMainFromHtml(await response.text(), syncAutoRefresh, showToast)) {
      return "swapped";
    }
    console.warn("In-place dashboard update fell back to full navigation", {
      url,
      status: response.status,
      redirected: response.redirected,
    });
    if (response.redirected) {
      window.location.assign(response.url);
      return "redirected";
    }
    return "fallback";
  } catch (error) {
    console.warn("In-place dashboard update failed; falling back to native navigation", error);
    return "fallback";
  }
}

/**
 * Replaces `<main>` from server-rendered HTML while preserving scroll position,
 * active filters, search queries, and table sort state. Moves any top `.notice`
 * into a fixed toast so inserting a banner does not shift the viewport.
 */
function swapMainFromHtml(html, syncAutoRefresh, showToast) {
  const nextDoc = new DOMParser().parseFromString(html, "text/html");
  const currentMain = document.querySelector("main");
  const nextMain = nextDoc.querySelector("main");
  if (!currentMain || !nextMain) {
    return false;
  }

  const notice = nextMain.querySelector(":scope > .notice");
  notice?.remove();

  const filterStates = Array.from(currentMain.querySelectorAll("[data-filter-group]"), (s) => ({
    filter: s.querySelector("[data-filter].active")?.getAttribute("data-filter") || "all",
    query: s.querySelector("[data-search]")?.value || "",
  }));
  const sortStates = Array.from(currentMain.querySelectorAll("table"), (table) => {
    const headers = Array.from(table.querySelectorAll("th[data-sort]"));
    const colIdx = headers.findIndex((th) => th.hasAttribute("data-sort-dir"));
    return colIdx === -1 ? null : { colIdx, dir: headers[colIdx].getAttribute("data-sort-dir") };
  });
  const { scrollX, scrollY } = window;

  currentMain.replaceWith(nextMain);
  document.body.dataset.runInProgress = nextDoc.body.dataset.runInProgress ?? "false";

  initMainBehaviors(filterStates, sortStates);
  syncAutoRefresh();
  window.scrollTo(scrollX, scrollY);

  if (notice) {
    showToast(notice.textContent.trim(), notice.classList.contains("notice-ok"));
  }
  return true;
}

function createToastController() {
  let toastTimer = null;

  return (message, isOk) => {
    let toast = document.getElementById("dashboard-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "dashboard-toast";
      toast.className = "toast";
      toast.setAttribute("role", "status");
      toast.setAttribute("aria-live", "polite");
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.toggle("toast-ok", isOk);
    toast.classList.add("toast-visible");

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("toast-visible"), TOAST_DURATION_MS);
  };
}

function initAutoRefresh() {
  const refreshBtn = document.getElementById("auto-refresh-btn");
  if (!refreshBtn) {
    return () => {};
  }

  let refreshTimer = null;

  const isRefreshOn = () => {
    try {
      return localStorage.getItem(AUTOREFRESH_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  };

  const canSafelyReload = () => {
    if (document.hidden) {
      return false;
    }
    const active = document.activeElement;
    if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
      return false;
    }
    return !document.querySelector("details[open]");
  };

  const syncRefresh = () => {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    const intervalMs =
      document.body.getAttribute("data-run-in-progress") === "true"
        ? REFRESH_ACTIVE_MS
        : REFRESH_IDLE_MS;
    const on = isRefreshOn();
    refreshBtn.textContent = on ? `Auto-refresh: ${intervalMs / 1000}s` : "Auto-refresh: Off";
    refreshBtn.classList.toggle("btn-active", on);
    if (on) {
      refreshTimer = setInterval(() => {
        if (canSafelyReload()) {
          window.location.reload();
        }
      }, intervalMs);
    }
  };

  syncRefresh();
  refreshBtn.addEventListener("click", () => {
    try {
      localStorage.setItem(AUTOREFRESH_STORAGE_KEY, isRefreshOn() ? "0" : "1");
    } catch {}
    syncRefresh();
  });

  return syncRefresh;
}

initDashboard();
