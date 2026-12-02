import { readFile } from "node:fs/promises";
import path from "node:path";
import { demoIndices, demoQuotes } from "./providers/demo.mjs";
import { loadAngelOneQuotes, loadAngelOneOpeningRangeHistory, resolveAngelOneInstruments } from "./providers/angel-one.mjs";
import { createAngelOneStream } from "./providers/angel-stream.mjs";
import { loadNseIndices, loadNseTradingHolidays } from "./providers/nse-index.mjs";
import { createOpeningRangeStore } from "./opening-range-store.mjs";

const NSE_REFRESH_MS = 300000;
const ANGEL_REFRESH_MS = 10000;
const IST_OFFSET_MS = 330 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MARKET_OPEN_MINUTE = 9 * 60;
const NSE_INDEX_CLOSE_MINUTE = 15 * 60 + 30;
const ANGEL_STOCK_FUTURE_CLOSE_MINUTE = 15 * 60 + 45;
const HOLIDAY_RETRY_MS = 5 * MINUTE_MS;
const CHART_HISTORY_MAX_POINTS = (ANGEL_STOCK_FUTURE_CLOSE_MINUTE - MARKET_OPEN_MINUTE) * 60;
const CHART_HISTORY_CHUNK_SIZE = 900;

function istDateParts(timestamp) {
  const date = new Date(timestamp + IST_OFFSET_MS);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth(),
    day: date.getUTCDate(),
    weekday: date.getUTCDay(),
    minute: date.getUTCHours() * 60 + date.getUTCMinutes()
  };
}

function dateKey(date) {
  return date.getUTCFullYear() + "-" + String(date.getUTCMonth() + 1).padStart(2, "0") + "-" + String(date.getUTCDate()).padStart(2, "0");
}

function indiaDateString(timestamp) {
  const parts = istDateParts(timestamp);
  return parts.year + "-" + String(parts.month + 1).padStart(2, "0") + "-" + String(parts.day).padStart(2, "0");
}

function shiftDate(date, days) {
  const value = new Date(date + "T00:00:00Z");
  value.setUTCDate(value.getUTCDate() + days);
  return dateKey(value);
}

function openingRangeReadyAt(date) {
  return Date.parse(date + "T09:22:00+05:30");
}

function openingRangeClearAt(date) {
  return Date.parse(date + "T09:00:00+05:30");
}

function getMarketWindow(timestamp, closeMinute, holidays) {
  const parts = istDateParts(timestamp);
  const todayStartUtc = Date.UTC(parts.year, parts.month, parts.day);
  const todayKey = dateKey(new Date(todayStartUtc));
  const isWeekday = parts.weekday >= 1 && parts.weekday <= 5;
  const isHoliday = Boolean(holidays && holidays.has(todayKey));
  const clockOpen = isWeekday && parts.minute >= MARKET_OPEN_MINUTE && parts.minute < closeMinute;
  const isOpen = clockOpen && !isHoliday;
  const closeAt = todayStartUtc + closeMinute * MINUTE_MS - IST_OFFSET_MS;
  let nextOpenAt = null;

  for (let offset = 0; offset <= 370; offset += 1) {
    const candidateDate = new Date(todayStartUtc + offset * DAY_MS);
    const candidateWeekday = candidateDate.getUTCDay();
    const candidateKey = dateKey(candidateDate);
    if (candidateWeekday < 1 || candidateWeekday > 5 || (holidays && holidays.has(candidateKey))) continue;
    const candidateOpenAt = Date.UTC(
      candidateDate.getUTCFullYear(), candidateDate.getUTCMonth(), candidateDate.getUTCDate(),
      Math.floor(MARKET_OPEN_MINUTE / 60), MARKET_OPEN_MINUTE % 60
    ) - IST_OFFSET_MS;
    if (candidateOpenAt > timestamp) {
      nextOpenAt = candidateOpenAt;
      break;
    }
  }

  return { year: parts.year, clockOpen: clockOpen, isOpen: isOpen, closeAt: closeAt, nextOpenAt: nextOpenAt };
}

function nextFetchTime(lastAttemptAt, intervalMs, marketWindow, now) {
  if (!marketWindow.isOpen) return new Date(marketWindow.nextOpenAt || now + DAY_MS).toISOString();
  const dueAt = lastAttemptAt ? Math.max(now, lastAttemptAt + intervalMs) : now;
  return new Date(dueAt < marketWindow.closeAt ? dueAt : (marketWindow.nextOpenAt || now + DAY_MS)).toISOString();
}

function classify(quote) {
  if (!quote.cash || !quote.futures
      || !Number.isFinite(quote.cash.netQty)
      || !Number.isFinite(quote.futures.netQty)) {
    return "unavailable";
  }
  if (quote.cash.netQty > 0 && quote.futures.netQty > 0) return "green";
  if (quote.cash.netQty < 0 && quote.futures.netQty < 0) return "red";
  return "white";
}

function sourceResult(ok, state, message, sourceTime) {
  return { ok: ok, state: state, message: message, sourceTime: sourceTime || null };
}

