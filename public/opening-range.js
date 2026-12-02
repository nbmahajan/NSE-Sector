let openingRangeSnapshot = null;
let openingRangeSort = { key: "symbol", ascending: true };
let openingRangeRefreshBusy = false;

async function rememberLocalAngelSession() {
  if (!["localhost", "127.0.0.1"].includes(window.location.hostname.toLowerCase())) return;
  const key = "nse-dashboard-local-angel-session";
  try {
    const response = await fetch("/api/session", { cache: "no-store" });
    if (!response.ok) return;
    const status = await response.json();
    if (status.authenticated) window.sessionStorage.setItem(key, "active");
    else window.sessionStorage.removeItem(key);
  } catch {}
}

function openingRangeById(id) {
  return document.getElementById(id);
}

function publishOpeningRangeToDashboard() {
  if (window.parent === window) return;
  window.parent.postMessage({ type: "nse-opening-range-update", openingRange: openingRangeSnapshot }, window.location.origin);
}

function openingRangeEscape(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function openingRangePrice(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  return Number(value).toLocaleString("en-IN", { maximumFractionDigits: 2 });
}

function openingRangeTime(value) {
  if (!value) return "—";
  const time = new Date(value);
  if (!Number.isFinite(time.getTime())) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  }).format(time) + " IST";
}

function openingRangeDate(value) {
  if (!value) return "Not captured";
  const date = new Date(value + "T00:00:00+05:30");
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "short", day: "2-digit"
  }).format(date);
}

function openingRangeStateText(snapshot) {
  if (snapshot && snapshot.loading && snapshot.date && snapshot.date !== snapshot.today) return "Loading latest completed day";
  if (!snapshot || !snapshot.date) return snapshot && snapshot.scheduledDate ? "Waiting for 09:22" : "No saved range";
  if (snapshot.status === "collecting") return "Loading " + (snapshot.completedCount || 0) + " / " + (snapshot.expectedCount || 0);
  if (snapshot.status === "partial") return "Partial · " + (snapshot.completedCount || 0) + " / " + (snapshot.expectedCount || 0);
  if (snapshot.currentDayComplete) return "Complete";
  if (snapshot.date === snapshot.today && snapshot.status === "complete") return "Complete";
  return "Latest saved";
}

function openingRangeStatusText(snapshot) {
  if (snapshot && snapshot.loading && snapshot.date && snapshot.date !== snapshot.today) {
    return "Loading the latest completed trading day from Angel One history. This range clears at 09:00 IST on the next trading day; that day's candles load after 09:22 IST.";
  }
  if (!snapshot || !snapshot.date) {
    if (snapshot && snapshot.scheduledDate) return "Angel One will provide today's 09:15–09:20 IST one-minute candles after 09:22 IST.";
    if (snapshot && snapshot.historyError) return "Angel One history is unavailable: " + snapshot.historyError;
    return "No opening range has been saved yet. Sign in to Angel One; the dashboard can fetch the historical range after the opening window.";
  }
  if (snapshot.status === "collecting") {
    return "Loading Angel One historical candles for " + snapshot.date + " · " + (snapshot.completedCount || 0) + " of " + (snapshot.expectedCount || 0) + " symbols processed."
      + (snapshot.historyError ? " " + snapshot.historyError : "");
  }
  if (snapshot.status === "partial") {
    return "The history request is incomplete. " + (snapshot.historyError || "The server will retry the remaining symbols automatically.") + " Main-page filters can already use symbols whose ranges have been captured.";
  }
  if (snapshot.currentDayComplete) return "Today's six-minute cash opening range was loaded from Angel One historical data and is ready for the main-page filters.";
  return "Showing the most recent saved trading day from Angel One history. Today's values replace it after the 09:22 IST backfill.";
}

function sortOpeningRangeRows(rows) {
  const key = openingRangeSort.key;
  return rows.slice().sort(function (left, right) {
    let comparison = 0;
    if (key === "symbol") comparison = left.symbol.localeCompare(right.symbol);
    else if (key === "high" || key === "low") {
      const a = left[key] === null || left[key] === undefined ? NaN : Number(left[key]);
      const b = right[key] === null || right[key] === undefined ? NaN : Number(right[key]);
      if (Number.isFinite(a) !== Number.isFinite(b)) return Number.isFinite(a) ? -1 : 1;
      if (Number.isFinite(a) && Number.isFinite(b)) comparison = a - b;
    } else {
      comparison = String(left[key] || "").localeCompare(String(right[key] || ""));
    }
    return openingRangeSort.ascending ? comparison : -comparison;
  });
}

