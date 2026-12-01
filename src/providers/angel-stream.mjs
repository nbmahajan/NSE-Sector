import { resolveAngelOneInstruments } from "./angel-one.mjs";

const STREAM_URL = "wss://smartapisocket.angelone.in/smart-stream";
const SNAP_QUOTE_MODE = 3;
const NSE_CM = 1;
const NSE_FO = 2;
const MAX_SUBSCRIPTIONS = 1000;

function readPrice(buffer, offset) {
  return Number(buffer.readBigInt64LE(offset)) / 100;
}

function readToken(buffer) {
  return buffer.subarray(2, 27).toString("ascii").replace(/\0/g, "").trim();
}

function decodeSnapQuote(buffer) {
  if (buffer.length < 123 || buffer[0] !== SNAP_QUOTE_MODE) return null;
  const exchangeType = buffer[1];
  if (exchangeType !== NSE_CM && exchangeType !== NSE_FO) return null;
  const token = readToken(buffer);
  if (!token) return null;
  const buyQty = buffer.readDoubleLE(75);
  const sellQty = buffer.readDoubleLE(83);
  const price = readPrice(buffer, 43);
  const close = readPrice(buffer, 115);
  const exchangeTimestamp = Number(buffer.readBigInt64LE(35));
  if (![buyQty, sellQty, price, close].every(Number.isFinite)) return null;
  return {
    exchangeType: exchangeType,
    token: token,
    timestamp: exchangeTimestamp > 0 ? exchangeTimestamp : Date.now(),
    price: price,
    close: close,
    percentChange: close ? ((price - close) / close) * 100 : null,
    totals: { bidQty: buyQty, askQty: sellQty, netQty: buyQty - sellQty }
  };
}

function socketBinaryBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

export async function createAngelOneStream(watchlistConfig, angelSession, onTick, onStatus) {
  const instruments = await resolveAngelOneInstruments(watchlistConfig);
  const tokenMap = new Map();
  const cashTokens = [];
  const futureTokens = [];
  for (const instrument of instruments.instruments) {
    tokenMap.set(NSE_CM + ":" + instrument.cashToken, { symbol: instrument.symbol, side: "cash" });
    tokenMap.set(NSE_FO + ":" + instrument.futureToken, { symbol: instrument.symbol, side: "futures" });
    cashTokens.push(instrument.cashToken);
    futureTokens.push(instrument.futureToken);
  }
  const subscriptionCount = cashTokens.length + futureTokens.length;
  if (subscriptionCount > MAX_SUBSCRIPTIONS) {
    throw new Error("This watchlist exceeds Angel One’s 1,000-token live-stream limit.");
  }
  if (typeof globalThis.WebSocket !== "function") {
    throw new Error("This Node.js version does not include WebSocket support. Use Node.js 22.4 or newer.");
  }

  let socket = null;
  let heartbeatTimer = null;
  let reconnectTimer = null;
  let stopped = false;
  let connected = false;
  let retryDelay = 2000;

  function clearTimers() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    heartbeatTimer = null;
    reconnectTimer = null;
  }

  function reconnect() {
    if (stopped || reconnectTimer) return;
    const delay = retryDelay;
    retryDelay = Math.min(30000, retryDelay * 2);
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  async function connect() {
    if (stopped) return;
    if (typeof angelSession.streamCredentials !== "function") {
      onStatus("error", "Angel One streaming credentials are unavailable.");
      return;
    }
    try {
      const credentials = await angelSession.streamCredentials();
      if (stopped) return;
      const streamUrl = new URL(STREAM_URL);
      streamUrl.searchParams.set("clientCode", credentials.clientCode);
      streamUrl.searchParams.set("feedToken", credentials.feedToken);
      streamUrl.searchParams.set("apiKey", credentials.apiKey);
      socket = new WebSocket(streamUrl.toString());
      socket.binaryType = "arraybuffer";
      onStatus("connecting", "Connecting to Angel One live market feed.");

      socket.addEventListener("open", function () {
        if (stopped || !socket) return;
        const tokenList = [];
        if (cashTokens.length) tokenList.push({ exchangeType: NSE_CM, tokens: cashTokens });
        if (futureTokens.length) tokenList.push({ exchangeType: NSE_FO, tokens: futureTokens });
        socket.send(JSON.stringify({
          correlationID: Math.random().toString(36).slice(2, 12).padEnd(10, "0"),
          action: 1,
          params: { mode: SNAP_QUOTE_MODE, tokenList: tokenList }
        }));
        connected = false;
        onStatus("connecting", "Angel One live feed connected; subscribing to quotes.");
        heartbeatTimer = setInterval(function () {
          if (socket && socket.readyState === WebSocket.OPEN) socket.send("ping");
        }, 25000);
      });

      socket.addEventListener("message", function (event) {
        if (typeof event.data === "string") {
          try {
            const response = JSON.parse(event.data);
            if (response && (response.status === false || response.success === false || response.errorCode || response.errorcode)) {
              onStatus("reconnecting", "Angel One rejected the live-feed subscription; retrying with REST backup.");
              if (socket && socket.readyState === WebSocket.OPEN) socket.close();
            }
          } catch { /* Text heartbeat replies are not market-data packets. */ }
          return;
        }
        const buffer = socketBinaryBuffer(event.data);
        if (!buffer) return;
        const packet = decodeSnapQuote(buffer);
        if (!packet) return;
        const mapped = tokenMap.get(packet.exchangeType + ":" + packet.token);
        if (!mapped) return;
        if (!connected) {
          connected = true;
          retryDelay = 2000;
          onStatus("connected", "Angel One live market feed is delivering ticks.");
        }
        onTick({ ...mapped, ...packet });
      });

      socket.addEventListener("error", function () {
        if (!stopped) onStatus("reconnecting", "Angel One live feed disconnected; retrying and checking REST quotes as backup.");
      });

      socket.addEventListener("close", function () {
        connected = false;
        clearTimers();
        socket = null;
        if (stopped) return;
        onStatus("reconnecting", "Angel One live feed disconnected; retrying and checking REST quotes as backup.");
        reconnect();
      });
    } catch {
      connected = false;
      onStatus("reconnecting", "Angel One live feed could not connect; retrying and checking REST quotes as backup.");
      reconnect();
    }
  }

  const controller = {
    isConnected: function () { return connected; },
    stop: function () {
      stopped = true;
      connected = false;
      clearTimers();
      const activeSocket = socket;
      socket = null;
      if (activeSocket && activeSocket.readyState < WebSocket.CLOSING) activeSocket.close();
    }
  };

  connect();
  return controller;
}
