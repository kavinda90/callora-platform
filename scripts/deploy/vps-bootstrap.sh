#!/usr/bin/env bash
#
# Callora — one-shot VPS bootstrap.
#
# Run this ONCE on a fresh Ubuntu 24.04 VPS as a sudo-capable user.
# Idempotent: re-running is safe — every step short-circuits if already done.
#
#   curl -fsSL https://raw.githubusercontent.com/Fiti-git/callora-platform/main/scripts/deploy/vps-bootstrap.sh | bash
#
# Or after `git clone`:
#   bash scripts/deploy/vps-bootstrap.sh
#
# Sets up:
#   - 4 GB swap file       (essential on the 3.7 GB box)
#   - Docker + compose v2  (official Docker apt repo)
#   - UFW                  (allow 22/80/443; deny everything else)
#   - fail2ban             (SSH brute-force protection)
#   - /srv/callora         (deploy root, owned by current user)
#   - System tunables      (vm.swappiness=10, fs.file-max=2097152, ulimits)
#   - Stops legacy nginx   (frees 80/443 for Caddy in compose)
#
# After this runs, copy the .env template into /srv/callora/.env, edit secrets,
# then trigger the GitHub Actions deploy workflow.

set -Eeuo pipefail

# ── helpers ──────────────────────────────────────────────────────────────────
log()  { printf '\033[1;32m▶\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m✘\033[0m %s\n' "$*" >&2; exit 1; }

require_sudo() {
  if [[ $EUID -eq 0 ]]; then
    die "Run as a regular user, not root. The script will sudo when needed."
  fi
  if ! sudo -n true 2>/dev/null; then
    log "Caching sudo credentials..."
    sudo -v || die "sudo failed."
  fi
}

# ── pre-flight ───────────────────────────────────────────────────────────────
require_sudo

if ! grep -q '^NAME="Ubuntu"' /etc/os-release; then
  warn "Not Ubuntu — proceeding anyway, but tested only on 24.04."
fi

DEPLOY_USER="${SUDO_USER:-$USER}"
DEPLOY_ROOT="/srv/callora"
SWAP_SIZE_GB="${SWAP_SIZE_GB:-4}"

# ── 1. apt update + base tools ───────────────────────────────────────────────
log "apt update + install base tools"
sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
  ca-certificates curl gnupg lsb-release \
  ufw fail2ban htop ncdu jq unzip rsync

# ── 2. swap ──────────────────────────────────────────────────────────────────
if swapon --show | grep -q '/swapfile'; then
  log "swap: /swapfile already active — skipping"
else
  log "swap: creating ${SWAP_SIZE_GB}G /swapfile"
  sudo fallocate -l "${SWAP_SIZE_GB}G" /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  if ! grep -q '^/swapfile' /etc/fstab; then
    echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  fi
fi

# vm.swappiness — prefer RAM, only swap when truly needed
if ! grep -q '^vm.swappiness' /etc/sysctl.d/99-callora.conf 2>/dev/null; then
  log "sysctl: vm.swappiness=10, fs.file-max=2097152"
  sudo tee /etc/sysctl.d/99-callora.conf >/dev/null <<'EOF'
vm.swappiness = 10
vm.overcommit_memory = 1
fs.file-max = 2097152
net.core.somaxconn = 4096
net.ipv4.tcp_max_syn_backlog = 4096
EOF
  sudo sysctl --system >/dev/null
fi

# ── 3. ulimits ───────────────────────────────────────────────────────────────
if ! grep -q '^# callora limits' /etc/security/limits.d/99-callora.conf 2>/dev/null; then
  log "ulimits: nofile 65536 / nproc 32768"
  sudo tee /etc/security/limits.d/99-callora.conf >/dev/null <<'EOF'
# callora limits
*       soft    nofile  65536
*       hard    nofile  65536
*       soft    nproc   32768
*       hard    nproc   32768
EOF
fi

# ── 4. stop existing nginx (frees 80/443 for Caddy in compose) ───────────────
if systemctl is-active --quiet nginx 2>/dev/null; then
  log "nginx: stopping + disabling (Caddy will serve 80/443 from compose)"
  sudo systemctl stop nginx
  sudo systemctl disable nginx
fi

