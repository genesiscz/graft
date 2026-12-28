import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { readWiring, computeStats } from './stats.js';
import { acquireLock, patchStats, readStats, releaseLock, resolveContextDir } from './state.js';
import { workspaceStats } from './stats.js';
import { claimLock, lockPidOf } from '../util/state.js';
import { projectDrift } from './drift.js';
import { graftCliPath } from './paths.js';
import { contextDirFor } from '../context/node-file.js';
import { readGraph, wiringPath } from '../graph/write.js';
import { readWorkspace, workspacePath, writeWorkspace } from '../graph/workspace.js';
import { discoverWorkspaceChildren } from '../graph/scopes.js';

/** How long the end-of-turn rebuild may take before it is killed. */
const BUILD_TIMEOUT_MS = 120000;

/** MONEY GUARD: plain `graft build` only — structural, $0, offline. Never --deep. */
function realBuild(dir: string, timeout = BUILD_TIMEOUT_MS): void {
  // GRAFT_TEST_CLI is the same seam hooks.ts's graftJson uses, so a test can
  // point this at a stub and inspect the exact argv it was invoked with.
  const cliPath = process.env.GRAFT_TEST_CLI ?? graftCliPath();
  const workspace = readWorkspace(dir, resolveContextDir(dir));
  const children = workspace ? discoverWorkspaceChildren(dir).sort() : [];
  const roots = workspace ? children.map((child) => join(dir, child)) : [dir];
  for (const root of roots) {
    // A workspace's override belongs to its index, never its children's graphs.
    const outDir = workspace ? contextDirFor(root) : resolveContextDir(root);
    const args = [cliPath, 'build', '.'];
    // Mirrors `withContextDirArg` in hooks.ts: a no-op unless GRAFT_DIR is set.
    if (!workspace && process.env.GRAFT_DIR) args.push('--dir', outDir);
    const extensions = readGraph(wiringPath(outDir))?.meta?.extensions;
    if (extensions?.length) args.push('--extensions', ...extensions);
    const env = workspace ? { ...process.env, GRAFT_DIR: undefined } : process.env;
    execFileSync(process.execPath, args, { cwd: root, env, stdio: 'ignore', timeout, windowsHide: true });
  }
  if (workspace) writeWorkspace(dir, { version: 1, children }, resolveContextDir(dir));
}

/**
 * Is there anything to rebuild? `dirty` is the agent's own edits, set by the
 * post-edit hook. The probe catches everything else — a branch switch, an editor
 * save, a `git pull` — which sets no flag and used to be repaired only by a query's
 * inline refresh. No hook refreshes inline any more (a rebuild has no place inside a
 * budget of seconds), so this detached process is where that drift gets fixed. A
 * missing fingerprint is a graph from before probes existed: build once, it lays one
 * down.
 */
function needsBuild(dir: string): boolean {
  return readStats(dir)?.dirty === true || projectDrift(dir) !== 0 || hasBrokenChild(dir);
}

/** A child graph a crash left half-written still matches its fingerprint. Only a
 * workspace pays the read: its parent stats are the sum of these files. */
function hasBrokenChild(dir: string): boolean {
  if (!readWorkspace(dir, resolveContextDir(dir))) return false;
  return discoverWorkspaceChildren(dir).some((child) => {
    const wiring = wiringPath(contextDirFor(join(dir, child)));
    return existsSync(wiring) && !readGraph(wiring);
  });
}

/** With nothing to build, the workspace parent's totals are still re-read from its children. */
function refreshWorkspaceStats(dir: string): void {
  const out = resolveContextDir(dir);
  if (!readWorkspace(dir, out)) return;
  const totals = workspaceStats(dir, out);
  if (totals) patchStats(dir, totals);
}

export function runSync(dir: string, build: (d: string) => void = realBuild, handedOver = false): void {
  if (handedOver) {
    // `graph/refresh.ts` took the lock for this first build and may have exited:
    // the lock names this process instead, so it is not taken over mid-build.
    claimLock(dir);
  } else {
    // Never a repo's first build: that is the user's own `graft build`, opted into.
    const out = resolveContextDir(dir);
    if (!existsSync(out) && !existsSync(workspacePath(dir, out))) return;
    // Under this process's pid, so a lock it leaves behind is reclaimed the moment
    // it is gone. A refusal means another sync, or a query's refresh, holds it and
    // will fix the same drift: nothing to wait for.
    if (lockPidOf(dir) !== process.pid && !acquireLock(dir)) return;
  }
  try {
    if (!handedOver && !needsBuild(dir)) {
      refreshWorkspaceStats(dir);
      return;
    }
    patchStats(dir, { syncing: true });
    build(dir);
    const w = readWiring(dir);
    if (!w && readWorkspace(dir, resolveContextDir(dir))) {
      // A workspace parent has no wiring.json of its own; its graph is workspace.json.
      // Keep its totals real — the union of the children's graphs (#433) — so a sync
      // never overwrites the build's aggregate back to zeros.
      patchStats(dir, {
        dirty: false, staleCount: 0, syncing: false, syncedAt: new Date().toISOString(),
        ...(workspaceStats(dir, resolveContextDir(dir)) ?? {}),
      });
      return;
    }
    if (!w) { patchStats(dir, { syncing: false }); return; } // build ran but output unreadable — stay dirty, retry
    patchStats(dir, {
      dirty: false, staleCount: 0, syncing: false, syncedAt: new Date().toISOString(),
      ...computeStats(w),
    });
  } catch {
    patchStats(dir, { syncing: false }); // leave dirty=true; retry next turn
  } finally {
    releaseLock(dir);
  }
}

export function main(): void {
  const dir = process.argv[2];
  // An optional build timeout in ms: a repo's first build, started by a query
  // (graph/refresh.ts), parses every file and can outlast the end-of-turn budget.
  const timeout = Number(process.argv[3]);
  if (!dir) return;
  // A background build: the person's own work goes first, and on an idle machine it is
  // as fast as before. The `build` child inherits the priority.
  try { setPriority(constants.priority.PRIORITY_LOW); } catch { /* runs at normal priority */ }
  // Only a query's first build passes a timeout, and it holds the lock for us.
  runSync(dir, timeout > 0 ? (d) => realBuild(d, timeout) : realBuild, timeout > 0);
}

// Run only when executed directly (node dist/claude/sync-run.js <dir> [timeoutMs]), not on import.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
