# Hourly session refresh (macOS LaunchAgent)

`com.breeze.session-refresh.plist` runs `src/login-cli.js --account all` every hour, and once at load. For each account (Non-PINS and PINS) it checks whether the session is still valid. It logs in again only if the session has expired or is invalid.

Hourly checks are cheap: one lightweight API call per account. A login (browser automation plus TOTP) happens only when a session is actually invalid.

## Install

Set up the `.env` file and run one login by hand first (see the main README), so the agent has working credentials.

```sh
cp "/Users/dilipgaganr/Devtools/Mcp Servers/icici breeze/js-api/launchd/com.breeze.session-refresh.plist" ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.breeze.session-refresh.plist
```

## Check that it is loaded

```sh
launchctl print gui/$(id -u)/com.breeze.session-refresh
```

Run it immediately, without waiting for the hour:

```sh
launchctl kickstart -k gui/$(id -u)/com.breeze.session-refresh
```

## Uninstall

```sh
launchctl bootout gui/$(id -u)/com.breeze.session-refresh
rm ~/Library/LaunchAgents/com.breeze.session-refresh.plist
```

## Logs

Output from both stdout and stderr goes to:

```sh
tail -f "/Users/dilipgaganr/Devtools/Mcp Servers/icici breeze/js-api/logs/session-refresh.log"
```

## Notes

- The plist uses absolute paths, including the Node binary at `/Users/dilipgaganr/.nvm/versions/node/v24.13.0/bin/node`. If you change Node versions, update `ProgramArguments`, then `bootout` and `bootstrap` again.
- The LaunchAgent runs only while you are logged in to macOS.
- Auto-login is subject to the same lockout protection as the MCP server. After a wrong-password error, auto-login stays disabled until `.env` changes.
- Logins must still come from the static IP registered with ICICI for orders to be placed. Session refresh itself does not change that.
