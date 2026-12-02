const money = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 });
const quantity = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });
let currentSnapshot = null;
let pollTimer = null;
let dashboardEvents = null;
let liveQuoteQueue = new Map();
let liveQuoteFlushTimer = null;
let activeChartSymbol = null;
let activeChartHistory = emptyChartHistory(false);
let chartDataSessionDate = null;
let chartDataHistoryId = null;
let chartPollTimer = null;
let chartPointerPosition = null;
let chartHoverSelection = null;
const CONSTITUENT_CACHE_KEY = "nse-dashboard-sector-constituents-v1";
const CONSTITUENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DASHBOARD_VIEW_STORAGE_KEY = "nse-sector-dashboard-view-v1";
const DASHBOARD_SNAPSHOT_STORAGE_KEY = "nse-sector-dashboard-snapshot-v1";
const LOCAL_FIRST_REFRESH_PENDING_KEY = "nse-dashboard-local-first-refresh-pending-v1";
let awaitingFirstManualRefresh = false;
let initialRefreshRequestPending = false;
let openingRangeFilterRequestId = 0;
const fallbackRefreshTargets = {
  angelOne: Date.now() + 10 * 1000,
  nse: Date.now() + 5 * 60 * 1000
};
const DASHBOARD_VIEW_CONTROL_IDS = [
  "index-search", "index-sort", "symbol-search", "price-min", "price-max", "cash-change-percent",
  "price-relation-filter", "opening-range-filter", "cash-change-filter", "group-filter", "change-filter", "cash-filter", "future-filter"
];
const DASHBOARD_SORT_KEYS = ["symbol", "change", "cash_net", "future_net"];
let sectorConstituents = {};
let constituentRefreshTime = null;
let constituentStatus = "Loading official NSE Indices constituent lists…";
let selectedIndexName = null;
let constituentRefreshPromise = null;
let bundledConstituentsPromise = null;
const TABLE_GROUPS = ["green", "red", "white"];
let tableSymbolSelections = { green: new Set(), red: new Set(), white: new Set() };
let symbolFilterCandidates = { green: [], red: [], white: [] };
let symbolFilterQueries = { green: "", red: "", white: "" };
let globalSymbolSelections = new Set();
let globalSymbolFilterCandidates = [];
let activeSymbolFilterGroup = null;
let nextConstituentCheckAt = 0;
let mobileGroupScrollFrame = null;
const tableSorts = {
  green: { key: "symbol", ascending: true },
  red: { key: "symbol", ascending: true },
  white: { key: "symbol", ascending: true }
};
let previouslyAuthenticated = false;
let sessionCheckInFlight = false;
let sessionChangeInFlight = false;
let sessionRevision = 0;
let dashboardSnapshotSaveTimer = null;

function byId(id) {
  return document.getElementById(id);
}

function saveDashboardViewState() {
  try {
    const controls = {};
    for (const id of DASHBOARD_VIEW_CONTROL_IDS) controls[id] = byId(id).value;
    const sorts = {};
    const symbolSelections = {};
    for (const group of TABLE_GROUPS) {
      sorts[group] = { ...tableSorts[group] };
      symbolSelections[group] = Array.from(tableSymbolSelections[group]);
    }
    const serialized = JSON.stringify({
      selectedIndexName: selectedIndexName,
      symbolSelections: symbolSelections,
      globalSymbolSelections: Array.from(globalSymbolSelections),
      controls: controls,
      tableSorts: sorts
    });
    try { window.sessionStorage.setItem(DASHBOARD_VIEW_STORAGE_KEY, serialized); } catch {}
  } catch {}
}

function restoreDashboardViewState() {
  try {
    const serialized = window.sessionStorage.getItem(DASHBOARD_VIEW_STORAGE_KEY);
    if (isEnhancedDashboard()) {
      try { window.localStorage.removeItem(DASHBOARD_VIEW_STORAGE_KEY); } catch {}
    }
    const saved = JSON.parse(serialized || "null");
    if (!saved || typeof saved !== "object") return;
    if (typeof saved.selectedIndexName === "string") selectedIndexName = saved.selectedIndexName || null;
    if (saved.symbolSelections && typeof saved.symbolSelections === "object") {
      for (const group of TABLE_GROUPS) {
        const symbols = saved.symbolSelections[group];
        if (Array.isArray(symbols)) {
          tableSymbolSelections[group] = new Set(symbols.filter(function (symbol) { return typeof symbol === "string"; }).map(normalizeSymbol));
        }
      }
    }
    if (Array.isArray(saved.globalSymbolSelections)) {
      globalSymbolSelections = new Set(saved.globalSymbolSelections
        .filter(function (symbol) { return typeof symbol === "string"; })
        .map(normalizeSymbol));
    }
    if (saved.controls && typeof saved.controls === "object") {
      for (const id of DASHBOARD_VIEW_CONTROL_IDS) {
        const element = byId(id);
        const value = saved.controls[id];
        if (typeof value !== "string") continue;
        if (element instanceof HTMLSelectElement
            && !Array.from(element.options).some(function (option) { return option.value === value; })) continue;
        element.value = value;
      }
    }
    if (saved.tableSorts && typeof saved.tableSorts === "object") {
      for (const group of ["green", "red", "white"]) {
        const sort = saved.tableSorts[group];
        if (sort && DASHBOARD_SORT_KEYS.includes(sort.key) && typeof sort.ascending === "boolean") {
          tableSorts[group] = { key: sort.key, ascending: sort.ascending };
        }
      }
    }
  } catch {}
}

function saveDashboardSnapshotNow(snapshot) {
  if (!isEnhancedDashboard() || !snapshot || snapshot.loading) return;
  try {
    const serialized = JSON.stringify({ savedAt: Date.now(), snapshot: snapshot });
    try { window.sessionStorage.setItem(DASHBOARD_SNAPSHOT_STORAGE_KEY, serialized); } catch {}
  } catch {}
}

function scheduleDashboardSnapshotSave(snapshot) {
  if (!isEnhancedDashboard() || !snapshot || snapshot.loading || dashboardSnapshotSaveTimer !== null) return;
  dashboardSnapshotSaveTimer = window.setTimeout(function () {
    dashboardSnapshotSaveTimer = null;
    saveDashboardSnapshotNow(currentSnapshot);
  }, 3000);
}

function clearDashboardSnapshot() {
  if (!isEnhancedDashboard()) return;
  if (dashboardSnapshotSaveTimer !== null) window.clearTimeout(dashboardSnapshotSaveTimer);
  dashboardSnapshotSaveTimer = null;
  try { window.localStorage.removeItem(DASHBOARD_SNAPSHOT_STORAGE_KEY); } catch {}
  try { window.sessionStorage.removeItem(DASHBOARD_SNAPSHOT_STORAGE_KEY); } catch {}
}

function restoreDashboardSnapshot() {
  if (!isEnhancedDashboard()) return false;
  try {
    try { window.localStorage.removeItem(DASHBOARD_SNAPSHOT_STORAGE_KEY); } catch {}
    if (window.sessionStorage.getItem("nse-dashboard-local-angel-session") !== "active") return false;
    const saved = JSON.parse(window.sessionStorage.getItem(DASHBOARD_SNAPSHOT_STORAGE_KEY) || "null");
    const snapshot = saved && saved.snapshot;
    if (!snapshot || snapshot.loading || !Array.isArray(snapshot.indices) || !snapshot.groups || typeof snapshot.groups !== "object") return false;
    currentSnapshot = snapshot;
    render(snapshot);
    return true;
  } catch {
    clearDashboardSnapshot();
    return false;
  }
}

function escapeHtml(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function formatPrice(value) {
  if (value === null || value === undefined || value === "") return "—";
  if (!Number.isFinite(Number(value))) return "—";
  return "₹" + money.format(Number(value));
}

function formatPct(value) {
  if (value === null || value === undefined || value === "") return "—";
  if (!Number.isFinite(Number(value))) return "—";
  const number = Number(value);
  const sign = number > 0 ? "+" : number < 0 ? "−" : "";
  return sign + Math.abs(number).toFixed(2) + "%";
}

function formatQty(value) {
  if (value === null || value === undefined || value === "") return "—";
  if (!Number.isFinite(Number(value))) return "—";
  return quantity.format(Number(value));
}

function formatPoints(value) {
  if (value === null || value === undefined || value === "" || !Number.isFinite(Number(value))) return "—";
  const number = Number(value);
  const sign = number > 0 ? "+" : number < 0 ? "−" : "";
  return sign + money.format(Math.abs(number));
}

function formatTimestamp(value) {
  if (!value) return "Not available";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) {
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric"
    }).format(date);
  }
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true
  }).format(date);
}

function formatTileTimestamp(value) {
  const date = value ? new Date(value) : null;
  if (!date || !Number.isFinite(date.getTime())) return "Not available";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(function (part) { return [part.type, part.value]; }));
  return values.year + "-" + values.month + "-" + values.day + " " + values.hour + ":" + values.minute + " IST";
}

function sourceLabel(source) {
  if (!source) return "Not connected";
  const label = source.message || "Not connected";
  return source.sourceTime ? label + " · " + formatTimestamp(source.sourceTime) : label;
}

function updateSource(id, source) {
  const node = byId(id);
  if (!node) return;
  node.classList.remove("refresh-required");
  node.textContent = sourceLabel(source);
  const isHealthy = Boolean(source && source.ok && ["live", "partial", "snapshot"].includes(source.state));
  node.classList.toggle("ok", isHealthy);
  node.classList.toggle("bad", !isHealthy);
}

function saveFirstRefreshState(state) {
  if (!isEnhancedDashboard()) return;
  try {
    if (state) window.sessionStorage.setItem(LOCAL_FIRST_REFRESH_PENDING_KEY, state);
    else window.sessionStorage.removeItem(LOCAL_FIRST_REFRESH_PENDING_KEY);
  } catch {}
}

function setInitialRefreshPending(pending) {
  if (!isEnhancedDashboard()) return;
  awaitingFirstManualRefresh = Boolean(pending);
  saveFirstRefreshState(awaitingFirstManualRefresh ? "pending" : "complete");
  applyInitialRefreshPrompt();
}

function applyInitialRefreshPrompt() {
  const pending = isEnhancedDashboard() && previouslyAuthenticated && awaitingFirstManualRefresh;
  const mode = byId("mode-pill");
  const nse = byId("nse-source");
  const angel = byId("angel-source");
  const lastRefresh = byId("updated-at");
  mode.classList.toggle("refresh-required", pending);
  [nse, angel, lastRefresh].forEach(function (node) {
    node.classList.toggle("refresh-required", pending);
  });
  if (!pending) return;
  mode.classList.remove("live", "demo");
  mode.textContent = "SIGNED IN · REFRESH NOW";
  nse.classList.remove("ok", "bad");
  angel.classList.remove("ok", "bad");
  nse.textContent = "Click Refresh now to fetch sector tiles % change updates.";
  angel.textContent = "Click Refresh now to fetch live data.";
  lastRefresh.textContent = "Click Refresh now to fetch the live data.";
}

function getAllRows(groups) {
  return ["green", "red", "white", "unavailable"].flatMap(function (key) {
    return Array.isArray(groups && groups[key]) ? groups[key] : [];
  });
}

function preserveLastGoodLocalData(snapshot) {
  if (!isEnhancedDashboard() || !currentSnapshot || !snapshot) return snapshot;
  const previous = currentSnapshot;
  const previousGroups = previous.groups || {};
  const incomingGroups = snapshot.groups || {};
  const goodGroupNames = ["green", "red", "white"];
  const incomingGoodRows = goodGroupNames.flatMap(function (name) {
    return Array.isArray(incomingGroups[name]) ? incomingGroups[name] : [];
  });
  const incomingGoodSymbols = new Set(incomingGoodRows.map(function (row) { return normalizeSymbol(row.symbol); }));
  const incomingRows = getAllRows(incomingGroups);
  const incomingSymbols = new Set(incomingRows.map(function (row) { return normalizeSymbol(row.symbol); }));
  const previousGoodRows = goodGroupNames.flatMap(function (name) {
    return (Array.isArray(previousGroups[name]) ? previousGroups[name] : []).map(function (row) { return { group: name, row: row }; });
  });
  const retainedPreviousGoodCount = previousGoodRows.filter(function (entry) {
    return !incomingGoodSymbols.has(normalizeSymbol(entry.row.symbol));
  }).length;
  const previousGoodBySymbol = new Map(previousGoodRows.map(function (entry) { return [normalizeSymbol(entry.row.symbol), entry]; }));
  const mergedGroups = {
    green: Array.isArray(incomingGroups.green) ? incomingGroups.green.slice() : [],
    red: Array.isArray(incomingGroups.red) ? incomingGroups.red.slice() : [],
    white: Array.isArray(incomingGroups.white) ? incomingGroups.white.slice() : [],
    unavailable: (Array.isArray(incomingGroups.unavailable) ? incomingGroups.unavailable : []).filter(function (row) {
      return incomingGoodSymbols.has(normalizeSymbol(row.symbol)) || !previousGoodBySymbol.has(normalizeSymbol(row.symbol));
    })
  };

  for (const entry of previousGoodRows) {
    const symbol = normalizeSymbol(entry.row.symbol);
    if (incomingGoodSymbols.has(symbol)) continue;
    mergedGroups[entry.group].push(entry.row);
  }
  for (const row of Array.isArray(previousGroups.unavailable) ? previousGroups.unavailable : []) {
    const symbol = normalizeSymbol(row.symbol);
    if (!incomingSymbols.has(symbol)) mergedGroups.unavailable.push(row);
  }

  const mergedIndices = Array.isArray(snapshot.indices) ? snapshot.indices.slice() : [];
  const incomingIndexNames = new Set(mergedIndices.map(function (item) { return String(item.name || ""); }));
  for (const item of Array.isArray(previous.indices) ? previous.indices : []) {
    if (!incomingIndexNames.has(String(item.name || ""))) mergedIndices.push(item);
  }

  const sources = { ...(snapshot.sources || {}) };
  for (const name of ["nse", "angelOne"]) {
    const latest = sources[name];
    const prior = previous.sources && previous.sources[name];
    const hasPriorData = name === "nse" ? (Array.isArray(previous.indices) && previous.indices.length > 0) : previousGoodRows.length > 0;
    if (hasPriorData && prior && prior.ok && (!latest || !latest.ok)) {
      sources[name] = {
        ...prior,
        ok: false,
        state: "stale",
        message: "Showing last loaded data · " + (latest && latest.message || "the latest refresh is unavailable")
      };
    }
  }
  if (retainedPreviousGoodCount > 0 && sources.angelOne && sources.angelOne.ok) {
    sources.angelOne = {
      ...sources.angelOne,
      state: "partial",
      message: (sources.angelOne.message || "Angel One") + " · showing last loaded values for " + retainedPreviousGoodCount + " symbol(s)"
    };
  }

  return {
    ...snapshot,
    indices: mergedIndices,
    groups: mergedGroups,
    trackedSymbolCount: Math.max(Number(previous.trackedSymbolCount) || 0, Number(snapshot.trackedSymbolCount) || 0),
    unlistedSymbols: (Array.isArray(snapshot.unlistedSymbols) && snapshot.unlistedSymbols.length)
      ? snapshot.unlistedSymbols
      : (previous.unlistedSymbols || []),
    sources: sources
  };
}

