#!/usr/bin/env bash
# Install Swarm Map on a fresh Ubuntu 24.04 x86_64 server.
#
#   sudo bash install-server.sh --domain swarm.example.com [--email you@example.com]
#
# Leaves Swarm Map running as a systemd service behind Caddy, reachable at
# https://<domain>. Safe to run again: it updates the checkout, rebuilds and
# restarts, and keeps the operator token and the data directory as they are.
# A later run needs no options: it reuses the ones saved by the first.
# Guide: docs/server-install.md
set -euo pipefail
export LC_ALL=C

# ── Fixed choices ────────────────────────────────────────────────────────────
APP_USER=swarmmap
APP_HOME=/home/swarmmap
APP_DIR=/opt/swarm-map
ENV_DIR=/etc/swarm-map
ENV_FILE=/etc/swarm-map/env
# The options of the last run (domain, email, ref, repo, port). Never the token.
SETTINGS_FILE=/etc/swarm-map/install.conf
# Present once the operator token has been shown at the end of a run.
TOKEN_SHOWN_MARK=/etc/swarm-map/token-shown
UNIT_FILE=/etc/systemd/system/swarm-map.service
CADDYFILE=/etc/caddy/Caddyfile
MANAGED_MARK='# Managed by Swarm Map install-server.sh'

DEFAULT_REPO=https://github.com/cyborg-garden/swarm-map.git
DEFAULT_REF=main
DEFAULT_PORT=3000
NODE_MAJOR=24
# package.json has no packageManager field. This is the pnpm the lockfile
# (format 9.0) and pnpm-workspace.yaml (allowBuilds) are maintained with.
PNPM_VERSION=10.33.0

# Signing keys of the three apt repositories, pinned by fingerprint. A key that
# does not match is refused, so a swapped key cannot add a package source.
DOCKER_KEY_URL=https://download.docker.com/linux/ubuntu/gpg
DOCKER_KEY_FPR=9DC858229FC7DD38854AE2D88D81803C0EBFCD88
NODESOURCE_KEY_URL=https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key
NODESOURCE_KEY_FPR=6F71F525282841EEDAF851B42F59B5F99B1BE0B4
CADDY_KEY_URL=https://dl.cloudsmith.io/public/caddy/stable/gpg.key
CADDY_KEY_FPR=65760C51EDEA2017CEA2CA15155B6D79CA56EA34

# Address pools Docker Engine hands to bridge networks by default
# (default-address-pools): 172.17.0.0/16 to 172.31.0.0/16, and 192.168.0.0/16.
DOCKER_BRIDGE_RANGES='172.16.0.0/12 192.168.0.0/16'

# Wait for another apt or dpkg run (cloud images often start one at boot)
# instead of failing on its lock.
APT_OPTS=(-o DPkg::Lock::Timeout=600 -o Acquire::Retries=3)

# ── Settings ─────────────────────────────────────────────────────────────────
# Each comes from, in order: a flag, the SM_* environment, the choice saved by
# an earlier run, the default.
DOMAIN=""
EMAIL=""
REF=""
REPO=""
PORT=""
# Names of the settings given by a flag or the environment on this run.
GIVEN=""
DRY_RUN=0
TOKEN=""
TOKEN_IS_NEW=0
# FOR TESTING ONLY. With SM_INSTALL_SKIP_SERVICES=1 the script still installs
# packages, builds and writes every file, but starts no service, sets no
# firewall rule and requests no certificate. The result is not a working
# install. It exists so the script can be exercised in a container.
SKIP_SERVICES="${SM_INSTALL_SKIP_SERVICES:-0}"

usage() {
  cat <<'EOF'
Usage: install-server.sh --domain <fqdn> [options]

  --domain <fqdn>   Public hostname for the dashboard (required on the first
                    run). Its DNS record must already point at this server.
  --email <addr>    Contact address for the certificate authority (optional).
  --ref <git ref>   Branch, tag or commit to install (default: main).
  --repo <url>      Repository to install from (default: the public repo).
  --port <port>     Private port the app listens on (default: 3000).
  --dry-run         Print each step and change nothing.
  -h, --help        Show this help.

Each option can also be set in the environment: SM_DOMAIN, SM_EMAIL, SM_REF,
SM_REPO, SM_PORT. A later run reuses the options of the last one, so it needs
none. Run as root on Ubuntu 24.04 x86_64.
EOF
}

