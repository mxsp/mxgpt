'use strict';

/**
 * Project-Specific Git Change Tree & Subagent Branching Engine for mx-Cowork.
 *
 * - Strictly scoped to the active project / workspace directory
 * - Parses real Git DAG (`git log --all --topo-order`) and computes multi-lane
 *   graph coordinates (lanes + curved parent edges) for visual SVG rendering
 * - Supports multi-subagent branches (`subagent/<agent>-<slug>`), automatic
 *   checkpoints, safe `git revert`, branch merge, checkout, and commit diffs
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function runGit(args, cwd, timeout = 12000) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (err.code ?? 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || '').trim(),
          error: err ? err.message : '',
        });
      }
    );
  });
}

function sanitizeBranchPart(raw, fallback = 'task') {
  const s = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return s || fallback;
}

function detectAgentTag(subject, refs = []) {
  const refStr = refs.join(' ').toLowerCase();
  const sub = String(subject || '');
  const m = sub.match(/^\[([a-z0-9_.:-]+)\]/i);
  if (m) return m[1].toLowerCase();
  if (refStr.includes('pi-agent') || refStr.includes('pi/')) return 'pi-agent';
  if (refStr.includes('pacific')) return 'pacific';
  const sm = refStr.match(/subagent\/([a-z0-9_-]+)/);
  if (sm) return `subagent:${sm[1]}`;
  if (refStr.includes('subagent')) return 'subagent';
  return '';
}

async function isGitRepo(workspace) {
  if (!workspace || !fs.existsSync(workspace)) return false;
  const r = await runGit(['rev-parse', '--is-inside-work-tree'], workspace, 4000);
  return r.ok && r.stdout.trim() === 'true';
}

async function ensureLocalIdentity(workspace) {
  const name = await runGit(['config', '--get', 'user.name'], workspace, 3000);
  if (!name.ok || !name.stdout.trim()) {
    await runGit(['config', 'user.name', 'mx-Cowork'], workspace, 3000);
  }
  const email = await runGit(['config', '--get', 'user.email'], workspace, 3000);
  if (!email.ok || !email.stdout.trim()) {
    await runGit(['config', 'user.email', 'cowork@fyreflysystems.de'], workspace, 3000);
  }
}

async function initRepo(workspace, { projectName = '' } = {}) {
  const cwd = path.resolve(workspace);
  if (!fs.existsSync(cwd)) throw new Error(`Workspace folder does not exist: ${cwd}`);
  if (!(await isGitRepo(cwd))) {
    const r = await runGit(['init', '-b', 'main'], cwd);
    if (!r.ok) {
      // Fallback for older git versions without -b
      const r2 = await runGit(['init'], cwd);
      if (!r2.ok) throw new Error(r2.stderr || r2.error || 'git init failed');
    }
  }
  await ensureLocalIdentity(cwd);

  const giPath = path.join(cwd, '.gitignore');
  if (!fs.existsSync(giPath)) {
    fs.writeFileSync(
      giPath,
      [
        'node_modules/',
        '.mx-cowork-trash/',
        '.DS_Store',
        'Thumbs.db',
        '*.log',
        '.env',
        '.env.local',
        '',
      ].join('\n'),
      'utf8'
    );
  }

  // Create initial commit if HEAD does not exist yet
  const head = await runGit(['rev-parse', '--verify', 'HEAD'], cwd, 3000);
  if (!head.ok) {
    await runGit(['add', '-A'], cwd);
    const label = projectName ? `Initial project snapshot (${projectName})` : 'Initial project snapshot';
    await runGit(['commit', '--allow-empty', '-m', `[cowork] ${label}`], cwd);
  }
  return getTree(cwd, { projectName });
}

/**
 * Compute deterministic multi-lane DAG coordinates for a topologically ordered commit list.
 * Each commit gets:
 *   lane: column index (0 = main/primary, 1+ = side/subagent branches)
 *   colorIdx: stable color slot
 *   edges: [{ fromLane, toLane, parentHash, colorIdx }]
 */
