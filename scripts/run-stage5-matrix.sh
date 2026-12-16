#!/bin/bash
# Stage 5 matrix runner: for each verified seed (from runs/seeds.json),
# regenerate the world, run the UNMODIFIED Stage 4 harness, collect evidence.
# Usage: run-matrix.sh   (reads seeds from runs/seeds.json)
# Exits 0 only if the whole matrix completed (individual run failures are
# recorded in stage5_matrix.json, not hidden).
set -u
BASE="$HOME/workspace/minecraft-survival-agent"
SERVER_DIR="$BASE/server"
REPO="$BASE/repo"
RUNS="$BASE/runs"
JAVA="$BASE/tools/jdk-21.0.13.1+2/bin/java"
# Stage 5 v1.1: matrix file and run-output base are overridable so v1.1
# results never overwrite v1 (defaults keep the v1 behaviour).
MATRIX="${MATRIX_FILE:-$RUNS/stage5_matrix.json}"
RUN_BASE="${RUN_BASE:-$RUNS}"

# Stage 5 v1.1 harness gate: fail fast if any script has a syntax error.
# v1 shipped a broken harness (line-1009 unterminated regex) that aborted
# the first matrix attempt with no bot run at all.
echo "Pre-flight: node --check over all scripts (npm run check)"
if ! (cd "$REPO" && npm run check > "$RUN_BASE/check-v11.log" 2>&1); then
  echo "PRE-FLIGHT FAILED: a script does not parse — see $RUN_BASE/check-v11.log"
  cat "$RUN_BASE/check-v11.log"
  exit 1
fi
echo "Pre-flight passed."

ORDER="plains forest desert savanna mountainous"
N=0
for BIOME in $ORDER; do N=$((N+1)); N=$((N)); done

# Stage 5 v2.0 (L8) — scope server shutdown to the process THIS script
# started. The old stop_server ran pkill -f "[s]erver.jar", killing every
# Minecraft server on the machine (including a human's own server or a
# parallel run). Now the launch records its PID in a pidfile inside the
# server dir, and stop_server kills only that PID, and only after
# verifying via /proc that the PID is still a server.jar process whose
# working directory is this server dir — so a stale pidfile whose PID
# was recycled by an unrelated process can never kill that process.
# Trade-off: a server started outside these scripts is no longer cleaned
# up for you; that is deliberate, it is not ours to kill.
SERVER_PID_FILE="$SERVER_DIR/server.pid"

server_pid_is_ours() {
  local pid="$1"
  [ -n "$pid" ] || return 1
  [ -r "/proc/$pid/cmdline" ] || return 1
  tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q "server\.jar" || return 1
  local cwd
  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null) || return 1
  [ "$cwd" = "$SERVER_DIR" ] && return 0
  # $SERVER_DIR may contain a symlinked component; /proc cwd is physical.
  [ "$cwd" = "$(cd "$SERVER_DIR" 2>/dev/null && pwd -P)" ]
}

stop_server() {
  local pid=""
  if [ -f "$SERVER_PID_FILE" ]; then
    pid=$(cat "$SERVER_PID_FILE" 2>/dev/null)
  fi
  if server_pid_is_ours "$pid"; then
    kill "$pid" 2>/dev/null
    sleep 3
    if server_pid_is_ours "$pid"; then
      kill -9 "$pid" 2>/dev/null
      sleep 1
    fi
  fi
  rm -f "$SERVER_PID_FILE"
}

start_server_for_seed() {
  local SEED="$1"
  stop_server
  rm -rf "$SERVER_DIR/world" "$SERVER_DIR/world_nether" "$SERVER_DIR/world_the_end"
  sed -i "s/^level-seed=.*/level-seed=$SEED/" "$SERVER_DIR/server.properties"
  : > "$SERVER_DIR/server.log"
  # Stage 5 v2.0 (L8): exec so $! is the java process itself (not a
  # subshell), and record it in the pidfile stop_server verifies.
  (cd "$SERVER_DIR" && exec "$JAVA" -Xms256M -Xmx768M -jar server.jar nogui > server.log 2>&1) &
  echo $! > "$SERVER_PID_FILE"
  for i in $(seq 1 60); do
    sleep 2
    if grep -q "Done (" "$SERVER_DIR/server.log" 2>/dev/null; then return 0; fi
  done
  echo "SERVER FAILED TO START for seed $SEED"
  tail -10 "$SERVER_DIR/server.log"
  return 1
}

seed_for() {
  # Stage 5 v1.1: seeds always come from the shared verified file, not
  # derived from the matrix path (that broke when MATRIX_FILE pointed at
  # runs/v1.1/stage5_matrix_v1_1.json).
  node -e "
const d=require('$RUNS/seeds.json');
console.log(d.found['$1'].seed);
"
}

