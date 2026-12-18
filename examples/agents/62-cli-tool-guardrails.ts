/**
 * 62 - CLI Tool with Guardrails — safe command execution.
 *
 * Demonstrates tool-level guardrails on CLI commands. The agent can run
 * whitelisted commands, and guardrails on the CLI tool block dangerous
 * commands before they run.
 *
 * Requirements:
 *   - Conductor server with LLM support
 *   - CONDUCTOR_SERVER_URL=http://localhost:8080/api
 *   - CONDUCTOR_AGENT_LLM_MODEL=openai/gpt-4o-mini
 */

import { Agent, AgentRuntime, RegexGuardrail, makeCliTool } from '@io-orkes/conductor-javascript/agents';
import { llmModel } from './settings';

// -- Guardrails --------------------------------------------------------------
//
// Position 'input' on a tool guardrail checks each call before the tool runs.
// The server checks the call as text: "Tool: ops_agent_run_command" and
// "Arguments: " with the arguments as JSON, for example
// {"command":"rm","args":["-rf","/"]}. So the patterns match the command field.

const blockDestructive = new RegexGuardrail({
  patterns: [
    '"command"\\s*:\\s*"rm"',               // rm, with any arguments
    '"command"\\s*:\\s*"mkfs(\\.\\w+)?"',   // mkfs, mkfs.ext4, mkfs.xfs, ...
    '"command"\\s*:\\s*"dd"',               // dd
  ],
  mode: 'block',
  name: 'block_destructive',
  message: 'Destructive system commands are not allowed.',
  position: 'input',
  onFail: 'raise',         // hard stop -- no retry
});

const reviewSudo = new RegexGuardrail({
  patterns: ['"command"\\s*:\\s*"sudo"'],
  mode: 'block',
  name: 'review_sudo',
  message:
    'Commands requiring sudo are not permitted. ' +
    'Rewrite the command without elevated privileges.',
  position: 'input',
  onFail: 'retry',         // LLM gets another chance
  maxRetries: 2,
});

// -- CLI tool ----------------------------------------------------------------
//
// cliConfig on the agent adds a CLI tool with no guardrails. To guard the
// commands, build the tool with makeCliTool and attach the guardrails to it.

const runCommand = {
  ...makeCliTool(
    {
      allowedCommands: ['ls', 'cat', 'df', 'du', 'git', 'ps', 'uname', 'wc'],
      timeout: 15,
    },
    'ops_agent',
  ),
  guardrails: [blockDestructive, reviewSudo],
};

// -- Agent -------------------------------------------------------------------

export const opsAgent = new Agent({
  name: 'ops_agent',
  model: llmModel,
  instructions:
    'You are a DevOps assistant. Use the run_command tool to help ' +
    'the user inspect and manage their system. You can list files, ' +
    'check disk usage, read logs, and run git commands.\n\n' +
    'IMPORTANT: Never use sudo or destructive commands like rm -rf.',
  tools: [runCommand],
});

// -- Run ---------------------------------------------------------------------

const prompt = 'Show me the disk usage summary and list files in the current directory.';

async function main() {
  const runtime = new AgentRuntime();
  try {
    console.log('='.repeat(60));
    console.log('  CLI Tool with Guardrails');
    console.log('  Allowed: ls, cat, df, du, git, ps, uname, wc');
    console.log('  Blocked before the command runs: rm, sudo, mkfs, dd');
    console.log('='.repeat(60));
    console.log(`\nPrompt: ${prompt}\n`);
    const result = await runtime.run(opsAgent, prompt);
    result.printResult();

    // Production pattern:
    // 1. Deploy once during CI/CD (optional -- serve() below also deploys):
    // await runtime.deploy(opsAgent);
    // CLI alternative:
    // conductor deploy --package examples/agents --agents ops_agent
    //
    // 2. In a separate long-lived worker process (deploys + registers workers + starts polling):
    // await runtime.serve(opsAgent);
  } finally {
    await runtime.shutdown();
  }
}

main().catch(console.error);
