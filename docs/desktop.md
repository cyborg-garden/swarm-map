# Desktop app

Swarm Map ships as a desktop app for macOS (DMG), Windows (installer) and Linux
(AppImage and deb). The app is the same server a headless install runs, started
in the background, with one window pointed at it. Docker still does the work:
install Docker Desktop, OrbStack or Docker Engine first.

A headless host (an always-on Mac or Linux box) is still best served by the
[server install](../README.md#running-on-a-server). The desktop app suits a
laptop or workstation where you want Swarm Map without a checkout or a terminal.

## Installing

Each link downloads from the release marked Latest, which is the newest stable
desktop release. A link answers 404 while the repository holds no desktop
release.

| OS | Download |
| --- | --- |
| macOS, Apple Silicon | [Swarm-Map-mac-arm64.dmg](https://github.com/cyborg-garden/swarm-map/releases/latest/download/Swarm-Map-mac-arm64.dmg) |
| macOS, Intel | [Swarm-Map-mac-x64.dmg](https://github.com/cyborg-garden/swarm-map/releases/latest/download/Swarm-Map-mac-x64.dmg) |
| Windows | [Swarm-Map-windows-x64.exe](https://github.com/cyborg-garden/swarm-map/releases/latest/download/Swarm-Map-windows-x64.exe) |
| Linux, deb | [Swarm-Map-linux-x64.deb](https://github.com/cyborg-garden/swarm-map/releases/latest/download/Swarm-Map-linux-x64.deb) |
| Linux, AppImage | [Swarm-Map-linux-x64.AppImage](https://github.com/cyborg-garden/swarm-map/releases/latest/download/Swarm-Map-linux-x64.AppImage) |

The file names carry no version. The version is on the
[release page](https://github.com/cyborg-garden/swarm-map/releases/latest) and
in the app itself.

The builds are unsigned, so each OS asks before it runs one:

- **macOS.** The first launch is blocked with a message that Apple cannot
  check the app. Open System Settings → Privacy & Security, find Swarm Map
  near the bottom and choose **Open Anyway**. macOS asks once.
- **Windows.** SmartScreen shows "Windows protected your PC". Choose **More
  info**, then **Run anyway**.
- **Linux.** Install the deb with `sudo apt install ./Swarm-Map-linux-x64.deb`.
  For the AppImage, run `chmod +x Swarm-Map-linux-x64.AppImage` and start it.

[`SHA256SUMS`](https://github.com/cyborg-garden/swarm-map/releases/latest/download/SHA256SUMS)
in the same release lists the checksum of every file. Compare one before you
approve it:

```bash
shasum -a 256 Swarm-Map-mac-arm64.dmg                 # macOS
sha256sum Swarm-Map-linux-x64.deb                     # Linux
Get-FileHash Swarm-Map-windows-x64.exe                # Windows PowerShell
```

A checksum shows the download matches what the release holds. It does not
stand in for a signature.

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

Run one Swarm Map per data directory. The app refuses to start when another
Swarm Map answers on its own port or, on a first run, anywhere from 3002 to
3012. A server install on a port outside that range is invisible to it, and two
servers over the same data both run the startup repairs and schedulers.

Agents call back on the port that was in use when they were created. To take
over agents from a server install, stop that install and give the app its port
with `SWARM_MAP_DESKTOP_PORT`.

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
untrusted network. Without that bridge the server listens on `127.0.0.1`, where
agents cannot reach their policy endpoint: start Docker before the app.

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
| `operator-token` | The operator token (owner-only). Use it to sign in from a browser. When `HSM_OPERATOR_TOKEN` is set, that value is the token and this file is not used. |
| `desktop.json` | The port the app uses. |
| `swarm-map.env` | Optional. `KEY=value` lines passed to the server: the settings a checkout keeps in `.env`. |
| `logs/server.log` | Server output. `server.log.1` holds the previous 5 MB. |

A browser on the same machine reaches the app at the address it listens on:
`http://127.0.0.1:<port>`, or the Docker bridge address on Linux (see
[Network exposure](#network-exposure)).

`swarm-map.env` accepts the variables in [`.env.example`](../.env.example),
one value per line, plus two of its own:

| Variable | Effect |
| --- | --- |
| `SWARM_MAP_DESKTOP_PORT` | Use this port instead of the saved one. The app remembers it. |
| `SWARM_MAP_DESKTOP_HOST` | Listen on this address. |

The app sets `PORT`, `HOSTNAME` and `NODE_ENV` itself and ignores them in the
file. Choose the port with `SWARM_MAP_DESKTOP_PORT`.

## macOS folder access

When the agent folder (`HERMES_DIR`) or an agent's files sit in Documents,
Desktop or Downloads, macOS asks once whether Swarm Map may read that folder.
The server waits on your answer: choose **Allow**. If the app gave up waiting
and showed an error, open it again. To change the answer later, open System Settings → Privacy & Security → Files and Folders.

## Limits

- **Swarm Map runs while the app is open.** Closing the window stops the
  server. Agents keep running in Docker, but the dashboard, the API, the
  scheduled integrity checks and the policy endpoint agents call are all down
  until the app starts again. Use a server install for an always-on fleet.
- **Unsigned builds.** macOS builds carry an ad-hoc signature and are not
  notarized, and Windows builds are not signed. [Installing](#installing) says
  what each OS asks on first launch.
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
   its dependencies, and the tracked files of `infra/` (and of `public/`, when
   the repo has one) to `desktop/build/server`. It copies by allowlist, takes
   those files from git and not from disk, and removes every `.env*` file, so an installer
   never carries a developer's secrets or untracked files. Stage from a git
   checkout whose root was installed with `npm ci`.
2. `electron-builder` packages the shell (`main.cjs`, `lib/runtime.cjs`).
3. `scripts/after-pack.cjs` places the staged server in the app's resources.

Build installers for other people in CI. A build on your own machine embeds
the absolute path of your checkout in the server's configuration.

Build each OS on that OS. The [`desktop` workflow](../.github/workflows/desktop.yml)
does this on every push to `main` and every `v*` tag, and uploads the
installers as workflow artifacts, which GitHub keeps for 14 days.

### Releasing

Push a tag shaped like `v1.2.3` on the commit to release. The tag sets the
installers' version. Once all three builds pass their smoke tests, the workflow
publishes the installers and a `SHA256SUMS` file to a GitHub Release for that
tag, under the fixed names in [Installing](#installing). The release takes the
Latest flag when no published stable release has a higher version, and the
download links read the Latest release, so they serve the new build from then
on. A backport of an older version is published and leaves Latest alone.

A tag with a suffix, such as `v1.2.3-rc.1`, publishes a pre-release and leaves
Latest alone. A `v*` tag of any other shape fails the publish step. Pushes to
`main`, pull requests and manual runs publish nothing.

Any other release in this repository must leave the Latest flag alone, or the
download links break: create it with `gh release create <tag> --latest=false`.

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
