'use strict';

/**
 * Pi Coding Subagent for mx-Cowork
 *
 * Dual-mode coding subagent inspired by Pi (`read`, `edit`, `write`, `bash`):
 *  1. External `pi` CLI (`pi -p --no-session`) when installed & selected
 *  2. Built-in native Pi 4-tool loop (`read`, `edit`, `write`, `bash`) powered by
 *     mx-Cowork's configured model (Ollama / OpenAI / mx-GPT), with atomic writes,
 *     1-click Undo, automatic syntax checking, and host/container safety guardrails.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const endpoint = require('./endpoint');
const localFiles = require('./local-files');
const containerRunner = require('./container-runner');
const gitTree = require('./git-tree');
const storage = require('./storage');

const PI_BUILTIN_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read',
      description: 'Read a workspace file with line numbers (supports start_line / end_line).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          start_line: { type: 'integer' },
          end_line: { type: 'integer' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit',
      description: 'Surgically replace old_text with new_text in an existing workspace file (1-click Undo + syntax check).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_text: { type: 'string' },
          new_text: { type: 'string' },
          replace_all: { type: 'boolean' },
        },
        required: ['path', 'old_text', 'new_text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write',
      description: 'Create or overwrite a workspace file (atomic write + 1-click Undo + syntax check).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'bash',
      description: 'Run a shell/test/build command in the workspace (auto-uses .venv on host, supports cwd & timeout_sec).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          cwd: { type: 'string' },
          timeout_sec: { type: 'integer' },
        },
        required: ['command'],
      },
    },
  },
];

function detectPiCli(customPath = '') {
  const candidates = [];
  if (customPath && String(customPath).trim()) candidates.push(String(customPath).trim());
  candidates.push(path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'pi.cmd' : 'pi'));
  candidates.push(process.platform === 'win32' ? 'pi.cmd' : 'pi');

  return new Promise((resolve) => {
    const tryNext = (idx) => {
      if (idx >= candidates.length) {
        return resolve({ installed: false, binary: '', version: '' });
      }
      const bin = candidates[idx];
      if (path.isAbsolute(bin) && !fs.existsSync(bin)) return tryNext(idx + 1);
      execFile(bin, ['--version'], { timeout: 3500, windowsHide: true }, (err, stdout) => {
        if (!err) {
          return resolve({
            installed: true,
            binary: bin,
            version: String(stdout || '').trim().split('\n')[0] || 'pi',
          });
        }
        tryNext(idx + 1);
      });
    };
    tryNext(0);
  });
}

async function runExternalPiCli({
  binary,
  task,
  files = [],
  verifyCommand = '',
  workspace,
  model = '',
  timeoutSec = 240,
  signal,
  onDelta,
}) {
  const fullPrompt = [
    String(task || '').trim(),
    verifyCommand ? `\nVerification command to run and pass before finishing:\n\`${verifyCommand}\`` : '',
    '\nBe concise. Report modified files and verification results.',
  ].filter(Boolean).join('\n');

  const args = ['-p', '--no-session', '--mode', 'text'];
  if (model && String(model).trim()) {
    args.push('--model', String(model).trim());
  }
  for (const f of (Array.isArray(files) ? files : []).slice(0, 6)) {
    const clean = String(f || '').trim();
    if (clean) args.push(`@${clean}`);
  }
  args.push('--', fullPrompt);

  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: workspace,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const maxTime = Math.max(20, Math.min(600, Number(timeoutSec) || 240));

    const killChild = () => {
      try { child.kill('SIGKILL'); } catch {}
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killChild();
      reject(new Error(`Pi CLI timed out after ${maxTime}s`));
    }, maxTime * 1000);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChild();
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (b) => {
      const chunk = b.toString('utf8');
      stdout += chunk;
      onDelta?.(chunk);
    });
    child.stderr.on('data', (b) => {
      const chunk = b.toString('utf8');
      stderr += chunk;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      const out = (stdout.trim() || stderr.trim()).slice(0, 12000);
      if (code === 0) {
        resolve({ ok: true, engine: 'cli', exitCode: 0, summary: out || 'Pi CLI completed.' });
      } else {
        reject(new Error(`Pi CLI exited with code ${code}: ${(stderr || stdout).slice(0, 500)}`));
      }
    });
  });
}

async function runBuiltinPiLoop({
  task,
  files = [],
  verifyCommand = '',
  workspace,
  model,
  execTarget = 'host',
  maxSteps = 14,
  mask = (s) => s,
  unmask = (s) => s,
  signal,
  onDelta,
}) {
  const bp = await localFiles.projectBlueprint(workspace).catch(() => ({ text: '' }));
  const preloaded = [];
  for (const rel of (Array.isArray(files) ? files : []).slice(0, 4)) {
    try {
      const r = await localFiles.readFileLines(rel, { startLine: 1, endLine: 220 }, workspace);
      preloaded.push(`[File: ${r.path} (lines ${r.startLine}-${r.endLine} of ${r.totalLines})]\n${r.content}`);
    } catch {}
  }

  const sys = [
    `You are the Pi Coding Subagent (minimalist 4-tool engineer: read, edit, write, bash) working inside ${workspace}.`,
    bp.text ? `[Workspace Blueprint]\n${bp.text.slice(0, 2600)}` : '',
    `Rules:`,
    `1. Read files before editing. Prefer surgical edit(path, old_text, new_text) over full write().`,
    `2. Verify every change using bash (syntax check, unit tests, or the requested verification command).`,
    `3. Fix any errors immediately and re-verify before returning a crisp final summary of changed files and test output.`,
  ].filter(Boolean).join('\n\n');

  const userMsg = [
    preloaded.length ? preloaded.join('\n\n') : '',
    `Coding Task:\n${task}`,
    verifyCommand ? `Required Verification Command:\n${verifyCommand}` : '',
  ].filter(Boolean).join('\n\n');

  const messages = [{ role: 'user', content: mask(userMsg) }];
  const touchedFiles = [];
  const commandsRun = [];
  let finalAnswer = '';
  const steps = Math.max(3, Math.min(30, Number(maxSteps) || 14));

  for (let step = 0; step < steps; step++) {
    if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const res = await endpoint.chatCompletion({
      tier: 'smart',
      model,
      systemPrompt: mask(sys),
      messages,
      tools: PI_BUILTIN_TOOLS,
      think: 'off',
      priority: 'subagent',
      signal,
    });
    const text = unmask(res.content || '');
    const calls = Array.isArray(res.toolCalls) ? res.toolCalls : [];
    if (!calls.length) {
      finalAnswer = text || 'Pi Coding Subagent completed.';
      onDelta?.(finalAnswer);
      break;
    }

    const assistantToolCalls = calls.map((tc, i) => ({
      id: tc.id || `pi_${step}_${i}`,
      type: 'function',
      function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) },
    }));
    messages.push({ role: 'assistant', content: res.content || null, tool_calls: assistantToolCalls });

    for (let i = 0; i < calls.length; i++) {
      const tc = calls[i];
      const name = String(tc.name || '').toLowerCase();
      const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
      let resultTxt = '';
      try {
        if (name === 'read') {
          const p = unmask(String(args.path || ''));
          const r = await localFiles.readFileLines(p, {
            startLine: args.start_line || 1,
            endLine: args.end_line || ((Number(args.start_line) || 1) + 199),
          }, workspace);
          resultTxt = `[${r.path} lines ${r.startLine}-${r.endLine}/${r.totalLines}]\n${r.content}`;
          onDelta?.(`\n[pi:read] ${r.path}\n`);
        } else if (name === 'edit') {
          const p = unmask(String(args.path || ''));
          const r = await localFiles.executeFileAction({
            type: 'patch',
            path: p,
            oldText: unmask(String(args.old_text || '')),
            newText: unmask(String(args.new_text || '')),
            replaceAll: Boolean(args.replace_all),
          }, workspace);
          const abs = localFiles.resolveSafe(p, workspace).abs;
          const syn = await localFiles.quickSyntaxCheck(abs);
          touchedFiles.push(p);
          resultTxt = `✓ ${r.summary}${syn.checked ? `\n[${syn.summary}]` : ''}`;
          onDelta?.(`\n[pi:edit] ${p} (${syn.checked ? syn.summary : 'ok'})\n`);
        } else if (name === 'write') {
          const p = unmask(String(args.path || ''));
          const r = await localFiles.executeFileAction({
            type: 'write',
            path: p,
            content: unmask(String(args.content ?? '')),
          }, workspace);
          const abs = localFiles.resolveSafe(p, workspace).abs;
          const syn = await localFiles.quickSyntaxCheck(abs);
          touchedFiles.push(p);
          resultTxt = `✓ ${r.summary}${syn.checked ? `\n[${syn.summary}]` : ''}`;
          onDelta?.(`\n[pi:write] ${p} (${syn.checked ? syn.summary : 'ok'})\n`);
        } else if (name === 'bash') {
          const cmd = unmask(String(args.command || ''));
          const risk = containerRunner.assessCommandRisk(cmd, '');
          if (risk.highRisk) {
            resultTxt = `Blocked high-risk command: ${risk.reasons.join('; ')}`;
          } else {
            const run = await containerRunner.runInContainer({
              title: `Pi bash: ${cmd.slice(0, 48)}`,
              language: 'bash',
              command: cmd,
              cwd: args.cwd ? unmask(String(args.cwd)) : '',
              timeoutSec: args.timeout_sec || 60,
              execTarget,
              workspace,
            });
            commandsRun.push({ command: cmd, exitCode: run.exitCode, ok: run.ok });
            const out = [run.stdout, run.stderr].filter(Boolean).join('\n').trim() || '(no output)';
            resultTxt = `[Exit ${run.exitCode ?? '?'}]\n${out.slice(0, 4500)}`;
            onDelta?.(`\n[pi:bash] ${cmd.slice(0, 60)} -> exit ${run.exitCode}\n`);
          }
        } else {
          resultTxt = `Unknown Pi tool: ${name}`;
        }
      } catch (err) {
        resultTxt = `Error (${name}): ${err.message}`;
      }
      messages.push({ role: 'tool', tool_call_id: assistantToolCalls[i].id, content: mask(resultTxt.slice(0, 10000)) });
    }
  }

  return {
    ok: true,
    engine: 'builtin',
    touchedFiles: [...new Set(touchedFiles)],
    commandsRun,
    summary: finalAnswer || `Pi Coding Subagent updated ${[...new Set(touchedFiles)].join(', ') || 'workspace'}.`,
  };
}

async function runPiCodingSubagent({
  task,
  files = [],
  verifyCommand = '',
  workspace,
  model = '',
  execTarget = 'host',
  maxSteps = 14,
  mask = (s) => s,
  unmask = (s) => s,
  signal,
  onEvent,
}) {
  const cfg = storage.getSettings();
  const id = storage.newId('pi');
  const startedAt = Date.now();
  const preferred = cfg.piAgentEngine || 'auto'; // 'auto' | 'cli' | 'builtin'
  const cliProbe = preferred === 'builtin' ? { installed: false } : await detectPiCli(cfg.piCliPath || '');
  const useCli = preferred === 'cli' ? cliProbe.installed : (preferred === 'auto' && cliProbe.installed && !cfg.localOllamaOnly);

  onEvent?.('worker_start', {
    id,
    type: 'pi_coder',
    role: 'coder',
    label: useCli ? 'Pi Coder (CLI)' : 'Pi Coder',
    model: useCli ? 'pi-cli' : (model || cfg.smartModel || 'smart'),
    task: String(task || '').slice(0, 180),
    startedAt,
  });

  const onDelta = (chunk) => onEvent?.('worker_delta', { id, delta: chunk });

  try {
    let result;
    if (useCli) {
      try {
        result = await runExternalPiCli({
          binary: cliProbe.binary,
          task,
          files,
          verifyCommand,
          workspace,
          model: cfg.piCliModel || '',
          signal,
          onDelta,
        });
      } catch (cliErr) {
        if (cliErr.name === 'AbortError' || preferred === 'cli') throw cliErr;
        onDelta(`\n[Pi CLI fallback -> Built-in Pi 4-tool loop: ${cliErr.message}]\n`);
        result = await runBuiltinPiLoop({
          task,
          files,
          verifyCommand,
          workspace,
          model: model || cfg.smartModel || 'inkling-2-mini:latest',
          execTarget,
          maxSteps,
          mask,
          unmask,
          signal,
          onDelta,
        });
      }
    } else {
      result = await runBuiltinPiLoop({
        task,
        files,
        verifyCommand,
        workspace,
        model: model || cfg.smartModel || 'inkling-2-mini:latest',
        execTarget,
        maxSteps,
        mask,
        unmask,
        signal,
        onDelta,
      });
    }

    // Auto-record a project-specific Git checkpoint when Pi updated files in a Git repo
    let gitCommit = null;
    try {
      if (workspace && (result.touchedFiles?.length > 0 || result.engine === 'cli')) {
        const cp = await gitTree.checkpoint(workspace, {
          agent: 'pi-agent',
          message: String(task || 'Pi coding edits').slice(0, 96),
          files: result.touchedFiles?.length ? result.touchedFiles : [],
        });
        if (cp?.ok && !cp.skipped) {
          gitCommit = cp;
          onEvent?.('git_tree_updated', { hash: cp.hash, agent: 'pi-agent', message: cp.message });
        }
      }
    } catch {}

    const elapsedMs = Date.now() - startedAt;
    onEvent?.('worker_done', {
      id,
      ok: true,
      elapsedMs,
      summary: `Pi (${result.engine}): ${result.touchedFiles?.length ? `${result.touchedFiles.length} file(s) updated` : 'completed'}${gitCommit?.hash ? ` · git ${gitCommit.hash}` : ''}`,
      brief: result.summary.slice(0, 3000),
      citations: (result.touchedFiles || []).map((p) => ({ type: 'file', title: p, path: p })),
    });
    return { ...result, gitCommit, elapsedMs };
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    onEvent?.('worker_done', {
      id,
      ok: false,
      elapsedMs,
      error: err.message,
      summary: `Pi Coder failed: ${err.message.slice(0, 80)}`,
      citations: [],
    });
    throw err;
  }
}

module.exports = {
  PI_BUILTIN_TOOLS,
  detectPiCli,
  runBuiltinPiLoop,
  runPiCodingSubagent,
};
