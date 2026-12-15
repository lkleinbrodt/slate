"""What the MCP tools return, computed from the snapshot the phone pushed.

Pure functions over a snapshot dict, so they test without a server. The snapshot's shape
is `MirrorSnapshot` in lib/logic/mirror.ts; keep the two in step.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

SNAPSHOT_VERSION = 1

# Older than this and the answer says so: Slate only pushes while it's open
STALE_AFTER = timedelta(hours=12)


def logical_today(now: datetime, tz: str, day_start: str) -> str:
    """Slate's day: before `day_start` (HH:mm) it's still the day before."""
    try:
        zone = ZoneInfo(tz)
    except Exception:
        zone = timezone.utc
    local = now.astimezone(zone)
    hh, mm = (int(x) for x in day_start.split(":"))
    if (local.hour, local.minute) < (hh, mm):
        local -= timedelta(days=1)
    return local.date().isoformat()


def _add_days(day: str, n: int) -> str:
    return (date.fromisoformat(day) + timedelta(days=n)).isoformat()


def _task_out(t: dict[str, Any]) -> dict[str, Any]:
    """A task without empty fields or internal ids Claude can't use."""
    keep = (
        "title",
        "notes",
        "status",
        "doDate",
        "startTime",
        "durationMin",
        "dueDate",
        "repeat",
        "waitingOn",
        "completedDate",
    )
    return {k: t[k] for k in keep if t.get(k) not in (None, "")}


class Snapshot:
    def __init__(self, data: dict[str, Any], now: datetime):
        self.data = data
        self.now = now
        self.today = logical_today(now, data.get("timezone") or "UTC", data.get("dayStart") or "04:00")
        self.tasks: list[dict[str, Any]] = data.get("tasks", [])
        self.habits: list[dict[str, Any]] = data.get("habits", [])

    def meta(self) -> dict[str, Any]:
        """Header on every answer: how fresh the data is."""
        out: dict[str, Any] = {"today": self.today, "as_of": self.data.get("generatedAt")}
        notes = []
        try:
            generated = datetime.fromisoformat(self.data["generatedAt"].replace("Z", "+00:00"))
            if self.now - generated > STALE_AFTER:
                hours = int((self.now - generated).total_seconds() // 3600)
                notes.append(f"Slate last synced {hours} hours ago; anything since then is missing.")
        except (KeyError, ValueError, AttributeError):
            notes.append("The snapshot has no valid timestamp.")
        if self.data.get("today") and self.data["today"] != self.today:
            notes.append(
                f"Slate hasn't been opened since {self.data['today']}, so its Today list hasn't "
                "rolled over: unfinished tasks from then will move to today when it opens."
            )
        if notes:
            out["note"] = " ".join(notes)
        return out

    # -- task views -------------------------------------------------------------------

    def open_tasks(self) -> list[dict[str, Any]]:
        return [t for t in self.tasks if t.get("status") == "open"]

    def today_tasks(self) -> list[dict[str, Any]]:
        """What Today shows: open tasks to do today or earlier, plus what was done today."""
        out = []
        for t in self.tasks:
            do = t.get("doDate")
            if t.get("status") == "open" and do and do <= self.today:
                out.append(t)
            elif t.get("status") == "done" and (t.get("completedDate") == self.today or do == self.today):
                out.append(t)
        return sorted(out, key=lambda t: (t.get("status") == "done", t.get("startTime") or "99", t.get("dueDate") or "9999"))

    def overdue(self) -> list[dict[str, Any]]:
        return sorted(
            (t for t in self.open_tasks() if t.get("dueDate") and t["dueDate"] < self.today),
            key=lambda t: t["dueDate"],
        )

    def upcoming(self, days: int) -> list[dict[str, Any]]:
        """Open tasks due, or planned, from today through `days` days out."""
        end = _add_days(self.today, days)
        out = [
            t
            for t in self.open_tasks()
            if (t.get("dueDate") and self.today <= t["dueDate"] <= end)
            or (t.get("doDate") and self.today < t["doDate"] <= end)
        ]
        return sorted(out, key=lambda t: min(x for x in (t.get("dueDate"), t.get("doDate")) if x))

    def unscheduled(self) -> list[dict[str, Any]]:
        return [t for t in self.open_tasks() if not t.get("doDate")]

    def done(self, days: int) -> list[dict[str, Any]]:
        start = _add_days(self.today, -days)
        out = [t for t in self.tasks if t.get("status") == "done" and (t.get("completedDate") or "") >= start]
        return sorted(out, key=lambda t: t.get("completedDate") or "", reverse=True)

    def search(self, query: str, include_done: bool) -> list[dict[str, Any]]:
        q = query.lower().strip()
        pool = self.tasks if include_done else self.open_tasks()
        return [t for t in pool if q in (t.get("title") or "").lower() or q in (t.get("notes") or "").lower()]

    # -- habits -----------------------------------------------------------------------

    def habits_out(self, with_recent: bool) -> list[dict[str, Any]]:
        out = []
        fresh = self.data.get("today") == self.today
        for h in self.habits:
            row = {
                "title": h.get("title"),
                "kind": h.get("kind"),
                "days": h.get("days"),
                "streak": h.get("streak"),
            }
            if h.get("notes"):
                row["notes"] = h["notes"]
            # "Done today" only means anything if the snapshot is from today
            if fresh:
                row["dueToday"] = h.get("dueToday")
                row["metToday"] = h.get("metToday")
            if with_recent:
                row["recent"] = h.get("recent", [])
            out.append(row)
        return out


def today_view(s: Snapshot) -> dict[str, Any]:
    on_today = {id(t) for t in s.today_tasks()}
    return {
        **s.meta(),
        "today_tasks": [_task_out(t) for t in s.today_tasks()],
        "habits": s.habits_out(with_recent=False),
        "overdue_not_on_today": [_task_out(t) for t in s.overdue() if id(t) not in on_today],
        "due_next_7_days_not_on_today": [
            _task_out(t)
            for t in s.upcoming(7)
            if id(t) not in on_today and t.get("dueDate") and t["dueDate"] <= _add_days(s.today, 7)
        ],
        "open_task_count": len(s.open_tasks()),
    }


VIEWS = ("open", "today", "overdue", "upcoming", "unscheduled", "done")


def tasks_view(s: Snapshot, view: str, days: int) -> dict[str, Any]:
    if view == "open":
        tasks = s.open_tasks()
    elif view == "today":
        tasks = s.today_tasks()
    elif view == "overdue":
        tasks = s.overdue()
    elif view == "upcoming":
        tasks = s.upcoming(days)
    elif view == "unscheduled":
        tasks = s.unscheduled()
    elif view == "done":
        tasks = s.done(days)
    else:
        raise ValueError(f"view must be one of {', '.join(VIEWS)}")
    return {**s.meta(), "view": view, "count": len(tasks), "tasks": [_task_out(t) for t in tasks]}
