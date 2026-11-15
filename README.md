# MCP Server Wrapper (No Trade Executions) for LLM Integration

## Overview
This Node.js application serves as an MCP (Model Context Protocol) Server wrapper that integrates with Perplexity or other Large Language Models (LLMs) to provide inference capabilities for portfolio rebalancing. It runs inside a Docker container, ensuring easy deployment and scalability. This wrapper does not execute trades directly but instead supports generating portfolio rebalancing signals using state-of-the-art LLM-powered inference.

## Features
- Runs as an MCP Server in a Docker container
- Connects to LLM inference APIs like Perplexity or any other supported LLM
- Provides portfolio rebalancing recommendations based on LLM-generated analytics
- No trade execution; the system focuses on signal generation and analytics
- Modular and extensible Node.js codebase for easy customization

## Prerequisites
- Docker installed on your host machine
- Node.js (for local development and build)
- Perplexity desktop app
- Configuration of API keys or tokens for the icici breeze api
## Getting Started

### Build and Run with Docker
1. Clone My repository:

2. Build the Docker image:
    
    docker build -t breeze-mcp-server .
    
    or   

3. Run the container:

    docker compose up

# Note: Replace the environment variable values in the docker-compose.yml

## References
- MCP Protocol and Server concepts
- Integration with Perplexity and other LLM APIs
- Portfolio rebalancing strategies with AI inference
- Perplexity Local MCP integration

## Architecture

- **Node.js MCP Server**: Implements MCP Protocol for communication.
- **LLM Integration Module**: Handles calls to external LLMs such as Perplexity for inference.
- **Docker Container**: Provides isolated, reproducible run environment.
- **No Direct Trading**: The application delivers signals only; execution is done externally.

## Development

### Running Locally
1. Install dependencies:
    
    npm install

2. Start the application:

    npm start

### Testing
Run tests with:

    npx @modelcontextprotocol/inspector node dist/index.js

# Connecting a Locally Running MCP to Perplexity

###  Configure Perplexity to Connect to MCP
1. Go to below path
    Settings -> Connectors -> + Add Connector
2. Provide a Name "Icici" so your LLM targets the mcp 
3. Under advanced tab  
    ### Copy paste the perplexity.config.json content in Advanced tab in connectors 
    ### Update your Perplexity environment variables to point to your MCP instance
4. Save and exit. You should be able to see your MCP showing runnng with number of tools.

###  Start Using and happy trading 

Once connected, you can use Perplexity to send commands and queries to your local MCP seamlessly. and you should be able to see the mcp under sources

# Note: Replace the environment variable values in perplexity.config.json

## Session management & auto-login (PINS and Non-PINS)

The server supports two Breeze accounts: the default **Non-PINS** account and a **PINS** account. Each has its own API key, secret, and session token.

### Setup

1. Copy the template and lock down the file:
   ```sh
   cp .env.example .env
   chmod 600 .env
   ```
2. Fill in `BREEZE_API_KEY`, `BREEZE_API_SECRET`, `BREEZE_USER_ID`, `BREEZE_PASSWORD`, and `BREEZE_TOTP_SECRET`. For the PINS account, fill in the `_PINS` variables. Any `_PINS` value left blank falls back to the default one, so use this only if both accounts share one ICICI login.
3. One-time install:
   ```sh
   npm install
   npx playwright install chromium
   ```
4. First test, watching the browser:
   ```sh
   npm run login -- --account all --headed
   ```
   This fills `BREEZE_SESSION_TOKEN` and `BREEZE_SESSION_TOKEN_PINS` in `.env`.

### Login CLI flags

| Command | Effect |
|---|---|
| `npm run login -- --account all` | Log in to both accounts (or `--account default` / `--account pins`) |
| `--check` | Validate existing session tokens only. Logs in nothing. |
| `--force` | Log in even if the current session is still valid |
| `--headed` | Show the browser window (default is headless, per `BREEZE_AUTOLOGIN_HEADLESS`) |
| `--discover` | With a single `--account`: run the flow and write a sanitized post-OTP page report to `logs/` (saves nothing) |
| `--reset-mode` | Clear the detected exclusive-session mode and exit |

### How the MCP server keeps sessions alive

- **Startup check:** validates each session when the server starts.
- **Keep-alive:** re-checks every `BREEZE_KEEPALIVE_MINUTES` (default 30).
- **Auto re-login:** on an authentication error, logs in again if `BREEZE_AUTO_LOGIN=true`.
- **Lockout protection:**
  - After any failed login, retries back off for at least 15 minutes.
  - After a wrong-password error, auto-login is disabled until `.env` changes. This prevents account lockout.

### MCP tools

- `get_session_status`: shows whether each account's session is valid and when it expires.
- `refresh_session`: forces a re-login for one or both accounts.
- `preview_order`: preview an order before it is placed (confirm exact behaviour against the implementation).
- `switch_account`: switches the active account and auto-logs-in if that account has no valid session.

### Security

