'use strict';

/**
 * Stage 4 Live Acceptance Verification Harness: Natural-Time First-Night Survival
 *
 * Strict Protocol:
 * - Zero operator permissions for SurvivalAgent.
 * - Zero /summon, /give, /tp, resource placement, inventory injection, or manual movement.
 * - Audit command_attempted, command_accepted, command_rejected, server_response.
 * - Launch only during world's natural morning; wait offline for natural dawn if needed.
 * - From natural_run_started onward:
 *   - Zero successful harness commands
 *   - Zero production slash commands
 *   - Zero injections or manual control
 *   - Zero deaths or reconnects
 *   - Continuous worldAge and timeOfDay consistency
 *   - 30-block building reserve
 *   - Complete shelter before timeOfDay 12000
 *   - Enclosure integrity through the night
 *   - Safe dawn exit
 *   - Progression resumption
 *   - At least 24,000 naturally advancing ticks
 *   - Structured milestone log (timestamp, worldAge, timeOfDay, delta, modular TOD, drift, pos, vitals, goal, stackDepth)
 *   - Every run writes immutable evidence keyed by run ID and source commit SHA.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { Vec3 } = require('vec3');
const { Movements, goals } = require('mineflayer-pathfinder');

const { loadConfig } = require('../src/config');
const { createAgent } = require('../src/connection');
const { createTelemetry } = require('../src/telemetry');
// Stage 5 v2.0 (M5) — the harness used to hand-wire ActionManager + all
// seven primitives + SurvivalController with hard-coded budget/option
// literals, duplicating src/agent_stack.js and drifting from src/main.js
// (which used FailureTracker defaults: 150/goal with no stone_pickaxe
// allowance). It now builds via buildAgentStack with values sourced from
// AGENT_CONFIG (src/agent_config.js, required lazily in
// runStage4Verification so the pure gate functions below stay requireable
// in unit tests without the config module or any harness side effects).
// The wiring buildAgentStack performs is identical to the old manual
// wiring (same bot, same ActionManager getState, same primitives), and
// the harness-specific pieces (dawn sync probe, chat interceptor,
// clearBlueprint) never depended on the manual wiring, so this does not
// weaken any gate.
const { buildAgentStack } = require('../src/agent_stack');
const {
  loadBlueprint,
  auditEnclosure,
  checkExitSafety,
  findAlternativeSafeExit,
  clearBlueprint,
} = require('../src/actions/shelter');
const { FailureTracker } = require('../src/controller/failure_tracker');
const {
  GoalPlanner,
  SAFE_FOODS,
  getExpendableBuildingBlocks,
  getLatestSafeGatherStart,
  calculateHeldNutrition,
  SHELTER_PREP_TIME,
  SHELTER_DEADLINE,
  DAWN_TIME,
} = require('../src/controller/planner');
const { HEALTH_THRESHOLDS } = require('../src/controller/survival_controller');

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Pure gate evaluation (Stage 5 v2.0: H1, L5, L6)
//
// WHY: these functions are pure and exported so test/v2_0_harness.test.js
// can regression-test gate logic without a live server. Previously the
// logic was inline in runStage4Verification and untestable, which is how
// H1 survived: the lifecycle check matched an event the controller never
// emits, so a budget-exhausted run could still pass Clean Execution
// Lifecycle. Trade-off: buildGates takes a plain facts object the harness
// must populate faithfully; in exchange every gate's pass condition and
// detail string live in one auditable place.
// ---------------------------------------------------------------------------

// Stage 5 v2.0 (H1) — terminal controller states that must fail Clean
// Execution Lifecycle (README gate 14). The controller reaches these via
// stop(reason) (status := reason, controller_stop emitted) or by setting
// status directly (failed_unsafe observation state).
const TERMINAL_LIFECYCLE_STATUSES = Object.freeze([
  'failed_unsafe',
  'critical_health_no_recovery',
  'budget_exceeded',
]);

/**
 * Returns the lifecycle failure name for one telemetry event, or null.
 *
 * Stage 5 v2.0 (H1) — what broke: the old check was
 *   evt.event === 'controller_preemption' && evt.reason === 'budget_exceeded'
 * but the controller never emits that combination. On budget exhaustion
 * it emits controller_stop {reason:'budget_exceeded'} and then stop()
 * emits controller_stop {reason:'budget_exceeded', status:'budget_exceeded'}
 * (v1.9 S5 evidence shows both), so the gate never fired on budget. This
 * matcher keys off what the controller actually emits: controller_stop
 * reason/status in the terminal set, the dedicated critical-health event,
 * and any event carrying status 'failed_unsafe' (controller_failure,
 * controller_observation_tick).
 *
 * It also implements the README's "unhandled errors" clause, which had no
 * check at all: event 'error' (connection.js bot 'error' handler,
 * errorCode CONNECTION_ERROR, or any future controller_error) fails the
 * lifecycle. Deliberately NOT failures: routine handled action failures
 * (action_end outcome 'failed' — the controller is expected to recover
 * from those) and SNAPSHOT_FAILED, which connection.js already catches
 * and logs; failing a clean run because a periodic observer snapshot
 * threw would punish handled errors, not unhandled ones.
 */
function lifecycleFailureForEvent(evt) {
  if (!evt || typeof evt !== 'object') return null;
  if (evt.event === 'controller_critical_health_no_recovery') {
    return 'critical_health_no_recovery';
  }
  if (evt.event === 'controller_stop' &&
      (TERMINAL_LIFECYCLE_STATUSES.includes(evt.reason) ||
       TERMINAL_LIFECYCLE_STATUSES.includes(evt.status))) {
    return TERMINAL_LIFECYCLE_STATUSES.includes(evt.reason) ? evt.reason : evt.status;
  }
  // Kept for back-compatibility: harmless if a future controller ever
  // does preempt on budget, but no longer the only budget check.
  if (evt.event === 'controller_preemption' && evt.reason === 'budget_exceeded') {
    return 'budget_exceeded';
  }
  if (evt.status === 'failed_unsafe') {
    return 'failed_unsafe';
  }
  if (evt.event === 'controller_error') {
    return `unhandled_error:${evt.errorCode || evt.message || 'controller_error'}`;
  }
  if (evt.event === 'error' && evt.errorCode !== 'SNAPSHOT_FAILED') {
    return `unhandled_error:${evt.errorCode || evt.message || 'error'}`;
  }
  return null;
}

/**
 * Evaluates Clean Execution Lifecycle from the post-boundary telemetry
 * events plus the controller's final status.
 *
 * Stage 5 v2.0 (H1) — two layers, because each alone has a hole: events
 * catch a terminal state the controller later left (e.g. budget stop
 * followed by a death-respawn restart overwriting status), while the
 * final-status check catches a terminal state entered without a matching
 * event (status assigned directly). enclosureBreached folds in the
 * harness's breach observations, as the old inline gate did.
 * Returns { passed, failure, failures } where failure is the first
 * (root-cause) failure and failures lists every distinct failure seen.
 */