function normalizeSymbol(value) {
  return String(value || "").trim().toUpperCase();
}

function sectorsForSymbol(value) {
  const symbol = normalizeSymbol(value);
  if (!symbol) return [];
  return Object.keys(sectorConstituents).filter(function (name) {
    const sector = sectorConstituents[name];
    return sector && Array.isArray(sector.symbols)
      && sector.symbols.some(function (member) { return normalizeSymbol(member) === symbol; });
  }).sort(function (a, b) { return a.localeCompare(b); });
}

function parseCsv(text) {
  const records = [];
  let record = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"') {
      quoted = true;
    } else if (character === ",") {
      record.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      record.push(field);
      if (record.some(function (value) { return value.trim(); })) records.push(record);
      record = [];
      field = "";
    } else {
      field += character;
    }
  }
  record.push(field);
  if (record.some(function (value) { return value.trim(); })) records.push(record);
  return records;
}

function symbolsFromConstituentCsv(text) {
  const records = parseCsv(String(text).replace(/^\uFEFF/, ""));
  if (!records.length) throw new Error("The constituent file was empty.");
  const header = records[0].map(function (value) { return value.trim().toLowerCase(); });
  const symbolColumn = header.indexOf("symbol");
  const seriesColumn = header.indexOf("series");
  if (symbolColumn < 0) throw new Error("The constituent file did not contain a Symbol column.");
  const symbols = records.slice(1).map(function (row) {
    if (seriesColumn >= 0 && String(row[seriesColumn] || "").trim().toUpperCase() !== "EQ") return null;
    return normalizeSymbol(row[symbolColumn]);
  }).filter(Boolean);
  if (!symbols.length) throw new Error("The constituent file did not contain any equity symbols.");
  return Array.from(new Set(symbols));
}

function loadConstituentCache() {
  try {
    const saved = JSON.parse(localStorage.getItem(CONSTITUENT_CACHE_KEY) || "null");
    if (saved && saved.sectors && typeof saved.sectors === "object") {
      const savedTime = new Date(saved.checkedAt || 0).getTime();
      const bundledTime = new Date(constituentRefreshTime || 0).getTime();
      if (savedTime >= bundledTime && savedTime > 0) {
        sectorConstituents = saved.sectors;
        constituentRefreshTime = saved.checkedAt || null;
        return Date.now() - savedTime < CONSTITUENT_MAX_AGE_MS;
      }
    }
  } catch {}
  return false;
}

function loadBundledConstituents() {
  if (bundledConstituentsPromise) return bundledConstituentsPromise;
  bundledConstituentsPromise = (async function () {
    try {
      const response = await fetch("/sector-members.json", { cache: "no-cache" });
      if (!response.ok) throw new Error("The saved sector lists could not be loaded.");
      const saved = await response.json();
      if (!saved || !saved.sectors || typeof saved.sectors !== "object") throw new Error("The saved sector lists are unreadable.");
      sectorConstituents = saved.sectors;
      constituentRefreshTime = saved.checkedAt || null;
      constituentStatus = "Saved NSE Indices lists loaded · fetched " + formatTileTimestamp(constituentRefreshTime) + " · list date is the previous month’s last trading day.";
    } catch {
      constituentStatus = "Loading the official NSE Indices constituent lists…";
    }
    if (currentSnapshot) render(currentSnapshot);
  })().finally(function () { bundledConstituentsPromise = null; });
  return bundledConstituentsPromise;
}

async function refreshConstituents() {
  const nseMarketOpen = Boolean(currentSnapshot && currentSnapshot.nextFetchAt && currentSnapshot.nextFetchAt.nseOpen);
  if (!nseMarketOpen || Date.now() < nextConstituentCheckAt) return;
  nextConstituentCheckAt = Date.now() + 60 * 60 * 1000;
  if (constituentRefreshPromise) return constituentRefreshPromise;
  constituentRefreshPromise = (async function () {
    let cacheIsFresh = false;
    try {
      cacheIsFresh = loadConstituentCache();
      if (cacheIsFresh) {
        constituentStatus = "Official NSE Indices lists checked " + formatTileTimestamp(constituentRefreshTime) + " · list date is the previous month’s last trading day.";
        if (currentSnapshot) render(currentSnapshot);
        return;
      }

      const mapResponse = await fetch("/index-constituents.json", { cache: "no-cache" });
      if (!mapResponse.ok) throw new Error("The local index list could not be loaded.");
      const urls = await mapResponse.json();
      const entries = Object.entries(urls);
      const updated = { ...sectorConstituents };
      const failures = [];
      let cursor = 0;
      async function worker() {
        while (cursor < entries.length) {
          const entry = entries[cursor];
          cursor += 1;
          const name = entry[0];
          try {
            const response = await fetch(entry[1], { cache: "no-store", signal: AbortSignal.timeout(15000) });
            if (!response.ok) throw new Error("HTTP " + response.status);
            const symbols = symbolsFromConstituentCsv(await response.text());
            updated[name] = { symbols: symbols, fetchedAt: new Date().toISOString() };
          } catch {
            failures.push(name);
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, entries.length) }, worker));
      sectorConstituents = updated;
      const checkedAt = new Date().toISOString();
      if (!failures.length) constituentRefreshTime = checkedAt;
      constituentStatus = failures.length
        ? "Some NSE Indices lists could not be refreshed; available saved lists are still usable."
        : "Official NSE Indices lists fetched " + formatTileTimestamp(checkedAt) + " · the published list is as of the previous month’s last trading day.";
      try {
        localStorage.setItem(CONSTITUENT_CACHE_KEY, JSON.stringify({ sectors: sectorConstituents, checkedAt: failures.length ? constituentRefreshTime : checkedAt }));
      } catch {}
      if (currentSnapshot) render(currentSnapshot);
    } catch (error) {
      constituentStatus = Object.keys(sectorConstituents).length
        ? "Could not reach NSE Indices; using the saved constituent lists."
        : "NSE Indices constituent lists are unavailable; sector filtering is disabled until they load.";
      if (currentSnapshot) render(currentSnapshot);
    }
  })().finally(function () { constituentRefreshPromise = null; });
  return constituentRefreshPromise;
}

function renderIndices(indices) {
  const grid = byId("sector-grid");
  const count = byId("metric-index-total");
  const sideCount = byId("sector-count");
  const term = byId("index-search").value.trim().toLowerCase();
  const sort = byId("index-sort").value;
  const allRows = Array.isArray(indices) ? indices.slice() : [];
  const availableCount = allRows.filter(function (item) {
    return item.percentChange !== null && item.percentChange !== undefined && Number.isFinite(Number(item.percentChange));
  }).length;
  let rows = allRows.filter(function (item) { return String(item.name || "").toLowerCase().includes(term); });
  rows.sort(function (left, right) {
    const leftChange = Number(left.percentChange);
    const rightChange = Number(right.percentChange);
    const leftHasChange = left.percentChange !== null && left.percentChange !== undefined && Number.isFinite(leftChange);
    const rightHasChange = right.percentChange !== null && right.percentChange !== undefined && Number.isFinite(rightChange);
    if (leftHasChange !== rightHasChange) return leftHasChange ? -1 : 1;
    if (sort === "change_desc" && leftHasChange) return rightChange - leftChange;
    if (sort === "change_asc" && leftHasChange) return leftChange - rightChange;
    return String(left.name).localeCompare(String(right.name));
  });
  count.textContent = String(allRows.length);
  sideCount.textContent = term
    ? rows.length + " shown · " + allRows.length + " tiles"
    : availableCount + " with NSE data · " + allRows.length + " tiles";
  if (!rows.length) {
    grid.innerHTML = '<div class="empty-state">' + (allRows.length ? "No indices match this search." : "No NSE index data is available. Check the NSE source status above.") + "</div>";
    return;
  }
  grid.innerHTML = rows.map(function (item) {
    const hasData = item.percentChange !== null && item.percentChange !== undefined && Number.isFinite(Number(item.percentChange));
    const change = Number(item.percentChange);
    const trendClass = !hasData ? "no-snapshot" : change > 0 ? "sector-up" : change < 0 ? "sector-down" : "sector-flat";
    const value = hasData && item.value !== null && item.value !== undefined
      ? '<span class="sector-level">' + escapeHtml(formatPrice(item.value)) + "</span>"
      : '<span class="sector-level">' + (hasData ? "" : "No snapshot") + "</span>";
    const updatedAt = formatTileTimestamp(item.sourceTime || item.fetchedAt);
    const constituentData = sectorConstituents[item.name];
    const memberSymbols = constituentData && Array.isArray(constituentData.symbols) ? constituentData.symbols : null;
    const isSelected = selectedIndexName === item.name;
    const memberSet = memberSymbols ? new Set(memberSymbols.map(normalizeSymbol)) : null;
    const analysed = currentSnapshot && memberSet
      ? new Set(["green", "red", "white"].flatMap(function (key) {
        return (currentSnapshot.groups && currentSnapshot.groups[key] || [])
          .filter(function (row) { return memberSet.has(normalizeSymbol(row.symbol)); })
          .map(function (row) { return normalizeSymbol(row.symbol); });
      })).size
      : 0;
    const memberNote = memberSymbols
      ? escapeHtml(analysed + " analysed · " + memberSymbols.length + " NSE members")
      : "Constituent list unavailable";
    return '<div class="sector-tile-wrap"><button class="sector-card index-tile ' + trendClass + (isSelected ? " selected" : "") + '" type="button" data-index="' + escapeHtml(item.name) + '" aria-pressed="' + String(isSelected) + '" title="Select to filter the tables to this index"><span class="sector-name">' + escapeHtml(item.name) + '</span><span class="sector-line"><strong class="sector-change">' + escapeHtml(formatPct(item.percentChange)) + "</strong>" + value + '</span><span class="sector-updated">NSE updated ' + escapeHtml(updatedAt) + '</span><span class="sector-members">' + memberNote + '</span></button><button class="index-detail-trigger" type="button" data-index="' + escapeHtml(item.name) + '" aria-label="View ' + escapeHtml(item.name) + ' details">Details</button></div>';
  }).join("");
  const sourceNote = byId("sector-source-status");
  sourceNote.textContent = constituentStatus;
}

function showIndexDetails(item) {
  if (!item) return;
  byId("index-detail-title").textContent = item.name;
  const hasData = item.percentChange !== null && item.percentChange !== undefined && Number.isFinite(Number(item.percentChange));
  const entries = hasData
    ? [
      ["Open", formatPrice(item.open)],
      ["High", formatPrice(item.high)],
      ["Low", formatPrice(item.low)],
      ["Close", formatPrice(item.close ?? item.value)],
      ["Points change", formatPoints(item.pointsChange)],
      ["Change", formatPct(item.percentChange)],
      ["NSE index updated", formatTimestamp(item.sourceTime)],
      ["Fetched by dashboard", formatTimestamp(item.fetchedAt)]
    ]
    : [["NSE index data", "No value was included for this index."]];
  byId("index-detail-body").innerHTML = entries.map(function (entry) {
    return '<div class="index-detail-item"><span>' + escapeHtml(entry[0]) + '</span><strong>' + escapeHtml(entry[1]) + "</strong></div>";
  }).join("");
  byId("index-detail-backdrop").hidden = false;
  byId("index-detail-close").focus();
}

function closeIndexDetails() {
  byId("index-detail-backdrop").hidden = true;
}

function depthMarkup(depth) {
  if (!depth) return '<div class="depth-lines"><span class="depth-line">Buy <strong>—</strong></span><span class="depth-line">Sell <strong>—</strong></span></div><span class="net zero">Net —</span>';
  const net = Number(depth.netQty);
  const className = net > 0 ? "pos" : net < 0 ? "neg" : "zero";
  const sign = net > 0 ? "+" : net < 0 ? "−" : "";
  return '<div class="depth-lines"><span class="depth-line">Buy <strong>' + escapeHtml(formatQty(depth.bidQty)) + '</strong></span><span class="depth-line">Sell <strong>' + escapeHtml(formatQty(depth.askQty)) + '</strong></span></div><span class="net ' + className + '">Net ' + sign + escapeHtml(formatQty(Math.abs(net))) + "</span>";
}

function rowMarkup(item) {
  const symbol = escapeHtml(item.symbol);
  const sectors = sectorsForSymbol(item.symbol);
  const sectorLabel = sectors.length ? sectors.join(", ") : "NA";
  const price = formatPrice(item.price);
  const futurePrice = formatPrice(item.futurePrice);
  const contractText = [item.futureContract, item.futureExpiry].filter(Boolean).join(" · ");
  const contract = contractText ? '<span class="future-name">' + escapeHtml(contractText) + "</span>" : "";
  const hint = item.bucket === "white" ? '<span class="class-hint">mixed / flat</span>' : "";
  const sectorMarkup = '<span class="sector-membership">Sector: ' + escapeHtml(sectorLabel) + "</span>";
  return '<article class="quote-row" role="row">'
    + '<div class="cell symbol-cell" role="cell"><span class="mobile-label">Symbol</span><button type="button" class="ticker symbol-chart-trigger" data-symbol="' + symbol + '" aria-label="Open cash and futures buy-sell chart for ' + symbol + '" title="Open buy-sell chart">' + symbol + '<span class="chart-link-mark" aria-hidden="true">↗</span></button>' + sectorMarkup + hint + "</div>"
    + '<div class="cell price-cell" role="cell"><span class="mobile-label">Cash &amp; nearest future · LTP / day change</span>'
    + '<div class="price-quote"><span class="price-kind">Cash LTP</span><span class="price-value">' + escapeHtml(price) + '</span><span class="price-change">' + escapeHtml(formatPct(item.percentChange)) + '</span></div>'
    + '<div class="price-quote"><span class="price-kind">Future LTP</span><span class="price-value">' + escapeHtml(futurePrice) + '</span><span class="price-change">' + escapeHtml(formatPct(item.futurePercentChange)) + "</span></div></div>"
    + '<div class="cell cash-cell" role="cell"><span class="mobile-label">Cash · overall totals</span>' + depthMarkup(item.cash) + "</div>"
    + '<div class="cell future-cell" role="cell"><span class="mobile-label">Nearest future · overall totals</span>' + depthMarkup(item.futures) + contract + "</div>"
    + "</article>";
}

