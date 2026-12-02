# NSE Sector + Order Book Dashboard

This dashboard can run on localhost or on Render. Both use the same market-data, filtering, chart, opening-range, and Angel One session behavior. It is read-only and has no order placement controls.

## Start it

Requires Node.js 22.4 or newer for the built-in WebSocket client. No package installation or settings file is needed.

Double-click `Start Dashboard.bat` in this folder. It starts the local server and opens the dashboard in your browser. Leave the server window open while using the dashboard; press Ctrl+C there when finished. If the usual port is occupied, the app will open the address it selected instead.

You can also start it from PowerShell:

~~~powershell
Set-Location "C:\path\to\nse-sector-orderbook-dashboard"
npm start
~~~

Open the local address printed in the PowerShell window, usually `http://127.0.0.1:8765`. If that port is already in use, the app tries the next port and prints the address to use. Keep the PowerShell window open while using the dashboard. Press Ctrl+C to stop it.

On localhost, the dashboard opens its Angel One sign-in prompt at startup. On Render, first use the dashboard password page, then enter Angel One details into the dashboard sign-in form. Enter credentials into the dashboard only, never into chat:

- SmartAPI API Key (not API Secret)
- Client code
- PIN
- Current authenticator code (TOTP)

The local IP, public IP, and device MAC fields are filled automatically when possible. The public IP lookup uses ipify.org and sends only the network lookup request there; if it does not fill, enter the public IP in the expandable Network details section. These are required SmartAPI request headers.

The Angel One sign-in form sends credentials from the browser to the dashboard server. On localhost, Angel One requests come from this computer; on Render, they come from Render. Only the SmartAPI API Key entered in that form is used for login and quote requests; no Angel One key or token is read from `.env` or environment variables. The PIN and one-time authenticator code are not retained. Session tokens and the API key/client code are kept only in server memory. The dashboard stays signed in across browser refreshes and browsers using the same server. Sign out in the dashboard to clear the shared session and request Angel One logout. A local server stop or Render service restart clears its in-memory Angel One session. SmartAPI sessions may expire at midnight and may then require a fresh sign-in.

Use only an account you are eligible and authorized to access. Do not share its credentials in chat.

## What it shows

- NSE sector-index tiles with change-based green/red coloring, readable bold names, last-fetch time, and open/high/low/close details. Tiles default to biggest gain → biggest decline; the selector can reverse them or sort A–Z. Selecting a tile filters the Green, Red, and White tables to that index’s constituents. Select it again or choose **Show all symbols** to clear the filter. Use **Details** to open the index values.
- Angel One cash and nearest unexpired stock future quotes for the configured F&O universe.
- Buy and sell quantities from Angel One's overall total buy/sell fields for both cash and the nearest unexpired future.
- Click a symbol in any order-book table to open its cash and futures buy-minus-sell chart, with zero marked at the center. Charts load all readings collected by the server for the current India date. History is held in memory and clears on sign out, server restart, or India-date rollover.
- Color groups based on **cash net quantity** and **future net quantity**:
  - Green: both buy-minus-sell totals are positive.
  - Red: both totals are negative.
  - White: signs differ or either total is zero.
- Each Green, Red, and White table sorts independently by its clickable headers: symbol, LTP/day change, cash net, or nearest-future net. On narrow screens, each table has its own sort menu. Filters cover symbol, minimum/maximum LTP, whether the nearest-future LTP is above or below the cash LTP, whether cash LTP is above today's opening high or below its opening low, group, day-change sign, cash net sign, and future net sign.
- The view bar beside the result count has **Clear all** and **Refresh**. Clear all restores the default tile order, clears the selected sector and all searches/filters, and resets each table’s sort; it keeps the Angel One session and project settings. Refresh requests fresh market data.
- Source timestamps, refresh countdown, summary cards, and CSV export. When a sector is selected, the export is limited to that sector’s constituents.

Sector filtering uses official NSE Indices constituent CSV files linked from its index pages. A saved official symbol list is included so tiles work immediately after restart; the dashboard checks for updates during NSE's regular trading session and keeps a browser cache. If an update is unavailable, the saved list stays usable. NSE Indices marks the published lists as being for the last trading day of the previous month, so membership can change less often than quotes. The table filter is the intersection of index membership and symbols tracked by this dashboard, so it shows the F&O symbols available in the configured universe.

During stock-derivatives market hours (09:00–15:45 IST on trading days), Angel One data streams from SmartAPI's WebSocket Snap Quote feed for each cash symbol and its nearest unexpired future. A 10-second REST quote check is used as backup while the stream is disconnected; **Refresh now** can request a one-time fetch outside market hours or on a holiday. Live-feed values and group colors use Angel One overall total buy and sell quantities for cash and the nearest future. The dashboard checks NSE's official trading-holiday calendar before starting its scheduled feed.

## NSE index data

