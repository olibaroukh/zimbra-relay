// Test de la route /focus-jour (POST par PEDLV, GET par Suivi managers) :
//   node --import ./test-stub-cloudflare.mjs --experimental-sqlite test-focus-jour.mjs
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from './worker.js';

const raw = new DatabaseSync(':memory:');
class Stmt { constructor(sql) { this.sql = sql; this.a = []; } bind(...a) { this.a = a; return this; }
  async all() { return { results: raw.prepare(this.sql).all(...this.a).map(x => ({ ...x })) }; }
  async first() { const x = raw.prepare(this.sql).get(...this.a); return x ? { ...x } : null; }
  async run() { raw.prepare(this.sql).run(...this.a); return {}; } }
const env = { DB: { prepare: sql => new Stmt(sql), batch: async s => { for (const x of s) await x.run(); return []; } } };
const T = 'OC-bilan-store-2026';
const post = (body, token = T) => worker.fetch(new Request('https://x.test/focus-jour', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Store-Token': token }, body: JSON.stringify(body) }), env, { waitUntil() {} });
const get = (code, token = T) => worker.fetch(new Request('https://x.test/focus-jour?magasin_code=' + code, { headers: { 'X-Store-Token': token } }), env, { waitUntil() {} });

const focus = { periode: 'Décembre 2026', equipe: [{ k: 'tc', levier: '% TC', texte: 'Relancer chaque devis.', contexte: '3/4 sous l\'objectif 95%', systemique: true }],
  individuelles: [{ k: 'sop', levier: 'SOP', texte: 'Point individuel de 10 min.', pour: 'Marie' }], entraide: [{ k: 'tc', levier: '% TC', aidant: 'Paul', aidantVal: '92%', pour: 'Marie', texte: 'Paul partage.' }] };
let r = await post({ magasin: 'Boulogne', codeMagasin: '1110', periode: 'Décembre 2026', dateExtraction: '27/12/2026', focus });
if (r.status !== 200) console.log(await r.text()); assert.equal(r.status, 200);
r = await get('1110'); let j = await r.json();
assert.equal(j.focus.equipe[0].k, 'tc'); assert.equal(j.focus.equipe[0].systemique, true); assert.equal(j.focus.individuelles[0].pour, 'Marie'); assert.equal(j.periode, 'Décembre 2026');
// écrasement
focus.equipe[0].k = 'pm';
await post({ magasin: 'Boulogne', codeMagasin: '1110', periode: 'Décembre 2026', focus });
j = await (await get('1110')).json(); assert.equal(j.focus.equipe[0].k, 'pm');
assert.equal(raw.prepare('SELECT COUNT(*) n FROM focus_jour').get().n, 1);
// magasin inconnu → focus null
j = await (await get('0000')).json(); assert.equal(j.focus, null);
// sécurité / validation
assert.equal((await post({ magasin: 'X', codeMagasin: '1', focus }, 'mauvais')).status, 401);
assert.equal((await get('1110', 'mauvais')).status, 401);
assert.equal((await post({ magasin: 'X', codeMagasin: '1' })).status, 400);
console.log('focus-jour : OK');
