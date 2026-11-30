// Types the `env` that cloudflare:test hands the tests: the Worker's own Env.
import type { Env as WorkerEnv } from '../index.js';

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {}
  }
}
export {};