# Initialise matrix file if absent
if [ ! -f "$MATRIX" ]; then
  # Stage 5 v2.0 (L8/M3): the template hard-coded a draft spec name and
  # an ancient commit, so every fresh matrix file misattributed its
  # results. Record the current spec and the actual HEAD at init time.
  MATRIX_COMMIT=$(git -C "$REPO" rev-parse --short HEAD 2>/dev/null || echo unknown)
  printf '{"schemaVersion":1,"spec":"STAGE_5_SPEC.md","commit":"%s","runs":{},"stress":{}}\n' "$MATRIX_COMMIT" > "$MATRIX"
fi

IDX=0
for BIOME in $ORDER; do
  IDX=$((IDX+1))
  SEED=$(seed_for "$BIOME")
  if [ -z "$SEED" ] || [ "$SEED" = "undefined" ]; then
    echo "S$IDX $BIOME: NO VERIFIED SEED — skipping (recorded as missing)"
    node -e "
const fs=require('fs'); const m=JSON.parse(fs.readFileSync('$MATRIX','utf8'));
m.runs['S$IDX']={biome:'$BIOME',seed:null,status:'missing_seed'}; fs.writeFileSync('$MATRIX',JSON.stringify(m,null,2));"
    continue
  fi
  echo "===== S$IDX $BIOME seed=$SEED ====="
  echo "S$IDX $BIOME seed=$SEED status=running started=$(date -u +%FT%TZ)" >> "$RUN_BASE/milestones.log"
  if ! start_server_for_seed "$SEED"; then
    node -e "
const fs=require('fs'); const m=JSON.parse(fs.readFileSync('$MATRIX','utf8'));
m.runs['S$IDX']={biome:'$BIOME',seed:'$SEED',status:'infra_server_failed'}; fs.writeFileSync('$MATRIX',JSON.stringify(m,null,2));"
    continue
  fi
  OUTDIR="$RUN_BASE/S${IDX}-${BIOME}"
  mkdir -p "$OUTDIR"
  cd "$REPO"
  # Snapshot pre-existing evidence dirs: the repo ships with old Stage 4
  # run dirs, so "newest dir" alone could grab a stale one if this run
  # produces no evidence. Only a dir created by THIS run may be collected.
  ls "$REPO/artifacts/stage4-runs" > "$OUTDIR/.evidence-before.txt" 2>/dev/null || : > "$OUTDIR/.evidence-before.txt"
  MC_HOST=localhost MC_PORT=25565 MC_USERNAME=SurvivalAgent MC_AUTH=offline MC_VERSION=1.21.11 \
    timeout 3600 node scripts/live-stage4-natural-night.js > "$OUTDIR/harness.log" 2>&1
  HARNESS_EXIT=$?
  # Newest evidence dir produced by THIS run only (not in the before-list)
  EVID=""
  for D in $(ls -dt "$REPO/artifacts/stage4-runs"/stage4-* 2>/dev/null); do
    B=$(basename "$D")
    if ! grep -qx "$B" "$OUTDIR/.evidence-before.txt"; then EVID="$D"; break; fi
  done
  if [ -n "$EVID" ] && [ -d "$EVID" ]; then
    mv "$EVID" "$OUTDIR/evidence"
  fi
  node -e "
const fs=require('fs');
const m=JSON.parse(fs.readFileSync('$MATRIX','utf8'));
let r={biome:'$BIOME',seed:'$SEED',harnessExit:$HARNESS_EXIT};
try {
  const res=JSON.parse(fs.readFileSync('$OUTDIR/evidence/result.json','utf8'));
  r.status=res.verdict==='STAGE_4_ACCEPTED'?'passed':'failed';
  r.passedGates=res.passedGates; r.totalGates=res.totalGates;
  r.totalTicks=res.totalAdvancingTicks; r.durationSeconds=res.durationSeconds;
  r.minHealth=null; r.finalHealth=res.finalVitals?res.finalVitals.health:null;
  const mh=(res.gates||[]).find(g=>g.gate==='Minimum Health Safety Margin');
  if (mh) { const mm=mh.detail.match(/Minimum health was ([0-9.]+)/); if (mm) r.minHealth=parseFloat(mm[1]); }
  r.gates=res.gates;
} catch(e) { r.status='infra_no_result'; r.error=String(e); }
m.runs['S$IDX']=r;
fs.writeFileSync('$MATRIX',JSON.stringify(m,null,2));
console.log('S$IDX result:', r.status, 'gates', r.passedGates+'/'+r.totalGates, 'harnessExit', $HARNESS_EXIT);
"
  echo "S$IDX $BIOME seed=$SEED status=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$MATRIX','utf8')).runs['S$IDX'].status)") finished=$(date -u +%FT%TZ)" >> "$RUN_BASE/milestones.log"
  stop_server
done

echo "===== MATRIX COMPLETE ====="
cat "$MATRIX" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const m=JSON.parse(s);for(const k of Object.keys(m.runs)){const r=m.runs[k];console.log(k,r.biome,'seed='+r.seed,r.status,(r.passedGates!==undefined?r.passedGates+'/'+r.totalGates:''));}})"
