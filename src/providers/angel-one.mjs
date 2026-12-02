import { gunzipSync } from "node:zlib";

const MASTER_URL = "https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json";
const QUOTE_URL = "https://apiconnect.angelone.in/rest/secure/angelbroking/market/v1/quote/";
const CANDLE_URL = "https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData";
const REQUEST_TIMEOUT_MS = 30000;
const MASTER_REQUEST_TIMEOUT_MS = 45000;
const SYMBOLS_PER_REQUEST = 25;
const MIN_REQUEST_GAP_MS = 1000;
const MIN_CANDLE_REQUEST_GAP_MS = 1700;
const CANDLE_RATE_LIMIT_RETRY_MS = 65000;
const CANDLE_RATE_LIMIT_MAX_BACKOFF_MS = 5 * 60 * 1000;
const CANDLE_TRANSIENT_RETRY_DELAYS_MS = [2000, 5000];
let masterCache = null;
let masterCacheAt = 0;
let masterLoadPromise = null;
let lastQuoteRequestStartedAt = 0;
let lastCandleRequestStartedAt = 0;

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const valueAsNumber = Number(value);
  return Number.isFinite(valueAsNumber) ? valueAsNumber : null;
}

function parseExpiry(value) {
  if (!value) return null;
  const text = String(value).trim().toUpperCase();
  const match = text.match(/^(\d{1,2})([A-Z]{3})(\d{4})$/);
  if (match) {
    const months = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
    if (months[match[2]] === undefined) return null;
    return Date.UTC(Number(match[3]), months[match[2]], Number(match[1]));
  }
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function todayInIndiaUtc() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(function (part) { return [part.type, part.value]; }));
  return Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day));
}

async function fetchJson(url, options, angelSession) {
  const response = await angelSession.request(url, options);
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("Angel One returned a response that was not JSON.");
  }
  if (!response.ok) {
    const reason = String(json && (json.message || json.errorMessage) || response.headers.get("x-error-message") || "").trim();
    const errorCode = String(json && json.errorcode || "").trim();
    const error = new Error("Angel One quote request failed with HTTP " + response.status
      + (reason ? ": " + reason : "")
      + (errorCode ? " (" + errorCode + ")" : "") + ".");
    if (/invalid\s*api\s*key/i.test(reason) || errorCode.toUpperCase() === "AG8004") error.code = "ANGEL_INVALID_API_KEY";
    throw error;
  }
  return json;
}

async function getInstrumentMaster() {
  if (masterCache && Date.now() - masterCacheAt < 12 * 60 * 60 * 1000) return masterCache;
  if (!masterLoadPromise) {
    masterLoadPromise = (async function () {
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const response = await fetch(MASTER_URL, { signal: AbortSignal.timeout(MASTER_REQUEST_TIMEOUT_MS) });
          if (!response.ok) throw new Error("Angel One instrument list returned HTTP " + response.status + ".");
          let bytes = Buffer.from(await response.arrayBuffer());
          if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = gunzipSync(bytes);
          let parsed;
          try {
            parsed = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
          } catch {
            throw new Error("Angel One instrument list could not be read.");
          }
          if (!Array.isArray(parsed)) throw new Error("Angel One instrument list has an unexpected format.");
          masterCache = parsed;
          masterCacheAt = Date.now();
          return masterCache;
        } catch (error) {
          lastError = error;
          if (attempt === 0) await new Promise(function (resolve) { setTimeout(resolve, 750); });
        }
      }
      const timedOut = lastError && (lastError.name === "TimeoutError" || /aborted due to timeout/i.test(lastError.message || ""));
      if (timedOut) {
        throw new Error("Angel One instrument-list download timed out twice. The opening-range history could not start; use Refresh to retry.");
      }
      throw new Error("Could not load the Angel One instrument list: " + (lastError && lastError.message ? lastError.message : "request failed."));
    })().finally(function () {
      masterLoadPromise = null;
    });
  }
  return masterLoadPromise;
}

