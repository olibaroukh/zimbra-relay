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
assert.equal((src.match(/filtreMail\('(bilan-hebdo|bilan-mensuel|relance-visite|fin-de-mois|rappel-mlme|kaizen-reseau|export-eval|obs-fin-journee)'\)/g) || []).length, 9);
assert.equal((src.match(/filtre\.arOk\(/g) || []).length, 5);
assert.equal((src.match(/await envoyerReseau\(env, (await )?filtre/g) || []).length, 7);

// ── 27/12/2026 : mails rédigés sur le périmètre de chaque destinataire ──────────────────────────
const h0 = src.indexOf('async function filtreMail('), h1 = src.indexOf('// Copie « réseau »'), h2 = src.indexOf('// Vues (périmètres'), h3 = src.indexOf('async function sendMonthlyReport(');
const normalizeName = s => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const bilanMagasinCode = b => b.magasin?.code || b.magasin_code || '?';
const H = new Function('_suiviBinding', 'OLIVIER_EMAIL', 'normalizeName', 'bilanMagasinCode', 'zimbraSendMail', src.slice(h0, h1) + '\nreturn { filtreMail, vuesAvecCles, vueStores, vueLibelles, vueBilans, vueRelabel };');
const listeV = [
  { email: 'leslie@oc.fr', categorie: 'animateur-reseau', recoit: true, mode: 'ar' },
  { email: 'vanessa@oc.fr', nom: 'Vanessa Baroukh', categorie: 'franchise', recoit: true, mode: 'vue', codes: ['247001', '247002'], perimetreLibelle: 'x' },
  { email: 'sacha@oc.fr', nom: 'Sacha Assola', categorie: 'direction', recoit: true, mode: 'vue', codes: [], perimetreLibelle: '' },
  { email: 'olivier@oc.fr', nom: 'Olivier', categorie: 'direction', recoit: true, mode: 'reseau' },
  { email: 'cecilia@oc.fr', nom: 'Cécilia', categorie: 'direction', recoit: false, mode: 'vue', codes: ['7001'] },
];
const Hh = H({ mailsDestinataires: async () => listeV }, OL, normalizeName, bilanMagasinCode, async () => {});
const fv = await Hh.filtreMail('bilan-hebdo');
assert.deepEqual(fv.reseau, ['olivier@oc.fr']);
assert.equal(fv.vues.length, 1, 'Sacha sans magasin et Cécilia décochée : pas de vue'); assert.equal(fv.vues[0].email, 'vanessa@oc.fr');
assert.equal(fv.arOk('vanessa@oc.fr'), false, 'une vue n\'est pas un animateur'); assert.equal(fv.arOk('leslie@oc.fr'), true);
const stores = [{ code: '1001', libelle: 'A', animateur: 'Leslie', animateurEmail: 'leslie@oc.fr' }, { code: '247001', libelle: 'F1', animateur: 'Vanessa Baroukh', animateurEmail: '' }, { code: '247002', libelle: 'F2', animateur: 'Vanessa Baroukh' }, { code: '9', libelle: 'Z', animateur: 'X' }];
Hh.vuesAvecCles(fv.vues, stores);
assert.equal(fv.vues[0].cle, 'Vanessa Baroukh (périmètre)', 'collision avec un vrai animateur : clé distincte');
const vs = Hh.vueStores(stores, fv.vues[0]);
assert.deepEqual(vs.map(x => x.code), ['247001', '247002']); assert.ok(vs.every(x => x.animateur === fv.vues[0].cle && x.animateurEmail === 'vanessa@oc.fr'));
assert.deepEqual(Hh.vueBilans([{ magasin: { code: '247001' } }, { magasin_code: '1001' }, { magasin: { code: '9' } }], fv.vues[0]).length, 1);
const libs = Hh.vueLibelles(stores, fv.vues[0]);
const rel = Hh.vueRelabel([{ libelle: 'F1', animateur: 'X' }, { libelle: 'A' }, { libelleMagasin: 'F2', libelle: 'entretien', animateur: 'Y' }], libs, fv.vues[0]);
assert.equal(rel.length, 2); assert.ok(rel.every(i => i.animateur === fv.vues[0].cle));
// ancien format de liste (sans « mode ») : comportement d'avant
const Hold = H({ mailsDestinataires: async () => [{ email: 'a@x', categorie: 'animateur-reseau', recoit: true }, { email: 'o@x', categorie: 'direction', recoit: true }] }, OL, normalizeName, bilanMagasinCode, async () => {});
const fo = await Hold.filtreMail('x'); assert.equal(fo.arOk('a@x'), true); assert.deepEqual(fo.reseau, ['o@x']); assert.deepEqual(fo.vues, []);
// relance de visite : chacun ne reçoit que SES magasins
const i0 = src.indexOf('async function sendVisitReminders('), i1 = src.indexOf('\nfunction stripJsonFences');
const mails = [];
const mkv = new Function('S', 'const { getMagasinsServerSide, getLastVisitMap, getLastObservationMap, computeOverdueStores, computeHealthDigest, getArEmail, zimbraSendMail, htmlOverdueSection, htmlHealthDigestSection, wrapEmailBody, filtreMail, envoyerReseau, OLIVIER_EMAIL } = S;\nreturn ' + src.slice(i0, i1));
const fn = mkv({ getMagasinsServerSide: async () => stores, getLastVisitMap: async () => ({}), getLastObservationMap: async () => ({}),
  computeOverdueStores: () => [{ code: '1001', libelle: 'A', animateur: 'Leslie' }, { code: '247001', libelle: 'F1', animateur: 'Vanessa Baroukh' }, { code: '9', libelle: 'Z', animateur: 'X' }],
  computeHealthDigest: async () => ({ digest: [{ code: '247002', libelle: 'F2', animateur: 'Vanessa Baroukh' }], noData: [] }),
  getArEmail: (st, ar) => (st.find(x => x.animateur === ar && x.animateurEmail) || {}).animateurEmail || null,
  zimbraSendMail: async (_e, m) => { mails.push(m.to + '|' + m.subject + '|' + m.bodyHtml); },
  htmlOverdueSection: l => 'R:' + l.map(x => x.libelle).join(','), htmlHealthDigestSection: l => 'D:' + l.map(x => x.libelle).join(','), wrapEmailBody: x => x,
  filtreMail: async () => ({ arOk: e => e === 'leslie@oc.fr', reseau: ['olivier@oc.fr'], vues: [{ nom: 'Vanessa', email: 'vanessa@oc.fr', codes: new Set(['247001', '247002']) }, { nom: 'Vide', email: 'vide@oc.fr', codes: new Set(['5555']) }] }),
  envoyerReseau: async (_e, f, m) => { f.reseau.forEach(to => mails.push(to + '|' + m.subject + '|RESEAU')); }, OLIVIER_EMAIL: OL });
await fn({});
const van = mails.find(m => m.startsWith('vanessa@oc.fr'));
assert.ok(van && van.includes('R:F1') && van.includes('D:F2'), 'franchisée : ses magasins');
assert.ok(!van.includes('Z') && !van.includes('R:A'), 'jamais les magasins des autres');
assert.ok(mails.some(m => m.startsWith('leslie@oc.fr|') && m.includes('R:A')), 'animateur inchangé');
assert.ok(!mails.some(m => m.startsWith('vide@oc.fr')), 'périmètre sans rien à signaler : pas de mail');
assert.ok(mails.some(m => m.startsWith('olivier@oc.fr') && m.includes('RESEAU')));
console.log('mails grille : OK');

// ── bilan hebdo : la génération ajoute les périmètres sans toucher aux données du réseau ──────────
const g0 = src.indexOf('async function generateWeeklyReport('), g1 = src.indexOf('\nfunction formatHumeur');
const mkg = new Function('S', 'const { getWeekData, getMagasinsServerSide, getStoreStatsMap, buildArStoreCoverage, findUnmatchedStoreStatsNames, getKaizenNotStartedByAR, getObservationsGroupedByAR, vuesAvecCles, vueLibelles, vueBilans, vueStores, normalizeName, resumeBilan, storeStatsSummaryText, formatObservationLine, extractJson } = S; const fetch = S.fetch;\nreturn ' + src.slice(g0, g1));
const st2 = [{ code: '1001', libelle: 'A', animateur: 'Leslie' }, { code: '247001', libelle: 'F1', animateur: 'Fr' }];
let prompt = '';
const gen = mkg({ getWeekData: async () => ({ from: 'a', to: 'b', bilans: [{ ar: 'Leslie', magasin: { code: '1001' } }, { ar: 'Fr', magasin: { code: '247001' } }], byAR: { Leslie: [{ ar: 'Leslie', magasin: { code: '1001' } }], Fr: [{ ar: 'Fr', magasin: { code: '247001' } }] } }),
  getMagasinsServerSide: async () => st2, getStoreStatsMap: async () => ({}), buildArStoreCoverage: (stores) => { const o = {}; stores.forEach(x => (o[x.animateur] ??= { withData: [], withoutData: [] }).withoutData.push(x.libelle)); return o; },
  findUnmatchedStoreStatsNames: () => [], getKaizenNotStartedByAR: async () => ({ Leslie: ['A'], Fr: ['F1'] }), getObservationsGroupedByAR: async () => ({ byAR: { Fr: [{ storeCode: '247001', texte: 't' }] } }),
  vuesAvecCles: H({}, OL, normalizeName, bilanMagasinCode, async () => {}).vuesAvecCles, vueLibelles: Hh.vueLibelles, vueBilans: Hh.vueBilans, vueStores: Hh.vueStores, normalizeName,
  resumeBilan: b => 'bilan ' + b.ar, storeStatsSummaryText: x => 'stat', formatObservationLine: o => 'obs ' + o.texte, extractJson: JSON.parse,
  fetch: async (_u, o) => { prompt = JSON.parse(o.body).messages[0].content; return { ok: true, json: async () => ({ content: [{ type: 'text', text: JSON.stringify({ Leslie: ['a'], Fr: ['b'], 'Mme X': ['c'] }) }] }) }; } });
const vx = [{ nom: 'Mme X', email: 'x@oc.fr', codes: new Set(['247001']) }];
const r = await gen({ ANTHROPIC_API_KEY: 'k' }, null, vx);
assert.deepEqual(Object.keys(r.byAR).sort(), ['Fr', 'Leslie'], 'le réseau ne contient pas les périmètres');
assert.deepEqual(Object.keys(r.byArBullets).sort(), ['Fr', 'Leslie']); assert.deepEqual(Object.keys(r.byVueBullets), ['Mme X']);
assert.deepEqual(Object.keys(r.coverage).sort(), ['Fr', 'Leslie']); assert.equal(r.byVue['Mme X'].length, 1);
assert.match(prompt, /=== Mme X \(1 bilan/); assert.match(prompt, /obs t/);
console.log('bilan hebdo (périmètres) : OK');