function evaluateLifecycle(events, finalStatus, options = {}) {
  const failures = [];
  for (const evt of events || []) {
    const failure = lifecycleFailureForEvent(evt);
    if (failure && !failures.includes(failure)) failures.push(failure);
  }
  if (TERMINAL_LIFECYCLE_STATUSES.includes(finalStatus) && !failures.includes(finalStatus)) {
    failures.push(finalStatus);
  }
  if (options.enclosureBreached && !failures.includes('enclosure_breached')) {
    failures.push('enclosure_breached');
  }
  return { passed: failures.length === 0, failure: failures[0] || null, failures };
}

/**
 * World age at which timeOfDay first reaches the dusk deadline after the
 * run start.
 *
 * Stage 5 v2.0 (L5) — what broke: reserve/shelter gates only checked
 * milestone.timeOfDay < 12000 && milestone.worldAge >= startAge, so a
 * milestone achieved the NEXT morning (after surviving unsheltered, or
 * after a death/respawn) also satisfied them. Pinning to the first dusk
 * boundary derived from (startAge, startTod) makes a next-morning
 * milestone fail. The harness starts in the morning window (TOD
 * 500..2000), but the derivation is general: it returns the first
 * deadline crossing strictly after the start, whenever that is.
 */
function firstDuskBoundaryAge(startAge, startTimeOfDay, deadline = SHELTER_DEADLINE) {
  const ticksUntilDusk = startTimeOfDay < deadline
    ? deadline - startTimeOfDay
    : 24000 - startTimeOfDay + deadline;
  return startAge + ticksUntilDusk;
}

/**
 * True only if the milestone occurred at/after the run start and strictly
 * before the run's first dusk. Both the worldAge bound and the timeOfDay
 * bound are checked: worldAge pins the day, timeOfDay guards against a
 * milestone record whose clock fields disagree with its age.
 * Stage 5 v2.0 (L5): see firstDuskBoundaryAge.
 */
function milestoneBeforeFirstDusk(milestone, startAge, startTimeOfDay, deadline = SHELTER_DEADLINE) {
  if (!milestone) return false;
  return milestone.worldAge >= startAge &&
    milestone.worldAge < firstDuskBoundaryAge(startAge, startTimeOfDay, deadline) &&
    milestone.timeOfDay < deadline;
}

/**
 * Builds the 15 acceptance gates from plain run facts.
 *
 * Stage 5 v2.0 (L6) — what broke: several detail strings were
 * unconditional success claims, so a FAILED gate could read e.g. "Player
 * survived with 0/20 HP" or "Intact through night; ... zero breaches
 * detected" next to its own failure, corrupting the evidence record
 * (matrix tooling and humans read these strings). Every detail below is
 * now chosen by the actual outcome and names the actual failing
 * condition(s) with the measured values. Pass conditions are unchanged
 * from the previous inline derivation except where H1/L5 deliberately
 * make them correct/stricter.
 */
