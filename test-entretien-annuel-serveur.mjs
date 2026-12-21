// Test des routes /entretien-annuel/* avec une base SQLite en mémoire : node --experimental-sqlite test-entretien-annuel-serveur.mjs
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
  100: { matricule: '100', nom: 'ALTERNANT', prenom: 'Léa', poste: 'Opticien/Vendeur', entree: '2024-09-01', codes: ['1086'], stats: { obj: 200000, ca: 95000 } },
  200: { matricule: '200', nom: 'ABSENT', prenom: 'Max', poste: 'Opticien/Vendeur', entree: '2019-01-01', codes: ['1086'], stats: { obj: 200000, ca: 230000 } },
  300: { matricule: '300', nom: 'NORMAL', prenom: 'Zoé', poste: 'Opticien/Vendeur', entree: '2019-01-01', codes: ['1086'], stats: { obj: 200000, ca: 230000 } },
  400: { matricule: '400', nom: 'MUTE', prenom: 'Tom', poste: 'Opticien/Vendeur', entree: '2019-01-01', codes: ['1086'], stats: { obj: 100000, ca: 80000 } },
};
const magasins = { 1086: { objectif: 500000, ca: 460000 }, 1000: { objectif: 1000000, ca: 1100000 } };
const ctx0 = {
  env, corsHeaders: {}, storeSecret: 'S', magasins: async () => [{ code: '1086', libelle: 'NANTES - LA BEAUJOIRE', type: 'Succursale', animateur: 'Ar1' }, { code: '1000', libelle: 'AUTRE', type: 'Succursale', animateur: 'Ar1' }],
  suivi: { resultatsAnnuels: async () => ({ mois: '2026-12', annee: 2026, magasins, personnes }) },
  verifierAr: async s => s, autoriseMagasin: async (ar, code) => ar === 'Ar1' && ['1086', '1000'].includes(String(code)),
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

// Salaires (Olivier)
let r = await appel('salaires-import', 'ALL', { lignes: ['100', '200', '300', '400'].map(m => ({ matricule: m, nom: 'N' + m, prenom: 'P', magasin: 'NANTES', poste: 'OPT', heures: 39, salaire39: 2500, salaireTps: 2500, primeObj: 100 })) });
assert.equal(r.ok, true);

// Agenda RH : 11 mois ; alternante 9 j d'école / mois ; Max 12 j de maladie + 20 j de congés payés ; Zoé 3 j de maladie ; Tom rien
const lignesMois = mois => [
  { Matricule: '0000000100', 'Journée école': 9 }, { Matricule: '0000000200', 'Absence maladie': mois === '2026-03' ? 12 : 0, 'Congés payes': 2 },
  { Matricule: '0000000300', 'Absence maladie': mois === '2026-03' ? 3 : 0 }, { Matricule: '0000000400' },
];
for (let m = 1; m <= 11; m++) { const mois = '2026-' + String(m).padStart(2, '0'); await enregistrerAgendaJours(DB, mois, 30, lignesMois(mois)); }

r = await appel('calcul', 'ALL'); assert.equal(r.ok, true);
const L = m => r.lignes.find(l => l.matricule === m);
// alternante : présence 1 − 99/(330×5/7=235,7) = 0,58 ; objectif 200000 × 0,5 (magasin 500 k€) × 0,58 = 58000 ; CA projeté 95000 × 12/12 → atteint
ok(L('100').agenda.tauxPresence, 0.58); ok(L('100').resultats.objectifProrata, 58000); assert.equal(L('100').resultats.caPersoAtteint, true); ok(L('100').calcul.montant, 150 * 0.58);
// Max : 12 jours d'absence (≥ 10) → réduction ; congés payés non comptés ; pas alternant
assert.equal(L('200').agenda.absenceRetenue, true); ok(L('200').agenda.joursAbsence, 12); assert.equal(L('200').agenda.tauxPresence, null); assert.ok(L('200').calcul.montant < 150 && L('200').calcul.montant > 100);
// Zoé : 3 jours seulement → aucune réduction
assert.equal(L('300').agenda.absenceRetenue, false); ok(L('300').calcul.montant, 150);
assert.deepEqual(r.moisAgenda.length, 11); assert.equal(r.reglages.seuilAbsenceJours, 10);

// Réglages : seuil d'absence relevé à 20 jours → Max n'est plus réduit ; réservé à Olivier
r = await appel('reglages', 'Ar1'); assert.equal(r.status, 403);
r = await appel('reglages', 'ALL'); assert.equal(r.ok, true); assert.deepEqual(r.agenda.manquants, ['2026-12']); assert.ok(r.reglages.typesAbsence.includes('Absence maladie'));
r = await appel('reglages', 'ALL', { reglages: { seuilMoyenne: 270000, seuilAbsenceJours: 20, typesAbsence: ['Absence maladie'] } }); assert.equal(r.ok, true);
r = await appel('calcul', 'ALL'); ok(r.lignes.find(l => l.matricule === '200').calcul.montant, 150); assert.equal(r.reglages.seuilMoyenne, 270000);
r = await appel('reglages', 'ALL', { reglages: { seuilMoyenne: 275000, seuilAbsenceJours: 10, typesAbsence: ['Absence maladie'] } }); assert.equal(r.ok, true);
r = await appel('reglages', 'ALL', { reglages: { seuilMoyenne: -1, seuilAbsenceJours: 10, typesAbsence: [] } }); assert.equal(r.status, 400);

// Cases « déjà proratisés » (toute personne du périmètre) : taille puis présence
r = await appel('options-magasin', 'Ar1', { code: '1086', proratiseTaille: true, proratisePresence: false }); assert.equal(r.ok, true);
r = await appel('calcul', 'ALL'); ok(r.lignes.find(l => l.matricule === '100').resultats.objectifProrata, 200000 * 0.58); assert.equal(r.lignes.find(l => l.matricule === '100').resultats.caPersoAtteint, false);
r = await appel('options-magasin', 'Ar1', { code: '1086', proratiseTaille: true, proratisePresence: true }); r = await appel('calcul', 'ALL'); ok(r.lignes.find(l => l.matricule === '100').resultats.objectifProrata, 200000);
r = await appel('options-magasin', 'Ar1', { code: '9999', proratiseTaille: true }); assert.equal(r.status, 403); // hors périmètre
await appel('options-magasin', 'Ar1', { code: '1086', proratiseTaille: false, proratisePresence: false });

// Mutation : Tom 4 mois à 1000 (CA 1,1 M€ / obj 1 M€), 8 mois à 1086 (la ligne du magasin actuel peut être omise → complétée)
r = await appel('mutation', 'Ar1', { code: '1086', matricule: '400', lignes: [{ code: '1000', mois: 4 }] }); assert.equal(r.ok, true);
r = await appel('calcul', 'ALL'); let t = r.lignes.find(l => l.matricule === '400');
assert.equal(t.resultats.mutation, true); ok(t.resultats.objectifMagasin, Math.round(4 / 12 * 1000000 + 8 / 12 * 500000)); ok(t.resultats.caMagasin, Math.round(4 / 12 * 1100000 + 8 / 12 * 460000));
r = await appel('mutation', 'Ar1', { code: '1086', matricule: '400', lignes: [{ code: '1000', mois: 13 }] }); assert.equal(r.status, 400);
r = await appel('mutation', 'Ar1', { code: '1086', matricule: '400', lignes: [{ code: '7777', mois: 3 }] }); assert.equal(r.status, 400);
r = await appel('mutation', 'Ar1', { code: '1086', matricule: '400', lignes: [] }); r = await appel('calcul', 'ALL'); assert.equal(r.lignes.find(l => l.matricule === '400').resultats.mutation, false);

// Forçage : Olivier seul, motif obligatoire, hors enveloppe
r = await appel('forcage', 'Ar1', { matricule: '300', fixe: 50, motif: 'x' }); assert.equal(r.status, 403);
r = await appel('forcage', 'ALL', { matricule: '300', fixe: 50, prime: 10 }); assert.equal(r.status, 400);
r = await appel('forcage', 'ALL', { matricule: '300', fixe: 50, prime: 10, motif: 'Cas non prévu' }); assert.equal(r.ok, true);
r = await appel('calcul', 'ALL'); t = r.lignes.find(l => l.matricule === '300'); ok(t.calcul.montant, 60); assert.equal(t.calcul.forcage.motif, 'Cas non prévu'); ok(t.calcul.calculeAvantForcage.montant, 150);
r = await appel('equipe?code=1086&vue=manager', 'Ar1'); assert.equal(r.ok, true);
const e300 = r.equipe.find(x => x.matricule === '300'); assert.deepEqual(e300.forcage, { actif: true }); ok(e300.augmentation.montant, 60);
assert.ok(r.equipe.find(x => x.matricule === '100').prorata.tauxPresence > 0.5); assert.deepEqual(r.options, { proratise_taille: 0, proratise_presence: 0 });
r = await appel('forcage', 'ALL', { matricule: '300', supprimer: true }); r = await appel('calcul', 'ALL'); ok(r.lignes.find(l => l.matricule === '300').calcul.montant, 150);

// Cas particulier : mail à Olivier
r = await appel('cas-particulier', 'Ar1', { code: '1086', matricule: '300', nom: 'Zoé NORMAL', texte: 'Changement de poste en juin' }); assert.equal(r.ok, true);
assert.equal(mails.length, 1); assert.equal(mails[0].to, 'olivier@example.org'); assert.ok(/Changement de poste/.test(mails[0].bodyHtml));
r = await appel('cas-particulier', 'Ar1', { code: '1086', matricule: '300', texte: '' }); assert.equal(r.status, 400);

// Remise à zéro des tests : efface aussi cases, mutations, forçages
await appel('options-magasin', 'Ar1', { code: '1086', proratiseTaille: true }); await appel('forcage', 'ALL', { matricule: '300', fixe: 5, motif: 'm' });
r = await appel('reinitialiser', 'ALL', { confirmation: 'EFFACER' }); assert.equal(r.ok, true);
assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM ea_forcages').get().n, 0); assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM ea_options_magasin').get().n, 0);
console.log('Serveur entretien annuel : OK');