function buildInstrumentMaps(master) {
  const today = todayInIndiaUtc();
  const cashBySymbol = new Map();
  const futuresBySymbol = new Map();
  for (const item of master) {
    const exchange = String(item.exch_seg || "").toUpperCase();
    const symbol = String(item.symbol || "").toUpperCase();
    const name = String(item.name || "").toUpperCase();
    if (exchange === "NSE" && symbol.endsWith("-EQ")) {
      cashBySymbol.set(symbol.slice(0, -3), item);
    }
    const expiry = parseExpiry(item.expiry);
    if (exchange === "NFO"
        && String(item.instrumenttype || "").toUpperCase() === "FUTSTK"
        && expiry !== null
        && expiry >= today
        && name) {
      const list = futuresBySymbol.get(name) || [];
      list.push(item);
      futuresBySymbol.set(name, list);
    }
  }
  for (const list of futuresBySymbol.values()) {
    list.sort(function (left, right) { return parseExpiry(left.expiry) - parseExpiry(right.expiry); });
  }
  return { cashBySymbol: cashBySymbol, futuresBySymbol: futuresBySymbol };
}

function makeResolvedInstruments(maps, symbols) {
  const instruments = [];
  const missing = [];
  for (const rawSymbol of symbols) {
    const symbol = String(rawSymbol).trim().toUpperCase();
    if (!symbol) continue;
    const cash = maps.cashBySymbol.get(symbol);
    const futureList = maps.futuresBySymbol.get(symbol) || [];
    const future = futureList[0];
    if (!cash || !future) {
      missing.push(symbol + ((!cash && !future) ? " (cash and future not found)" : !cash ? " (cash scrip not found)" : " (future contract not found)"));
      continue;
    }
    instruments.push({
      symbol: symbol,
      cashToken: String(cash.token),
      cashTradingSymbol: String(cash.symbol),
      futureToken: String(future.token),
      futureTradingSymbol: String(future.symbol),
      futureExpiry: String(future.expiry)
    });
  }
  return { instruments: instruments, missing: missing };
}

function quoteList(payload) {
  const data = payload && payload.data;
  if (data && Array.isArray(data.fetched)) return data.fetched;
  if (Array.isArray(data)) return data;
  return [];
}

function overallQuantityTotals(quote) {
  const buyQty = numberOrNull(quote && quote.totBuyQuan);
  const sellQty = numberOrNull(quote && quote.totSellQuan);
  if (buyQty === null || sellQty === null) return null;
  return { bidQty: buyQty, askQty: sellQty, netQty: buyQty - sellQty };
}

function wait(milliseconds) {
  return new Promise(function (resolve) { setTimeout(resolve, milliseconds); });
}

async function fetchQuoteBatch(instruments, angelSession) {
  const exchangeTokens = {
    NSE: instruments.map(function (item) { return item.cashToken; }),
    NFO: instruments.map(function (item) { return item.futureToken; })
  };
  return await fetchJson(QUOTE_URL, {
    method: "POST",
    body: JSON.stringify({ mode: "FULL", exchangeTokens: exchangeTokens })
  }, angelSession);
}

function createQuoteRequestPacer() {
  return async function requestQuote(instruments, angelSession) {
    if (lastQuoteRequestStartedAt) {
      const delay = MIN_REQUEST_GAP_MS - (Date.now() - lastQuoteRequestStartedAt);
      if (delay > 0) await wait(delay);
    }
    lastQuoteRequestStartedAt = Date.now();
    return fetchQuoteBatch(instruments, angelSession);
  };
}

export async function resolveAngelOneInstruments(watchlistConfig) {
  const master = await getInstrumentMaster();
  const maps = buildInstrumentMaps(master);
  let requestedSymbols;
  if (watchlistConfig.mode === "all_nse_fo_stocks") {
    requestedSymbols = Array.from(maps.futuresBySymbol.keys())
      .filter(function (symbol) { return maps.cashBySymbol.has(symbol); })
      .sort();
  } else {
    requestedSymbols = (watchlistConfig.symbols || []).map(function (symbol) { return String(symbol).toUpperCase(); });
  }

  const resolved = makeResolvedInstruments(maps, requestedSymbols);
  if (!resolved.instruments.length) {
    throw new Error("No watchlist stocks with both cash and current futures contracts were found.");
  }
  return { ...resolved, symbols: requestedSymbols };
}

