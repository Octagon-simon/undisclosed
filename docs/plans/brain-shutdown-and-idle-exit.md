# Brain shutdown and idle exit

Status: proposed. Nothing below is implemented yet.

## Why

The brain (the Python backend on :5001) stays alive for the whole app session.
It is the heaviest process the app owns: it loads the model stack, chromadb,
and the toolkits, and keeps idle connections open. Some users want it down
without quitting the editor:

1. A task is finished and they want the brain shut down now.
2. The app is idle and the brain should not sit in memory doing nothing.
3. They want to code manually with no AI assist.
4. They want to free memory (RAM), not just hide the panel.

The editor, Theia backend, and app process must stay up in every case. Only
the brain process stops.

## Constraint: one owner for the brain process

The brain is a separate OS process owned by `BrainLauncher` in
`packages/undisclosed-agent/src/node/brain-launcher.ts`. It does two things
that fight an outside shutdown:

- `spawnChild()` exit handler respawns the brain 2s after any exit unless
  `this.stopping` is set.
- `watchdogTick()` probes `/health` every 10s and kills plus respawns a brain
  that fails health.

So a shutdown has to go through the launcher, and the launcher must know the
stop was intentional. A brain that exits itself would be respawned within 2s.

## 1. Launcher state and `shutdown()`

File: `packages/undisclosed-agent/src/node/brain-launcher.ts`

- Add `private stopped = false`, separate from `stopping` (`stopping` means
  app teardown; `stopped` means the user or idle policy stopped the brain).
- Exit handler: return early when `this.stopped` is set, so no respawn timer.
- Watchdog: stop the interval when `shutdown()` runs; do not restart it until
  the brain is started again.
- `async shutdown(reason: 'manual' | 'idle'): Promise<{ ok: boolean; detail: string }>`:
  set `stopped`, cancel `respawnTimer`, clear the watchdog, then reuse the
  SIGTERM-group, grace wait, SIGKILL-group sequence from `onStop()`. Extract
  that kill block into a shared private helper so `onStop()` and `shutdown()`
  call the same code.
- `restart()` clears `stopped` before starting, so the existing Restart path
  also serves as Start. Nothing the launcher does touches the editor or the
  app process.

The brain already shuts down cleanly on SIGTERM: uvicorn shutdown, lifespan
cleanup (MCP toolkits, managed browsers, loop watchdog), and a 5s hard cap.

## 2. Backend routes

File: `packages/undisclosed-agent/src/node/undisclosed-agent-backend-module.ts`

Beside `POST /undisclosed-agent/brain/restart` (same fallback chain):

- `POST /undisclosed-agent/brain/shutdown`
  - packaged app with `launcher.canManage()`: `await launcher.shutdown('manual')`
  - self-hosted: run `UNDISCLOSED_BRAIN_STOP_CMD` in a login shell, mirroring
    how restart reads `UNDISCLOSED_BRAIN_RESTART_CMD`
  - dev / standalone: `scripts/brain.sh stop` (the script already has a `stop`
    verb), same `findBrainScript()` lookup
- `GET /undisclosed-agent/brain/status` returns `stopped | running`. Needed
  because a failed `/health` probe cannot tell "the user stopped it" from "it
  crashed", and the state has to survive a panel reload.

## 3. UI

Files:
- `agent-ui/src/components/BrainStatus/useBrainStatus.ts`
- `agent-ui/src/components/BrainStatus/index.tsx`
- `agent-ui/src/components/CodeAgentWorkspace/AgentSettings.tsx`

- `BrainState` gains `stopped` alongside `checking | live | dead | restarting`.
  The hook reads `/undisclosed-agent/brain/status`; when it says stopped the
  pill shows "Brain stopped" with a Start button, not the red offline warning.
- Settings gets an "Agent backend" section: current state, "Shut down brain",
  and "Start brain" when stopped. If a turn is active, ask for confirmation
  first.
- Sending a chat message while stopped auto-starts the brain, because sending
  is explicit intent. Start waits through the same 20-40s cold-start window
  the restart flow already handles (the hook polls up to 90s).

## 4. Idle auto-shutdown

The brain has to report whether anyone is using it:

- `/health` (or a small `/activity` endpoint) adds `active_turns` (task locks
  with status `processing`, `confirmed`, or `awaiting_approval`) and
  `last_activity_at` (updated by middleware on non-`/health` requests).
- The launcher's existing 10s watchdog tick checks: idle threshold reached,
  zero active turns, no recent activity. When all hold it calls
  `shutdown('idle')`. Putting the trigger in the launcher keeps one owner for
  the process lifetime.
- Threshold: `UNDISCLOSED_BRAIN_IDLE_MINUTES` (default 30) with a Settings
  toggle to turn idle shutdown off.

## Testing

- Launcher: shutdown suppresses respawn and watchdog restart; `restart()`
  after shutdown brings the brain back; `onStop()` still tears down the group.
- Routes: shutdown returns 202 and the brain port closes; status flips to
  stopped; restart returns to running.
- UI: stopped pill renders Start; chat send while stopped triggers restart;
  active turn blocks silent shutdown.
- Idle: fake an idle `/health` body and confirm the launcher shuts down only
  when `active_turns` is 0.

## Open questions

1. Idle default: on at 30 minutes, or off until the user enables it?
2. Should a chat sent while stopped auto-start the brain, or prompt first?
