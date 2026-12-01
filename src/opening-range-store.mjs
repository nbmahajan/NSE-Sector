import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const IST_OFFSET_MS = 330 * 60 * 1000;
const SCHEMA_VERSION = 2;

function indiaDate(timestamp) {
  const date = new Date(timestamp + IST_OFFSET_MS);
  return date.getUTCFullYear() + "-" + String(date.getUTCMonth() + 1).padStart(2, "0") + "-" + String(date.getUTCDate()).padStart(2, "0");
}

function normalizeSymbols(values) {
  return Array.from(new Set((Array.isArray(values) ? values : []).map(function (value) {
    return String(value || "").trim().toUpperCase();
  }).filter(Boolean))).sort(function (left, right) { return left.localeCompare(right); });
}

function iso(timestamp) {
  return new Date(timestamp).toISOString();
}

function emptyState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    date: null,
    status: "not_started",
    source: "angelone_historical_candles",
    startedAt: null,
    completedAt: null,
    updatedAt: null,
    expectedSymbols: [],
    completedSymbols: [],
    records: {},
    errors: {}
  };
}

export function createOpeningRangeStore(projectRoot) {
  const configuredPath = String(process.env.OPENING_RANGE_FILE || "").trim();
  const filePath = configuredPath
    ? (path.isAbsolute(configuredPath) ? configuredPath : path.resolve(projectRoot, configuredPath))
    : path.join(projectRoot, "data", "opening-range-latest.json");
  const isRender = String(process.env.RENDER || "").toLowerCase() === "true";
  const storageMode = isRender ? (configuredPath ? "render_path_configured" : "render_ephemeral") : "local_file";

  let state = emptyState();
  let storageError = null;
  let historyError = null;
  let scheduledDate = null;
  let saveTimer = null;
  let writeQueue = Promise.resolve();

  const ready = (async function () {
    try {
      const parsed = JSON.parse((await readFile(filePath, "utf8")).replace(/^\uFEFF/, ""));
      if (parsed && parsed.schemaVersion === SCHEMA_VERSION && /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.date || ""))
        && parsed.records && typeof parsed.records === "object" && !Array.isArray(parsed.records)) {
        state = {
          ...emptyState(),
          date: parsed.date,
          status: ["collecting", "partial", "complete"].includes(parsed.status) ? parsed.status : "partial",
          source: "angelone_historical_candles",
          startedAt: parsed.startedAt || null,
          completedAt: parsed.completedAt || null,
          updatedAt: parsed.updatedAt || null,
          expectedSymbols: normalizeSymbols(parsed.expectedSymbols),
          completedSymbols: normalizeSymbols(parsed.completedSymbols),
          records: parsed.records,
          errors: parsed.errors && typeof parsed.errors === "object" && !Array.isArray(parsed.errors) ? parsed.errors : {}
        };
        if (state.status === "collecting") {
          state.status = "partial";
          historyError = "The previous history load stopped before finishing. Sign in and use Refresh to resume.";
          state.updatedAt = iso(Date.now());
          scheduleSave();
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT") storageError = "The saved opening-range file could not be read.";
    }
  })();

  function enqueueSave() {
    const document = JSON.stringify(state, null, 2);
    const task = writeQueue.then(async function () {
      await mkdir(path.dirname(filePath), { recursive: true });
      const temporaryPath = filePath + "." + process.pid + ".tmp";
      await writeFile(temporaryPath, document, "utf8");
      await rename(temporaryPath, filePath);
      storageError = null;
    });
    writeQueue = task.catch(function () {
      storageError = "Opening-range values could not be saved. Check the configured data folder.";
    });
    return task;
  }

  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      saveTimer = null;
      enqueueSave().catch(function () {});
    }, 400);
    if (saveTimer && typeof saveTimer.unref === "function") saveTimer.unref();
  }

  async function beginHistory(date, symbols) {
    await ready;
    const expectedSymbols = normalizeSymbols(symbols);
    if (state.date !== date || state.source !== "angelone_historical_candles") {
      state = {
        ...emptyState(),
        date: date,
        status: "collecting",
        startedAt: iso(Date.now()),
        updatedAt: iso(Date.now()),
        expectedSymbols: expectedSymbols
      };
    } else {
      const completedSet = new Set(state.completedSymbols);
      const retainedSymbols = new Set(expectedSymbols.filter(function (symbol) { return completedSet.has(symbol); }));
      state.expectedSymbols = expectedSymbols;
      state.completedSymbols = Array.from(retainedSymbols).sort();
      state.records = Object.fromEntries(Object.entries(state.records).filter(function ([symbol]) { return retainedSymbols.has(symbol); }));
      state.errors = Object.fromEntries(Object.entries(state.errors).filter(function ([symbol]) { return expectedSymbols.includes(symbol); }));
      if (state.status !== "complete") state.status = "collecting";
      state.updatedAt = iso(Date.now());
    }
    scheduledDate = null;
    historyError = null;
    const allSymbolsCompleted = state.expectedSymbols.every(function (symbol) { return state.completedSymbols.includes(symbol); });
    if (allSymbolsCompleted) {
      state.status = "complete";
      state.completedAt = state.completedAt || iso(Date.now());
    } else {
      state.status = "collecting";
      state.completedAt = null;
    }
    scheduleSave();
    return {
      complete: state.status === "complete",
      pendingSymbols: state.expectedSymbols.filter(function (symbol) { return !state.completedSymbols.includes(symbol); })
    };
  }

  async function recordHistoryResult(symbolValue, result) {
    await ready;
    const symbol = String(symbolValue || "").trim().toUpperCase();
    if (!symbol || !state.expectedSymbols.includes(symbol)) return;
    const captured = Boolean(result && result.captured
      && Number.isFinite(Number(result.high)) && Number.isFinite(Number(result.low)));
    state.records[symbol] = captured
      ? {
        symbol: symbol,
        high: Number(result.high),
        low: Number(result.low),
        highAt: result.highAt || null,
        lowAt: result.lowAt || null,
        captured: true,
        source: "angelone_historical_candles"
      }
      : { symbol: symbol, high: null, low: null, highAt: null, lowAt: null, captured: false, reason: String(result && result.reason || "No opening-window candles returned.") };
    if (!state.completedSymbols.includes(symbol)) state.completedSymbols.push(symbol);
    state.completedSymbols.sort();
    delete state.errors[symbol];
    state.updatedAt = iso(Date.now());
    scheduleSave();
  }

  async function recordHistoryError(symbolValue, message) {
    await ready;
    const symbol = String(symbolValue || "").trim().toUpperCase();
    if (!symbol || !state.expectedSymbols.includes(symbol)) return;
    state.errors[symbol] = String(message || "Historical request failed.").slice(0, 180);
    state.updatedAt = iso(Date.now());
    scheduleSave();
  }

  async function finishHistory(date) {
    await ready;
    if (state.date !== date) return;
    const pending = state.expectedSymbols.filter(function (symbol) { return !state.completedSymbols.includes(symbol); });
    state.status = pending.length ? "partial" : "complete";
    if (!pending.length) state.completedAt = iso(Date.now());
    state.updatedAt = iso(Date.now());
    scheduleSave();
  }

  async function setScheduledDate(date) {
    await ready;
    scheduledDate = date || null;
  }

  async function setHistoryError(message) {
    await ready;
    historyError = String(message || "").slice(0, 220) || null;
  }

  async function snapshot(symbols) {
    await ready;
    const knownSymbols = normalizeSymbols([
      ...(Array.isArray(symbols) ? symbols : []),
      ...state.expectedSymbols,
      ...Object.keys(state.records),
      ...Object.keys(state.errors)
    ]);
    const today = indiaDate(Date.now());
    const records = knownSymbols.map(function (symbol) {
      const record = state.records[symbol];
      return record
        ? { ...record, error: state.errors[symbol] || null }
        : { symbol: symbol, high: null, low: null, highAt: null, lowAt: null, captured: false, error: state.errors[symbol] || null };
    });
    const completedCount = state.completedSymbols.length;
    return {
      date: state.date,
      today: today,
      scheduledDate: scheduledDate,
      status: state.date ? state.status : "not_started",
      source: state.source,
      startedAt: state.startedAt,
      completedAt: state.completedAt,
      updatedAt: state.updatedAt,
      expectedCount: state.expectedSymbols.length,
      completedCount: completedCount,
      pendingCount: Math.max(0, state.expectedSymbols.length - completedCount),
      currentDayComplete: state.date === today && state.status === "complete",
      historyError: historyError,
      records: records,
      storage: {
        mode: storageMode,
        error: storageError,
        message: storageMode === "render_ephemeral"
          ? "Render storage is temporary. Set OPENING_RANGE_FILE to a path on an attached persistent disk to keep values through restarts and deploys."
          : storageMode === "render_path_configured"
            ? "A Render file path is configured. It must be under the service's attached persistent disk mount."
            : "Saved in this local project folder."
      }
    };
  }

  async function flush() {
    await ready;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    await enqueueSave();
    await writeQueue;
  }

  return {
    ready: ready,
    beginHistory: beginHistory,
    recordHistoryResult: recordHistoryResult,
    recordHistoryError: recordHistoryError,
    finishHistory: finishHistory,
    setScheduledDate: setScheduledDate,
    setHistoryError: setHistoryError,
    snapshot: snapshot,
    flush: flush
  };
}