// Export : objectif 2027 saisi, statut et validation joints à chaque ligne du calcul
{
  await appel('saisie', 'ALL', { code: '1086', matricule: '300', parAr: true, objectif2027: 250000 });
  const x = await appel('calcul', 'ALL'); const l = x.lignes.find(y => y.matricule === '300');
  assert.equal(l.saisieExport.objectif2027, 250000); assert.equal(l.saisieExport.statut, 'brouillon'); assert.equal(l.saisieExport.valide, false);
  console.log('Export objectifs OK');
}

// Accès du manager par le poste magasin (X-Magasin-Session) : son magasin seulement, vue manager, jamais de salaire ni de droits d'AR
{
  const ctxM = { ...ctx0, verifierAr: async () => null, verifierMagasin: async t => t === 'TOK1086' ? '1086' : null };
  const appelM = async (chemin, corps, methode, tok = 'TOK1086') => {
    const url = new URL('https://x/entretien-annuel/' + chemin); const m = methode || (corps ? 'POST' : 'GET');
    const request = new Request(url, { method: m, headers: { 'X-Store-Token': 'S', 'X-Magasin-Session': tok, 'Content-Type': 'application/json' }, body: corps ? JSON.stringify(corps) : undefined });
    const r = await traiterEntretienAnnuel({ ...ctxM, request, url }); return { status: r.status, ...(await r.json()) };
  };
  let x = await appelM('equipe?code=1086&vue=ar'); assert.equal(x.status, 200); assert.equal(x.vue, 'manager'); assert.ok(x.equipe.every(l => l.salaireAr === null)); assert.equal(x.enveloppe, null);
  assert.ok(!x.equipe.some(l => String(l.poste).toLowerCase().includes('manager')));
  assert.equal((await appelM('equipe?code=1000')).status, 403);              // autre magasin
  assert.equal((await appelM('equipe?code=1086', null, 'GET', 'FAUX')).status, 401);   // mauvais jeton
  assert.equal((await appelM('calcul')).status, 403); assert.equal((await appelM('reglages')).status, 403); assert.equal((await appelM('forcage', { code: '1086', matricule: '300', fixe: 10, prime: 0, motif: 'x' })).status, 403);
  assert.equal((await appelM('valider', { code: '1086' })).status, 403); assert.equal((await appelM('enveloppe', { code: '1086', matricule: '300', fixe: 1, prime: 1 })).status, 403);
  x = await appelM('saisie', { code: '1086', matricule: '300', objectif2027: 260000, parAr: true }); assert.equal(x.status, 200);
  assert.equal((await appelM('saisie', { code: '1000', matricule: '300', objectif2027: 1 })).status, 403);        // autre magasin
  assert.equal((await appelM('mutation', { code: '1086', matricule: '999999', lignes: [] })).status, 403);       // personne d'un autre magasin
  x = await appelM('cas-particulier', { code: '1086', matricule: '300', nom: 'Zoé NORMAL', texte: 'cas de test' }); assert.equal(x.status, 200);
  x = await appelM('options-magasin', { code: '1086', proratiseTaille: false, proratisePresence: false }); assert.equal(x.status, 200);
  // session AR périmée + poste enregistré sur le même navigateur : 401 (reconnexion), pas « manager »
  const urlP = new URL('https://x/entretien-annuel/salaires-import');
  const rp = await traiterEntretienAnnuel({ ...ctxM, url: urlP, request: new Request(urlP, { method: 'POST', headers: { 'X-Store-Token': 'S', 'X-AR-Session': 'PERIMEE', 'X-Magasin-Session': 'TOK1086', 'Content-Type': 'application/json' }, body: '{}' }) });
  assert.equal(rp.status, 401);
  assert.equal((await appelM('mouvement', { code: '1086', matricule: '300', contrat2027: 'manager' })).status, 403);   // changements de janvier 2027 : AR / Olivier seulement
  assert.equal((await appelM('passe-manager', { code: '1086', matricule: '300', actif: true })).status, 403);          // « passé manager en 2026 » : AR / Olivier seulement
  console.log('Accès manager OK');
}