# ── 5. Docker (official apt repo) ────────────────────────────────────────────
if command -v docker >/dev/null 2>&1; then
  log "docker: already installed ($(docker --version | awk '{print $3}' | tr -d ,))"
else
  log "docker: installing from official apt repo"
  sudo install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg | \
    sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
  sudo chmod a+r /etc/apt/keyrings/docker.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
    https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | \
    sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
    docker-ce docker-ce-cli containerd.io \
    docker-buildx-plugin docker-compose-plugin
fi

# add deploy user to docker group (re-login required to take effect)
if ! id -nG "$DEPLOY_USER" | tr ' ' '\n' | grep -qx docker; then
  log "docker: adding $DEPLOY_USER to docker group (log out + back in to apply)"
  sudo usermod -aG docker "$DEPLOY_USER"
fi

# log rotation cap on docker daemon (avoids disk-fill from chatty containers)
if ! sudo test -f /etc/docker/daemon.json; then
  log "docker: configuring log rotation (10m × 3 per container)"
  sudo mkdir -p /etc/docker
  sudo tee /etc/docker/daemon.json >/dev/null <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" },
  "default-address-pools": [
    { "base": "172.20.0.0/16", "size": 24 }
  ]
}
EOF
  sudo systemctl restart docker
fi

# ── 6. UFW ───────────────────────────────────────────────────────────────────
if sudo ufw status | grep -q "Status: active"; then
  log "ufw: already active"
else
  log "ufw: enabling — allow 22/80/443, deny rest"
  sudo ufw default deny incoming
  sudo ufw default allow outgoing
  sudo ufw allow 22/tcp comment "ssh"
  sudo ufw allow 80/tcp comment "http (caddy)"
  sudo ufw allow 443/tcp comment "https (caddy)"
  sudo ufw --force enable
fi

# ── 7. fail2ban (sshd brute-force) ───────────────────────────────────────────
if [[ ! -f /etc/fail2ban/jail.d/sshd.conf ]]; then
  log "fail2ban: configuring sshd jail (5 fails → 1h ban)"
  sudo tee /etc/fail2ban/jail.d/sshd.conf >/dev/null <<'EOF'
[sshd]
enabled = true
port    = ssh
maxretry = 5
findtime = 10m
bantime  = 1h
backend = systemd
EOF
  sudo systemctl enable --now fail2ban
  sudo systemctl restart fail2ban
fi

# ── 8. /srv/callora deploy dir ───────────────────────────────────────────────
if [[ ! -d "$DEPLOY_ROOT" ]]; then
  log "fs: creating $DEPLOY_ROOT (owner: $DEPLOY_USER)"
  sudo mkdir -p "$DEPLOY_ROOT"/{data/postgres,data/redis,data/caddy,backups,logs}
  sudo chown -R "$DEPLOY_USER:$DEPLOY_USER" "$DEPLOY_ROOT"
fi

# .env placeholder (real values pasted by operator before first deploy)
if [[ ! -f "$DEPLOY_ROOT/.env" ]]; then
  log "fs: creating empty $DEPLOY_ROOT/.env (mode 600) — populate before first deploy"
  install -m 600 /dev/null "$DEPLOY_ROOT/.env"
fi

# ── 9. summary ───────────────────────────────────────────────────────────────
cat <<EOF

──────────────────────────────────────────────────────────────────────
  Callora VPS bootstrap complete.

  Deploy user        : $DEPLOY_USER
  Deploy root        : $DEPLOY_ROOT
  Swap               : $(swapon --show=NAME,SIZE --noheadings | head -1 || echo 'NONE')
  Docker             : $(docker --version 2>/dev/null || echo 'NOT INSTALLED')
  UFW                : $(sudo ufw status | head -1)
  fail2ban           : $(systemctl is-active fail2ban)
  nginx              : $(systemctl is-active nginx 2>/dev/null || echo 'inactive (intended)')

  NEXT STEPS
  ──────────
  1. Log out + back in so the docker group takes effect:    exit && ssh ...
  2. Edit $DEPLOY_ROOT/.env with real production secrets.
  3. Trigger the GitHub Actions deploy workflow (or run it
     manually once secrets/SSH key are set).

──────────────────────────────────────────────────────────────────────
EOF
