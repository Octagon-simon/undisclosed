// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Simon Ugorji
//
// Electron main ENTRY WRAPPER (package.json "main").
//
// Theia's plugin deployer only deploys LOCAL plugins named in
// THEIA_DEFAULT_PLUGINS / THEIA_PLUGINS / --plugins (see plugin-deployer-impl.js:
// there is NO relative-"plugins"-dir fallback). In dev, `theia start` arranges
// this; a packaged Electron app does NOT. We bundle the VS Code builtin language
// servers under <app>/plugins (electron-builder `files`), so without this the
// shipped app has zero language intelligence — Cmd+Click / go-to-definition /
// references / hover all silently do nothing even though the plugins are present.
//
// Point the deployer at the bundled dir BEFORE requiring the generated main (so
// the deployer, which runs early in the forked backend, inherits it). Set only
// if unset, so an explicit override still wins.
const path = require('path');

// Load the same .env the brain reads (repo `.env` + `~/.undisclosed/.env`) into
// the Electron main process, so LAUNCHER-side vars — read by BrainLauncher /
// the backend module, which don't dotenv-load like the Python brain does — can
// live in one file (e.g. UNDISCLOSED_BRAIN_SELF_HOSTED, UNDISCLOSED_BRAIN_PORT).
// Minimal parser, no dependency. Does NOT override an already-set OS env var.
(function loadDotEnv() {
  const fs = require('fs');
  const os = require('os');
  const candidates = [
    path.join(os.homedir(), '.undisclosed', '.env'),
    path.resolve(__dirname, '.env'),
    path.resolve(process.cwd(), '.env'),
  ];
  for (const file of candidates) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // file absent — fine
    }
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
})();

// One id per app launch, shared by every backend generation. BrainLauncher
// stamps it on the brain it spawns; a brain left over from a previous launch
// (or an older install) has a different one and gets replaced.
if (!process.env.UNDISCLOSED_APP_INSTANCE_ID) {
  process.env.UNDISCLOSED_APP_INSTANCE_ID = `${process.pid}-${Date.now().toString(36)}`;
}

// stamped into the brain's outbound User-Agent so providers see the real app
// version, not a hardcoded string that drifts from package.json.
if (!process.env.UNDISCLOSED_APP_VERSION) {
  try {
    process.env.UNDISCLOSED_APP_VERSION = require('electron').app.getVersion();
  } catch {
    // not running under Electron; the brain falls back to "dev"
  }
}

if (!process.env.THEIA_DEFAULT_PLUGINS) {
  // This file sits at the app root (Resources/app) in the packaged app, next to
  // the bundled `plugins/` dir (matches THEIA_APP_PROJECT_PATH the generated
  // main derives as resolve(lib/backend, '..', '..')).
  const pluginsDir = path.resolve(__dirname, 'plugins');
  process.env.THEIA_DEFAULT_PLUGINS = `local-dir:${pluginsDir}`;
}