function renderOpeningRange() {
  const snapshot = openingRangeSnapshot;
  openingRangeById("opening-range-date").textContent = openingRangeDate(snapshot && snapshot.date);
  openingRangeById("opening-range-state").textContent = openingRangeStateText(snapshot);
  const records = snapshot && Array.isArray(snapshot.records) ? snapshot.records : [];
  const captured = records.filter(function (row) { return row.captured; }).length;
  openingRangeById("opening-range-count").textContent = captured + " / " + records.length;
  const storage = openingRangeById("opening-range-storage");
  storage.textContent = snapshot && snapshot.storage
    ? [snapshot.storage.message, snapshot.storage.error].filter(Boolean).join(" ")
    : "Saved-data status is unavailable.";
  storage.classList.toggle("warning", Boolean(snapshot && snapshot.storage && snapshot.storage.error));
  openingRangeById("opening-range-status").textContent = openingRangeStatusText(snapshot);

  const term = openingRangeById("opening-range-search").value.trim().toLowerCase();
  const rows = sortOpeningRangeRows(records.filter(function (row) {
    return String(row.symbol || "").toLowerCase().includes(term);
  }));
  openingRangeById("opening-range-visible-count").textContent = rows.length + " of " + records.length + " symbols";
  openingRangeById("opening-range-rows").innerHTML = rows.length ? rows.map(function (row) {
    return '<tr>'
      + '<td class="opening-range-symbol">' + openingRangeEscape(row.symbol) + '</td>'
      + '<td>' + openingRangePrice(row.high) + '</td>'
      + '<td>' + openingRangeEscape(openingRangeTime(row.highAt)) + '</td>'
      + '<td>' + openingRangePrice(row.low) + '</td>'
      + '<td>' + openingRangeEscape(openingRangeTime(row.lowAt)) + '</td>'
      + '<td class="' + (row.captured ? "" : "opening-range-missing") + '" title="' + openingRangeEscape(row.error || row.reason || "") + '">' + (row.captured ? "Captured" : row.error ? "Retry needed" : "No candles") + '</td>'
      + '</tr>';
  }).join("") : '<tr><td colspan="6" class="opening-range-missing">No matching symbols.</td></tr>';

  document.querySelectorAll(".opening-range-sort").forEach(function (button) {
    const selected = button.dataset.sort === openingRangeSort.key;
    button.textContent = button.textContent.replace(/ [↑↓]$/, "") + (selected ? (openingRangeSort.ascending ? " ↑" : " ↓") : "");
  });
}

async function loadOpeningRange(force) {
  if (openingRangeRefreshBusy) return;
  openingRangeRefreshBusy = true;
  const button = openingRangeById("opening-range-refresh");
  if (force && button) {
    button.disabled = true;
    button.textContent = "Refreshing…";
  }
  try {
    if (force) {
      const request = await fetch("/api/opening-range/refresh", { method: "POST", cache: "no-store" });
      const requestResult = await request.json();
      if (!request.ok) throw new Error(requestResult.error || "Could not start the Angel One history request.");
    }
    const response = await fetch("/api/opening-range", { cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not load opening-range values.");
    openingRangeSnapshot = result;
    publishOpeningRangeToDashboard();
    renderOpeningRange();
  } catch (error) {
    openingRangeById("opening-range-status").textContent = error.message || "Could not load opening-range values.";
    openingRangeById("opening-range-rows").innerHTML = '<tr><td colspan="6" class="opening-range-missing">The saved range is temporarily unavailable.</td></tr>';
  } finally {
    openingRangeRefreshBusy = false;
    if (force && button) {
      button.disabled = false;
      button.textContent = "Refresh";
    }
  }
}

openingRangeById("opening-range-refresh").addEventListener("click", function () { loadOpeningRange(true); });
const openingRangeBack = openingRangeById("opening-range-back");
if (openingRangeBack) openingRangeBack.addEventListener("click", function (event) {
  if (window.parent === window) return;
  event.preventDefault();
  window.parent.postMessage({ type: "nse-opening-range-close" }, window.location.origin);
});
openingRangeById("opening-range-search").addEventListener("input", renderOpeningRange);
document.querySelectorAll(".opening-range-sort").forEach(function (button) {
  button.addEventListener("click", function () {
    const key = button.dataset.sort;
    openingRangeSort = {
      key: key,
      ascending: openingRangeSort.key === key ? !openingRangeSort.ascending : key === "symbol"
    };
    renderOpeningRange();
  });
});

rememberLocalAngelSession();
loadOpeningRange(false);
window.setInterval(function () { loadOpeningRange(false); }, 10000);