export function createDataService(projectRoot, angelSession) {
  let currentSnapshot = null;
  let refreshPromise = null;
  let angelStream = null;
  let chartHistory = new Map();
  let chartHistoryDate = null;
  let chartHistoryVersion = 0;
  const chartHistoryInstance = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  const openingRangeStore = createOpeningRangeStore(projectRoot);
  let openingRangeHistoryPromise = null;
  let openingRangeHistoryGeneration = null;
  let openingRangeHistoryEpoch = 0;
  let openingRangeHistoryActiveEpoch = null;
  let openingRangeHistoryTimer = null;
  let openingRangeHistoryTimerDate = null;
  let openingRangeHistoryTimerAt = null;
  let openingRangeHistoryTimerClears = false;
  let openingRangeHistoryRetryTimer = null;
  let openingRangeHistoryRetryAttempt = 0;
  let openingRangeAutoAttemptDate = null;
  let lastTrackedSymbols = [];
  const updateListeners = new Set();
  let forceRefreshQueued = false;
  let forceRefreshQueuedOutsideMarketHours = false;
  let forceRefreshQueuedContext = null;
  let lastNseAttemptAt = 0;
  let lastAngelAttemptAt = 0;
  let lastCompletedRefreshAt = null;
  let angelGeneration = 0;
  let nseCache = {
    indices: [],
    sourceTime: null,
    status: sourceResult(false, "offline", "Waiting for NSE source setup", null)
  };
  let angelCache = {
    quotes: [],
    symbols: [],
    missingInstruments: [],
    failedBatchCount: 0,
    sourceTime: null,
    refreshedAt: null,
    status: sourceResult(false, "offline", "Waiting for Angel One setup", null)
  };
  let holidayCalendar = null;
  let holidayCalendarYear = null;
  let holidayCalendarLoadedAt = 0;
  let holidayCalendarRetryAt = 0;
  let holidayCalendarError = null;

  function publishUpdate(eventName, payload) {
    for (const listener of updateListeners) {
      try { listener(eventName, payload); } catch { /* A disconnected dashboard must not interrupt market data. */ }
    }
  }

  function ensureChartHistoryDate(timestamp) {
    const parts = istDateParts(timestamp);
    const today = dateKey(new Date(Date.UTC(parts.year, parts.month, parts.day)));
    if (chartHistoryDate !== today) {
      chartHistory = new Map();
      chartHistoryDate = today;
      chartHistoryVersion += 1;
    }
  }

  function createChartSeries() {
    return { chunks: [], length: 0 };
  }

  function appendChartPoint(symbol, side, timestamp, value, price, percentChange) {
    if (!Number.isFinite(value) || !["cash", "futures"].includes(side)) return;
    const pointTime = Number.isFinite(timestamp) ? timestamp : Date.now();
    ensureChartHistoryDate(Date.now());
    const pointSecond = Math.floor(pointTime / 1000);
    if (!Number.isSafeInteger(pointSecond) || pointSecond <= 0 || pointSecond > 0xffffffff) return;
    let history = chartHistory.get(symbol);
    if (!history) {
      history = { cash: createChartSeries(), futures: createChartSeries() };
      chartHistory.set(symbol, history);
    }
    const series = history[side];
    const valueIndex = Math.trunc(value);
    const lastIndex = series.length - 1;
    if (lastIndex >= 0) {
      const lastChunk = series.chunks[Math.floor(lastIndex / CHART_HISTORY_CHUNK_SIZE)];
      const lastOffset = lastIndex % CHART_HISTORY_CHUNK_SIZE;
      const lastSecond = lastChunk.seconds[lastOffset];
      if (lastSecond === pointSecond) {
        lastChunk.values[lastOffset] = valueIndex;
        if (Number.isFinite(price)) lastChunk.prices[lastOffset] = price;
        if (Number.isFinite(percentChange)) lastChunk.percentChanges[lastOffset] = percentChange;
        return;
      }
      if (lastSecond > pointSecond || series.length >= CHART_HISTORY_MAX_POINTS) return;
    }
    const chunkIndex = Math.floor(series.length / CHART_HISTORY_CHUNK_SIZE);
    const chunkOffset = series.length % CHART_HISTORY_CHUNK_SIZE;
    if (chunkOffset === 0) {
      const prices = new Float32Array(CHART_HISTORY_CHUNK_SIZE);
      const percentChanges = new Float32Array(CHART_HISTORY_CHUNK_SIZE);
      prices.fill(NaN);
      percentChanges.fill(NaN);
      series.chunks.push({
        seconds: new Uint32Array(CHART_HISTORY_CHUNK_SIZE),
        values: new Float64Array(CHART_HISTORY_CHUNK_SIZE),
        prices: prices,
        percentChanges: percentChanges
      });
    }
    const chunk = series.chunks[chunkIndex];
    chunk.seconds[chunkOffset] = pointSecond;
    chunk.values[chunkOffset] = valueIndex;
    if (Number.isFinite(price)) chunk.prices[chunkOffset] = price;
    if (Number.isFinite(percentChange)) chunk.percentChanges[chunkOffset] = percentChange;
    series.length += 1;
  }

  function chartSeriesPoints(series, sinceTimestamp, field) {
    if (!series) return [];
    const valueField = field || "values";
    const minimumSecond = Number.isFinite(sinceTimestamp) ? Math.max(0, Math.floor(sinceTimestamp / 1000)) : 0;
    const points = [];
    for (let index = 0; index < series.length; index += 1) {
      const chunk = series.chunks[Math.floor(index / CHART_HISTORY_CHUNK_SIZE)];
      const offset = index % CHART_HISTORY_CHUNK_SIZE;
      const second = chunk.seconds[offset];
      const value = chunk[valueField] ? chunk[valueField][offset] : NaN;
      if (second >= minimumSecond && Number.isFinite(value)) points.push([second * 1000, value]);
    }
    return points;
  }

  function stopAngelStream() {
    if (!angelStream) return;
    angelStream.stop();
    angelStream = null;
  }

  function onAngelStreamStatus(state, message) {
    if (!angelSession || !angelSession.status().authenticated) return;
    const connected = state === "connected";
    const priorRefresh = angelCache.refreshedAt;
    angelCache.status = sourceResult(
      connected || state === "closed",
      connected ? "live" : state === "closed" ? "stale" : (angelCache.quotes.length ? "stale" : "offline"),
      connected ? "Angel One SmartAPI WebSocket · live ticks" : message,
      angelCache.sourceTime
    );
    if (currentSnapshot) {
      currentSnapshot.sources.angelOne = { ...angelCache.status, refreshedAt: priorRefresh };
      if (currentSnapshot.nextFetchAt) currentSnapshot.nextFetchAt.angelOneLive = connected;
      publishUpdate("snapshot", currentSnapshot);
    }
  }

  function onAngelStreamTick(tick) {
    const index = angelCache.quotes.findIndex(function (quote) { return quote.symbol === tick.symbol; });
    const previous = index >= 0 ? angelCache.quotes[index] : { symbol: tick.symbol, cash: null, futures: null };
    const quote = { ...previous };
    if (tick.side === "cash") {
      quote.cash = tick.totals;
      quote.price = tick.price;
      quote.close = tick.close;
      quote.percentChange = tick.percentChange;
    } else {
      quote.futures = tick.totals;
      quote.futurePrice = tick.price;
      quote.futurePercentChange = tick.percentChange;
    }
    quote.sourceTime = new Date(tick.timestamp).toISOString();
    delete quote.unavailableReason;
    if (index >= 0) angelCache.quotes[index] = quote;
    else angelCache.quotes.push(quote);
    if (!angelCache.symbols.includes(tick.symbol)) angelCache.symbols.push(tick.symbol);

    const now = Date.now();
    angelCache.sourceTime = quote.sourceTime;
    angelCache.refreshedAt = new Date(now).toISOString();
    angelCache.status = sourceResult(true, "live", "Angel One SmartAPI WebSocket · live ticks", quote.sourceTime);
    appendChartPoint(tick.symbol, tick.side, tick.timestamp, tick.totals.netQty, tick.price, tick.percentChange);

    if (!currentSnapshot) return;
    const bucket = classify(quote);
    const row = { ...quote, bucket: bucket, unavailableReason: null };
    const groups = currentSnapshot.groups || {};
    for (const name of ["green", "red", "white", "unavailable"]) {
      groups[name] = (groups[name] || []).filter(function (item) { return item.symbol !== tick.symbol; });
    }
    groups[bucket].push(row);
    currentSnapshot.groups = groups;
    currentSnapshot.updatedAt = angelCache.refreshedAt;
    currentSnapshot.sources.angelOne = { ...angelCache.status, refreshedAt: angelCache.refreshedAt };
    if (currentSnapshot.nextFetchAt) currentSnapshot.nextFetchAt.angelOneLive = Boolean(angelStream && angelStream.isConnected());
    publishUpdate("quote", {
      item: row,
      updatedAt: currentSnapshot.updatedAt,
      angelOne: currentSnapshot.sources.angelOne,
      historyPoint: { symbol: tick.symbol, side: tick.side, time: tick.timestamp, value: tick.totals.netQty, price: tick.price, percentChange: tick.percentChange, sessionDate: chartHistoryDate, historyId: chartHistoryInstance + ":" + chartHistoryVersion }
    });
  }

  function seedChartHistory(quotes) {
    const timestamp = Date.now();
    for (const quote of quotes) {
      if (quote.cash && Number.isFinite(quote.cash.netQty)) {
        appendChartPoint(quote.symbol, "cash", timestamp, quote.cash.netQty, quote.price, quote.percentChange);
      }
      if (quote.futures && Number.isFinite(quote.futures.netQty)) {
        appendChartPoint(quote.symbol, "futures", timestamp, quote.futures.netQty, quote.futurePrice, quote.futurePercentChange);
      }
    }
  }

  async function getHolidayCalendar(year, now) {
    if (holidayCalendar && holidayCalendarYear === year && now - holidayCalendarLoadedAt < 12 * 60 * 60 * 1000) {
      return holidayCalendar;
    }
    if (holidayCalendarError && now < holidayCalendarRetryAt) {
      if (holidayCalendar && holidayCalendarYear === year) return holidayCalendar;
      throw new Error(holidayCalendarError);
    }
    try {
      holidayCalendar = await loadNseTradingHolidays(year);
      holidayCalendarYear = year;
      holidayCalendarLoadedAt = Date.now();
      holidayCalendarRetryAt = 0;
      holidayCalendarError = null;
      return holidayCalendar;
    } catch (error) {
      holidayCalendarRetryAt = Date.now() + HOLIDAY_RETRY_MS;
      holidayCalendarError = error.message || "NSE trading calendar could not be loaded.";
      if (holidayCalendar && holidayCalendarYear === year) return holidayCalendar;
      throw new Error(holidayCalendarError);
    }
  }

  async function isCashTradingDate(date, now) {
    const year = Number(date.slice(0, 4));
    const calendar = await getHolidayCalendar(year, now);
    const weekday = new Date(date + "T00:00:00Z").getUTCDay();
    return weekday >= 1 && weekday <= 5 && !calendar.CM.has(date);
  }

  async function previousCashTradingDate(date, now) {
    for (let offset = 1; offset <= 370; offset += 1) {
      const candidate = shiftDate(date, -offset);
      if (await isCashTradingDate(candidate, now)) return candidate;
    }
    throw new Error("Could not find the latest NSE trading date for opening-range history.");
  }

  async function nextCashTradingDate(date, now) {
    for (let offset = 1; offset <= 370; offset += 1) {
      const candidate = shiftDate(date, offset);
      if (await isCashTradingDate(candidate, now)) return candidate;
    }
    throw new Error("Could not find the next NSE trading date for opening-range history.");
  }

  async function getOpeningRangeTarget(now) {
    const today = indiaDateString(now);
    const isTradingDay = await isCashTradingDate(today, now);
    const readyAt = openingRangeReadyAt(today);
    if (isTradingDay && now >= readyAt) {
      return { date: today, runAt: now, clearPrevious: true };
    }
    if (isTradingDay && istDateParts(now).minute >= MARKET_OPEN_MINUTE) {
      return { date: today, runAt: readyAt, clearPrevious: true };
    }
    const previousDate = await previousCashTradingDate(today, now);
    const nextDate = isTradingDay ? today : await nextCashTradingDate(today, now);
    return {
      date: previousDate,
      runAt: now,
      nextDate: nextDate,
      nextRunAt: openingRangeClearAt(nextDate),
      clearBeforeNextRun: true
    };
  }

  function scheduleOpeningRangeHistory(date, runAt, generation, clearBeforeRun) {
    if (openingRangeHistoryTimer && openingRangeHistoryTimerDate === date
        && openingRangeHistoryTimerAt === runAt
        && openingRangeHistoryTimerClears === Boolean(clearBeforeRun)) return;
    if (openingRangeHistoryTimer) clearTimeout(openingRangeHistoryTimer);
    openingRangeHistoryTimerDate = date;
    openingRangeHistoryTimerAt = runAt;
    openingRangeHistoryTimerClears = Boolean(clearBeforeRun);
    openingRangeHistoryTimer = setTimeout(function () {
      openingRangeHistoryTimer = null;
      openingRangeHistoryTimerDate = null;
      openingRangeHistoryTimerAt = null;
      openingRangeHistoryTimerClears = false;
      (async function () {
        if (generation !== angelGeneration || !angelSession || !angelSession.status().authenticated) return;
        if (clearBeforeRun) {
          openingRangeHistoryEpoch += 1;
          await openingRangeStore.clearHistory(date);
          if (generation !== angelGeneration || !angelSession || !angelSession.status().authenticated) return;
          await publishOpeningRangeSnapshot();
        }
        const resume = function () {
          if (generation !== angelGeneration || !angelSession || !angelSession.status().authenticated) return;
          refreshOpeningRangeHistory().catch(function (error) {
            console.warn("[Angel One] Opening-range history could not be loaded: " + (error.message || "request failed"));
          });
        };
        const active = openingRangeHistoryPromise;
        if (active && openingRangeHistoryGeneration === generation) {
          active.catch(function () {}).then(resume);
        } else {
          resume();
        }
      })().catch(function (error) {
        console.warn("[Angel One] Opening-range schedule could not be applied: " + (error.message || "request failed"));
      });
    }, Math.max(0, runAt - Date.now()) + 1000);
    if (typeof openingRangeHistoryTimer.unref === "function") openingRangeHistoryTimer.unref();
  }

  async function publishOpeningRangeSnapshot(loadingOverride) {
    const openingRange = {
      ...(await openingRangeStore.snapshot(lastTrackedSymbols)),
      loading: typeof loadingOverride === "boolean"
        ? loadingOverride
        : Boolean(openingRangeHistoryPromise && openingRangeHistoryActiveEpoch === openingRangeHistoryEpoch)
    };
    if (currentSnapshot) {
      currentSnapshot.openingRange = openingRange;
      publishUpdate("snapshot", currentSnapshot);
    }
    return openingRange;
  }

  function clearOpeningRangeHistoryRetry() {
    if (openingRangeHistoryRetryTimer) clearTimeout(openingRangeHistoryRetryTimer);
    openingRangeHistoryRetryTimer = null;
  }

  function scheduleOpeningRangeHistoryRetry(date, generation, epoch) {
    clearOpeningRangeHistoryRetry();
    const delay = Math.min(60000 * (2 ** openingRangeHistoryRetryAttempt), 5 * 60 * 1000);
    openingRangeHistoryRetryAttempt += 1;
    openingRangeHistoryRetryTimer = setTimeout(function () {
      openingRangeHistoryRetryTimer = null;
      if (generation !== angelGeneration || epoch !== openingRangeHistoryEpoch
          || !angelSession || !angelSession.status().authenticated) return;
      openingRangeStore.snapshot(lastTrackedSymbols).then(function (saved) {
        if (generation !== angelGeneration || epoch !== openingRangeHistoryEpoch
            || !angelSession || !angelSession.status().authenticated) return;
        if (saved.date !== date || saved.status !== "partial") {
          openingRangeHistoryRetryAttempt = 0;
          return;
        }
        refreshOpeningRangeHistory().catch(function (error) {
          console.warn("[Angel One] Automatic opening-range retry failed: " + (error.message || "request failed"));
        });
      }).catch(function (error) {
        console.warn("[Angel One] Could not check pending opening-range symbols: " + (error.message || "request failed"));
      });
    }, delay);
    if (typeof openingRangeHistoryRetryTimer.unref === "function") openingRangeHistoryRetryTimer.unref();
    return delay;
  }

  async function clearPriorTradingDayRangeAfterOpen(now) {
    const today = indiaDateString(now);
    if (istDateParts(now).minute < MARKET_OPEN_MINUTE || !(await isCashTradingDate(today, now))) return;
    const readyAt = openingRangeReadyAt(today);
    const saved = await openingRangeStore.snapshot(lastTrackedSymbols);
    if (saved.date && saved.date !== today) {
      openingRangeHistoryEpoch += 1;
      await openingRangeStore.clearHistory(now < readyAt ? today : null);
      await publishOpeningRangeSnapshot();
    } else if (now < readyAt) {
      await openingRangeStore.setScheduledDate(today);
    } else {
      await openingRangeStore.setScheduledDate(null);
    }
  }

  async function ensureCurrentOpeningRange() {
    try {
      await clearPriorTradingDayRangeAfterOpen(Date.now());
    } catch (error) {
      console.warn("[Angel One] Could not clear the prior trading day's opening range: " + (error.message || "request failed"));
    }
    if (!angelSession || !angelSession.status().authenticated) return;
    const today = indiaDateString(Date.now());
    if (openingRangeAutoAttemptDate === today) return;
    if (openingRangeHistoryPromise) {
      openingRangeAutoAttemptDate = today;
      return;
    }
    const saved = await openingRangeStore.snapshot(lastTrackedSymbols);
    if (saved.date === today && saved.status === "complete") {
      openingRangeAutoAttemptDate = today;
      return;
    }
    openingRangeAutoAttemptDate = today;
    refreshOpeningRangeHistory().catch(function (error) {
      console.warn("[Angel One] Automatic opening-range history could not be loaded: " + (error.message || "request failed"));
    });
  }

  async function refreshOpeningRangeHistory() {
    if (!angelSession || !angelSession.status().authenticated) return null;
    if (openingRangeHistoryPromise) {
      const active = openingRangeHistoryPromise;
      if (openingRangeHistoryGeneration === angelGeneration
          && openingRangeHistoryActiveEpoch === openingRangeHistoryEpoch) return active;
      try { await active; } catch { /* Resume with the newly signed-in session below. */ }
      if (!angelSession || !angelSession.status().authenticated) return null;
      return refreshOpeningRangeHistory();
    }
    clearOpeningRangeHistoryRetry();
    const historyGeneration = angelGeneration;
    const historyEpoch = openingRangeHistoryEpoch;
    let tracked;
    tracked = (async function () {
      try {
        const config = await getConfiguration();
        const now = Date.now();
        let target = await getOpeningRangeTarget(now);
        if (target.nextRunAt && target.nextRunAt <= Date.now()) {
          target = await getOpeningRangeTarget(Date.now());
        }
        if (historyGeneration !== angelGeneration || historyEpoch !== openingRangeHistoryEpoch || !angelSession.status().authenticated) return null;
        const saved = await openingRangeStore.snapshot(lastTrackedSymbols);
        const targetIsComplete = saved.date === target.date && saved.status === "complete";
        if (target.runAt > Date.now()) {
          if (targetIsComplete) {
            if (openingRangeHistoryTimer && openingRangeHistoryTimerDate === target.date) {
              clearTimeout(openingRangeHistoryTimer);
              openingRangeHistoryTimer = null;
              openingRangeHistoryTimerDate = null;
              openingRangeHistoryTimerAt = null;
              openingRangeHistoryTimerClears = false;
            }
            openingRangeHistoryRetryAttempt = 0;
            clearOpeningRangeHistoryRetry();
            await openingRangeStore.setScheduledDate(null);
            return await publishOpeningRangeSnapshot(false);
          }
          if (target.clearPrevious) {
            await openingRangeStore.clearHistory(target.date);
          } else {
            await openingRangeStore.setScheduledDate(target.date);
          }
          if (historyGeneration !== angelGeneration || !angelSession.status().authenticated) return null;
          scheduleOpeningRangeHistory(target.date, target.runAt, historyGeneration, false);
          return await publishOpeningRangeSnapshot();
        }

        if (target.nextRunAt > Date.now()) {
          await openingRangeStore.setScheduledDate(target.nextDate);
          if (historyGeneration !== angelGeneration || !angelSession.status().authenticated) return null;
          scheduleOpeningRangeHistory(target.nextDate, target.nextRunAt, historyGeneration, target.clearBeforeNextRun);
        } else {
          if (openingRangeHistoryTimer) clearTimeout(openingRangeHistoryTimer);
          openingRangeHistoryTimer = null;
          openingRangeHistoryTimerDate = null;
          openingRangeHistoryTimerAt = null;
          openingRangeHistoryTimerClears = false;
          await openingRangeStore.setScheduledDate(null);
        }
        if (targetIsComplete) {
          openingRangeHistoryRetryAttempt = 0;
          clearOpeningRangeHistoryRetry();
          return await publishOpeningRangeSnapshot(false);
        }
        if (target.clearPrevious) {
          if (saved.date && saved.date !== target.date) await openingRangeStore.clearHistory(null);
        }
        if (historyGeneration !== angelGeneration || historyEpoch !== openingRangeHistoryEpoch || !angelSession.status().authenticated) return null;
        const resolved = await resolveAngelOneInstruments(config.watchlist);
        if (historyGeneration !== angelGeneration || historyEpoch !== openingRangeHistoryEpoch || !angelSession.status().authenticated) {
          throw new Error("Angel One session changed before the history request began.");
        }
        const expectedSymbols = resolved.symbols;
        const preparation = await openingRangeStore.beginHistory(target.date, expectedSymbols);
        if (historyGeneration !== angelGeneration || !angelSession.status().authenticated) return null;
        lastTrackedSymbols = expectedSymbols.slice();
        const instrumentSymbols = new Set(resolved.instruments.map(function (item) { return item.symbol; }));
        const missingBySymbol = new Map(resolved.missing.map(function (entry) {
          return [String(entry).split(" ")[0].toUpperCase(), String(entry)];
        }));
        for (const symbol of preparation.pendingSymbols) {
          if (!instrumentSymbols.has(symbol) && missingBySymbol.has(symbol)) {
            await openingRangeStore.recordHistoryResult(symbol, {
              captured: false,
              reason: "Angel One cash instrument is unavailable in its instrument list."
            });
          }
        }
        await publishOpeningRangeSnapshot();
        const pendingSymbols = preparation.pendingSymbols.filter(function (symbol) { return instrumentSymbols.has(symbol); });
        let historyResult = { attempted: 0, failed: 0, stoppedReason: null };
        if (pendingSymbols.length) {
          historyResult = await loadAngelOneOpeningRangeHistory(
            resolved.instruments,
            target.date,
            pendingSymbols,
            angelSession,
            function (symbol, result) { return openingRangeStore.recordHistoryResult(symbol, result); },
            async function (symbol, message, retry) {
              await openingRangeStore.recordHistoryError(symbol, message);
              if (retry && retry.retryInMs) {
                await openingRangeStore.setHistoryError("Angel One is rate-limiting candle requests. Automatically retrying in about "
                  + Math.ceil(retry.retryInMs / 1000) + " seconds; the remaining symbols will continue afterward.");
              }
            },
            function () { return historyGeneration === angelGeneration && historyEpoch === openingRangeHistoryEpoch && angelSession.status().authenticated; }
          );
        }
        if (historyGeneration !== angelGeneration || historyEpoch !== openingRangeHistoryEpoch || !angelSession.status().authenticated) return null;
        await openingRangeStore.finishHistory(target.date);
        if (historyResult.failed && !historyResult.stoppedReason) {
          const retryDelay = scheduleOpeningRangeHistoryRetry(target.date, historyGeneration, historyEpoch);
          await openingRangeStore.setHistoryError("Some requests are still failing. Automatically retrying the remaining symbols in about "
            + Math.ceil(retryDelay / 1000) + " seconds.");
        } else {
          openingRangeHistoryRetryAttempt = 0;
          clearOpeningRangeHistoryRetry();
          await openingRangeStore.setHistoryError(historyResult.stoppedReason || null);
        }
        return await publishOpeningRangeSnapshot();
      } catch (error) {
        if (historyGeneration !== angelGeneration || historyEpoch !== openingRangeHistoryEpoch || !angelSession.status().authenticated) return null;
        const message = error && error.message ? error.message : "Angel One historical candle request failed.";
        await openingRangeStore.setHistoryError(message);
        await publishOpeningRangeSnapshot();
        throw error;
      }
    })().finally(function () {
      if (openingRangeHistoryPromise === tracked) {
        openingRangeHistoryPromise = null;
        openingRangeHistoryGeneration = null;
        openingRangeHistoryActiveEpoch = null;
      }
    });
    openingRangeHistoryPromise = tracked;
    openingRangeHistoryGeneration = historyGeneration;
    openingRangeHistoryActiveEpoch = historyEpoch;
    return tracked;
  }

  async function getConfiguration() {
    const watchlistText = (await readFile(path.join(projectRoot, "config", "watchlist.json"), "utf8")).replace(/^\uFEFF/, "");
    const indexNamesText = (await readFile(path.join(projectRoot, "config", "sectoral-indices.json"), "utf8")).replace(/^\uFEFF/, "");
    const parsedWatchlist = JSON.parse(watchlistText);
    const sectoralIndexNames = JSON.parse(indexNamesText);
    let watchlist;
    if (Array.isArray(parsedWatchlist)) {
      watchlist = { mode: "selected", symbols: parsedWatchlist.map(function (symbol) { return String(symbol).trim().toUpperCase(); }) };
    } else {
      watchlist = {
        mode: parsedWatchlist.mode === "selected" ? "selected" : "all_nse_fo_stocks",
        symbols: Array.isArray(parsedWatchlist.symbols)
          ? parsedWatchlist.symbols.map(function (symbol) { return String(symbol).trim().toUpperCase(); })
          : []
      };
    }
    return { watchlist: watchlist, sectoralIndexNames: sectoralIndexNames };
  }

  async function refreshNse(names, force) {
    const startedAt = Date.now();
    lastNseAttemptAt = startedAt;
    try {
      const result = await loadNseIndices(names, force);
      if (result.indices.length) {
        nseCache = {
          indices: result.indices,
          sourceTime: result.sourceTime,
          status: sourceResult(true, "snapshot", "Official NSE site · market indices pChange", result.sourceTime)
        };
      } else {
        nseCache.status = sourceResult(false, nseCache.indices.length ? "stale" : "offline", "No configured sector indices matched", nseCache.sourceTime);
      }
    } catch (error) {
      nseCache.status = sourceResult(false, nseCache.indices.length ? "stale" : "offline", error.message || "NSE source unavailable", nseCache.sourceTime);
    } finally {
      lastCompletedRefreshAt = Date.now();
    }
  }

  async function refreshAngel(watchlist, refreshContext, streamAllowed) {
    const generation = angelGeneration;
    const startedAt = Date.now();
    lastAngelAttemptAt = startedAt;
    if (!angelSession || !angelSession.status().authenticated) {
      angelCache = {
        quotes: [], symbols: [], missingInstruments: [], failedBatchCount: 0,
        sourceTime: null,
        refreshedAt: null,
        status: sourceResult(false, "offline", "Sign in to Angel One", null)
      };
      return;
    }
    try {
      const result = await loadAngelOneQuotes(watchlist, angelSession);
      if (generation !== angelGeneration) return;
      const message = result.failedBatchCount
        ? "Angel One partial · " + result.failedBatchCount + " batch(es) failed" + (result.failedBatchMessage ? " · " + result.failedBatchMessage : "")
        : "Angel One SmartAPI";
      angelCache = {
        quotes: result.quotes,
        symbols: result.symbols || [],
        missingInstruments: result.missingInstruments || [],
        failedBatchCount: result.failedBatchCount || 0,
        sourceTime: result.sourceTime,
        refreshedAt: new Date().toISOString(),
        status: sourceResult(true, result.failedBatchCount ? "partial" : "live", message, result.sourceTime)
      };
      seedChartHistory(result.quotes);
      if (streamAllowed && !angelStream) {
        try {
          angelStream = await createAngelOneStream(watchlist, angelSession, onAngelStreamTick, onAngelStreamStatus);
        } catch (streamError) {
          angelCache.status = sourceResult(true, "live", "Angel One REST backup · live stream unavailable: " + (streamError.message || "connection failed"), result.sourceTime);
        }
      }
    } catch (error) {
      if (generation !== angelGeneration) return;
      const invalidApiKey = Boolean(error && error.code === "ANGEL_INVALID_API_KEY");
      if (invalidApiKey) {
        angelGeneration += 1;
        stopAngelStream();
        chartHistory = new Map();
        chartHistoryDate = null;
        chartHistoryVersion += 1;
        console.warn("[Angel One] Market-data API rejected the active SmartAPI key; keeping the dashboard session and clearing only the unusable quote snapshot.");
        console.warn("[Angel One] Safe quote rejection details: " + JSON.stringify({
          source: refreshContext && refreshContext.source || "scheduled",
          browser: refreshContext && refreshContext.clientTag || null,
          httpStatus: error && Number(error.providerHttpStatus) || null,
          errorCode: error && error.providerErrorCode || null,
          invalidApiKeyMessage: Boolean(error && error.providerMessageMatchedInvalidApiKey)
        }));
        angelCache = {
          quotes: [], symbols: [], missingInstruments: [], failedBatchCount: 0,
          sourceTime: null,
          refreshedAt: null,
          status: sourceResult(false, "offline", error.message || "Angel One rejected the SmartAPI API key (AG8004). Check the current API key in SmartAPI, then sign out and sign in with the corrected key.", null)
        };
        return;
      }
      angelCache.status = sourceResult(false, angelCache.quotes.length ? "stale" : "offline", error.message || "Angel One source unavailable", angelCache.sourceTime);
      if (streamAllowed && !angelStream) {
        try {
          angelStream = await createAngelOneStream(watchlist, angelSession, onAngelStreamTick, onAngelStreamStatus);
        } catch {
          // Keep the REST error visible; the next scheduled backup attempt will retry.
        }
      }
    } finally {
      lastCompletedRefreshAt = Date.now();
    }
  }

  async function performRefresh(force, allowOutsideMarketHours, refreshContext) {
    const config = await getConfiguration();
    const mode = String(process.env.DATA_MODE || "live").toLowerCase() === "demo" ? "demo" : "live";
    let now = Date.now();
    let indices = [];
    let quotes = [];
    let indexStatus;
    let angelStatus;
    let unlistedSymbols = [];
    let trackedSymbols = config.watchlist.mode === "selected" ? config.watchlist.symbols : [];
    let nseClockWindow = getMarketWindow(now, NSE_INDEX_CLOSE_MINUTE, null);
    let angelClockWindow = getMarketWindow(now, ANGEL_STOCK_FUTURE_CLOSE_MINUTE, null);
    let nseMarketWindow = nseClockWindow;
    let angelMarketWindow = angelClockWindow;
    let calendarForToday = null;
    let calendarError = null;
    let calendarBlocked = false;

    if (mode === "demo") {
      indices = demoIndices;
      quotes = config.watchlist.mode === "selected"
        ? demoQuotes.filter(function (item) { return config.watchlist.symbols.includes(item.symbol); })
        : demoQuotes;
      trackedSymbols = quotes.map(function (item) { return item.symbol; });
      indexStatus = sourceResult(true, "demo", "Sample values", new Date().toISOString());
      angelStatus = sourceResult(true, "demo", "Sample quotes", new Date().toISOString());
      lastCompletedRefreshAt = Date.now();
    } else {
      if (nseClockWindow.clockOpen || angelClockWindow.clockOpen) {
        try {
          calendarForToday = await getHolidayCalendar(istDateParts(now).year, now);
          now = Date.now();
          nseClockWindow = getMarketWindow(now, NSE_INDEX_CLOSE_MINUTE, null);
          angelClockWindow = getMarketWindow(now, ANGEL_STOCK_FUTURE_CLOSE_MINUTE, null);
        } catch (error) {
          calendarError = error.message || "NSE trading calendar could not be loaded.";
        }
      } else if (holidayCalendar && holidayCalendarYear === istDateParts(now).year) {
        calendarForToday = holidayCalendar;
      }

      if (calendarForToday && calendarForToday.year === istDateParts(now).year) {
        nseMarketWindow = getMarketWindow(now, NSE_INDEX_CLOSE_MINUTE, calendarForToday.CM);
        angelMarketWindow = getMarketWindow(now, ANGEL_STOCK_FUTURE_CLOSE_MINUTE, new Set([...calendarForToday.CM, ...calendarForToday.FO]));
      } else {
        nseMarketWindow = getMarketWindow(now, NSE_INDEX_CLOSE_MINUTE, null);
        angelMarketWindow = getMarketWindow(now, ANGEL_STOCK_FUTURE_CLOSE_MINUTE, null);
        calendarBlocked = Boolean(calendarError && (nseClockWindow.clockOpen || angelClockWindow.clockOpen));
        if (calendarBlocked) {
          nseMarketWindow.isOpen = false;
          angelMarketWindow.isOpen = false;
          const pausedMessage = "NSE trading calendar unavailable; quote refresh is paused";
          nseCache.status = sourceResult(false, "offline", pausedMessage, nseCache.sourceTime);
          angelCache.status = sourceResult(false, "offline", pausedMessage, angelCache.sourceTime);
        }
      }

      if (!angelMarketWindow.isOpen && angelStream) {
        stopAngelStream();
        onAngelStreamStatus("closed", "Angel One live feed is paused outside market hours.");
      }

      const nseDue = (nseMarketWindow.isOpen || allowOutsideMarketHours) && (force || !lastNseAttemptAt || now - lastNseAttemptAt >= NSE_REFRESH_MS);
      const liveStreamConnected = Boolean(angelStream && angelStream.isConnected());
      const angelDue = (angelMarketWindow.isOpen || allowOutsideMarketHours)
        && !liveStreamConnected
        && (force || !lastAngelAttemptAt || now - lastAngelAttemptAt >= ANGEL_REFRESH_MS);
      const pending = [];
      if (nseDue) pending.push(refreshNse(config.sectoralIndexNames, force));
      if (angelDue) pending.push(refreshAngel(config.watchlist, refreshContext, angelMarketWindow.isOpen));
      if (pending.length) await Promise.allSettled(pending);

      indices = nseCache.indices;
      quotes = angelCache.quotes;
      unlistedSymbols = angelCache.missingInstruments;
      trackedSymbols = config.watchlist.mode === "all_nse_fo_stocks"
        ? angelCache.symbols
        : config.watchlist.symbols;
      indexStatus = nseCache.status;
      angelStatus = angelCache.status;
    }

    const bySymbol = new Map(quotes.map(function (quote) { return [quote.symbol, quote]; }));
    const rows = trackedSymbols.map(function (symbol) {
      const quote = bySymbol.get(symbol);
      if (!quote) return { symbol: symbol, bucket: "unavailable", unavailableReason: "No quote received" };
      const bucket = classify(quote);
      return { ...quote, bucket: bucket, unavailableReason: quote.unavailableReason || null };
    });
    const grouped = {
      green: rows.filter(function (row) { return row.bucket === "green"; }),
      red: rows.filter(function (row) { return row.bucket === "red"; }),
      white: rows.filter(function (row) { return row.bucket === "white"; }),
      unavailable: rows.filter(function (row) { return row.bucket === "unavailable"; })
    };
    lastTrackedSymbols = trackedSymbols.slice();
    const openingRange = await openingRangeStore.snapshot(lastTrackedSymbols);

    currentSnapshot = {
      mode: mode,
      universe: config.watchlist.mode === "all_nse_fo_stocks" ? "All NSE F&O stocks with active futures contracts" : "Selected watchlist",
      refreshSeconds: 10,
      nseRefreshSeconds: 300,
      updatedAt: lastCompletedRefreshAt ? new Date(lastCompletedRefreshAt).toISOString() : null,
      nextFetchAt: {
        nse: calendarBlocked
          ? new Date(Math.max(now, holidayCalendarRetryAt)).toISOString()
          : nextFetchTime(lastNseAttemptAt, NSE_REFRESH_MS, nseMarketWindow, now),
        angelOne: calendarBlocked
          ? new Date(Math.max(now, holidayCalendarRetryAt)).toISOString()
          : nextFetchTime(lastAngelAttemptAt, ANGEL_REFRESH_MS, angelMarketWindow, now),
        nseOpen: nseMarketWindow.isOpen,
        angelOneOpen: angelMarketWindow.isOpen,
        angelOneLive: Boolean(angelStream && angelStream.isConnected())
      },
      indices: indices,
      openingRange: openingRange,
      groups: grouped,
      trackedSymbolCount: trackedSymbols.length,
      unlistedSymbols: unlistedSymbols,
      sources: { nse: indexStatus, angelOne: { ...angelStatus, refreshedAt: mode === "demo" ? angelStatus.sourceTime : angelCache.refreshedAt } }
    };
    publishUpdate("snapshot", currentSnapshot);
    return currentSnapshot;
  }

  function startRefresh(force, allowOutsideMarketHours, refreshContext) {
    let tracked;
    tracked = performRefresh(Boolean(force), Boolean(allowOutsideMarketHours), refreshContext).finally(function () {
      if (refreshPromise === tracked) refreshPromise = null;
    });
    refreshPromise = tracked;
    return tracked;
  }

  return {
    async refresh(force, allowOutsideMarketHours, refreshContext) {
      const context = refreshContext && typeof refreshContext === "object"
        ? refreshContext
        : { source: force ? "manual" : "scheduled", clientTag: null };
      if (refreshPromise) {
        if (force) {
          forceRefreshQueued = true;
          forceRefreshQueuedOutsideMarketHours = forceRefreshQueuedOutsideMarketHours || Boolean(allowOutsideMarketHours);
          forceRefreshQueuedContext = context;
        }
        const active = refreshPromise;
        const result = await active;
        if (forceRefreshQueued && !refreshPromise) {
          const queuedOutsideMarketHours = forceRefreshQueuedOutsideMarketHours;
          const queuedContext = forceRefreshQueuedContext || context;
          forceRefreshQueued = false;
          forceRefreshQueuedOutsideMarketHours = false;
          forceRefreshQueuedContext = null;
          return startRefresh(true, queuedOutsideMarketHours, queuedContext);
        }
        return result;
      }
      return startRefresh(force, allowOutsideMarketHours, context);
    },
    async getSnapshot() {
      if (!currentSnapshot) return null;
      await ensureCurrentOpeningRange();
      const openingRange = {
        ...(await openingRangeStore.snapshot(lastTrackedSymbols)),
        loading: Boolean(openingRangeHistoryPromise && openingRangeHistoryActiveEpoch === openingRangeHistoryEpoch)
      };
      return { ...currentSnapshot, openingRange: openingRange };
    },
    getChartHistory(symbol, sinceTimestamp) {
      ensureChartHistoryDate(Date.now());
      const history = chartHistory.get(String(symbol || "").trim().toUpperCase()) || { cash: null, futures: null };
      return {
        cash: chartSeriesPoints(history.cash, sinceTimestamp),
        futures: chartSeriesPoints(history.futures, sinceTimestamp),
        cashPrice: chartSeriesPoints(history.cash, sinceTimestamp, "prices"),
        futurePrice: chartSeriesPoints(history.futures, sinceTimestamp, "prices"),
        cashPercentChange: chartSeriesPoints(history.cash, sinceTimestamp, "percentChanges"),
        futurePercentChange: chartSeriesPoints(history.futures, sinceTimestamp, "percentChanges"),
        sessionDate: chartHistoryDate,
        historyId: chartHistoryInstance + ":" + chartHistoryVersion
      };
    },
    async getOpeningRange() {
      await ensureCurrentOpeningRange();
      return {
        ...(await openingRangeStore.snapshot(lastTrackedSymbols)),
        loading: Boolean(openingRangeHistoryPromise && openingRangeHistoryActiveEpoch === openingRangeHistoryEpoch)
      };
    },
    refreshOpeningRangeHistory: refreshOpeningRangeHistory,
    subscribeUpdates(listener) {
      updateListeners.add(listener);
      return function () { updateListeners.delete(listener); };
    },
    shutdown() {
      if (openingRangeHistoryTimer) clearTimeout(openingRangeHistoryTimer);
      openingRangeHistoryTimer = null;
      openingRangeHistoryTimerDate = null;
      openingRangeHistoryTimerAt = null;
      openingRangeHistoryTimerClears = false;
      clearOpeningRangeHistoryRetry();
      stopAngelStream();
      updateListeners.clear();
      return openingRangeStore.flush();
    },
    resetAngel() {
      angelGeneration += 1;
      openingRangeStore.clearForSession();
      openingRangeAutoAttemptDate = null;
      lastAngelAttemptAt = 0;
      if (openingRangeHistoryTimer) clearTimeout(openingRangeHistoryTimer);
      openingRangeHistoryTimer = null;
      openingRangeHistoryTimerDate = null;
      openingRangeHistoryTimerAt = null;
      openingRangeHistoryTimerClears = false;
      clearOpeningRangeHistoryRetry();
      openingRangeHistoryRetryAttempt = 0;
      stopAngelStream();
      chartHistory = new Map();
      chartHistoryDate = null;
      chartHistoryVersion += 1;
      currentSnapshot = null;
      const authenticated = Boolean(angelSession && angelSession.status().authenticated);
      angelCache = {
        quotes: [], symbols: [], missingInstruments: [], failedBatchCount: 0,
        sourceTime: null,
        refreshedAt: null,
        status: sourceResult(false, "offline", authenticated ? "Signed in · tap Refresh now to fetch quotes" : "Sign in to Angel One", null)
      };
      if (currentSnapshot) publishUpdate("snapshot", currentSnapshot);
    }
  };
}