export async function loadAngelOneQuotes(watchlistConfig, angelSession) {
  if (!angelSession || !angelSession.status().authenticated) throw new Error("Sign in to Angel One to load order-book data.");

  const resolved = await resolveAngelOneInstruments(watchlistConfig);
  const requestedSymbols = resolved.symbols;

  const quoteByToken = new Map();
  const failedBatchSymbols = [];
  let firstBatchError = null;
  let consecutiveInvalidApiKeyFailures = 0;
  let successfulBatches = 0;
  const batches = [];
  for (let index = 0; index < resolved.instruments.length; index += SYMBOLS_PER_REQUEST) {
    batches.push(resolved.instruments.slice(index, index + SYMBOLS_PER_REQUEST));
  }
  const requestQuote = createQuoteRequestPacer();

  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    try {
      const payload = await requestQuote(batch, angelSession);
      if (payload.status === false || payload.status === "false" || payload.success === false || payload.success === "false") {
        const reason = String(payload.message || payload.errorMessage || "").trim();
        const errorCode = String(payload.errorcode || "").trim();
        if (/invalid\s*api\s*key/i.test(reason) || errorCode.toUpperCase() === "AG8004") {
          const invalidKeyError = new Error("Angel One rejected the market-data API key" + (errorCode ? " (" + errorCode + ")" : "") + ". Sign in again and confirm you entered the SmartAPI API Key, not the API Secret.");
          invalidKeyError.code = "ANGEL_INVALID_API_KEY";
          throw invalidKeyError;
        }
        throw new Error(reason
          ? "Angel One rejected the quote request: " + reason + (errorCode ? " (" + errorCode + ")" : "")
          : "Angel One did not return a successful market-data response.");
      }
      for (const quote of quoteList(payload)) {
        const token = String(quote.symbolToken || quote.symboltoken || "");
        if (token) quoteByToken.set(token, quote);
      }
      successfulBatches += 1;
      consecutiveInvalidApiKeyFailures = 0;
    } catch (error) {
      if (!firstBatchError) firstBatchError = error && error.message ? error.message : "Angel One quote request failed.";
      if (error && error.code === "ANGEL_INVALID_API_KEY") {
        consecutiveInvalidApiKeyFailures += 1;
        if (!angelSession.status().authenticated || (!successfulBatches && consecutiveInvalidApiKeyFailures >= 2)) throw error;
      } else {
        consecutiveInvalidApiKeyFailures = 0;
      }
      failedBatchSymbols.push(...batch.map(function (item) { return item.symbol; }));
    }
  }

  if (!successfulBatches) {
    throw new Error(firstBatchError || "Angel One rejected all quote batches.");
  }
  if (!quoteByToken.size) {
    throw new Error("Angel One accepted the quote requests but returned no instrument quotes.");
  }

  const quotes = [];
  const failedSet = new Set(failedBatchSymbols);
  for (const instrument of resolved.instruments) {
    const cash = quoteByToken.get(instrument.cashToken);
    const future = quoteByToken.get(instrument.futureToken);
    if (!cash || !future) {
      const failedBatch = failedSet.has(instrument.symbol);
      quotes.push({
        symbol: instrument.symbol,
        unavailableReason: failedBatch ? "Quote batch failed" : !cash && !future ? "Cash and futures quote missing" : !cash ? "Cash quote missing" : "Futures quote missing"
      });
      continue;
    }
    const cashDepth = overallQuantityTotals(cash);
    const futuresDepth = overallQuantityTotals(future);
    if (!cashDepth || !futuresDepth) {
      quotes.push({ symbol: instrument.symbol, unavailableReason: "Overall buy/sell totals are missing for cash or futures" });
      continue;
    }
    quotes.push({
      symbol: instrument.symbol,
      price: numberOrNull(cash.ltp),
      futurePrice: numberOrNull(future.ltp),
      close: numberOrNull(cash.close),
      percentChange: numberOrNull(cash.percentChange),
      futurePercentChange: numberOrNull(future.percentChange),
      cash: cashDepth,
      futures: futuresDepth,
      futureContract: instrument.futureTradingSymbol,
      futureExpiry: instrument.futureExpiry,
      sourceTime: cash.exchFeedTime || cash.exchTradeTime || null
    });
  }

  const quoteTimes = quotes.map(function (quote) { return quote.sourceTime; }).filter(Boolean);
  return {
    quotes: quotes,
    symbols: requestedSymbols,
    missingInstruments: resolved.missing,
    failedBatchCount: batches.length - successfulBatches,
    failedBatchMessage: firstBatchError,
    sourceTime: quoteTimes[0] || new Date().toISOString()
  };
}

