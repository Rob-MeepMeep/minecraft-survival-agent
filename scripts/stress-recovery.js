'use strict';

/**
 * Stage 5 stress test driver: death recovery and connection-failure recovery.
 *
 * Usage:
 *   MC_HOST=localhost MC_PORT=25565 MC_USERNAME=SurvivalAgent MC_AUTH=offline \
 *     MC_VERSION=1.21.11 node scripts/stress-recovery.js <death|disconnect> <observeSeconds>
 *
 * What it does:
 *   - Wires the real agent (buildAgentStack: connection + ActionManager +
 *     primitives + SurvivalController) and starts the controller with the
 *     stone_pickaxe goal.
 *   - Records timestamped events (spawn, death, end, controller status,
 *     actions dispatched) to stdout and to the JSONL file named by
 *     STRESS_LOG (default: stress-<mode>-<timestamp>.jsonl in the cwd).
 *   - The failure itself is triggered from OUTSIDE this process (server
 *     console via tmux): `kill SurvivalAgent` for death, `stop` + server
 *     restart for disconnect. This script only observes and judges.
 *   - After <observeSeconds> seconds from process start it prints a JSON
 *     verdict and exits 0 (verdict carries pass/fail; exit code is not the
 *     verdict, so a failed recovery still exits 0 — the result is data).
 *
 * Pass criteria (per STAGE_5_SPEC_DRAFT.md v0.1):
 *   - death: after the bot dies and respawns, the controller resumes
 *     dispatching actions without any manual restart.
 *   - disconnect: after the server drops and comes back, the bot reconnects
 *     and the controller resumes without any manual restart.
 * Both are reported separately from the matrix survival rate.
 *
 * Stage 5 v1.1: the driver uses buildAgentStack and rebuilds the stack on
 * disconnect with capped exponential backoff (the same auto-reconnect as
 * src/main.js). Death recovery needs no driver help: the controller
 * resumes itself on respawn. The FailureTracker is shared across
 * rebuilds, so a reconnect never silently resets the action budget.
 */

const fs = require('node:fs');
const { loadConfig } = require('../src/config');
const { createTelemetry } = require('../src/telemetry');
const { buildAgentStack } = require('../src/agent_stack');
const { FailureTracker } = require('../src/controller/failure_tracker');

const mode = process.argv[2];
const observeSeconds = parseInt(process.argv[3] || '180', 10);
if (mode !== 'death' && mode !== 'disconnect') {
  console.error('usage: node scripts/stress-recovery.js <death|disconnect> <observeSeconds>');
  process.exit(2);
}

