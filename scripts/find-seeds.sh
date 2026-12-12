#!/bin/bash
# Stage 5 seed hunt: for each candidate seed, regenerate the world, probe the
# spawn biome, record it. Stops when all 5 target biomes are found.
# Usage: find-seeds.sh <seed1> <seed2> ...   (results -> seeds.json)
set -u
SERVER_DIR="$HOME/workspace/minecraft-survival-agent/server"
REPO="$HOME/workspace/minecraft-survival-agent/repo"
OUT="$HOME/workspace/minecraft-survival-agent/runs/seeds.json"
JAVA="$HOME/workspace/minecraft-survival-agent/tools/jdk-21.0.13.1+2/bin/java"

declare -A TARGETS=( [plains]=1 [forest]=1 [desert]=1 [savanna]=1 )
MOUNTAIN="windswept_hills windswept_gravelly_hills meadow grove snowy_slopes jagged_peaks frozen_peaks stony_peaks"

found_count() {
  node -e "
const fs=require('fs');
let found={};
try { found=JSON.parse(fs.readFileSync('$OUT','utf8')).found || {}; } catch {}
let n=0;
for (const b of ['plains','forest','desert','savanna','mountainous']) if (found[b]) n++;
console.log(n);
" 2>/dev/null
}

stop_server() {
  pkill -f "[s]erver.jar" 2>/dev/null
  sleep 3
  pkill -9 -f "[s]erver.jar" 2>/dev/null
  sleep 1
}

for SEED in "$@"; do
  if [ "$(found_count)" -ge 5 ]; then echo "ALL 5 FOUND"; break; fi
  echo "=== seed $SEED ==="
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
    node -e "
const fs=require('fs');
const r=$RESULT;
const out='$OUT';
let data={found:{},checked:[]};
try { data=JSON.parse(fs.readFileSync(out,'utf8')); } catch {}
data.checked.push({seed:$SEED, biome:r.biome, position:r.position});
const mountain=['windswept_hills','windswept_gravelly_hills','meadow','grove','snowy_slopes','jagged_peaks','frozen_peaks','stony_peaks'];
let key=null;
if (['plains','forest','desert','savanna'].includes(r.biome)) key=r.biome;
else if (mountain.includes(r.biome)) key='mountainous';
if (key && !data.found[key]) data.found[key]={seed:$SEED, biome:r.biome, position:r.position};
fs.writeFileSync(out, JSON.stringify(data,null,2));
console.log('recorded, key='+(key||'none'));
"
  fi
  stop_server
done
echo "=== done ==="
cat "$OUT" 2>/dev/null
