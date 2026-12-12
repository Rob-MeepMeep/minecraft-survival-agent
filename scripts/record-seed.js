#!/usr/bin/env node
// record-seed.js — record one probed spawn into runs/seeds.json.
// Usage: record-seed.js <seed-as-string> <probe-result-json>
// The seed is kept as a STRING: large Java seeds exceed 2^53 and lose
// precision as JS numbers, which would record a different world.
'use strict';
const fs = require('fs');
const OUT = process.env.HOME + '/workspace/minecraft-survival-agent/runs/seeds.json';
const seed = process.argv[2];
const r = JSON.parse(process.argv[3]);

let data = { found: {}, checked: [] };
try { data = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch {}
if (!data.found) data.found = {};
if (!data.checked) data.checked = [];

data.checked.push({ seed, biome: r.biome, position: r.position });
const mountain = ['windswept_hills', 'windswept_gravelly_hills', 'meadow', 'grove', 'snowy_slopes', 'jagged_peaks', 'frozen_peaks', 'stony_peaks'];
let key = null;
if (['plains', 'forest', 'desert', 'savanna'].includes(r.biome)) key = r.biome;
else if (mountain.includes(r.biome)) key = 'mountainous';
if (key && !data.found[key]) {
  data.found[key] = { seed, biome: r.biome, position: r.position };
}
fs.writeFileSync(OUT, JSON.stringify(data, null, 2));
console.log('recorded, key=' + (key || 'none') + ' seed=' + seed);
