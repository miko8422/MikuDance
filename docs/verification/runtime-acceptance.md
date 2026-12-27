# Runtime acceptance

This record covers the `rex` branch migration of Manager CLI, Manager sync,
the Lark Runtime adapter and the package entrypoint.

## Passing checks

- `npm run runtime:check`
- `npm run runtime:test` with 2 files and 11 tests passing
- migrated Manager/Lark targeted suite with 6 files and 41 tests passing
- `npm run runtime:build`
- loopback smoke test for `/api/runtime/health` and provider discovery

## Full repository suite

`npm test` was started, but the legacy daemon suite did not complete in this
managed macOS environment. The observed failures are concentrated in old
daemon, dashboard, tmux and loopback integration tests. Examples include
`tmux new-session ... Operation not permitted`, 30-second loopback HTTP
timeouts, and npm cache `EPERM` errors caused by root-owned files under
`~/.npm`. The command was stopped after these environment failures continued.

The Runtime acceptance suite above is independent of that legacy daemon path.
The old daemon and its product-specific Lark dispatcher remain in the source
tree as a legacy surface. The package start command and the migrated Manager
and Lark entrypoints use the Runtime API.

## Re-run cell

```bash
# Runtime compile, unit acceptance and migrated Manager/Lark checks
npm run runtime:check
npm run runtime:test
npx vitest run --project unit \
  test/manager-cli.test.ts \
  test/manager-commands.test.ts \
  test/manager-users.test.ts \
  test/manager-groups-executors.test.ts \
  test/manager-memory-lifecycle.test.ts \
  test/manager-role-emoji.test.ts
npm run runtime:build

# Runtime HTTP smoke test. Run this on a host that permits loopback listeners.
rm -rf /tmp/miku-runtime-acceptance
MIKUBOT_RUNTIME_DATA_DIR=/tmp/miku-runtime-acceptance \
MIKUBOT_RUNTIME_PORT=18768 \
node dist/runtime-server.js > /tmp/miku-runtime-server.log 2>&1 &
runtime_pid=$!
sleep 2
curl -fsS http://127.0.0.1:18768/api/runtime/health
MIKUBOT_RUNTIME_DATA_DIR=/tmp/miku-runtime-acceptance node dist/runtime-cli.js providers
kill "$runtime_pid"
wait "$runtime_pid" 2>/dev/null || true

# Full legacy repository suite. It requires tmux, loopback sockets and a
# writable npm cache on the local host.
npm test
```