Sector tiles use NSE's own market indices JSON data source, following the index-list and `getIndicesData` method used in the separate NSE Accumulation research project. The displayed percentage is NSE's `pChange` value for the matching index row, rather than a value inferred from an end-of-day MCP snapshot. The research project caches NSE index data for five minutes, so this dashboard uses the same five-minute scheduled refresh, limited to 09:00–15:30 IST on NSE cash-market trading days. Angel One streams live during its stock-derivatives session, 09:00–15:45 IST, and falls back to REST checks every 10 seconds if streaming disconnects. **Refresh now** can manually fetch both sources outside their scheduled windows. The same server-side schedule is used for local and Render runs, including weekends and holidays from NSE's public trading calendar. Each tile shows the source's last-update time when NSE supplies one; a failed refresh keeps the prior values marked stale by the connection status.

The market indices endpoint is an official NSE website data path, but it is not a versioned public API contract and NSE may change it or limit requests. The dashboard also downloads constituent CSV files from the official NSE Indices site. It does not scrape HTML pages.

## Render hosting

The repository-root `render.yaml` Blueprint defines one free Node web service in Render's Singapore region, using build command `npm install`, start command `npm start`, and `/healthz` for its health check. Render uses the repository root for the service files, reads Render's `PORT`, and binds to `0.0.0.0`. On Render, the site first shows an in-page dashboard sign-in. Set `DASHBOARD_PASSWORD` to a private password of at least 12 characters; the username is `dashboard`. After sign-in, the server sets a secure, HTTP-only cookie that lasts 12 hours, avoiding repeated browser-native password prompts. Keep the password private; do not put its value in GitHub or send it in chat. The app refuses page and API access on Render until a sufficiently long password is configured.

The SmartAPI API Key (not the API Secret), client code, PIN, and current authenticator code entered on the hosted sign-in page are sent over HTTPS to the Render service. Only the API Key entered in that form is used for both login and quote requests; no Angel One key or token is read from Render environment variables. Session tokens stay in server memory and are cleared when the service restarts or sleeps. The Angel One session is shared by all browsers using this Render service; signing out in one browser signs it out for the others. Render's Free web services can spin down after 15 minutes without inbound traffic, so automatic refreshes pause while the dashboard is asleep; opening the dashboard wakes it. The service is configured as a free plan to avoid choosing a paid plan. Angel One requests come from Render's network, not your computer; if your SmartAPI key has an IP allowlist, its restrictions may need to include the service's Render outbound IP ranges.

## Change the F&O symbols

The default watchlist automatically discovers NSE cash stocks with active Angel One stock-futures contracts. For a smaller list, edit `config/watchlist.json` to:

~~~json
{"mode":"selected","symbols":["ABB","HDFCBANK"]}
~~~

The sector names used for matching are in `config/sectoral-indices.json`.

## Angel One opening-range history

The separate **Opening range** page fetches Angel One one-minute NSE cash candles for 09:15–09:20 IST, then records each symbol's highest candle high and lowest candle low. It starts automatically after Angel One sign-in. Before 09:00 IST, it loads the latest completed NSE cash-market trading day so those values are available before the market opens. At 09:00 IST on a trading day, it clears those prior-day values; today's six candles are loaded after 09:22 IST. Before that backfill, the page shows that it is waiting instead of presenting yesterday's values. On non-trading days, it loads the latest completed trading day and clears it when the next trading day starts at 09:00 IST.

Angel One's historical API accepts one instrument token per request. This project spaces requests at least 1.7 seconds apart; with about 236 symbols, a full pass takes roughly 6–7 minutes. Rate-limit responses pause and retry the same symbol with increasing cooldowns; transient network failures receive short retries. If some symbols still fail, the server automatically retries the remaining symbols with increasing delays, while the page keeps showing progress. The normal dashboard continues to refresh while history loads. Breakout matches appear as each symbol's candles finish loading; pending symbols and symbols without candles are excluded. Invalid credentials or a rejected session still require signing in again. Because Angel One applies the historical API limit per client code, avoid running simultaneous opening-range downloads from localhost and Render with the same client code.

The latest captured date is saved locally in `data/opening-range-latest.json`; the prior date is cleared at 09:00 IST on the next trading day, before that day's backfill begins. The file is excluded from Git. On Render, opening-range readings stay only in the service's memory: the server fetches them after Angel One sign-in, shares them with the Opening range page and dashboard filter, and clears them on Angel One sign-out or at the 09:00 trading-day rollover. A Render restart, deploy, or free-service spin-down also clears them; signing in again starts a fresh fetch. This behavior uses no persistent disk or paid storage.

## Official references

- [Angel One SmartAPI documentation](https://smartapi.angelone.in/docs)
- [Angel One historical candle response and one-minute interval](https://smartapi.angelone.in/docs/ResponseStructure)
- [Angel One API rate limits](https://smartapi.angelone.in/docs/MarketData)
- [NSE live market indices](https://www.nseindia.com/market-data/live-market-indices)
- [NSE Indices sectoral index pages and constituent downloads](https://www.niftyindices.com/indices/equity/sectoral-indices)
- [NSE Data Sharing & Usage Policy](https://betanseapi.nseindia.com/static/market-data/nse-data-policy)