function sortRows(rows, sort) {
  const sorted = rows.slice();
  const key = sort.key;
  const direction = sort.ascending ? 1 : -1;
  if (key === "symbol") {
    sorted.sort(function (a, b) { return direction * String(a.symbol).localeCompare(String(b.symbol)); });
  } else {
    const valueFor = function (item) {
      if (key === "cash_net") return Number(item.cash && item.cash.netQty);
      if (key === "future_net") return Number(item.futures && item.futures.netQty);
      return Number(item.percentChange);
    };
    sorted.sort(function (a, b) {
      const left = valueFor(a);
      const right = valueFor(b);
      const leftValid = Number.isFinite(left);
      const rightValid = Number.isFinite(right);
      if (!leftValid && !rightValid) return String(a.symbol).localeCompare(String(b.symbol));
      if (!leftValid) return 1;
      if (!rightValid) return -1;
      return direction * (left - right);
    });
  }
  return sorted;
}

function matchesSign(value, filter) {
  if (filter === "all") return true;
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return false;
  const number = Number(value);
  if (filter === "positive") return number > 0;
  if (filter === "negative") return number < 0;
  return number === 0;
}

function matchesCashChangePercent(item, filter) {
  if (filter === "all") return true;
  const thresholdText = byId("cash-change-percent").value.trim();
  const threshold = Number(thresholdText);
  const change = item && item.percentChange;
  if (!thresholdText || !Number.isFinite(threshold)
      || change === null || change === undefined || !Number.isFinite(Number(change))) return false;
  if (filter === "at_or_below") return Number(change) <= threshold;
  if (filter === "at_or_above") return Number(change) >= threshold;
  return true;
}

function matchesPrice(value) {
  const minText = byId("price-min").value.trim();
  const maxText = byId("price-max").value.trim();
  if (!minText && !maxText) return true;
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return false;
  const price = Number(value);
  if (minText && price < Number(minText)) return false;
  if (maxText && price > Number(maxText)) return false;
  return true;
}

function matchesPriceRelation(item, filter) {
  if (filter === "all") return true;
  if (!item || item.price === null || item.price === undefined || item.futurePrice === null || item.futurePrice === undefined) return false;
  const cashPrice = Number(item.price);
  const futurePrice = Number(item.futurePrice);
  if (!Number.isFinite(cashPrice) || !Number.isFinite(futurePrice)) return false;
  if (filter === "future_higher") return futurePrice > cashPrice;
  if (filter === "cash_higher") return cashPrice > futurePrice;
  return true;
}

function matchesOpeningRange(item, filter, openingRange) {
  if (filter === "all") return true;
  if (!openingRange || !/^\d{4}-\d{2}-\d{2}$/.test(String(openingRange.date || ""))
      || !["collecting", "partial", "complete"].includes(openingRange.status)) return false;
  if (!isEnhancedDashboard() && openingRange.date !== openingRange.today) return false;
  const symbol = normalizeSymbol(item && item.symbol);
  const record = (openingRange.records || []).find(function (row) {
    return row.captured && normalizeSymbol(row.symbol) === symbol;
  });
  if (!record || item.price === null || item.price === undefined
      || record.high === null || record.high === undefined
      || record.low === null || record.low === undefined) return false;
  const price = Number(item.price);
  const high = Number(record.high);
  const low = Number(record.low);
  if (!Number.isFinite(price) || !Number.isFinite(high) || !Number.isFinite(low)) return false;
  if (filter === "above_high") return price > high;
  if (filter === "below_low") return price < low;
  return true;
}

function openingRangeFilterStatus(snapshot, filter) {
  if (filter === "all") return "";
  const range = snapshot && snapshot.openingRange;
  const capturedCount = range && Array.isArray(range.records)
    ? range.records.filter(function (record) { return record && record.captured; }).length
    : 0;
  if (range && range.currentDayComplete && range.date === range.today) {
    return "Using today's complete 09:15–09:20 IST cash range (" + range.date + ").";
  }
  if (isEnhancedDashboard() && range && range.date && range.date !== range.today && capturedCount > 0) {
    const replacementMessage = range.scheduledDate === range.today || range.loading
      ? " Today's range will replace it when its history is available."
      : "";
    return "Using the latest saved 09:15–09:20 IST cash range from " + formatTimestamp(range.date) + "." + replacementMessage;
  }
  if (range && range.date === range.today && range.status === "collecting") {
    return "Loading today's Angel One history: " + (range.completedCount || 0) + " of " + (range.expectedCount || 0) + " symbols. Matches show as each symbol finishes.";
  }
  if (range && range.date === range.today && range.status === "partial") {
    return "Today's history is incomplete. Showing symbols already loaded. " + (range.historyError || "Open the Opening range page and choose Refresh to retry.");
  }
  if (range && range.scheduledDate === range.today) return "Today's 09:15–09:20 Angel One history will load after 09:22 IST.";
  if (range && range.loading) return "Preparing today's Angel One opening range; symbols will match as soon as their history is captured.";
  if (range && range.historyError) return "Angel One history is unavailable: " + range.historyError;
  return "Today's range is not ready. Sign in to Angel One; the historical range loads after 09:22 IST.";
}

async function refreshOpeningRangeForFilter() {
  if (!isEnhancedDashboard() || byId("opening-range-filter").value === "all" || !currentSnapshot) return;
  const requestId = ++openingRangeFilterRequestId;
  try {
    const response = await fetch("/api/opening-range", { cache: "no-store" });
    const openingRange = await response.json();
    if (!response.ok) throw new Error(openingRange.error || "Could not load opening-range values.");
    if (requestId !== openingRangeFilterRequestId || byId("opening-range-filter").value === "all") return;
    currentSnapshot = { ...currentSnapshot, openingRange: openingRange };
    render(currentSnapshot);
  } catch (error) {
    if (requestId === openingRangeFilterRequestId) {
      byId("opening-range-filter-status").textContent = error.message || "Could not load the opening range from Angel One.";
    }
  }
}

function hasCustomDashboardView() {
  const tableSortChanged = ["green", "red", "white"].some(function (key) {
    return tableSorts[key].key !== "symbol" || !tableSorts[key].ascending;
  });
  return Boolean(selectedIndexName)
    || TABLE_GROUPS.some(function (group) { return tableSymbolSelections[group].size > 0; })
    || (isEnhancedDashboard() && globalSymbolSelections.size > 0)
    || Boolean(byId("index-search").value.trim())
    || byId("index-sort").value !== "change_desc"
    || (!isEnhancedDashboard() && Boolean(byId("symbol-search").value.trim()))
    || Boolean(byId("price-min").value.trim())
    || Boolean(byId("price-max").value.trim())
    || Boolean(byId("cash-change-percent").value.trim())
    || byId("price-relation-filter").value !== "all"
    || byId("cash-change-filter").value !== "all"
    || byId("opening-range-filter").value !== "all"
    || byId("group-filter").value !== "all"
    || byId("change-filter").value !== "all"
    || byId("cash-filter").value !== "all"
    || byId("future-filter").value !== "all"
    || tableSortChanged;
}

function updateSortHeaders() {
  document.querySelectorAll(".sort-header").forEach(function (button) {
    const bucket = button.closest(".bucket").dataset.bucket;
    const sort = tableSorts[bucket];
    const selected = button.dataset.sort === sort.key;
    button.dataset.arrow = selected ? (sort.ascending ? "↑" : "↓") : "";
    button.setAttribute("aria-sort", selected ? (sort.ascending ? "ascending" : "descending") : "none");
    button.setAttribute("aria-label", button.textContent.trim() + (selected ? (sort.ascending ? ", sorted ascending" : ", sorted descending") : ", sort"));
  });
  document.querySelectorAll(".bucket-sort").forEach(function (select) {
    select.value = tableSorts[select.dataset.bucketSort].key;
  });
  document.querySelectorAll(".mobile-sort-button").forEach(function (button) {
    const bucket = button.closest(".bucket").dataset.bucket;
    const sort = tableSorts[bucket];
    const selected = button.dataset.mobileSort === sort.key;
    const name = button.textContent.trim();
    button.setAttribute("aria-pressed", String(selected));
    button.dataset.arrow = selected ? (sort.ascending ? "↑" : "↓") : "";
    button.setAttribute("aria-label", "Sort by " + name.toLowerCase() + (selected
      ? (sort.ascending ? ", currently ascending" : ", currently descending")
      : ""));
  });
}

function setTableSort(bucket, key) {
  const sort = tableSorts[bucket];
  if (sort.key === key) sort.ascending = !sort.ascending;
  else tableSorts[bucket] = { key: key, ascending: key === "symbol" };
  if (currentSnapshot) render(currentSnapshot);
  else updateSortHeaders();
}

function renderSymbolFilterOptions() {
  if (!isEnhancedDashboard()) return;
  const group = activeSymbolFilterGroup;
  const target = byId("symbol-filter-options");
  if (!group || !target) return;
  const global = group === "global";
  const query = String((global ? byId("symbol-search") : byId("symbol-filter-search")).value || "").trim().toUpperCase();
  if (!global) symbolFilterQueries[group] = query;
  const selected = global ? globalSymbolSelections : tableSymbolSelections[group];
  const candidates = global ? globalSymbolFilterCandidates : symbolFilterCandidates[group];
  byId("symbol-filter-clear").disabled = selected.size === 0;
  if (query.length < 2) {
    target.innerHTML = '<p class="symbol-filter-message">Type at least two letters to see matching symbols.</p>';
    return;
  }
  const matches = (candidates || []).filter(function (symbol) {
    return symbol.includes(query);
  });
  if (!matches.length) {
    target.innerHTML = '<p class="symbol-filter-message">No symbols match “' + escapeHtml(query) + '”.</p>';
    return;
  }
  target.innerHTML = '<div class="symbol-filter-section-label">' + matches.length + ' matching symbols</div>'
    + matches.map(function (symbol) {
      return '<label class="symbol-filter-option"><input type="checkbox" data-symbol-filter-option="' + escapeHtml(symbol) + '"'
        + (selected.has(symbol) ? " checked" : "") + '><span>' + escapeHtml(symbol) + '</span></label>';
    }).join("");
}

function positionSymbolFilterPopover() {
  if (!isEnhancedDashboard()) return;
  if (!activeSymbolFilterGroup) return;
  const popover = byId("symbol-filter-popover");
  const trigger = activeSymbolFilterGroup === "global"
    ? byId("symbol-search")
    : document.querySelector('.symbol-filter-trigger[data-symbol-filter-toggle="' + activeSymbolFilterGroup + '"]');
  if (!popover || popover.hidden || !trigger) return;
  const rect = trigger.getBoundingClientRect();
  const width = Math.max(0, Math.min(340, window.innerWidth - 24));
  const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
  popover.style.width = width + "px";
  popover.style.left = left + "px";
  let top = rect.bottom + 8;
  if (top + popover.offsetHeight > window.innerHeight - 12) top = rect.top - popover.offsetHeight - 8;
  popover.style.top = Math.max(12, Math.min(top, window.innerHeight - popover.offsetHeight - 12)) + "px";
}

function closeSymbolFilterPopover(returnFocus) {
  const popover = byId("symbol-filter-popover");
  if (popover) popover.hidden = true;
  document.querySelectorAll(".symbol-filter-trigger").forEach(function (button) {
    button.setAttribute("aria-expanded", "false");
  });
  byId("symbol-search").setAttribute("aria-expanded", "false");
  if (popover) popover.classList.remove("global-symbol-filter");
  const priorGroup = activeSymbolFilterGroup;
  activeSymbolFilterGroup = null;
  if (returnFocus && priorGroup) {
    const trigger = priorGroup === "global"
      ? byId("symbol-search")
      : document.querySelector('.symbol-filter-trigger[data-symbol-filter-toggle="' + priorGroup + '"]');
    if (trigger) trigger.focus();
  }
}

function openSymbolFilterPopover(group) {
  if (!isEnhancedDashboard()) return;
  if (group !== "global" && !TABLE_GROUPS.includes(group)) return;
  const popover = byId("symbol-filter-popover");
  const global = group === "global";
  const trigger = global
    ? byId("symbol-search")
    : document.querySelector('.symbol-filter-trigger[data-symbol-filter-toggle="' + group + '"]');
  if (!popover || !trigger) return;
  closeSymbolFilterPopover();
  activeSymbolFilterGroup = group;
  popover.classList.toggle("global-symbol-filter", global);
  byId("symbol-filter-title").textContent = global
    ? "Choose symbols across all tables"
    : "Choose symbols · " + group[0].toUpperCase() + group.slice(1);
  byId("symbol-filter-clear").textContent = global ? "Clear selected symbols" : "Clear this table’s selection";
  if (!global) byId("symbol-filter-search").value = symbolFilterQueries[group] || "";
  popover.hidden = false;
  trigger.setAttribute("aria-expanded", "true");
  renderSymbolFilterOptions();
  positionSymbolFilterPopover();
  if (!global) window.requestAnimationFrame(function () { byId("symbol-filter-search").focus(); });
}

function toggleSymbolFilterPopover(group) {
  if (!isEnhancedDashboard()) return;
  if (activeSymbolFilterGroup === group && !byId("symbol-filter-popover").hidden) {
    closeSymbolFilterPopover();
    return;
  }
  openSymbolFilterPopover(group);
}

function renderGroup(name, allItems, visibleItems, sectorName, angelRefreshedAt, constituentsLoading) {
  byId(name + "-count").textContent = String(visibleItems.length);
  const filterCount = isEnhancedDashboard() ? document.querySelector('[data-symbol-filter-count="' + name + '"]') : null;
  if (filterCount) filterCount.textContent = tableSymbolSelections[name].size ? String(tableSymbolSelections[name].size) : "";
  const mobileCount = byId("mobile-" + name + "-count");
  if (mobileCount) mobileCount.textContent = String(visibleItems.length);
  const updated = byId(name + "-updated");
  if (updated) {
    updated.textContent = angelRefreshedAt
      ? "Angel One updated " + formatTimestamp(angelRefreshedAt) + " IST"
      : "Angel One data not refreshed";
  }
  const target = byId(name + "-rows");
  if (!visibleItems.length) {
    const message = constituentsLoading
      ? "Loading sector constituents; this table will filter automatically."
      : allItems.length
      ? "No symbols match the current filters."
      : sectorName
        ? "No tracked F&O symbols from " + escapeHtml(sectorName) + " are in this group."
        : "No symbols in this group yet.";
    target.innerHTML = '<div class="empty-state">' + message + "</div>";
    return;
  }
  target.innerHTML = visibleItems.map(rowMarkup).join("");
}

function setActiveMobileGroup(name) {
  document.querySelectorAll(".mobile-group-button").forEach(function (button) {
    if (button.dataset.groupTarget === name) button.setAttribute("aria-current", "location");
    else button.removeAttribute("aria-current");
  });
}

function updateActiveMobileGroup() {
  if (!window.matchMedia("(max-width: 620px)").matches) {
    setActiveMobileGroup(null);
    return;
  }
  const marker = Math.max(100, window.innerHeight * 0.3);
  const buckets = Array.from(document.querySelectorAll(".bucket[data-bucket]"));
  let active = null;
  for (const bucket of buckets) {
    const rect = bucket.getBoundingClientRect();
    if (rect.top <= marker) active = bucket.dataset.bucket;
    if (rect.top > marker) break;
  }
  setActiveMobileGroup(active);
}

