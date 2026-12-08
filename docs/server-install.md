# Install on a server

`scripts/install-server.sh` sets up Swarm Map on a fresh Ubuntu 24.04 server with one command.
When it finishes, the dashboard runs as a service at `https://<your-domain>` with a certificate from Let's Encrypt.

## What you need

- A fresh **Ubuntu 24.04** server on **x86_64** (amd64), with root access. The default agent image is built for amd64 only, so the installer refuses other architectures.
- 2 GB of memory at least. 4 GB is comfortable for the build.
- A **domain name** whose DNS record points at the server, for example `swarm.example.com`.
- Ports **80** and **443** open to the internet in your provider's firewall. The certificate cannot be issued without them.

## Install

```bash
curl -fsSLO https://raw.githubusercontent.com/cyborg-garden/swarm-map/main/scripts/install-server.sh
sudo bash install-server.sh --domain swarm.example.com --email you@example.com
```

At the end the installer prints the address and the **operator token**.
The token is printed once, at the end of the first run that finishes. It is kept in `/etc/swarm-map/env`, which only root can read.
If a run stops early, run the installer again: it keeps the token it made and shows it when it finishes.

Open `https://swarm.example.com/login` and sign in with the token.
Then go to **Settings**, **Dashboard access**, and add an account for each person.
Keep the operator token for setup and recovery.

### Options

| Option | Default | What it sets |
|---|---|---|
| `--domain <fqdn>` | required on the first run | The public hostname of the dashboard |
| `--email <addr>` | none | Contact address given to the certificate authority |
| `--ref <git ref>` | `main` | Branch, tag or commit to install |
| `--repo <url>` | the public repository | Where to fetch Swarm Map from |
| `--port <port>` | `3000` | The private port the app listens on |
| `--dry-run` | off | Print every step and change nothing |

Each option can also come from the environment: `SM_DOMAIN`, `SM_EMAIL`, `SM_REF`, `SM_REPO`, `SM_PORT`.
`sudo` does not pass your environment on, so set them on the `sudo` line: `sudo SM_DOMAIN=swarm.example.com bash install-server.sh`.

The installer saves the options of each run in `/etc/swarm-map/install.conf`.
A later run reuses them, so it needs no options. A flag or a variable replaces the saved value.

To see what the installer would do first, add `--dry-run`.

## What it sets up

- **Packages.** Docker Engine with the compose plugin, Node.js 24 and Caddy, each from its publisher's signed apt repository. The installer checks every signing key against a pinned fingerprint before it trusts the repository. It also installs git, curl, ufw and the build tools for the native SQLite module.
- **A service user.** `swarmmap`, with its home at `/home/swarmmap`, in the `docker` group.
- **The app.** A checkout at `/opt/swarm-map`, built with pnpm.
- **A systemd service.** `swarm-map.service` runs the app as `swarmmap` and restarts it if it fails.
- **HTTPS.** Caddy serves the domain, gets and renews the certificate, and forwards requests to the app.
- **A firewall.** ufw allows SSH, 80 and 443. The app's own port is open only to Docker's bridge networks, so agent containers can reach it and the internet cannot.

| Path | What it holds |
|---|---|
| `/opt/swarm-map` | The checkout and the build |
| `/home/swarmmap/.hermes-swarm-map` | Settings, accounts, encrypted keys, the audit log, generated compose files |
| `/home/swarmmap/.hermes-<name>` | Each agent's data |
| `/etc/swarm-map/env` | The port and the operator token (mode `0600`, root) |
| `/etc/swarm-map/install.conf` | The options of the last run: domain, email, ref, repository, port |
| `/etc/systemd/system/swarm-map.service` | The service |
| `/etc/caddy/Caddyfile` | The HTTPS proxy |

Back up `/home/swarmmap` and `/etc/swarm-map/env`.
The encryption key for stored API keys is `/home/swarmmap/.hermes-swarm-map/.key`. Without it the stored keys cannot be read.

## Update

Run the installer again. It needs no options:

```bash
sudo bash install-server.sh
```

It reuses the domain, email, ref, repository and port of the last run, fetches the ref, rebuilds and restarts the service.
It keeps the operator token, the data directory and every agent as they are.
It replaces local edits to tracked files in `/opt/swarm-map`, the service file and the Caddyfile.
Lines you add to `/etc/swarm-map/env` are kept.

To install a release instead of `main`, pass `--ref` with its tag. Later runs stay on that ref until you pass another.

## Day to day

```bash
systemctl status swarm-map        # is it running
journalctl -u swarm-map -f        # app log
journalctl -u caddy -f            # proxy and certificate log
sudo systemctl restart swarm-map  # restart
sudo ufw status verbose           # firewall rules
```

To change the operator token, edit `HSM_OPERATOR_TOKEN` in `/etc/swarm-map/env` and restart the service.
That signs every account out. Their sign-in codes still work.

## How the pieces fit

Agent containers call back to Swarm Map over plain HTTP through Docker's bridge network, at `http://host.docker.internal:<port>`.
So the app listens on every address, and the firewall decides who reaches the port:

- From a Docker bridge interface (`docker0`, `br-*`), with a source address in Docker's default pools (`172.16.0.0/12`, `192.168.0.0/16`): allowed.
- From anywhere else: denied.

People reach the app through Caddy on 443.
A few routes answer agents without a sign-in: an agent's `policy`, and the per-id checks under `surfaces/<platform>/groups/` and `surfaces/<platform>/admins/`.
Agents call them on the private port. Caddy does not serve them, for any method, so a script that needs them must run on the server and use the private port.

Agent API ports are published on the server's loopback address by default.
Docker publishes container ports past ufw, so if you set `apiBindHost` to a public address, that agent's API port is open to the internet whatever ufw says.

If you change Docker's `default-address-pools` or `bip`, add a matching ufw rule for the new range, or agents cannot reach Swarm Map.

The firewall denies everything else that comes in, from containers too.
A service on the server that agents must reach needs its own rule, open to the bridges only:

```bash
sudo ufw allow in on docker0 from 172.16.0.0/12 to any port <port> proto tcp
sudo ufw allow in on br-+ from 172.16.0.0/12 to any port <port> proto tcp
```

## Limits

- Door agents are not supported by this install path yet.
- The `swarmmap` user is in the `docker` group, which gives it root-level control of the server through Docker. Treat a dashboard owner or admin as someone with root on this machine, as the [security model](../README.md#security-model) says.
- Keep the operator token for setup and recovery. Give each person a named account so access can be taken back from one person.
- The server needs outbound access to the package repositories, GitHub, the npm registry and the container registry.

## If something fails

- **No certificate.** Check the DNS record and that 80 and 443 reach the server, then read `journalctl -u caddy -n 100`. Caddy keeps retrying on its own.
- **The app does not answer.** Read `journalctl -u swarm-map -n 100`.
- **A signing key is refused.** A publisher has changed its key. The installer stops before it trusts the new one. Check the publisher's install page and update the fingerprint in the script.
- **The build runs out of memory.** Add swap or use a larger server, then run the installer again.
