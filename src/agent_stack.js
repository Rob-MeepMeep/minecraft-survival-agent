'use strict';

const { createAgent } = require('./connection');
const { ActionManager } = require('./actions/manager');
const { createNavigator } = require('./actions/navigate');
const { createGatherer } = require('./actions/gather');
const { createCrafter } = require('./actions/craft');
const { createEquipper } = require('./actions/equip');
const { createEater } = require('./actions/eat');
const { createPlacer } = require('./actions/place');
const { createAttacker } = require('./actions/attack');
const { FailureTracker } = require('./controller/failure_tracker');
const { SurvivalController } = require('./controller/survival_controller');

/**
 * Builds one complete bot stack: agent + ActionManager + primitives +
 * SurvivalController, all wired to the same bot instance.
 *
 * Stage 5 v1.1 (auto-reconnect): the wiring that used to be duplicated in
 * src/main.js and scripts/stress-recovery.js lives here once, so a
 * disconnect can rebuild the whole stack from one place. There is no
 * rebind API anywhere in the codebase — every primitive closes over the
 * bot object it was built with — so reconnecting means building a fresh
 * stack, not reusing the old one.
 *
 * The same failureTracker and telemetry instances may be shared across
 * rebuilds: the per-run action budget then survives a reconnect instead
 * of silently resetting, and the run's telemetry stays in one stream.
 *
 * @param {object} params
 * @param {object} params.config - Frozen config from config.js.
 * @param {object} params.telemetry - Telemetry instance from telemetry.js.
 * @param {FailureTracker} [params.failureTracker] - Shared across rebuilds.
 * @param {object} [params.controllerOptions] - SurvivalController options.
 * @returns {{ agent: object, bot: object, actionManager: object,
 *   navigator: object, gatherer: object, crafter: object, equipper: object,
 *   eater: object, placer: object, attacker: object,
 *   failureTracker: FailureTracker, controller: SurvivalController,
 *   destroy: () => void }}
 */
function buildAgentStack({
  config,
  telemetry,
  failureTracker = new FailureTracker(),
  controllerOptions = {},
}) {
  const agent = createAgent(config, telemetry);
  const { bot } = agent;

  const actionManager = new ActionManager({
    bot,
    getState: () => ({ active: agent.active, ready: agent.ready, sessionId: agent.sessionId }),
    telemetry,
  });
  const navigator = createNavigator(bot, actionManager);
  const gatherer = createGatherer(bot, actionManager);
  const crafter = createCrafter(bot, actionManager);
  const equipper = createEquipper(bot, actionManager);
  const eater = createEater(bot, actionManager);
  const placer = createPlacer(bot, actionManager);
  const attacker = createAttacker(bot, actionManager);

  const controller = new SurvivalController({
    bot,
    actionManager,
    primitives: { navigator, gatherer, crafter, equipper, eater, placer, attacker },
    telemetry,
    failureTracker,
    options: controllerOptions,
  });

  return {
    agent,
    bot,
    actionManager,
    navigator,
    gatherer,
    crafter,
    equipper,
    eater,
    placer,
    attacker,
    failureTracker,
    controller,
    /** Stops the controller, detaches its bot listeners and quits the bot. */
    destroy() {
      try { controller.destroy(); } catch { /* already dead */ }
      try { agent.shutdown(); } catch { /* already down */ }
    },
  };
}

module.exports = { buildAgentStack };
