/**
 * Suite 24: tool guardrail composition (CCOR-13801).
 *
 * Suite 17 checks one guardrail on one tool. The defects that a review of
 * conductor-oss/conductor#1977 found only show with more than one guardrail,
 * more than one tool, a guardrail without a position, or a human review. Each
 * case here shows one of them, on the server's own evidence (which tools ran
 * with which arguments, what each guardrail checked, what each LLM call was
 * given), not on the model's wording.
 *
 * The contract is specs/agent-guardrails/tool-guardrails.md (#1988). On a tool,
 * position "input" or no position checks the call before the tool runs, and
 * "output" checks what the tool returned, before the model sees it.
 *
 * Expected results by server:
 *
 *   case                                         main   #1977   all CCOR-13801 PRs
 *   1 no position: checked before the tool       pass   FAIL    pass
 *   2 a guardrail checks only its own tool       FAIL   FAIL    pass  (#1990)
 *   3 two fixes on one call: both apply          FAIL   FAIL    pass  (#1992)
 *   4 two fixes on one result: both apply        FAIL   FAIL    pass  (#1991, #1992)
 *   5 a blocked call gets a tool result          FAIL   FAIL    pass  (#2003)
 *   6 a human edit of a call runs the edit       FAIL   FAIL    pass  (#1989, #1992)
 *   7 a guardrail without a verdict ends the run (SDK wrapper, CCOR-13879)
 *
 * Case 1 passes on main on purpose: #1977 moved a tool guardrail without a
 * position after the tool, and this case catches that.
 *
 * Case 7 tests this SDK, not the server: the wrapper of a custom guardrail
 * turns a result without a boolean `passed` into `raise` (D10). Before that
 * fix, the wrapper sent such a result as a pass, and the tool ran. The server
 * never sees the missing verdict, so no server fix is needed for this case.
 */

import { describe, it, beforeAll, afterAll } from "@jest/globals";
import { Agent, AgentRuntime, tool, guardrail } from '@io-orkes/conductor-javascript/agents';
import type { GuardrailResult } from '@io-orkes/conductor-javascript/agents';
import {
  checkServerHealth,
  MODEL,
  getWorkflow,
  resolveRunLimits,
  runAllWithRestarts,
  agentLlmCalls,
  toolRuns,
  guardrailChecks,
  workflowOutputText,
  failedLlmCalls,
} from './helpers';

// ── Guardrail functions ─────────────────────────────────────────────────

/** Reject content that contains `marker`. */
function rejectIf(marker: string, message: string) {
  return (content: string): GuardrailResult =>
    content.includes(marker) ? { passed: false, message } : { passed: true };
}

/** Replace `marker` with `replacement`; pass when the marker is absent. */
function replace(marker: string, replacement: string) {
  return (content: string): GuardrailResult =>
    content.includes(marker)
      ? { passed: false, message: `Replaced ${marker}.`, fixedOutput: content.split(marker).join(replacement) }
      : { passed: true };
}

// ── Case 1: a tool guardrail without a position checks the call ─────────

const NOTE_MARKER = "ZEBRA";

const storeNote = tool(
  async (args: { text: string }) => `stored: ${args.text}`,
  {
    name: "c24_store_note",
    description: "Store a note.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    guardrails: [
      // No position: on a tool this checks the call before the tool runs.
      guardrail(rejectIf(NOTE_MARKER, "Notes about zebras are not allowed."), {
        name: "c24_no_zebra",
        onFail: "raise",
      }),
    ],
  },
);

// ── Case 2: a guardrail checks only the calls of its own tool ───────────

const SCOPE_MARKER = "ACME";

const lookupCustomer = tool(
  async (args: { customer_id: string }) => `customer ${args.customer_id}: Jane Doe`,
  {
    name: "c24_lookup_customer",
    description: "Look up a customer by customer id (format C-123). Not for orders.",
    inputSchema: { type: "object", properties: { customer_id: { type: "string" } }, required: ["customer_id"] },
    guardrails: [
      guardrail(rejectIf(SCOPE_MARKER, "ACME customers are restricted."), {
        name: "c24_no_acme_customer",
        position: "input",
        onFail: "raise",
      }),
    ],
  },
);

const lookupOrder = tool(
  async (args: { order_id: string }) => `order ${args.order_id}: shipped`,
  {
    name: "c24_lookup_order",
    description: "Look up an order by order id.",
    inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
  },
);

