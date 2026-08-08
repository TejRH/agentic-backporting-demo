#!/usr/bin/env bash
# Provision the remediation pipeline demo on a fresh Amazon Linux 2023 host.
# Run as: sudo bash setup.sh <public-hostname> <basic-auth-user>
#
# Installs Node, Caddy (for automatic HTTPS), a systemd unit, and a reverse
# proxy with HTTP basic auth. The app itself binds to 127.0.0.1 only.

set -euo pipefail

HOSTNAME_ARG="${1:-}"
AUTH_USER="${2:-demo}"
APP_DIR=/opt/remediation-demo
APP_USER=remediation

if [ -z "$HOSTNAME_ARG" ]; then
  echo "usage: sudo bash setup.sh <public-hostname> [basic-auth-user]" >&2
  echo "example: sudo bash setup.sh demo.sandbox582.opentlc.com demo" >&2
  exit 1
fi

echo "==> Installing packages"
dnf install -y --quiet nodejs git tar

echo "==> Installing Caddy"
# Amazon Linux 2023 has no COPR/EPEL, so install the official static binary.
if ! command -v caddy >/dev/null 2>&1; then
  CADDY_VER="2.10.0"
  ARCH="amd64"
  [ "$(uname -m)" = "aarch64" ] && ARCH="arm64"
  curl -fsSL -o /tmp/caddy.tar.gz \
    "https://github.com/caddyserver/caddy/releases/download/v${CADDY_VER}/caddy_${CADDY_VER}_linux_${ARCH}.tar.gz"
  tar -xzf /tmp/caddy.tar.gz -C /tmp caddy
  install -m 0755 /tmp/caddy /usr/bin/caddy
  rm -f /tmp/caddy.tar.gz /tmp/caddy
fi
caddy version

id -u caddy >/dev/null 2>&1 || useradd --system --home /var/lib/caddy --create-home --shell /sbin/nologin caddy
mkdir -p /etc/caddy /var/lib/caddy /var/log/caddy
chown -R caddy:caddy /var/lib/caddy /var/log/caddy

cat > /etc/systemd/system/caddy.service <<'CADDYUNIT'
[Unit]
Description=Caddy web server
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
User=caddy
Group=caddy
ExecStart=/usr/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/bin/caddy reload --config /etc/caddy/Caddyfile --force
TimeoutStopSec=5s
LimitNOFILE=1048576
PrivateTmp=true
ProtectSystem=full
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
CADDYUNIT

echo "==> Creating service account"
id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /sbin/nologin "$APP_USER"

echo "==> Installing application to $APP_DIR"
mkdir -p "$APP_DIR"
# Expects the app to already be present at $APP_DIR (uploaded separately).
if [ ! -f "$APP_DIR/package.json" ]; then
  echo "ERROR: $APP_DIR/package.json not found. Upload the app first." >&2
  exit 1
fi
cd "$APP_DIR"
npm install --omit=dev --no-audit --no-fund
chown -R "$APP_USER":"$APP_USER" "$APP_DIR"
chmod 600 "$APP_DIR/.env" 2>/dev/null || true

echo "==> Generating basic-auth credentials"
AUTH_PASS="$(openssl rand -base64 18)"
AUTH_HASH="$(caddy hash-password --plaintext "$AUTH_PASS")"

echo "==> Writing Caddyfile"
cat > /etc/caddy/Caddyfile <<CADDY
${HOSTNAME_ARG} {
    encode gzip

    basic_auth {
        ${AUTH_USER} ${AUTH_HASH}
    }

    reverse_proxy 127.0.0.1:4559

    header {
        Strict-Transport-Security "max-age=31536000"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "no-referrer"
    }
}
CADDY

echo "==> Writing systemd unit"
cat > /etc/systemd/system/remediation-demo.service <<UNIT
[Unit]
Description=Agentic CVE backport pipeline demo
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
WorkingDirectory=${APP_DIR}
Environment=NODE_ENV=production
Environment=HOST=127.0.0.1
Environment=PORT=4559
EnvironmentFile=${APP_DIR}/.env
ExecStart=/usr/bin/node ${APP_DIR}/server.js
Restart=always
RestartSec=3

# Hardening. The app writes only inside its own directory and /tmp.
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${APP_DIR}/lib

[Install]
WantedBy=multi-user.target
UNIT

echo "==> Starting services"
systemctl daemon-reload
systemctl enable --now remediation-demo
systemctl enable --now caddy
systemctl restart caddy

echo ""
echo "==================================================================="
echo " URL:      https://${HOSTNAME_ARG}"
echo " Username: ${AUTH_USER}"
echo " Password: ${AUTH_PASS}"
echo "==================================================================="
echo ""
echo "Save that password now — it is not stored anywhere in plaintext."
echo "Logs:  journalctl -u remediation-demo -f"
