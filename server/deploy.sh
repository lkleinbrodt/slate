#!/usr/bin/env bash
# Deploy the Slate MCP server. Run ON chewy, from a Slate checkout. Safe to re-run.
#   cd ~/Projects/slate && git pull --ff-only && server/deploy.sh
#   - copies server/ to ~/srv/slate-mcp (code only; data/ and the token are kept)
#   - syncs its venv from uv.lock
#   - installs/restarts the user unit slate-mcp.service (127.0.0.1:8101 public, :8102 tailnet)
#   - exposes the tailnet port at https://chewy.tail77f3eb.ts.net:8450 (leaves other mappings alone)
# The public hostname (slate.landonkleinbrodt.com -> http://localhost:8101) is set in the
# Cloudflare dashboard: the tunnel is remotely managed, so it isn't on disk here.
set -euo pipefail

if [ "$(hostname)" != "chewy" ]; then
  echo "run this on chewy" >&2
  exit 1
fi

export PATH="$HOME/.local/bin:$PATH"
DEST="$HOME/srv/slate-mcp"
PUBLIC_PORT=8101
TAILNET_PORT=8102
HTTPS_PORT=8450
HERE="$(cd "$(dirname "$0")" && pwd)"

if [ -n "$(git -C "$HERE" status --porcelain -- .)" ]; then
  echo "warning: uncommitted changes in server/; deploying them as they are" >&2
fi
echo "deploying $(git -C "$HERE" rev-parse --short HEAD) from $HERE"

mkdir -p "$DEST/data" "$HOME/.config/slate-mcp" "$HOME/.config/systemd/user"
chmod 700 "$DEST/data" "$HOME/.config/slate-mcp"
rsync -a --delete --exclude .venv --exclude data --exclude .pytest_cache --exclude __pycache__ \
  --exclude tests "$HERE/" "$DEST/"
(cd "$DEST" && uv sync -q --frozen --no-dev)

cat > "$HOME/.config/systemd/user/slate-mcp.service" <<UNIT
[Unit]
Description=Slate MCP server (Claude reads Slate; the phone pushes snapshots over Tailscale)
After=network-online.target

[Service]
WorkingDirectory=%h/srv/slate-mcp
Environment=SLATE_MCP_PUBLIC_PORT=$PUBLIC_PORT
Environment=SLATE_MCP_TAILNET_PORT=$TAILNET_PORT
ExecStart=%h/srv/slate-mcp/.venv/bin/python -m slate_mcp.app
Restart=on-failure

# Hardening: /mcp is public (Cloudflare). A user unit can only use limits that don't need
# namespaces: Ubuntu restricts unprivileged user namespaces, so ProtectHome, BindPaths,
# PrivateTmp and the like are silently ignored or fail here (checked 2026-12-15). Hiding the
# rest of the home dir needs a system unit; see server/README.md.
UMask=0077
NoNewPrivileges=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallFilter=~@privileged @resources @mount @debug @cpu-emulation @obsolete
MemoryMax=300M
TasksMax=64

[Install]
WantedBy=default.target
UNIT

systemctl --user daemon-reload
systemctl --user enable slate-mcp.service >/dev/null 2>&1
systemctl --user restart slate-mcp.service
tailscale serve --bg --https=$HTTPS_PORT http://127.0.0.1:$TAILNET_PORT >/dev/null
sleep 2
systemctl --user is-active slate-mcp.service
curl -fsS "http://127.0.0.1:$PUBLIC_PORT/healthz" && echo
echo "tailnet: https://chewy.tail77f3eb.ts.net:$HTTPS_PORT/setup"
