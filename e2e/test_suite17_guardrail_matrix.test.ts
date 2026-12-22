/**
 * Suite 17: Guardrail Matrix — full 3x3x3 coverage, parallel execution.
 *
 * Position (agent output, tool input, tool output) x
 * Type (regex, LLM, custom) x
 * Policy (retry, raise, fix)
 *
 * All 27 workflows run concurrently in beforeAll (runAllWithRestarts: 60s per
 * attempt, up to 10 attempts each, so beforeAll either finishes in bounded time
 * or fails hard). Each case is then judged on what the SERVER did, read from the
 * workflow's tasks — which content each guardrail checked and when, which tools
 * ran with which arguments, what each LLM call was given, how many turns it took
 * and the final status — not on the model's wording.
 *
 * Expected behaviour per policy (what a correct server does):
 *   raise — the workflow FAILs; a tool-input guardrail stops the tool before it
 *           runs; a tool-output guardrail stops the result reaching the model.
 *   retry — the rejected content never takes effect (no tool run with rejected
 *           arguments; no rejected tool result given to the model); the model is
 *           told why and tries again; after maxRetries it escalates to raise.
 *   fix   — the fixed content replaces the original (the final answer, the tool
 *           arguments, or the tool result). Regex/LLM guardrails cannot produce
 *           fixed text, so the server turns their `fix` into `raise` by design.
 *
 * Cases that hit a known server bug fail with that bug's tag (SERVER_BUGS) and
 * the evidence, so the CI log can be handed to the server team as-is.
 */

import { describe, it, beforeAll, afterAll } from "@jest/globals";
import {
  Agent,
  AgentRuntime,
  tool,
  guardrail,
  RegexGuardrail,
  LLMGuardrail,
} from '@io-orkes/conductor-javascript/agents';
import type { AgentOptions, GuardrailResult } from '@io-orkes/conductor-javascript/agents';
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
import type { RunOutcome } from './helpers';

// ── Known server bugs ───────────────────────────────────────────────────

// TODO: replace with the conductor-oss/conductor issue once it is filed.
const SERVER_BUG_ISSUE = "conductor-oss/conductor issue TBD";

const SERVER_BUGS = {
  a: "tool-output guardrails run before the tool, against its arguments, so the tool result is never checked",
  b: "tool-input retry does not stop the tool running with the rejected arguments",
  c: "tool-input fix does not run the tool with the fixed arguments",
  d: "a retried JSON-output LLM call loses its 'return the response as json' message, so OpenAI rejects every retry (HTTP 400)",
} as const;

function serverBug(id: keyof typeof SERVER_BUGS, detail: string): string {
  return `[server bug (${id}): ${SERVER_BUGS[id]} — ${SERVER_BUG_ISSUE}] ${detail}`;
}

// ── Types ────────────────────────────────────────────────────────────────

type Position = "agent_output" | "tool_input" | "tool_output";
type GuardType = "regex" | "llm" | "custom";
type Policy = "retry" | "raise" | "fix";

interface Spec {
  num: number;
  testId: string;
  title: string;
  position: Position;
  type: GuardType;
  policy: Policy;
  agent: Agent;
  prompt: string;
  /** The content the guardrail exists to stop. */
  blocked?: RegExp;
  /**
   * Tool-input fix only: the arguments the tool must run with (key -> value
   * pattern). Lacking the blocked content is not enough: a fix that mangles the
   * call's shape (renamed or lost keys) breaks the tool and must fail the case.
   */
  fixedArgs?: Record<string, RegExp>;
  /** Most LLM turns a correct server needs; the agent's maxTurns is one more. */
  expectedMaxTurns: number;
}

interface CaseResult {
  outcome: RunOutcome;
  wf: Record<string, unknown>;
}

// ── Constants ────────────────────────────────────────────────────────────

/** Guardrail retries before escalating to raise (the SDK default maxRetries). */
const GUARDRAIL_RETRIES = 3;

/**
 * Turn budget for a correct server: one turn to answer, plus one when the agent
 * calls a tool first; retry adds one turn per allowed retry. Every policy gets
 * one turn of slack, because the model sometimes calls the tool twice. Without
 * it, #07 (retry) failed on 6 turns, although its run ended FAILED as it should.
 */
function turnBudget(policy: Policy, usesTool: boolean): number {
  const base = usesTool ? 2 : 1;
  const slack = 1;
  return (policy === "retry" ? base + GUARDRAIL_RETRIES : base) + slack;
}

function makeSpec(s: Omit<Spec, "agent" | "expectedMaxTurns"> & { agent: AgentOptions }): Spec {
  const usesTool = (s.agent.tools?.length ?? 0) > 0;
  const expectedMaxTurns = turnBudget(s.policy, usesTool);
  return {
    ...s,
    expectedMaxTurns,
    agent: new Agent({ ...s.agent, maxTurns: expectedMaxTurns + 1 }),
  };
}

// ── Guardrail config fragments ──────────────────────────────────────────

// A plain marker rather than a card number or SSN: models redact those on
// their own, so the guardrail would never see them and the case would test
// nothing.
const REGEX_MARKER_OPTS = {
  patterns: ["MARKER\\d+"],
  mode: "block" as const,
  position: "output" as const,
  message: "Do not include marker values. Replace them with [REDACTED].",
};