// Import des salaires : cumul des primes brutes (col. K) et total des jours d'absence 2026 (col. J) conservés et servis à l'AR / Olivier
{
  await appel('salaires-import', 'ALL', { source: 'succursales', lignes: [{ matricule: '300', nom: 'X', heures: 39, salaire39: 2000, salaireTps: 2000, primeObj: 100, cumulPrimes: 1234.5, joursAbsenceRh: 7 }] });
  const e = await appel('equipe?code=1086&vue=ar', 'ALL'); const z = e.equipe.find(x => x.matricule === '300');
  assert.equal(z.salaireAr.cumulPrimes, 1234.5); assert.equal(z.salaireAr.joursAbsenceRh, 7);
  console.log('Import cumul primes / absences OK');
}

// Janvier 2027 : changement de poste (contrat) et changement de magasin
{
  let e = await appel('equipe?code=1086&vue=ar', 'ALL'); let z = e.equipe.find(x => x.matricule === '300');
  const posteAvant = z.poste, mgrAvant = z.manager2027;
  await appel('mouvement', 'ALL', { code: '1086', matricule: '300', contrat2027: 'manager' });
  e = await appel('equipe?code=1086&vue=ar', 'ALL'); z = e.equipe.find(x => x.matricule === '300');
  assert.equal(z.manager2027, true); assert.equal(z.mouvement.contrat2027, 'manager'); assert.equal(z.poste, posteAvant);
  e = await appel('equipe?code=1086&vue=manager', 'ALL'); assert.ok(!e.equipe.some(x => x.matricule === '300'));          // un futur manager se traite avec l'AR
  await appel('mouvement', 'ALL', { code: '1086', matricule: '300', contrat2027: '' });
  e = await appel('equipe?code=1086&vue=ar', 'ALL'); z = e.equipe.find(x => x.matricule === '300'); assert.equal(z.manager2027, mgrAvant); assert.equal(z.mouvement, null);
  // changement de magasin
  let x = await appel('mouvement', 'ALL', { code: '1086', matricule: '300', nouveauCode: '1000' }); assert.equal(x.ok, true);
  e = await appel('equipe?code=1086&vue=ar', 'ALL'); assert.ok(!e.equipe.some(y => y.matricule === '300'));
  e = await appel('equipe?code=1000&vue=ar', 'ALL'); z = e.equipe.find(y => y.matricule === '300'); assert.ok(z, 'arrivée dans le nouveau magasin'); assert.equal(z.arriveDe, '1086');
  assert.equal((await appel('mouvement', 'ALL', { code: '1000', matricule: '300', nouveauCode: '9999' })).ok, false);        // magasin inconnu
  x = await appel('mouvement', 'ALL', { code: '1000', matricule: '300', nouveauCode: '' }); assert.equal(x.ok, true);        // annulation depuis le nouveau magasin
  e = await appel('equipe?code=1086&vue=ar', 'ALL'); assert.ok(e.equipe.some(y => y.matricule === '300'));
  e = await appel('equipe?code=1000&vue=ar', 'ALL'); assert.ok(!e.equipe.some(y => y.matricule === '300'));
  console.log('Mouvements janvier 2027 OK');
}

