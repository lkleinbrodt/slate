import asyncio
import json
import socket
from datetime import datetime, timezone

import httpx
import pytest

from slate_mcp import views
from slate_mcp.app import Config, build_apps, serve

# 2026-12-15 09:00 in Los Angeles
NOW = datetime(2026, 12, 15, 17, 0, tzinfo=timezone.utc)


def task(title, **kw):
    return {"id": title, "title": title, "status": "open", **kw}


def snapshot(**kw):
    base = {
        "version": 1,
        "generatedAt": "2026-12-15T16:30:00.000Z",
        "timezone": "America/Los_Angeles",
        "dayStart": "04:00",
        "today": "2026-12-15",
        "tasks": [
            task("on today", doDate="2026-12-15", dueDate="2026-12-16"),
            task("left from yesterday", doDate="2026-12-14"),
            task("overdue backlog", dueDate="2026-12-10"),
            task("due friday", dueDate="2026-12-18"),
            task("someday"),
            task("planned next week", doDate="2026-12-20"),
            task("done today", status="done", doDate="2026-12-15", completedDate="2026-12-15"),
            task("done last week", status="done", completedDate="2026-12-08"),
        ],
        "habits": [
            {"id": "h1", "title": "Meditate", "kind": "build", "days": "Every day", "streak": 4,
             "dueToday": True, "metToday": False, "recent": [{"date": "2026-12-14", "due": True, "met": True}]},
        ],
    }
    base.update(kw)
    return base


def titles(rows):
    return [r["title"] for r in rows]


# -- views ---------------------------------------------------------------------------------


def test_logical_today_respects_day_start():
    # 2026-12-16 02:00 in LA is still the 15th with a 04:00 day start
    late = datetime(2026, 12, 16, 10, 0, tzinfo=timezone.utc)
    assert views.logical_today(late, "America/Los_Angeles", "04:00") == "2026-12-15"
    assert views.logical_today(late, "America/Los_Angeles", "00:00") == "2026-12-16"


def test_today_view():
    v = views.today_view(views.Snapshot(snapshot(), NOW))
    assert v["today"] == "2026-12-15"
    assert "note" not in v
    assert titles(v["today_tasks"]) == ["on today", "left from yesterday", "done today"]
    assert titles(v["overdue_not_on_today"]) == ["overdue backlog"]
    assert titles(v["due_next_7_days_not_on_today"]) == ["due friday"]
    assert v["habits"][0]["metToday"] is False
    assert v["open_task_count"] == 6
    # No internal ids or empty fields
    assert "id" not in v["today_tasks"][0]


def test_task_views():
    s = views.Snapshot(snapshot(), NOW)
    assert titles(views.tasks_view(s, "unscheduled", 7)["tasks"]) == ["overdue backlog", "due friday", "someday"]
    assert titles(views.tasks_view(s, "upcoming", 7)["tasks"]) == ["on today", "due friday", "planned next week"]
    assert titles(views.tasks_view(s, "done", 3)["tasks"]) == ["done today"]
    assert titles(views.tasks_view(s, "done", 30)["tasks"]) == ["done today", "done last week"]
    assert titles(s.search("BACKLOG", False)) == ["overdue backlog"]
    assert titles(s.search("done", False)) == []
    with pytest.raises(ValueError):
        views.tasks_view(s, "nope", 7)


def test_stale_snapshot_says_so_and_hides_today_status():
    s = views.Snapshot(snapshot(generatedAt="2026-12-13T16:00:00Z", today="2026-12-13"), NOW)
    v = views.today_view(s)
    assert "49 hours ago" in v["note"] and "hasn't been opened since 2026-12-13" in v["note"]
    assert "metToday" not in v["habits"][0]


# -- HTTP ----------------------------------------------------------------------------------


@pytest.fixture
def cfg(tmp_path):
    return Config({"SLATE_MCP_DATA_DIR": str(tmp_path / "data"), "SLATE_MCP_TOKEN_FILE": str(tmp_path / "token")})


def client(app):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


async def test_snapshot_only_on_tailnet(cfg):
    public, tailnet = build_apps(cfg, "secret")
    async with client(public) as c:
        assert (await c.post("/snapshot", json=snapshot())).status_code == 404
        assert (await c.get("/setup")).status_code == 404
    async with client(tailnet) as c:
        assert (await c.post("/snapshot", json={"version": 9})).status_code == 400
        assert (await c.post("/snapshot", content=b"x" * 2_100_000)).status_code == 413
        assert (await c.post("/snapshot", json=snapshot())).status_code == 200
        page = (await c.get("/setup")).text
        assert "Bearer secret" in page and "https://slate.landonkleinbrodt.com/mcp" in page
    assert json.loads(cfg.snapshot_file.read_text())["today"] == "2026-12-15"


async def test_mcp_needs_token(cfg):
    public, _ = build_apps(cfg, "secret")
    async with client(public) as c:
        r = await c.post("/mcp", json={})
        assert r.status_code == 401
        r = await c.post("/mcp", json={}, headers={"Authorization": "Bearer wrong"})
        assert r.status_code == 401


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


async def test_end_to_end_over_both_ports(tmp_path):
    token_file = tmp_path / "token"
    cfg = Config(
        {
            "SLATE_MCP_DATA_DIR": str(tmp_path / "data"),
            "SLATE_MCP_TOKEN_FILE": str(token_file),
            "SLATE_MCP_PUBLIC_PORT": str(free_port()),
            "SLATE_MCP_TAILNET_PORT": str(free_port()),
        }
    )
    server = asyncio.create_task(serve(cfg))
    try:
        async with httpx.AsyncClient() as c:
            pub = f"http://127.0.0.1:{cfg.public_port}"
            tn = f"http://127.0.0.1:{cfg.tailnet_port}"
            for _ in range(50):
                try:
                    await c.get(f"{pub}/healthz")
                    await c.get(f"{tn}/healthz")
                    break
                except httpx.ConnectError:
                    await asyncio.sleep(0.1)
            assert (token_file.stat().st_mode & 0o777) == 0o600
            token = token_file.read_text().strip()
            assert (await c.post(f"{tn}/snapshot", json=snapshot())).status_code == 200

            headers = {
                "Authorization": f"Bearer {token}",
                "Accept": "application/json, text/event-stream",
                "MCP-Protocol-Version": "2025-06-18",
            }
            init = {
                "jsonrpc": "2.0", "id": 1, "method": "initialize",
                "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                           "clientInfo": {"name": "test", "version": "0"}},
            }
            r = await c.post(f"{pub}/mcp", json=init, headers=headers)
            assert r.status_code == 200, r.text
            assert "Slate" in r.json()["result"]["instructions"]

            for base in (pub, tn):
                r = await c.post(f"{base}/mcp", headers=headers,
                                 json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
                assert r.status_code == 200, r.text
                names = {t["name"] for t in r.json()["result"]["tools"]}
                assert names == {"get_today", "list_tasks", "search_tasks", "get_habits"}

            r = await c.post(f"{pub}/mcp", headers=headers, json={
                "jsonrpc": "2.0", "id": 3, "method": "tools/call",
                "params": {"name": "list_tasks", "arguments": {"view": "overdue"}}})
            assert r.status_code == 200, r.text
            result = r.json()["result"]
            assert not result.get("isError"), result
            assert "overdue backlog" in json.dumps(result)
    finally:
        server.cancel()
