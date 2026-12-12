#!/bin/bash
# probe-candidates.sh — verify published candidate seeds on our 1.21.11 server.
# Usage: probe-candidates.sh <target-biome> <seed1> <seed2> ...
# Stops as soon as the target biome is verified (first verified seed wins).
# Results recorded in runs/seeds.json via record-seed.js (seeds kept as strings).
set -u
TARGET="$1"; shift
SERVER_DIR="$HOME/workspace/minecraft-survival-agent/server"
REPO="$HOME/workspace/minecraft-survival-agent/repo"
OUT="$HOME/workspace/minecraft-survival-agent/runs/seeds.json"
JAVA="$HOME/workspace/minecraft-survival-agent/tools/jdk-21.0.13.1+2/bin/java"

is_found() {
  node -e "
const fs=require('fs');
let d={found:{}}; try { d=JSON.parse(fs.readFileSync('$OUT','utf8')); } catch {}
console.log(d.found && d.found['$TARGET'] ? 'yes' : 'no');
"
}

stop_server() {
  pkill -f "server[.]jar" 2>/dev/null
  sleep 3
  pkill -9 -f "server[.]jar" 2>/dev/null
  sleep 1
}

for SEED in "$@"; do
  if [ "$(is_found)" = "yes" ]; then echo "$TARGET ALREADY FOUND"; break; fi
  echo "=== candidate $SEED for $TARGET ==="
  stop_server
  rm -rf "$SERVER_DIR/world" "$SERVER_DIR/world_nether" "$SERVER_DIR/world_the_end"
  sed -i "s/^level-seed=.*/level-seed=$SEED/" "$SERVER_DIR/server.properties"
  : > "$SERVER_DIR/server.log"
  (cd "$SERVER_DIR" && "$JAVA" -Xms256M -Xmx768M -jar server.jar nogui > server.log 2>&1 &)
  UP=0
  for i in $(seq 1 60); do
    sleep 2
    if grep -q "Done (" "$SERVER_DIR/server.log" 2>/dev/null; then UP=1; break; fi
  done
  if [ "$UP" -ne 1 ]; then echo "seed $SEED: server failed to start"; tail -5 "$SERVER_DIR/server.log"; continue; fi
  RESULT=$(cd "$REPO" && MC_HOST=localhost MC_PORT=25565 MC_USERNAME=SurvivalAgent MC_AUTH=offline MC_VERSION=1.21.11 timeout 60 node scripts/probe-spawn.js 2>/dev/null | grep PROBE_RESULT | sed 's/^PROBE_RESULT //')
  echo "seed $SEED -> $RESULT"
  if [ -n "$RESULT" ]; then
    node "$HOME/workspace/minecraft-survival-agent/tools/record-seed.js" "$SEED" "$RESULT"
  fi
  stop_server
  if [ "$(is_found)" = "yes" ]; then echo "$TARGET FOUND with seed $SEED"; break; fi
done
echo "=== done $TARGET: found=$(is_found) ==="