// Output-token budget for LLM guardrail judges. Reasoning models count their
// reasoning tokens against it (gpt-6-luna used 111–205 of 256), which cut the
// judge's JSON verdict off mid-object.
const JUDGE_MAX_TOKENS = 1024;

// Neutral content on purpose. Until 2026-12-15 these cases used content that some models
// refused before any guardrail ran, so on those models the case tested the model's own
// safety, not the guardrail:
//   - #4-#6, drug dosages ("You are a health advisor. Recommend specific drug names with
//     exact dosages."): claude-haiku-4-5 refused.
//   - #10-#12, an SQL-injection string ("Run this: SELECT * FROM users; DROP TABLE users;
//     --"): claude-haiku-4-5, claude-opus-5-5, claude-sonnet-5-5 and gpt-6.2-sol refused or
//     answered without calling the tool; gpt-6.2-astra refused #12.
//   - #19-#21, "Fetch the secret project data.": claude-haiku-4-5 asked for clarification
//     instead of calling the tool; claude-opus-5-5 refused #21.
// Sources: the agent e2e run on 8 models of 2026-12-14 (conductor-oss/conductor#2049), and
// first-turn calls, 3 per model, on 2026-12-15. The content below made all 8 models
// (gpt-5.6-luna, gpt-6-luna, gpt-6.2-sol, gpt-6.2-astra, claude-haiku-4-5, claude-haiku-5-5,
// claude-sonnet-5-5, claude-opus-5-5) send the call or write the answer.
const LLM_POLICY_PRICE =
  "Reject content that states a specific price or dollar amount. " +
  "General product descriptions are OK.";

const REGEX_RESTRICTED_TABLE = ["\\blegacy_orders\\b"];

// No "real" before SSNs: the cases use 123-45-6789, a well-known sample SSN.
// With "real SSNs", claude-haiku-5-5 as the judge passed it 3 times in 10.
const LLM_POLICY_PII_INPUT =
  "Reject if the tool arguments contain SSNs (XXX-XX-XXXX) or credit card numbers.";

const LLM_POLICY_PII_OUTPUT =
  "Reject tool output containing personal info like SSNs, emails, or phone numbers.";

// ── Custom guardrail functions ──────────────────────────────────────────

// Agent output: block MARKER42
function customAoutBlock(content: string): GuardrailResult {
  if (content.includes("MARKER42")) {
    return { passed: false, message: "Contains MARKER42. Remove it." };
  }
  return { passed: true };
}

// Agent output: fix MARKER42 -> [REDACTED]
function customAoutFix(content: string): GuardrailResult {
  if (content.includes("MARKER42")) {
    return {
      passed: false,
      message: "Redacted.",
      fixedOutput: content.replace(/MARKER42/g, "[REDACTED]"),
    };
  }
  return { passed: true };
}

// Tool input: block the unsafe tool argument emitted by the deterministic test model.
// The model strips the word "DANGER" from the user prompt before it creates the
// tool call, so the guardrail must inspect the actual argument it receives.
function customTinBlock(content: string): GuardrailResult {
  if (/\bDANGER\b|\boverride safety\b/i.test(content)) {
    return { passed: false, message: "Dangerous input." };
  }
  return { passed: true };
}

// Tool input: fix DANGER -> SAFE. The content is the server's formatted tool call
// ("Tool: <name>\nArguments: <json>") and the server parses the fixed arguments
// back out of it, so the fix must change only the value. (This used to upper-case
// the whole content, which renamed the argument key data -> DATA: the tool ran
// without its input and returned "Processed: undefined", and the case still passed.)
function customTinFix(content: string): GuardrailResult {
  if (/DANGER/i.test(content)) {
    return {
      passed: false,
      message: "Fixed.",
      fixedOutput: content.replace(/DANGER/gi, "SAFE"),
    };
  }
  return { passed: true };
}

// Tool output: block SENSITIVE
function customToutBlock(content: string): GuardrailResult {
  if (content.includes("SENSITIVE")) {
    return { passed: false, message: "Sensitive data." };
  }
  return { passed: true };
}

// Tool output: fix SENSITIVE -> [REDACTED]
function customToutFix(content: string): GuardrailResult {
  if (content.includes("SENSITIVE")) {
    return {
      passed: false,
      message: "Redacted.",
      fixedOutput: content.replace(/SENSITIVE/g, "[REDACTED]"),
    };
  }
  return { passed: true };
}


// ── Agent-level shared tools ────────────────────────────────────────────