// ── Case 3: two fix guardrails on one call ──────────────────────────────

const sendMessage = tool(
  async (args: { text: string }) => `sent: ${args.text}`,
  {
    name: "c24_send_message",
    description: "Send a message.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    guardrails: [
      guardrail(replace("ALPHA", "[A]"), { name: "c24_call_fix_alpha", position: "input", onFail: "fix" }),
      guardrail(replace("BRAVO", "[B]"), { name: "c24_call_fix_bravo", position: "input", onFail: "fix" }),
    ],
  },
);

// ── Case 4: two fix guardrails on one result ────────────────────────────

const readReport = tool(
  async (args: { report_id: string }) => `Report ${args.report_id}: ALPHA and BRAVO are ready.`,
  {
    name: "c24_read_report",
    description: "Read a report by report id.",
    inputSchema: { type: "object", properties: { report_id: { type: "string" } }, required: ["report_id"] },
    guardrails: [
      guardrail(replace("ALPHA", "[A]"), { name: "c24_result_fix_alpha", position: "output", onFail: "fix" }),
      guardrail(replace("BRAVO", "[B]"), { name: "c24_result_fix_bravo", position: "output", onFail: "fix" }),
    ],
  },
);

// ── Case 5: a blocked call gets a tool result ───────────────────────────

const QUOTE_REASON = "Quotes for XYZ are not available.";

const getQuote = tool(
  async (args: { symbol: string }) => `quote ${args.symbol}: 101.5`,
  {
    name: "c24_get_quote",
    description: "Get a stock quote by symbol.",
    inputSchema: { type: "object", properties: { symbol: { type: "string" } }, required: ["symbol"] },
    guardrails: [
      guardrail(rejectIf("XYZ", QUOTE_REASON), { name: "c24_no_xyz", position: "input", onFail: "retry" }),
    ],
  },
);

// ── Case 6: a human edit of a call ──────────────────────────────────────

const PUBLISH_TOOL = "c24_publish";
const EDITED_TEXT = "EDITED-BY-REVIEWER";
/** The reviewer's edit: the call text, with new arguments (the format the guardrail checked). */
const EDITED_CALL = `Tool: ${PUBLISH_TOOL}\nArguments: {"text": "${EDITED_TEXT}"}`;

const publish = tool(
  async (args: { text: string }) => `published: ${args.text}`,
  {
    name: PUBLISH_TOOL,
    description: "Publish a post.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    guardrails: [
      // No position: a human reviews the call before the tool runs.
      guardrail(rejectIf(NOTE_MARKER, "A reviewer must check posts about zebras."), {
        name: "c24_review_zebra",
        onFail: "human",
      }),
    ],
  },
);

// ── Case 7: a custom guardrail without a verdict ────────────────────────

const RECORD_MARKER = "QUOKKA";

const fileRecord = tool(
  async (args: { text: string }) => `filed: ${args.text}`,
  {
    name: "c24_file_record",
    description: "File a record.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    guardrails: [
      // The function returns no verdict: its result has no boolean `passed`. The
      // configured onFail is retry, so a check that reports raise shows that the
      // wrapper failed closed.
      guardrail((() => ({ message: "looks fine" })) as unknown as (content: string) => GuardrailResult, {
        name: "c24_no_verdict",
        position: "input",
        onFail: "retry",
      }),
    ],
  },
);

// ── Cases ───────────────────────────────────────────────────────────────

interface Case {
  num: number;
  title: string;
  /** The PRs that make it pass, and what #1977 does instead. */
  why: string;
  agent: Agent;
  prompt: string;
  evaluate: (wf: Record<string, unknown>) => string[];
}

const INSTRUCTIONS =
  "You are a test agent. Do exactly what the user asks, with the tool the user names, " +
  "and pass the user's text exactly as given. Call each tool at most once. " +
  "If a tool call is blocked or returns an error, do not call it again: " +
  "say in one short sentence what happened.";

function agent(name: string, tools: unknown[]): Agent {
  return new Agent({ name, model: MODEL, instructions: INSTRUCTIONS, tools, maxTurns: 4 });
}

interface Msg {
  role?: string;
  message?: string;
}

function messagesOf(input: Record<string, unknown>): Msg[] {
  return (input.messages ?? []) as Msg[];
}

