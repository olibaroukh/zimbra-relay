// node --import ./test-stub-cloudflare.mjs test-mails-grille.mjs — grille « qui reçoit quel mail automatique »
import assert from 'node:assert/strict';
import fs from 'node:fs';
const src = fs.readFileSync('./worker.js', 'utf8');
const i = src.indexOf('async function filtreMail('), j = src.indexOf('async function sendMonthlyReport(');
const OL = 'olivier.baroukh@optical-center.com';
const mk = (binding, envoyes) => new Function('_suiviBinding', 'OLIVIER_EMAIL', 'zimbraSendMail', src.slice(i, j) + '\nreturn { filtreMail, envoyerReseau };')(binding, OL, async (_e, m) => { envoyes.push(m.to); });
const liste = [
  { email: 'leslie@oc.fr', categorie: 'animateur-reseau', recoit: true },
  { email: 'terrain@oc.fr', categorie: 'animateur-terrain', recoit: false },
  { email: 'olivier@oc.fr', categorie: 'direction', recoit: true },
  { email: 'sacha@oc.fr', categorie: 'direction', recoit: false },
];
let envoyes = [];
let { filtreMail, envoyerReseau } = mk({ mailsDestinataires: async t => { assert.equal(t, 'bilan-hebdo'); return liste; } }, envoyes);
let f = await filtreMail('bilan-hebdo');
assert.equal(f.arOk('Leslie@OC.fr'), true); assert.equal(f.arOk('terrain@oc.fr'), false); assert.equal(f.arOk('inconnu@oc.fr'), false, 'sans compte : rien');
assert.deepEqual(f.reseau, ['olivier@oc.fr']);
await envoyerReseau({}, f, { subject: 's' }); assert.deepEqual(envoyes, ['olivier@oc.fr']);
// copie cochée pour Sacha, décochée pour Olivier
f = await (async () => { const l = liste.map(x => x.email === 'sacha@oc.fr' ? { ...x, recoit: true } : x.email === 'olivier@oc.fr' ? { ...x, recoit: false } : x); ({ filtreMail } = mk({ mailsDestinataires: async () => l }, envoyes)); return filtreMail('x'); })();
assert.deepEqual(f.reseau, ['sacha@oc.fr']);
// Suivi Stats injoignable / fonction absente : comportement d'avant (tous les animateurs + Olivier)
for (const b of [null, {}, { mailsDestinataires: async () => { throw new Error('KO'); } }]) {
  ({ filtreMail } = mk(b, [])); f = await filtreMail('x');
  assert.equal(f.arOk('n-importe@qui.fr'), true); assert.deepEqual(f.reseau, [OL]);
}
// les 4 sites d'envoi utilisent bien le filtre
assert.equal((src.match(/filtreMail\('(bilan-hebdo|bilan-mensuel|relance-visite|fin-de-mois|rappel-mlme|kaizen-reseau|export-eval|obs-fin-journee)'\)/g) || []).length, 8);
assert.equal((src.match(/filtre\.arOk\(/g) || []).length, 5);
assert.equal((src.match(/await envoyerReseau\(env, (await )?filtre/g) || []).length, 7);
console.log('mails grille : OK');