log()  { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# ── Pure helpers (unit-tested in scripts/__tests__/install-server.test.ts) ───

# A lowercase fully-qualified domain name. Everything this accepts is safe to
# write into the Caddyfile: letters, digits, hyphens and dots only.
validate_domain() {
  local d="${1-}"
  local re='^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$'
  [[ ${#d} -le 253 && "$d" =~ $re ]]
}

validate_email() {
  local re='^[A-Za-z0-9._%+-]{1,64}@([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$'
  [[ "${1-}" =~ $re ]]
}

# An unprivileged port that is not Caddy's (80, 443, admin API on 2019).
validate_port() {
  local p="${1-}"
  [[ "$p" =~ ^[1-9][0-9]{3,4}$ ]] || return 1
  [[ "$p" -ge 1024 && "$p" -le 65535 && "$p" -ne 2019 ]]
}

validate_ref() {
  local r="${1-}"
  [[ "$r" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$ ]] || return 1
  [[ "$r" != *..* ]]
}

# https://, file:/// or an absolute path. No credentials, no leading dash.
validate_repo() {
  local r="${1-}"
  local re='^(https://|file:///|/)[A-Za-z0-9._~/:%+-]+$'
  [[ ${#r} -le 300 && "$r" =~ $re ]]
}

# The default agent image is published for amd64 only.
check_arch() {
  case "${1-}" in
    x86_64 | amd64) return 0 ;;
    *) return 1 ;;
  esac
}

# Every port sshd may be listening on, one per line, sorted. Port 22 is always
# included, so the firewall can never close the standard port by mistake.
#   $1  output of `sshd -T`
#   $2  $SSH_CONNECTION of the session running the installer
#   $3  output of `systemctl show ssh.socket -p Listen`
ssh_ports_from() {
  local sshd_t="${1-}" conn="${2-}" sock="${3-}"
  {
    echo 22
    printf '%s\n' "$sshd_t" | awk 'tolower($1) == "port" && $2 ~ /^[0-9]+$/ { print $2 }'
    printf '%s\n' "$sshd_t" | awk 'tolower($1) == "listenaddress" && $2 ~ /:[0-9]+$/ { sub(/^.*:/, "", $2); print $2 }'
    printf '%s\n' "$conn" | awk 'NF == 4 && $4 ~ /^[0-9]+$/ { print $4 }'
    printf '%s\n' "$sock" | tr ' ' '\n' | awk '/^Listen=.*:[0-9]+$/ { sub(/^.*:/, ""); print }'
  } | awk '$1 >= 1 && $1 <= 65535' | sort -n -u
}

# The ufw rules, one `ufw` argument list per line.
#   $1    app port
#   $2..  ssh ports
firewall_rules() {
  local port="$1" p range
  shift
  for p in "$@"; do
    echo "allow ${p}/tcp"
  done
  echo "allow 80/tcp"
  echo "allow 443/tcp"
  echo "allow 443/udp"
  # The app port: only from Docker bridge interfaces, and only from Docker's
  # address pools. Everything else falls to the default deny.
  for range in $DOCKER_BRIDGE_RANGES; do
    echo "allow in on docker0 from ${range} to any port ${port} proto tcp"
    echo "allow in on br-+ from ${range} to any port ${port} proto tcp"
  done
}

# $1 port, $2 operator token
render_env_file() {
  cat <<EOF
${MANAGED_MARK}. Read by swarm-map.service. Keep it root-only (0600).
NODE_ENV=production
NEXT_TELEMETRY_DISABLED=1
PORT=$1
HSM_OPERATOR_TOKEN=$2
EOF
}

render_unit() {
  cat <<EOF
${MANAGED_MARK}. Changes here are overwritten on the next run.
[Unit]
Description=Swarm Map dashboard and API
Documentation=https://github.com/cyborg-garden/swarm-map/blob/main/docs/server-install.md
After=network-online.target docker.service
Wants=network-online.target docker.service

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
# 0.0.0.0 so agent containers can reach the app through the Docker bridges.
# The firewall keeps this port closed to every other network.
ExecStart=/usr/bin/node node_modules/next/dist/bin/next start --hostname 0.0.0.0 --port \${PORT}
Restart=on-failure
RestartSec=5

# The app and the docker CLI it runs never need setuid programs.
NoNewPrivileges=true
# /usr, /boot and /etc are read-only to the service. The checkout in /opt and
# the home directory stay writable.
ProtectSystem=full
# No writes to /proc/sys or /sys, no kernel module loading, no cgroup changes.
# The docker CLI is a client of the daemon's socket and needs none of them.
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
# The service cannot create setuid or setgid files.
RestrictSUIDSGID=true
# The service cannot switch its kernel execution domain.
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF
}

# A word as a pattern that also matches when any of its letters is
# percent-encoded: "ab" becomes "(a|%61)(b|%62)".
pct_word() {
  local word="$1" out="" i c
  for ((i = 0; i < ${#word}; i++)); do
    c="${word:i:1}"
    out="${out}(${c}|%$(printf '%02x' "'${c}"))"
  done
  printf '%s' "$out"
}

# The routes the app answers without a session, for agent containers
# (lib/auth/open-paths.ts). Agents call them over the private port, so Caddy
# refuses them, and everything under them, for every method. Two patterns,
# because a path can be written in more than one way:
#   agent_path_re      for the path after Caddy has decoded and cleaned it
#   agent_raw_uri_re   for the request line exactly as it was sent
# Either one matching refuses the request. The dashboard's own routes
# (.../surfaces/<platform>/admins, .../surfaces/connect, /api/surfaces/...)
# match neither.
# The framework also answers a route at <route>.rsc and under /_next/data/.
# "policy.rsc" is refused like "policy". This app does not use /_next/data/,
# so nothing under it is served.
agent_path_re() {
  printf '%s' '(^|/)(policy(\.rsc)?(/|$)|surfaces/.+/(groups|admins)/.+|_next/data(/|$))'
}

agent_raw_uri_re() {
  printf '(?i)^[^?#]*/(%s((\\.|%%2e)%s)?(/|[?#]|$)|%s/[^?#]*/(%s|%s)/+[^/?#]|%s/+%s(/|[?#]|$))' \
    "$(pct_word policy)" "$(pct_word rsc)" "$(pct_word surfaces)" "$(pct_word groups)" "$(pct_word admins)" \
    "$(pct_word _next)" "$(pct_word data)"
}

# $1 domain, $2 port, $3 email (may be empty)
render_caddyfile() {
  local domain="$1" port="$2" email="${3-}"
  printf '%s. Changes here are overwritten on the next run.\n' "$MANAGED_MARK"
  if [[ -n "$email" ]]; then
    printf '{\n\temail %s\n}\n\n' "$email"
  fi
  cat <<EOF
${domain} {
	# Agent containers call these routes without signing in, over the private
	# port. They are not served here, for any method.
	@agent_only path_regexp $(agent_path_re)
	@agent_only_raw vars_regexp {http.request.orig_uri} $(agent_raw_uri_re)
	respond @agent_only 403
	respond @agent_only_raw 403

	encode zstd gzip
	# reverse_proxy sets X-Forwarded-Proto, X-Forwarded-For and X-Forwarded-Host
	# itself and drops the ones a client sends.
	reverse_proxy 127.0.0.1:${port}
}
EOF
}

# True when a key listing (gpg --show-keys --with-colons) holds exactly one
# primary key and that key has the wanted fingerprint.
#   $1 listing, $2 fingerprint
key_listing_matches() {
  printf '%s\n' "${1-}" | awk -F: -v want="${2-}" '
    $1 == "pub" || $1 == "sec" { keys++; primary = 1; next }
    $1 == "fpr" && primary { if ($10 == want) ok++; primary = 0 }
    END { exit !(keys == 1 && ok == 1 && want != "") }'
}

# True when a setting was given by a flag or the environment on this run.
given() {
  case " $GIVEN " in *" $1 "*) return 0 ;; *) return 1 ;; esac
}

settings_from_env() {
  if [[ -n "${SM_DOMAIN+x}" ]]; then set_option --domain "$SM_DOMAIN"; fi
  if [[ -n "${SM_EMAIL+x}" ]]; then set_option --email "$SM_EMAIL"; fi
  if [[ -n "${SM_REF+x}" ]]; then set_option --ref "$SM_REF"; fi
  if [[ -n "${SM_REPO+x}" ]]; then set_option --repo "$SM_REPO"; fi
  if [[ -n "${SM_PORT+x}" ]]; then set_option --port "$SM_PORT"; fi
}

# Fill what this run did not set from the choices an earlier run saved. The
# file is read as data, never run, and every value is validated afterwards.
load_saved_settings() {
  local key value
  [[ -r "$SETTINGS_FILE" ]] || return 0
  while IFS='=' read -r key value; do
    case "$key" in
      domain) given domain || DOMAIN="$value" ;;
      email) given email || EMAIL="$value" ;;
      ref) given ref || REF="$value" ;;
      repo) given repo || REPO="$value" ;;
      port) given port || PORT="$value" ;;
    esac
  done <"$SETTINGS_FILE"
}

render_settings_file() {
  cat <<EOF
${MANAGED_MARK}. The options of the last run, reused by the next.
domain=${DOMAIN}
email=${EMAIL}
ref=${REF}
repo=${REPO}
port=${PORT}
EOF
}

# Flags, then the environment, then saved choices, then defaults. Validates
# the result, so nothing below this ever sees an unchecked value.
resolve_settings() {
  settings_from_env
  parse_args "$@"
  load_saved_settings
  [[ -n "$REF" ]] || REF="$DEFAULT_REF"
  [[ -n "$REPO" ]] || REPO="$DEFAULT_REPO"
  [[ -n "$PORT" ]] || PORT="$DEFAULT_PORT"
  validate_settings
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --domain | --email | --ref | --repo | --port)
        [[ $# -ge 2 ]] || die "$1 needs a value"
        set_option "$1" "$2"
        shift 2
        ;;
      --domain=* | --email=* | --ref=* | --repo=* | --port=*)
        set_option "${1%%=*}" "${1#*=}"
        shift
        ;;
      --dry-run) DRY_RUN=1; shift ;;
      -h | --help) usage; exit 0 ;;
      *) die "unknown option (see --help)" ;;
    esac
  done
}

