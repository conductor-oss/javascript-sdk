/**
 * Shared helpers for TypeScript e2e tests.
 *
 * Provides workflow inspection, diagnostic formatting, and assertion utilities.
 * All validation is algorithmic — no LLM output parsing.
 */

import { it, expect } from '@jest/globals';

/** Jest replacement for vitest's `it.skipIf(cond)` modifier. */
export const itSkipIf = (cond: unknown) => (cond ? it.skip : it);

/**
 * Jest replacement for vitest's two-argument `expect(actual, message)`.
 * Prepends the diagnostic message to the matcher's failure output. Chained
 * modifiers (`.not`, `.resolves`, ...) still work but lose the prefix —
 * jest has no native per-assertion messages.
 */
export function expectMsg(actual: unknown, message?: string): ReturnType<typeof expect> {
  const e = expect(actual);
  if (!message) return e;
  return new Proxy(e, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        try {
          return v.apply(target, args);
        } catch (err) {
          if (err instanceof Error) {
            err.message = `${message}\n${err.message}`;
          }
          throw err;
        }
      };
    },
  }) as ReturnType<typeof expect>;
}

const SERVER_URL = process.env.CONDUCTOR_SERVER_URL ?? 'http://localhost:8080/api';
const BASE_URL = SERVER_URL.replace(/\/api$/, '');
export const MODEL = process.env.CONDUCTOR_AGENT_LLM_MODEL ?? 'openai/gpt-4o-mini';
export const ANTHROPIC_MODEL = process.env.CONDUCTOR_AGENT_ANTHROPIC_MODEL ?? 'anthropic/claude-sonnet-4-6';
export const MCP_TESTKIT_URL = process.env.MCP_TESTKIT_URL ?? 'http://localhost:3001';
export const TIMEOUT = 300_000; // 5 min per run — CI runners are slower

// ── Workflow API ────────────────────────────────────────────────────────

export async function getWorkflow(executionId: string): Promise<Record<string, unknown>> {
  const resp = await fetch(`${BASE_URL}/api/workflow/${executionId}`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) throw new Error(`Workflow fetch failed: ${resp.status}`);
  return resp.json() as Promise<Record<string, unknown>>;
}

export function getOutputText(result: { output: unknown }): string {
  const output = result.output as Record<string, unknown> | undefined;
  if (!output) return '';
  if (typeof output === 'object' && 'result' in output) {
    const results = output.result;
    if (typeof results === 'string') return results;
    if (Array.isArray(results)) {
      return results
        .map((r: unknown) => {
          if (typeof r === 'string') return r;
          if (typeof r === 'object' && r !== null) {
            const obj = r as Record<string, unknown>;
            return (obj.text ?? obj.content ?? JSON.stringify(r)) as string;
          }
          return String(r);
        })
        .join('');
    }
    return String(output);
  }
  return String(output);
}

export function runDiagnostic(result: Record<string, unknown>): string {
  const parts: string[] = [
    `status=${result.status}`,
    `executionId=${result.executionId}`,
  ];
  const output = result.output as Record<string, unknown> | undefined;
  if (output && typeof output === 'object') {
    parts.push(`outputKeys=${Object.keys(output)}`);
    if ('finishReason' in output) parts.push(`finishReason=${output.finishReason}`);
  }
  return parts.join(' | ');
}

// ── Credential helper ────────────────────────────────────────────────────
// Writes directly to the server's secret store (PUT/DELETE /api/secrets/{name}) —
// the same store the agentspan CLI targets, and what tools resolve at runtime.
// Using the API keeps these tests deterministic regardless of the local CLI's
// ambient config (~/.agentspan/config.json may point at a different/managed server).

export async function credentialSet(name: string, value: string): Promise<void> {
  const resp = await fetch(`${SERVER_URL}/secrets/${encodeURIComponent(name)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain' },
    body: value,
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`credentialSet(${name}) failed: HTTP ${resp.status}`);
}

export async function credentialDelete(name: string): Promise<void> {
  try {
    await fetch(`${SERVER_URL}/secrets/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    // Ignore errors during cleanup (e.g., already deleted).
  }
}

