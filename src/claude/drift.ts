/**
 * How far the working tree has moved from the graph on disk, for the edit hook's
 * stale count and the end-of-turn sync. One stat per source file, no parsing.
 */
import { join } from 'node:path';
import { contextDirFor } from '../context/node-file.js';
import { driftCount, probeDrift } from '../graph/fingerprint.js';
import { discoverWorkspaceChildren } from '../graph/scopes.js';
import { readWorkspace } from '../graph/workspace.js';
import { resolveContextDir } from './state.js';

/**
 * Files that moved since the last build, or null when that cannot be told (no
 * fingerprint, or the probe failed). A workspace parent has no fingerprint of its
 * own: each child is probed, and a child that appeared or left counts as one.
 */
export function projectDrift(dir: string): number | null {
  try {
    const outDir = resolveContextDir(dir);
    const workspace = readWorkspace(dir, outDir);
    if (!workspace) {
      const drift = probeDrift(dir, outDir);
      return drift ? driftCount(drift) : null;
    }
    const children = discoverWorkspaceChildren(dir);
    const indexed = new Set(workspace.children);
    const current = new Set(children);
    let count = children.filter((c) => !indexed.has(c)).length + workspace.children.filter((c) => !current.has(c)).length;
    for (const child of children) {
      const root = join(dir, child);
      const drift = probeDrift(root, contextDirFor(root));
      if (!drift) return null;
      count += driftCount(drift);
    }
    return count;
  } catch {
    return null;
  }
}