set_option() {
  case "$1" in
    --domain) DOMAIN="$2" ;;
    --email) EMAIL="$2" ;;
    --ref) REF="$2" ;;
    --repo) REPO="$2" ;;
    --port) PORT="$2" ;;
  esac
  GIVEN="$GIVEN ${1#--}"
}

# Refuse bad values before anything is installed or written. A rejected value
# is never echoed back: it may hold control characters.
validate_settings() {
  [[ -n "$DOMAIN" ]] || die "--domain is required on the first run (see --help)"
  # Checked before lowercasing: a command substitution would drop a trailing
  # newline and let that value through.
  [[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+$ ]] || die "--domain must be a hostname such as swarm.example.com"
  DOMAIN="$(printf '%s' "$DOMAIN" | tr '[:upper:]' '[:lower:]')"
  validate_domain "$DOMAIN" || die "--domain must be a hostname such as swarm.example.com"
  if [[ -n "$EMAIL" ]]; then
    validate_email "$EMAIL" || die "--email is not a valid address"
  fi
  validate_ref "$REF" || die "--ref is not a valid git ref"
  validate_repo "$REPO" || die "--repo must be an https:// URL, a file:/// URL or an absolute path"
  validate_port "$PORT" || die "--port must be a number from 1024 to 65535, and not 2019"
}

