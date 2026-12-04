// Background Integrity run for the receiver. The checks read every transcript (about 20 s on a large corpus), so they run in a child process
// (worker.mjs); the endpoint answers from the last finished run and never waits. A run starts on the first request and again once the last one is older than MAX_AGE.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WORKER_PATH = fileURLToPath(new URL('./worker.mjs', import.meta.url));
export const MAX_AGE = 3600e3, TIMEOUT = 600e3, MAX_OUT = 64 * 1024 * 1024, RETRY = 60e3;

export function createIntegrityJob({ env = process.env, maxAge = MAX_AGE, worker = WORKER_PATH } = {}) {   // `worker` is for tests
  let last = null, running = null, error = null, tried = 0;   // last: { at, run }; running: { startedAt, child }
  function start() {
    if (running || (error && Date.now() - tried < RETRY)) return;   // a failed run is retried at most once a minute
    const me = running = { startedAt: tried = Date.now(), child: null }; error = null;   // `me` is this run's token: a late event from an older child must not touch a newer run
    let out = '', err = '', over = false;
    const child = spawn(process.execPath, [worker], { env, stdio: ['pipe', 'pipe', 'pipe'] });   // the open stdin pipe tells the worker when we are gone
    me.child = child;
    const timer = setTimeout(() => child.kill(), TIMEOUT); timer.unref?.();
    child.stdout.on('data', (d) => { if (out.length > MAX_OUT) over = true; else out += d; });
    child.stderr.on('data', (d) => { if (err.length < 4096) err += d; });
    const done = (code) => {
      clearTimeout(timer);
      if (running !== me) return;
      try { if (code !== 0 || over) throw new Error((err.trim().split('\n').pop() || `worker exited ${code}`).slice(0, 200)); last = { at: Date.now(), run: JSON.parse(out) }; }
      catch (e) { error = e.message; }
      running = null;
    };
    child.on('error', (e) => { err = e.message; done(1); });
    child.on('close', done);
  }
  // Kill the running child (receiver exit or shutdown). Its result is discarded.
  function stop() { const r = running; running = null; if (r?.child) { try { r.child.kill('SIGKILL'); } catch {} } }
  // { status: 'pending' | 'ready' | 'error', refreshing, startedAt, run } ; run is the last finished run (all windows) or null
  status.stop = stop;
  return status;
  function status() {
    if (!last || Date.now() - last.at > maxAge) start();
    return { status: last ? 'ready' : running ? 'pending' : error ? 'error' : 'pending', refreshing: !!running && !!last, startedAt: running?.startedAt ?? null, error: last ? null : error, run: last?.run ?? null };
  }
}
