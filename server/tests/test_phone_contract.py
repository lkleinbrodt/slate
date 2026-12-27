"""What the phone actually sends, through the real server.

tests/fixtures/mirror-snapshot.json is built by the app's own code (tests/mirrorSync.test.ts
fails if it drifts), so these catch the app and the server disagreeing about the shape.
"""

import json
from datetime import datetime, timezone
from pathlib import Path

import httpx
import pytest

from slate_mcp import app as slate_app
from slate_mcp import views
from slate_mcp.app import Config, Store, build_apps, build_mcp

FIXTURE = Path(__file__).parents[2] / "tests/fixtures/mirror-snapshot.json"


@pytest.fixture
def phone():
    return json.loads(FIXTURE.read_text())


def at(iso):
    return datetime.fromisoformat(iso).astimezone(timezone.utc)


@pytest.fixture
def cfg(tmp_path):
    return Config({"SLATE_MCP_DATA_DIR": str(tmp_path / "data"), "SLATE_MCP_TOKEN_FILE": str(tmp_path / "token")})


def client(app):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


async def call(mcp, tool, **args):
    result = await mcp.call_tool(tool, args)
    return getattr(result, "structured_content", None) or result[1]


async def test_every_tool_on_a_real_snapshot(cfg, phone):
    _, tailnet = build_apps(cfg, "secret")
    async with client(tailnet) as c:
        assert (await c.post("/snapshot", json=phone)).status_code == 200
    mcp = build_mcp(Store(cfg.snapshot_file), now=lambda: at("2024-07-03T12:00:00-07:00"))

    today = await call(mcp, "get_today")
    assert today["today"] == "2024-07-03" and "note" not in today
    # What the app shows on Today: open tasks (timed ones first), then done
    assert [t["title"] for t in today["today_tasks"]] == ["Dentist", "Call mom", "Water plants"]
    assert today["today_tasks"][0]["startTime"] == "15:00"
    assert [(h["title"], h["streak"], h["metToday"]) for h in today["habits"]] == [
        ("Read", 2, False), ("No soda", 2, True), ("Gym", 1, False)]
    assert [t["title"] for t in today["due_next_7_days_not_on_today"]] == ["Water plants", "File taxes"]

    backlog = await call(mcp, "list_tasks", view="unscheduled")
    assert [t["title"] for t in backlog["tasks"]] == ["File taxes", "Paint café 🎨"]
    assert backlog["tasks"][0]["waitingOn"] == "Call mom"
    done = await call(mcp, "list_tasks", view="done", days=1)
    assert [(t["title"], t["completedDate"]) for t in done["tasks"]] == [("Water plants", "2024-07-03")]
    found = await call(mcp, "search_tasks", query="CAFÉ")
    assert found["count"] == 1
    habits = await call(mcp, "get_habits")
    gym = next(h for h in habits["habits"] if h["title"] == "Gym")
    assert gym["days"] == "Mon/Wed/Fri" and gym["recent"] == [{"date": "2024-07-01", "due": True, "met": True}]


async def test_asking_before_and_after_the_day_start(cfg, phone):
    """At 1 AM it's still the phone's day; at 5 AM it's a new one Slate hasn't opened on."""
    Store(cfg.snapshot_file).save(phone)
    night = await call(build_mcp(Store(cfg.snapshot_file), now=lambda: at("2024-07-04T01:00:00-07:00")), "get_today")
    assert night["today"] == "2024-07-03"
    assert "metToday" in night["habits"][0]

    morning = await call(build_mcp(Store(cfg.snapshot_file), now=lambda: at("2024-07-04T05:00:00-07:00")), "get_today")
    assert morning["today"] == "2024-07-04"
    assert "hasn't rolled over" in morning["note"]
    assert "metToday" not in morning["habits"][0], "yesterday's ticks aren't today's"
    # Unfinished tasks still show, plus what was planned for the new day; done ones don't
    assert [t["title"] for t in morning["today_tasks"]] == ["Dentist", "Call mom"]


async def test_first_run_without_a_snapshot(cfg):
    mcp = build_mcp(Store(cfg.snapshot_file))
    for tool, args in [("get_today", {}), ("list_tasks", {}), ("search_tasks", {"query": "x"}), ("get_habits", {})]:
        assert "hasn't synced" in (await call(mcp, tool, **args))["note"]


async def test_bad_push_keeps_the_last_good_copy(cfg, phone):
    _, tailnet = build_apps(cfg, "secret")
    async with client(tailnet) as c:
        assert (await c.post("/snapshot", json=phone)).status_code == 200
        good = cfg.snapshot_file.read_text()
        for bad in (b"", b"{", b"[]", json.dumps({**phone, "version": 2}).encode(),
                    json.dumps({**phone, "tasks": None}).encode()):
            assert (await c.post("/snapshot", content=bad)).status_code == 400
        assert cfg.snapshot_file.read_text() == good


async def test_public_port_reveals_nothing_without_the_token(cfg, phone):
    """The Cloudflare-facing port: no data, no setup page, however the path is written."""
    public, _ = build_apps(cfg, "secret")
    Store(cfg.snapshot_file).save(phone)
    async with client(public) as c:
        for path in ("/setup", "/setup/", "//setup", "/snapshot", "/mcp/../setup", "/%73etup", "/"):
            r = await c.get(path)
            assert r.status_code in (401, 404), path
            assert "secret" not in r.text and "Dentist" not in r.text
        for auth in ("secret", "Bearer ", "bearer secret", "Bearer secret2", "Bearer secre", "Bearer sécret"):
            r = await c.post("/mcp", json={}, headers={"Authorization": auth.encode("utf-8")})
            assert r.status_code == 401, auth


async def test_token_survives_a_restart(cfg):
    first = slate_app.load_or_create_token(cfg.token_file)
    assert slate_app.load_or_create_token(cfg.token_file) == first
    cfg.token_file.write_text("\n")  # emptied by hand: make a new one, never accept ""
    assert len(slate_app.load_or_create_token(cfg.token_file)) > 20