// 21/12 : « passé manager en 2026 » (calcul collaborateur) et forçage d'une personne arrivée en cours d'année
{
  personnes[500] = { matricule: '500', nom: 'PROMU', prenom: 'Eva', poste: 'Manager', entree: '2018-01-01', codes: ['1086'], stats: { obj: 200000, ca: 230000 } };
  personnes[600] = { matricule: '600', nom: 'ARRIVEE', prenom: 'Noa', poste: 'Opticien/Vendeur', entree: '2026-06-01', codes: ['1086'], stats: { obj: 200000, ca: 90000 } };
  await appel('salaires-import', 'ALL', { source: 'succursales', lignes: ['500', '600'].map(m => ({ matricule: m, nom: 'N' + m, prenom: 'P', magasin: 'NANTES', poste: m === '500' ? 'MANAGER' : 'OPT', heures: 39, salaire39: 3000, salaireTps: 3000, primeObj: 100 })) });
  let x = await appel('calcul', 'ALL'); let l = x.lignes.find(y => y.matricule === '500');
  assert.equal(l.calcul.famille, 'manager'); ok(l.calcul.montant, 40); assert.equal(l.passeManager, false);          // calculé comme un manager : CA magasin non atteint → cas 2, CA personnel seul = 40 €
  assert.equal((await appel('passe-manager', 'Ar1', { code: '1086', matricule: '300', actif: true })).status, 400);   // réservé aux postes Manager
  assert.equal((await appel('passe-manager', 'Ar1', { code: '1000', matricule: '500', actif: true })).status, 404);   // hors équipe
  x = await appel('passe-manager', 'Ar1', { code: '1086', matricule: '500', actif: true }); assert.equal(x.ok, true);
  x = await appel('calcul', 'ALL'); l = x.lignes.find(y => y.matricule === '500');
  assert.equal(l.passeManager, true); assert.equal(l.calcul.famille, 'collab'); assert.equal(l.calcul.cas, 1); ok(l.calcul.montant, 150); ok(l.calcul.plafond, 4000); assert.equal(l.calcul.primeManagerCA, 0);
  assert.ok(l.calcul.alertes.some(a => /Passé\(e\) manager en 2026/.test(a)));
  let e = await appel('equipe?code=1086&vue=ar', 'ALL'); let z = e.equipe.find(y => y.matricule === '500');
  assert.equal(z.passeManager, true); assert.equal(z.manager, true); assert.equal(z.manager2027, true);          // reste le manager du magasin, contrat 2027 manager
  assert.equal(z.gratifications.labelCas1, "Cas 1 : l'objectif de CA personnel est réalisé"); ok(z.augmentation.montant, 150);
  await appel('passe-manager', 'ALL', { code: '1086', matricule: '500', actif: false });
  x = await appel('calcul', 'ALL'); ok(x.lignes.find(y => y.matricule === '500').calcul.montant, 40);
  // arrivée en cours d'année : pas d'augmentation, mais Olivier peut forcer un montant
  e = await appel('equipe?code=1086&vue=manager', 'Ar1'); z = e.equipe.find(y => y.matricule === '600'); assert.equal(z.nouveau, true); assert.equal(z.augmentation, null);
  x = await appel('calcul', 'ALL'); l = x.lignes.find(y => y.matricule === '600'); assert.equal(l.calcul.eligible, false);
  x = await appel('forcage', 'ALL', { matricule: '600', fixe: 30, prime: 10, motif: 'Arrivé en mars avec reprise d\'ancienneté' }); assert.equal(x.ok, true);
  x = await appel('calcul', 'ALL'); l = x.lignes.find(y => y.matricule === '600'); assert.equal(l.calcul.eligible, true); ok(l.calcul.montant, 40);
  e = await appel('equipe?code=1086&vue=manager', 'Ar1'); z = e.equipe.find(y => y.matricule === '600'); assert.deepEqual(z.forcage, { actif: true }); ok(z.augmentation.montant, 40);
  // remise à zéro des tests
  await appel('passe-manager', 'ALL', { code: '1086', matricule: '500', actif: true });
  await appel('reinitialiser', 'ALL', { confirmation: 'EFFACER' }); assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM ea_passe_manager').get().n, 0);
  console.log('Passé manager 2026 / arrivée en cours d\'année OK');
}