function candleError(payload, httpStatus, headers) {
  const reason = String(payload && (payload.message || payload.errorMessage) || "").trim();
  const errorCode = String(payload && (payload.errorcode || payload.errorCode) || "").trim();
  const error = new Error("Angel One historical candle request failed"
    + (reason ? ": " + reason : "")
    + (errorCode ? " (" + errorCode + ")" : httpStatus ? " (HTTP " + httpStatus + ")" : "") + ".");
  error.providerHttpStatus = Number(httpStatus) || null;
  error.providerErrorCode = errorCode;
  const retryAfter = headers && typeof headers.get === "function" ? headers.get("Retry-After") : null;
  const retryAfterSeconds = Number(retryAfter);
  const retryAfterDate = Date.parse(String(retryAfter || ""));
  error.retryAfterMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
    ? retryAfterSeconds * 1000
    : Number.isFinite(retryAfterDate) ? Math.max(0, retryAfterDate - Date.now()) : 0;
  if (/invalid\s*api\s*key/i.test(reason) || errorCode.toUpperCase() === "AG8004") error.code = "ANGEL_INVALID_API_KEY";
  else if (Number(httpStatus) === 429 || /rate.?limit|exceeding access rate|too many requests/i.test(reason)
      || errorCode.toUpperCase() === "AB1021") error.code = "ANGEL_HISTORY_RATE_LIMIT";
  else if (Number(httpStatus) === 401 || Number(httpStatus) === 403) error.code = "ANGEL_HISTORY_ACCESS_REJECTED";
  return error;
}

async function waitForOpeningRangeRequestSlot() {
  if (lastCandleRequestStartedAt) {
    const delay = MIN_CANDLE_REQUEST_GAP_MS - (Date.now() - lastCandleRequestStartedAt);
    if (delay > 0) await wait(delay);
  }
  lastCandleRequestStartedAt = Date.now();
}

