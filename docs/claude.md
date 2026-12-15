# Claude reads Slate

Built 2026-12-15. Claude (the app, Claude Duet, Claude Code) can read Slate's tasks and
habits through a custom connector. **Read-only for now**; writes are planned (below).

## How it works

Slate's data lives only in SQLite on the phone, so the phone sends a copy out:

1. `lib/services/mirror.ts` builds a snapshot (`lib/logic/mirror.ts`: open tasks, tasks done
   in the last 30 days, active habits with today's status, streaks and the last 14 days) and
   POSTs it to the Slate MCP server on chewy over Tailscale. It sends a few seconds after
   any change and whenever the app comes to the foreground. Failures just wait for the next
   one; Settings → Claude shows the last result and has "Sync now".
2. The server (`server/`, see its README) keeps the latest snapshot and answers MCP tool
   calls from it. Claude reaches it at `https://slate.landonkleinbrodt.com/mcp` through the
   Cloudflare tunnel on chewy, with a bearer token in a request header.

The phone needs no key: the push port is only on the tailnet. The connector token is shown
on the tailnet-only `/setup` page (Settings → Claude → Connect Claude).

Because Slate only syncs while it's open, the copy can be behind. Every tool answer says
when it's from, and notes when Slate hasn't rolled over to today yet.

## Settings

`claude_sync_url` (Settings → Claude → Sync to Claude), default
`https://chewy.tail77f3eb.ts.net:8450`. Empty turns syncing off.

## Next: writes (not built)

Claude's changes (add a task, plan it for today, mark done) would go into a queue on the
server; the phone pulls and applies them through the store actions when it next syncs, and
the next snapshot confirms them. Open questions: conflicts with edits made on the phone in
between, and whether to review Claude's changes before applying (like voice's proposal).