# ── Running things ───────────────────────────────────────────────────────────

# Run a command, or in a dry run print it.
run() {
  if [[ "$DRY_RUN" == 1 ]]; then
    printf '    [dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

# Run a command as the service user, in the given directory, with a clean
# environment.
#   $1 directory, $2.. command
as_app_in() {
  local dir="$1"
  shift
  if [[ "$DRY_RUN" == 1 ]]; then
    printf '    [dry-run] (as %s, in %s) %s\n' "$APP_USER" "$dir" "$*"
    return 0
  fi
  # shellcheck disable=SC2016 # expanded by the inner sh, not here
  runuser -u "$APP_USER" -- env -i \
    HOME="$APP_HOME" USER="$APP_USER" LOGNAME="$APP_USER" \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    LANG=C.UTF-8 CI=1 NEXT_TELEMETRY_DISABLED=1 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    sh -c 'cd "$1" && shift && exec "$@"' sh "$dir" "$@"
}

# The same, from the checkout.
as_app() {
  as_app_in "$APP_DIR" "$@"
}

# Write stdin to a file with the given owner and mode, replacing it atomically.
#   $1 path, $2 mode, $3 owner:group
write_file() {
  local path="$1" mode="$2" owner="$3" content tmp
  content="$(cat)"
  if [[ "$DRY_RUN" == 1 ]]; then
    printf '    [dry-run] write %s (mode %s, owner %s):\n' "$path" "$mode" "$owner"
    if [[ "$mode" == 0600 ]]; then
      # A root-only file: name its variables, never their values.
      printf '%s\n' "$content" | sed -e 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1=<not shown>/' -e 's/^/        /'
    else
      printf '%s\n' "$content" | sed -e 's/^/        /'
    fi
    return 0
  fi
  tmp="$(mktemp "${path}.XXXXXX")"
  chmod "$mode" "$tmp"
  chown "$owner" "$tmp"
  printf '%s\n' "$content" >"$tmp"
  mv -f "$tmp" "$path"
}

# ── Steps ────────────────────────────────────────────────────────────────────

preflight() {
  log "Checking this machine"
  check_arch "$(uname -m)" || die "this installer supports x86_64 only: the default agent image is built for amd64, and this machine is $(uname -m)"
  [[ "$(uname -s)" == Linux ]] || die "this installer runs on Linux (Ubuntu 24.04)"
  local id="" version=""
  if [[ -r /etc/os-release ]]; then
    id="$(awk -F= '$1 == "ID" { gsub(/"/, "", $2); print $2 }' /etc/os-release)"
    version="$(awk -F= '$1 == "VERSION_ID" { gsub(/"/, "", $2); print $2 }' /etc/os-release)"
  fi
  [[ "$id" == ubuntu && "$version" == 24.04 ]] || die "this installer supports Ubuntu 24.04 only"
  if [[ "$DRY_RUN" != 1 ]]; then
    [[ "$(id -u)" == 0 ]] || die "run this as root (sudo bash install-server.sh ...)"
  fi
  local mem_kb
  mem_kb="$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo 2>/dev/null || echo 0)"
  if [[ "${mem_kb:-0}" -lt 1900000 ]]; then
    warn "less than 2 GB of memory: the build may run out. 4 GB is a comfortable size."
  fi
  if [[ "$SKIP_SERVICES" == 1 ]]; then
    warn "SM_INSTALL_SKIP_SERVICES=1 (testing only): no service, firewall or certificate will be set up."
  fi
  info "ok: Ubuntu 24.04, x86_64"
}