// ── Secret-write capability probe ─────────────────────────────────────────
// A standalone conductor-oss server's secret store can be env-backed and
// read-only (`PUT /api/secrets/{name}` -> 500 "env-backed secrets are
// read-only") -- credentials only exist if pre-seeded as env vars on the
// server process before boot. Suites that add/update credentials mid-run
// (e.g. the CLI-driven or PUT-driven lifecycle tests) need this probe to
// skip those steps rather than fail on a capability the server doesn't have.
// Session-scoped: probes once, caches the result for the life of the process.

let _secretWriteCapable: boolean | null = null;

export async function checkSecretWriteCapability(): Promise<boolean> {
  if (_secretWriteCapable !== null) return _secretWriteCapable;

  const name = '__ts_e2e_secret_write_probe__';
  try {
    const resp = await fetch(`${SERVER_URL}/secrets/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain' },
      body: 'probe-value',
      signal: AbortSignal.timeout(10_000),
    });
    _secretWriteCapable = resp.ok;
  } catch {
    _secretWriteCapable = false;
  }
  if (_secretWriteCapable) await credentialDelete(name);
  return _secretWriteCapable;
}

// ── Credential-delivery capability probe (spec R6) ───────────────────────
// Registers a scratch TaskDef with `runtimeMetadata` via the Metadata API and
// reads it back. Servers that don't persist the field (agentspan <= 0.4.2,
// conductor-oss without PR #1255) silently drop it on write or omit it on
// read — callers use this to skip credential-delivery assertions on
// incapable servers rather than fail outright. Session-scoped: probes once,
// caches the result for the life of the test process.

let _runtimeMetadataCapable: boolean | null = null;

export async function checkRuntimeMetadataCapability(): Promise<boolean> {
  if (_runtimeMetadataCapable !== null) return _runtimeMetadataCapable;

  const taskDefName = '__ts_e2e_runtimemetadata_probe__';
  try {
    const registerResp = await fetch(`${SERVER_URL}/metadata/taskdefs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([{ name: taskDefName, runtimeMetadata: ['PROBE_NAME'] }]),
      signal: AbortSignal.timeout(10_000),
    });
    if (!registerResp.ok) {
      _runtimeMetadataCapable = false;
      return false;
    }

    const readResp = await fetch(`${SERVER_URL}/metadata/taskdefs/${taskDefName}`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!readResp.ok) {
      _runtimeMetadataCapable = false;
      return false;
    }

    const data = (await readResp.json()) as Record<string, unknown>;
    _runtimeMetadataCapable =
      Array.isArray(data.runtimeMetadata) && data.runtimeMetadata.includes('PROBE_NAME');
  } catch {
    _runtimeMetadataCapable = false;
  } finally {
    fetch(`${SERVER_URL}/metadata/taskdefs/${taskDefName}`, { method: 'DELETE' }).catch(() => {});
  }
  return _runtimeMetadataCapable;
}

// ── Server health check ─────────────────────────────────────────────────

export async function checkServerHealth(): Promise<boolean> {
  try {
    const resp = await fetch(`${BASE_URL}/health`, {
      signal: AbortSignal.timeout(5_000),
    });
    const data = (await resp.json()) as Record<string, unknown>;
    return data.healthy === true;
  } catch {
    return false;
  }
}

// ── Workflow task finders ───────────────────────────────────────────────

/** System task types to skip when searching for tool executions. */
const SYSTEM_TASK_TYPES = new Set([
  'LLM_CHAT_COMPLETE',
  'SWITCH',
  'DO_WHILE',
  'INLINE',
  'SET_VARIABLE',
  'FORK',
  'FORK_JOIN_DYNAMIC',
  'JOIN',
  'SUB_WORKFLOW',
  'TERMINATE',
  'WAIT',
  'EVENT',
  'DECISION',
]);

