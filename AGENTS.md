<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

---

# Agent Guide — Swarm Map

## What It Is

Swarm Map (SM) — formerly Hermes Swarm Map — is an open-source admin GUI + REST API for orchestrating Hermes agent harnesses. Discover, create, configure, start/stop/restart, and audit Hermes agents running in Docker — including API keys, tool registries, model fallback chains, and memory scopes.

**The REST API is first-class.** Everything the GUI does, the API does. This means any AI agent (Claude Code, Hermes, custom scripts) can programmatically orchestrate the fleet — deploy new agents, restart harnesses, read logs, manage model cascades. See the API reference in README.md.

## Architecture

> **Where does this feature belong — in the Docker image or in HSM?** See [Image vs HSM Boundary](docs/architecture/image-vs-hsm-boundary.md) for the decision framework.

> **Touching templates, artifacts, or anything agents receive at create/update time?** Read these FIRST — there is prior design work and a hard constraint:
> - [Artifact Commons + Manifest Loader](docs/specs/2026-06-03-artifact-commons-design.md) — artifacts speak the manifest (`infra/artifacts.json`), never a hardcoded list
> - Default agent config: `lib/templates/config-yaml.ts` writes the `config.yaml` Swarm Map scaffolds into `/opt/data`
> - [Agent Updates](docs/architecture/agent-updates.md) — the two update surfaces (baked image vs hot-mounted artifacts) and the rebuild/recreate/sync verbs
> - **The no-clobber rule:** an agent's data dir is user-owned once created. Baseline templates install at create/duplicate; existing agents are updated via `POST /api/harnesses/:id/artifacts/sync` (`lib/services/artifacts-sync.ts`). That endpoint — and anything like it — must never overwrite user-added or user-modified artifacts: it installs only what's missing, and updates an existing artifact only when a content-hash lock (`.artifacts-lock.json`) proves it's unmodified. Honor that model; don't regress it to a blind copy.

**Next.js fullstack monorepo.** API routes in `app/api/` shell out to Docker via the service layer. No separate backend process — Next.js IS the backend.

**Data at `~/.hermes-swarm-map/`** (configurable via `DATA_DIR`). Holds configs, encryption key, audit logs, and standalone compose files for new agents. Not in the repo.

**Agents discovered from Docker.** Running containers named `hermes-*` are agents (the gate is `hermesAdapter.matches` in `lib/services/harness.ts`), plus any harness recorded in `harnesses.json`. The keys, tools, memory and surfaces views also scan the agents named in `SWARM_MAP_DEFAULT_HARNESSES` (comma-separated; unset means only the stock profile, `~/.hermes`). Pre-existing compose files that Swarm Map did not create (e.g. a `docker-compose.yml` inside a Hermes source checkout) are read-only — never modified.

**New agents get standalone compose.** Created via wizard or API, each gets `~/.hermes-swarm-map/compose/{name}/docker-compose.yml`. This is the only compose file Swarm Map writes.

**Designed for headless operation.** Runs on a small always-on macOS or Linux host, accessible over the network via `--hostname 0.0.0.0`. The smart dev script (`bin/dev.sh`) auto-detects free ports and kills zombie processes.

## Key Patterns

### Hermes Detection

The first-run scan (`app/api/setup/detect/route.ts`) identifies a compose file as Hermes by matching **2+ markers**:
- `command: gateway` in service definition
- Volume mount to `/opt/data`
- `x-hermes` YAML anchors
- `HERMES_REPO_URL` environment variable
- `nousresearch/hermes-agent` image reference

This works for both Docker Hub images and locally-built agents.

### Swarm Map Port Convention

The Swarm Map UI runs on **port 3002** in production (pinned — `bin/dev.sh` refuses to auto-increment when `NODE_ENV=production`). In dev mode, it defaults to 3000 and auto-increments if occupied. The port is set via the `PORT` env var.

When agents are created, `SWARM_MAP_POLICY_URL=http://host.docker.internal:${PORT}` is injected into their `.env` so they can query their own harness config via the HSM API.

### Agent Port Allocation

Never hardcode agent ports. The deploy service queries Docker directly (`docker ps --format '{{.Ports}}'`) for all used ports, then picks the next available in the Hermes range (base 8642, step 10).

### Docker Read Snapshot

