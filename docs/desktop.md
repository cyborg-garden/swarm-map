# Desktop app

Swarm Map ships as a desktop app for macOS (DMG), Windows (installer) and Linux
(AppImage and deb). The app is the same server a headless install runs, started
in the background, with one window pointed at it. Docker still does the work:
install Docker Desktop, OrbStack or Docker Engine first.

A headless host (an always-on Mac or Linux box) is still best served by the
[server install](../README.md#running-on-a-server). The desktop app suits a
laptop or workstation where you want Swarm Map without a checkout or a terminal.

## What the app does for you

- **Signs you in.** The app creates the operator token on first run and signs
  its own window in. There is no token to find or paste.
- **Finds Docker.** Apps started from Finder or a desktop menu get a bare
  `PATH`. The app adds the usual Docker, OrbStack and Homebrew locations.
- **Keeps its port.** The first run takes port 3002, or the next free port up
  to 3012, and every later run uses the same one. Agents are created with that
  port in their configuration, so the app refuses to start on a different port
  and tells you the port is busy instead.
- **Shares your data.** State lives in `~/.hermes-swarm-map`, the same place a
  server install uses, so the app lists existing agents.

Run one Swarm Map per data directory. The app refuses to start on a port that
already answers, but a server install on another port is invisible to it, and
two servers over the same data both run the startup repairs and schedulers.

Agents call back on the port that was in use when they were created. To take
over agents from a server install, give the app that install's port with
`SWARM_MAP_DESKTOP_PORT`.

## Network exposure

The server never listens on the local network by default.

On macOS and Windows it listens on `127.0.0.1`. Docker Desktop and OrbStack
forward `host.docker.internal` to the host's loopback, so agents still reach
their policy endpoint.

On Linux with Docker Engine it listens on the address of the default Docker
bridge (`docker0`, usually `172.17.0.1`), which containers and the host reach
and which no other machine is routed to by default. Linux answers for a local
address on any interface, so a machine on the same network that adds its own
route to the bridge address can still reach it: keep a host firewall on an
untrusted network. Without that bridge the server listens on `127.0.0.1`.

Set `SWARM_MAP_DESKTOP_HOST` to choose the address yourself. On any address
other machines can reach, the few routes agents call without a session (their
policy read, the admin and group checks, and the group-invite approval) are
reachable from those machines too, over plain HTTP.

## Files

The app keeps its own files in the per-user application data directory:

| OS | Directory |
| --- | --- |
| macOS | `~/Library/Application Support/Swarm Map` |
| Windows | `%APPDATA%\Swarm Map` |
| Linux | `~/.config/Swarm Map` |

| File | Purpose |
| --- | --- |
| `operator-token` | The operator token (owner-only). Use it to sign in from a browser or to call the API. |
| `desktop.json` | The port the app uses. |
| `swarm-map.env` | Optional. `KEY=value` lines passed to the server: the settings a checkout keeps in `.env`. |
| `logs/server.log` | Server output. |

`swarm-map.env` accepts every variable in [`.env.example`](../.env.example),
plus two of its own:

| Variable | Effect |
| --- | --- |
| `SWARM_MAP_DESKTOP_PORT` | Use this port instead of the saved one. |
| `SWARM_MAP_DESKTOP_HOST` | Listen on this address. |

## Limits

- **Swarm Map runs while the app is open.** Closing the window stops the
  server. Agents keep running in Docker, but the dashboard, the API, the
  scheduled integrity checks and the policy endpoint agents call are all down
  until the app starts again. Use a server install for an always-on fleet.
- **Unsigned builds.** macOS builds carry an ad-hoc signature and are not
  notarized, and Windows builds are not signed. macOS asks you to approve the
  app in System Settings → Privacy & Security on first launch. Windows
  SmartScreen shows a warning with a "Run anyway" option.
- **No auto-update.** Install a newer build over the old one.
- **Windows is build-tested only.** The installer is built and the packaged app
  starts in CI. Agent operations on a Windows host have no test coverage.
- **The Intel Mac build is untested.** CI builds it and runs only the Apple
  Silicon one.
- **Prefer the deb on Ubuntu 24.04 and newer.** Ubuntu restricts the sandbox an
  AppImage's browser engine needs, and an AppImage mounts at a new path on each
  launch, which the Signal deploy records as its build location.
- **Hermes agents only.** The second agent runtime Swarm Map supports, the
  [door runtime](runtimes.md), starts from source files the app does not ship.
  Use a checkout for it.

## Building

```bash
npm ci                      # the app, at the repo root
cd desktop
npm ci                      # Electron and electron-builder
npm run dist                # build the server, stage it, build installers
```

Installers land in `desktop/dist/`. `npm run pack` stops at the unpacked app,
which is faster when you only want to run it.

The build has three parts:

1. `scripts/stage-server.mjs` runs `next build` with `SWARM_MAP_DESKTOP=1`,
   which switches on Next's standalone output, then copies the compiled server,
   its dependencies, `public/` and `infra/` to `desktop/build/server`. It copies
   by allowlist and removes every `.env*` file, so an installer never carries a
   developer's secrets.
2. `electron-builder` packages the shell (`main.cjs`, `lib/runtime.cjs`).
3. `scripts/after-pack.cjs` places the staged server in the app's resources.

Release installers come from CI. A build on your own machine embeds the
absolute path of your checkout in the server's configuration.

Build each OS on that OS. The [`desktop` workflow](../.github/workflows/desktop.yml)
does this on every tag and uploads the installers as workflow artifacts.

### Smoke test

`SWARM_MAP_DESKTOP_SMOKE=1` starts the app without a visible window, checks that
the SQLite binary loads through the server's own module path, that the auth gate refuses a request with no session,
and that the window's own session is signed in, then prints `SMOKE OK` and
exits. Point it away from real data when you run it by hand:

```bash
SWARM_MAP_DESKTOP_SMOKE=1 \
SWARM_MAP_DESKTOP_USER_DATA=/tmp/sm-ud DATA_DIR=/tmp/sm-data \
  "dist/mac-arm64/Swarm Map.app/Contents/MacOS/Swarm Map"
```