function jumpToMobileGroup(name) {
  const bucket = document.querySelector('.bucket[data-bucket="' + name + '"]');
  if (!bucket) return;
  setActiveMobileGroup(name);
  bucket.scrollIntoView({
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    block: "start"
  });
}

function renderUnavailable(rows, unlistedSymbols) {
  const target = byId("unavailable");
  const names = rows.map(function (item) {
    return escapeHtml(item.symbol) + (item.unavailableReason ? " (" + escapeHtml(item.unavailableReason) + ")" : "");
  });
  const unlisted = Array.isArray(unlistedSymbols) ? unlistedSymbols.map(escapeHtml) : [];
  const all = names.concat(unlisted);
  if (!all.length) {
    target.hidden = true;
    target.textContent = "";
    return;
  }
  target.hidden = false;
  target.innerHTML = "<strong>Not classified:</strong> " + all.join(", ");
}

function updateMetrics(snapshot, allRows) {
  const indices = Array.isArray(snapshot.indices) ? snapshot.indices : [];
  const availableIndices = indices.filter(function (item) {
    return item.percentChange !== null && item.percentChange !== undefined && Number.isFinite(Number(item.percentChange));
  });
  const up = availableIndices.filter(function (item) { return Number(item.percentChange) > 0; }).length;
  const down = availableIndices.filter(function (item) { return Number(item.percentChange) < 0; }).length;
  const flat = availableIndices.length - up - down;
  const groups = snapshot.groups || {};
  const green = (groups.green || []).length;
  const red = (groups.red || []).length;
  const white = (groups.white || []).length;
  const unavailable = (groups.unavailable || []).length;

  byId("metric-index-breadth").textContent = availableIndices.length ? up + " / " + down + " / " + flat : "—";
  byId("metric-index-detail").textContent = availableIndices.length
    ? "Up · Down · Flat · " + (indices.length - availableIndices.length) + " missing"
    : "No index changes available";
  byId("metric-index-source").textContent = availableIndices.length + " of " + indices.length + " tiles · NSE site";
  byId("metric-symbol-total").textContent = String(snapshot.trackedSymbolCount || allRows.length);
  byId("metric-groups").textContent = "G " + green + " · R " + red + " · W " + white;
  byId("metric-group-detail").textContent = "Unavailable " + unavailable;
  byId("universe-label").textContent = snapshot.universe || "Configured stock universe";
}

function updateNotice(snapshot) {
  const notice = byId("notice");
  const message = notice.querySelector("span:last-child");
  const nse = snapshot.sources && snapshot.sources.nse;
  const angel = snapshot.sources && snapshot.sources.angelOne;
  if (snapshot.mode === "demo") {
    notice.dataset.state = "demo";
    message.textContent = "Demo mode was selected in the local settings. Displayed values are samples.";
  } else if (nse && nse.ok && angel && angel.ok) {
    notice.dataset.state = "live";
    const nextFetchAt = snapshot.nextFetchAt || {};
    if (nextFetchAt.nseOpen === false && nextFetchAt.angelOneOpen === false) {
      message.textContent = "Markets are closed; the latest values remain shown. NSE refreshes during 09:00–15:30 IST and Angel One during 09:00–15:45 IST on trading days.";
    } else {
      message.textContent = nextFetchAt.angelOneLive
        ? "Angel One cash and nearest-future quantities stream live during 09:00–15:45 IST; NSE index tiles refresh every five minutes (09:00–15:30 IST)."
        : "Angel One is using its 10-second REST backup while the live feed reconnects; NSE index tiles refresh every five minutes (09:00–15:30 IST).";
    }
  } else {
    notice.dataset.state = "error";
    const problems = [];
    if (!nse || !nse.ok) problems.push("NSE: " + (nse && nse.message || "market indices data unavailable"));
    if (!angel || !angel.ok) problems.push("Angel One: " + (angel && angel.message || "sign in to Angel One"));
    message.textContent = problems.join(" · ") + ". See README for setup.";
  }
}

function render(snapshot) {
  if (!snapshot || snapshot.loading) return;
  snapshot = preserveLastGoodLocalData(snapshot);
  currentSnapshot = snapshot;
  scheduleDashboardSnapshotSave(snapshot);
  if (snapshot.nextFetchAt && snapshot.nextFetchAt.nseOpen) refreshConstituents();
  const mode = byId("mode-pill");
  const nseOkay = snapshot.sources && snapshot.sources.nse && snapshot.sources.nse.ok;
  const angelOkay = snapshot.sources && snapshot.sources.angelOne && snapshot.sources.angelOne.ok;
  mode.textContent = snapshot.mode === "demo" ? "DEMO · SAMPLE" : (nseOkay && angelOkay ? "ANGEL DATA · NSE INDICES" : "LIVE · CONNECTION NEEDED");
  mode.classList.toggle("live", snapshot.mode === "live" && nseOkay && angelOkay);
  mode.classList.toggle("demo", snapshot.mode === "demo");
  updateSource("nse-source", snapshot.sources && snapshot.sources.nse);
  updateSource("angel-source", snapshot.sources && snapshot.sources.angelOne);
  byId("updated-at").textContent = formatTimestamp(snapshot.updatedAt);

  const angelRefreshedAt = snapshot.sources && snapshot.sources.angelOne && snapshot.sources.angelOne.refreshedAt;
  const groups = snapshot.groups || {};
  const allRows = getAllRows(groups);
  const constituentData = selectedIndexName ? sectorConstituents[selectedIndexName] : null;
  const constituentSymbols = constituentData && Array.isArray(constituentData.symbols) ? constituentData.symbols : null;
  const selectedMembersLoading = Boolean(selectedIndexName) && !constituentSymbols;
  const memberSet = selectedIndexName
    ? new Set((constituentSymbols || []).map(normalizeSymbol))
    : null;
  const sectorTrackedCount = memberSet
    ? allRows.filter(function (item) { return memberSet.has(normalizeSymbol(item.symbol)); }).length
    : 0;
  globalSymbolFilterCandidates = Array.from(new Set(["green", "red", "white"].flatMap(function (key) {
    return Array.isArray(groups[key]) ? groups[key].map(function (item) { return normalizeSymbol(item.symbol); }) : [];
  }).filter(Boolean))).sort();
  byId("symbol-search").placeholder = globalSymbolSelections.size
    ? "Search symbols · " + globalSymbolSelections.size + " selected"
    : "Search symbols…";
  byId("symbol-search").title = globalSymbolSelections.size
    ? globalSymbolSelections.size + " symbol(s) selected across the Green, Red, and White tables."
    : "Type at least two letters to choose symbols across the tables.";
  const symbolTerm = byId("symbol-search").value.trim().toLowerCase();
  const filter = byId("group-filter").value;
  const changeFilter = byId("change-filter").value;
  const cashChangeFilter = byId("cash-change-filter").value;
  const cashFilter = byId("cash-filter").value;
  const futureFilter = byId("future-filter").value;
  const priceRelationFilter = byId("price-relation-filter").value;
  const openingRangeFilter = byId("opening-range-filter").value;
  const priceFiltered = Boolean(byId("price-min").value.trim() || byId("price-max").value.trim())
    || priceRelationFilter !== "all" || openingRangeFilter !== "all" || cashChangeFilter !== "all";
  const rangeStatus = openingRangeFilterStatus(snapshot, openingRangeFilter);
  const cashChangeStatus = cashChangeFilter !== "all" && !byId("cash-change-percent").value.trim()
    ? "Enter a cash % maximum to apply this filter."
    : "";
  byId("opening-range-filter-status").textContent = [rangeStatus, cashChangeStatus].filter(Boolean).join(" ");
  let visibleTotal = 0;

  for (const key of ["green", "red", "white"]) {
    const allItems = Array.isArray(groups[key]) ? groups[key] : [];
    const sectorItems = memberSet ? allItems.filter(function (item) {
      return memberSet.has(normalizeSymbol(item.symbol));
    }) : allItems;
    symbolFilterCandidates[key] = Array.from(new Set(sectorItems.map(function (item) { return normalizeSymbol(item.symbol); }))).sort();
    const selectedForTable = tableSymbolSelections[key];
    let visibleItems = sectorItems.filter(function (item) {
      return (filter === "all" || filter === key)
        && (!isEnhancedDashboard() || selectedForTable.size === 0 || selectedForTable.has(normalizeSymbol(item.symbol)))
        && (isEnhancedDashboard()
          ? (globalSymbolSelections.size === 0 || globalSymbolSelections.has(normalizeSymbol(item.symbol)))
          : String(item.symbol).toLowerCase().includes(symbolTerm))
        && matchesPrice(item.price)
        && matchesPriceRelation(item, priceRelationFilter)
        && matchesOpeningRange(item, openingRangeFilter, snapshot.openingRange)
        && matchesCashChangePercent(item, cashChangeFilter)
        && matchesSign(item.percentChange, changeFilter)
        && matchesSign(item.cash && item.cash.netQty, cashFilter)
        && matchesSign(item.futures && item.futures.netQty, futureFilter);
    });
    visibleItems = sortRows(visibleItems, tableSorts[key]);
    visibleTotal += visibleItems.length;
    renderGroup(key, sectorItems, visibleItems, selectedIndexName, angelRefreshedAt, selectedMembersLoading);
  }

  let unavailable = Array.isArray(groups.unavailable) ? groups.unavailable : [];
  unavailable = unavailable.filter(function (item) {
    return (filter === "all" || filter === "unavailable")
      && (!memberSet || memberSet.has(normalizeSymbol(item.symbol)))
      && (isEnhancedDashboard()
        ? (globalSymbolSelections.size === 0 || globalSymbolSelections.has(normalizeSymbol(item.symbol)))
        : String(item.symbol).toLowerCase().includes(symbolTerm))
      && !priceFiltered && changeFilter === "all" && cashChangeFilter === "all" && cashFilter === "all" && futureFilter === "all";
  });
  unavailable = sortRows(unavailable, { key: "symbol", ascending: true });
  visibleTotal += unavailable.length;
  const unlisted = Array.isArray(snapshot.unlistedSymbols) ? snapshot.unlistedSymbols : [];
  const visibleUnlisted = memberSet ? unlisted.filter(function (symbol) { return memberSet.has(normalizeSymbol(symbol)); }) : unlisted;
  renderUnavailable(unavailable, visibleUnlisted);

  const total = snapshot.trackedSymbolCount || allRows.length;
  byId("result-count").textContent = selectedMembersLoading
    ? "Loading constituents for " + selectedIndexName + "…"
    : selectedIndexName
    ? visibleTotal + " shown · " + sectorTrackedCount + " tracked in " + selectedIndexName
    : visibleTotal + " shown · " + total + " symbols";
  const filterIndicator = byId("sector-filter-indicator");
  const hasCustomView = hasCustomDashboardView();
  filterIndicator.hidden = false;
  if (selectedMembersLoading) {
    byId("sector-filter-label").textContent = "Loading " + selectedIndexName + " constituents · tables will filter automatically";
  } else if (selectedIndexName) {
    byId("sector-filter-label").textContent = "Showing " + selectedIndexName + " · " + sectorTrackedCount + " tracked symbols / " + (memberSet ? memberSet.size : 0) + " constituents";
  } else if (hasCustomView) {
    byId("sector-filter-label").textContent = "Custom dashboard view";
  } else {
    byId("sector-filter-label").textContent = "Default dashboard view · all sectors";
  }
  byId("clear-all-button").disabled = !hasCustomView;
  updateMetrics(snapshot, allRows);
  renderIndices(snapshot.indices);
  updateNotice(snapshot);
  byId("updated-at").classList.remove("refresh-required");
  updateCountdown(snapshot.nextFetchAt, snapshot.refreshSeconds, snapshot.nseRefreshSeconds);
  applyInitialRefreshPrompt();
  updateSortHeaders();
  updateActiveMobileGroup();
  saveDashboardViewState();
  if (activeSymbolFilterGroup) {
    renderSymbolFilterOptions();
    positionSymbolFilterPopover();
  }
}

function renderBeforeConnection() {
  byId("mode-pill").textContent = "Connecting…";
  byId("mode-pill").classList.remove("live", "demo", "refresh-required");
  byId("nse-source").textContent = "Connecting";
  byId("angel-source").textContent = "Connecting";
  byId("updated-at").textContent = "Waiting for data";
  byId("refresh-countdown").textContent = "Starting…";
  ["nse-source", "angel-source", "updated-at"].forEach(function (id) {
    byId(id).classList.remove("ok", "bad", "refresh-required");
  });
  renderIndices([]);
  for (const key of ["green", "red", "white"]) renderGroup(key, [], []);
  byId("result-count").textContent = "Waiting for live data";
}

function updateCountdown(nextFetchAt, refreshSeconds, nseRefreshSeconds) {
  const now = Date.now();
  if (!isEnhancedDashboard()) {
    function legacyRemaining(value) {
      const target = value ? new Date(value).getTime() : now;
      return Math.max(0, Math.ceil((target - now) / 1000));
    }
    function legacyClock(value) {
      const minutes = Math.floor(value / 60);
      const seconds = value % 60;
      return String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0");
    }
    const nseValue = legacyRemaining(nextFetchAt && nextFetchAt.nse);
    const angelValue = legacyRemaining(nextFetchAt && nextFetchAt.angelOne);
    const angelStatus = nextFetchAt && nextFetchAt.angelOneLive
      ? "live"
      : nextFetchAt && nextFetchAt.angelOneOpen === false ? "closed" : legacyClock(angelValue);
    const nseStatus = nextFetchAt && nextFetchAt.nseOpen === false ? "closed" : legacyClock(nseValue);
    byId("refresh-countdown").textContent = "Angel One " + angelStatus + " · NSE " + nseStatus;
    return;
  }
  if (!nextFetchAt && !previouslyAuthenticated) {
    byId("refresh-countdown").textContent = "Starting…";
    return;
  }
  function remaining(key, value, intervalSeconds) {
    const parsedTarget = value ? new Date(value).getTime() : NaN;
    let target;
    if (Number.isFinite(parsedTarget)) {
      target = parsedTarget;
    } else {
      target = fallbackRefreshTargets[key];
    }
    if (!Number.isFinite(parsedTarget) && (!Number.isFinite(target) || target <= now)) {
      target = now + Math.max(1, Number(intervalSeconds) || (key === "nse" ? 300 : 10)) * 1000;
      fallbackRefreshTargets[key] = target;
    }
    return Math.max(0, Math.ceil((target - now) / 1000));
  }
  function clock(value) {
    const minutes = Math.floor(value / 60);
    const seconds = value % 60;
    if (minutes >= 60) {
      const hours = Math.floor(minutes / 60);
      return String(hours).padStart(2, "0") + "h " + String(minutes % 60).padStart(2, "0") + "m";
    }
    return String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0");
  }
  const nse = remaining("nse", nextFetchAt && nextFetchAt.nse, nseRefreshSeconds || 300);
  const angel = remaining("angelOne", nextFetchAt && nextFetchAt.angelOne, refreshSeconds || 10);
  const showInitialRefreshCountdown = isEnhancedDashboard() && previouslyAuthenticated && awaitingFirstManualRefresh;
  const angelText = nextFetchAt && nextFetchAt.angelOneLive && !showInitialRefreshCountdown
    ? "live"
    : nextFetchAt && nextFetchAt.angelOneOpen === false ? "closed · " + clock(angel) : clock(angel);
  const nseText = nextFetchAt && nextFetchAt.nseOpen === false ? "closed · " + clock(nse) : clock(nse);
  byId("refresh-countdown").textContent = "Angel One " + angelText + " · NSE " + nseText;
}

