'use strict';
const { Worker } = require('node:worker_threads');
const path = require('node:path');

/** Fixed-size worker_threads pool with a bounded queue, per-task timeout and crash recovery. */
class Pool {
  constructor({ size, maxQueue = 64, timeoutMs = 60000 }) {
    this.size = size; this.maxQueue = maxQueue; this.timeoutMs = timeoutMs;
    this.idle = []; this.queue = []; this.jobs = new Map(); this.seq = 0; this.closed = false;
    for (let i = 0; i < size; i++) this.idle.push(this._spawn());
  }
  _spawn() {
    const w = new Worker(path.join(__dirname, 'workers', 'task.js'));
    w.busy = null;
    w.on('message', (m) => {
      const job = this.jobs.get(m.id);
      if (!job) return;
      clearTimeout(job.timer); this.jobs.delete(m.id);
      w.busy = null; this.idle.push(w);
      m.ok ? job.resolve(m.result) : job.reject(new Error(m.error));
      this._drain();
    });
    w.on('error', (e) => this._replace(w, e));
    w.on('exit', (code) => { if (!this.closed && w.busy !== 'dead') this._replace(w, new Error('worker exited ' + code)); });
    return w;
  }
  _replace(w, err) {
    if (w.busy === 'dead') return;
    const wasBusy = w.busy; w.busy = 'dead';
    this.idle = this.idle.filter((x) => x !== w);
    if (wasBusy) { const job = this.jobs.get(wasBusy); if (job) { clearTimeout(job.timer); this.jobs.delete(wasBusy); job.reject(err); } }
    w.terminate().catch(() => {});
    if (!this.closed) { this.idle.push(this._spawn()); this._drain(); }
  }
  run(type, payload, transfer = []) {
    if (this.queue.length >= this.maxQueue) return Promise.reject(Object.assign(new Error('Server is busy, try again shortly.'), { status: 503 }));
    return new Promise((resolve, reject) => { this.queue.push({ type, payload, transfer, resolve, reject }); this._drain(); });
  }
  _drain() {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop(), t = this.queue.shift(), id = ++this.seq;
      w.busy = id;
      const timer = setTimeout(() => this._replace(w, Object.assign(new Error('Processing timed out.'), { status: 504 })), this.timeoutMs);
      this.jobs.set(id, { resolve: t.resolve, reject: t.reject, timer });
      w.postMessage({ id, type: t.type, payload: t.payload }, t.transfer);
    }
  }
  async close() { this.closed = true; await Promise.all([...this.idle].map((w) => w.terminate())); }
}
module.exports = { Pool };