async function fetchOpeningRangeCandles(instrument, date, angelSession, shouldContinue) {
  const response = await angelSession.request(CANDLE_URL, {
    method: "POST",
    skipAuthRefreshOnForbidden: true,
    isRequestStillValid: shouldContinue,
    beforeRequest: waitForOpeningRangeRequestSlot,
    body: JSON.stringify({
      exchange: "NSE",
      symboltoken: instrument.cashToken,
      interval: "ONE_MINUTE",
      fromdate: date + " 09:15",
      todate: date + " 09:21"
    })
  });
  let payload;
  try {
    payload = JSON.parse((await response.text()).replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("Angel One returned unreadable historical candle data for " + instrument.symbol + ".");
  }
  const failed = !response.ok || payload.status === false || payload.status === "false"
    || payload.success === false || payload.success === "false";
  if (failed) throw candleError(payload, response.status, response.headers);
  if (!Array.isArray(payload.data)) throw new Error("Angel One returned no candle list for " + instrument.symbol + ".");
  return payload.data;
}

function summarizeOpeningCandles(symbol, date, candles) {
  const from = Date.parse(date + "T09:15:00+05:30");
  const until = Date.parse(date + "T09:21:00+05:30");
  let high = null;
  let low = null;
  let highAt = null;
  let lowAt = null;
  for (const candle of candles) {
    if (!Array.isArray(candle) || candle.length < 5) continue;
    const timestamp = Date.parse(String(candle[0] || ""));
    const candleHigh = numberOrNull(candle[2]);
    const candleLow = numberOrNull(candle[3]);
    if (!Number.isFinite(timestamp) || timestamp < from || timestamp >= until
        || candleHigh === null || candleLow === null || candleHigh <= 0 || candleLow <= 0) continue;
    if (high === null || candleHigh > high) {
      high = candleHigh;
      highAt = new Date(timestamp).toISOString();
    }
    if (low === null || candleLow < low) {
      low = candleLow;
      lowAt = new Date(timestamp).toISOString();
    }
  }
  return high === null || low === null
    ? { symbol: symbol, captured: false, reason: "Angel One returned no one-minute candles from 09:15 to 09:20 IST." }
    : { symbol: symbol, captured: true, high: high, low: low, highAt: highAt, lowAt: lowAt };
}

export async function loadAngelOneOpeningRangeHistory(instruments, date, symbolsToFetch, angelSession, onResult, onError, shouldContinue) {
  if (!angelSession || !angelSession.status().authenticated) throw new Error("Sign in to Angel One to load opening-range history.");
  const pending = new Set((Array.isArray(symbolsToFetch) ? symbolsToFetch : []).map(function (symbol) { return String(symbol).toUpperCase(); }));
  const instrumentBySymbol = new Map((Array.isArray(instruments) ? instruments : []).map(function (item) { return [item.symbol, item]; }));
  let attempted = 0;
  let failed = 0;
  let stoppedReason = null;
  const reportError = async function (symbol, error, retryInMs) {
    if (!onError) return;
    const message = error && error.message ? error.message : "Angel One historical request failed.";
    await onError(symbol, message, retryInMs ? { retrying: true, retryInMs: retryInMs } : null);
  };
  const waitForRetry = async function (delay) {
    const deadline = Date.now() + delay;
    while (Date.now() < deadline) {
      if (shouldContinue && !shouldContinue()) return false;
      await wait(Math.min(1000, deadline - Date.now()));
    }
    return !shouldContinue || shouldContinue();
  };

  historyLoop: for (const symbol of pending) {
    if (shouldContinue && !shouldContinue()) {
      stoppedReason = "Angel One session changed; the history load was paused.";
      break;
    }
    const instrument = instrumentBySymbol.get(symbol);
    if (!instrument) continue;
    let transientRetries = 0;
    let rateLimitRetries = 0;
    let symbolFinished = false;
    while (!symbolFinished) {
      if (shouldContinue && !shouldContinue()) {
        stoppedReason = "Angel One session changed; the history load was paused.";
        break historyLoop;
      }
      try {
        const candles = await fetchOpeningRangeCandles(instrument, date, angelSession, shouldContinue);
        if (shouldContinue && !shouldContinue()) {
          stoppedReason = "Angel One session changed; the history load was paused.";
          break historyLoop;
        }
        const result = summarizeOpeningCandles(symbol, date, candles);
        if (onResult) await onResult(symbol, result);
        symbolFinished = true;
      } catch (error) {
        if (shouldContinue && !shouldContinue()) {
          stoppedReason = "Angel One session changed; the history load was paused.";
          break historyLoop;
        }
        const message = error && error.message ? error.message : "Angel One historical request failed.";
        if (error && error.code === "ANGEL_HISTORY_RATE_LIMIT") {
          rateLimitRetries += 1;
          const backoff = Math.min(CANDLE_RATE_LIMIT_RETRY_MS * (2 ** (rateLimitRetries - 1)), CANDLE_RATE_LIMIT_MAX_BACKOFF_MS);
          const delay = Math.max(Number(error.retryAfterMs) || 0, backoff) + Math.floor(Math.random() * 5001);
          await reportError(symbol, error, delay);
          if (!await waitForRetry(delay)) {
            stoppedReason = "Angel One session changed; the history load was paused.";
            break historyLoop;
          }
          continue;
        }
        if (error && ["ANGEL_INVALID_API_KEY", "ANGEL_SESSION_EXPIRED", "ANGEL_HISTORY_ACCESS_REJECTED"].includes(error.code)) {
          failed += 1;
          await reportError(symbol, error);
          stoppedReason = message;
          break historyLoop;
        }
        if (transientRetries < CANDLE_TRANSIENT_RETRY_DELAYS_MS.length) {
          const delay = CANDLE_TRANSIENT_RETRY_DELAYS_MS[transientRetries];
          transientRetries += 1;
          await reportError(symbol, error, delay);
          if (!await waitForRetry(delay)) {
            stoppedReason = "Angel One session changed; the history load was paused.";
            break historyLoop;
          }
          continue;
        }
        failed += 1;
        await reportError(symbol, error);
        symbolFinished = true;
      }
    }
    attempted += 1;
  }
  return { attempted: attempted, failed: failed, stoppedReason: stoppedReason };
}