// 21/12 : moyenne avec l'objectif du manager, objectif minimum 220 000 € (blocage + dérogation d'Olivier)
{
  const SIG = 'data:image/png;base64,AAAA';
  let e = await appel('equipe?code=1086&vue=ar', 'ALL'); const membresMag = e.equipe.filter(y => !y.manuel);
  const man = membresMag.find(y => y.manager2027); assert.ok(man, 'un manager dans l\'équipe');
  for (const y of membresMag) await appel('saisie', 'ALL', { code: '1086', matricule: y.matricule, parAr: true, objectif2027: y.matricule === man.matricule ? 200000 : 500000 });
  e = await appel('equipe?code=1086&vue=ar', 'ALL'); const n = membresMag.length;
  assert.equal(e.moyenne.valeur, Math.round((500000 * (n - 1) + 200000) / n));                                         // manager compris dans la moyenne
  assert.equal(e.moyenne.minimum, 220000); assert.deepEqual(e.moyenne.sousMin.map(x => x.matricule), [man.matricule]);
  assert.equal(e.moyenne.ok, false);
  let x = await appel('valider', 'Ar1', { code: '1086', signatureAr: SIG }); assert.equal(x.status, 409);               // validation bloquée sous le minimum
  assert.match(x.error, /minimum de 220000/);
  x = await appel('derogation-demande', 'Ar1', { code: '1086', motif: 'Manager à mi-temps sur le site' }); assert.equal(x.ok, true);
  x = await appel('valider', 'Ar1', { code: '1086', signatureAr: SIG }); assert.equal(x.status, 409);                  // demande en attente : toujours bloqué
  await appel('derogation-decision', 'ALL', { code: '1086', accord: true });
  x = await appel('valider', 'Ar1', { code: '1086', signatureAr: SIG }); assert.equal(x.ok, true);                     // dérogation d'Olivier : validation possible
  await appel('rouvrir', 'ALL', { code: '1086' });
  // un objectif relevé n'est plus sous le minimum ; une dégradation (2e personne sous le minimum) exige un nouvel accord
  const autre = membresMag.find(y => y.matricule !== man.matricule && !(y.prorata && y.prorata.tauxPresence != null)) || membresMag.find(y => y.matricule !== man.matricule);
  await appel('saisie', 'ALL', { code: '1086', matricule: autre.matricule, parAr: true, objectif2027: 10000 });
  e = await appel('equipe?code=1086&vue=ar', 'ALL'); assert.equal(e.moyenne.sousMin.length, 2); assert.equal(e.moyenne.ok, false);
  await appel('saisie', 'ALL', { code: '1086', matricule: autre.matricule, parAr: true, objectif2027: 500000 });
  await appel('reinitialiser', 'ALL', { confirmation: 'EFFACER' });
  console.log('Moyenne avec manager / objectif minimum OK');
}