# Download an apt signing key and install it only if the download holds that
# one key and nothing else. Anything different is refused and nothing is
# installed.
#   $1 url, $2 expected fingerprint, $3 destination keyring
install_apt_key() {
  local url="$1" want="$2" dest="$3" tmp listing
  if [[ "$DRY_RUN" == 1 ]]; then
    info "[dry-run] fetch $url, require exactly the key $want, install as $dest"
    return 0
  fi
  tmp="$(mktemp -d)"
  curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 "$url" -o "$tmp/key"
  listing="$(gpg --batch --no-default-keyring --homedir "$tmp" --show-keys --with-colons "$tmp/key" 2>/dev/null || true)"
  if ! key_listing_matches "$listing" "$want"; then
    rm -rf "$tmp"
    die "the signing key from $url is not exactly the expected key $want. Nothing was installed from that source."
  fi
  gpg --batch --no-default-keyring --homedir "$tmp" --dearmor <"$tmp/key" >"$tmp/key.gpg"
  mkdir -p "$(dirname "$dest")"
  install -m 0644 "$tmp/key.gpg" "$dest"
  rm -rf "$tmp"
}

install_packages() {
  log "Installing system packages"
  export DEBIAN_FRONTEND=noninteractive
  run apt-get "${APT_OPTS[@]}" update -q
  run apt-get "${APT_OPTS[@]}" install -y -q ca-certificates curl git gnupg openssl ufw build-essential python3

  log "Adding the Docker, NodeSource and Caddy apt repositories"
  install_apt_key "$DOCKER_KEY_URL" "$DOCKER_KEY_FPR" /etc/apt/keyrings/docker.gpg
  install_apt_key "$NODESOURCE_KEY_URL" "$NODESOURCE_KEY_FPR" /etc/apt/keyrings/nodesource.gpg
  install_apt_key "$CADDY_KEY_URL" "$CADDY_KEY_FPR" /etc/apt/keyrings/caddy-stable.gpg
  write_file /etc/apt/sources.list.d/docker.list 0644 root:root <<EOF
deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu noble stable
EOF
  write_file /etc/apt/sources.list.d/nodesource.list 0644 root:root <<EOF
deb [arch=amd64 signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main
EOF
  write_file /etc/apt/sources.list.d/caddy-stable.list 0644 root:root <<EOF
deb [signed-by=/etc/apt/keyrings/caddy-stable.gpg] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main
EOF
  # Ubuntu ships an older nodejs. Take it from NodeSource only.
  write_file /etc/apt/preferences.d/nodesource 0644 root:root <<EOF
Package: nodejs
Pin: origin deb.nodesource.com
Pin-Priority: 900
EOF

  log "Installing Docker Engine, Node.js ${NODE_MAJOR} and Caddy"
  run apt-get "${APT_OPTS[@]}" update -q
  run apt-get "${APT_OPTS[@]}" install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin nodejs caddy
  if [[ "$DRY_RUN" != 1 ]]; then
    local node_version
    node_version="$(node --version)"
    [[ "$node_version" == "v${NODE_MAJOR}."* ]] || die "expected Node.js ${NODE_MAJOR}, found ${node_version}"
    docker compose version >/dev/null || die "the docker compose plugin is missing"
    info "node ${node_version}, $(docker --version)"
  fi
  if [[ "$SKIP_SERVICES" != 1 ]]; then
    run systemctl enable --now docker
  fi
}

create_user() {
  log "Creating the ${APP_USER} user"
  if id -u "$APP_USER" >/dev/null 2>&1; then
    info "user ${APP_USER} exists"
  else
    run useradd --system --user-group --create-home --home-dir "$APP_HOME" --shell /usr/sbin/nologin "$APP_USER"
  fi
  # The app drives agents through the docker CLI.
  run usermod -aG docker "$APP_USER"
  run chmod 0750 "$APP_HOME"
}

checkout_source() {
  log "Fetching ${REF} into ${APP_DIR}"
  local stale clone
  # A clone is made beside the target and moved into place when complete, so
  # an interrupted run leaves only a directory of this name, owned by the
  # service user. Clear those. A directory of that name with another owner
  # was not made here and is left alone.
  for stale in "${APP_DIR}".clone.*; do
    if [[ -d "$stale" && -n "$(find "$stale" -maxdepth 0 -user "$APP_USER" 2>/dev/null)" ]]; then
      run rm -rf -- "$stale"
    fi
  done
  if [[ -e "$APP_DIR" && ! -d "$APP_DIR/.git" ]]; then
    # An empty directory is safe to replace. Anything else is not ours.
    if [[ -d "$APP_DIR" && -z "$(ls -A "$APP_DIR")" ]]; then
      run rmdir "$APP_DIR"
    else
      die "${APP_DIR} exists and is not a Swarm Map checkout. Move it away and run again."
    fi
  fi
  if [[ ! -d "$APP_DIR/.git" ]]; then
    clone="${APP_DIR}.clone.$$"
    run install -d -o "$APP_USER" -g "$APP_USER" -m 0755 "$clone"
    if ! as_app_in "$clone" git clone --quiet -- "$REPO" .; then
      rm -rf -- "$clone"
      die "could not clone ${REPO}. Check the network and the --repo value, then run again."
    fi
    run mv "$clone" "$APP_DIR"
  else
    as_app git config remote.origin.url "$REPO"
    as_app git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
  fi
  # --force: a tag that moved upstream replaces the local one instead of
  # stopping the fetch.
  if ! as_app git fetch --quiet --prune --tags --force origin; then
    die "could not fetch from ${REPO}. Check the network and the --repo value, then run again. Nothing was changed in ${APP_DIR}."
  fi
  if [[ "$DRY_RUN" == 1 ]]; then
    info "[dry-run] check out origin/${REF}, or ${REF} if it is a tag or commit"
    return 0
  fi
  # A branch name means the remote's branch. Anything else is a tag or commit.
  local target="${REF}^{commit}"
  if as_app git rev-parse --quiet --verify "refs/remotes/origin/${REF}^{commit}" >/dev/null; then
    target="refs/remotes/origin/${REF}^{commit}"
  fi
  as_app git rev-parse --quiet --verify "$target" >/dev/null || die "git ref '${REF}' was not found in ${REPO}"
  as_app git checkout --quiet --force --detach "$target"
  info "at $(as_app git rev-parse --short HEAD)"
}

build_app() {
  log "Installing dependencies and building (this takes a few minutes)"
  as_app corepack "pnpm@${PNPM_VERSION}" install --frozen-lockfile
  as_app corepack "pnpm@${PNPM_VERSION}" build

  # The seed overwrites settings, so it runs once, on a server with no data.
  if [[ -e "$APP_HOME/.hermes-swarm-map/settings.json" ]]; then
    info "data directory exists: not seeding"
  else
    log "Writing first-run settings"
    as_app corepack "pnpm@${PNPM_VERSION}" seed
  fi
}

# Save this run's options so the next run can be started without any.
save_settings() {
  log "Saving this run's options in ${SETTINGS_FILE}"
  run install -d -o root -g root -m 0700 "$ENV_DIR"
  render_settings_file | write_file "$SETTINGS_FILE" 0600 root:root
}

write_env_file() {
  log "Writing ${ENV_FILE}"
  if [[ -f "$ENV_FILE" ]]; then
    TOKEN="$(sed -n 's/^HSM_OPERATOR_TOKEN=//p' "$ENV_FILE" | head -n 1)"
  fi
  run install -d -o root -g root -m 0700 "$ENV_DIR"
  if [[ -f "$ENV_FILE" && -n "$TOKEN" ]]; then
    # Keep the token and anything the operator added. Only the port follows
    # the flag, because the app and the firewall must agree on it.
    info "keeping the existing operator token"
    if grep -q '^PORT=' "$ENV_FILE"; then
      sed "s/^PORT=.*/PORT=${PORT}/" "$ENV_FILE" | write_file "$ENV_FILE" 0600 root:root
    else
      { cat "$ENV_FILE"; echo "PORT=${PORT}"; } | write_file "$ENV_FILE" 0600 root:root
    fi
    return 0
  fi
  if [[ "$DRY_RUN" == 1 ]]; then
    TOKEN='<generated>'
  else
    TOKEN="$(openssl rand -hex 32)"
    [[ ${#TOKEN} -eq 64 ]] || die "could not generate an operator token"
    TOKEN_IS_NEW=1
    rm -f "$TOKEN_SHOWN_MARK"
  fi
  if [[ -f "$ENV_FILE" ]]; then
    { grep -v '^HSM_OPERATOR_TOKEN=' "$ENV_FILE" || true; echo "HSM_OPERATOR_TOKEN=${TOKEN}"; } \
      | write_file "$ENV_FILE" 0600 root:root
  else
    render_env_file "$PORT" "$TOKEN" | write_file "$ENV_FILE" 0600 root:root
  fi
}

write_unit() {
  log "Writing ${UNIT_FILE}"
  render_unit | write_file "$UNIT_FILE" 0644 root:root
}

write_caddyfile() {
  log "Writing ${CADDYFILE}"
  if [[ -f "$CADDYFILE" ]] && ! grep -qF "$MANAGED_MARK" "$CADDYFILE"; then
    info "keeping the previous file as ${CADDYFILE}.before-swarm-map"
    run cp -p "$CADDYFILE" "${CADDYFILE}.before-swarm-map"
  fi
  render_caddyfile "$DOMAIN" "$PORT" "$EMAIL" | write_file "$CADDYFILE" 0644 root:root
  run caddy validate --adapter caddyfile --config "$CADDYFILE"
}

setup_firewall() {
  log "Setting firewall rules (ufw)"
  if [[ "$SKIP_SERVICES" == 1 ]]; then
    info "skipped (testing only)"
    return 0
  fi
  local sshd_t="" sock="" ports rule
  sshd_t="$(sshd -T 2>/dev/null || true)"
  sock="$(systemctl show ssh.socket -p Listen 2>/dev/null || true)"
  ports="$(ssh_ports_from "$sshd_t" "${SSH_CONNECTION:-}" "$sock" | tr '\n' ' ')"
  info "ssh stays open on: ${ports}"
  # Every allow rule goes in before the firewall is switched on.
  # shellcheck disable=SC2086 # the port list and each rule are word lists
  while IFS= read -r rule; do
    run ufw $rule
  done < <(firewall_rules "$PORT" $ports)
  run ufw default deny incoming
  run ufw default allow outgoing
  run ufw --force enable
}

start_services() {
  log "Starting Swarm Map"
  if [[ "$SKIP_SERVICES" == 1 ]]; then
    info "skipped (testing only)"
    return 0
  fi
  run systemctl daemon-reload
  run systemctl enable swarm-map.service
  run systemctl restart swarm-map.service
  run systemctl enable caddy
  run systemctl restart caddy
  [[ "$DRY_RUN" == 1 ]] && return 0

  local i
  for i in $(seq 1 60); do
    if curl -fsS -o /dev/null --max-time 5 "http://127.0.0.1:${PORT}/api/health/docker"; then
      info "the app answers on port ${PORT}"
      break
    fi
    if [[ "$i" == 60 ]]; then
      die "Swarm Map did not answer within 2 minutes. See: journalctl -u swarm-map -n 100"
    fi
    sleep 2
  done

  # The certificate is requested on Caddy's first start for the domain.
  for i in $(seq 1 30); do
    if curl -fsS -o /dev/null --max-time 5 --resolve "${DOMAIN}:443:127.0.0.1" "https://${DOMAIN}/api/health/docker"; then
      info "https://${DOMAIN} answers with a valid certificate"
      return 0
    fi
    sleep 3
  done
  warn "no valid certificate for ${DOMAIN} yet. Check that its DNS record points at this server and that ports 80 and 443 are open in your provider's firewall, then see: journalctl -u caddy -n 100"
}

summary() {
  log "Done"
  if [[ "$SKIP_SERVICES" == 1 ]]; then
    info "Testing run: files written, nothing started."
    return 0
  fi
  # The token is shown once: at the end of the first run that gets this far.
  local token_line="unchanged, not shown again (root can read it in ${ENV_FILE})"
  if [[ "$DRY_RUN" == 1 ]]; then
    token_line='<shown once, at the end of the first run>'
  elif [[ ! -e "$TOKEN_SHOWN_MARK" ]]; then
    token_line="$TOKEN"
    : >"$TOKEN_SHOWN_MARK"
    chmod 0600 "$TOKEN_SHOWN_MARK"
  fi
  cat <<EOF

  Swarm Map:       https://${DOMAIN}
  Operator token:  ${token_line}
  Token stored in: ${ENV_FILE} (root only), as HSM_OPERATOR_TOKEN

  Next: open https://${DOMAIN}/login and sign in with the operator token.
  Then add a named account for each person in Settings, under Dashboard
  access, and keep the operator token for recovery.

  Logs:    journalctl -u swarm-map -f
  Update:  run this installer again. It needs no options: it reuses the
           domain, email, ref, repository and port of this run.
EOF
}

# If the run stops early after it generated a token, say where the token is.
# The token itself is never printed here.
on_exit() {
  local status=$?
  if [[ "$status" -ne 0 && "$TOKEN_IS_NEW" == 1 && -f "$ENV_FILE" ]]; then
    printf '\nThis run stopped before it finished. It generated an operator token, stored in %s (root only), as HSM_OPERATOR_TOKEN. Run the installer again once the problem is fixed: it keeps that token and shows it when it finishes.\n' "$ENV_FILE" >&2
  fi
  return 0
}

main() {
  resolve_settings "$@"
  trap on_exit EXIT
  preflight
  if [[ "$DRY_RUN" == 1 ]]; then
    log "Dry run: nothing will be changed"
  fi
  if [[ "$DRY_RUN" != 1 ]] && ! getent ahosts "$DOMAIN" >/dev/null 2>&1; then
    warn "${DOMAIN} does not resolve yet. The certificate cannot be issued until its DNS record points here."
  fi
  save_settings
  install_packages
  create_user
  checkout_source
  build_app
  write_env_file
  write_unit
  write_caddyfile
  # The firewall is on before the app listens on its port.
  setup_firewall
  start_services
  summary
}

# Run only when executed, so tests can source the helpers above.
if ! (return 0 2>/dev/null); then
  main "$@"
fi