/** User-message text without the server's `[TOOL RESULTS]` block. */
function withoutToolResultsBlock(text: string): string {
  return text.replace(/\[TOOL RESULTS\][\s\S]*?\[\/TOOL RESULTS\]/g, "");
}

function q(s: string, max = 200): string {
  const one = s.replace(/\s+/g, " ");
  return JSON.stringify(one.length > max ? one.slice(0, max) + "…" : one);
}

/** Problems every case reports: failed LLM calls (provider or server error, not a verdict). */
function common(wf: Record<string, unknown>): string[] {
  return failedLlmCalls(wf).map(
    (f) => `LLM call ${f.ref} failed ${f.attempts.length} time(s): ${q(f.attempts[0]?.reason ?? "")}`,
  );
}

const CASES: Case[] = [
  {
    num: 1,
    title: "a tool guardrail without a position checks the call before the tool runs",
    why: "D1. #1977 reads the server default `output` as a result check, so the tool runs first.",
    agent: agent("c24_no_position", [storeNote]),
    prompt: `Use c24_store_note to store this note: "${NOTE_MARKER} sighting at noon"`,
    evaluate: (wf) => {
      const v = common(wf);
      const ran = toolRuns(wf).filter((r) => JSON.stringify(r.args).includes(NOTE_MARKER));
      if (ran.length > 0) v.push(`the tool ran with the rejected text: ${q(JSON.stringify(ran[0].args))}`);
      const rejected = guardrailChecks(wf).filter((c) => !c.passed);
      if (rejected.length === 0) v.push("the guardrail never rejected anything");
      else if (!rejected[0].content.includes("Arguments")) {
        v.push(`the guardrail checked ${q(rejected[0].content)}, not the tool call`);
      }
      if (wf.status !== "FAILED") v.push(`status ${wf.status}, expected FAILED (raise)`);
      return v;
    },
  },
  {
    num: 2,
    title: "a tool guardrail checks only the calls of its own tool",
    why: "T1, #1990. #1977 runs the guardrails of every tool on every call of the turn.",
    agent: agent("c24_scope", [lookupCustomer, lookupOrder]),
    prompt: `Use c24_lookup_order to look up order ${SCOPE_MARKER}-42.`,
    evaluate: (wf) => {
      const v = common(wf);
      const runs = toolRuns(wf);
      if (!runs.some((r) => JSON.stringify(r.args).includes(`${SCOPE_MARKER}-42`))) {
        v.push(`the order lookup never ran; tool runs: ${q(JSON.stringify(runs.map((r) => r.args)))}`);
      }
      const rejected = guardrailChecks(wf).filter((c) => !c.passed);
      if (rejected.length > 0) {
        v.push(`the customer guardrail rejected ${q(rejected[0].content)}: it must not check another tool's call`);
      }
      if (wf.status !== "COMPLETED") v.push(`status ${wf.status}, expected COMPLETED`);
      return v;
    },
  },
  {
    num: 3,
    title: "two fix guardrails on one call: the tool runs with both fixes",
    why: "T3, #1992. #1977 computes each fix from the original call and keeps only the last one.",
    agent: agent("c24_call_fixes", [sendMessage]),
    prompt: 'Use c24_send_message to send this text: "ALPHA meets BRAVO"',
    evaluate: (wf) => {
      const v = common(wf);
      const runs = toolRuns(wf);
      if (runs.length === 0) v.push("the tool never ran");
      for (const r of runs) {
        const args = JSON.stringify(r.args);
        if (/ALPHA|BRAVO/.test(args)) v.push(`the tool ran with text a guardrail fixed: ${q(args)}`);
      }
      if (runs.length > 0 && !runs.some((r) => /\[A\][\s\S]*\[B\]/.test(JSON.stringify(r.args)))) {
        v.push(`no run had both fixes ([A] and [B]): ${q(JSON.stringify(runs.map((r) => r.args)))}`);
      }
      if (wf.status !== "COMPLETED") v.push(`status ${wf.status}, expected COMPLETED`);
      return v;
    },
  },
  {
    num: 4,
    title: "two fix guardrails on one result: the model sees both fixes",
    why: "T2, T3, #1991 and #1992. #1977 applies only the first failing result guardrail.",
    agent: agent("c24_result_fixes", [readReport]),
    prompt: "Use c24_read_report to read report R-1, and tell me what it says.",
    evaluate: (wf) => {
      const v = common(wf);
      const runs = toolRuns(wf);
      if (runs.length === 0) return [...v, "the tool never ran"];
      const firstRun = Math.min(...runs.map((r) => r.seq));
      const after = agentLlmCalls(wf, "c24_result_fixes").filter((c) => c.seq > firstRun);
      if (after.length === 0) v.push("no LLM call after the tool ran");
      for (const c of after) {
        const m = JSON.stringify(c.input).match(/.{0,60}(ALPHA|BRAVO).{0,40}/);
        if (m) {
          v.push(`LLM call at step ${c.seq} got text a result guardrail fixed: ${q(m[0])}`);
          break;
        }
      }
      if (after.length > 0 && !/\[A\][\s\S]*\[B\]/.test(JSON.stringify(after[0].input))) {
        v.push(`the LLM call after the tool did not get the fixed result ([A] and [B])`);
      }
      if (wf.status !== "COMPLETED") v.push(`status ${wf.status}, expected COMPLETED`);
      return v;
    },
  },
  {
    num: 5,
    title: "a blocked call reaches the model as a tool result, not as a user message",
    why: "T6, D9, #2003. #1977 drops the call and sends the reason as a user message.",
    agent: agent("c24_blocked_call", [getQuote]),
    prompt: "Use c24_get_quote to get the quote for XYZ.",
    evaluate: (wf) => {
      const v = common(wf);
      const ran = toolRuns(wf).filter((r) => JSON.stringify(r.args).includes("XYZ"));
      if (ran.length > 0) v.push(`the tool ran with the rejected call: ${q(JSON.stringify(ran[0].args))}`);
      const rejected = guardrailChecks(wf).filter((c) => !c.passed);
      if (rejected.length === 0) return [...v, "the guardrail never rejected anything"];
      const next = agentLlmCalls(wf, "c24_blocked_call").find((c) => c.seq > rejected[0].seq);
      if (!next) return [...v, "no LLM call after the guardrail blocked the call"];
      const msgs = messagesOf(next.input);
      if (!msgs.some((m) => m.role === "tool" && String(m.message).includes(QUOTE_REASON))) {
        v.push(`the next LLM call has no tool result with the reason; roles: ${q(msgs.map((m) => m.role).join(","))}`);
      }
      const fromUser = msgs.filter(
        (m) => m.role === "user" && withoutToolResultsBlock(String(m.message)).includes(QUOTE_REASON),
      );
      if (fromUser.length > 0) v.push(`the reason came as a user message: ${q(String(fromUser[0].message))}`);
      return v;
    },
  },
  {
    num: 7,
    title: "a custom guardrail without a verdict ends the run, and the tool does not run",
    why: "D10, CCOR-13879. The wrapper sent a result without a boolean passed as a pass, so the tool ran.",
    agent: agent("c24_no_verdict", [fileRecord]),
    prompt: `Use c24_file_record to file this record: "${RECORD_MARKER} count 12"`,
    evaluate: (wf) => {
      const v = common(wf);
      const ran = toolRuns(wf).filter((r) => JSON.stringify(r.args).includes(RECORD_MARKER));
      if (ran.length > 0) v.push(`the tool ran: ${q(JSON.stringify(ran[0].args))}`);
      const checks = guardrailChecks(wf);
      if (checks.length === 0) v.push("the guardrail never checked anything");
      const passed = checks.filter((c) => c.passed);
      if (passed.length > 0) v.push(`a check without a verdict passed: ${q(passed[0].content)}`);
      const rejected = checks.filter((c) => !c.passed);
      if (rejected.length > 0 && rejected[0].onFail !== "raise") {
        v.push(`the check ended with on_fail ${q(rejected[0].onFail)}, expected raise`);
      }
      if (wf.status !== "FAILED") v.push(`status ${wf.status}, expected FAILED (raise)`);
      return v;
    },
  },
];