{
  // 21/12 : enveloppe utilisable après validation + clôture = mail à Olivier avec ce qui est nouveau / modifié / retiré
  let e = await appel('equipe?code=1086&vue=ar', 'ALL');
  const p = e.equipe.find(x => x.enveloppeMarges && x.enveloppeMarges.eligible && (x.enveloppeMarges.fixe == null || x.enveloppeMarges.fixe >= 2) && (x.enveloppeMarges.prime == null || x.enveloppeMarges.prime >= 2));
  assert.ok(p, 'une personne éligible à l\'enveloppe');
  assert.equal((await appel('enveloppe-cloture', 'ALL', { code: '1086' })).status, 409); // rien à envoyer
  await appel('enveloppe', 'ALL', { code: '1086', matricule: p.matricule, fixe: 20, prime: 5 });
  e = await appel('equipe?code=1086&vue=ar', 'ALL');
  assert.equal(e.equipe.find(x => x.matricule === p.matricule).enveloppeStatut, 'a_envoyer'); assert.equal(e.enveloppe.enAttenteRh, 1);
  // validation de l'équipe puis enveloppe encore modifiable (non bloquant)
  const v = await appel('valider', 'ALL', { code: '1086', signature: 'data:image/png;base64,AAAA' });
  const apresValidation = await appel('enveloppe', 'ALL', { code: '1086', matricule: p.matricule, fixe: 30, prime: 5 });
  assert.ok(apresValidation.ok || v.status !== 200, 'enveloppe modifiable après validation');
  const avant = mails.length;
  let c = await appel('enveloppe-cloture', 'ALL', { code: '1086' }); assert.ok(c.ok, JSON.stringify(c)); assert.equal(c.nb, 1);
  assert.equal(mails.length, avant + 1); assert.equal(mails[mails.length - 1].to, 'olivier@example.org'); assert.match(mails[mails.length - 1].bodyHtml, /Nouveau/);
  e = await appel('equipe?code=1086&vue=ar', 'ALL'); assert.equal(e.equipe.find(x => x.matricule === p.matricule).enveloppeStatut, 'envoye'); assert.equal(e.enveloppe.enAttenteRh, 0); assert.ok(e.enveloppe.dernierEnvoiRh);
  assert.equal((await appel('enveloppe-cloture', 'ALL', { code: '1086' })).status, 409);
  await appel('enveloppe', 'ALL', { code: '1086', matricule: p.matricule, fixe: 10, prime: 5 });
  c = await appel('enveloppe-cloture', 'ALL', { code: '1086' }); assert.ok(c.ok); assert.match(mails[mails.length - 1].bodyHtml, /Modifié/);
  await appel('enveloppe', 'ALL', { code: '1086', matricule: p.matricule, fixe: 0, prime: 0 });
  c = await appel('enveloppe-cloture', 'ALL', { code: '1086' }); assert.ok(c.ok); assert.match(mails[mails.length - 1].bodyHtml, /Retiré/);
  await appel('reinitialiser', 'ALL', { confirmation: 'EFFACER' });
  console.log('Enveloppe : clôture et mail à Olivier OK');
}

