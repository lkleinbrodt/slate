"""Slate's MCP server: lets Claude (the app, Duet, Code) read Slate. Read-only for now.

Slate keeps its data in SQLite on the phone. The phone pushes a snapshot here over
Tailscale whenever it changes, and the MCP tools answer from that snapshot.

One process, two ports (docs/claude.md):
- public (8101), behind the Cloudflare tunnel: only `/mcp`, with the bearer token.
- tailnet (8102), behind `tailscale serve` :8450: also `POST /snapshot` from the phone,
  and `/setup`, the page that shows the connector URL and token to copy into Claude.
The token is generated on first start into a 0600 file and never logged.
"""

from __future__ import annotations

import asyncio
import hmac
import html
import json
import logging
import os
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

import uvicorn
from mcp.server.mcpserver import MCPServer
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import ToolAnnotations

from . import views

log = logging.getLogger("slate_mcp")

MAX_SNAPSHOT_BYTES = 2_000_000


class Config:
    def __init__(self, env: dict[str, str] | None = None):
        env = dict(os.environ if env is None else env)
        home = Path.home()
        self.data_dir = Path(env.get("SLATE_MCP_DATA_DIR", home / "srv/slate-mcp/data"))
        self.token_file = Path(env.get("SLATE_MCP_TOKEN_FILE", home / ".config/slate-mcp/token"))
        self.public_port = int(env.get("SLATE_MCP_PUBLIC_PORT", "8101"))
        self.tailnet_port = int(env.get("SLATE_MCP_TAILNET_PORT", "8102"))
        self.public_url = env.get("SLATE_MCP_PUBLIC_URL", "https://slate.landonkleinbrodt.com").rstrip("/")

    @property
    def snapshot_file(self) -> Path:
        return self.data_dir / "snapshot.json"


def load_or_create_token(path: Path) -> str:
    if path.exists():
        token = path.read_text().strip()
        if token:
            return token
    path.parent.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(token + "\n")
    log.info("Generated a new token in %s", path)
    return token


class Store:
    def __init__(self, path: Path):
        self.path = path

    def load(self) -> dict[str, Any] | None:
        try:
            return json.loads(self.path.read_text())
        except FileNotFoundError:
            return None

    def save(self, data: dict[str, Any]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data))
        tmp.replace(self.path)


def validate_snapshot(data: Any) -> str | None:
    """An error message, or None if the snapshot looks right."""
    if not isinstance(data, dict):
        return "snapshot must be a JSON object"
    if data.get("version") != views.SNAPSHOT_VERSION:
        return f"unsupported snapshot version {data.get('version')!r}"
    for key in ("tasks", "habits"):
        if not isinstance(data.get(key), list):
            return f"{key} must be a list"
    if not isinstance(data.get("generatedAt"), str):
        return "generatedAt is required"
    return None


NO_DATA = {"note": "Slate hasn't synced to the server yet. Open Slate on the phone (on Tailscale) to sync."}

INSTRUCTIONS = """\
Slate is Landon's personal to-do and habit app. These tools read a copy the phone syncs
whenever Slate is open, so it can be a little behind: each answer says when it's from.

Concepts: a task's doDate is the day he plans to do it (it shows on Today that day); dueDate
is a deadline. A task with no doDate sits on "the Slate", his backlog. Habits are "build"
(a win when done) or "avoid" (a win unless he slipped); streak counts due days in a row.
Read-only: you can't change anything in Slate yet, so suggest changes for him to make."""


def build_mcp(store: Store, now=lambda: datetime.now(timezone.utc)) -> MCPServer:
    mcp = MCPServer("slate", instructions=INSTRUCTIONS)
    ro = ToolAnnotations(readOnlyHint=True, openWorldHint=False)

    def snap() -> views.Snapshot | None:
        data = store.load()
        return views.Snapshot(data, now()) if data else None

    @mcp.tool(annotations=ro)
    def get_today() -> dict[str, Any]:
        """Landon's day in Slate: today's tasks (open and done), habits with today's status
        and streaks, overdue tasks, and what's due in the next week. Start here."""
        s = snap()
        return views.today_view(s) if s else NO_DATA

    @mcp.tool(annotations=ro)
    def list_tasks(
        view: Literal["open", "today", "overdue", "upcoming", "unscheduled", "done"] = "open",
        days: int = 7,
    ) -> dict[str, Any]:
        """List Slate tasks.

        view: open (every open task), today (what Today shows), overdue (past due date),
        upcoming (due or planned in the next `days` days), unscheduled (open, no do date:
        the backlog), done (finished in the last `days` days; the phone sends about 30 days).
        """
        s = snap()
        return views.tasks_view(s, view, max(0, min(days, 365))) if s else NO_DATA

    @mcp.tool(annotations=ro)
    def search_tasks(query: str, include_done: bool = False) -> dict[str, Any]:
        """Find tasks whose title or notes contain `query` (case-insensitive)."""
        s = snap()
        if not s:
            return NO_DATA
        found = s.search(query, include_done)
        return {**s.meta(), "count": len(found), "tasks": [views._task_out(t) for t in found]}

    @mcp.tool(annotations=ro)
    def get_habits() -> dict[str, Any]:
        """Active habits: kind, which days they're due, current streak, today's status, and
        the last two weeks day by day."""
        s = snap()
        return {**s.meta(), "habits": s.habits_out(with_recent=True)} if s else NO_DATA

    return mcp


