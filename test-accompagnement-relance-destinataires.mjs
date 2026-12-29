// Test de la route POST /accompagnement-relance-destinataires (SQLite en mémoire, Cloudflare simulé) :
//   node --import ./test-stub-cloudflare.mjs --experimental-sqlite test-accompagnement-relance-destinataires.mjs
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from './worker.js';

const raw = new DatabaseSync(':memory:');
raw.exec(`CREATE TABLE accompagnements (id INTEGER PRIMARY KEY AUTOINCREMENT, contenu_json TEXT)`);
raw.prepare('INSERT INTO accompagnements (contenu_json) VALUES (?)').run(JSON.stringify({ plan: { actions: [1] }, envoi: { mailMagasin: 'x@oc.fr' } }));
raw.prepare('INSERT INTO accompagnements (contenu_json) VALUES (?)').run('pas du json');

class Stmt { constructor(sql) { this.sql = sql; this.a = []; } bind(...a) { this.a = a; return this; }
  async all() { return { results: raw.prepare(this.sql).all(...this.a).map(x => ({ ...x })) }; }
  async first() { const x = raw.prepare(this.sql).get(...this.a); return x ? { ...x } : null; }
  async run() { raw.prepare(this.sql).run(...this.a); return {}; } }
const env = { ACCOMP_SESSION_KEY: 'cle-de-test', DB: { prepare: sql => new Stmt(sql) } };

// Session valide, fabriquée comme le Worker (HMAC-SHA256 sur le payload base64)
const payload = Buffer.from(unescape(encodeURIComponent(JSON.stringify({ email: 'a@oc.fr', nom: 'A', exp: Date.now() + 3600e3 })))).toString('base64');
const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('cle-de-test'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)))].map(b => b.toString(16).padStart(2, '0')).join('');
const token = payload + '.' + sig;

const appel = (body, tok = token) => worker.fetch(new Request('https://x.test/accompagnement-relance-destinataires', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { 'X-Accomp-Session': tok } : {}) }, body: JSON.stringify(body) }), env, { waitUntil() {} });
const lire = id => JSON.parse(raw.prepare('SELECT contenu_json FROM accompagnements WHERE id = ?').get(id).contenu_json);

let r = await appel({ id: 1, destinataires: [' Bob@OC.fr ', 'bob@oc.fr', 'pas-une-adresse', '', null, 'c@oc.fr'] });
assert.equal(r.status, 200); assert.deepEqual((await r.json()).destinataires, ['bob@oc.fr', 'c@oc.fr']);
assert.deepEqual(lire(1).envoi.relanceDestinatairesSup, ['bob@oc.fr', 'c@oc.fr']);
assert.equal(lire(1).envoi.mailMagasin, 'x@oc.fr'); assert.deepEqual(lire(1).plan.actions, [1]);   // le reste du compte-rendu est intact

r = await appel({ id: 1, destinataires: [] }); assert.equal(r.status, 200); assert.deepEqual(lire(1).envoi.relanceDestinatairesSup, []);   // retrait de tous
r = await appel({ id: 1, destinataires: Array.from({ length: 30 }, (_, i) => `p${i}@oc.fr`) }); assert.equal(lire(1).envoi.relanceDestinatairesSup.length, 20);
r = await appel({ id: 2, destinataires: ['d@oc.fr'] }); assert.equal(r.status, 200); assert.deepEqual(lire(2).envoi.relanceDestinatairesSup, ['d@oc.fr']);   // contenu illisible : repart d'un objet vide
r = await appel({ id: 99, destinataires: [] }); assert.equal(r.status, 404);
r = await appel({ destinataires: [] }); assert.equal(r.status, 400);
r = await appel({ id: 1, destinataires: [] }, 'faux.jeton'); assert.equal(r.status, 401);
r = await appel({ id: 1, destinataires: [] }, null); assert.equal(r.status, 401);
console.log('OK accompagnement-relance-destinataires');