// --- Sleep/wake & crash recovery -------------------------------------------
// On macOS, sleeping the machine and resuming can kill the renderer process or
// drop its GPU/compositor context. Chromium then shows a BLANK window with no
// built-in recovery, so the app looks dead until a manual restart. Theia's
// generated main installs no handler for this. We reload the renderer in place
// when it dies — this keeps the backend AND the brain sidecar alive, so it is
// faster and less disruptive than the full app restart it currently takes.
//
// Registered BEFORE requiring the Theia main so the `web-contents-created` hook
// is in place before any window is created. Best-effort: never block startup.
try {
  const electron = require('electron');
  const { app, BrowserWindow } = electron;
  const http = require('http');
  const fs = require('fs');
  const os = require('os');
  const { execFileSync, spawn, spawnSync } = require('child_process');

  // render-process-gone reasons that mean the renderer is actually dead (vs a
  // normal `clean-exit` on quit, which must NOT trigger a reload).
  const RELOAD_REASONS = new Set([
    'crashed',
    'abnormal-exit',
    'oom',
    'killed',
    'launch-failed',
    'integrity-failure',
  ]);

  // Debounce so a genuine crash-loop can't hammer reload() forever.
  const lastReload = new WeakMap();
  const reloadOnce = (wc, why) => {
    if (!wc || wc.isDestroyed()) {
      return;
    }
    const now = Date.now();
    if (now - (lastReload.get(wc) || 0) < 5000) {
      return; // reloaded very recently — let it settle instead of looping
    }
    lastReload.set(wc, now);
    // eslint-disable-next-line no-console
    console.warn(`[undisclosed] renderer recovery: reloading after ${why}`);
    try {
      wc.reload();
    } catch (_e) {
      /* ignore — nothing more we can do here */
    }
  };

  app.on('web-contents-created', (_event, wc) => {
    wc.on('render-process-gone', (_e, details) => {
      const reason = details && details.reason;
      if (RELOAD_REASONS.has(reason)) {
        reloadOnce(wc, `render-process-gone (${reason})`);
      }
    });
  });

  // A GPU-process crash can blank the window while the renderer survives, so
  // render-process-gone never fires — reload every window to re-establish the
  // compositor.
  app.on('child-process-gone', (_event, details) => {
    if (details && details.type === 'GPU') {
      for (const win of electron.BrowserWindow.getAllWindows()) {
        reloadOnce(win.webContents, 'GPU process gone');
      }
    }
  });

  // --- Sleep/wake recovery for the brain + UI --------------------------------
  //
  // Sleeping the Mac and resuming breaks the app in ways the crash hooks above
  // do not cover:
  //
  //  1. Sockets HALF-OPEN. The brain keeps its LISTEN socket, so TCP still
  //     connects, but the connections the clients were already using are gone
  //     and no close frame ever arrives — the renderer's stream and the editor
  //     backend's pooled socket to the brain look alive and then hang.
  //  2. A turn that was mid-flight when the Mac slept is unrecoverable: its
  //     outbound model/MCP sockets are dead, so that turn never finishes and
  //     holds the task. /health can still answer 200 in this state, which is why
  //     a pure health probe is not enough.
  //
  // So on 'resume' we first probe /health. Only if the brain is UNRESPONSIVE do
  // we recycle it, wait for it to answer, then reload every window so the agent
  // panel reattaches. A HEALTHY brain (the common lock/sleep case) is KEPT and
  // the windows are NOT reloaded, so in-memory conversation state survives. In
  // the packaged app the supervisor is the backend's BrainLauncher; in dev it is
  // scripts/brain.sh. Both respawn the brain when it exits.
  //
  // Opt out with UNDISCLOSED_DISABLE_RESUME_RECOVERY=1.
  const BRAIN_PORT = Number(process.env.UNDISCLOSED_BRAIN_PORT || 5001);
  // Let the OS settle after wake before we touch sockets/windows.
  const RESUME_SETTLE_MS = Number(process.env.UNDISCLOSED_RESUME_SETTLE_MS || 1500);
  // How long to wait for a restarted brain to answer before reloading the UI.
  const BRAIN_REVIVE_TIMEOUT_MS = Number(
    process.env.UNDISCLOSED_BRAIN_REVIVE_TIMEOUT_MS || 20000
  );
  const recoveryDisabled =
    process.env.UNDISCLOSED_DISABLE_RESUME_RECOVERY === '1';

  // Whether to recycle the brain on wake even when /health still answers:
  //   auto (default): restart ONLY when the brain is unresponsive on /health.
  //                   A HEALTHY brain is kept across a lock/sleep regardless of
  //                   how long we were out.
  //   always / never: override.
  const FORCE_RESTART = (
    process.env.UNDISCLOSED_RESUME_FORCE_BRAIN_RESTART || 'auto'
  ).toLowerCase();
  // Duration-based force restart. 0 (default) = DISABLED: a healthy brain is KEPT
  // for any sleep length. A positive value recycles the brain (and reloads the
  // editor) when we were asleep at least that many ms EVEN IF /health answers —
  // useful only if you distrust a long-slept brain. The old default (60000)
  // recycled brain + editor on every lock longer than a minute, which is what
  // dropped in-memory conversations after a lock/sleep.
  const FORCE_RESTART_SLEEP_MS = Number(
    process.env.UNDISCLOSED_RESUME_FORCE_RESTART_SLEEP_MS ?? 0
  );

  // Backstop watchdog. A wedged-but-listening brain never exits, so neither the
  // supervisor's exit hook nor a reload fixes it; and a broken state that no
  // power event reported has no trigger at all. This probes /health from the
  // main process and, after a SUSTAINED run of failures while something is still
  // listening, recycles the brain exactly like a wake does. The window is
  // deliberately generous: while a long blocking tool runs, /health legitimately
  // times out, so a short window would kill a busy-but-healthy brain.
  const WATCH_MS = Number(process.env.UNDISCLOSED_DESKTOP_WATCH_MS || 30000);
  const WATCH_FAILS = Number(process.env.UNDISCLOSED_DESKTOP_WATCH_FAILS || 5);

  // Recovery is logged to a file as well as the console. In a packaged app
  // console output goes to the unified log and is effectively invisible, which
  // is why a bad wake used to leave no trace to diagnose afterwards.
  const RECOVERY_LOG = path.join(
    process.env.UNDISCLOSED_DATA_DIR || path.join(os.homedir(), '.undisclosed'),
    'logs',
    'desktop-recovery.log'
  );
  const logLine = (msg) => {
    const line = `${new Date().toISOString()} [undisclosed] ${msg}`;
    // eslint-disable-next-line no-console
    console.warn(line);
    try {
      fs.mkdirSync(path.dirname(RECOVERY_LOG), { recursive: true });
      fs.appendFileSync(RECOVERY_LOG, line + '\n');
    } catch (_e) {
      /* logging is best-effort */
    }
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Plugin hosts always fork from `<app root>/lib/backend/plugin-host`: the repo
  // root in dev, Resources/app in the packaged app.
  const pluginHostMarker = path.join(
    app.isPackaged ? path.resolve(__dirname) : path.resolve(__dirname, '..', '..'),
    'lib',
    'backend',
    'plugin-host'
  );

  /** ps snapshot as {pid, ppid, command}, or undefined when ps is unavailable. */
  const readPsProcesses = () => {
    if (process.platform !== 'darwin') {
      return undefined; // no portable ps shape; never act on a guess
    }
    try {
      return execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], {
        encoding: 'utf8',
        timeout: 5000,
      })
        .split('\n')
        .map((line) => line.trim().split(/\s+/))
        .filter((fields) => fields.length > 2)
        .map((fields) => ({
          pid: Number(fields[0]),
          ppid: Number(fields[1]),
          command: fields.slice(2).join(' '),
        }));
    } catch (_e) {
      return undefined; // ps unavailable: stay out of the way
    }
  };

  // Theia forks the extension host as `<...>/lib/backend/plugin-host`, a child
  // of the backend. Sleep can take it out (macOS reclaims background processes
  // under memory pressure) and Theia never re-forks it: it only shows a
  // "please reload the page" toast, so every extension (SCM, language servers,
  // ...) stays dead until the window is reloaded. ppid 1 means an ORPHAN from an
  // earlier hard kill, which is alive but useless: not a host this backend owns.
  const pluginHostPids = () => {
    const procs = readPsProcesses();
    if (procs === undefined) {
      return undefined;
    }
    return procs
      .filter(
        (p) => p.command.includes('lib/backend/plugin-host') && p.ppid !== 1
      )
      .map((p) => p.pid);
  };

  // Orphans keep their language servers (and those servers' memory) alive
  // forever, so reap them once at startup, before this launch forks its own.
  // Scoped to this app's plugin-host path so another install is never touched.
  const reapOrphanedPluginHosts = () => {
    const procs = readPsProcesses();
    if (procs === undefined) {
      return;
    }
    const childrenOf = new Map();
    for (const p of procs) {
      if (!childrenOf.has(p.ppid)) {
        childrenOf.set(p.ppid, []);
      }
      childrenOf.get(p.ppid).push(p.pid);
    }
    const orphans = procs.filter(
      (p) => p.ppid === 1 && p.command.includes(pluginHostMarker)
    );
    if (orphans.length === 0) {
      return;
    }
    const doomed = [];
    const collect = (pid) => {
      for (const child of childrenOf.get(pid) || []) {
        doomed.push(child);
        collect(child);
      }
    };
    for (const orphan of orphans) {
      doomed.push(orphan.pid);
      collect(orphan.pid);
    }
    for (const pid of doomed) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (_e) {
        /* already gone */
      }
    }
    logLine(
      `reaped ${orphans.length} orphaned plugin host(s) + ` +
        `${doomed.length - orphans.length} language server(s)`
    );
  };

  /** Reload the windows when the extension host died across sleep. True if we
   *  reloaded, so the caller knows a load in flight is ours, not the frontend's. */
  const reloadIfExtensionHostGone = () => {
    if ((process.env.UNDISCLOSED_RESUME_EXTENSION_RECOVERY || '1') === '0') {
      return false;
    }
    const pids = pluginHostPids();
    if (pids === undefined) {
      return false;
    }
    if (pids.length > 0) {
      logLine(`extension host alive (pid ${pids.join(',')}) — keeping UI`);
      return false;
    }
    logLine(
      'extension host is GONE after wake — reloading windows so Theia re-forks it'
    );
    reloadAllWindows();
    return true;
  };

  // The frontend reloads itself when it reconnects to a backend that no longer
  // has its connection context (`reloadOnReconnect` in the Theia frontend
  // config). Log that, so a self-heal is distinguishable from "nothing happened".
  const watchForFrontendSelfReload = () => {
    const armedAt = Date.now();
    for (const win of BrowserWindow.getAllWindows()) {
      const wc = win.webContents;
      if (wc.isDestroyed()) {
        continue;
      }
      const onLoad = () => {
        wc.removeListener('did-finish-load', onLoad);
        if (Date.now() - armedAt < 30000) {
          logLine(
            `renderer finished loading ${Date.now() - armedAt}ms after wake — ` +
              'frontend could not resume its backend connection and reloaded itself'
          );
        }
      };
      wc.once('did-finish-load', onLoad);
      const timer = setTimeout(
        () => wc.removeListener('did-finish-load', onLoad),
        30000
      );
      if (timer.unref) {
        timer.unref();
      }
    }
  };

  /** One /health probe. True only on HTTP 200. */
  const probeBrain = (timeoutMs) =>
    new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };
      const req = http.get(
        {
          host: '127.0.0.1',
          port: BRAIN_PORT,
          path: '/health',
          timeout: timeoutMs,
        },
        (res) => {
          res.resume(); // drain so the socket frees up
          done(res.statusCode === 200);
        }
      );
      req.on('timeout', () => {
        req.destroy();
        done(false);
      });
      req.on('error', () => done(false));
      req.on('close', () => done(false));
    });

  /** PIDs LISTENing on the brain port (LISTEN-only so clients never match). */
  const brainListenerPids = () => {
    try {
      const out =
        spawnSync(
          'lsof',
          ['-nP', `-iTCP:${BRAIN_PORT}`, '-sTCP:LISTEN', '-t'],
          { encoding: 'utf8', timeout: 4000 }
        ).stdout || '';
      return out
        .split('\n')
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => Number.isInteger(n) && n > 0);
    } catch (_e) {
      return [];
    }
  };

  /**
   * True when the user self-hosts the brain (mirrors BrainLauncher.selfHosted).
   * In that mode there is NO in-app supervisor to respawn a killed brain, so
   * recovery must run the user's own restart command instead of waiting.
   */
  const isSelfHosted = () => {
    const v = (
      process.env.UNDISCLOSED_BRAIN_SELF_HOSTED ??
      (process.env.UNDISCLOSED_MANAGE_BRAIN === '0' ? '1' : '')
    )
      .trim()
      .toLowerCase();
    return v === '1' || v === 'true' || v === 'yes' || v === 'on';
  };

  /**
   * Run the self-hoster's UNDISCLOSED_BRAIN_RESTART_CMD (e.g.
   * "/path/to/scripts/brain.sh restart") in a login shell so their PATH/venv
   * resolve. Returns true if a command was launched. Fire-and-forget: the health
   * poll that follows is what confirms the brain actually came back.
   */
  const runSelfHostRestartCmd = () => {
    const cmd = (process.env.UNDISCLOSED_BRAIN_RESTART_CMD || '').trim();
    if (!cmd) {
      return false;
    }
    try {
      const child = spawn('bash', ['-lc', cmd], {
        cwd: process.env.UNDISCLOSED_BRAIN_RESTART_CWD || os.homedir(),
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', (e) => logLine(`self-host restart cmd failed: ${e.message}`));
      child.unref();
      return true;
    } catch (e) {
      logLine(`self-host restart cmd spawn failed: ${e.message}`);
      return false;
    }
  };

  /** Poll /health until it answers or the timeout elapses. */
  const waitForBrain = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await probeBrain(2000)) {
        return true;
      }
      await sleep(750);
    }
    return false;
  };

  const reloadAllWindows = () => {
    for (const win of BrowserWindow.getAllWindows()) {
      try {
        if (!win.isDestroyed()) {
          win.webContents.reload();
        }
      } catch (_e) {
        /* best-effort */
      }
    }
  };

  /**
   * Kill whatever is LISTENing on the brain port and wait for a replacement.
   * The supervisor (BrainLauncher in a packaged app, scripts/brain.sh in dev)
   * sees the child exit and brings up a fresh brain.
   */
  const restartWedgedBrain = async (why) => {
    const pids = brainListenerPids();
    if (!pids.length) {
      // Self-host: nobody in-app will respawn it, so run the user's restart cmd.
      if (isSelfHosted() && runSelfHostRestartCmd()) {
        logLine(
          `brain not listening on :${BRAIN_PORT} after wake (${why}) — ` +
            'ran UNDISCLOSED_BRAIN_RESTART_CMD to revive it'
        );
      } else {
        logLine(
          `brain not listening on :${BRAIN_PORT} after wake (${why}) — ` +
            (isSelfHosted()
              ? 'self-hosted with no UNDISCLOSED_BRAIN_RESTART_CMD set; ' +
                'start it yourself (./scripts/brain.sh start)'
              : 'waiting for the supervisor to (re)start it')
        );
      }
      return waitForBrain(BRAIN_REVIVE_TIMEOUT_MS);
    }
    logLine(
      `restarting brain on :${BRAIN_PORT} (${why}) — pid(s) ${pids.join(', ')}`
    );
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch (_e) {
        /* already gone */
      }
    }
    await sleep(1200);
    for (const pid of brainListenerPids()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (_e) {
        /* already gone */
      }
    }
    // Self-host: BrainLauncher is a no-op, so the exit we just forced won't be
    // respawned by anything in-app. Run the user's restart command ourselves;
    // without it, the self-hosted brain stays down until they restart it by hand
    // (the "I have to run brain.sh restart" the user hit).
    if (isSelfHosted()) {
      if (runSelfHostRestartCmd()) {
        logLine('self-host: ran UNDISCLOSED_BRAIN_RESTART_CMD to revive brain');
      } else {
        logLine(
          'self-host: no UNDISCLOSED_BRAIN_RESTART_CMD set — brain will stay ' +
            'down; set it in ~/.undisclosed/.env or start it yourself'
        );
      }
    }
    if (await waitForBrain(BRAIN_REVIVE_TIMEOUT_MS)) {
      logLine(`brain back up on :${BRAIN_PORT}`);
      return true;
    }
    logLine(
      `brain did NOT come back on :${BRAIN_PORT} within ` +
        `${BRAIN_REVIVE_TIMEOUT_MS}ms — check ~/.undisclosed/logs/brain.log`
    );
    return false;
  };

  const recoverAfterWake = async (sleptMs) => {
    if (recoveryDisabled) {
      return;
    }
    const slept = sleptMs > 0 ? ` (asleep ${Math.round(sleptMs / 1000)}s)` : '';
    logLine(`power resume${slept} — running sleep/wake recovery`);

    const healthy = await probeBrain(4000);
    const force =
      FORCE_RESTART === 'always' ||
      (FORCE_RESTART !== 'never' &&
        (!healthy ||
          (FORCE_RESTART_SLEEP_MS > 0 &&
            sleptMs > 0 &&
            sleptMs >= FORCE_RESTART_SLEEP_MS)));

    if (force) {
      // A brain that slept can still answer /health while its outbound sockets
      // and any in-flight turn are dead. Restart it so the UI reattaches to a
      // clean one — this is the "restart the brain by hand" step, automated.
      await restartWedgedBrain(
        healthy ? 'slept; recycling dead connections' : 'unresponsive on /health'
      );
      // The brain was recycled, so the UI's SSE/sockets point at a dead process
      // — reload to reattach to the fresh one.
      await sleep(RESUME_SETTLE_MS);
      reloadAllWindows();
    } else {
      // Brain healthy and KEPT — do NOT reload. An unconditional reload on every
      // wake (even a brief display sleep) blew away in-memory conversation state
      // and forced a from-history restore; for a single-agent task that restore
      // hits the snapshot-replay path and fails ("Unable to replay this legacy
      // task"), so the just-finished response VANISHED after a sleep/wake. The
      // renderer's SSE already retries/reconnects on its own (see fetchEventSource
      // onerror), so a healthy-brain wake needs no reload.
      logLine('brain healthy after resume — keeping brain + UI (no reload)');
      // A surviving brain does not mean a surviving EDITOR: the extension host
      // is a separate process, and Theia only toasts about it. Reload (which
      // re-forks the host) when it is actually gone, and otherwise log any
      // self-reload the frontend performs after a failed reconnect.
      if (!reloadIfExtensionHostGone()) {
        watchForFrontendSelfReload();
      }
    }
  };

  let watchFailures = 0;
  let watchBusy = false;
  const startBrainWatchdog = () => {
    if ((process.env.UNDISCLOSED_DESKTOP_WATCHDOG || '1') === '0') {
      return;
    }
    const timer = setInterval(async () => {
      if (watchBusy) {
        return;
      }
      watchBusy = true;
      try {
        if (await probeBrain(4000)) {
          watchFailures = 0;
          return;
        }
        if (!brainListenerPids().length) {
          // Nothing listening: a cold start / the supervisor's job, not ours.
          watchFailures = 0;
          return;
        }
        watchFailures += 1;
        logLine(
          `brain /health probe failed (${watchFailures}/${WATCH_FAILS}) on :${BRAIN_PORT}`
        );
        if (watchFailures >= WATCH_FAILS) {
          watchFailures = 0;
          await restartWedgedBrain('watchdog: /health unresponsive');
          reloadAllWindows();
        }
      } finally {
        watchBusy = false;
      }
    }, WATCH_MS);
    if (timer.unref) {
      timer.unref();
    }
  };

  const registerPowerRecovery = () => {
    if (recoveryDisabled) {
      return;
    }
    startBrainWatchdog();
    if (!electron.powerMonitor) {
      return;
    }
    // Record when we went to sleep so 'resume' knows how long the gap was: a
    // brief display blip should not recycle the brain, a real sleep should.
    let sleepStartedAt = 0;
    electron.powerMonitor.on('suspend', () => {
      sleepStartedAt = Date.now();
    });
    electron.powerMonitor.on('resume', () => {
      const sleptMs = sleepStartedAt ? Date.now() - sleepStartedAt : 0;
      sleepStartedAt = 0;
      void recoverAfterWake(sleptMs);
    });
    // A screen LOCK is not a suspend: RAM is retained, sockets survive and the
    // brain keeps running, so there is nothing to recover. These listeners are
    // deliberately NO-OPS (they only log) — a lock must never restart the brain
    // or reload the editor. (A lock that also sleeps the display still surfaces
    // as suspend/resume, which recoverAfterWake now health-gates.)
    electron.powerMonitor.on('lock-screen', () => {
      logLine('screen locked — no recovery (editor + brain stay up)');
    });
    electron.powerMonitor.on('unlock-screen', () => {
      logLine('screen unlocked — no recovery (editor + brain stay up)');
    });
    logLine('sleep/wake recovery armed');
  };

  // --- App Nap / idle-suspension opt-out -------------------------------------
  // macOS App Nap silently freezes a backgrounded or occluded app: its timers
  // stop running, so socket.io's heartbeat and Theia's 5s connection ping blow
  // their deadlines and the editor flips to "Offline - Cannot connect to
  // backend." even though the backend and the brain are both perfectly healthy.
  // A `prevent-app-suspension` power-save blocker maps to an NSProcessInfo
  // activity (NSActivityUserInitiated), which IS the OS-level App Nap opt-out:
  // it keeps the process scheduled while still letting the DISPLAY sleep.
  // It canNOT stop a real user-initiated/system sleep or a power-off; the
  // resume recovery above covers the wake side of those.
  // Opt out with UNDISCLOSED_DISABLE_POWER_SAVE_BLOCKER=1.
  const registerAppNapOptOut = () => {
    if (process.env.UNDISCLOSED_DISABLE_POWER_SAVE_BLOCKER === '1') {
      return;
    }
    try {
      const id = electron.powerSaveBlocker.start('prevent-app-suspension');
      logLine(
        `power-save blocker armed (id=${id}, prevent-app-suspension) - App Nap disabled`
      );
    } catch (e) {
      logLine(`power-save blocker failed to arm: ${e && e.message}`);
    }
  };

  // --- Theia BACKEND (node server) auto-recovery -----------------------------
  //
  // The brain has its own watchdog above; the Theia node BACKEND — the editor's
  // RPC/WS server, forked by the electron main on an ephemeral port — had none.
  // When that forked process dies or wedges, the renderer flips to
  // "Offline - Cannot connect to backend." and STAYS there: Theia's frontend only
  // ever retries the SAME port, so nothing revives it and the only way out was to
  // quit and reopen the entire app by hand.
  //
  // The renderer already knows the truth: core's connection-status service adds
  // `theia-mod-offline` to <body> the instant a ping to the backend fails and
  // removes it the instant one succeeds. We read that class straight out of the
  // page (cheap and authoritative — no second health model to keep in sync).
  //
  // When the renderer has stayed offline for BACKEND_OFFLINE_STRIKES x
  // BACKEND_WATCH_MS (default ~5s), the DEFAULT ('auto') strategy runs a
  // PROBE-GATED LADDER so the cheap fix is tried before the expensive one. A
  // wedged-but-ALIVE backend sets `theia-mod-offline` exactly like a dead one, so
  // we probe the port to tell them apart rather than guessing:
  //   1. parse the backend port from the window's `?port=` query and probe it;
  //   2. if it answers, the process is ALIVE and only the socket died, so RELOAD
  //      the renderer to re-establish the connection. The reload re-points at the
  //      SAME port and touches neither the main process nor the brain sidecar
  //      (:5001), so the agent session and the brain's conversation store
  //      survive — ~2s instead of a full boot. If the reload does not clear the
  //      offline state within the grace window, or the reload budget
  //      (UNDISCLOSED_BACKEND_RELOAD_MAX) is spent, we escalate;
  //   3. if the port does NOT answer (refused / timeout) the process is DEAD, or
  //      the reload rung did not help: quit and relaunch the whole app, capped by
  //      UNDISCLOSED_BACKEND_RELAUNCH_MAX.
  //
  // The "fork a replacement backend in place" step is NOT on the default path: it
  // flapped (offline -> live -> offline -> ...) because the second backend
  // competed with the wedged first one. It survives only behind
  // UNDISCLOSED_BACKEND_RECOVERY_MODE=inplace (the old stay-open strategy).
  // RECOVERY_MODE=relaunch skips the probe and always quits + relaunches.
  //
  // Packaged apps only: in dev the backend is a separate `theia start` server
  // that relaunching Electron would not (and should not) touch.
  // Opt out with UNDISCLOSED_DISABLE_BACKEND_RECOVERY=1.
  const backendRecoveryDisabled =
    process.env.UNDISCLOSED_DISABLE_BACKEND_RECOVERY === '1';
  // 'auto' (default) = probe-gated ladder (reload if alive, relaunch if dead);
  // 'relaunch' = skip the probe, always quit + relaunch; 'inplace' = keep the app
  // open and fork a replacement backend (opt-in, the pre-ladder behavior).
  const BACKEND_RECOVERY_MODE = (
    process.env.UNDISCLOSED_BACKEND_RECOVERY_MODE || 'auto'
  ).toLowerCase();
  // How often we sample the renderer's offline state, and how many consecutive
  // offline reads before we act (~5 x 1s = ~5s of real downtime by default). The
  // renderer only sets `theia-mod-offline` after a backend ping actually fails
  // (and clears it the instant one succeeds), so sustained samples mean the
  // backend is really unreachable, not a transient blip.
  const BACKEND_WATCH_MS = Number(
    process.env.UNDISCLOSED_BACKEND_WATCH_MS || 1000
  );
  const BACKEND_OFFLINE_STRIKES = Number(
    process.env.UNDISCLOSED_BACKEND_OFFLINE_STRIKES || 5
  );
  // Ladder knobs (used in 'auto' mode): how long to wait for the port to answer
  // before deciding alive-vs-dead, how many reloads to try before escalating, and
  // how long to give a just-reloaded renderer to boot and land its first
  // successful ping before the reload rung is deemed a failure.
  const BACKEND_PROBE_MS = Number(
    process.env.UNDISCLOSED_BACKEND_PROBE_MS || 1500
  );
  const BACKEND_RELOAD_MAX = Number(
    process.env.UNDISCLOSED_BACKEND_RELOAD_MAX || 1
  );
  const BACKEND_RELOAD_GRACE_MS = Number(
    process.env.UNDISCLOSED_BACKEND_RELOAD_GRACE_MS || 12000
  );
  // Cap auto-relaunches in an app "session chain" so a backend that dies on every
  // launch cannot turn into an infinite restart loop.
  const BACKEND_RELAUNCH_MAX = Number(
    process.env.UNDISCLOSED_BACKEND_RELAUNCH_MAX || 3
  );

  /** True if ANY HTTP response came back from `port` (even a 404 = server up). */
  const probeBackend = (port, timeoutMs) =>
    new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };
      if (!port) {
        done(false);
        return;
      }
      const req = http.get(
        { host: '127.0.0.1', port, path: '/', timeout: timeoutMs },
        (res) => {
          res.resume(); // drain so the socket frees up
          done(true);
        }
      );
      req.on('timeout', () => {
        req.destroy();
        done(false);
      });
      req.on('error', () => done(false));
      req.on('close', () => done(false));
    });

  /** Ask a renderer whether it is offline and which backend port it targets. */
  const readRendererState = async () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) {
        continue;
      }
      try {
        return await win.webContents.executeJavaScript(
          '(function(){try{return{offline:document.body.classList.contains(' +
            '"theia-mod-offline"),port:new URLSearchParams(location.search)' +
            '.get("port")};}catch(e){return null;}})()',
          true
        );
      } catch (_e) {
        /* window not ready / navigated away — try the next one */
      }
    }
    return null;
  };

  /**
   * Poll the renderer until it reports the backend ONLINE again, or `timeoutMs`
   * elapses. Used after a reload to decide whether the cheap rung worked: a
   * just-reloaded renderer needs a moment to boot the frontend and land its first
   * successful backend ping, and it reads back null while the page is mid-load.
   */
  const waitForBackendOnline = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(1000);
      const state = await readRendererState();
      if (state && !state.offline) {
        return true;
      }
    }
    return false;
  };

  /**
   * Fork a REPLACEMENT Theia backend WITHOUT touching the app.
   *
   * The live ElectronMainApplication (published on globalThis by
   * MainAppBridgeContribution) is the only object that can fork a backend: it
   * holds the globals, the argv and the electron security token. Its own
   * startBackend() re-forks on a fresh ephemeral port and resolves once that
   * server is listening, so we then point every window at the new port. This is
   * the ONE way to revive the backend in place: Theia's start() resolved the port
   * once and never re-resolves, and its built-in restart() only re-creates the
   * WINDOW against that stale (dead) port.
   *
   * Returns the new port, or undefined when the bridge/backend is unavailable.
   */
  const restartBackendInPlace = async () => {
    // `--no-cluster` runs the backend INSIDE this process, so there is no
    // forked server to replace — startBackend() would dynamicRequire it again.
    // Leave that case to the relaunch fallback.
    if (process.argv.indexOf('--no-cluster') !== -1) {
      return undefined;
    }
    const application = globalThis.__undisclosed_main_app__;
    if (!application || typeof application.startBackend !== 'function') {
      return undefined;
    }
    let startTimer;
    let newPort;
    try {
      newPort = await Promise.race([
        application.startBackend(),
        new Promise((_resolve, reject) => {
          startTimer = setTimeout(
            () => reject(new Error('backend start timed out')),
            20000
          );
        }),
      ]);
    } finally {
      if (startTimer) {
        clearTimeout(startTimer);
      }
    }
    if (!newPort) {
      return undefined;
    }
    // The token is generated once per main process, so the replacement shares it,
    // and the security cookie is scoped to `localhost` (not the port) — the
    // reloaded renderer authenticates unchanged. Re-attach anyway so a fresh
    // session still carries the cookie.
    try {
      await application.attachElectronSecurityToken(newPort);
    } catch (_e) {
      /* best-effort */
    }
    // `backendPort` is a resolved-once Deferred; re-point it so any window Theia
    // opens later also targets the live backend.
    try {
      application.backendPort = Promise.resolve(newPort);
    } catch (_e) {
      /* best-effort */
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) {
        continue;
      }
      try {
        const url = new URL(win.webContents.getURL());
        url.searchParams.set('port', String(newPort));
        await win.webContents.loadURL(url.toString());
      } catch (_e) {
        /* window not ready — the next strike retries */
      }
    }
    return newPort;
  };

  let backendOfflineStrikes = 0;
  let backendWatchBusy = false;
  let relaunching = false;
  let backendInPlaceAttempts = 0;
  let backendReloadAttempts = 0;

  // Quit and relaunch the whole app - the manual "close and reopen" step,
  // automated. Graceful quit (not app.exit) so will-quit runs and the
  // brain-teardown sweep frees :5001 before the new instance starts. Capped per
  // app "session chain" so a backend that dies on every launch cannot loop.
  const autoRelaunch = (port) => {
    const attempt = Number(
      process.env.UNDISCLOSED_BACKEND_RELAUNCH_ATTEMPT || 0
    );
    if (attempt >= BACKEND_RELAUNCH_MAX) {
      logLine(
        `backend unreachable on :${port} — already auto-relaunched ` +
          `${attempt} time(s); not relaunching again (raise ` +
          'UNDISCLOSED_BACKEND_RELAUNCH_MAX to retry)'
      );
      return false;
    }
    relaunching = true;
    process.env.UNDISCLOSED_BACKEND_RELAUNCH_ATTEMPT = String(attempt + 1);
    logLine(
      `backend unreachable on :${port} — quitting and relaunching app ` +
        `(attempt ${attempt + 1}/${BACKEND_RELAUNCH_MAX})`
    );
    app.relaunch();
    app.quit();
    return true;
  };

  const startBackendWatchdog = () => {
    const timer = setInterval(async () => {
      if (backendWatchBusy || relaunching) {
        return;
      }
      backendWatchBusy = true;
      try {
        const state = await readRendererState();
        // No renderer answered (mid-reload, blank window): nothing to read yet —
        // the crash hooks above own a dead renderer. Deliberately does NOT reset
        // the counters, so a failing recovery can't hide behind a blank window.
        if (!state) {
          return;
        }
        // Renderer reports the backend online: clear the strike run AND the
        // recovery budgets, so a future death is revived from the bottom of the
        // ladder again.
        if (!state.offline) {
          backendOfflineStrikes = 0;
          backendInPlaceAttempts = 0;
          backendReloadAttempts = 0;
          return;
        }
        backendOfflineStrikes += 1;
        logLine(
          `backend offline in renderer ` +
            `(${backendOfflineStrikes}/${BACKEND_OFFLINE_STRIKES})`
        );
        if (backendOfflineStrikes < BACKEND_OFFLINE_STRIKES) {
          return;
        }
        backendOfflineStrikes = 0;

        const port = Number(state.port);

        // 'relaunch' = skip the probe, always quit + relaunch (the old default).
        if (BACKEND_RECOVERY_MODE === 'relaunch') {
          autoRelaunch(port);
          return;
        }

        // 'auto' (default) = probe-gated ladder. Probe the port first: a backend
        // that is ALIVE but whose socket wedged is fixed by a reload (which keeps
        // the main process and the brain sidecar alive, so the agent session and
        // the conversation store survive); only a DEAD process, or a reload that
        // did not clear the offline state, is worth the full relaunch.
        if (BACKEND_RECOVERY_MODE !== 'inplace') {
          if (await probeBackend(port, BACKEND_PROBE_MS)) {
            if (backendReloadAttempts < BACKEND_RELOAD_MAX) {
              backendReloadAttempts += 1;
              logLine(
                `backend alive on :${port} but renderer offline — reloading ` +
                  `windows (reload ${backendReloadAttempts}/${BACKEND_RELOAD_MAX})`
              );
              reloadAllWindows();
              if (await waitForBackendOnline(BACKEND_RELOAD_GRACE_MS)) {
                logLine(
                  'reload cleared backend offline — recovered without relaunch'
                );
                backendReloadAttempts = 0;
                return;
              }
              logLine('reload did not clear offline — escalating to relaunch');
            } else {
              logLine(
                `reload budget spent (${backendReloadAttempts}/` +
                  `${BACKEND_RELOAD_MAX}) — relaunching`
              );
            }
          } else {
            logLine(
              `backend unreachable on :${port} — process dead, relaunching`
            );
          }
          autoRelaunch(port);
          return;
        }

        // 'inplace': keep the app open. If the port still answers, only the
        // renderer socket died, so reload it; otherwise fork a replacement.
        if (await probeBackend(port, 3000)) {
          logLine(
            `backend alive on :${port} but renderer offline — reloading windows`
          );
          reloadAllWindows();
          return;
        }

        // Revive the BACKEND only and keep the app up. Forking a replacement
        // needs the live main-app instance; when it is absent (older bundle) or
        // the fork fails, fall through to a full app relaunch below.
        if (backendInPlaceAttempts < BACKEND_RELAUNCH_MAX) {
          backendInPlaceAttempts += 1;
          logLine(
            `backend unreachable on :${port} — restarting backend in place ` +
              `(attempt ${backendInPlaceAttempts}/${BACKEND_RELAUNCH_MAX}, app kept open)`
          );
          let newPort;
          try {
            newPort = await restartBackendInPlace();
          } catch (e) {
            logLine(`in-place backend restart failed: ${e && e.message}`);
          }
          if (newPort) {
            logLine(`backend restarted in place on :${newPort} — app kept open`);
            return;
          }
        } else {
          logLine(
            `in-place backend restart gave up after ${backendInPlaceAttempts} ` +
              'attempt(s) — falling back to a full app relaunch'
          );
        }

        // Last resort in 'inplace' mode: fall back to a full relaunch.
        autoRelaunch(port);
      } finally {
        backendWatchBusy = false;
      }
    }, BACKEND_WATCH_MS);
    if (timer.unref) {
      timer.unref();
    }
  };

  const registerBackendRecovery = () => {
    if (backendRecoveryDisabled || !app.isPackaged) {
      return;
    }
    startBackendWatchdog();
    logLine('backend (Theia node server) watchdog armed');
  };

  const onReady = () => {
    reapOrphanedPluginHosts();
    registerPowerRecovery();
    registerAppNapOptOut();
    registerBackendRecovery();
  };
  if (app.isReady()) {
    onReady();
  } else {
    app.once('ready', onReady);
  }
} catch (_e) {
  /* recovery wiring is best-effort; never prevent the app from starting */
}

require('./lib/backend/electron-main.js');
