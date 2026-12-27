// Simule le module « cloudflare:workers » pour exécuter worker.js sous Node (tests uniquement).
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(spec, ctx, next) { if (spec === 'cloudflare:workers') return { url: 'stub:cf', shortCircuit: true }; return next(spec, ctx); }
export async function load(url, ctx, next) { if (url === 'stub:cf') return { format: 'module', shortCircuit: true, source: 'export class WorkerEntrypoint { constructor(c, e) { this.ctx = c; this.env = e; } }' }; return next(url, ctx); }
`));