function assignGraphLanes(commits) {
  const activeLanes = []; // array of expected commit hashes (or null for free slot)
  const laneColor = new Map(); // lane -> colorIdx
  let nextColor = 0;

  const allocSlot = (hash, preferredLane = -1) => {
    if (preferredLane >= 0 && activeLanes[preferredLane] === null) {
      activeLanes[preferredLane] = hash;
      if (!laneColor.has(preferredLane)) laneColor.set(preferredLane, nextColor++);
      return preferredLane;
    }
    const freeIdx = activeLanes.indexOf(null);
    if (freeIdx >= 0) {
      activeLanes[freeIdx] = hash;
      if (!laneColor.has(freeIdx)) laneColor.set(freeIdx, nextColor++);
      return freeIdx;
    }
    const idx = activeLanes.length;
    activeLanes.push(hash);
    laneColor.set(idx, nextColor++);
    return idx;
  };

  let maxLane = 0;
  const enriched = commits.map((c) => {
    // Find existing lane(s) pointing to this commit
    let lane = activeLanes.indexOf(c.hash);
    if (lane < 0) {
      lane = allocSlot(c.hash);
    }
    const cColor = laneColor.get(lane) ?? lane;

    // Clear any duplicate lanes that were also pointing to c.hash (merge convergence)
    const incomingLanes = [];
    for (let i = 0; i < activeLanes.length; i++) {
      if (activeLanes[i] === c.hash) {
        if (i !== lane) {
          incomingLanes.push(i);
          activeLanes[i] = null;
        }
      }
    }

    // Snapshot pass-through lanes active BEFORE assigning parents
    const passThrough = [];
    for (let i = 0; i < activeLanes.length; i++) {
      if (i !== lane && activeLanes[i] !== null) {
        passThrough.push({ lane: i, colorIdx: laneColor.get(i) ?? i });
      }
    }

    // Assign parents
    const edges = [];
    if (c.parents.length === 0) {
      activeLanes[lane] = null;
    } else {
      // First parent continues down the same lane unless another lane already tracks it
      const p0 = c.parents[0];
      const existingP0 = activeLanes.indexOf(p0);
      if (existingP0 >= 0 && existingP0 !== lane) {
        activeLanes[lane] = null;
        edges.push({ fromLane: lane, toLane: existingP0, parentHash: p0, colorIdx: cColor });
      } else {
        activeLanes[lane] = p0;
        edges.push({ fromLane: lane, toLane: lane, parentHash: p0, colorIdx: cColor });
      }
      // Additional parents (merge commits) branch out to existing or newly allocated lanes
      for (let pi = 1; pi < c.parents.length; pi++) {
        const pHash = c.parents[pi];
        let pLane = activeLanes.indexOf(pHash);
        if (pLane < 0) pLane = allocSlot(pHash);
        const pColor = laneColor.get(pLane) ?? pLane;
        edges.push({ fromLane: lane, toLane: pLane, parentHash: pHash, colorIdx: pColor });
      }
    }

    // Trim trailing null slots
    while (activeLanes.length > 0 && activeLanes[activeLanes.length - 1] === null) {
      activeLanes.pop();
    }
    maxLane = Math.max(maxLane, lane, ...edges.map((e) => Math.max(e.fromLane, e.toLane)), ...passThrough.map((p) => p.lane));

    return {
      ...c,
      lane,
      colorIdx: cColor,
      edges,
      passThrough,
      incomingLanes,
    };
  });

  return { commits: enriched, laneCount: maxLane + 1 };
}