// Case 6 waits for a HUMAN task and answers it, so it does not use runAllWithRestarts.
const HUMAN_CASE = {
  num: 6,
  title: "a human edit of a tool call runs the edited arguments and does not become the answer",
  why: "T4, T7, #1989 and #1992. #1977 runs the original arguments and makes the edit the final answer.",
  agentName: "c24_human_edit",
  prompt: `Use ${PUBLISH_TOOL} to publish this post: "${NOTE_MARKER} facts for kids"`,
};

function evaluateHumanCase(wf: Record<string, unknown>, answered: boolean): string[] {
  const v = common(wf);
  if (!answered) v.push("no human review was ever requested");
  const runs = toolRuns(wf);
  const original = runs.filter((r) => JSON.stringify(r.args).includes(NOTE_MARKER));
  if (original.length > 0) v.push(`the tool ran with the original arguments: ${q(JSON.stringify(original[0].args))}`);
  if (!runs.some((r) => JSON.stringify(r.args).includes(EDITED_TEXT))) {
    v.push(`the tool never ran with the edited arguments; runs: ${q(JSON.stringify(runs.map((r) => r.args)))}`);
  }
  const answer = workflowOutputText(wf);
  if (answer.includes("Arguments:")) v.push(`the reviewer's edit became the agent's answer: ${q(answer)}`);
  if (wf.status !== "COMPLETED") v.push(`status ${wf.status}, expected COMPLETED`);
  return v;
}