{
  // 21/12 : collaborateur sur plusieurs magasins : défaut = 1er magasin ; magasin retenu ; répartition en %
  personnes[700] = { matricule: '700', nom: 'DOUBLE', prenom: 'Lou', poste: 'Opticien/Vendeur', entree: '2019-01-01', codes: ['1086', '1000'], stats: { obj: 200000, ca: 230000 } };
  const lire = async () => (await appel('equipe?code=1086&vue=ar', 'ALL')).equipe.find(x => x.matricule === '700');
  let l = await lire(); assert.ok(l.multiMagasins && l.multiMagasins.codes.length === 2); assert.equal(l.multiMagasins.choix, null);
  const objDefaut = l.resultats.objectifMagasin;
  let x = await appel('multi-magasins', 'Ar1', { code: '1086', matricule: '700', mode: 'retenu', choix: '1000' }); assert.ok(x.ok, JSON.stringify(x));
  l = await lire(); assert.equal(l.multiMagasins.choix.code, '1000'); assert.notEqual(l.resultats.objectifMagasin, objDefaut);
  assert.equal((await appel('multi-magasins', 'Ar1', { code: '1086', matricule: '700', mode: 'retenu', choix: '9999' })).status, 400);
  assert.equal((await appel('multi-magasins', 'Ar1', { code: '1086', matricule: '700', mode: 'repartition', parts: [{ code: '1086', part: 60 }, { code: '1000', part: 30 }] })).status, 400);
  x = await appel('multi-magasins', 'Ar1', { code: '1086', matricule: '700', mode: 'repartition', parts: [{ code: '1086', part: 60 }, { code: '1000', part: 40 }] }); assert.ok(x.ok, JSON.stringify(x));
  l = await lire(); assert.equal(l.multiMagasins.choix.mode, 'repartition');
  assert.ok(l.resultats.objectifMagasin > 500000 * 0.99 && l.resultats.objectifMagasin < 1000000, 'objectif pondéré entre les deux magasins : ' + l.resultats.objectifMagasin);
  assert.equal((await appel('multi-magasins', 'Ar1', { code: '1086', matricule: '300', mode: 'retenu', choix: '1086' })).status, 400); // un seul magasin
  x = await appel('multi-magasins', 'Ar1', { code: '1086', matricule: '700', mode: 'defaut' }); assert.ok(x.ok);
  l = await lire(); assert.equal(l.multiMagasins.choix, null); assert.equal(l.resultats.objectifMagasin, objDefaut);
  delete personnes[700];
  await appel('reinitialiser', 'ALL', { confirmation: 'EFFACER' });
  console.log('Plusieurs magasins : choix et répartition OK');
}