`DockerService` shares each discovery read (`isAvailable`, `listComposeProjects`, `inspectContainers`, `listContainers`) for `READ_SNAPSHOT_TTL_MS` (2 seconds), so the many `list()` and `get()` calls of one request spawn one discovery. Only Docker state is shared: `harnesses.json`, persona, models and cost are read on every call. Every `DockerService` method that changes container state drops the snapshot, and so does each detached restart step when it exits. Code that runs a state-changing `docker` command without going through `DockerService` calls `services.docker.invalidateReads()` afterwards, on success and on failure. A failed read is shared like any other answer.

A read that finds an answer older than the TTL but younger than `READ_SNAPSHOT_MAX_STALE_MS` (10 seconds) returns that answer at once and starts a background refresh: async `docker` calls, `READ_REFRESH_CONCURRENCY` at a time, one refresh at a time, swapped in when the last call returns. A read with no answer held (first read, or after `invalidateReads()`) and a read whose answer has reached the 10 second limit block on Docker and return a new answer, so state right after a start, stop or restart is always current. `invalidateReads()` also discards a refresh in flight. A change made by another process shows late by at most 10 seconds plus one read; under a steady poll it shows about one poll interval late.

### Long Docker Steps

Node serves every request from one event loop, so a blocking child process (`execSync`, `execFileSync`, `spawnSync`) holds up every other request until it returns. The steps that can take seconds to minutes run through `execAsync` in `lib/services/docker.ts` (callback `execFile`, the same argv and time limit, the child killed at the limit): the image pull, `compose up`, `build`, `stop` and `down`, volume removal, one-shot containers, the build-source git sync of a rebuild, and the health waits after a deploy or a VPN move. The `DockerService` and `HarnessService` methods behind them (`start`, `stop`, `restart`, `remove`, `restartRunning`, ...) return promises; await them. `lib/services/__tests__/docker-no-blocking-sweep.test.ts` keeps blocking calls out of those methods, and `docker-event-loop.test.ts` checks that the event loop keeps running through each one. A deploy of a name that is already being deployed in this process gets a 409. Short reads (the discovery snapshot's first read, `inspectState`, `hostInfo`, `docker logs`) still block, each for well under a second on a healthy engine.

### Agent Health

A running container is not a working agent: the gateway inside can stop while the container stays up. An agent compose whose hermes service runs the published image (`ghcr.io/cyborg-garden/hermes-agent-mt`, any tag or digest) gives that service a Docker healthcheck (`AGENT_HEALTHCHECK` in `lib/services/harness-compose.ts`) that curls the gateway's `/health` from inside the container. The gateway's API server starts only with an `API_SERVER_KEY`; Swarm Map writes none, and the published image generates one at first boot. An agent built from source (`build:`) or run from any other image may lack that step, so it gets no healthcheck (`agentRunsGatewayApi`). The check needs an image whose boot creates the gateway API key, which the published images built from main do, so an agent pinned by hand to an older tag of that repository may show unhealthy. Changing an agent's image (`setComposeImage`, used by the image pin and the legacy-namespace migration) adds or removes the healthcheck to match the new image. The image binds the gateway to loopback, so the host-published API port answers nothing and a check from the host cannot see the gateway; the bind host is left as the image sets it. A ten-minute start period covers a first boot's dependency install. Swarm Map reads Docker's health: `GET /api/harnesses` reports a running container as `starting` or `unhealthy` while its healthcheck says so, `GET /api/harnesses/:id/health` does the same (except that a restart loop reads `unhealthy` until Docker says `healthy`), and the deploy waits on it (`DockerService.waitAgentHealth`) and returns `health` (`healthy`, `starting`, `unhealthy`, or `stopped` when the container is not running) beside `healthy`. A container without a healthcheck (another image, or a compose file written before the healthcheck existed) is reported from container state, and the deploy asks its published port, as before. `containerUp()` in `lib/types.ts` is true for all three running statuses; anything that means "the container is running" (restart all, drift, the restart tracker, the home page's Running card) uses it.

### Shared VPN