export interface TaskInfo {
  status: string;
  output: Record<string, unknown>;
  input: Record<string, unknown>;
  ref: string;
  taskDef: string;
  taskType: string;
  reason: string;
}

/**
 * Find tool tasks in a workflow by tool name.
 * Checks taskDefName, taskType, referenceTaskName, and inputData (for non-system tasks).
 */
export async function findToolTasks(
  executionId: string,
  toolNames: string[],
): Promise<{ results: Record<string, TaskInfo>; allTasks: string[] }> {
  const wf = await getWorkflow(executionId);
  const tasks = (wf.tasks ?? []) as Record<string, unknown>[];
  const results: Record<string, TaskInfo> = {};
  const allTasks: string[] = [];

  for (const task of tasks) {
    const ref = (task.referenceTaskName ?? '') as string;
    const taskDef = (task.taskDefName ?? '') as string;
    const taskType = (task.taskType ?? '') as string;
    const inputData = (task.inputData ?? {}) as Record<string, unknown>;
    allTasks.push(`${ref}[def=${taskDef},type=${taskType}]`);

    for (const name of toolNames) {
      if (results[name]) continue;

      const match =
        name === taskDef ||
        name === taskType ||
        ref.includes(name) ||
        // Only check inputData for tool execution tasks
        (!SYSTEM_TASK_TYPES.has(taskType) && JSON.stringify(inputData).includes(name));

      if (match) {
        results[name] = {
          status: (task.status ?? '') as string,
          output: (task.outputData ?? {}) as Record<string, unknown>,
          input: inputData,
          ref,
          taskDef,
          taskType,
          reason: (task.reasonForIncompletion ?? '') as string,
        };
      }
    }
  }

  return { results, allTasks };
}

/**
 * Find tool tasks recursively — traverses SUB_WORKFLOW tasks one level deep.
 * Needed for pipeline executions where each stage runs in its own sub-workflow.
 */
export async function findToolTasksDeep(
  executionId: string,
  toolNames: string[],
): Promise<{ results: Record<string, TaskInfo>; allTasks: string[] }> {
  const remaining = new Set(toolNames);
  const results: Record<string, TaskInfo> = {};
  const allTasks: string[] = [];

  async function scanWorkflow(wfId: string, depth: number): Promise<void> {
    if (remaining.size === 0 || depth > 3) return;
    const wf = await getWorkflow(wfId);
    const tasks = (wf.tasks ?? []) as Record<string, unknown>[];

    for (const task of tasks) {
      const ref = (task.referenceTaskName ?? '') as string;
      const taskDef = (task.taskDefName ?? '') as string;
      const taskType = (task.taskType ?? '') as string;
      const inputData = (task.inputData ?? {}) as Record<string, unknown>;
      allTasks.push(`${ref}[def=${taskDef},type=${taskType}]`);

      for (const name of [...remaining]) {
        const match =
          name === taskDef ||
          name === taskType ||
          ref.includes(name) ||
          (!SYSTEM_TASK_TYPES.has(taskType) && JSON.stringify(inputData).includes(name));

        if (match) {
          results[name] = {
            status: (task.status ?? '') as string,
            output: (task.outputData ?? {}) as Record<string, unknown>,
            input: inputData,
            ref,
            taskDef,
            taskType,
            reason: (task.reasonForIncompletion ?? '') as string,
          };
          remaining.delete(name);
        }
      }

      // Recurse into sub-workflows
      if (taskType === 'SUB_WORKFLOW' && remaining.size > 0) {
        const subId = ((task.outputData as Record<string, unknown>)?.subWorkflowId ??
          (task.inputData as Record<string, unknown>)?.subWorkflowId) as string | undefined;
        if (subId) {
          await scanWorkflow(subId, depth + 1);
        }
      }
    }
  }

  await scanWorkflow(executionId, 0);
  return { results, allTasks };
}

