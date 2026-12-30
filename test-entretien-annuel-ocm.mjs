// Entretien annuel : OC Mobile (camions) : node --experimental-sqlite test-entretien-annuel-ocm.mjs
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { traiterEntretienAnnuel, enregistrerAgendaJours } from './entretien-annuel.js';

const raw = new DatabaseSync(':memory:');
class Stmt { constructor(sql) { this.sql = sql; this.a = []; } bind(...a) { this.a = a; return this; }
  async run() { raw.prepare(this.sql).run(...this.a); return {}; }
  async all() { return { results: raw.prepare(this.sql).all(...this.a).map(x => ({ ...x })) }; }
  async first() { const x = raw.prepare(this.sql).get(...this.a); return x ? { ...x } : null; } }
const DB = { prepare: sql => new Stmt(sql), batch: async st => { for (const s of st) await s.run(); return []; } };
const env = { DB };

const mails = [];
const personnes = {
  500: { matricule: '500', nom: 'CAMION', prenom: 'Ana', poste: 'Opticien/Vendeur', entree: '2019-01-01', codes: ['1086', '1301'], stats: { obj: 275000, ca: 280000 } },
  600: { matricule: '600', nom: 'SEUL', prenom: 'Bob', poste: 'Opticien/Vendeur', entree: '2019-01-01', codes: ['1301'], stats: { obj: 275000, ca: 270000 } },
  700: { matricule: '700', nom: 'MAGASIN', prenom: 'Cléo', poste: 'Opticien/Vendeur', entree: '2019-01-01', codes: ['1086'], stats: { obj: 275000, ca: 140000 } },
};
const magasins = { 1086: { objectif: 500000, ca: 460000 }, 1301: { objectif: 300000, ca: 320000 } };
const ctx0 = {
  env, corsHeaders: {}, storeSecret: 'S', magasins: async () => [{ code: '1086', libelle: 'NANTES - LA BEAUJOIRE', type: 'Succursale', animateur: 'Ar1' }],
  suivi: { resultatsAnnuels: async () => ({ mois: '2026-12', annee: 2026, magasins, personnes, ocm: [{ code: '1301', libelle: 'OC MOBILE NANTES' }] }) },
  verifierAr: async s => s, autoriseMagasin: async (ar, code) => ar === 'Ar1' && ['1086', '1301'].includes(String(code)),
  envoyerMailSimple: async o => { mails.push(o); }, emailOlivier: 'olivier@example.org',
};
const appel = async (chemin, session, corps, methode) => {
  const url = new URL('https://x/entretien-annuel/' + chemin);
  const m = methode || (corps ? 'POST' : 'GET');
  const request = new Request(url, { method: m, headers: { 'X-Store-Token': 'S', 'X-AR-Session': session, 'Content-Type': 'application/json' }, body: corps ? JSON.stringify(corps) : undefined });

  const r = await traiterEntretienAnnuel({ ...ctx0, request, url });
  return { status: r.status, ...(await r.json()) };
};
const ok = (a, b) => assert.ok(Math.abs(a - b) < 0.011, a + ' ≠ ' + b);
let r = await appel('calcul', 'ALL'); assert.equal(r.ok, true);
const L = m => r.lignes.find(l => l.matricule === m);
assert.deepEqual(r.ocm, [{ code: '1301', libelle: 'OC MOBILE NANTES' }]);
// Ana (magasin + camion) : évaluée sur le camion par défaut ; résultats 2026 comme pour un magasin (objectif du camion 300 000 € → prorata 0,3 sur l'objectif individuel)
assert.equal(L('500').magasin, 'OC MOBILE NANTES'); assert.equal(L('500').resultats.objectifMagasin, 300000);
ok(L('500').resultats.prorata, 0.3); ok(L('500').resultats.objectifProrata, 82500); assert.equal(L('500').resultats.caPersoAtteint, true); assert.equal(L('500').resultats.caMagasinAtteint, true);
// Bob (camion seulement) : présent dans le calcul ; 270 000 € < 275 000 € : objectif non atteint
assert.ok(L('600')); ok(L('600').resultats.objectifProrata, 82500); assert.equal(L('600').resultats.caPersoAtteint, true);
// 30/12/2026 : camion de Nantes = contrat 2026 « Manager OCM » (CA du camion, 33 demi-journées, indus à renseigner) ; Ana évaluée sur le camion aussi ; Cléo (magasin) garde le contrat normal
assert.equal(L('600').calcul.famille, 'ocm'); assert.equal(L('600').resultats.demiJournees, 33); assert.equal(L('600').calcul.cas, 1); assert.equal(L('600').calcul.montant, 220);
assert.equal(L('500').calcul.famille, 'ocm'); assert.equal(L('700').calcul.famille, 'collab'); assert.equal(L('700').resultats.contratOcm, undefined);
// Cléo (magasin seul, objectif 500 000 € → prorata 0,5) : règle inchangée
ok(L('700').resultats.prorata, 0.5); ok(L('700').resultats.objectifProrata, 137500); assert.equal(L('700').resultats.caPersoAtteint, true);
// Écran d'équipe du magasin : Ana y figure avec le choix « magasin / camion » libellé
r = await appel('equipe?code=1086', 'Ar1'); assert.equal(r.ok, true);
const ana = r.equipe.find(x => x.matricule === '500'); assert.ok(ana); assert.deepEqual(ana.ocm, { code: '1301', libelle: 'OC MOBILE NANTES' }); assert.equal(r.equipe.find(x => x.matricule === '700').ocm, null);
assert.deepEqual(ana.multiMagasins.codes.map(c => c.libelle), ['NANTES - LA BEAUJOIRE', 'OC MOBILE NANTES']);
// Choix de l'équipe : répartition 50 / 50 magasin / camion → prorata (0,5 magasin, 0,3 camion) = 0,4
r = await appel('multi-magasins', 'Ar1', { code: '1086', matricule: '500', mode: 'repartition', parts: [{ code: '1086', part: 50 }, { code: '1301', part: 50 }] });
assert.equal(r.ok, true);
r = await appel('calcul', 'ALL');
ok(r.lignes.find(l => l.matricule === '500').resultats.prorata, 0.4);
// Choix « magasin retenu » = le magasin : prorata 0,5
r = await appel('multi-magasins', 'Ar1', { code: '1086', matricule: '500', mode: 'retenu', choix: '1086' }); assert.equal(r.ok, true);
r = await appel('calcul', 'ALL'); const a2 = r.lignes.find(l => l.matricule === '500');
assert.equal(a2.magasin, 'NANTES - LA BEAUJOIRE'); ok(a2.resultats.prorata, 0.5);
// Moyenne 2027 : Ana répartie 40 % magasin / 60 % camion compte pour 0,4 dans la moyenne du magasin ; Cléo (seule) compte pour 1
await appel('multi-magasins', 'Ar1', { code: '1086', matricule: '500', mode: 'repartition', parts: [{ code: '1086', part: 40 }, { code: '1301', part: 60 }] });
await appel('saisie', 'ALL', { code: '1086', matricule: '500', parAr: true, objectif2027: 200000 });
await appel('saisie', 'ALL', { code: '1086', matricule: '700', parAr: true, objectif2027: 300000 });
r = await appel('equipe?code=1086', 'Ar1');
assert.equal(r.moyenne.n, 2); assert.equal(r.moyenne.valeur, Math.round((200000 * 0.4 + 300000) / 1.4)); // 271 429 €
// Sans répartition : moyenne simple (250 000 €)
await appel('multi-magasins', 'Ar1', { code: '1086', matricule: '500', mode: 'defaut' });
r = await appel('equipe?code=1086', 'Ar1'); assert.equal(r.moyenne.valeur, 250000);
console.log('entretien annuel OC Mobile : OK');