function emptyChartHistory(loaded) {
  return {
    cash: [],
    futures: [],
    cashPrice: [],
    futurePrice: [],
    cashPercentChange: [],
    futurePercentChange: [],
    loaded: Boolean(loaded)
  };
}

function appendChartHistoryPoint(seriesName, time, value) {
  if (value === null || value === undefined || value === "" || !Number.isFinite(Number(value))) return;
  const series = activeChartHistory[seriesName] || (activeChartHistory[seriesName] = []);
  const point = [Number(time), Number(value)];
  if (!Number.isFinite(point[0])) return;
  const previous = series[series.length - 1];
  if (previous && Math.floor(previous[0] / 1000) === Math.floor(point[0] / 1000)) series[series.length - 1] = point;
  else if (!previous || point[0] > previous[0]) series.push(point);
}

function setChartDataSession(sessionDate, historyId) {
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(String(sessionDate || ""));
  const nextHistoryId = String(historyId || "");
  const changed = Boolean((validDate && chartDataSessionDate && chartDataSessionDate !== sessionDate)
    || (nextHistoryId && chartDataHistoryId && chartDataHistoryId !== nextHistoryId));
  if (changed) activeChartHistory = emptyChartHistory(false);
  if (validDate) chartDataSessionDate = sessionDate;
  if (nextHistoryId) chartDataHistoryId = nextHistoryId;
  return changed;
}

function appendClientChartPoint(point) {
  if (!point || String(point.symbol || "").trim().toUpperCase() !== activeChartSymbol || !["cash", "futures"].includes(point.side)) return;
  setChartDataSession(point.sessionDate, point.historyId);
  const priceSeries = point.side === "cash" ? "cashPrice" : "futurePrice";
  const percentSeries = point.side === "cash" ? "cashPercentChange" : "futurePercentChange";
  appendChartHistoryPoint(point.side, point.time, point.value);
  appendChartHistoryPoint(priceSeries, point.time, point.price);
  appendChartHistoryPoint(percentSeries, point.time, point.percentChange);
  drawSymbolChart();
}

function formatChartClock(timestamp) {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(new Date(timestamp));
}

function formatChartTimestamp(timestamp) {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(new Date(timestamp));
}

function formatSignedQty(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  if (number > 0) return "+" + formatQty(number);
  if (number < 0) return "−" + formatQty(Math.abs(number));
  return "0";
}

function drawSymbolChart() {
  const target = byId("symbol-chart");
  if (!target || !activeChartSymbol) return;
  if (chartHoverSelection && chartHoverSelection.symbol === activeChartSymbol) return;
  const cash = activeChartHistory.cash || [];
  const futures = activeChartHistory.futures || [];
  const cashPrice = activeChartHistory.cashPrice || [];
  const futurePrice = activeChartHistory.futurePrice || [];
  const cashPercentChange = activeChartHistory.cashPercentChange || [];
  const futurePercentChange = activeChartHistory.futurePercentChange || [];
  const quantityPoints = cash.concat(futures);
  const percentPoints = cashPercentChange.concat(futurePercentChange);
  const all = cash.concat(futures, cashPrice, futurePrice, cashPercentChange, futurePercentChange).filter(function (point) {
    return Array.isArray(point) && Number.isFinite(Number(point[0])) && Number.isFinite(Number(point[1]));
  });
  if (!all.length) {
    target.innerHTML = '<div class="chart-empty">Waiting for Angel One buy/sell totals for this symbol.</div>';
    return;
  }
  const width = 1000;
  const height = 350;
  const left = 68;
  const right = 300;
  const top = 22;
  const bottom = 58;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const bandGap = 24;
  const quantityHeight = (plotHeight - bandGap) / 2;
  const quantityTop = top;
  const quantityBottom = quantityTop + quantityHeight;
  const percentTop = quantityBottom + bandGap;
  const percentBottom = height - bottom;
  const percentHeight = percentBottom - percentTop;
  const minTime = Math.min.apply(null, all.map(function (point) { return Number(point[0]); }));
  const maxTime = Math.max.apply(null, all.map(function (point) { return Number(point[0]); }));
  const domainFor = function (points, fallbackSpan) {
    const values = points.map(function (point) { return Number(point[1]); }).filter(Number.isFinite);
    if (!values.length) return { min: -fallbackSpan, max: fallbackSpan };
    let min = Infinity;
    let max = -Infinity;
    values.forEach(function (value) {
      min = Math.min(min, value);
      max = Math.max(max, value);
    });
    let span = max - min;
    const magnitude = Math.max(1, Math.abs(min), Math.abs(max));
    if (span <= magnitude * 1e-8) {
      span = Math.max(fallbackSpan, magnitude * 0.01);
      const center = (min + max) / 2;
      min = center - span / 2;
      max = center + span / 2;
    }
    const padding = (max - min) * 0.12;
    return { min: min - padding, max: max + padding };
  };
  const quantityDomain = domainFor(quantityPoints, 1);
  const percentDomain = domainFor(percentPoints, 0.01);
  const quantityHasZero = quantityDomain.min <= 0 && quantityDomain.max >= 0;
  const percentHasZero = percentDomain.min <= 0 && percentDomain.max >= 0;
  const quantityReferenceValue = quantityHasZero ? 0 : (quantityDomain.min + quantityDomain.max) / 2;
  const percentReferenceValue = percentHasZero ? 0 : (percentDomain.min + percentDomain.max) / 2;
  const cashHighPoint = cash.length ? cash.reduce(function (highest, point) {
    return Number(point[1]) > Number(highest[1]) ? point : highest;
  }) : null;
  const futureHighPoint = futures.length ? futures.reduce(function (highest, point) {
    return Number(point[1]) > Number(highest[1]) ? point : highest;
  }) : null;
  const x = function (time) { return left + (maxTime === minTime ? .5 : (time - minTime) / (maxTime - minTime)) * plotWidth; };
  const y = function (value) { return quantityTop + ((quantityDomain.max - value) / (quantityDomain.max - quantityDomain.min)) * quantityHeight; };
  const yPercent = function (value) { return percentTop + ((percentDomain.max - value) / (percentDomain.max - percentDomain.min)) * percentHeight; };
  const makePath = function (series, scale) {
    const scaleValue = typeof scale === "function" ? scale : y;
    return series.map(function (point, index) {
      return (index ? "L" : "M") + x(Number(point[0])).toFixed(1) + " " + scaleValue(Number(point[1])).toFixed(1);
    }).join(" ");
  };
  const makeNodes = function (series, sideLabel, className) {
    const visibleMarkers = [];
    let lastMarkerX = -Infinity;
    series.forEach(function (point, index) {
      const pointX = x(Number(point[0]));
      if (index === 0 || pointX - lastMarkerX >= 4 || index === series.length - 1) {
        visibleMarkers.push(point);
        lastMarkerX = pointX;
      }
    });
    return visibleMarkers.map(function (point) {
      const time = Number(point[0]);
      const value = Number(point[1]);
      const tooltip = sideLabel + " · " + formatChartTimestamp(time) + " IST · Buy − sell: " + formatSignedQty(value);
      return '<g class="chart-point" data-chart-side="' + escapeHtml(sideLabel) + '" data-chart-time="' + time + '" data-chart-value="' + value + '" aria-label="' + escapeHtml(tooltip) + '">'
        + '<circle class="chart-node-hit" cx="' + x(time).toFixed(1) + '" cy="' + y(value).toFixed(1) + '" r="8" pointer-events="all"><title>' + escapeHtml(tooltip) + '</title></circle>'
        + '<circle class="chart-node ' + className + '" cx="' + x(time).toFixed(1) + '" cy="' + y(value).toFixed(1) + '" r="3.1" aria-hidden="true"></circle>'
        + '</g>';
    }).join("");
  };
  const quantityReferenceY = y(quantityReferenceValue);
  const percentReferenceY = yPercent(percentReferenceValue);
  const percentAxisSpan = percentDomain.max - percentDomain.min;
  const percentAxisDecimals = percentAxisSpan < 0.01 ? 4 : percentAxisSpan < 0.1 ? 3 : 2;
  const formatPercentAxis = function (value) {
    const number = Number(value);
    const sign = number > 0 ? "+" : number < 0 ? "−" : "";
    return sign + Math.abs(number).toFixed(percentAxisDecimals) + "%";
  };
  const percentAxis = '<line class="chart-percent-axis" x1="' + (width - right) + '" y1="' + percentTop + '" x2="' + (width - right) + '" y2="' + percentBottom + '"></line>'
    + '<text class="chart-percent-axis-label" x="' + (width - 8) + '" y="' + (percentTop + 4) + '" text-anchor="end">' + escapeHtml(formatPercentAxis(percentDomain.max)) + '</text>'
    + '<text class="chart-percent-axis-label" x="' + (width - 8) + '" y="' + (percentReferenceY + 4) + '" text-anchor="end">' + (percentHasZero ? "0%" : escapeHtml(formatPercentAxis(percentReferenceValue))) + '</text>'
    + '<text class="chart-percent-axis-label" x="' + (width - 8) + '" y="' + (percentBottom + 4) + '" text-anchor="end">' + escapeHtml(formatPercentAxis(percentDomain.min)) + '</text>';
  const tickCount = maxTime === minTime ? 1 : 5;
  const xTicks = Array.from({ length: tickCount }, function (_, index) {
    const fraction = tickCount === 1 ? .5 : index / (tickCount - 1);
    const time = minTime + (maxTime - minTime) * fraction;
    const position = x(time);
    const anchor = tickCount === 1 ? "middle" : index === 0 ? "start" : index === tickCount - 1 ? "end" : "middle";
    return '<line class="chart-x-grid" x1="' + position.toFixed(1) + '" y1="' + quantityTop + '" x2="' + position.toFixed(1) + '" y2="' + percentBottom + '"></line>'
      + '<line class="chart-x-tick" x1="' + position.toFixed(1) + '" y1="' + percentBottom + '" x2="' + position.toFixed(1) + '" y2="' + (percentBottom + 5) + '"></line>'
      + '<text class="chart-time-label chart-base-time-label" data-chart-x="' + position.toFixed(1) + '" x="' + position.toFixed(1) + '" y="' + (percentBottom + 17) + '" text-anchor="' + anchor + '">' + escapeHtml(formatChartClock(time)) + '</text>';
  }).join("");
  const cashPath = makePath(cash);
  const futuresPath = makePath(futures);
  const cashPercentPath = makePath(cashPercentChange, yPercent);
  const futurePercentPath = makePath(futurePercentChange, yPercent);
  const cashLast = cash.length ? cash[cash.length - 1] : null;
  const futureLast = futures.length ? futures[futures.length - 1] : null;
  const cashPercentLast = cashPercentChange.length ? cashPercentChange[cashPercentChange.length - 1] : null;
  const futurePercentLast = futurePercentChange.length ? futurePercentChange[futurePercentChange.length - 1] : null;
  let cashLabelY = cashLast ? y(Number(cashLast[1])) : null;
  let futureLabelY = futureLast ? y(Number(futureLast[1])) : null;
  if (cashLast && futureLast && Math.abs(cashLabelY - futureLabelY) < 16) {
    const labelTop = quantityTop + 8;
    const labelBottom = quantityBottom - 6;
    if ((cashLabelY + futureLabelY) / 2 < (labelTop + labelBottom) / 2) {
      cashLabelY = labelTop;
      futureLabelY = labelTop + 16;
    } else {
      cashLabelY = labelBottom - 16;
      futureLabelY = labelBottom;
    }
  }
  const latestValueLabel = function (point, sideLabel, className, labelY) {
    if (!point) return "";
    const time = Number(point[0]);
    const value = Number(point[1]);
    const pointX = x(time);
    const pointY = y(value);
    const labelX = width - right + 8;
    const shortLabel = sideLabel === "Cash" ? "CASH" : "FUT";
    const valueLabel = shortLabel + " " + formatSignedQty(value);
    return '<path class="chart-live-guide ' + className + '" d="M' + pointX.toFixed(1) + ' ' + pointY.toFixed(1) + ' L' + (labelX - 4).toFixed(1) + ' ' + Number(labelY).toFixed(1) + '"></path>'
      + '<circle class="chart-live-point ' + className + '" cx="' + pointX.toFixed(1) + '" cy="' + pointY.toFixed(1) + '" r="3.2"></circle>'
      + '<text class="chart-live-value ' + className + '" x="' + labelX.toFixed(1) + '" y="' + (Number(labelY) + 3).toFixed(1) + '">' + escapeHtml(valueLabel) + '</text>';
  };
  let cashPercentLabelY = cashPercentLast ? yPercent(Number(cashPercentLast[1])) : null;
  let futurePercentLabelY = futurePercentLast ? yPercent(Number(futurePercentLast[1])) : null;
  if (cashPercentLast && futurePercentLast && Math.abs(cashPercentLabelY - futurePercentLabelY) < 14) {
    const labelTop = percentTop + 8;
    const labelBottom = percentBottom - 6;
    if ((cashPercentLabelY + futurePercentLabelY) / 2 < (labelTop + labelBottom) / 2) {
      cashPercentLabelY = labelTop;
      futurePercentLabelY = labelTop + 14;
    } else {
      cashPercentLabelY = labelBottom - 14;
      futurePercentLabelY = labelBottom;
    }
  }
  const latestPercentLabel = function (point, sideLabel, className, labelY) {
    if (!point) return "";
    const time = Number(point[0]);
    const value = Number(point[1]);
    const pointX = x(time);
    const pointY = yPercent(value);
    const labelX = width - right + 8;
    const shortLabel = sideLabel === "Cash" ? "CASH" : "FUT";
    const valueLabel = shortLabel + " " + formatPct(value);
    return '<path class="chart-live-guide ' + className + '" d="M' + pointX.toFixed(1) + ' ' + pointY.toFixed(1) + ' L' + (labelX - 4).toFixed(1) + ' ' + Number(labelY).toFixed(1) + '"></path>'
      + '<circle class="chart-live-point ' + className + '" cx="' + pointX.toFixed(1) + '" cy="' + pointY.toFixed(1) + '" r="3.2"></circle>'
      + '<text class="chart-live-value ' + className + ' chart-percent-live-value" x="' + labelX.toFixed(1) + '" y="' + (Number(labelY) + 3).toFixed(1) + '">' + escapeHtml(valueLabel) + '</text>';
  };
  let cashHighLabelY = cashHighPoint ? y(Number(cashHighPoint[1])) + (y(Number(cashHighPoint[1])) < quantityTop + 18 ? 16 : -8) : null;
  let futureHighLabelY = futureHighPoint ? y(Number(futureHighPoint[1])) + (y(Number(futureHighPoint[1])) < quantityTop + 18 ? 16 : -8) : null;
  if (cashHighPoint && futureHighPoint
    && Math.abs(x(Number(cashHighPoint[0])) - x(Number(futureHighPoint[0]))) < 130
    && Math.abs(cashHighLabelY - futureHighLabelY) < 16) {
    const labelTop = quantityTop + 8;
    const labelBottom = quantityBottom - 6;
    if ((cashHighLabelY + futureHighLabelY) / 2 < (labelTop + labelBottom) / 2) {
      cashHighLabelY = labelTop;
      futureHighLabelY = labelTop + 16;
    } else {
      cashHighLabelY = labelBottom - 16;
      futureHighLabelY = labelBottom;
    }
  }
  const highestValueMarkup = function (point, label, labelY) {
    if (!point) return "";
    const highX = x(Number(point[0]));
    const highY = y(Number(point[1]));
    const labelOnLeft = highX > width - right - 130;
    const labelX = labelOnLeft ? highX - 8 : highX + 8;
    return '<circle class="chart-high-point" cx="' + highX.toFixed(1) + '" cy="' + highY.toFixed(1) + '" r="3"></circle>'
      + '<text class="chart-high-label" x="' + labelX.toFixed(1) + '" y="' + Number(labelY).toFixed(1) + '" text-anchor="' + (labelOnLeft ? 'end' : 'start') + '">' + label + ' HIGH ' + escapeHtml(formatSignedQty(Number(point[1]))) + '</text>';
  };
  byId("symbol-chart-status").textContent = "Full server-session history · Buy − sell totals · updated " + formatChartClock(Math.max.apply(null, all.map(function (point) { return Number(point[0]); }))) + " IST";
  target.innerHTML = '<svg class="net-chart" viewBox="0 0 ' + width + " " + height + '" data-chart-min-time="' + minTime + '" data-chart-max-time="' + maxTime + '" data-chart-plot-left="' + left + '" data-chart-plot-right="' + (width - right) + '" data-chart-quantity-top="' + quantityTop + '" data-chart-quantity-bottom="' + quantityBottom + '" data-chart-min-quantity="' + quantityDomain.min + '" data-chart-max-quantity="' + quantityDomain.max + '" data-chart-percent-top="' + percentTop + '" data-chart-percent-bottom="' + percentBottom + '" data-chart-min-percent="' + percentDomain.min + '" data-chart-max-percent="' + percentDomain.max + '" role="img" aria-label="Cash and nearest futures quantities and LTP percentage changes for ' + escapeHtml(activeChartSymbol) + '">'
    + '<line class="chart-grid-line" x1="' + left + '" y1="' + quantityTop + '" x2="' + (width - right) + '" y2="' + quantityTop + '"></line>'
    + (quantityHasZero
      ? '<line class="chart-quantity-zero-line" x1="' + left + '" y1="' + quantityReferenceY + '" x2="' + (width - right) + '" y2="' + quantityReferenceY + '"></line>'
      : '<line class="chart-grid-line" x1="' + left + '" y1="' + quantityReferenceY + '" x2="' + (width - right) + '" y2="' + quantityReferenceY + '"></line>')
    + '<line class="chart-grid-line" x1="' + left + '" y1="' + quantityBottom + '" x2="' + (width - right) + '" y2="' + quantityBottom + '"></line>'
    + '<line class="chart-grid-line" x1="' + left + '" y1="' + percentTop + '" x2="' + (width - right) + '" y2="' + percentTop + '"></line>'
    + (percentHasZero
      ? '<line class="chart-percent-zero-line" x1="' + left + '" y1="' + percentReferenceY + '" x2="' + (width - right) + '" y2="' + percentReferenceY + '"></line>'
      : '<line class="chart-grid-line" x1="' + left + '" y1="' + percentReferenceY + '" x2="' + (width - right) + '" y2="' + percentReferenceY + '"></line>')
    + '<line class="chart-grid-line" x1="' + left + '" y1="' + percentBottom + '" x2="' + (width - right) + '" y2="' + percentBottom + '"></line>'
    + '<text class="chart-band-title" transform="translate(17 ' + ((quantityTop + quantityBottom) / 2).toFixed(1) + ') rotate(-90)" text-anchor="middle">NET QTY</text>'
    + '<text class="chart-band-title" transform="translate(17 ' + ((percentTop + percentBottom) / 2).toFixed(1) + ') rotate(-90)" text-anchor="middle">LTP %</text>'
    + '<text class="chart-axis-label" x="' + (left - 8) + '" y="' + (quantityTop + 4) + '" text-anchor="end">' + escapeHtml(formatSignedQty(quantityDomain.max)) + '</text>'
    + '<text class="chart-axis-label" x="' + (left - 8) + '" y="' + (quantityReferenceY + 4) + '" text-anchor="end">' + (quantityHasZero ? "0" : escapeHtml(formatSignedQty(quantityReferenceValue))) + '</text>'
    + '<text class="chart-axis-label" x="' + (left - 8) + '" y="' + (quantityBottom + 4) + '" text-anchor="end">' + escapeHtml(formatSignedQty(quantityDomain.min)) + '</text>'
    + percentAxis
    + xTicks
    + '<text class="chart-time-label" x="' + (left + plotWidth / 2) + '" y="' + (height - 7) + '" text-anchor="middle">Time (IST)</text>'
    + (cashPercentPath ? '<path class="chart-cash-percent-line" d="' + cashPercentPath + '"></path>' : "")
    + (futurePercentPath ? '<path class="chart-future-percent-line" d="' + futurePercentPath + '"></path>' : "")
    + (cashPath ? '<path class="chart-cash-line" d="' + cashPath + '"></path>' : "")
    + (futuresPath ? '<path class="chart-future-line" d="' + futuresPath + '"></path>' : "")
    + '<line class="chart-hover-guide" x1="' + left + '" y1="' + quantityTop + '" x2="' + left + '" y2="' + percentBottom + '" style="display:none"></line>'
    + '<line class="chart-hover-time-tick" x1="' + left + '" y1="' + percentBottom + '" x2="' + left + '" y2="' + (percentBottom + 6) + '" style="display:none"></line>'
    + '<text class="chart-hover-time-label" x="' + left + '" y="' + (percentBottom + 17) + '" text-anchor="middle" style="display:none"></text>'
    + makeNodes(cash, "Cash", "chart-cash-node")
    + makeNodes(futures, "Nearest future", "chart-future-node")
    + latestPercentLabel(cashPercentLast, "Cash", "chart-live-cash-percent", cashPercentLabelY)
    + latestPercentLabel(futurePercentLast, "Future", "chart-live-future-percent", futurePercentLabelY)
    + latestValueLabel(cashLast, "Cash", "chart-live-cash", cashLabelY)
    + latestValueLabel(futureLast, "Future", "chart-live-future", futureLabelY)
    + highestValueMarkup(cashHighPoint, "CASH", cashHighLabelY)
    + highestValueMarkup(futureHighPoint, "FUT", futureHighLabelY)
    + '</svg><div id="symbol-chart-tooltip" class="chart-hover-tooltip" role="tooltip" hidden></div>';
}