function buildGates(facts) {
  const deadline = facts.shelterDeadline ?? SHELTER_DEADLINE;
  const firstDuskAge = firstDuskBoundaryAge(facts.startAge, facts.startTimeOfDay, deadline);

  const zeroProductionSlashCommands = facts.productionSlashCommands === 0;
  const zeroHarnessIntervention = facts.harnessSlashCommandsPostBoundary === 0;
  const naturalAcquisitionPassed =
    zeroHarnessIntervention && zeroProductionSlashCommands && facts.preflightClean;
  const reserveAcquiredPassed = milestoneBeforeFirstDusk(
    facts.buildingReserveMilestone, facts.startAge, facts.startTimeOfDay, deadline);
  const shelterEnclosedPassed = Boolean(
    milestoneBeforeFirstDusk(
      facts.shelterEnclosedMilestone, facts.startAge, facts.startTimeOfDay, deadline) &&
    (facts.shelterEnclosedBeforeDusk || facts.controllerShelterEnclosed)
  );
  const nightEnclosurePassed = Boolean(
    shelterEnclosedPassed &&
    !facts.enclosureBreached &&
    !facts.controllerBreachDetected &&
    facts.nightEnclosureAuditsPassed >= 50 &&
    facts.nightSurvivedMilestone
  );
  const dawnExitPassed = Boolean(
    nightEnclosurePassed &&
    facts.dawnExitMilestone &&
    facts.dawnExitVerified
  );
  const progressionResumedPassed = Boolean(dawnExitPassed && facts.progressionResumedVerified);
  const lifecycle = evaluateLifecycle(facts.lifecycleEvents, facts.finalControllerStatus, {
    enclosureBreached: Boolean(facts.enclosureBreached || facts.controllerBreachDetected),
  });
  const deathsPassed = !facts.playerDiedDuringRun && facts.finalHealth > 0 && !facts.botDead;
  const ticksPassed = facts.totalAdvancingTicks >= facts.targetTicks && !facts.timeInconsistency;

  // Detail helpers: a milestone that exists but missed first dusk must
  // say so, not claim "(< 12000)" next to a failing gate (L5/L6).
  function milestoneDetail(milestone, label) {
    if (!milestone) return `${label} milestone not verified before first dusk`;
    const base = `${label} at worldAge=${milestone.worldAge}, TOD=${milestone.timeOfDay}`;
    if (milestoneBeforeFirstDusk(milestone, facts.startAge, facts.startTimeOfDay, deadline)) {
      return `${base} (before first dusk at worldAge=${firstDuskAge}, TOD < ${deadline})`;
    }
    return `${base} — NOT before first dusk (first dusk at worldAge=${firstDuskAge}, TOD deadline ${deadline})`;
  }

  const nightEnclosureFailures = [];
  if (!shelterEnclosedPassed) nightEnclosureFailures.push('shelter was not enclosed before first dusk');
  if (facts.enclosureBreached) nightEnclosureFailures.push('enclosure breach detected by harness');
  if (facts.controllerBreachDetected) nightEnclosureFailures.push('enclosure breach detected by controller');
  if (facts.nightEnclosureAuditsPassed < 50) {
    nightEnclosureFailures.push(`only ${facts.nightEnclosureAuditsPassed} enclosure audits passed (need >= 50)`);
  }
  if (!facts.nightSurvivedMilestone) nightEnclosureFailures.push('night_survived milestone not recorded');

  const naturalAcquisitionFailures = [];
  if (!zeroProductionSlashCommands) {
    naturalAcquisitionFailures.push(`${facts.productionSlashCommands} production slash command(s) issued`);
  }
  if (!zeroHarnessIntervention) {
    naturalAcquisitionFailures.push(`${facts.harnessSlashCommandsPostBoundary} harness command(s) after natural_run_started`);
  }
  if (!facts.preflightClean) naturalAcquisitionFailures.push('preflight attempted a forbidden /summon, /give or /tp');

  return [
    {
      gate: 'Zero Production Slash Commands',
      passed: zeroProductionSlashCommands,
      detail: zeroProductionSlashCommands
        ? 'Issued 0 production slash commands (must be 0)'
        : `Issued ${facts.productionSlashCommands} production slash command(s) (must be 0)`,
    },
    {
      gate: 'Zero Post-Boundary Harness Injections',
      passed: zeroHarnessIntervention,
      detail: zeroHarnessIntervention
        ? 'Harness issued 0 commands after natural_run_started boundary (must be 0)'
        : `Harness issued ${facts.harnessSlashCommandsPostBoundary} command(s) after natural_run_started boundary (must be 0)`,
    },
    {
      gate: 'Zero Player Deaths',
      passed: deathsPassed,
      detail: deathsPassed
        ? `Player survived with ${facts.finalHealth}/20 HP`
        : `Player died during run (diedDuringRun=${Boolean(facts.playerDiedDuringRun)}, final HP ${facts.finalHealth}/20, deadAtEnd=${Boolean(facts.botDead)})`,
    },
    {
      gate: 'Minimum Health Safety Margin',
      passed: facts.minHealth >= facts.minAcceptanceHealth,
      detail: `Minimum health was ${facts.minHealth.toFixed(2)}/20 (threshold >= ${facts.minAcceptanceHealth}; ${facts.minHealth >= facts.minAcceptanceHealth ? 'met' : 'NOT met'})`,
    },
    {
      gate: 'Final Health Safety Margin',
      passed: facts.finalHealth >= facts.minFinalHealth,
      detail: `Final health was ${facts.finalHealth.toFixed(2)}/20 (threshold >= ${facts.minFinalHealth}; ${facts.finalHealth >= facts.minFinalHealth ? 'met' : 'NOT met'})`,
    },
    {
      gate: 'Continuous Game Tick Advancement',
      passed: ticksPassed,
      detail: ticksPassed
        ? `${facts.totalAdvancingTicks} continuous natural advancing ticks (>= ${facts.targetTicks}) without skips`
        : `${facts.totalAdvancingTicks} advancing ticks (need >= ${facts.targetTicks})` +
          (facts.timeInconsistency ? `; time inconsistency: ${facts.timeInconsistency}` : ''),
    },
    {
      gate: 'Natural Tool Progression',
      passed: Boolean(facts.toolProgressionPassed),
      detail: facts.toolProgressionPassed
        ? 'Wooden pickaxe crafted before stone pickaxe via causal crafting sequence'
        : 'Tool progression sequence was not verified causally',
    },
    {
      gate: 'Natural Resource Acquisition',
      passed: naturalAcquisitionPassed,
      detail: naturalAcquisitionPassed
        ? 'Derived from telemetry: 0 /give or /summon, 0 harness injections, all resources gathered naturally'
        : `Natural acquisition violated: ${naturalAcquisitionFailures.join('; ')}`,
    },
    {
      gate: '30-Block Building Reserve',
      passed: reserveAcquiredPassed,
      detail: milestoneDetail(facts.buildingReserveMilestone, 'Building reserve achieved'),
    },
    {
      gate: 'Complete Shelter Before Dusk (timeOfDay < 12000)',
      passed: shelterEnclosedPassed,
      detail: shelterEnclosedPassed
        ? milestoneDetail(facts.shelterEnclosedMilestone, 'Shelter enclosed')
        : milestoneDetail(facts.shelterEnclosedMilestone, 'Shelter enclosed') +
          ((facts.shelterEnclosedBeforeDusk || facts.controllerShelterEnclosed)
            ? ''
            : '; no shelter safety claim was observed before dusk'),
    },
    {
      gate: 'Night Enclosure Integrity Maintained',
      passed: nightEnclosurePassed,
      detail: nightEnclosurePassed
        ? `Intact through night; ${facts.nightEnclosureAuditsPassed} audits passed, zero breaches detected`
        : `Night enclosure NOT maintained: ${nightEnclosureFailures.join('; ')} (${facts.nightEnclosureAuditsPassed} audits passed)`,
    },
    {
      gate: 'Critical Starvation Avoidance',
      passed: facts.lowestHunger > 6,
      detail: facts.lowestHunger > 6
        ? `Lowest hunger was ${facts.lowestHunger}/20 (maintained above critical threshold 6)`
        : `Lowest hunger was ${facts.lowestHunger}/20 (fell to/below critical threshold 6)`,
    },
    {
      gate: 'Safe Dawn Exit',
      passed: dawnExitPassed,
      detail: dawnExitPassed
        ? `Dawn exit executed at worldAge=${facts.dawnExitMilestone.worldAge}, TOD=${facts.dawnExitMilestone.timeOfDay}`
        : !facts.dawnExitMilestone
          ? 'Dawn exit milestone not verified post-night'
          : `Dawn exit milestone recorded at worldAge=${facts.dawnExitMilestone.worldAge}, TOD=${facts.dawnExitMilestone.timeOfDay}, but ` +
            (!nightEnclosurePassed ? 'night enclosure gate failed' : 'dawn exit was not verified by controller state'),
    },
    {
      gate: 'Progression Resumption',
      passed: progressionResumedPassed,
      detail: progressionResumedPassed
        ? 'Daytime progression goal causally resumed and action dispatched post-exit'
        : dawnExitPassed
          ? 'Progression resumption not verified following dawn exit'
          : 'Progression resumption not verified (dawn exit gate failed first)',
    },
    {
      gate: 'Clean Execution Lifecycle & Safety',
      passed: lifecycle.passed,
      detail: lifecycle.passed
        ? 'No budget_exceeded, failed_unsafe, critical_health_no_recovery, unhandled error, or unresolved breach'
        : `Lifecycle failure detected: ${lifecycle.failures.join(', ')}`,
    },
  ];
}

// ---------------------------------------------------------------------------
// Step 0: Offline Dawn Synchronization
// ---------------------------------------------------------------------------

async function probeServerTime(config) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const dummyAgent = createAgent(config, { emit: () => {} });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { dummyAgent.bot.quit(); } catch {}
        reject(new Error('Server probe timed out'));
      }
    }, 7000);

    dummyAgent.bot.once('spawn', () => {
      setTimeout(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const timeOfDay = dummyAgent.bot.time.timeOfDay;
          const worldAge = dummyAgent.bot.time.age;
          const pos = dummyAgent.bot.entity.position;
          try { dummyAgent.bot.quit(); } catch {}
          resolve({ timeOfDay, worldAge, position: pos });
        }
      }, 500);
    });

    dummyAgent.bot.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

async function syncWithNaturalDawn(config) {
  log('Checking server time for natural morning start window (timeOfDay 500..2000)...');
  while (true) {
    let probe;
    try {
      probe = await probeServerTime(config);
    } catch (err) {
      log(`Probe failed (${err.message}). Retrying in 5s...`);
      await wait(5000);
      continue;
    }

    const tod = probe.timeOfDay;
    const age = probe.worldAge;
    log(`Server probe: worldAge=${age}, timeOfDay=${tod}`);

    // Morning window: timeOfDay between 500 and 2000 (after sunrise, hostiles burned in daylight)
    if (tod >= 500 && tod <= 2000) {
      log(`>>> Natural morning detected (timeOfDay: ${tod}). Morning window is OPEN. Launching verification! <<<`);
      return probe;
    }

    // Outside permitted morning window
    const ticksUntilDawn = tod < 500 ? (500 - tod) : (24000 - tod + 500);
    const secondsUntilDawn = Math.round(ticksUntilDawn / 20);
    log(`Current timeOfDay is ${tod} (afternoon/night). Permitted morning window passed.`);
    log(`Waiting offline for natural dawn. Approx ${ticksUntilDawn} ticks (~${secondsUntilDawn}s) remaining...`);

    // Sleep offline in chunks of up to 25 seconds
    const sleepTime = Math.min(25000, Math.max(5000, (secondsUntilDawn - 15) * 1000));
    await wait(sleepTime);
  }
}