// ── Bounded concurrent runs with restarts ───────────────────────────────

/** Workflow statuses that end an execution. */
const TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED', 'TERMINATED', 'TIMED_OUT']);

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Limits for {@link runAllWithRestarts}: 60s per attempt, 10 attempts per
 * workflow. Override with E2E_ATTEMPT_TIMEOUT_MS / E2E_MAX_ATTEMPTS (only to
 * exercise the restart path locally).
 */
export function resolveRunLimits(): { attemptTimeoutMs: number; maxAttempts: number } {
  return {
    attemptTimeoutMs: envInt('E2E_ATTEMPT_TIMEOUT_MS', 60_000),
    maxAttempts: envInt('E2E_MAX_ATTEMPTS', 10),
  };
}

/** Minimal handle surface needed to run, poll and cancel a workflow. */
export interface RunHandle {
  readonly executionId: string;
  getStatus(): Promise<{ status: string; isComplete: boolean }>;
  cancel(): Promise<void>;
}

export interface RunJob {
  key: string;
  start: () => Promise<RunHandle>;
}

/** An attempt that did not finish in time and was cancelled. */
export interface CancelledAttempt {
  attempt: number;
  executionId: string;
  /** Task-by-task state of the workflow when it was cancelled. */
  dump: string;
}

export interface RunOutcome {
  executionId: string;
  status: string;
  /** Attempts that were cancelled before the one that finished. */
  cancelled: CancelledAttempt[];
}

/**
 * One line per task: seq, type, ref, status, poll count, worker. Enough to
 * tell a task no worker picked up (SCHEDULED, pollCount 0) from one whose
 * result never came back (IN_PROGRESS with a workerId).
 */
export async function dumpWorkflowTasks(executionId: string): Promise<string> {
  try {
    const wf = await getWorkflow(executionId);
    const tasks = (wf.tasks ?? []) as Record<string, unknown>[];
    const lines = tasks.map(
      (t) =>
        `    seq=${t.seq} ${t.taskType} ${t.referenceTaskName} ${t.status}` +
        ` pollCount=${t.pollCount ?? 0} worker=${t.workerId ?? '-'}`,
    );
    return [`  workflow ${executionId} status=${wf.status}`, ...lines].join('\n');
  } catch (err) {
    return `  workflow ${executionId}: could not fetch (${err instanceof Error ? err.message : String(err)})`;
  }
}

/**
 * Run every job concurrently in rounds. Each round starts the jobs that have
 * not finished yet and polls them for up to `attemptTimeoutMs`. A job that
 * reaches a terminal status (any outcome — judging it is the caller's job) is
 * done. A job still running at the deadline has its tasks dumped, is
 * cancelled, and starts again in the next round. After `maxAttempts` rounds
 * any job still unfinished makes this throw, with every cancelled attempt's
 * dump in the message.
 *
 * Worst case is `maxAttempts * attemptTimeoutMs` plus start/cancel overhead.
 */
