/* Client-side dashboard behavior: relative timestamps, table filtering/sorting, clipboard copy, details toggle, and auto-refresh. */

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86400;
const JUST_NOW_THRESHOLD_SECONDS = 45;
const TIMESTAMP_REFRESH_MS = 30000;
const COPY_FEEDBACK_MS = 1400;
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
  initTimestamps();
  initFilterGroups();
  initSortableTables();
  initCopyButtons();
  initDetailsToggles();
  scrollLogTailsToBottom();
  initAutoRefresh();
}

function initTimestamps() {
  const updateTimes = () => {
    document.querySelectorAll("time[datetime]").forEach((el) => {
      const raw = el.getAttribute("datetime");
      if (!raw) return;
      const date = new Date(raw);
      if (Number.isNaN(date.getTime())) return;
      el.title = fullDateFormatter.format(date);
      if (el.hasAttribute("data-relative")) {
        el.textContent = formatRelative(date);
      } else if (el.hasAttribute("data-local")) {
        el.textContent = localDateFormatter.format(date);
      }
    });
  };
  updateTimes();
  setInterval(updateTimes, TIMESTAMP_REFRESH_MS);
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

function initFilterGroups() {
  document.querySelectorAll("[data-filter-group]").forEach((section) => {
    const table = section.querySelector("table");
    if (!table) return;
    const rows = Array.from(table.querySelectorAll("tbody tr[data-status]"));
    const emptyRow = table.querySelector(".table-empty-filter");
    const searchInput = section.querySelector("[data-search]");
    const pills = section.querySelectorAll("[data-filter]");
    let activeFilter = "all";

    const applyFilters = () => {
      const query = searchInput ? searchInput.value.trim().toLowerCase() : "";
      let visible = 0;
      rows.forEach((row) => {
        const statuses = (row.getAttribute("data-status") || "").split(" ");
        const haystack = (
          row.getAttribute("data-search-text") ||
          row.textContent ||
          ""
        ).toLowerCase();
        const show =
          (activeFilter === "all" || statuses.includes(activeFilter)) &&
          (!query || haystack.includes(query));
        row.style.display = show ? "" : "none";
        if (show) visible += 1;
      });
      if (emptyRow) {
        emptyRow.style.display = visible === 0 ? "table-row" : "none";
      }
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
  });
}

function initSortableTables() {
  document.querySelectorAll("table").forEach((table) => {
    const headers = table.querySelectorAll("th[data-sort]");
    headers.forEach((th, colIdx) => {
      th.addEventListener("click", () => sortTableByColumn(table, headers, th, colIdx));
    });
  });
}

function sortTableByColumn(table, headers, th, colIdx) {
  const tbody = table.querySelector("tbody");
  if (!tbody) return;
  const sortType = th.getAttribute("data-sort");
  const nextDir = th.getAttribute("data-sort-dir") === "asc" ? "desc" : "asc";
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
  if (emptyRow) tbody.appendChild(emptyRow);
}

function readCellSortValue(cell) {
  if (!cell) return "";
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
      if (!navigator.clipboard) return;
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

function initAutoRefresh() {
  const refreshBtn = document.getElementById("auto-refresh-btn");
  if (!refreshBtn) return;

  let refreshTimer = null;
  const runInProgress = document.body.getAttribute("data-run-in-progress") === "true";
  const intervalMs = runInProgress ? REFRESH_ACTIVE_MS : REFRESH_IDLE_MS;

  const isRefreshOn = () => {
    try {
      return localStorage.getItem(AUTOREFRESH_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  };

  const canSafelyReload = () => {
    if (document.hidden) return false;
    const active = document.activeElement;
    if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) return false;
    return !document.querySelector("details[open]");
  };

  const syncRefresh = () => {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    const on = isRefreshOn();
    refreshBtn.textContent = on ? `Auto-refresh: ${intervalMs / 1000}s` : "Auto-refresh: Off";
    refreshBtn.classList.toggle("btn-active", on);
    if (on) {
      refreshTimer = setInterval(() => {
        if (canSafelyReload()) window.location.reload();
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
}

initDashboard();