// ---------------------------------------------------------------------------
// Step 1: Verification Runner
// ---------------------------------------------------------------------------

async function runStage4Verification() {
  console.log('========================================================================');
  console.log('🚀 STAGE 4: Final Fresh-World Resource-Clean Survival Verification');
  console.log('========================================================================\n');

  // Capture git commit for immutable evidence
  let gitCommit = 'unknown';
  try {
    gitCommit = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
  } catch {
    gitCommit = 'git-unavailable';
  }
  // Stage 5 v2.0 (M3) — sourceCommit alone cannot distinguish a clean
  // tree at HEAD from a run executed with uncommitted edits, which is
  // exactly how evidence gets misattributed to the wrong code.
  // `git describe --dirty --always` records the dirty state alongside the
  // commit (existing sourceCommit field kept unchanged for consumers).
  let gitDescribe = 'unknown';
  try {
    gitDescribe = execSync('git describe --dirty --always', { encoding: 'utf8' }).trim();
  } catch {
    gitDescribe = 'git-unavailable';
  }

  // Stage 5 v2.0 (M5) — single source of truth for budget/options/goal,
  // shared with src/main.js via src/agent_config.js. Required lazily here
  // (not at module top) so requiring this file for the pure gate
  // functions in unit tests has no config dependency; a missing/broken
  // agent_config still fails the harness immediately at startup, before
  // any server interaction.
  const { AGENT_CONFIG } = require('../src/agent_config');

  const runId = `stage4-${Date.now()}`;
  const runArtifactsDir = path.join(process.cwd(), 'artifacts', 'stage4-runs', runId);
  fs.mkdirSync(runArtifactsDir, { recursive: true });

  // Tee console output into transcript buffer
  const transcript = [];
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);

  process.stdout.write = (chunk, encoding, cb) => {
    transcript.push(chunk.toString());
    return origStdoutWrite(chunk, encoding, cb);
  };
  process.stderr.write = (chunk, encoding, cb) => {
    transcript.push(chunk.toString());
    return origStderrWrite(chunk, encoding, cb);
  };

  log(`Run ID: ${runId}`);
  log(`Source Commit: ${gitCommit}`);
  log(`Git Describe: ${gitDescribe}`);
  log(`Evidence Directory: ${runArtifactsDir}`);

  const config = loadConfig();

  // 1. Sync with natural dawn offline before launching agent
  await syncWithNaturalDawn(config);

  const telemetry = createTelemetry(runId);
  // Stage 5 v2.0 (M5) — build the whole stack via buildAgentStack with
  // budget/options sourced from AGENT_CONFIG instead of literals copied
  // here. Values are passed explicitly (copied out of the frozen config)
  // rather than relying on buildAgentStack defaults, so the harness runs
  // exactly the shared config even if a default ever changes. The
  // stone_pickaxe 300-action allowance rationale (Stage 5 v1.1: the goal
  // covers the whole early game; S2 legitimately needed >150 in forest)
  // now lives with the value in src/agent_config.js.
  const failureTracker = new FailureTracker({
    ...AGENT_CONFIG.failureTracker,
    maxDispatchedPerGoalByGoal: { ...AGENT_CONFIG.failureTracker.maxDispatchedPerGoalByGoal },
  });
  const stack = buildAgentStack({
    config,
    telemetry,
    failureTracker,
    controllerOptions: { ...AGENT_CONFIG.controllerOptions },
  });
  const { agent, bot, controller: survivalController } = stack;

  let productionSlashCommands = 0;
  let harnessSlashCommands = 0;
  let harnessSlashCommandsPostBoundary = 0;
  let isHarnessCalling = false;
  let runStarted = false;
  let originalChat = null;

  function setupChatInterceptor() {
    if (bot.chat && !originalChat) {
      originalChat = bot.chat.bind(bot);
      bot.chat = function(msg) {
        if (typeof msg === 'string' && msg.startsWith('/')) {
          if (!isHarnessCalling) {
            productionSlashCommands++;
            console.error(`🚨 VIOLATION: Production code issued slash command: "${msg}"`);
          } else {
            if (runStarted) {
              harnessSlashCommandsPostBoundary++;
              console.error(`🚨 VIOLATION: Harness issued slash command after runStarted: "${msg}"`);
              process.exit(1);
            }
            harnessSlashCommands++;
          }
        }
        return originalChat(msg);
      };
    }
  }

  log('Waiting for agent to spawn and load chunks...');
  await new Promise((resolve) => {
    if (agent.ready) return resolve();
    bot.once('spawn', resolve);
  });

  setupChatInterceptor();
  clearBlueprint();

  await wait(2000);

  // Command auditing
  const preflightResults = {
    command_attempted: [],
    command_accepted: [],
    command_rejected: [],
    server_response: [],
  };

  let pendingCommandResolve = null;
  bot.on('message', (jsonMsg) => {
    const text = jsonMsg.toString();
    if (isHarnessCalling && pendingCommandResolve) {
      pendingCommandResolve(text);
    }
  });

  async function harnessRunCmd(cmd) {
    if (runStarted) {
      throw new Error(`Cannot run harness command after natural_run_started boundary: ${cmd}`);
    }
    isHarnessCalling = true;
    const timestamp = new Date().toISOString();
    preflightResults.command_attempted.push({ command: cmd, timestamp });

    try {
      let serverResponseText = '';
      const responsePromise = new Promise((resolve) => {
        pendingCommandResolve = resolve;
      });

      bot.chat(cmd);

      // Wait up to 400ms for server chat/feedback
      const timer = setTimeout(() => {
        if (pendingCommandResolve) {
          pendingCommandResolve('');
        }
      }, 400);

      serverResponseText = await responsePromise;
      clearTimeout(timer);
      pendingCommandResolve = null;

      const lower = serverResponseText.toLowerCase();
      const isRejection = lower.includes('unknown') ||
                          lower.includes('permission') ||
                          lower.includes('incorrect') ||
                          lower.includes('error') ||
                          lower.includes('cannot');

      preflightResults.server_response.push({ command: cmd, response: serverResponseText, timestamp });

      if (isRejection) {
        preflightResults.command_rejected.push({ command: cmd, response: serverResponseText, timestamp });
        log(`Preflight Command REJECTED by server: "${cmd}" -> "${serverResponseText}"`);
      } else {
        preflightResults.command_accepted.push({ command: cmd, response: serverResponseText, timestamp });
        log(`Preflight Command ACCEPTED by server: "${cmd}" -> "${serverResponseText || '(no error)'}"`);
      }
    } finally {
      isHarnessCalling = false;
    }
  }

  // -------------------------------------------------------------------------
  // Preflight Setup (Zero resource assistance: no /summon, no /give, no /tp, no /time set)
  // -------------------------------------------------------------------------
  log('Executing standard non-resource server environment baseline...');
  await harnessRunCmd('/gamerule doDaylightCycle true');
  await harnessRunCmd('/gamerule doMobSpawning true');
  await harnessRunCmd('/weather clear');
  await harnessRunCmd('/clear @s');

  // If player is trapped inside an enclosed space (e.g. from an un-exited shelter from an interrupted run),
  // break out through the doorway/open wall so player can walk freely on the surface.
  if (bot.entity?.position) {
    const p = bot.entity.position;
    const isEnclosed = ['+x', '-x', '+z', '-z'].every(dir => {
      const dx = dir === '+x' ? 1 : dir === '-x' ? -1 : 0;
      const dz = dir === '+z' ? 1 : dir === '-z' ? -1 : 0;
      const bHead = bot.blockAt ? bot.blockAt(p.offset(dx, 1, dz)) : null;
      return bHead && bHead.boundingBox === 'block';
    });
    if (isEnclosed) {
      log('Detected player enclosed in structure. Clearing exit path...');
      const dirs = [
        { dx: 0, dz: -1 },
        { dx: 0, dz: 1 },
        { dx: 1, dz: 0 },
        { dx: -1, dz: 0 },
      ];
      let exitDir = null;
      for (const d of dirs) {
        const outsideHead = bot.blockAt(p.offset(d.dx * 2, 1, d.dz * 2));
        const outsideFeet = bot.blockAt(p.offset(d.dx * 2, 0, d.dz * 2));
        if ((!outsideHead || outsideHead.boundingBox === 'empty') && (!outsideFeet || outsideFeet.boundingBox === 'empty')) {
          exitDir = d;
          break;
        }
      }
      if (!exitDir) exitDir = dirs[0];
      const wallHead = bot.blockAt(p.offset(exitDir.dx, 1, exitDir.dz));
      const wallFeet = bot.blockAt(p.offset(exitDir.dx, 0, exitDir.dz));
      if (wallHead && wallHead.name !== 'air') {
        try { await bot.dig(wallHead); } catch {}
      }
      if (wallFeet && wallFeet.name !== 'air') {
        try { await bot.dig(wallFeet); } catch {}
      }
      bot.lookAt(p.offset(exitDir.dx * 5, 0, exitDir.dz * 5));
      bot.setControlState('forward', true);
      await wait(1200);
      bot.setControlState('forward', false);
    }
  }

  log('Discarding any existing inventory items naturally...');
  for (let attempt = 0; attempt < 3; attempt++) {
    const items = bot.inventory.items();
    if (items.length === 0) break;
    const dropPos = bot.entity.position.clone();
    for (const item of items) {
      try { await bot.tossStack(item); } catch {}
    }
    // Navigate away from drop point using GoalInvert so player does not vacuum back discarded items
    try {
      const movements = new Movements(bot);
      movements.canDig = false;
      movements.scafoldingBlocks = [];
      movements.allow1by1towers = false;
      bot.pathfinder.setMovements(movements);
      const fleeGoal = new goals.GoalInvert(new goals.GoalNear(dropPos.x, dropPos.y, dropPos.z, 5.0));
      let timer;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { bot.pathfinder.stop(); } catch {}
          reject(new Error('Navigation timed out'));
        }, 6000);
      });
      await Promise.race([
        bot.pathfinder.goto(fleeGoal),
        timeoutPromise,
      ]).finally(() => clearTimeout(timer));
    } catch (e) {
      log(`Preflight step-away notice: ${e.message}`);
    }
    // Wait for pickup delay to completely expire (> 40 ticks = 2000ms)
    await wait(2500);
  }
  await wait(500);

  // Inspect inventory to prove clean empty state
  const startingInventory = bot.inventory.items().map(i => ({ name: i.name, count: i.count }));
  log(`Starting Inventory snapshot: ${JSON.stringify(startingInventory)} (must be [])`);

  // Scan natural environment
  const startPos = bot.entity.position;
  const startTod = bot.time.timeOfDay;
  const startAge = bot.time.age;
  const biome = bot.blockAt(startPos)?.biome?.name || 'plains';

  const nearbyEntities = Object.values(bot.entities)
    .filter(e => e && e !== bot.entity && e.position && bot.entity.position.distanceTo(e.position) <= 32)
    .map(e => ({ name: e.name || e.type, distance: Math.round(bot.entity.position.distanceTo(e.position) * 10) / 10 }));

  const nearbyResources = [];
  const checkedBlocks = new Set();
  for (let dx = -10; dx <= 10; dx += 2) {
    for (let dz = -10; dz <= 10; dz += 2) {
      for (let dy = -2; dy <= 4; dy++) {
        const b = bot.blockAt(startPos.offset(dx, dy, dz));
        if (b && b.name !== 'air' && b.name !== 'cave_air' && !checkedBlocks.has(b.name)) {
          checkedBlocks.add(b.name);
          nearbyResources.push(b.name);
        }
      }
    }
  }

  const metadata = {
    runId,
    sourceCommit: gitCommit,
    // Stage 5 v2.0 (M3): dirty-tree state alongside the commit, see above.
    gitDescribe,
    worldIdentity: bot.game?.dimension || 'overworld',
    seed: null,
    minecraftVersion: bot.version || '26.1',
    mineflayerVersion: require('mineflayer/package.json').version,
    nodeVersion: process.version,
    server: `${config.host || 'localhost'}:${config.port || 25565}`,
    worldAge: startAge,
    timeOfDay: startTod,
    biome,
    weather: 'clear',
    difficulty: 'normal',
    position: {
      x: Math.round(startPos.x * 10) / 10,
      y: Math.round(startPos.y * 10) / 10,
      z: Math.round(startPos.z * 10) / 10,
    },
    health: bot.health,
    food: bot.food,
    saturation: bot.foodSaturation,
    inventorySnapshot: startingInventory,
    nearbyEntities,
    nearbyResources,
    preflightResults,
  };

  // -------------------------------------------------------------------------
  // Run Boundary: natural_run_started
  // -------------------------------------------------------------------------
  runStarted = true; // HARD LOCK: ZERO HARNESS COMMANDS ALLOWED PAST THIS POINT

  telemetry.emit({
    event: 'natural_run_started',
    timestamp: new Date().toISOString(),
    startAge,
    startTimeOfDay: startTod,
    runId,
    sourceCommit: gitCommit,
    gitDescribe,
    metadata,
  });

  log('========================================================================');
  log(`🌟 BOUNDARY DEMARCATION: natural_run_started at worldAge=${startAge}, timeOfDay=${startTod}`);
  log('Zero harness commands, zero production commands, zero injections enforced henceforth.');
  log('========================================================================');

  // Tracking state
  let totalAdvancingTicks = 0;
  let lastAge = bot.time.age;
  let lastTod = bot.time.timeOfDay;
  let lastWallTime = Date.now();
  let timeInconsistency = null;
  let enclosureBreached = false;
  let nightEnclosureAuditsPassed = 0;
  let nightEatingVerified = false;
  let dawnExitVerified = false;
  let progressionResumedVerified = false;
  // Stage 5 v2.0 (L6) — this was `maxHungerDrop`, initialised once and
  // never updated, so Critical Starvation Avoidance always passed and
  // its detail always claimed "Lowest hunger was 20/20" regardless of
  // the run. It is now the true minimum, sampled in the main loop and
  // from telemetry food fields (gate becomes correct/stricter, not
  // looser). Renamed to say what it holds.
  let lowestHunger = bot.food ?? 20;
  let minHealthDrop = bot.health ?? 20;
  let playerDiedDuringRun = false;
  let woodenPickaxeCrafted = false;
  let stonePickaxeCrafted = false;
  let woodenPickaxeBeforeStone = false;
  // Stage 5 v2.0 (H1): post-boundary events that lifecycleFailureForEvent
  // flags, fed to evaluateLifecycle at gate time (plus final status).
  // Only flagged events are retained; routine telemetry is not buffered.
  const lifecycleEvents = [];
  const actionsSummary = { totalAttempted: 0, succeeded: 0, failed: 0, actions: {}, failures: {} };
  const milestonesRecorded = [];

  bot.on('death', () => {
    if (runStarted) {
      playerDiedDuringRun = true;
      console.error('🚨 VIOLATION: Player died during autonomous execution!');
    }
  });

  bot.on('blockUpdate', (oldB, newB) => {
    if (!runStarted) return;
    const bp = loadBlueprint();
    if (!bp || !bp.center) return;
    if (survivalController.shelterSafetyClaim && survivalController.currentGoal === 'wait_out_night') {
      const pos = newB?.position || oldB?.position;
      if (pos && isShelterCoord(pos, bp.center)) {
        if (Array.isArray(bp.exitCoordinates) && bp.exitCoordinates.some(c => c.x === Math.floor(pos.x) && c.y === Math.floor(pos.y) && c.z === Math.floor(pos.z))) {
          return;
        }
        if (!newB || newB.boundingBox !== 'block') {
          enclosureBreached = true;
          console.error(`🚨 BREACH DETECTED: Shelter block at (${pos.x}, ${pos.y}, ${pos.z}) broken!`);
        }
      }
    }
  });

  function isShelterCoord(pos, center) {
    const cx = center.x, cy = center.y, cz = center.z;
    const px = Math.floor(pos.x), py = Math.floor(pos.y), pz = Math.floor(pos.z);
    if (px >= cx - 1 && px <= cx + 1 && pz >= cz - 1 && pz <= cz + 1 && py >= cy - 1 && py <= cy + 2) {
      if (px === cx && pz === cz && (py === cy || py === cy + 1)) return false;
      return true;
    }
    return false;
  }

  bot.on('time', () => {
    if (!runStarted) return;
    const currentAge = bot.time.age;
    const currentTod = bot.time.timeOfDay;
    const deltaAge = currentAge - lastAge;

    if (deltaAge < 0) {
      timeInconsistency = `Non-monotonic world age: ${currentAge} < ${lastAge}`;
    }

    const deltaTimeOfDay = (currentTod - lastTod + 24000) % 24000;
    if (Math.abs(deltaTimeOfDay - deltaAge) > 80 && deltaAge > 0) {
      timeInconsistency = `Unexplained time jump: deltaAge=${deltaAge}, deltaTimeOfDay=${deltaTimeOfDay}`;
    }

    if (deltaAge > 0) {
      totalAdvancingTicks += deltaAge;
      lastAge = currentAge;
      lastTod = currentTod;
      lastWallTime = Date.now();
    }
  });

  // Telemetry listener for milestones & causal derivation
  const origEmit = telemetry.emit.bind(telemetry);
  telemetry.emit = (evt) => {
    origEmit(evt);

    if (evt.health !== undefined && evt.health < minHealthDrop) {
      minHealthDrop = evt.health;
    }
    // Stage 5 v2.0 (L6): track the true hunger minimum (see lowestHunger).
    if (typeof evt.food === 'number' && evt.food < lowestHunger) {
      lowestHunger = evt.food;
    }
    // Stage 5 v2.0 (H1): collect lifecycle-failing events via the shared
    // matcher. The old inline checks matched controller_preemption +
    // budget_exceeded, which the controller never emits (it emits
    // controller_stop), and never checked error events at all.
    if (lifecycleFailureForEvent(evt)) {
      lifecycleEvents.push(evt);
    }

    if (evt.event === 'action_start') {
      actionsSummary.totalAttempted++;
      actionsSummary.actions[evt.action] = (actionsSummary.actions[evt.action] || 0) + 1;
    }

    if (evt.event === 'action_end') {
      if (evt.outcome === 'success') {
        actionsSummary.succeeded++;
      } else {
        actionsSummary.failed++;
        const failKey = `${evt.action}:${evt.reason || evt.outcome}`;
        actionsSummary.failures[failKey] = (actionsSummary.failures[failKey] || 0) + 1;
      }

      if (evt.action === 'craft' && evt.outcome === 'success') {
        const itemName = evt.item || evt.details?.item;
        if (itemName === 'wooden_pickaxe') woodenPickaxeCrafted = true;
        if (itemName === 'stone_pickaxe') {
          stonePickaxeCrafted = true;
          if (woodenPickaxeCrafted) woodenPickaxeBeforeStone = true;
        }
      }
    }

    if (evt.event === 'milestone_achieved') {
      const currentAge = evt.worldAge || bot.time.age;
      const currentTod = evt.timeOfDay !== undefined ? evt.timeOfDay : bot.time.timeOfDay;
      const worldAgeDelta = currentAge - startAge;
      const expectedModularTimeOfDay = (startTod + worldAgeDelta) % 24000;
      const drift = Math.abs(currentTod - expectedModularTimeOfDay);

      const record = {
        milestone: evt.milestone,
        timestamp: evt.timestamp || new Date().toISOString(),
        worldAge: currentAge,
        timeOfDay: currentTod,
        worldAgeDelta,
        expectedModularTimeOfDay,
        drift,
        position: evt.position || (bot.entity?.position ? {
          x: Math.round(bot.entity.position.x * 10) / 10,
          y: Math.round(bot.entity.position.y * 10) / 10,
          z: Math.round(bot.entity.position.z * 10) / 10,
        } : null),
        vitals: {
          health: evt.health ?? bot.health,
          food: evt.food ?? bot.food,
          saturation: evt.saturation ?? bot.foodSaturation,
        },
        currentGoal: evt.currentGoal || survivalController.currentGoal,
        goalStackDepth: evt.goalStackDepth ?? (survivalController.goalStack ? survivalController.goalStack.length : 0),
      };

      milestonesRecorded.push(record);
      log(`🎯 MILESTONE: [${record.milestone}] worldAge=${record.worldAge}, TOD=${record.timeOfDay}, delta=${record.worldAgeDelta}, drift=${record.drift}, Goal=${record.currentGoal}, StackDepth=${record.goalStackDepth}`);
    }

    if (evt.event === 'action_end' && evt.action === 'eat' && evt.outcome === 'success') {
      if (survivalController.currentGoal === 'wait_out_night' || survivalController.shelterSafetyClaim) {
        nightEatingVerified = true;
        log(`Night eating verified: item=${evt.item}, food=${evt.food}`);
      }
    }

    // Progression resumption must occur after dawn exit
    if (evt.event === 'controller_goal_resumed' && (evt.goal === AGENT_CONFIG.primaryGoal || evt.goal === 'wooden_pickaxe')) {
      if (dawnExitVerified || survivalController.milestones.dawnExitCompleted) {
        progressionResumedVerified = true;
        log(`Progression causally resumed post-shelter: goal=${evt.goal}`);
      }
    }

    if (evt.event === 'controller_intent' && (evt.action === 'gather' || evt.action === 'navigate' || evt.action === 'craft') &&
        (survivalController.currentGoal === AGENT_CONFIG.primaryGoal || survivalController.currentGoal === 'wooden_pickaxe')) {
      if (dawnExitVerified || survivalController.milestones.dawnExitCompleted) {
        progressionResumedVerified = true;
        log(`Progression action dispatched post-shelter: action=${evt.action}, goal=${survivalController.currentGoal}`);
      }
    }
  };

  // Launch SurvivalController (Stage 5 v2.0 M5: goal from AGENT_CONFIG)
  log(`Launching SurvivalController with primary goal: "${AGENT_CONFIG.primaryGoal}"...`);
  await survivalController.start(AGENT_CONFIG.primaryGoal);

  const TARGET_TICKS = 24000;
  const loopStartTime = Date.now();
  let lastProgressLog = Date.now();
  let shelterEnclosedBeforeDusk = false;
  let deathWaitSince = null;

  while (totalAdvancingTicks < TARGET_TICKS) {
    await wait(500);

    const now = Date.now();
    const tod = bot.time.timeOfDay;
    const food = bot.food ?? 20;
    const hp = bot.health ?? 20;

    if (hp < minHealthDrop) minHealthDrop = hp;
    // Stage 5 v2.0 (L6): sample the true hunger minimum (see lowestHunger).
    if (food < lowestHunger) lowestHunger = food;
    if (survivalController.milestones.woodenPickaxeAchieved && survivalController.milestones.stonePickaxeAchieved) {
      woodenPickaxeBeforeStone = true;
    }

    // Stage 5 v1.1 — death recovery: a death no longer ends the run.
    // The controller resumes on respawn, so the run continues to 24,000
    // ticks and the other gates are still evaluated diagnostically. This
    // does NOT change any gate: playerDiedDuringRun is sticky (never
    // reset on respawn), so the Zero Player Deaths gate still fails, and
    // min health is already 0. Give up only if no respawn comes in 60 s.
    if (hp <= 0 || bot.isDead) {
      if (!deathWaitSince) {
        deathWaitSince = Date.now();
        console.error(`❌ Player died during run (hp=${hp}) — waiting for respawn...`);
      }
      if (Date.now() - deathWaitSince > 60000) {
        console.error('❌ Player died and did not respawn within 60 s');
        break;
      }
    } else {
      deathWaitSince = null;
    }

    // While dead, ticks may not advance on the client — skip the stall
    // break until the bot is alive again (the 60 s death timeout above
    // is the bound while dead).
    if (!bot.isDead && now - lastWallTime > 20000) {
      console.error('❌ Time stalled for > 20 seconds');
      break;
    }

    if (timeInconsistency) {
      console.error(`❌ Inconsistency detected: ${timeInconsistency}`);
      break;
    }

    // Stage 5 v2.0 (L5): pin the safety-claim observation to before the
    // FIRST dusk, not merely tod < deadline — next morning's tod is also
    // < 12000, so the old check could credit a shelter first sealed (or
    // re-sealed after a death) on day two.
    if (!shelterEnclosedBeforeDusk && survivalController.shelterSafetyClaim &&
        tod < SHELTER_DEADLINE &&
        bot.time.age < firstDuskBoundaryAge(startAge, startTod)) {
      shelterEnclosedBeforeDusk = true;
      log(`✅ Shelter sealed at timeOfDay ${tod} (< ${SHELTER_DEADLINE}, before first dusk)`);
    }

    if (!bot.isDead && (survivalController.currentGoal === 'wait_out_night' || survivalController.shelterSafetyClaim)) {
      const bp = loadBlueprint();
      if (bp && bp.center) {
        const audit = auditEnclosure(bot, bp);
        if (audit.enclosed) {
          nightEnclosureAuditsPassed++;
        } else {
          enclosureBreached = true;
          console.error(`🚨 Shelter breached: missing=${audit.missingCoordinates.length}`);
        }
      }
    }

    if (survivalController.milestones.dawnExitCompleted) {
      dawnExitVerified = true;
    }

    if (now - lastProgressLog >= 10000) {
      lastProgressLog = now;
      const pct = Math.min(100, Math.round((totalAdvancingTicks / TARGET_TICKS) * 100));
      const elapsedSec = Math.round((now - loopStartTime) / 1000);
      log(`Progress: ${totalAdvancingTicks}/${TARGET_TICKS} ticks (${pct}%) | TOD: ${tod} | HP: ${hp} | Food: ${food} | Goal: ${survivalController.currentGoal} | WallTime: ${elapsedSec}s`);
    }

    if (dawnExitVerified && progressionResumedVerified && totalAdvancingTicks >= TARGET_TICKS) {
      log('Full 24,000 continuous ticks and all lifecycle stages completed!');
      break;
    }
  }

  // -------------------------------------------------------------------------
  // Causal Gate Derivation from Post-Boundary Telemetry
  // -------------------------------------------------------------------------
  console.log('\n========================================================================');
  console.log('📋 STAGE 4 VERIFICATION RESULTS');
  console.log('========================================================================\n');

  const buildingReserveMilestone = milestonesRecorded.find(m => m.milestone === 'building_reserve_acquired');
  const shelterEnclosedMilestone = milestonesRecorded.find(m => m.milestone === 'shelter_enclosed');
  const nightSurvivedMilestone = milestonesRecorded.find(m => m.milestone === 'night_survived');
  const dawnExitMilestone = milestonesRecorded.find(m => m.milestone === 'dawn_exit_completed');

  // Stage 5 v2.0 (H1/L5/L6): gate pass conditions and detail strings
  // are derived by the pure, unit-tested buildGates() above. The harness
  // only supplies measured facts; it no longer hand-rolls conditions
  // (which missed budget_exceeded, allowed next-morning milestones, and
  // printed success-claim details on failed gates).
  const preflightClean = preflightResults.command_attempted.every(
    c => !c.command.includes('/summon') && !c.command.includes('/give') && !c.command.includes('/tp')
  );
  const finalHealth = bot.health ?? 20;
  const gates = buildGates({
    startAge,
    startTimeOfDay: startTod,
    shelterDeadline: SHELTER_DEADLINE,
    productionSlashCommands,
    harnessSlashCommandsPostBoundary,
    preflightClean,
    playerDiedDuringRun,
    botDead: Boolean(bot.isDead),
    finalHealth,
    minHealth: minHealthDrop,
    minAcceptanceHealth: HEALTH_THRESHOLDS.MIN_ACCEPTANCE_HEALTH,
    minFinalHealth: HEALTH_THRESHOLDS.MIN_FINAL_HEALTH,
    totalAdvancingTicks,
    targetTicks: TARGET_TICKS,
    timeInconsistency,
    toolProgressionPassed: Boolean(woodenPickaxeBeforeStone),
    buildingReserveMilestone,
    shelterEnclosedMilestone,
    shelterEnclosedBeforeDusk,
    controllerShelterEnclosed: Boolean(survivalController.milestones.shelterEnclosed),
    enclosureBreached,
    controllerBreachDetected: Boolean(survivalController.breachDetected),
    nightEnclosureAuditsPassed,
    nightSurvivedMilestone,
    lowestHunger,
    dawnExitMilestone,
    dawnExitVerified: Boolean(dawnExitVerified || survivalController.milestones.dawnExitCompleted),
    progressionResumedVerified,
    lifecycleEvents,
    finalControllerStatus: survivalController.status,
  });

  let passedGates = 0;
  for (const g of gates) {
    if (g.passed) {
      console.log(`✅ [PASS] ${g.gate}: ${g.detail}`);
      passedGates++;
    } else {
      console.error(`❌ [FAIL] ${g.gate}: ${g.detail}`);
    }
  }

  const allPassed = passedGates === gates.length;
  const finalSummary = {
    runId,
    sourceCommit: gitCommit,
    // Stage 5 v2.0 (M3): `git describe --dirty --always` at run start,
    // so a dirty-tree run cannot masquerade as clean HEAD evidence.
    gitDescribe,
    verdict: allPassed ? 'STAGE_4_ACCEPTED' : 'STAGE_4_FAILED',
    passedGates,
    totalGates: gates.length,
    totalAdvancingTicks,
    durationSeconds: Math.round((Date.now() - loopStartTime) / 1000),
    finalVitals: { health: finalHealth, food: bot.food, saturation: bot.foodSaturation },
    finalInventory: bot.inventory.items().map(i => ({ name: i.name, count: i.count })),
    milestones: milestonesRecorded,
    controllerMilestones: survivalController.milestones,
    gates,
    metadata,
  };

  // Close telemetry stream
  try {
    await telemetry.close();
  } catch (err) {
    console.error('Warning: Error closing telemetry stream:', err.message);
  }

  // 1. Write metadata, milestones, actions_summary, damage_timeline, config_fingerprint
  const configFingerprint = {
    schemaVersion: 1,
    runId,
    timestamp: new Date().toISOString(),
    host: config.host || 'localhost',
    port: config.port,
    version: config.version || '1.21',
    options: survivalController.options,
    sha256: crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex'),
  };
  fs.writeFileSync(path.join(runArtifactsDir, 'config_fingerprint.json'), JSON.stringify(configFingerprint, null, 2), 'utf8');
  fs.writeFileSync(path.join(runArtifactsDir, 'milestones.json'), JSON.stringify(milestonesRecorded, null, 2), 'utf8');
  fs.writeFileSync(path.join(runArtifactsDir, 'damage_timeline.json'), JSON.stringify(survivalController.damageTimeline || [], null, 2), 'utf8');
  fs.writeFileSync(path.join(runArtifactsDir, 'actions_summary.json'), JSON.stringify(actionsSummary, null, 2), 'utf8');
  fs.writeFileSync(path.join(runArtifactsDir, 'metadata.json'), JSON.stringify(metadata, null, 2), 'utf8');
  fs.writeFileSync(path.join(runArtifactsDir, 'result.json'), JSON.stringify(finalSummary, null, 2), 'utf8');

  // 2. Compress telemetry JSONL and transcript TXT
  const rawTelemetryPath = telemetry.getFilePath();
  if (fs.existsSync(rawTelemetryPath)) {
    const rawTelemetry = fs.readFileSync(rawTelemetryPath);
    fs.writeFileSync(path.join(runArtifactsDir, 'telemetry.jsonl.gz'), zlib.gzipSync(rawTelemetry));
  }
  const rawTranscript = Buffer.from(transcript.join(''), 'utf8');
  fs.writeFileSync(path.join(runArtifactsDir, 'transcript.txt.gz'), zlib.gzipSync(rawTranscript));

  // 3. Compute SHA-256 for all retained evidence files and generate manifest.json
  const retainedFiles = [
    'result.json',
    'metadata.json',
    'config_fingerprint.json',
    'milestones.json',
    'damage_timeline.json',
    'actions_summary.json',
    'telemetry.jsonl.gz',
    'transcript.txt.gz',
  ];
  const fileHashes = {};
  for (const fileName of retainedFiles) {
    const filePath = path.join(runArtifactsDir, fileName);
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath);
      fileHashes[fileName] = {
        sizeBytes: content.length,
        sha256: crypto.createHash('sha256').update(content).digest('hex'),
      };
    }
  }

  const manifest = {
    schemaVersion: 1,
    runId,
    sourceCommit: gitCommit,
    gitDescribe,
    timestamp: new Date().toISOString(),
    verdict: finalSummary.verdict,
    passedGates,
    totalGates: gates.length,
    files: fileHashes,
  };
  fs.writeFileSync(path.join(runArtifactsDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  // 4. Update root stage4_live_results.json with platform-independent forward slash path.
  // IMPORTANT: result.json (the artifact file hashed above) must never be written again —
  // evidencePath and manifest are added only to the in-memory copy written to the root file.
  const rootResultsCopy = Object.assign({}, finalSummary, {
    evidencePath: path.relative(process.cwd(), runArtifactsDir).replace(/\\/g, '/'),
    manifest,
  });
  const rootResultsPath = path.join(process.cwd(), 'stage4_live_results.json');
  fs.writeFileSync(rootResultsPath, JSON.stringify(rootResultsCopy, null, 2), 'utf8');

  // 5. Post-packaging integrity check: re-hash result.json to confirm it was never modified
  //    after the manifest hash was recorded.
  {
    const artifactResultPath = path.join(runArtifactsDir, 'result.json');
    const verifyContent = fs.readFileSync(artifactResultPath);
    const verifyHash = crypto.createHash('sha256').update(verifyContent).digest('hex');
    const manifestHash = fileHashes['result.json']?.sha256;
    if (verifyHash !== manifestHash) {
      log('INTEGRITY FAILURE: result.json sha256 mismatch — file was modified after hashing!');
      log(`  Expected (manifest): ${manifestHash}`);
      log(`  Actual   (file):     ${verifyHash}`);
      // Do not exit here — verdict is already finalised; surface the error in logs.
    } else {
      log('Integrity check passed: result.json sha256 matches manifest.');
    }
  }

  log(`Immutable evidence written to: ${runArtifactsDir}`);
  log(`Updated root results: ${rootResultsPath}`);

  console.log('\n========================================================================');
  console.log(`🏁 VERDICT: ${finalSummary.verdict} (${passedGates}/${gates.length} Gates Passed)`);
  console.log('========================================================================\n');

  await survivalController.stop('verification_completed');
  bot.quit();
  process.exit(allPassed ? 0 : 1);
}

// Stage 5 v2.0 — guard the entry point so requiring this file in unit
// tests (test/v2_0_harness.test.js) only loads the pure gate functions
// and never launches the harness against a server.
if (require.main === module) {
  runStage4Verification().catch((err) => {
    console.error('Fatal error in Stage 4 test runner:', err);
    process.exit(1);
  });
}

module.exports = {
  TERMINAL_LIFECYCLE_STATUSES,
  lifecycleFailureForEvent,
  evaluateLifecycle,
  firstDuskBoundaryAge,
  milestoneBeforeFirstDusk,
  buildGates,
};