- `.env` holds your password and TOTP secret. Keep it `chmod 600` and never commit it. `.env` is already in `.gitignore`.
- Anyone with a copy of `.env` can generate your login codes and sign in as you. Store the TOTP secret only if you accept that risk.
- `NODE_TLS_REJECT_UNAUTHORIZED=0` disables TLS certificate checks. It is an existing setting; remove it if your environment does not need it.

### Shared browser

The image no longer bundles Chromium. Auto-login connects to the shared headless
browser in `../../shared-browser` (network `mcp-headless`). Start it first:
`cd ../../shared-browser && docker compose up -d --build`, then `docker compose up -d --build` here.
The container reads the token from the read-only mounted `shared-browser/.env`
(`SHARED_BROWSER_HOST`, `SHARED_BROWSER_TOKEN_FILE`); `BREEZE_BROWSER_WS` overrides both.
On the host, the CLI uses `127.0.0.1:3000` and the same token file automatically.
Each login uses a fresh context. If the shared browser is unreachable (retried for
up to 30s at startup), it falls back to a local Chromium if installed, else fails
with `BROWSER_UNAVAILABLE`. `--headed` always launches locally.

### Manual fallback

If auto-login is disabled or fails, log in through the auth daemon (Docker):

- `http://localhost:9080/login` for the default account
- `http://localhost:9080/login?account=pins` for the PINS account

### SEBI / ICICI static-IP rule

Orders must be placed from the static IP registered with ICICI. Orders sent from any other IP are rejected. Run the server from that IP, or do not place orders from it.

### PINS and account selection (fully automatic)
PINS may share the default login and API key. PINS auto-login is therefore **verified, not blocked**: after each PINS login the server fetches customer details and compares a hash fingerprint (volatile fields removed; only hashes are stored in `logs/session-state.json`) with the default account's. If identical, the PINS token is **not saved**, `same_account_detected` is set (see `get_session_status`), PINS write tools are refused, and the login backs off normally. Override only if you have verified the accounts are distinct: `BREEZE_ALLOW_IDENTICAL_ACCOUNTS=true`.

If ICICI shows an account-selection screen after OTP:
- `BREEZE_ACCOUNT_MATCH` (default) / `BREEZE_ACCOUNT_MATCH_PINS` give the text to click.
- Without them, the login auto-picks only when exactly one candidate qualifies (PINS: matches `PINS`, not `NON-PINS`; default: matches `NON-PINS`, else the only non-PINS candidate). Otherwise it fails with `ACCOUNT_SELECTION_REQUIRED` and stays disabled until the config changes.
- A sanitized description of the screen is written automatically to `logs/discover-<account>-<ts>.json` (input values blanked, password/OTP fields omitted, URL path only). Manual run: `npm run login -- --account pins --headed --discover` (never saves a token, not counted toward backoff/rate limits unless ICICI rejects credentials).

## Multiple accounts at once
- Each account has its own client (`default`, `pins`); switching `switch_account` only changes the **active** account and never tears the other client down. A token change resets only that account's client. Clients are created lazily; at startup/keep-alive a client is initialised in the background only if its token is valid.
- Read tools (`get_customer_details`, `get_funds`, `get_margins`, `get_demat_holdings`, `get_portfolio_holdings`, `get_portfolio_positions`, `get_order_list`, `get_order_detail`, `get_trade_list`, `get_trade_detail`, `gtt_order_book`) take `account: "default" | "pins" | "both"` (default: active). `both` runs in parallel and returns `{default, pins}`; one failing does not fail the other (`{error}`).
- `get_quotes`, `get_option_chain_quotes`, `get_historical_data`, `get_names`, `margin_calculator`, `preview_order` take `account: "default" | "pins"`.
- `get_account_overview {account?}` (default `both`): session status, funds, demat + portfolio holdings, positions and a summary (counts always; invested/market value totals only when every holdings row has numeric `quantity`, `average_price`, `current_market_price`; field names are unverified, otherwise `null`).
- Write tools (`place_order`, `modify_order`, `cancel_order`, `square_off`, all `gtt_*` writes) take `account: "default" | "pins"` (never `both`) and always echo `account` and `label` in the response. PINS writes are refused when `same_account_detected`.
- An expired session returns `{Status: 500, Error: "Resource not available."}`; read tools re-login on it, write tools do not (only unambiguous rejections retry).

## Exclusive-session detection and auto-switching
If logging into one account invalidates the other's token twice within 24h, `session_mode` becomes `exclusive` (persisted, with evidence in `get_session_status`). In exclusive mode:
- Using the non-live account (any tool with that `account`, or `switch_account`) logs into it automatically (single-flight, serialized) and logs the other out. Capped at **20 switches/day** and **1 per 2 minutes**; beyond that the tool returns a clear error.
- Keep-alive keeps only the live (most recently used) account alive; `account: "both"` serves the live account and reports the other as unavailable instead of flip-flopping.
- Reset: `npm run login -- --reset-mode` or `refresh_session {reset_mode: true}`.
- Hard rate guard in every mode: max 6 auto-logins per account per 24h (10 in exclusive mode so the 20 switches/day are reachable), then backoff with a message.