# -- HTTP ----------------------------------------------------------------------------------


async def _send_json(send, status: int, body: dict[str, Any], headers: list | None = None) -> None:
    payload = json.dumps(body).encode()
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(payload)).encode())]
            + (headers or []),
        }
    )
    await send({"type": "http.response.body", "body": payload})


async def _read_body(receive, limit: int) -> bytes | None:
    body = b""
    while True:
        msg = await receive()
        body += msg.get("body", b"")
        if len(body) > limit:
            return None
        if not msg.get("more_body"):
            return body


def _setup_page(cfg: Config, token: str, store: Store) -> bytes:
    data = store.load()
    last = html.escape(data.get("generatedAt", "?")) if data else "never"
    t = html.escape(token)
    url = html.escape(cfg.public_url + "/mcp")
    return f"""<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>Slate MCP</title>
<style>body{{font:16px system-ui;margin:24px;max-width:640px}}code{{display:block;padding:12px;
background:#f2f2f2;border-radius:8px;word-break:break-all;margin:6px 0 18px;user-select:all}}</style>
<h2>Add Slate to Claude</h2>
<p>Claude → Settings → Connectors → Add custom connector. Tap a box to select it.</p>
<b>URL</b><code>{url}</code>
<b>Header name</b><code>Authorization</code>
<b>Header value</b><code>Bearer {t}</code>
<p>Last sync from the phone: {last}</p>
<p style="color:#888">This page is only on the tailnet.</p>""".encode()


class Gate:
    """Routes and auth in front of the MCP app. `public` is the Cloudflare-facing port."""

    def __init__(self, inner, *, public: bool, token: str, store: Store, cfg: Config):
        self.inner, self.public, self.token, self.store, self.cfg = inner, public, token, store, cfg

    def _authorized(self, scope) -> bool:
        for name, value in scope.get("headers", []):
            if name == b"authorization":
                got = value.decode("latin-1")
                return hmac.compare_digest(got.encode(), f"Bearer {self.token}".encode())
        return False

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.inner(scope, receive, send)
        path, method = scope["path"], scope["method"]

        if path == "/healthz":
            return await _send_json(send, 200, {"ok": True})

        if path == "/mcp" or path.startswith("/mcp/"):
            if not self._authorized(scope):
                return await _send_json(
                    send, 401, {"error": "unauthorized"}, [(b"www-authenticate", b'Bearer realm="slate"')]
                )
            return await self.inner(scope, receive, send)

        if not self.public and path == "/snapshot" and method == "POST":
            body = await _read_body(receive, MAX_SNAPSHOT_BYTES)
            if body is None:
                return await _send_json(send, 413, {"error": "snapshot too large"})
            try:
                data = json.loads(body)
            except ValueError:
                return await _send_json(send, 400, {"error": "invalid JSON"})
            if err := validate_snapshot(data):
                return await _send_json(send, 400, {"error": err})
            data["receivedAt"] = datetime.now(timezone.utc).isoformat()
            self.store.save(data)
            log.info("Snapshot: %d tasks, %d habits", len(data["tasks"]), len(data["habits"]))
            return await _send_json(send, 200, {"ok": True})

        if not self.public and path == "/setup" and method == "GET":
            page = _setup_page(self.cfg, self.token, self.store)
            await send(
                {
                    "type": "http.response.start",
                    "status": 200,
                    "headers": [(b"content-type", b"text/html; charset=utf-8"), (b"cache-control", b"no-store")],
                }
            )
            return await send({"type": "http.response.body", "body": page})

        return await _send_json(send, 404, {"error": "not found"})


def build_apps(cfg: Config, token: str):
    store = Store(cfg.snapshot_file)
    mcp = build_mcp(store)
    inner = mcp.streamable_http_app(
        stateless_http=True,
        json_response=True,
        # Every /mcp request needs the bearer token, which is what DNS rebinding can't forge;
        # the Host is the tunnel's or the tailnet's name, not localhost
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )
    public = Gate(inner, public=True, token=token, store=store, cfg=cfg)
    tailnet = Gate(inner, public=False, token=token, store=store, cfg=cfg)
    return public, tailnet


async def serve(cfg: Config) -> None:
    token = load_or_create_token(cfg.token_file)
    public, tailnet = build_apps(cfg, token)
    servers = [
        # The MCP app's lifespan (its session manager) must run exactly once
        uvicorn.Server(uvicorn.Config(public, host="127.0.0.1", port=cfg.public_port, lifespan="on", proxy_headers=False)),
        uvicorn.Server(uvicorn.Config(tailnet, host="127.0.0.1", port=cfg.tailnet_port, lifespan="off", proxy_headers=False)),
    ]
    await asyncio.gather(*(s.serve() for s in servers))


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    asyncio.run(serve(Config()))


if __name__ == "__main__":
    main()