function nearestChartSeriesPoint(series, timestamp) {
  if (!series.length) return null;
  let low = 0;
  let high = series.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (Number(series[middle][0]) < timestamp) low = middle + 1;
    else high = middle;
  }
  if (low > 0 && Math.abs(Number(series[low - 1][0]) - timestamp) < Math.abs(Number(series[low][0]) - timestamp)) low -= 1;
  return series[low];
}

function showChartAreaTooltip(event) {
  const chart = byId("symbol-chart");
  let tooltip = byId("symbol-chart-tooltip");
  let svg = chart.querySelector(".net-chart");
  if (!tooltip || !svg || !event || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;

  const pointerMoved = !chartPointerPosition
    || event.clientX !== chartPointerPosition.clientX
    || event.clientY !== chartPointerPosition.clientY;
  if (chartHoverSelection && !pointerMoved) return;
  if (chartHoverSelection && pointerMoved) {
    chartHoverSelection = null;
    chartPointerPosition = null;
    drawSymbolChart();
    tooltip = byId("symbol-chart-tooltip");
    svg = chart.querySelector(".net-chart");
    if (!tooltip || !svg) return;
  }

  chartPointerPosition = { clientX: event.clientX, clientY: event.clientY, pointerType: event.pointerType || "mouse" };
  const minTime = Number(svg.dataset.chartMinTime);
  const maxTime = Number(svg.dataset.chartMaxTime);
  const plotLeft = Number(svg.dataset.chartPlotLeft);
  const plotRight = Number(svg.dataset.chartPlotRight);
  if (![minTime, maxTime, plotLeft, plotRight].every(Number.isFinite)) return;
  const transform = svg.getScreenCTM();
  if (!transform) return;
  const svgPointer = svg.createSVGPoint();
  svgPointer.x = event.clientX;
  svgPointer.y = event.clientY;
  const cursorX = svgPointer.matrixTransform(transform.inverse()).x;
  const boundedX = Math.max(plotLeft, Math.min(plotRight, cursorX));
  const fraction = plotRight === plotLeft ? 0 : (boundedX - plotLeft) / (plotRight - plotLeft);
  const pointerTime = minTime + fraction * (maxTime - minTime);
  const cash = activeChartHistory.cash || [];
  const futures = activeChartHistory.futures || [];
  const cashPrice = activeChartHistory.cashPrice || [];
  const futurePrice = activeChartHistory.futurePrice || [];
  const cashPercentChange = activeChartHistory.cashPercentChange || [];
  const futurePercentChange = activeChartHistory.futurePercentChange || [];
  const nearest = [
    nearestChartSeriesPoint(cash, pointerTime),
    nearestChartSeriesPoint(futures, pointerTime),
    nearestChartSeriesPoint(cashPrice, pointerTime),
    nearestChartSeriesPoint(futurePrice, pointerTime),
    nearestChartSeriesPoint(cashPercentChange, pointerTime),
    nearestChartSeriesPoint(futurePercentChange, pointerTime)
  ].filter(Boolean);
  const anchor = nearest.reduce(function (best, point) {
    return Math.abs(Number(point[0]) - pointerTime) < Math.abs(Number(best[0]) - pointerTime) ? point : best;
  }, nearest[0] || [pointerTime, 0]);
  const anchorTime = Number(anchor[0]);
  const anchorFraction = maxTime === minTime ? .5 : (anchorTime - minTime) / (maxTime - minTime);
  const guideX = plotLeft + anchorFraction * (plotRight - plotLeft);
  const hoverGuide = svg.querySelector(".chart-hover-guide");
  if (hoverGuide) {
    hoverGuide.setAttribute("x1", guideX.toFixed(1));
    hoverGuide.setAttribute("x2", guideX.toFixed(1));
    hoverGuide.style.display = "";
  }
  if (isEnhancedDashboard()) {
    const hoverTimeTick = svg.querySelector(".chart-hover-time-tick");
    if (hoverTimeTick) {
      hoverTimeTick.setAttribute("x1", guideX.toFixed(1));
      hoverTimeTick.setAttribute("x2", guideX.toFixed(1));
      hoverTimeTick.style.display = "";
    }
    const hoverTimeLabel = svg.querySelector(".chart-hover-time-label");
    if (hoverTimeLabel) {
      hoverTimeLabel.setAttribute("x", guideX.toFixed(1));
      hoverTimeLabel.setAttribute("text-anchor", guideX < plotLeft + 42 ? "start" : guideX > plotRight - 42 ? "end" : "middle");
      hoverTimeLabel.textContent = formatChartClock(anchorTime);
      hoverTimeLabel.style.display = "";
    }
    svg.querySelectorAll(".chart-base-time-label").forEach(function (label) {
      label.style.display = Math.abs(Number(label.dataset.chartX) - guideX) < 44 ? "none" : "";
    });
  }

  const cashPoint = nearestChartSeriesPoint(cash, anchorTime);
  const futurePoint = nearestChartSeriesPoint(futures, anchorTime);
  const cashPricePoint = nearestChartSeriesPoint(cashPrice, anchorTime);
  const futurePricePoint = nearestChartSeriesPoint(futurePrice, anchorTime);
  const cashPercentPoint = nearestChartSeriesPoint(cashPercentChange, anchorTime);
  const futurePercentPoint = nearestChartSeriesPoint(futurePercentChange, anchorTime);
  chartHoverSelection = { symbol: activeChartSymbol, time: anchorTime };
  if (isEnhancedDashboard()) {
    tooltip.textContent = "Cash net buy − sell: " + (cashPoint ? formatSignedQty(Number(cashPoint[1])) : "—")
      + "\nNearest future net buy − sell: " + (futurePoint ? formatSignedQty(Number(futurePoint[1])) : "—")
      + "\nCash LTP change: " + (cashPercentPoint ? formatPct(Number(cashPercentPoint[1])) : "—")
      + "\nFuture LTP change: " + (futurePercentPoint ? formatPct(Number(futurePercentPoint[1])) : "—");
  } else {
    tooltip.textContent = "Time: " + formatChartTimestamp(anchorTime) + " IST"
      + "\nCash net buy − sell: " + (cashPoint ? formatSignedQty(Number(cashPoint[1])) : "—")
      + " · LTP: " + (cashPricePoint ? formatPrice(Number(cashPricePoint[1])) : "—")
      + " (" + (cashPercentPoint ? formatPct(Number(cashPercentPoint[1])) : "—") + ")"
      + "\nNearest future net buy − sell: " + (futurePoint ? formatSignedQty(Number(futurePoint[1])) : "—")
      + " · LTP: " + (futurePricePoint ? formatPrice(Number(futurePricePoint[1])) : "—")
      + " (" + (futurePercentPoint ? formatPct(Number(futurePercentPoint[1])) : "—") + ")";
  }
  tooltip.hidden = false;
  const chartRect = chart.getBoundingClientRect();
  const left = event.clientX - chartRect.left + 14;
  let top = event.clientY - chartRect.top - tooltip.offsetHeight - 14;
  if (top < 8) top = event.clientY - chartRect.top + 14;
  tooltip.style.left = Math.round(Math.max(8, Math.min(left, chartRect.width - tooltip.offsetWidth - 8))) + "px";
  tooltip.style.top = Math.round(Math.max(8, Math.min(top, chartRect.height - tooltip.offsetHeight - 8))) + "px";
}

function hideChartPointTooltip() {
  chartPointerPosition = null;
  chartHoverSelection = null;
  const tooltip = byId("symbol-chart-tooltip");
  if (tooltip) tooltip.hidden = true;
  const hoverGuide = byId("symbol-chart").querySelector(".chart-hover-guide");
  if (hoverGuide) hoverGuide.style.display = "none";
  const svg = byId("symbol-chart").querySelector(".net-chart");
  if (svg) {
    const hoverTimeTick = svg.querySelector(".chart-hover-time-tick");
    const hoverTimeLabel = svg.querySelector(".chart-hover-time-label");
    if (hoverTimeTick) hoverTimeTick.style.display = "none";
    if (hoverTimeLabel) hoverTimeLabel.style.display = "none";
    svg.querySelectorAll(".chart-base-time-label").forEach(function (label) { label.style.display = ""; });
  }
}

function mergeChartHistory(serverHistory) {
  const sessionChanged = setChartDataSession(serverHistory.sessionDate, serverHistory.historyId);
  const local = sessionChanged ? emptyChartHistory(false) : activeChartHistory;
  const merged = emptyChartHistory(true);
  const seriesNames = ["cash", "futures", "cashPrice", "futurePrice", "cashPercentChange", "futurePercentChange"];
  for (const seriesName of seriesNames) {
    const pointsBySecond = new Map();
    for (const point of Array.isArray(serverHistory[seriesName]) ? serverHistory[seriesName] : []) {
      const time = Number(point[0]);
      const value = Number(point[1]);
      if (Number.isFinite(time) && Number.isFinite(value)) pointsBySecond.set(Math.floor(time / 1000), [time, value]);
    }
    for (const point of local[seriesName] || []) {
      const time = Number(point[0]);
      const value = Number(point[1]);
      if (Number.isFinite(time) && Number.isFinite(value)) pointsBySecond.set(Math.floor(time / 1000), [time, value]);
    }
    merged[seriesName] = Array.from(pointsBySecond.values()).sort(function (a, b) { return Number(a[0]) - Number(b[0]); });
  }
  activeChartHistory = merged;
  drawSymbolChart();
}

async function refreshSymbolChart() {
  if (!activeChartSymbol) return;
  const symbol = activeChartSymbol;
  try {
    const params = new URLSearchParams({ symbol: symbol });
    if (activeChartHistory.loaded) {
      const timestamps = (activeChartHistory.cash || []).concat(activeChartHistory.futures || []).map(function (point) { return Number(point[0]); });
      if (timestamps.length) params.set("since", String(Math.max(0, Math.max.apply(null, timestamps) - 1000)));
    }
    const response = await fetch("/api/chart?" + params.toString(), { cache: "no-store" });
    if (!response.ok) return;
    const history = await response.json();
    if (activeChartSymbol === symbol) mergeChartHistory(history);
  } catch {
    // The live stream will keep the chart current when a brief history refresh fails.
  }
}

function openSymbolChart(symbol) {
  hideChartPointTooltip();
  activeChartSymbol = String(symbol || "").trim().toUpperCase();
  activeChartHistory = emptyChartHistory(false);
  byId("symbol-chart-title").textContent = activeChartSymbol + " · net quantities + LTP";
  byId("symbol-chart-status").textContent = "Loading full chart history…";
  byId("symbol-chart-backdrop").hidden = false;
  refreshSymbolChart();
  if (chartPollTimer) clearInterval(chartPollTimer);
  chartPollTimer = window.setInterval(refreshSymbolChart, 5000);
}

function closeSymbolChart() {
  byId("symbol-chart-backdrop").hidden = true;
  activeChartSymbol = null;
  if (chartPollTimer) window.clearInterval(chartPollTimer);
  chartPollTimer = null;
  activeChartHistory = emptyChartHistory(false);
  hideChartPointTooltip();
}

function applyLiveQuoteUpdate(payload) {
  if (!currentSnapshot || !payload || !payload.item) return;
  const item = payload.item;
  const groups = currentSnapshot.groups || {};
  for (const name of ["green", "red", "white", "unavailable"]) {
    groups[name] = (groups[name] || []).filter(function (row) { return row.symbol !== item.symbol; });
  }
  if (!Array.isArray(groups[item.bucket])) groups[item.bucket] = [];
  groups[item.bucket].push(item);
  currentSnapshot.groups = groups;
  currentSnapshot.updatedAt = payload.updatedAt || currentSnapshot.updatedAt;
  if (payload.angelOne) currentSnapshot.sources.angelOne = payload.angelOne;
  if (currentSnapshot.nextFetchAt) currentSnapshot.nextFetchAt.angelOneLive = true;
  appendClientChartPoint(payload.historyPoint);
}

function flushLiveQuoteQueue() {
  liveQuoteFlushTimer = null;
  const updates = Array.from(liveQuoteQueue.values());
  liveQuoteQueue.clear();
  if (!currentSnapshot || !updates.length) return;
  updates.forEach(applyLiveQuoteUpdate);
  render(currentSnapshot);
}

function queueLiveQuoteUpdate(payload) {
  if (!payload || !payload.item) return;
  liveQuoteQueue.set(payload.item.symbol, payload);
  if (liveQuoteFlushTimer === null) liveQuoteFlushTimer = window.setTimeout(flushLiveQuoteQueue, 200);
}

function connectDashboardEvents() {
  if (dashboardEvents || !("EventSource" in window)) return;
  dashboardEvents = new EventSource("/api/events");
  dashboardEvents.addEventListener("snapshot", function (event) {
    try {
      const snapshot = JSON.parse(event.data);
      if (!snapshot.loading) {
        render(snapshot);
        if (activeChartSymbol) refreshSymbolChart();
      }
    } catch { /* Ignore malformed reconnect data and let the next snapshot repair the view. */ }
  });
  dashboardEvents.addEventListener("quote", function (event) {
    try { queueLiveQuoteUpdate(JSON.parse(event.data)); } catch { /* Ignore a malformed tick event. */ }
  });
}

function csvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return '"' + text.replace(/"/g, '""') + '"';
}

function exportCsv() {
  if (!currentSnapshot) return;
  const groups = currentSnapshot.groups || {};
  let rows = getAllRows(groups);
  const selectedConstituents = selectedIndexName && sectorConstituents[selectedIndexName];
  if (selectedConstituents && Array.isArray(selectedConstituents.symbols)) {
    const members = new Set(selectedConstituents.symbols.map(normalizeSymbol));
    rows = rows.filter(function (item) { return members.has(normalizeSymbol(item.symbol)); });
  }
  const headers = [
    "symbol", "group", "ltp", "day_percent_change", "future_ltp", "future_day_percent_change",
    "cash_buy_qty_5_levels", "cash_sell_qty_5_levels", "cash_net_qty",
    "future_contract", "future_expiry",
    "future_buy_qty_5_levels", "future_sell_qty_5_levels", "future_net_qty"
  ];
  const lines = [headers.map(csvCell).join(",")];
  for (const item of rows) {
    lines.push([
      item.symbol, item.bucket, item.price, item.percentChange, item.futurePrice, item.futurePercentChange,
      item.cash && item.cash.bidQty, item.cash && item.cash.askQty, item.cash && item.cash.netQty,
      item.futureContract, item.futureExpiry,
      item.futures && item.futures.bidQty, item.futures && item.futures.askQty, item.futures && item.futures.netQty
    ].map(csvCell).join(","));
  }
  const file = new Blob([lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = "nse-order-book-" + new Date().toISOString().replace(/[:.]/g, "-") + ".csv";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(link.href);
}

async function loadSnapshot(force) {
  const buttons = [byId("refresh-button"), byId("sector-refresh-button")];
  if (force && isEnhancedDashboard() && previouslyAuthenticated && awaitingFirstManualRefresh) {
    initialRefreshRequestPending = true;
  }
  if (force) {
    buttons.forEach(function (button) {
      button.disabled = true;
      button.textContent = button.id === "sector-refresh-button" ? "Refreshing…" : "Checking…";
    });
  }
  try {
    const response = await fetch(force ? "/api/refresh" : "/api/dashboard", {
      method: force ? "POST" : "GET",
      cache: "no-store"
    });
    if (!response.ok) throw new Error("Dashboard request failed.");
    const snapshot = await response.json();
    if (snapshot.loading) {
      window.setTimeout(function () { loadSnapshot(false); }, 1500);
      return;
    }
    if (isEnhancedDashboard() && previouslyAuthenticated && initialRefreshRequestPending) {
      initialRefreshRequestPending = false;
      setInitialRefreshPending(false);
    }
    render(snapshot);
    if (activeChartSymbol) refreshSymbolChart();
  } catch {
    if (force) initialRefreshRequestPending = false;
    const notice = byId("notice");
    notice.dataset.state = "error";
    notice.querySelector("span:last-child").textContent = "The dashboard server is unavailable. Try again after the service restarts.";
  } finally {
    if (force) {
      buttons.forEach(function (button) {
        button.disabled = false;
        button.textContent = button.id === "sector-refresh-button" ? "Refresh" : "Refresh now";
      });
    }
  }
}

byId("refresh-button").addEventListener("click", function () {
  loadSnapshot(true);
  if (isEnhancedDashboard()) checkSession(true);
});
const openingRangeLink = byId("opening-range-link");
const openingRangeDialog = byId("opening-range-dialog");
const openingRangeFrame = byId("opening-range-frame");
function closeOpeningRangeDialog() {
  if (openingRangeDialog && openingRangeDialog.open) openingRangeDialog.close();
  if (openingRangeFrame) openingRangeFrame.src = "about:blank";
}
if (openingRangeLink && openingRangeDialog && openingRangeFrame) {
  openingRangeLink.addEventListener("click", function (event) {
    if (!isEnhancedDashboard()) return;
    event.preventDefault();
    openingRangeDialog.showModal();
    openingRangeFrame.src = "/opening-range.html?embedded=local";
  });
  byId("opening-range-dialog-close").addEventListener("click", closeOpeningRangeDialog);
  openingRangeDialog.addEventListener("close", function () { openingRangeFrame.src = "about:blank"; });
  window.addEventListener("message", function (event) {
    if (event.origin !== window.location.origin || !event.data) return;
    if (event.data.type === "nse-opening-range-update" && isEnhancedDashboard()) {
      const openingRange = event.data.openingRange;
      if (!currentSnapshot || !openingRange || !Array.isArray(openingRange.records)) return;
      openingRangeFilterRequestId += 1;
      currentSnapshot = { ...currentSnapshot, openingRange: openingRange };
      render(currentSnapshot);
      return;
    }
    if (event.data.type === "nse-opening-range-close") closeOpeningRangeDialog();
  });
}
byId("export-button").addEventListener("click", exportCsv);
byId("symbol-search").addEventListener("input", function () {
  if (!isEnhancedDashboard()) {
    if (currentSnapshot) render(currentSnapshot);
    return;
  }
  const query = byId("symbol-search").value.trim();
  if (query.length < 2) {
    if (activeSymbolFilterGroup === "global") closeSymbolFilterPopover();
    return;
  }
  if (activeSymbolFilterGroup !== "global" || byId("symbol-filter-popover").hidden) {
    openSymbolFilterPopover("global");
  } else {
    renderSymbolFilterOptions();
    positionSymbolFilterPopover();
  }
});
byId("symbol-search").addEventListener("focus", function () {
  if (isEnhancedDashboard() && byId("symbol-search").value.trim().length >= 2) openSymbolFilterPopover("global");
});
byId("price-min").addEventListener("input", function () { if (currentSnapshot) render(currentSnapshot); });
byId("price-max").addEventListener("input", function () { if (currentSnapshot) render(currentSnapshot); });
byId("cash-change-percent").addEventListener("input", function () { if (currentSnapshot) render(currentSnapshot); });
byId("group-filter").addEventListener("change", function () { if (currentSnapshot) render(currentSnapshot); });
for (const id of ["price-relation-filter", "opening-range-filter", "change-filter", "cash-change-filter", "cash-filter", "future-filter"]) {
  byId(id).addEventListener("change", function () { if (currentSnapshot) render(currentSnapshot); });
}
byId("opening-range-filter").addEventListener("change", refreshOpeningRangeForFilter);
document.querySelectorAll(".sort-header").forEach(function (button) {
  button.addEventListener("click", function () {
    const bucket = button.closest(".bucket").dataset.bucket;
    setTableSort(bucket, button.dataset.sort);
  });
});
document.querySelectorAll(".mobile-sort-button").forEach(function (button) {
  button.addEventListener("click", function () {
    const bucket = button.closest(".bucket").dataset.bucket;
    setTableSort(bucket, button.dataset.mobileSort);
  });
});
document.querySelectorAll(".bucket-sort").forEach(function (select) {
  select.addEventListener("change", function () {
    const bucket = select.dataset.bucketSort;
    tableSorts[bucket] = { key: select.value, ascending: select.value === "symbol" };
    if (currentSnapshot) render(currentSnapshot);
    else updateSortHeaders();
  });
});
document.querySelectorAll(".mobile-group-button").forEach(function (button) {
  button.addEventListener("click", function () {
    jumpToMobileGroup(button.dataset.groupTarget);
  });
});
window.addEventListener("scroll", function () {
  if (mobileGroupScrollFrame !== null) return;
  mobileGroupScrollFrame = window.requestAnimationFrame(function () {
    mobileGroupScrollFrame = null;
    updateActiveMobileGroup();
  });
}, { passive: true });
window.addEventListener("resize", updateActiveMobileGroup);
byId("index-search").addEventListener("input", function () { saveDashboardViewState(); if (currentSnapshot) renderIndices(currentSnapshot.indices); });
byId("index-sort").addEventListener("change", function () { saveDashboardViewState(); if (currentSnapshot) renderIndices(currentSnapshot.indices); });
byId("sector-grid").addEventListener("click", function (event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const detailButton = target.closest(".index-detail-trigger");
  if (detailButton) {
    const item = currentSnapshot && Array.isArray(currentSnapshot.indices)
      ? currentSnapshot.indices.find(function (candidate) { return candidate.name === detailButton.dataset.index; })
      : null;
    if (item) showIndexDetails(item);
    return;
  }
  const tile = target.closest(".index-tile");
  if (!tile || !tile.dataset.index) return;
  const selectedName = tile.dataset.index;
  const selecting = selectedIndexName !== selectedName;
  selectedIndexName = selecting ? selectedName : null;
  const membersAvailable = Array.isArray(sectorConstituents[selectedName] && sectorConstituents[selectedName].symbols);
  if (selecting && !membersAvailable) {
    constituentStatus = "Loading " + selectedName + " constituents; the tables will filter automatically.";
  }
  saveDashboardViewState();
  if (currentSnapshot) render(currentSnapshot);
  byId("book-heading").scrollIntoView({ behavior: "smooth", block: "start" });
  if (selecting && !membersAvailable) {
    loadBundledConstituents().then(function () {
      if (selectedIndexName !== selectedName) return;
      if (Array.isArray(sectorConstituents[selectedName] && sectorConstituents[selectedName].symbols)) return;
      constituentStatus = "The " + selectedName + " constituent list could not be loaded yet; the selected filter will apply once it becomes available.";
      if (currentSnapshot) render(currentSnapshot);
      refreshConstituents();
    });
  }
});
byId("clear-all-button").addEventListener("click", function () {
  selectedIndexName = null;
  for (const group of TABLE_GROUPS) tableSymbolSelections[group].clear();
  globalSymbolSelections.clear();
  byId("index-search").value = "";
  byId("index-sort").value = "change_desc";
  byId("symbol-search").value = "";
  byId("price-min").value = "";
  byId("price-max").value = "";
  byId("cash-change-percent").value = "";
  byId("price-relation-filter").value = "all";
  byId("cash-change-filter").value = "all";
  byId("opening-range-filter").value = "all";
  byId("group-filter").value = "all";
  byId("change-filter").value = "all";
  byId("cash-filter").value = "all";
  byId("future-filter").value = "all";
  for (const key of ["green", "red", "white"]) tableSorts[key] = { key: "symbol", ascending: true };
  closeIndexDetails();
  if (currentSnapshot) render(currentSnapshot);
  saveDashboardViewState();
  window.scrollTo({ top: 0, behavior: "smooth" });
});
for (const id of DASHBOARD_VIEW_CONTROL_IDS) {
  byId(id).addEventListener("input", saveDashboardViewState);
  byId(id).addEventListener("change", saveDashboardViewState);
}
byId("sector-refresh-button").addEventListener("click", function () { loadSnapshot(true); });
document.querySelector(".bucket-grid").addEventListener("click", function (event) {
  const filterTrigger = event.target.closest(".symbol-filter-trigger");
  if (filterTrigger) {
    toggleSymbolFilterPopover(filterTrigger.dataset.symbolFilterToggle);
    return;
  }
  const button = event.target.closest(".symbol-chart-trigger");
  if (button) openSymbolChart(button.dataset.symbol);
});

byId("symbol-filter-search").addEventListener("input", function () {
  if (!activeSymbolFilterGroup) return;
  symbolFilterQueries[activeSymbolFilterGroup] = byId("symbol-filter-search").value;
  renderSymbolFilterOptions();
  positionSymbolFilterPopover();
});
byId("symbol-filter-options").addEventListener("change", function (event) {
  const checkbox = event.target.closest("[data-symbol-filter-option]");
  if (!checkbox || !activeSymbolFilterGroup) return;
  const group = activeSymbolFilterGroup;
  const symbol = normalizeSymbol(checkbox.dataset.symbolFilterOption);
  const selected = group === "global" ? globalSymbolSelections : tableSymbolSelections[group];
  if (checkbox.checked) selected.add(symbol);
  else selected.delete(symbol);
  saveDashboardViewState();
  if (currentSnapshot) render(currentSnapshot);
  else renderSymbolFilterOptions();
});
byId("symbol-filter-clear").addEventListener("click", function () {
  if (!activeSymbolFilterGroup) return;
  const selected = activeSymbolFilterGroup === "global"
    ? globalSymbolSelections
    : tableSymbolSelections[activeSymbolFilterGroup];
  selected.clear();
  saveDashboardViewState();
  if (currentSnapshot) render(currentSnapshot);
  else renderSymbolFilterOptions();
});
byId("symbol-filter-close").addEventListener("click", closeSymbolFilterPopover);
document.addEventListener("pointerdown", function (event) {
  if (!activeSymbolFilterGroup) return;
  if (event.target.closest("#symbol-filter-popover, .symbol-filter-trigger")) return;
  if (activeSymbolFilterGroup === "global" && event.target.closest("#symbol-search")) return;
  closeSymbolFilterPopover();
});
window.addEventListener("resize", positionSymbolFilterPopover);
document.addEventListener("scroll", positionSymbolFilterPopover, true);

byId("symbol-chart-close").addEventListener("click", closeSymbolChart);
byId("symbol-chart").addEventListener("pointerenter", showChartAreaTooltip);
byId("symbol-chart").addEventListener("pointermove", showChartAreaTooltip);
byId("symbol-chart").addEventListener("pointerdown", showChartAreaTooltip);
byId("symbol-chart").addEventListener("pointerleave", function () { hideChartPointTooltip(); drawSymbolChart(); });
byId("symbol-chart-backdrop").addEventListener("click", function (event) {
  if (event.target === byId("symbol-chart-backdrop")) closeSymbolChart();
});
byId("index-detail-close").addEventListener("click", closeIndexDetails);
byId("index-detail-backdrop").addEventListener("click", function (event) {
  if (event.target === byId("index-detail-backdrop")) closeIndexDetails();
});
document.addEventListener("keydown", function (event) {
  if (event.key !== "Escape") return;
  if (activeSymbolFilterGroup) closeSymbolFilterPopover();
  else if (!byId("symbol-chart-backdrop").hidden) closeSymbolChart();
  else if (!byId("index-detail-backdrop").hidden) closeIndexDetails();
});

async function loadLoginDefaults() {
  try {
    const response = await fetch("/api/login-info", { cache: "no-store" });
    if (!response.ok) return;
    const info = await response.json();
    const missingNetworkValue = !info.localIP || !info.publicIP || !info.macAddress;
    const networkSummary = byId("network-settings").querySelector("summary");
    if (info.hosted && networkSummary) networkSummary.textContent = "Render server network details";
    for (const [key, value] of Object.entries({ localIP: info.localIP, publicIP: info.publicIP, macAddress: info.macAddress })) {
      const input = byId("login-form").elements.namedItem(key);
      if (input && (info.hosted ? Boolean(value) : !input.value)) input.value = value || "";
    }
    if (missingNetworkValue) {
      byId("network-settings").open = true;
      const error = byId("login-error");
      error.textContent = "Network details could not all be detected. Fill the highlighted section before signing in.";
      error.hidden = false;
    }
  } catch {}
}

function setSessionUi(authenticated) {
  if (isEnhancedDashboard()) {
    if (!authenticated) {
      awaitingFirstManualRefresh = false;
      initialRefreshRequestPending = false;
      saveFirstRefreshState(null);
    } else if (!previouslyAuthenticated && !awaitingFirstManualRefresh) {
      let savedState = null;
      try { savedState = window.sessionStorage.getItem(LOCAL_FIRST_REFRESH_PENDING_KEY); } catch {}
      if (savedState === "pending") awaitingFirstManualRefresh = true;
      else if (savedState !== "complete") {
        const hasCompletedRefresh = Boolean(currentSnapshot && currentSnapshot.updatedAt);
        if (!hasCompletedRefresh) setInitialRefreshPending(true);
      }
    }
  }
  if (!authenticated && previouslyAuthenticated) {
    chartDataSessionDate = null;
    chartDataHistoryId = null;
    closeSymbolChart();
  }
  byId("sign-in-button").hidden = authenticated;
  byId("sign-out-button").hidden = !authenticated;
  if (authenticated) byId("login-backdrop").hidden = true;
  if (isEnhancedDashboard()) {
    try {
      if (authenticated) window.sessionStorage.setItem("nse-dashboard-local-angel-session", "active");
      else window.sessionStorage.removeItem("nse-dashboard-local-angel-session");
    } catch {}
  }
  previouslyAuthenticated = authenticated;
  applyInitialRefreshPrompt();
  if (authenticated && awaitingFirstManualRefresh) {
    updateCountdown(currentSnapshot && currentSnapshot.nextFetchAt,
      currentSnapshot && currentSnapshot.refreshSeconds,
      currentSnapshot && currentSnapshot.nseRefreshSeconds);
  }
}

function isEnhancedDashboard() {
  const hostname = window.location.hostname.toLowerCase();
  return ["localhost", "127.0.0.1"].includes(hostname) || hostname.endsWith(".onrender.com");
}

function showSessionCheckError(message) {
  byId("login-backdrop").hidden = false;
  byId("login-error").textContent = message;
  byId("login-error").hidden = false;
  loadLoginDefaults();
}

async function checkSession(showLogin) {
  if (sessionCheckInFlight || sessionChangeInFlight) return;
  sessionCheckInFlight = true;
  const requestRevision = sessionRevision;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeout = controller ? window.setTimeout(function () { controller.abort(); }, 8000) : null;
  try {
    const options = { cache: "no-store" };
    if (controller) options.signal = controller.signal;
    const response = await fetch("/api/session", options);
    if (response.status === 401) {
      if (isEnhancedDashboard()) {
        if (showLogin && !previouslyAuthenticated && !sessionChangeInFlight) {
          showSessionCheckError("The dashboard could not verify the Angel One sign-in session (HTTP 401). You can still try signing in below.");
        }
      } else {
        window.location.replace("/");
      }
      return;
    }
    if (!response.ok) {
      if (isEnhancedDashboard() && showLogin && !previouslyAuthenticated && !sessionChangeInFlight) {
        const result = await response.json().catch(function () { return null; });
        const detail = result && result.error ? " " + result.error : "";
        showSessionCheckError("Could not check Angel One sign-in status (HTTP " + response.status + ")." + detail);
      }
      return;
    }
    const status = await response.json();
    // A phone can have a slow session request still in flight when sign-in finishes.
    // Never let that older response undo the newer sign-in state.
    if (requestRevision !== sessionRevision || sessionChangeInFlight) return;
    const wasAuthenticated = previouslyAuthenticated;
    setSessionUi(Boolean(status.authenticated));
    if (!status.authenticated && (showLogin || wasAuthenticated)) {
      byId("login-backdrop").hidden = false;
      if (isEnhancedDashboard() && status.serverSessionActive === false) {
        byId("login-error").textContent = "The dashboard server has no active Angel One session. A page switch does not end it; the server may have restarted or Angel One may have expired the session.";
        byId("login-error").hidden = false;
      }
      loadLoginDefaults();
    }
  } catch {
    if (showLogin && !previouslyAuthenticated && !sessionChangeInFlight) {
      showSessionCheckError("Could not check Angel One sign-in status. Check your connection, then try signing in.");
    }
  } finally {
    if (timeout) window.clearTimeout(timeout);
    sessionCheckInFlight = false;
  }
}

byId("login-form").addEventListener("submit", async function (event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = byId("login-submit");
  const error = byId("login-error");
  const values = Object.fromEntries(new FormData(form).entries());
  sessionRevision += 1;
  sessionChangeInFlight = true;
  button.disabled = true;
  button.textContent = "Signing in…";
  error.hidden = true;
  try {
    const response = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(values),
      cache: "no-store"
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Sign-in failed.");
    form.reset();
    byId("angel-api-key").dataset.visible = "false";
    byId("api-key-visibility").textContent = "Show";
    byId("api-key-visibility").setAttribute("aria-label", "Show API key");
    byId("api-key-visibility").setAttribute("aria-pressed", "false");
    setInitialRefreshPending(true);
    setSessionUi(true);
    byId("notice").dataset.state = "live";
    byId("notice").querySelector("span:last-child").textContent = result.message || "Signed in. Loading market data…";
    loadSnapshot(false);
  } catch (failure) {
    error.textContent = failure.message || "Sign-in failed. Check your details and try again.";
    error.hidden = false;
  } finally {
    sessionChangeInFlight = false;
    button.disabled = false;
    button.textContent = "Sign in";
    checkSession(false);
  }
});

byId("api-key-visibility").addEventListener("click", function () {
  const input = byId("angel-api-key");
  const button = byId("api-key-visibility");
  const visible = input.dataset.visible !== "true";
  input.dataset.visible = String(visible);
  button.textContent = visible ? "Hide" : "Show";
  button.setAttribute("aria-label", visible ? "Hide API key" : "Show API key");
  button.setAttribute("aria-pressed", String(visible));
});

byId("sign-in-button").addEventListener("click", function () {
  byId("login-error").hidden = true;
  byId("login-backdrop").hidden = false;
  loadLoginDefaults();
});
byId("continue-without-login").addEventListener("click", function () { byId("login-backdrop").hidden = true; });
byId("reset-all-sessions").addEventListener("click", async function () {
  if (!window.confirm("This signs Angel One out on every browser using this dashboard and clears the order-book tables. Continue?")) return;
  const button = byId("reset-all-sessions");
  const signInButton = byId("login-submit");
  const error = byId("login-error");
  sessionRevision += 1;
  sessionChangeInFlight = true;
  button.disabled = true;
  signInButton.disabled = true;
  button.textContent = "Resetting all sessions…";
  error.hidden = true;
  try {
    const response = await fetch("/api/logout-all", { method: "POST", cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not reset the shared Angel One session.");
    setSessionUi(false);
    clearDashboardSnapshot();
    currentSnapshot = null;
    renderBeforeConnection();
    error.textContent = result.message || "Angel One was signed out on this dashboard. Sign in again.";
    error.hidden = false;
    loadSnapshot(false);
  } catch (failure) {
    error.textContent = failure.message || "Could not reset the shared Angel One session.";
    error.hidden = false;
  } finally {
    sessionChangeInFlight = false;
    button.disabled = false;
    signInButton.disabled = false;
    button.textContent = "Reset Angel One sign-in on all browsers";
    checkSession(false);
  }
});
byId("sign-out-button").addEventListener("click", async function () {
  const button = byId("sign-out-button");
  sessionRevision += 1;
  sessionChangeInFlight = true;
  button.disabled = true;
  try {
    await fetch("/api/logout", { method: "POST", cache: "no-store" });
    setSessionUi(false);
    clearDashboardSnapshot();
    currentSnapshot = null;
    renderBeforeConnection();
    byId("login-backdrop").hidden = false;
    byId("login-error").hidden = true;
    loadLoginDefaults();
    loadSnapshot(false);
  } finally {
    sessionChangeInFlight = false;
    button.disabled = false;
    checkSession(false);
  }
});

if (isEnhancedDashboard()) {
  try { awaitingFirstManualRefresh = window.sessionStorage.getItem(LOCAL_FIRST_REFRESH_PENDING_KEY) === "pending"; } catch {}
}
restoreDashboardViewState();
renderBeforeConnection();
restoreDashboardSnapshot();
updateActiveMobileGroup();
if (isEnhancedDashboard()) {
  let hasSessionHint = false;
  try { hasSessionHint = window.sessionStorage.getItem("nse-dashboard-local-angel-session") === "active"; } catch {}
  if (!hasSessionHint) {
    byId("sign-in-button").hidden = false;
  }
}
loadBundledConstituents().finally(function () {
  loadSnapshot(false);
});
window.addEventListener("pagehide", function () {
  saveDashboardViewState();
  saveDashboardSnapshotNow(currentSnapshot);
});
checkSession(true);
connectDashboardEvents();
pollTimer = window.setInterval(function () { loadSnapshot(false); }, 10000);
window.setInterval(function () { checkSession(false); }, 10000);
window.setInterval(function () {
  if (currentSnapshot) updateCountdown(currentSnapshot.nextFetchAt, currentSnapshot.refreshSeconds, currentSnapshot.nseRefreshSeconds);
  else if (previouslyAuthenticated) updateCountdown(null);
}, 1000);
window.setInterval(refreshConstituents, 60 * 60 * 1000);
window.nseDashboardAppReady = true;