async function getTree(workspace, { limit = 60, projectName = '', projectId = '' } = {}) {
  const cwd = path.resolve(workspace);
  const inside = await isGitRepo(cwd);
  if (!inside) {
    return {
      isRepo: false,
      workspace: cwd,
      projectId,
      projectName,
      currentBranch: '',
      branches: [],
      workingTree: { staged: [], unstaged: [], untracked: [], dirtyCount: 0 },
      commits: [],
      laneCount: 1,
    };
  }

  const [branchRes, statusRes, branchesRes, logRes] = await Promise.all([
    runGit(['branch', '--show-current'], cwd, 4000),
    runGit(['status', '--porcelain=v1'], cwd, 5000),
    runGit(['branch', '--format=%(refname:short)%09%(HEAD)%09%(objectname:short)%09%(committerdate:unix)%09%(subject)'], cwd, 5000),
    runGit([
      'log', '--all', '--topo-order', `-n`, String(limit),
      '--format=%H%x1f%h%x1f%P%x1f%an%x1f%ct%x1f%D%x1f%s',
    ], cwd, 8000),
  ]);

  const currentBranch = branchRes.stdout.trim() || '(detached)';

  const staged = [];
  const unstaged = [];
  const untracked = [];
  for (const line of statusRes.stdout.split(/\r?\n/)) {
    if (!line || line.length < 3) continue;
    const x = line[0];
    const y = line[1];
    const file = line.slice(3).trim();
    if (x === '?' && y === '?') {
      untracked.push({ status: '??', path: file });
    } else {
      if (x !== ' ' && x !== '?') staged.push({ status: x, path: file });
      if (y !== ' ' && y !== '?') unstaged.push({ status: y, path: file });
    }
  }

  const branches = [];
  for (const line of branchesRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name, headMark, shortHash, ts, ...subjParts] = line.split('\t');
    branches.push({
      name: name.trim(),
      isCurrent: headMark.trim() === '*',
      isSubagent: /^(subagent|agent|pi|pacific)\//i.test(name.trim()),
      hash: (shortHash || '').trim(),
      ts: Number(ts || 0) * 1000,
      subject: subjParts.join('\t').trim(),
    });
  }

  const rawCommits = [];
  for (const line of logRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [hash, shortHash, parentsStr, author, tsStr, refsStr, ...subjParts] = line.split('\x1f');
    const subject = subjParts.join('\x1f').trim();
    const parents = parentsStr ? parentsStr.trim().split(/\s+/).filter(Boolean) : [];
    const refs = refsStr
      ? refsStr.split(',').map((r) => r.trim()).filter(Boolean)
      : [];
    const isHead = refs.some((r) => r === 'HEAD' || r.startsWith('HEAD -> '));
    const cleanRefs = refs.map((r) => r.replace(/^HEAD -> /, ''));
    rawCommits.push({
      hash: hash.trim(),
      shortHash: shortHash.trim(),
      parents,
      isMerge: parents.length > 1,
      author: (author || '').trim(),
      ts: Number(tsStr || 0) * 1000,
      refs: cleanRefs,
      isHead,
      subject,
      agent: detectAgentTag(subject, cleanRefs),
    });
  }

  const { commits, laneCount } = assignGraphLanes(rawCommits);

  return {
    isRepo: true,
    workspace: cwd,
    projectId,
    projectName,
    currentBranch,
    branches,
    workingTree: {
      staged,
      unstaged,
      untracked,
      dirtyCount: staged.length + unstaged.length + untracked.length,
    },
    commits,
    laneCount,
  };
}

async function checkpoint(workspace, { message = 'Checkpoint', agent = 'cowork', files = [] } = {}) {
  const cwd = path.resolve(workspace);
  if (!(await isGitRepo(cwd))) {
    return { ok: false, skipped: true, reason: 'Not a Git repository' };
  }
  await ensureLocalIdentity(cwd);
  if (Array.isArray(files) && files.length > 0) {
    await runGit(['add', '--', ...files], cwd);
  } else {
    await runGit(['add', '-A'], cwd);
  }
  const status = await runGit(['status', '--porcelain=v1'], cwd, 4000);
  if (!status.stdout.trim()) {
    return { ok: true, skipped: true, reason: 'Working tree clean (no changes to commit)' };
  }
  const cleanMsg = String(message || 'Update').replace(/\s+/g, ' ').trim().slice(0, 140);
  const prefixed = /^\[[a-z0-9_.:-]+\]/i.test(cleanMsg) ? cleanMsg : `[${sanitizeBranchPart(agent, 'cowork')}] ${cleanMsg}`;
  const res = await runGit(['commit', '-m', prefixed], cwd);
  if (!res.ok) throw new Error(res.stderr || res.error || 'git commit failed');
  const head = await runGit(['rev-parse', '--short', 'HEAD'], cwd, 3000);
  return { ok: true, hash: head.stdout.trim(), message: prefixed };
}

async function createBranch(workspace, { name, agent = '', checkout = true } = {}) {
  const cwd = path.resolve(workspace);
  if (!(await isGitRepo(cwd))) throw new Error('Workspace is not a Git repository. Click "Init Git" first.');
  const clean = sanitizeBranchPart(name, `work-${Date.now().toString(36).slice(-4)}`);
  const fullName = agent ? `subagent/${sanitizeBranchPart(agent, 'agent')}-${clean}` : clean;
  const args = checkout ? ['checkout', '-b', fullName] : ['branch', fullName];
  const res = await runGit(args, cwd);
  if (!res.ok) throw new Error(res.stderr || res.error || `Failed to create branch ${fullName}`);
  return { ok: true, branch: fullName };
}