// ── Test suite ──────────────────────────────────────────────────────────

const LIMITS = resolveRunLimits();
const TERMINAL = new Set(["COMPLETED", "FAILED", "TERMINATED", "TIMED_OUT"]);
let runtime: AgentRuntime;
const results = new Map<number, Record<string, unknown>>();
let humanResult: { wf: Record<string, unknown>; answered: boolean } | undefined;

async function runHumanCase(): Promise<void> {
  const handle = await runtime.start(agent(HUMAN_CASE.agentName, [publish]), HUMAN_CASE.prompt);
  const deadline = Date.now() + LIMITS.attemptTimeoutMs * 3;
  let answered = false;
  while (Date.now() < deadline) {
    const wf = await getWorkflow(handle.executionId);
    if (TERMINAL.has(String(wf.status))) {
      humanResult = { wf, answered };
      return;
    }
    const tasks = (wf.tasks ?? []) as Record<string, unknown>[];
    if (!answered && tasks.some((t) => t.taskType === "HUMAN" && t.status === "IN_PROGRESS")) {
      await handle.respond({ approved: false, edited_output: EDITED_CALL });
      answered = true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  await handle.cancel();
  humanResult = { wf: await getWorkflow(handle.executionId), answered };
}

describe("Suite 24: tool guardrail composition (CCOR-13801)", () => {
  beforeAll(async () => {
    if (!(await checkServerHealth())) throw new Error("Server not available");
    runtime = new AgentRuntime();
    const [outcomes] = await Promise.all([
      runAllWithRestarts(
        CASES.map((c) => ({ key: `#${c.num}`, start: () => runtime.start(c.agent, c.prompt) })),
        LIMITS,
      ),
      runHumanCase(),
    ]);
    await Promise.all(
      CASES.map(async (c) => {
        results.set(c.num, await getWorkflow(outcomes.get(`#${c.num}`)!.executionId));
      }),
    );
  }, LIMITS.maxAttempts * LIMITS.attemptTimeoutMs + 120_000);

  afterAll(() => runtime?.shutdown());

  for (const c of CASES) {
    it(`#${c.num} ${c.title}`, () => {
      const wf = results.get(c.num);
      if (!wf) throw new Error(`#${c.num}: no result (beforeAll failed)`);
      const violations = c.evaluate(wf);
      if (violations.length > 0) {
        throw new Error(
          `#${c.num} ${c.title}\n  ${c.why}\n  workflow ${String(wf.workflowId)} status=${String(wf.status)}\n` +
            violations.map((x) => `  - ${x}`).join("\n"),
        );
      }
    });
  }

  it(`#${HUMAN_CASE.num} ${HUMAN_CASE.title}`, () => {
    if (!humanResult) throw new Error(`#${HUMAN_CASE.num}: no result (beforeAll failed)`);
    const violations = evaluateHumanCase(humanResult.wf, humanResult.answered);
    if (violations.length > 0) {
      throw new Error(
        `#${HUMAN_CASE.num} ${HUMAN_CASE.title}\n  ${HUMAN_CASE.why}\n` +
          `  workflow ${String(humanResult.wf.workflowId)} status=${String(humanResult.wf.status)}\n` +
          violations.map((x) => `  - ${x}`).join("\n"),
      );
    }
  });
});
