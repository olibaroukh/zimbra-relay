// Test de la route POST /pedlv-historique avec une base SQLite en mémoire (Cloudflare simulé par un petit chargeur) :
//   node --import ./test-stub-cloudflare.mjs --experimental-sqlite test-pedlv-historique.mjs
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from './worker.js';

const raw = new DatabaseSync(':memory:');
raw.exec(`CREATE TABLE collab_stats_mensuel (matricule TEXT, periode TEXT, nom_vendeur TEXT, pm_opt REAL, mdc REAL, nb_vente_opt REAL, sop REAL, tx_concret_opt REAL, pack_confort_pct REAL, pack_confort_pm REAL, PRIMARY KEY (matricule, periode));
CREATE TABLE store_stats (id INTEGER PRIMARY KEY AUTOINCREMENT, magasin TEXT, code_magasin TEXT, date_extraction TEXT, panier_moyen REAL, taux_tc REAL, taux_sop REAL, taux_mdc REAL, taux_pack_confort REAL, pm_pack_confort REAL, nb_vente_opt REAL, created_at TEXT DEFAULT (datetime('now')));`);
const ins = raw.prepare('INSERT INTO collab_stats_mensuel VALUES (?,?,?,?,?,?,?,?,?,?)');
ins.run('0000001001', '2026-09', 'M', 400, 50, 60, 20, 55, 28, 70);
ins.run('0000001001', '2026-10', 'M', 410, 52, 62, 21, 57, 30, 72);
ins.run('0000001001', '2026-11', 'M', 420, 53, 64, 22, 58, 31, 73);
ins.run('0000001001', '2026-12', 'M', 430, 54, 30, 23, 59, 32, 74); // mois courant : doit être exclu
ins.run('0000001002', '2026-11', 'P', 480, 70, 70, 55, 92, 55, 85);
const st = raw.prepare("INSERT INTO store_stats (magasin, code_magasin, date_extraction, panier_moyen, taux_tc, taux_sop, taux_mdc, taux_pack_confort, pm_pack_confort, nb_vente_opt) VALUES (?,?,?,?,?,?,?,?,?,?)");
st.run('Boulogne', '1110', '15/11/2026', 440, 80, 30, 60, 40, 75, 100);
st.run('Boulogne', '1110', '29/11/2026', 450, 82, 32, 61, 42, 76, 190);   // même mois : la dernière remplace
st.run('Boulogne', '1110', '16/10/2026', 430, 79, 29, 59, 39, 74, 180);
st.run('Boulogne', '1110', '10/12/2026', 460, 85, 35, 62, 45, 78, 80);     // mois courant : exclu

class Stmt { constructor(sql) { this.sql = sql; this.a = []; } bind(...a) { this.a = a; return this; }
  async all() { return { results: raw.prepare(this.sql).all(...this.a).map(x => ({ ...x })) }; }
  async first() { const x = raw.prepare(this.sql).get(...this.a); return x ? { ...x } : null; }
  async run() { raw.prepare(this.sql).run(...this.a); return {}; } }
const env = { DB: { prepare: sql => new Stmt(sql), batch: async s => { for (const x of s) await x.run(); return []; } } };

const appel = (body, token = 'OC-bilan-store-2026') => worker.fetch(new Request('https://x.test/pedlv-historique', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Store-Token': token }, body: JSON.stringify(body) }), env, { waitUntil() {} });

let r = await appel({ matricules: ['1001', '1002', '9999'], codes: ['1110'], avant: '2026-12', mois: 3 });
assert.equal(r.status, 200);
const j = await r.json();
assert.deepEqual(j.historique['1001'].map(x => x.periode), ['2026-11', '2026-10', '2026-09']);   // récent d'abord, sans le mois courant
assert.equal(j.historique['1001'][0].tc, 58); assert.equal(j.historique['1001'][0].pm, 420); assert.equal(j.historique['1001'][0].sop, 22);
assert.equal(j.historique['1002'].length, 1);
assert.equal(j.historique['9999'], undefined);
assert.deepEqual(j.historique['1110'].map(x => x.periode), ['2026-11', '2026-10']);
assert.equal(j.historique['1110'][0].pm, 450);                                                     // dernier envoi du mois
r = await appel({ matricules: ['1001'], avant: '2026-12', mois: 1 }); assert.equal((await r.json()).historique['1001'].length, 1);
r = await appel({ matricules: ['1001'], avant: '2026-12' }, 'mauvais'); assert.equal(r.status, 401);
r = await appel({ matricules: ['1001'] }); assert.equal(r.status, 400);
console.log('pedlv-historique : OK');
