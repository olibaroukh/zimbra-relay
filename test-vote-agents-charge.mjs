// Test de charge du module vote-agents.js sans Cloudflare : base D1 simulée avec SQLite (node:sqlite).
// Lancer : node test-vote-agents-charge.mjs
import { DatabaseSync } from 'node:sqlite';
import { traiterVoteAgents } from './vote-agents.js';

const sqlite = new DatabaseSync(':memory:');
let nbDDL = 0, nbRequetes = 0, pannesAInjecter = 0;
function stmt(sql, args = []) {
  return {
    bind: (...a) => stmt(sql, a),
    run: async () => { nbRequetes++; if (/CREATE TABLE/.test(sql)) nbDDL++;
      if (/INSERT INTO vote_agents_votes/.test(sql) && pannesAInjecter > 0) { pannesAInjecter--; throw new Error('D1 DB is overloaded'); }
      sqlite.prepare(sql).run(...args); return { success: true }; },
    first: async () => { nbRequetes++; return sqlite.prepare(sql).get(...args) || null; },
    all: async () => { nbRequetes++; return { results: sqlite.prepare(sql).all(...args) }; },
  };
}
const DB = { prepare: sql => stmt(sql) };
const env = { DB, VOTE_CLE: 'cle-de-test' };
const ADMIN = { verifierAr: async t => (t === 'admin' ? 'ALL' : null), corsHeaders: {} };
async function appel(methode, chemin, { query = '', body, admin } = {}) {
  const url = new URL('https://x.test/vote-agents/' + chemin + query);
  const headers = new Headers(); if (admin) headers.set('X-AR-Session', 'admin');
  const request = new Request(url, { method: methode, headers, body: body ? JSON.stringify(body) : undefined });
  const r = await traiterVoteAgents({ request, env, url, ...ADMIN });
  return { status: r.status, json: await r.json() };
}
let echecs = 0;
const ok = (c, m) => { console.log((c ? 'OK     ' : 'ECHEC  ') + m); if (!c) echecs++; };

const opts = ['tiers-payant', 'controle-factures', 'objectifs-formations', 'bilan-stats', 'reconnaitre-client', 'vitrine', 'flux-stock'];
const choixAlea = () => opts.slice().sort(() => Math.random() - .5).slice(0, 3);

// 1) 600 téléphones : ouverture de la page (config) + vote, tous en même temps, avec l'écran qui relit les résultats
const N = 600, attendu = Object.fromEntries(opts.map(o => [o, 0]));
const t0 = Date.now();
const taches = [];
for (let i = 0; i < N; i++) {
  const choix = choixAlea(); choix.forEach(c => attendu[c]++);
  taches.push((async () => {
    const c = await appel('GET', 'config', { query: '?k=cle-de-test' });
    if (c.status !== 200) return 'config';
    const v = await appel('POST', 'voter', { body: { k: 'cle-de-test', vid: 'tel' + String(i).padStart(6, '0') + 'abcd', choix } });
    return v.status === 200 ? null : 'vote ' + v.status;
  })());
}
for (let i = 0; i < 100; i++) taches.push(appel('GET', 'resultats', { query: '?k=cle-de-test' }).then(r => r.status === 200 ? null : 'resultats'));
pannesAInjecter = 150;   // 150 « base surchargée » à encaisser pendant le pic
const erreurs = (await Promise.all(taches)).filter(Boolean);
ok(erreurs.length === 0, `600 votes simultanés sans erreur (${Date.now() - t0} ms, ${nbRequetes} requêtes base)`);
ok(nbDDL === 2, `schéma créé une seule fois (${nbDDL} CREATE TABLE au total)`);
await new Promise(r => setTimeout(r, 1100));   // laisse expirer le cache des résultats (1 s)
const r1 = await appel('GET', 'resultats', { query: '?k=cle-de-test' });
ok(r1.json.votants === N, `${r1.json.votants} votants comptés sur ${N}`);
ok(r1.json.options.every(o => o.votes === attendu[o.id]), 'chaque proposition a exactement le bon nombre de votes');

// 2) revoter remplace le vote précédent
const un = 'tel000000abcd';
await appel('POST', 'voter', { body: { k: 'cle-de-test', vid: un, choix: ['vitrine', 'flux-stock', 'bilan-stats'] } });
await new Promise(r => setTimeout(r, 1100));
const r2 = await appel('GET', 'resultats', { query: '?k=cle-de-test' });
ok(r2.json.votants === N, 'un nouveau vote du même téléphone ne crée pas de votant en plus');

// 3) mauvaise clé et vote clos
ok((await appel('GET', 'resultats', { query: '?k=mauvaise' })).status === 403, 'mauvaise clé refusée');
const conf = (await appel('GET', 'admin/config', { admin: true })).json.config;
await appel('POST', 'admin/config', { admin: true, body: { ...conf, ouvert: false } });
const clos = await appel('POST', 'voter', { body: { k: 'cle-de-test', vid: 'nouveau12345', choix: choixAlea() } });
ok(clos.status === 403, 'vote clos après changement de configuration (cache invalidé)');
await appel('POST', 'admin/reset', { admin: true });
const r3 = await appel('GET', 'resultats', { query: '?k=cle-de-test' });
ok(r3.json.votants === 0, 'remise à zéro : plus aucun votant');
console.log(echecs ? `\n${echecs} ECHEC(S)` : '\nTout est OK'); process.exit(echecs ? 1 : 0);