export async function runAllWithRestarts(
  jobs: RunJob[],
  limits = resolveRunLimits(),
): Promise<Map<string, RunOutcome>> {
  const { attemptTimeoutMs, maxAttempts } = limits;
  const outcomes = new Map<string, RunOutcome>();
  const cancelled = new Map<string, CancelledAttempt[]>(jobs.map((j) => [j.key, []]));
  let pending = jobs;

  for (let attempt = 1; attempt <= maxAttempts && pending.length > 0; attempt++) {
    const running: { job: RunJob; handle: RunHandle | null; startError?: string }[] = [];
    for (const job of pending) {
      try {
        running.push({ job, handle: await job.start() });
      } catch (err) {
        running.push({ job, handle: null, startError: err instanceof Error ? err.message : String(err) });
      }
    }
    console.log(`  attempt ${attempt}: started ${running.length} workflow(s): ${pending.map((j) => j.key).join(', ')}`);

    const deadline = Date.now() + attemptTimeoutMs;
    let open = running.filter((r) => r.handle !== null);
    while (open.length > 0 && Date.now() < deadline) {
      const stillOpen: typeof open = [];
      await Promise.all(
        open.map(async (r) => {
          try {
            const s = await r.handle!.getStatus();
            if (s.isComplete || TERMINAL_STATUSES.has(s.status)) {
              outcomes.set(r.job.key, {
                executionId: r.handle!.executionId,
                status: s.status,
                cancelled: cancelled.get(r.job.key)!,
              });
              return;
            }
          } catch {
            // Transient status error — keep polling until the deadline.
          }
          stillOpen.push(r);
        }),
      );
      open = stillOpen;
      if (open.length > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    const nextPending: RunJob[] = [];
    for (const r of running) {
      if (outcomes.has(r.job.key)) continue;
      let dump: string;
      let executionId = '-';
      if (r.handle === null) {
        dump = `  start failed: ${r.startError}`;
      } else {
        executionId = r.handle.executionId;
        dump = await dumpWorkflowTasks(executionId);
        try {
          await r.handle.cancel();
        } catch (err) {
          dump += `\n  cancel failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      cancelled.get(r.job.key)!.push({ attempt, executionId, dump });
      console.log(`  attempt ${attempt}: ${r.job.key} did not finish in ${attemptTimeoutMs / 1000}s — cancelled\n${dump}`);
      nextPending.push(r.job);
    }
    pending = nextPending;
  }

  if (pending.length > 0) {
    const detail = pending
      .map((j) => {
        const attempts = cancelled.get(j.key)!;
        return `${j.key}: ${attempts.length} attempt(s), none finished\n` +
          attempts.map((a) => ` attempt ${a.attempt} (${a.executionId}):\n${a.dump}`).join('\n');
      })
      .join('\n\n');
    throw new Error(
      `${pending.length} workflow(s) did not finish in ${maxAttempts} attempts of ` +
        `${attemptTimeoutMs / 1000}s each:\n\n${detail}`,
    );
  }
  return outcomes;
}

// ── Agent workflow inspection ───────────────────────────────────────────

type WfTask = Record<string, unknown>;

function tasksOf(wf: Record<string, unknown>): WfTask[] {
  return (wf.tasks ?? []) as WfTask[];
}

/** The agent's own LLM turns (`<agent>_llm__N`), excluding guardrail judge calls. */
export function agentLlmCalls(
  wf: Record<string, unknown>,
  agentName: string,
): { seq: number; input: Record<string, unknown> }[] {
  const re = new RegExp(`^${agentName}_llm__\\d+$`);
  return tasksOf(wf)
    .filter((t) => t.taskType === 'LLM_CHAT_COMPLETE' && re.test(String(t.referenceTaskName)))
    .map((t) => ({ seq: Number(t.seq), input: (t.inputData ?? {}) as Record<string, unknown> }));
}

/**
 * Tool executions, with the arguments they ran with and their output. A tool task's reference is
 * the provider's call id (`call_…` from OpenAI, `toolu_…` from Anthropic), so match the
 * `_agent_tool_name` input that the server gives every tool task, whatever the provider.
 */
export function toolRuns(
  wf: Record<string, unknown>,
): { seq: number; ref: string; args: Record<string, unknown>; output: unknown }[] {
  return tasksOf(wf)
    .filter(
      (t) =>
        String(t.referenceTaskName).startsWith('call_') ||
        '_agent_tool_name' in ((t.inputData ?? {}) as Record<string, unknown>),
    )
    .map((t) => {
      const args = { ...((t.inputData ?? {}) as Record<string, unknown>) };
      for (const k of Object.keys(args)) if (k.startsWith('_agent_') || k === 'method') delete args[k];
      return { seq: Number(t.seq), ref: String(t.referenceTaskName), args, output: t.outputData };
    });
}

export interface GuardrailCheck {
  seq: number;
  ref: string;
  passed: boolean;
  onFail: string;
  fixedOutput: unknown;
  /** The text the guardrail evaluated. */
  content: string;
}

/**
 * Guardrail verdicts: the INLINE tasks whose `outputData.result.passed` is a
 * boolean. `content` is what was checked — the verdict task's own input
 * (regex), its `_worker` task's input (custom), or its `_llm` judge call's
 * prompt (LLM).
 */
export function guardrailChecks(wf: Record<string, unknown>): GuardrailCheck[] {
  const tasks = tasksOf(wf);
  const byRef = new Map(tasks.map((t) => [String(t.referenceTaskName), t]));
  const checks: GuardrailCheck[] = [];
  for (const t of tasks) {
    const ref = String(t.referenceTaskName);
    const result = (t.outputData as Record<string, unknown> | undefined)?.result as
      | Record<string, unknown>
      | undefined;
    if (t.taskType !== 'INLINE' || !ref.includes('guardrail') || typeof result?.passed !== 'boolean') {
      continue;
    }
    const input = (t.inputData ?? {}) as Record<string, unknown>;
    let content: unknown = input.content;
    if (content === undefined) {
      const worker = byRef.get(ref.replace(/__(\d+)$/, '_worker__$1'));
      const judge = byRef.get(ref.replace(/__(\d+)$/, '_llm__$1'));
      content = (worker?.inputData as Record<string, unknown> | undefined)?.content ?? judgedText(judge);
    }
    checks.push({
      seq: Number(t.seq),
      ref,
      passed: result.passed,
      onFail: String(result.on_fail ?? ''),
      fixedOutput: result.fixed_output,
      content: typeof content === 'string' ? content : JSON.stringify(content),
    });
  }
  return checks;
}

/**
 * The text an LLM guardrail judged: its judge call's user messages, minus the
 * server's trailing "Formatting instruction" message (the policy is the system
 * message).
 */
function judgedText(judge: WfTask | undefined): string {
  const messages = ((judge?.inputData as Record<string, unknown> | undefined)?.messages ?? []) as {
    role?: string;
    message?: string;
  }[];
  return messages
    .filter((m) => m.role === 'user' && !String(m.message).startsWith('Formatting instruction:'))
    .map((m) => String(m.message))
    .join('\n');
}

/** The workflow's final answer as text (`output.result`, or the whole output). */
export function workflowOutputText(wf: Record<string, unknown>): string {
  const out = wf.output as Record<string, unknown> | undefined;
  if (!out) return '';
  const r = out.result;
  if (typeof r === 'string') return r;
  return JSON.stringify(r ?? out);
}

/**
 * LLM_CHAT_COMPLETE tasks (agent turns and guardrail judges) with at least one
 * failed attempt, grouped by ref. Conductor keeps every retry as its own task,
 * so each attempt's reason and message count is visible.
 */
export function failedLlmCalls(
  wf: Record<string, unknown>,
): { ref: string; attempts: { retryCount: number; messages: number; reason: string }[] }[] {
  const byRef = new Map<string, { retryCount: number; messages: number; reason: string }[]>();
  for (const t of tasksOf(wf)) {
    if (t.taskType !== 'LLM_CHAT_COMPLETE' || !String(t.status).startsWith('FAILED')) continue;
    const ref = String(t.referenceTaskName);
    const messages = ((t.inputData as Record<string, unknown> | undefined)?.messages ?? []) as unknown[];
    const list = byRef.get(ref) ?? [];
    list.push({
      retryCount: Number(t.retryCount ?? 0),
      messages: messages.length,
      reason: String(t.reasonForIncompletion ?? '').replace(/\s+/g, ' '),
    });
    byRef.set(ref, list);
  }
  return [...byRef.entries()].map(([ref, attempts]) => ({ ref, attempts }));
}
