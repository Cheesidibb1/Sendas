'use strict';
// Entry point. The primary process forks one HTTP worker per core (cluster); each worker
// has its own worker_threads pool for CPU-bound jobs, and all share one SQLite file in WAL mode.
const cluster = require('node:cluster');
const os = require('node:os');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PROCS = Number(process.env.SENDAS_PROCS) || Math.max(1, Math.min(os.availableParallelism(), 8));

if (cluster.isPrimary) {
  require('./db'); // create schema once before workers start
  console.log(`Sendas primary ${process.pid}: starting ${PROCS} HTTP workers on http://${HOST}:${PORT}`);
  for (let i = 0; i < PROCS; i++) cluster.fork();
  cluster.on('exit', (w, code, sig) => {
    console.error(`worker ${w.process.pid} exited (${sig || code}); restarting`);
    setTimeout(() => cluster.fork(), 500);
  });
  const sweeper = setInterval(() => { try { require('./auth').sweep(); } catch (e) { console.error(e); } }, 3600e3);
  sweeper.unref();
  const stop = () => { for (const id in cluster.workers) cluster.workers[id].send('shutdown'); setTimeout(() => process.exit(0), 5000).unref(); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
} else {
  const { createServer, pool } = require('./app');
  const server = createServer();
  server.listen(PORT, HOST);
  process.on('message', async (m) => {
    if (m !== 'shutdown') return;
    server.close(); await pool.close(); process.exit(0);
  });
}
