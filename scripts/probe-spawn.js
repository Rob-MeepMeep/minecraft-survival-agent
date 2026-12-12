'use strict';
// Stage 5 tooling: connect, report spawn position/biome/time, quit.
// Usage: MC_HOST/MC_PORT/MC_USERNAME/MC_AUTH env, MC_VERSION optional.
const mineflayer = require('mineflayer');
const mcData = require('minecraft-data')('1.21.11');

const bot = mineflayer.createBot({
  host: process.env.MC_HOST || 'localhost',
  port: parseInt(process.env.MC_PORT || '25565', 10),
  username: process.env.MC_USERNAME || 'SurvivalAgent',
  auth: process.env.MC_AUTH || 'offline',
  version: process.env.MC_VERSION || '1.21.11',
});

const timeout = setTimeout(() => {
  console.error('PROBE_TIMEOUT');
  process.exit(2);
}, 60000);

bot.once('spawn', () => {
  setTimeout(() => {
    try {
      const pos = bot.entity.position;
      const block = bot.blockAt(pos);
      let biomeName = null;
      try {
        const b = bot.world.getBiome(pos);
        const id = b && (typeof b === 'object' ? b.id : b);
        if (typeof id === 'number' && mcData.biomes[id]) biomeName = mcData.biomes[id].name;
        else if (b && b.name) biomeName = b.name;
      } catch {}
      if (!biomeName && block && block.biome) {
        const id = typeof block.biome === 'object' ? block.biome.id : block.biome;
        if (typeof id === 'number' && mcData.biomes[id]) biomeName = mcData.biomes[id].name;
      }
      const out = {
        position: { x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), z: +pos.z.toFixed(2) },
        biome: biomeName,
        rawBiome: block && block.biome ? JSON.stringify(block.biome).slice(0, 120) : null,
        timeOfDay: bot.time.timeOfDay,
        worldAge: bot.time.age,
        health: bot.health,
        food: bot.food,
        dimension: bot.game.dimension,
        version: bot.version,
      };
      console.log('PROBE_RESULT ' + JSON.stringify(out));
    } catch (e) {
      console.error('PROBE_ERROR ' + e.message);
      process.exit(3);
    }
    clearTimeout(timeout);
    bot.quit();
    process.exit(0);
  }, 3000);
});

bot.on('error', (err) => {
  console.error('PROBE_ERROR ' + err.message);
  process.exit(3);
});
bot.on('kicked', (reason) => {
  console.error('PROBE_KICKED ' + reason);
  process.exit(4);
});