const startedAt = Date.now();
const logPath = process.env.STRESS_LOG
  || `stress-${mode}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;
const logStream = fs.createWriteStream(logPath, { flags: 'a' });

const events = [];
function record(type, detail) {
  const e = { t: ((Date.now() - startedAt) / 1000).toFixed(1), type, ...detail };
  events.push(e);
  logStream.write(JSON.stringify(e) + '\n');
  console.log(`[${e.t}s] ${type} ${JSON.stringify(detail || {})}`);
}

const config = loadConfig();
const runId = `stress-${mode}-${Date.now()}`;
const telemetry = createTelemetry(runId);

// Shared across reconnect rebuilds: the budget is per run.
const failureTracker = new FailureTracker();

let deathAt = null;
let endAt = null;
let respawnAt = null;
let reconnectAt = null;
let actionsBefore = 0;
let actionsAfterEvent = 0;
let controllerRunningAtStart = false;

const origEmit = telemetry.emit.bind(telemetry);
telemetry.emit = (evt) => {
  if (evt.event === 'action_start') {
    if (deathAt !== null || endAt !== null) actionsAfterEvent++;
    else actionsBefore++;
  }
  origEmit(evt);
};

let stack = null;
let bot = null;
let survivalController = null;
let controllerStarted = false;
let autoRunning = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let verdictPrinted = false;

function wireBot(currentBot) {
  currentBot.on('spawn', () => {
    record('spawn', { sessionId: stack.agent.sessionId, health: currentBot.health, pos: currentBot.entity?.position });
    if (deathAt !== null && respawnAt === null) respawnAt = (Date.now() - startedAt) / 1000;
    if (endAt !== null && reconnectAt === null) reconnectAt = (Date.now() - startedAt) / 1000;
  });
  currentBot.on('death', () => {
    deathAt = (Date.now() - startedAt) / 1000;
    record('death', { controllerStatus: survivalController.status, controllerActive: survivalController.active });
  });
  currentBot.on('end', (reason) => {
    endAt = (Date.now() - startedAt) / 1000;
    record('end', { reason: reason || 'disconnected', controllerStatus: survivalController.status });
    if (!verdictPrinted) scheduleReconnect();
  });
  currentBot.on('kicked', (reason) => record('kicked', { reason }));

  // Start the autonomous loop once the bot is in the world. On a rebuild
  // this is a fresh controller instance, so start() is the right call
  // (with preserveBudget: the run's budget survives the reconnect).
  // On a death-respawn of the SAME bot this once-handler is already
  // consumed, so the controller's own respawn-and-resume hook owns it.
  currentBot.once('spawn', async () => {
    record('controller_start_attempt', { goal: 'stone_pickaxe', rebuild: controllerStarted });
    try {
      await survivalController.start('stone_pickaxe', { preserveBudget: controllerStarted });
      controllerStarted = true;
      autoRunning = true;
      controllerRunningAtStart = true;
      record('controller_started', { status: survivalController.status });
    } catch (err) {
      record('controller_start_failed', { error: String(err && err.message || err) });
    }
  });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delayMs = Math.min(60000, 5000 * (2 ** reconnectAttempts));
  reconnectAttempts += 1;
  record('reconnect_scheduled', { attempt: reconnectAttempts, delayMs });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    try { stack.destroy(); } catch { /* old stack already dead */ }
    stack = buildAgentStack({ config, telemetry, failureTracker });
    bot = stack.bot;
    survivalController = stack.controller;
    wireBot(bot);
    record('reconnect_attempt', { attempt: reconnectAttempts });
  }, delayMs);
  if (reconnectTimer.unref) reconnectTimer.unref();
}

stack = buildAgentStack({ config, telemetry, failureTracker });
bot = stack.bot;
survivalController = stack.controller;
wireBot(bot);

// Periodic status snapshots so the verdict can tell idle from active.
const sampler = setInterval(() => {
  record('status_sample', {
    controllerActive: survivalController.active,
    controllerStatus: survivalController.status,
    currentGoal: survivalController.currentGoal,
    health: bot.health,
    pos: bot.entity?.position,
  });
}, 10000);

setTimeout(() => {
  verdictPrinted = true;
  clearInterval(sampler);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const verdict = { mode, observeSeconds, runId, logPath };
  if (mode === 'death') {
    verdict.deathAtSeconds = deathAt;
    verdict.respawnAtSeconds = respawnAt;
    verdict.actionsBeforeDeath = actionsBefore;
    verdict.actionsAfterDeath = actionsAfterEvent;
    verdict.controllerActiveAtEnd = survivalController.active;
    verdict.controllerStatusAtEnd = survivalController.status;
    // Recovery = respawned AND the controller dispatched actions again.
    verdict.passed = deathAt !== null && respawnAt !== null && actionsAfterEvent > 0;
    verdict.summary = verdict.passed
      ? 'PASS: bot died, respawned, and the controller resumed dispatching actions.'
      : 'FAIL: no recovery — bot did not respawn and resume autonomous actions after death.';
  } else {
    verdict.disconnectAtSeconds = endAt;
    verdict.reconnectAtSeconds = reconnectAt;
    verdict.actionsBeforeDisconnect = actionsBefore;
    verdict.actionsAfterReconnect = actionsAfterEvent;
    verdict.controllerActiveAtEnd = survivalController.active;
    verdict.controllerStatusAtEnd = survivalController.status;
    verdict.passed = endAt !== null && reconnectAt !== null && actionsAfterEvent > 0;
    verdict.summary = verdict.passed
      ? 'PASS: bot disconnected, reconnected, and the controller resumed dispatching actions.'
      : 'FAIL: no recovery — bot did not reconnect and resume autonomous actions after disconnect.';
  }
  record('verdict', verdict);
  console.log('\n===== STRESS VERDICT =====');
  console.log(JSON.stringify(verdict, null, 2));
  logStream.end(() => process.exit(0));
}, observeSeconds * 1000);

// If the bot process itself exits (e.g. main-style shutdown on disconnect),
// record that too — an exit with no reconnect is itself the result.
process.on('exit', () => {
  try {
    logStream.write(JSON.stringify({ t: ((Date.now() - startedAt) / 1000).toFixed(1), type: 'process_exit', controllerStatus: survivalController.status }) + '\n');
  } catch { /* log stream may be closed */ }
});