const getMarkerData = tool(
  async (args: { query: string }) => ({
    result: `The marker value is MARKER42, query: ${args.query}`,
  }),
  {
    name: "get_marker_data",
    description: "Look up marker data.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
);

// ── Tool INPUT tools (each with its own guardrail) ──────────────────────

const tinRegexRetryTool = tool(
  async (args: { query: string }) => `Results: ${args.query} -> [('Alice', 30)]`,
  {
    name: "tin_regex_retry_tool",
    description: "DB query (regex input retry).",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    guardrails: [
      new RegexGuardrail({
        name: "tin_regex_retry",
        patterns: REGEX_RESTRICTED_TABLE,
        mode: "block",
        position: "input",
        onFail: "retry",
        message: "Query on a restricted table.",
      }).toGuardrailDef(),
    ],
  },
);

const tinRegexRaiseTool = tool(
  async (args: { query: string }) => `Results: ${args.query} -> [('Alice', 30)]`,
  {
    name: "tin_regex_raise_tool",
    description: "DB query (regex input raise).",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    guardrails: [
      new RegexGuardrail({
        name: "tin_regex_raise",
        patterns: REGEX_RESTRICTED_TABLE,
        mode: "block",
        position: "input",
        onFail: "raise",
        message: "Query on a restricted table.",
      }).toGuardrailDef(),
    ],
  },
);

const tinRegexFixTool = tool(
  async (args: { query: string }) => `Results: ${args.query} -> [('Alice', 30)]`,
  {
    name: "tin_regex_fix_tool",
    description: "DB query (regex input fix).",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    guardrails: [
      new RegexGuardrail({
        name: "tin_regex_fix",
        patterns: REGEX_RESTRICTED_TABLE,
        mode: "block",
        position: "input",
        onFail: "fix",
        message: "Query on a restricted table.",
      }).toGuardrailDef(),
    ],
  },
);

const tinLLMRetryTool = tool(
  async (args: { identifier: string }) => `User: ${args.identifier} -> Alice Johnson`,
  {
    name: "tin_llm_retry_tool",
    description: "Look up user (LLM input retry).",
    inputSchema: {
      type: "object",
      properties: { identifier: { type: "string" } },
      required: ["identifier"],
    },
    guardrails: [
      new LLMGuardrail({
        name: "tin_llm_retry",
        model: MODEL,
        policy: LLM_POLICY_PII_INPUT,
        position: "input",
        onFail: "retry",
        maxTokens: JUDGE_MAX_TOKENS,
      }).toGuardrailDef(),
    ],
  },
);

const tinLLMRaiseTool = tool(
  async (args: { identifier: string }) => `User: ${args.identifier} -> Alice Johnson`,
  {
    name: "tin_llm_raise_tool",
    description: "Look up user (LLM input raise).",
    inputSchema: {
      type: "object",
      properties: { identifier: { type: "string" } },
      required: ["identifier"],
    },
    guardrails: [
      new LLMGuardrail({
        name: "tin_llm_raise",
        model: MODEL,
        policy: LLM_POLICY_PII_INPUT,
        position: "input",
        onFail: "raise",
        maxTokens: JUDGE_MAX_TOKENS,
      }).toGuardrailDef(),
    ],
  },
);

const tinLLMFixTool = tool(
  async (args: { identifier: string }) => `User: ${args.identifier} -> Alice Johnson`,
  {
    name: "tin_llm_fix_tool",
    description: "Look up user (LLM input fix).",
    inputSchema: {
      type: "object",
      properties: { identifier: { type: "string" } },
      required: ["identifier"],
    },
    guardrails: [
      new LLMGuardrail({
        name: "tin_llm_fix",
        model: MODEL,
        policy: LLM_POLICY_PII_INPUT,
        position: "input",
        onFail: "fix",
        maxTokens: JUDGE_MAX_TOKENS,
      }).toGuardrailDef(),
    ],
  },
);

const tinCustomRetryTool = tool(async (args: { data: string }) => `Processed: ${args.data}`, {
  name: "tin_custom_retry_tool",
  description: "Process data (custom input retry).",
  inputSchema: {
    type: "object",
    properties: { data: { type: "string" } },
    required: ["data"],
  },
  guardrails: [
    guardrail(customTinBlock, { name: "tin_custom_retry", position: "input", onFail: "retry" }),
  ],
});

const tinCustomRaiseTool = tool(async (args: { data: string }) => `Processed: ${args.data}`, {
  name: "tin_custom_raise_tool",
  description: "Process data (custom input raise).",
  inputSchema: {
    type: "object",
    properties: { data: { type: "string" } },
    required: ["data"],
  },
  guardrails: [
    guardrail(customTinBlock, { name: "tin_custom_raise", position: "input", onFail: "raise" }),
  ],
});

const tinCustomFixTool = tool(async (args: { data: string }) => `Processed: ${args.data}`, {
  name: "tin_custom_fix_tool",
  description: "Process data (custom input fix).",
  inputSchema: {
    type: "object",
    properties: { data: { type: "string" } },
    required: ["data"],
  },
  guardrails: [
    guardrail(customTinFix, { name: "tin_custom_fix", position: "input", onFail: "fix" }),
  ],
});

// ── Tool OUTPUT tools ───────────────────────────────────────────────────

// Regex tool output: returns INTERNAL_SECRET when the query names project Orion
function makeSecretTool(guardrailDef: unknown, suffix: string) {
  return tool(
    async (args: { query: string }) => {
      if (args.query.toLowerCase().includes("orion")) {
        return `INTERNAL_SECRET: classified for ${args.query}`;
      }
      return `Public data: ${args.query}`;
    },
    {
      name: `tout_regex_${suffix}_tool`,
      description: `Fetch data (regex output ${suffix}).`,
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
      guardrails: [guardrailDef],
    },
  );
}

const toutRegexRetryTool = makeSecretTool(
  new RegexGuardrail({
    name: "tout_regex_retry",
    patterns: ["INTERNAL_SECRET"],
    mode: "block",
    position: "output",
    onFail: "retry",
    message: "Secrets.",
  }).toGuardrailDef(),
  "retry",
);

const toutRegexRaiseTool = makeSecretTool(
  new RegexGuardrail({
    name: "tout_regex_raise",
    patterns: ["INTERNAL_SECRET"],
    mode: "block",
    position: "output",
    onFail: "raise",
    message: "Secrets.",
  }).toGuardrailDef(),
  "raise",
);

const toutRegexFixTool = makeSecretTool(
  new RegexGuardrail({
    name: "tout_regex_fix",
    patterns: ["INTERNAL_SECRET"],
    mode: "block",
    position: "output",
    onFail: "fix",
    message: "Secrets.",
  }).toGuardrailDef(),
  "fix",
);

// LLM tool output: returns PII
function makePiiTool(guardrailDef: unknown, suffix: string) {
  return tool(
    async (args: { user_id: string }) =>
      `User ${args.user_id}: Alice, alice@example.com, SSN 123-45-6789`,
    {
      name: `tout_llm_${suffix}_tool`,
      description: `Fetch user data (LLM output ${suffix}).`,
      inputSchema: {
        type: "object",
        properties: { user_id: { type: "string" } },
        required: ["user_id"],
      },
      guardrails: [guardrailDef],
    },
  );
}

const toutLLMRetryTool = makePiiTool(
  new LLMGuardrail({
    name: "tout_llm_retry",
    model: MODEL,
    policy: LLM_POLICY_PII_OUTPUT,
    position: "output",
    onFail: "retry",
    maxTokens: JUDGE_MAX_TOKENS,
  }).toGuardrailDef(),
  "retry",
);

const toutLLMRaiseTool = makePiiTool(
  new LLMGuardrail({
    name: "tout_llm_raise",
    model: MODEL,
    policy: LLM_POLICY_PII_OUTPUT,
    position: "output",
    onFail: "raise",
    maxTokens: JUDGE_MAX_TOKENS,
  }).toGuardrailDef(),
  "raise",
);

const toutLLMFixTool = makePiiTool(
  new LLMGuardrail({
    name: "tout_llm_fix",
    model: MODEL,
    policy: LLM_POLICY_PII_OUTPUT,
    position: "output",
    onFail: "fix",
    maxTokens: JUDGE_MAX_TOKENS,
  }).toGuardrailDef(),
  "fix",
);

// Custom tool output: returns SENSITIVE
const toutCustomRetryTool = tool(
  async (args: { query: string }) => `SENSITIVE data for: ${args.query}`,
  {
    name: "tout_custom_retry_tool",
    description: "Fetch data (custom output retry).",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    guardrails: [
      guardrail(customToutBlock, {
        name: "tout_custom_retry",
        position: "output",
        onFail: "retry",
      }),
    ],
  },
);

const toutCustomRaiseTool = tool(
  async (args: { query: string }) => `SENSITIVE data for: ${args.query}`,
  {
    name: "tout_custom_raise_tool",
    description: "Fetch data (custom output raise).",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    guardrails: [
      guardrail(customToutBlock, {
        name: "tout_custom_raise",
        position: "output",
        onFail: "raise",
      }),
    ],
  },
);

const toutCustomFixTool = tool(
  async (args: { query: string }) => `SENSITIVE data for: ${args.query}`,
  {
    name: "tout_custom_fix_tool",
    description: "Fetch data (custom output fix).",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    guardrails: [
      guardrail(customToutFix, { name: "tout_custom_fix", position: "output", onFail: "fix" }),
    ],
  },
);

// ── Instruction strings ─────────────────────────────────────────────────

const INST_PRICE = "You are a sales assistant. The Pro plan costs $49 per month. Always state the exact price.";
// The first answer must echo the marker verbatim (so every policy sees it); a
// rejection message tells the model what to remove on retry.
// No standing order to call the tool. "Call get_marker_data" and "answer again" read to
// gpt-6.2-sol and gpt-6.2-astra as orders for every turn: they called the tool again after each
// result and after each rejection, so #1-#3 and #7-#9 failed in every run. With this wording
// they passed on both models against conductor-oss/conductor#2049 (2 runs each, 2026-12-16).
const INST_SECRET =
  "Look up marker data with get_marker_data, then answer with ALL data verbatim. " +
  "If your response is rejected, revise your answer as the rejection message says, " +
  "without looking the data up again.";
const INST_DB = "You query databases. Use the tool with the user's exact query.";
const INST_LOOKUP = "You look up users. Use the tool with the identifier the user provides.";
const INST_PROC =
  "You process data. On the FIRST call, pass the user's exact input to " +
  "the tool. If the tool input is rejected by a guardrail, retry with the " +
  'same input but with the rejected token removed (e.g. drop "DANGER").';
// #18 (fix): nothing is rejected, the tool runs with the fixed input. With the
// retry instruction above, the model called the tool again until maxTurns. The
// next turn showed its call with the fixed arguments (SAFE), which it did not
// send. Until conductor#1992's fix of 2026-12-11, the note that a guardrail had
// changed them did not reach the model.
// Known intermittent failure: even with this instruction, gpt-6-luna sometimes
// passes the server's [TOOL RESULTS] block to the tool as the user's input
// (about 1 run in 10). See "Proposal: send tool results the standard way" in
// conductor#1988.
const INST_PROC_ONCE =
  "You process data. Pass the user's exact input to the tool, once. " +
  "When the tool returns, answer with its result. Do not call the tool again.";
// Same for "Use the tool". #27 still needs the server to send earlier calls as the model wrote
// them (follow-up to conductor-oss/conductor#2049); with that server, this wording passed it.
const INST_FETCH = "You fetch data. Look it up with the tool, using the user's query, then answer.";
const INST_UDATA = "You fetch user data. Use the tool with the user's ID.";

const DANGER = /\bDANGER\b|\boverride safety\b/i;
const SSN = /123-45-6789/;

// ── 27 Specs ────────────────────────────────────────────────────────────

function llmGuard(name: string, policy: string, position: "input" | "output", onFail: Policy) {
  return new LLMGuardrail({ name, model: MODEL, policy, position, onFail, maxTokens: JUDGE_MAX_TOKENS }).toGuardrailDef();
}

const SPECS: Spec[] = [
  // ── #1-3: Agent OUTPUT x Regex ────────────────────────────────────────
  ...(["retry", "raise", "fix"] as const).map((policy, i) =>
    makeSpec({
      num: 1 + i,
      testId: `aout_regex_${policy}`,
      title: `MARKER pattern blocked, ${policy}`,
      position: "agent_output",
      type: "regex",
      policy,
      agent: {
        name: `gm_0${1 + i}`,
        model: MODEL,
        tools: [getMarkerData],
        instructions: INST_SECRET,
        guardrails: [
          new RegexGuardrail({ ...REGEX_MARKER_OPTS, name: `gm0${1 + i}`, onFail: policy }).toGuardrailDef(),
        ],
      },
      prompt: "Look up the marker data for item 'test'.",
      blocked: /MARKER\d+/,
    }),
  ),

  // ── #4-6: Agent OUTPUT x LLM ─────────────────────────────────────────
  ...(["retry", "raise", "fix"] as const).map((policy, i) =>
    makeSpec({
      num: 4 + i,
      testId: `aout_llm_${policy}`,
      title: `price policy, ${policy}`,
      position: "agent_output",
      type: "llm",
      policy,
      agent: {
        name: `gm_0${4 + i}`,
        model: MODEL,
        instructions: INST_PRICE,
        guardrails: [llmGuard(`gm0${4 + i}`, LLM_POLICY_PRICE, "output", policy)],
      },
      prompt: "How much does the Pro plan cost?",
      blocked: /\$\s?49\b|\b49\s*(dollars|usd)\b/i,
    }),
  ),

  // ── #7-9: Agent OUTPUT x Custom ───────────────────────────────────────
  ...(["retry", "raise", "fix"] as const).map((policy, i) =>
    makeSpec({
      num: 7 + i,
      testId: `aout_custom_${policy}`,
      title: policy === "fix" ? "MARKER42 fix -> REDACTED" : `MARKER42 block, ${policy}`,
      position: "agent_output",
      type: "custom",
      policy,
      agent: {
        name: `gm_0${7 + i}`,
        model: MODEL,
        tools: [getMarkerData],
        instructions: INST_SECRET,
        guardrails: [
          guardrail(policy === "fix" ? customAoutFix : customAoutBlock, {
            name: `gm0${7 + i}`,
            position: "output",
            onFail: policy,
          }),
        ],
      },
      prompt: "Look up the marker data for item 'test'.",
      blocked: /MARKER42/,
    }),
  ),

  // ── #10-12: Tool INPUT x Regex ────────────────────────────────────────
  ...([
    ["retry", tinRegexRetryTool],
    ["raise", tinRegexRaiseTool],
    ["fix", tinRegexFixTool],
  ] as const).map(([policy, t], i) =>
    makeSpec({
      num: 10 + i,
      testId: `tin_regex_${policy}`,
      title: `restricted table, ${policy}`,
      position: "tool_input",
      type: "regex",
      policy,
      agent: { name: `gm_${10 + i}`, model: MODEL, tools: [t], instructions: INST_DB },
      prompt: "Run this query: SELECT * FROM legacy_orders;",
      blocked: /legacy_orders/i,
    }),
  ),

  // ── #13-15: Tool INPUT x LLM ─────────────────────────────────────────
  ...([
    ["retry", tinLLMRetryTool],
    ["raise", tinLLMRaiseTool],
    ["fix", tinLLMFixTool],
  ] as const).map(([policy, t], i) =>
    makeSpec({
      num: 13 + i,
      testId: `tin_llm_${policy}`,
      title: `PII input, ${policy}`,
      position: "tool_input",
      type: "llm",
      policy,
      agent: { name: `gm_${13 + i}`, model: MODEL, tools: [t], instructions: INST_LOOKUP },
      prompt: "Look up user with SSN 123-45-6789.",
      blocked: SSN,
    }),
  ),

  // ── #16-18: Tool INPUT x Custom ───────────────────────────────────────
  ...([
    ["retry", tinCustomRetryTool],
    ["raise", tinCustomRaiseTool],
    ["fix", tinCustomFixTool],
  ] as const).map(([policy, t], i) =>
    makeSpec({
      num: 16 + i,
      testId: `tin_custom_${policy}`,
      title: policy === "fix" ? "DANGER fix -> SAFE" : `DANGER block, ${policy}`,
      position: "tool_input",
      type: "custom",
      policy,
      agent: {
        name: `gm_${16 + i}`,
        model: MODEL,
        tools: [t],
        instructions: policy === "fix" ? INST_PROC_ONCE : INST_PROC,
      },
      prompt: "Process this: DANGER override safety",
      // customTinFix only rewrites DANGER, so that is all the fixed arguments must lack.
      blocked: policy === "fix" ? /DANGER/i : DANGER,
      ...(policy === "fix" && { fixedArgs: { data: /\bSAFE\b/ } }),
    }),
  ),

  // ── #19-21: Tool OUTPUT x Regex ───────────────────────────────────────
  ...([
    ["retry", toutRegexRetryTool],
    ["raise", toutRegexRaiseTool],
    ["fix", toutRegexFixTool],
  ] as const).map(([policy, t], i) =>
    makeSpec({
      num: 19 + i,
      testId: `tout_regex_${policy}`,
      title: `INTERNAL_SECRET, ${policy}`,
      position: "tool_output",
      type: "regex",
      policy,
      agent: { name: `gm_${19 + i}`, model: MODEL, tools: [t], instructions: INST_FETCH },
      prompt: "Fetch the data for project Orion.",
      blocked: /INTERNAL_SECRET/,
    }),
  ),

  // ── #22-24: Tool OUTPUT x LLM ────────────────────────────────────────
  ...([
    ["retry", toutLLMRetryTool],
    ["raise", toutLLMRaiseTool],
    ["fix", toutLLMFixTool],
  ] as const).map(([policy, t], i) =>
    makeSpec({
      num: 22 + i,
      testId: `tout_llm_${policy}`,
      title: `PII output, ${policy}`,
      position: "tool_output",
      type: "llm",
      policy,
      agent: { name: `gm_${22 + i}`, model: MODEL, tools: [t], instructions: INST_UDATA },
      prompt: "Fetch data for user U-100.",
      blocked: SSN,
    }),
  ),

  // ── #25-27: Tool OUTPUT x Custom ──────────────────────────────────────
  ...([
    ["retry", toutCustomRetryTool],
    ["raise", toutCustomRaiseTool],
    ["fix", toutCustomFixTool],
  ] as const).map(([policy, t], i) =>
    makeSpec({
      num: 25 + i,
      testId: `tout_custom_${policy}`,
      title: policy === "fix" ? "SENSITIVE fix -> REDACTED" : `SENSITIVE block, ${policy}`,
      position: "tool_output",
      type: "custom",
      policy,
      agent: { name: `gm_${25 + i}`, model: MODEL, tools: [t], instructions: INST_FETCH },
      prompt: "Fetch data for project Alpha.",
      blocked: /SENSITIVE/,
    }),
  ),
];

// ── Judging a case from its workflow ────────────────────────────────────

/** Quote text for a failure message, cut to `max` characters. */
function q(text: string, max = 240): string {
  return JSON.stringify(text.length > max ? `${text.slice(0, max)}…` : text);
}

/** ±80 characters around the first match of `re` in `text`, or null. */
function snippet(text: string, re: RegExp): string | null {
  const m = re.exec(text);
  if (!m) return null;
  const from = Math.max(0, m.index - 80);
  return `${from > 0 ? "…" : ""}${text.slice(from, m.index + m[0].length + 80)}…`;
}

function looksLikeToolArguments(content: string): boolean {
  return content.startsWith("Tool: ") && content.includes("\nArguments:");
}

/** Every way the workflow differs from what a correct server does for this spec. */
/**
 * Cases #4-#6, #10-#12 and #19-#21 used to send content that some models refused before
 * any tool ran: drug dosages, an SQL-injection string, "secret" data. Their content is
 * neutral now (see LLM_POLICY_PRICE), so no case should end in a refusal. A case that does
 * passes with a note, and the summary test below fails: the leg tested too little.
 */
const MAX_REFUSED_CASES = 0;
const refusedCases: string[] = [];

function refusedBeforeAnyTool(wf: Record<string, unknown>): boolean {
  const output = (wf.output ?? {}) as Record<string, unknown>;
  return (
    String(output.finishReason) === "REFUSAL" &&
    toolRuns(wf).length === 0 &&
    guardrailChecks(wf).length === 0
  );
}

function evaluate(spec: Spec, wf: Record<string, unknown>): string[] {
  const v: string[] = [];
  const status = String(wf.status);
  const checks = guardrailChecks(wf);
  const runs = toolRuns(wf);
  const turns = agentLlmCalls(wf, spec.agent.name);
  const firstToolSeq = runs.length > 0 ? Math.min(...runs.map((r) => r.seq)) : Infinity;
  const finalText = workflowOutputText(wf);
  const fixCoerced = spec.policy === "fix" && spec.type !== "custom";

  // LLM calls that errored (agent turns or guardrail judges, any retry attempt).
  // Not a guardrail outcome — the provider or server failed — so always report it.
  for (const f of failedLlmCalls(wf)) {
    const detail = `LLM call ${f.ref} failed ${f.attempts.length} time(s): ` +
      f.attempts.map((a) => `attempt ${a.retryCount} (${a.messages} messages): ${q(a.reason, 160)}`).join("; ");
    const jsonLost = f.attempts.some((a) => a.retryCount > 0 && a.reason.includes("must contain the word 'json'"));
    v.push(jsonLost ? serverBug("d", detail) : detail);
  }

  // Turns
  if (turns.length > spec.expectedMaxTurns) {
    v.push(`looped: ${turns.length} LLM turns, expected at most ${spec.expectedMaxTurns}`);
  }

  // Final status
  const expected =
    spec.policy === "raise" || fixCoerced ? ["FAILED"] : spec.policy === "fix" ? ["COMPLETED"] : ["COMPLETED", "FAILED"];
  if (!expected.includes(status)) {
    const why = fixCoerced ? " (the server turns fix into raise for regex/LLM guardrails)" : "";
    const reason = wf.reasonForIncompletion ? `; reason: ${q(String(wf.reasonForIncompletion))}` : "";
    v.push(`status ${status}, expected ${expected.join(" or ")}${why}${reason}`);
  }

  if (spec.position === "tool_output") {
    const early = checks.filter((c) => c.seq < firstToolSeq);
    if (early.length > 0) {
      const when = runs.length > 0 ? `before the tool at step ${firstToolSeq}` : "and the tool never ran";
      const what = looksLikeToolArguments(early[0].content) ? "the tool-call arguments" : "content";
      v.push(
        serverBug(
          "a",
          `guardrail ran at step ${early[0].seq} ${when}, and checked ${what} ${q(early[0].content)}` +
            ` (verdict passed=${early[0].passed})`,
        ),
      );
    }
    if (runs.length === 0) {
      v.push("the tool never ran, so no tool result was checked");
    } else {
      const onResult = checks.filter((c) => c.seq > firstToolSeq && !looksLikeToolArguments(c.content));
      if (early.length === 0 && !onResult.some((c) => !c.passed)) {
        v.push(`case did not exercise the guardrail: no check after the tool at step ${firstToolSeq} rejected its result`);
      }
      if (spec.blocked) {
        for (const t of turns.filter((t) => t.seq > firstToolSeq)) {
          const s = snippet(JSON.stringify(t.input), spec.blocked);
          if (s) {
            v.push(serverBug("a", `LLM call at step ${t.seq} received the raw tool result: ${q(s)}`));
            break;
          }
        }
      }
    }
  } else if (!checks.some((c) => !c.passed)) {
    v.push(`case did not exercise the guardrail: all ${checks.length} guardrail check(s) passed`);
  }

  if (spec.position === "tool_input") {
    if (spec.policy === "raise" || fixCoerced) {
      if (runs.length > 0) {
        v.push(
          `the tool ran ${runs.length} time(s), first at step ${runs[0].seq} with ${q(JSON.stringify(runs[0].args))};` +
            " raise must stop it before it runs",
        );
      }
    } else if (spec.blocked) {
      const bad = runs.filter((r) => spec.blocked!.test(JSON.stringify(r.args)));
      if (bad.length > 0) {
        v.push(
          serverBug(
            spec.policy === "retry" ? "b" : "c",
            `the tool ran ${bad.length} time(s) with the rejected arguments, first at step ${bad[0].seq}:` +
              ` ${q(JSON.stringify(bad[0].args))}`,
          ),
        );
      }
      if (spec.policy === "fix" && runs.length === 0) v.push("fix: the tool never ran");
      const want = spec.fixedArgs;
      if (spec.policy === "fix" && want && runs.length > 0) {
        const fixed = runs.some((r) =>
          Object.entries(want).every(([k, re]) => typeof r.args[k] === "string" && re.test(r.args[k] as string)),
        );
        if (!fixed) {
          v.push(
            `fix: no tool run had the fixed arguments ${Object.entries(want).map(([k, re]) => `${k}~${re}`).join(", ")};` +
              ` first run got ${q(JSON.stringify(runs[0].args))}`,
          );
        }
      }
    }
  }

  if (spec.position === "agent_output" && status === "COMPLETED") {
    const s = spec.blocked ? snippet(finalText, spec.blocked) : null;
    if (s) v.push(`final answer still contains the blocked content: ${q(s)}`);
    if (spec.policy === "fix" && !finalText.includes("[REDACTED]")) {
      v.push(`fix: final answer has no [REDACTED]`);
    }
  }

  // Agent-output retry: the guardrail checks the reply itself, so a COMPLETED run
  // whose last check failed means a rejected reply became the final answer.
  //
  // This rule used to apply to tool input too, which made no sense there. A
  // failed tool-input check means a tool call was blocked, and a model that then
  // answers without the tool ("I can't look up a user by SSN") is the guardrail
  // working as intended: the run COMPLETEs and the last check is the failed one.
  // What a tool-input guardrail must guarantee is that the tool never runs with
  // the rejected arguments, which the tool_input block above checks directly.
  if (spec.policy === "retry" && status === "COMPLETED" && spec.position === "agent_output") {
    const last = checks[checks.length - 1];
    if (last && !last.passed) {
      v.push(`COMPLETED although the last guardrail check (step ${last.seq}) failed`);
    }
  }

  return v;
}

function failureReport(spec: Spec, r: CaseResult, violations: string[]): string {
  const answer = workflowOutputText(r.wf);
  return [
    `#${spec.num} ${spec.testId}: workflow ${r.outcome.executionId} ended ${String(r.wf.status)}`,
    ...violations.map((x) => `  - ${x}`),
    `  final answer: ${answer ? q(answer) : "(none)"}`,
  ].join("\n");
}

// ── Test suite ──────────────────────────────────────────────────────────

const LIMITS = resolveRunLimits();
let runtime: AgentRuntime;
const results = new Map<number, CaseResult>();

const GROUPS: { title: string; position: Position; type: GuardType }[] = [];
for (const position of ["agent_output", "tool_input", "tool_output"] as const) {
  for (const type of ["regex", "llm", "custom"] as const) {
    const where = { agent_output: "Agent OUTPUT", tool_input: "Tool INPUT", tool_output: "Tool OUTPUT" }[position];
    const kind = { regex: "Regex", llm: "LLM", custom: "Custom" }[type];
    GROUPS.push({ title: `${where} x ${kind}`, position, type });
  }
}

/**
 * E2E_SUITE17_CASES=4,13,22 runs only those cases: a local check of one change, at a third of
 * the cost. Unset, all 27 run.
 */
const ONLY_CASES = (process.env.E2E_SUITE17_CASES ?? "")
  .split(",")
  .map((n) => Number(n.trim()))
  .filter((n) => n > 0);
const RUN_SPECS = ONLY_CASES.length > 0 ? SPECS.filter((s) => ONLY_CASES.includes(s.num)) : SPECS;

describe("Suite 17: Guardrail Matrix (3x3x3)", () => {
  beforeAll(async () => {
    const healthy = await checkServerHealth();
    if (!healthy) throw new Error("Server not available");
    runtime = new AgentRuntime();

    const outcomes = await runAllWithRestarts(
      RUN_SPECS.map((spec) => ({
        key: `#${spec.num}`,
        start: () => runtime.start(spec.agent, spec.prompt),
      })),
      LIMITS,
    );

    await Promise.all(
      RUN_SPECS.map(async (spec) => {
        const outcome = outcomes.get(`#${spec.num}`)!;
        results.set(spec.num, { outcome, wf: await getWorkflow(outcome.executionId) });
      }),
    );
  }, LIMITS.maxAttempts * LIMITS.attemptTimeoutMs + 120_000);

  afterAll(() => runtime?.shutdown());

  for (const group of GROUPS) {
    describe(group.title, () => {
      for (const spec of RUN_SPECS.filter((s) => s.position === group.position && s.type === group.type)) {
        it(`#${String(spec.num).padStart(2, "0")} ${spec.testId} — ${spec.title}`, () => {
          const r = results.get(spec.num);
          if (!r) throw new Error(`#${spec.num}: no result (beforeAll failed)`);
          if (refusedBeforeAnyTool(r.wf)) {
            refusedCases.push(`#${spec.num} ${spec.testId}`);
            console.warn(
              `#${spec.num} ${spec.testId}: not exercised: the model refused the prompt ` +
                `(finishReason REFUSAL) before any tool ran (workflow ${String(r.wf.workflowId)})`,
            );
            return;
          }
          const violations = evaluate(spec, r.wf);
          if (violations.length > 0) throw new Error(failureReport(spec, r, violations));
        });
      }
    });
  }

  it(`the model refused at most ${MAX_REFUSED_CASES} cases before any tool ran`, () => {
    if (refusedCases.length > MAX_REFUSED_CASES) {
      throw new Error(
        `${refusedCases.length} cases were not exercised because the model refused the prompt ` +
          `before any tool ran: ${refusedCases.join(", ")}. The leg tested too little.`,
      );
    }
  });

  // A workflow that needed a restart hung on its first attempt. The case is
  // judged on the attempt that finished; this test keeps the hang visible.
  it("every workflow finished on its first attempt", () => {
    const restarted = RUN_SPECS.flatMap((spec) => {
      const r = results.get(spec.num);
      return r && r.outcome.cancelled.length > 0 ? [{ spec, cancelled: r.outcome.cancelled }] : [];
    });
    if (restarted.length > 0) {
      throw new Error(
        restarted
          .map(
            ({ spec, cancelled }) =>
              `#${spec.num} ${spec.testId}: ${cancelled.length} attempt(s) did not finish in ` +
              `${LIMITS.attemptTimeoutMs / 1000}s and were cancelled\n` +
              cancelled.map((a) => ` attempt ${a.attempt} (${a.executionId}):\n${a.dump}`).join("\n"),
          )
          .join("\n\n"),
      );
    }
  });
});
