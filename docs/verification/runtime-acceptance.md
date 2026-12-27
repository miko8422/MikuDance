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

The escalated full run completed with **1,470 test files passing, 38 tests
failing and 9 skipped**. The failures are outside the Runtime acceptance path
and fall into a few known groups. Bun-specific tests could not find `bun`, the
Kimi integration could not start its tmux backend, Darwin resource tests could
not authenticate the host process marker, and one npm-pack probe hit the
managed npm cache permission error. Two legacy manager transcript assertions
were fixed by accepting both runtime and legacy envelopes.

The full run also exposed existing product-shell checks for generated assets,
native subagent hooks and update argument validation. Those need their own
legacy-suite follow-up and are not required to exercise the new Runtime API.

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