async function checkoutRef(workspace, ref) {
  const cwd = path.resolve(workspace);
  if (!(await isGitRepo(cwd))) throw new Error('Not a Git repository.');
  const target = String(ref || '').trim();
  if (!target || target.startsWith('-')) throw new Error('Invalid branch or commit reference.');
  // Auto-stash dirty working tree if needed? Better: warn cleanly so user never loses edits.
  const st = await runGit(['status', '--porcelain=v1'], cwd, 4000);
  if (st.stdout.trim()) {
    throw new Error('Commit or discard uncommitted changes before switching branches/commits.');
  }
  const res = await runGit(['checkout', target], cwd);
  if (!res.ok) throw new Error(res.stderr || res.error || `Checkout failed for ${target}`);
  return { ok: true, ref: target };
}

async function mergeBranch(workspace, branchName) {
  const cwd = path.resolve(workspace);
  if (!(await isGitRepo(cwd))) throw new Error('Not a Git repository.');
  const target = String(branchName || '').trim();
  if (!target || target.startsWith('-')) throw new Error('Invalid branch name.');
  await ensureLocalIdentity(cwd);
  const res = await runGit(['merge', '--no-ff', target, '-m', `[merge] Merge branch '${target}'`], cwd);
  if (!res.ok) {
    // Abort conflicted merge to keep workspace clean and report clearly
    await runGit(['merge', '--abort'], cwd);
    throw new Error(`Merge conflict with "${target}" (aborted cleanly): ${res.stderr || res.stdout}`);
  }
  return { ok: true, branch: target, summary: res.stdout.trim() || `Merged ${target}` };
}

async function revertCommit(workspace, hash) {
  const cwd = path.resolve(workspace);
  if (!(await isGitRepo(cwd))) throw new Error('Not a Git repository.');
  const target = String(hash || '').trim();
  if (!/^[0-9a-f]{6,40}$/i.test(target)) throw new Error('Invalid commit hash.');
  await ensureLocalIdentity(cwd);
  const st = await runGit(['status', '--porcelain=v1'], cwd, 4000);
  if (st.stdout.trim()) {
    throw new Error('Commit your uncommitted working-tree changes first before reverting an older commit.');
  }
  const res = await runGit(['revert', '--no-edit', target], cwd);
  if (!res.ok) {
    await runGit(['revert', '--abort'], cwd);
    throw new Error(`Revert conflict on ${target} (aborted cleanly): ${res.stderr || res.stdout}`);
  }
  return { ok: true, reverted: target, summary: `Reverted commit ${target.slice(0, 7)}` };
}

async function getCommitDiff(workspace, hash = '') {
  const cwd = path.resolve(workspace);
  if (!(await isGitRepo(cwd))) throw new Error('Not a Git repository.');
  if (!hash || hash === 'WORKING') {
    const [stat, diff, untracked] = await Promise.all([
      runGit(['diff', 'HEAD', '--stat'], cwd, 5000),
      runGit(['diff', 'HEAD', '--unified=3'], cwd, 8000),
      runGit(['ls-files', '--others', '--exclude-standard'], cwd, 4000),
    ]);
    let text = [stat.stdout.trim(), diff.stdout.trim()].filter(Boolean).join('\n\n');
    if (untracked.stdout.trim()) {
      text += `\n\nUntracked files:\n${untracked.stdout.trim().split('\n').map((f) => `+ ${f}`).join('\n')}`;
    }
    return { ok: true, ref: 'WORKING', diff: text.slice(0, 60000) || '(No uncommitted diff)' };
  }
  const target = String(hash).trim();
  if (!/^[0-9a-f]{6,40}$/i.test(target)) throw new Error('Invalid commit hash.');
  const res = await runGit(['show', '--stat', '--patch', '--unified=3', target], cwd, 8000);
  if (!res.ok) throw new Error(res.stderr || res.error || 'Could not load commit diff');
  return { ok: true, ref: target, diff: res.stdout.slice(0, 60000) };
}

module.exports = {
  isGitRepo,
  initRepo,
  getTree,
  checkpoint,
  createBranch,
  checkoutRef,
  mergeBranch,
  revertCommit,
  getCommitDiff,
  assignGraphLanes,
};
