// node --import ./test-stub-cloudflare.mjs test-com-hebdo-dest.mjs — com hebdo d'un destinataire sur son périmètre
import assert from 'node:assert/strict';
import fs from 'node:fs';
const src = fs.readFileSync('./worker.js', 'utf8');
const get = n => { const i = src.indexOf('function ' + n + '('); return src.slice(i, src.indexOf('\nasync function sendComHebdo', i)); };
const f = new Function('buildArStoreCoverage', 'generateComHebdoForAR', 'return async ' + get('comHebdoPourPerimetre'));
const appels = [];
const cov = (stores, map) => { const o = { '*': { withData: [], withoutData: [] } }; stores.forEach(s => (map[s.libelle] ? o['*'].withData : o['*'].withoutData).push(s.libelle)); return o; };
const fn = f(cov, async (qui, bilans, c, env, kz, obs) => { appels.push({ qui, bilans, c, kz, obs }); return { ok: true }; });
const stores = [{ code: '1', libelle: 'A', animateur: 'X' }, { code: '2', libelle: 'B', animateur: 'Y' }, { code: '3', libelle: 'C', animateur: 'Y' }];
const ctx = { stores, storeStatsMap: { A: 1 }, kaizenNotStartedByAR: { X: ['A'], Y: ['B', 'C'] },
  bilans: [{ magasin: { code: '1' } }, { magasin_code: '2' }, { magasin: { code: '3' } }],
  obsByAR: { Y: [{ storeCode: '2', texte: 't' }, { storeCode: '3', texte: 'u' }] }, manuel: false };
// franchisée avec 2 magasins (2 et 3) : ne voit que ses magasins
let r = await fn({}, { nom: 'Vanessa', codes: ['2', '3'] }, ctx);
assert.ok(r); const a = appels.at(-1);
assert.equal(a.bilans.length, 2); assert.deepEqual(a.kz.sort(), ['B', 'C']); assert.equal(a.obs.length, 2); assert.deepEqual(a.c.withoutData.sort(), ['B', 'C']);
assert.equal(a.qui, 'Vanessa');
// direction : le périmètre est cité dans la consigne
await fn({}, { nom: 'Sacha', codes: ['1'], perimetreLibelle: 'franchises' }, ctx);
assert.match(appels.at(-1).qui, /Sacha, qui suit ce périmètre : franchises,/); assert.equal(appels.at(-1).bilans.length, 1);
// rien dans le périmètre → pas de com ; semaine sans aucune donnée → pas de com en automatique, mais en manuel oui
assert.equal(await fn({}, { nom: 'Z', codes: ['99'] }, ctx), null);
const vide = { ...ctx, bilans: [], obsByAR: {}, kaizenNotStartedByAR: {}, storeStatsMap: {} };
assert.equal(await fn({}, { nom: 'V', codes: ['2'] }, vide), null);
assert.ok(await fn({}, { nom: 'V', codes: ['2'] }, { ...vide, manuel: true }));
console.log('com-hebdo-dest : OK');