`sharedVpn` (settings PUT: a group name such as `"private"` or `"public"`, or `null` for off) puts an agent inside its VPN group's gluetun container's network namespace (`gluetun-<group>`, project `swarm-vpn-<group>`, files under `<dataDir>/vpn/<group>/`). Groups split agents by TRUST: agents in one group share one localhost, so never mix trust levels in a group. Each group has its own WireGuard key at `<dataDir>/vpn/<group>/gluetun.env` (mode 600, written by the owner's key script; swarm-map only references it) and its own deny-all control-server lockdown. A group name is validated (`^[a-z][a-z0-9]{0,15}$`); a group with no key file is refused. Moving an agent between groups starts the target gluetun first, then rewrites and recreates the agent. The toggle is a surgical, exactly-reversible edit of the hermes service's networking lines, so deploy-born hardening is never re-rendered; both generators accept `sharedVpn` and emit the same bytes, so a regeneration keeps it. The compose file is the source of truth. Never recreate a group's gluetun without recreating every agent in that group afterwards: they keep a dead namespace. Details: `lib/services/shared-vpn.ts`.

### Image Choice

New agents (`app/api/setup/deploy/route.ts`), in order:
1. With `useLocalBuild` and `hermesDir` set in settings, build from that checkout's `Dockerfile` (400 if it has none).
2. Otherwise pull `settings.defaultImage`, or `ghcr.io/cyborg-garden/hermes-agent-mt:latest` when unset.
3. If the pull fails, use a locally-built `hermes*` image, preferring one whose name contains `personal` (the base build); with none, the deploy fails.

### Key Encryption

AES-256-GCM at rest. Machine-local key at `~/.hermes-swarm-map/.key` (0600 permissions, auto-generated on first use). Never expose raw key values in API responses or logs.

**Discovery keys** (from agent `.env` files) are read live on each API call — never stored by Swarm Map. **Manually-added keys** (via POST /api/keys) are encrypted before storage.

### Model Cascade

Each harness has an ordered chain, modelled the way hermes-agent consumes it:

- **Primary** = the `model:` section of the agent's `config.yaml` (`model.provider`, `model.default`, optional `model.base_url`). The runtime tries it first and returns to it each turn.
- **Fallbacks** = the `fallback_providers:` rows, in order. When the primary fails the runtime walks them one by one, skipping any row equal to the current `(provider, model)`.
- `model.fallback` is **not read** by the runtime; Swarm Map rewrites it only when a file already has the key, and never adds it.

Whether a file repeats its primary as `fallback_providers[0]` is a **per-file convention, not a drift** (the HSM editor used to write the duplicate; `hermes fallback` and hand edits do not — both shapes exist on the fleet). `readCascade()` reports it as `primaryDuplicatedAsRow0`; the writer preserves it (the duplicate row is kept in sync with `model.default` across rotations) and never invents or removes it. A no-op save is byte-identical on either shape.

The editor shows the **chain** (`GET /api/harnesses/:id/models` → `chain`): row 1 is the primary by construction and can be tracked like any other entry. Save with `PUT /api/harnesses/:id/models` `{ chain: [...], expected_chain: [...] }`; the string form `{ cascade: ["model-1", "model-2", ...] }` still works. The pre-chain `{ fallback_providers: [...] }` body is **fallback-only**: it rewrites the `fallback_providers` rows and never touches the primary (a GET → PUT of the raw `fallbackProviders` is a no-op; on a duplicate-row-0 file the primary's row stays the writer's; a file with no primary gets 409 — send `{ chain }`). The primary is read the way hermes loads it: `model.default`, else `model.model`, else a scalar `model: <id>`; the writer keeps whichever form the file uses. Every write goes through `applyCascadeToHarness` (`lib/services/cascade-writer.ts`), which validates provider credentials before touching the file.

### Agent Data Directories

Each agent gets `~/.hermes-{name}/` containing:
- `.env` — environment variables (platform tokens, API keys)
- `config.yaml` — model cascade, provider config
- `SOUL.md` — agent persona/instructions
- `memories/` — agent memory files
- `skills/` — installed tools/skills (discovered by Swarm Map)

### Agent User on a Native Linux Engine

A deployed agent's container has a read-only root filesystem and runs its gateway as the image's `hermes` user. On a native Linux Docker engine the data dir's ownership is real, so that user has to be on the uid of the Swarm Map process. The image moves the user with `usermod` at boot, which needs a writable `/etc`. So on a native Linux engine (`engineIsNativeLinux` in `lib/services/state-volume.ts`) the deploy adds a one-shot `user-init-<name>` service: it runs the image the agent runs, moves the user in its own filesystem, and writes `passwd` and `group` into `<dataDir>/compose/<name>/user-init/`. The agent mounts those two files read-only over `/etc/passwd` and `/etc/group`. Other engines get no such service.

- The uid and gid are in the compose file, as `HERMES_UID`/`HERMES_GID` in the `environment:` of every service that has them (the agent, `user-init-<name>`, and `state-init-<name>` when there is one), where they outrank the agent's `.env`. To move an agent to another uid, change them in each of those.
- The service has no network, no env_file, no data dir and one capability (`DAC_OVERRIDE`, to write the two files, which belong to the Swarm Map user).
- With a `build:` source it runs the image the hermes service builds (`${COMPOSE_PROJECT_NAME}-hermes-<name>`, `pull_policy: never`), so rebuilding the hermes service is enough.
- The two files must exist before any container starts, or Docker creates directories in their place. The deploy creates them, and `DockerService.restart` and `start` put them back when missing (`ensureUserInitFilesForCompose`); a quick restart then becomes stop + up, so the service runs again.

Details: `userInitService` in `lib/services/harness-compose.ts`.

### Agent Identity

An agent's fleet id, compose service, container and data folder are all derived from its name, in `lib/agent-identity.ts`: `scout-alpha` is `h_scout_alpha`, `hermes-scout-alpha` and `~/.hermes-scout-alpha`. Call its functions; never write `'h_' + name.replace(...)`, `id.replace(/^h_/, ...)` or a `.hermes-<name>` join inline. A guard in `lib/__tests__/agent-identity-sites.test.ts` reads every `.ts`, `.tsx` and `.mjs` file under `app/`, `lib/` and `scripts/` line by line and fails on the inline forms it lists. It is a pattern match, not a proof: when a new spelling turns up, add it to the guard's rules. A line that only looks like a conversion (a CSS slug, an image tag) ends with `// identity-guard: ok <reason>`.

A name survives the trip to an id and back only when it is lowercase letters, digits and single hyphens. Where a stored row is at hand, read its name with `nameForRow` instead of rebuilding it from the id. The module keeps two pairs of variants that differ on purpose, and each site uses the one it always has: `idFromNewName` also folds whitespace, and `newAgentDataDir` has no `personal` case.

### Surfaces / Integrations

Platform connections (Signal, Telegram, Mattermost, Discord, Slack) are managed per-harness in the Surfaces tab of the harness detail page; each platform has a setup dialog. The platforms, their env vars and their policy fields are defined once in `lib/surfaces/registry.ts`. Connection state is discovered from agent `.env` files.

The shared Signal daemon is `infra/signal-cli/docker-compose.yml`. It mounts only `~/.hermes`; list every other agent that sends Signal attachments in a gitignored `infra/signal-cli/docker-compose.override.yml` (see the `.example`).

## Project Structure

```
swarm-map/
├── app/
│   ├── (dashboard)/          # Main app pages
│   │   ├── harnesses/        # Fleet list + per-harness detail (tabbed)
│   │   ├── keys/             # API key management (discovered + manual)
│   │   ├── audit/            # Append-only audit log
│   │   └── settings/         # App settings
│   ├── (setup)/              # Onboarding / wizard
│   │   └── setup/
│   │       ├── page.tsx      # Welcome screen (first-launch auto-detection)
│   │       └── wizard/       # 5-step agent creation wizard
│   ├── api/                  # REST API routes
│   │   ├── harnesses/        # CRUD + lifecycle + logs + models + duplicate
│   │   ├── keys/             # Key management
│   │   ├── tools/            # Tool registry
│   │   ├── setup/            # Deploy, detect, complete
│   │   ├── surfaces/         # Signal, Discord, Mattermost, Slack connect/verify
│   │   ├── auth/             # Login, logout, who-am-I
│   │   ├── accounts/         # People who may sign in (owner only)
│   │   └── ...               # audit, cascades, fleet, integrity, settings, ...
│   └── layout.tsx            # Root layout (fonts, theme)
├── lib/
│   ├── services/             # Core service layer (see below)
│   │   └── __tests__/        # Vitest tests (more sit beside the code they test)
│   ├── surfaces/             # Surface registry: one definition per platform
│   ├── hooks/                # React hooks (useApi)
│   ├── types.ts              # Shared TypeScript types
│   ├── constants.ts          # Status and risk colors
│   └── seed.ts               # Dev seed data script
├── components/
│   ├── shared/               # StatusDot, RiskBar, SplitButton, etc.
│   ├── shell/                # Sidebar, Topbar
│   ├── wizard/               # StepIndicator
│   ├── surfaces/             # Platform setup dialogs
│   └── ui/                   # shadcn primitives
├── infra/                    # signal-cli stack, agent templates, artifact manifest
├── scripts/                  # Maintenance scripts, sanitization gate, token broker
├── proxy.ts                  # Auth gate for API routes
└── bin/
    └── dev.sh                # Smart dev launcher (port detection, zombie cleanup)
```

## Service Layer

All business logic in `lib/services/`. API routes are thin wrappers.

| Service | File | Responsibility |
|---|---|---|
| `HarnessService` | `harness.ts` | Discovery from Docker, create/import/duplicate, lifecycle (start/stop/restart), overlay management |
| `DockerService` | `docker.ts` | CLI wrapper: compose ps, stats, restart, pull, health check |
| `KeysService` | `keys.ts` | Discover keys from .env files, encrypt manual keys, mask values |
| `ToolsService` | `tools.ts` | Discover tools from agent config.yaml + skills/ dirs |
| `MemoryService` | `memory.ts` | Read memory scope sizes from agent data dirs |
| `AuditService` | `audit.ts` | Append-only JSONL log, filtered queries |
| `ConfigService` | `config.ts` | App settings, surfaces discovered from agent `.env` files |
| `SharedVpn` | `shared-vpn.ts` | Shared gluetun VPN groups (see above) |
| `Encryption` | `encryption.ts` | AES-256-GCM encrypt/decrypt, key file management |
| `Storage` | `storage.ts` | JSON/JSONL file I/O for `~/.hermes-swarm-map/` |

## Agentic Use (Claude Code, Hermes, etc.)

The API is designed for programmatic access. An AI agent can:

```bash
# Check fleet status
curl http://host:3002/api/harnesses

# Quick-restart an agent
curl -X POST http://host:3002/api/harnesses/h_example/restart \
  -H "Content-Type: application/json" -d '{"mode":"quick"}'

# Deploy a new agent
curl -X POST http://host:3002/api/setup/deploy \
  -H "Content-Type: application/json" \
  -d '{"name":"researcher","provider":"anthropic","primaryModel":"claude-sonnet-4-6","llmKey":"sk-ant-..."}'

# Read logs
curl http://host:3002/api/harnesses/h_example/logs?lines=50

# Update model cascade
curl -X PUT http://host:3002/api/harnesses/h_example/models \
  -H "Content-Type: application/json" \
  -d '{"cascade":["claude-sonnet-4-6","claude-haiku-4-5","qwen3:8b"]}'
```

Requests need a session: sign in at `/login` (or `POST /api/auth/login`) with `HSM_OPERATOR_TOKEN` or a named account's sign-in code, and send the `hsm_session` cookie. `proxy.ts` gates every mutating route and most reads, and fails closed (503) when the token is unset. Only a short allowlist of agent-readable GET paths is open. Each open path answers only at its plain address.

`proxy.ts` also tells a route handler who the request is from. Pass `actorName(request)` (`lib/auth/identity.ts`) as `who` to any service method that writes an audit entry; `identityFromHeaders(request.headers)` gives the whole identity. A path with no sign-in records `AGENT_ACTOR`, and background work its own fixed name. A value from the request body is never `who`. Never read the `x-sm-actor-*` headers any other way, and never set them: the proxy removes what a client sends. Accounts live in `lib/auth/accounts.ts`. Roles are `owner` and `admin`; a route only owners may call uses `requireOwner` and is listed in `OWNER_ONLY_PATHS` in `proxy.ts`.

## Running Locally

```bash
pnpm install
pnpm seed        # first run only — writes settings + starter data
pnpm dev         # starts at http://localhost:3000 (or next free port)
```

## Running on a Remote Host

```bash
pnpm build
npx next start --port 3002 --hostname 0.0.0.0
```

Access from any machine on the LAN at `http://<hostname>:3002`.

## Testing

```bash
pnpm vitest run          # the whole unit suite (about 280 files, 6,000+ tests)
npx tsc --noEmit         # typecheck
pnpm lint                # eslint
python3 scripts/check_sanitization.py --full-tree --deterministic-only   # sanitization gate (CI also runs a semantic pass)
```

The whole suite must pass before committing. Tests mock Docker and the filesystem — no real containers needed. `pnpm conformance` runs the separate runtime conformance suite.

## What NOT To Do

- **Never modify shared compose files** — compose files Swarm Map did not create (e.g. one in a Hermes source checkout) are read-only. Swarm Map only writes to `~/.hermes-swarm-map/compose/{name}/`.
- **Never expose raw key values** — API responses return masked values only. `Encryption` handles all at-rest secrets.
- **Never hardcode ports** — always use the port scanning logic. Hardcoded ports cause conflicts.
- **Never write directly to `~/.hermes-{name}/`** — go through the service layer. Direct writes bypass encryption and audit.
- **Never skip tests** — run `pnpm vitest run` before every commit.