## Docker refresher (host MCP + container share `.env` and `logs/`)
- `src/container-main.js` runs the auth daemon (port 9080) and a refresher loop (`keepAliveOnce` 10s after start, then every `BREEZE_KEEPALIVE_MINUTES`) and writes `logs/refresher-heartbeat.json`.
- Logins take a cross-process lock `logs/login.lock` (O_EXCL, stale after 3 min); after acquiring it the token is re-read from `.env` and, if another process already refreshed it, adopted instead of logging in again. `.env` is written in place (no rename) so bind mounts keep working.
- If the heartbeat is fresher than 2x the keep-alive interval, the host server's keep-alive only checks and adopts tokens; on-demand re-login after an auth error still works (through the lock). `get_session_status.refresher` shows `{source: "container"|"self", heartbeat_at}`.
- Image: `node:20-bookworm-slim`, Playwright Chromium in `/ms-playwright`, runs as user `node`. `BREEZE_CHROMIUM_NO_SANDBOX=true` adds `--no-sandbox` (only if Chromium refuses to start); `false` forces the sandbox; unset keeps Playwright's default. `--disable-dev-shm-usage` is always passed.

## GTT orders (NFO, via signed REST)
The Node SDK has no GTT methods, so `src/gtt.js` calls `/breezeapi/api/v1/gttorder` directly using the SDK's signing scheme.

| Tool | Action |
|---|---|
| `gtt_place_three_leg` | OCO: fresh limit order + target + stoploss legs (POST) |
| `gtt_place_single_leg` | Single trigger (POST). The leg shape is not documented by ICICI, so verify your first order in `gtt_order_book` |
| `gtt_modify_order` | Modify legs (PUT), `leg_type`: `three_leg` \| `single` |
| `gtt_cancel_order` | Cancel (DELETE) |
| `gtt_order_book` | List GTTs, max 10-day range, default the last 10 days (GET, cached 30s) |

Place, modify and cancel act on **real orders** in the chosen `account` (default: active; check with `get_active_account`). The ICICI docs allow GTT on NFO only and limit prices only.

## PINS account via the ICICI website (read-only)
The Breeze API is bound to the Non-PINS account and cannot select PINS. The icicidirect.com website can (its "Select Account" switcher), and a website login does **not** invalidate the Breeze session. `src/pins-web.js` drives the shared headless browser through the website and parses three pages in Node (`src/pins-web-parsers.js`, pure functions over HTML).

| Tool | Page |
|---|---|
| `get_pins_portfolio` | `/trading/equity/portfoliodetail` (sector, symbol, qty, avg cost, CMP, P&L ...) |
| `get_pins_demat_holdings` | `/trading/equity/DematAllocation` (holdings, TOTAL row, demat id) |
| `get_pins_funds` | `/trading/equity/limit` (cash/securities allocation, limits, margins) |

- `get_account_overview` adds `pins_web` (`source: "website"`) to the PINS entry when Breeze PINS is unavailable; `get_session_status.pins_web` shows `logged_in`, `last_login_at`, `last_error`, `logins_last_24h`, `account_selected`.
- Credentials: the same `BREEZE_USER_ID` / `BREEZE_PASSWORD` / `BREEZE_TOTP_SECRET`. PINS account: `ICICI_WEB_PINS_ACCOUNT`, else the single option starting 750/650 (else error).
- Session: Playwright storageState in `logs/pins-web-state.json` (0600), reused until the site redirects to `/customer/login`. Logins use `logs/web-login.lock`, are capped at 6/24h, back off >= 15 min after a failure (exponential, max 2h) and are disabled after a credential rejection until `.env` credentials change. Bookkeeping: `logs/pins-web-meta.json`. Results are cached 45s.
- On CAPTCHA, device verification or any unknown login step it fails with a code (`CAPTCHA_REQUIRED`, `DEVICE_VERIFICATION_REQUIRED`, `LOGIN_UNEXPECTED_STEP`, `OTP_REJECTED`, ...) and writes a sanitized `logs/discover-pinsweb-*.json` (inputs blanked, no secrets). It never loops.
- Read-only guard: any navigation whose path matches `order|placeorder|trade|transfer|allocate|pledge|eatm|payout|squareoff` is refused (the three data pages are explicitly allowed) and top-level navigations to such URLs are aborted. The only controls touched are the login/OTP forms and the account-switcher dialog.
- Container keep-alive: every `ICICI_WEB_KEEPALIVE_MINUTES` (default 120, 0 = off), only if a PINS tool ran in the last 24h; it keeps 2 of the 6 daily logins in reserve.

CLI (prints JSON to stdout, logs to stderr): `npm run pins-web -- --check|--login|--portfolio|--demat|--funds [--headed] [--discover] [--force]`. `--check` never logs in; `--login --discover` runs the flow, writes sanitized reports to `logs/` and saves nothing.
