'use strict';

const { spawn } = require('node:child_process');
const net = require('node:net');

/** Start a throwaway redis-server, or use REDIS_URL-style REDIS_HOST/REDIS_PORT. */
async function startRedis() {
  if (process.env.REDIS_PORT) {
    return { host: process.env.REDIS_HOST || '127.0.0.1', port: Number(process.env.REDIS_PORT), stop: async () => {} };
  }
  const port = await new Promise((resolve) => {
    const server = net.createServer().listen(0, () => {
      const p = server.address().port;
      server.close(() => resolve(p));
    });
  });
  const child = spawn('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  for (let i = 0; i < 50; i += 1) {
    const ok = await new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve(true); });
      socket.on('error', () => resolve(false));
    });
    if (ok) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    host: '127.0.0.1',
    port,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
  };
}

module.exports = { startRedis };
