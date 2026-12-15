# Slate MCP server

Lets Claude (the Claude app, Claude Duet, Claude Code) read Slate's tasks and habits.
Read-only for now. The why and the data flow are in [../docs/claude.md](../docs/claude.md).

```
phone (Slate) ──POST /snapshot──▶ tailnet :8450 ─▶ 127.0.0.1:8102 ┐
                                                                  ├─ slate_mcp ─ data/snapshot.json
Claude ──/mcp + Bearer token──▶ slate.landonkleinbrodt.com ─▶ 127.0.0.1:8101 ┘
         (Cloudflare tunnel)
```

- **Public port 8101** (Cloudflare): only `/mcp` (bearer token) and `/healthz`.
- **Tailnet port 8102** (`tailscale serve` :8450): also `POST /snapshot` (the phone) and
  `GET /setup`, a page with the connector URL and token to copy into Claude.
- The token is generated on first start into `~/.config/slate-mcp/token` (0600). Never print
  it; to rotate, delete the file, restart the unit and update the connector from `/setup`.
- Data: `~/srv/slate-mcp/data/snapshot.json`, the latest snapshot only.

## Tools

`get_today`, `list_tasks(view, days)`, `search_tasks(query, include_done)`, `get_habits`.
The snapshot shape is `MirrorSnapshot` in `lib/logic/mirror.ts`; `slate_mcp/views.py`
reads it. Change both together and bump the version on a breaking change.

## Develop and deploy

```bash
cd server
uv sync
uv run pytest            # includes an end-to-end MCP call over both ports
./deploy.sh              # on chewy: copies to ~/srv/slate-mcp, restarts slate-mcp.service
```

## Connect Claude

On the phone (on Tailscale), Slate → Settings → Claude → Connect Claude opens `/setup`.
In Claude: Settings → Connectors → Add custom connector, URL from that page, and a request
header `Authorization` with the value shown. Connectors carry over to Claude Duet.

## Hardening

The unit (written by `deploy.sh`) applies the limits a user unit can enforce: seccomp
syscall filter, no new privileges, no W+X memory, IPv4/IPv6/Unix sockets only, no
namespaces, a 300 MB memory cap, and umask 077. It **cannot** hide the rest of the home
directory: Ubuntu restricts unprivileged user namespaces, so `ProtectHome`, `BindPaths`,
`PrivateTmp` and similar options are ignored or fail in user units (checked 2026-12-15).
Real filesystem isolation would need a system unit (`DynamicUser=yes`, `StateDirectory=`,
code in `/opt`), which needs sudo. Not done.