// ── sendComHebdo : Olivier traité comme les autres ──────────────────────────────────────────────
const corps = src.slice(src.indexOf('async function sendComHebdo('), src.indexOf('\n// ====', src.indexOf('async function sendComHebdo(')));
const OL = 'olivier.baroukh@optical-center.com';
async function run(dests, args) {
  const mails = [], sauve = [];
  const mk = new Function('S', `const { generateComHebdo, getWeekData, comHebdoDestinataires, zimbraSendMail, saveWeeklyReport, formatComHebdoAsEmail, getMagasinsServerSide, chargerRemplacements, getStoreStatsMap, buildArStoreCoverage, getKaizenNotStartedByAR, getObservationsGroupedByAR, arsVisibles, fusionnerCouverture, getArEmail, generateComHebdoForAR, comHebdoPourPerimetre, OLIVIER_EMAIL } = S;\nreturn ${corps.replace(/^async function/, 'async function')};`);
  const fn = mk({
    generateComHebdo: async () => ({ from: '2026-12-21', to: '2026-12-27', blocks: { reseau: true } }),
    getWeekData: async () => ({ from: '2026-12-21', to: '2026-12-27', byAR: { Leslie: [{ b: 1 }] }, bilans: [] }),
    comHebdoDestinataires: async () => dests, zimbraSendMail: async (_e, m) => { if (!m.subject) console.log('SANS SUJET', JSON.stringify(m).slice(0,200)); mails.push(m.to + '|' + String(m.subject).split('—').pop().trim()); },
    saveWeeklyReport: async (e, t, k) => { sauve.push(k); }, formatComHebdoAsEmail: b => JSON.stringify(b),
    getMagasinsServerSide: async () => [{ code: '1', libelle: 'A', animateur: 'Leslie', animateurEmail: 'leslie@oc.fr' }],
    chargerRemplacements: async () => {}, getStoreStatsMap: async () => ({}), buildArStoreCoverage: () => ({ Leslie: { withData: [1], withoutData: [] } }),
    getKaizenNotStartedByAR: async () => ({}), getObservationsGroupedByAR: async () => ({ byAR: {} }), arsVisibles: a => new Set([a]),
    fusionnerCouverture: c => c[0], getArEmail: (st, ar) => 'leslie@oc.fr', generateComHebdoForAR: async () => ({ ar: 1 }),
    comHebdoPourPerimetre: async (env, d) => ({ perim: d.nom }), OLIVIER_EMAIL: OL });
  const r = await fn({ DB: {} }, null, ...args);
  return { mails, sauve, r };
}
const dOl = (o = {}) => ({ email: OL, nom: 'Olivier', categorie: 'direction', recoit: true, reseauComplet: true, codes: ['1'], ...o });
const dLes = { email: 'leslie@oc.fr', nom: 'Leslie', categorie: 'animateur-reseau', recoit: true, codes: ['1'] };
const dVan = { email: 'vanessa@oc.fr', nom: 'Vanessa', categorie: 'franchise', recoit: true, reseauComplet: false, codes: ['1'] };
let x = await run(null, [null]);                                            // Suivi Stats injoignable : comme avant
assert.deepEqual(x.mails.sort(), [OL + '|réseau complet', 'leslie@oc.fr|Leslie'].sort());
x = await run([dOl(), dLes, dVan], [null]);                                   // Olivier réseau complet + animateur + franchisée
assert.deepEqual(x.mails.sort(), [OL + '|réseau complet', 'leslie@oc.fr|Leslie', 'vanessa@oc.fr|Vanessa'].sort());
x = await run([dOl({ recoit: false }), dLes], [null]);                         // Olivier décoché : rien pour lui
assert.deepEqual(x.mails, ['leslie@oc.fr|Leslie']);
x = await run([dOl({ reseauComplet: false })], [null]);                        // Olivier avec un périmètre : com de ce périmètre, pas le réseau
assert.ok(x.mails.includes(OL + '|Olivier') && !x.mails.some(m => m.includes('réseau complet')));
x = await run([dOl(), dLes], [null, false, OL]);                               // renvoi manuel d'Olivier (réseau complet)
assert.deepEqual(x.mails, [OL + '|réseau complet']);
x = await run([dOl(), dVan], [null, false, 'vanessa@oc.fr']);                  // renvoi manuel d'une franchisée
assert.deepEqual(x.mails, ['vanessa@oc.fr|Vanessa']);
x = await run([dOl(), dLes], ['Leslie']);                                      // renvoi manuel d'un animateur
assert.deepEqual(x.mails, ['leslie@oc.fr|Leslie']);
x = await run([dLes], [null]);                                                 // Olivier absent de la liste : envoi conservé
assert.ok(x.mails.includes(OL + '|réseau complet'));
console.log('sendComHebdo (destinataires) : OK');
