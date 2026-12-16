'use strict';

// Stage 5 v2.0 (M4) — test blueprint isolation.
//
// WHY: only a handful of test files set SHELTER_BLUEPRINT_PATH
// themselves; the rest built a SurvivalController (or called the
// shelter helpers) with the variable unset, so saveBlueprint /
// loadBlueprint / clearBlueprint fell back to the real
// ./.shelter_blueprint.json in the working directory. `node --test`
// runs test files in parallel processes, so those files read and
// wrote one shared file and interfered with each other — and when
// the suite was run from the bot's own folder, a test could mark a
// live shelter blueprint abandoned or delete it outright.
//
// This file is loaded via `--require ./test/setup.js` (see the
// `test` script in package.json), so it runs before any test file
// loads src modules. It points SHELTER_BLUEPRINT_PATH at a
// per-process temporary directory: every parallel test process gets
// its own blueprint file, and none of them touches the real one.
//
// Compatibility: shelter.js reads the variable dynamically on every
// save/load/clear (getBlueprintFile), so test files that set
// SHELTER_BLUEPRINT_PATH themselves after this setup still override
// it for their own process, exactly as before. A value already set
// in the environment is likewise respected, so a deliberate
// override for a single run keeps working. Tests that temporarily
// set their own path must restore the previous value afterwards
// (not delete the variable), or later tests in the same file fall
// back to the real blueprint again.

const fs = require('fs');
const os = require('os');
const path = require('path');

if (!process.env.SHELTER_BLUEPRINT_PATH) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-agent-test-'));
  process.env.SHELTER_BLUEPRINT_PATH = path.join(tmpDir, '.shelter_blueprint.json');

  // Best-effort tidy-up so repeated suite runs do not litter the
  // system temporary directory. Synchronous, as 'exit' handlers
  // cannot do asynchronous work; failures are ignored because the
  // operating system reaps the temporary directory eventually.
  process.on('exit', () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore: leftover temporary files are harmless.
    }
  });
}

module.exports = { blueprintPath: process.env.SHELTER_BLUEPRINT_PATH };
