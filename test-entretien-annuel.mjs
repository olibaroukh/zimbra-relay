// Tests du calcul d'augmentation : node test-entretien-annuel.mjs  (ajoute --excel chemin.xlsx pour balayer le tableau réel)
import assert from 'node:assert/strict';
import { calculer, PARAMS, POSTE_EXCEL } from './entretien-annuel-calcul.js';

const opt = { poste: 'Opticien/Vendeur', entree: '2020-01-01', heures: 39, salaire39: 2500, salaireTpsTravail: 2500, primeObj: 100 };
const ok = (a, b) => assert.ok(Math.abs(a - b) < 0.011, a + ' ≠ ' + b);

// Collaborateur cas 1 : 150 € → 105 fixe + 45 prime
let r = calculer(opt, { caPersoAtteint: true });
assert.equal(r.cas, 1); ok(r.montant, 150); ok(r.augFixe39, 105); ok(r.augPrime, 45); ok(r.nouveauSalaire39, 2605); ok(r.nouvellePrimeObj, 145);
// Collaborateur cas 2 : magasin (40) + stats 3/5 (30) = 70
r = calculer(opt, { caPersoAtteint: false, caMagasinAtteint: true, statsOk: 3 }); ok(r.montant, 70);
r = calculer(opt, { caPersoAtteint: false, caMagasinAtteint: true, statsOk: 2 }); ok(r.montant, 40);
r = calculer(opt, { caPersoAtteint: false, caMagasinAtteint: false, statsOk: 5 }); ok(r.montant, 30);
// Manager cas 1 : 220 ; cas 2 : 40 + 40 + 20 = 100
const man = { poste: 'Manager', entree: '2015-01-01', heures: 39, salaire39: 3000, salaireTpsTravail: 3000, primeObj: 200 };
r = calculer(man, { caMagasinAtteint: true, caEncaisseTTC: 1200000 }); ok(r.montant, 220); ok(r.primeManagerCA, 1200);
r = calculer(man, { caMagasinAtteint: false, caPersoAtteint: true, statsOk: 6, mystere: 70 }); ok(r.montant, 100);
r = calculer(man, { caMagasinAtteint: false, caPersoAtteint: true, statsOk: 5, mystere: 69.9 }); ok(r.montant, 40);
// RÈGLE 3 : salaire sous le plafond mais dépassé avec l'augmentation (3190 + 105 > 3200) : on reste à 3200, dépassement 95 €/mois × 12 = 1140 → plafonné à 500 € en prime exceptionnelle.
// La prime de 500 € « salaire expert » ne s'applique qu'aux personnes DÉJÀ au plafond.
r = calculer({ ...opt, salaire39: 3190 }, { caPersoAtteint: true });
ok(r.nouveauSalaire39, 3200); ok(r.excedentFixe, 95); ok(r.primeExcFixe, 500); ok(r.primeSupplementaire, 500); ok(r.primeExpert, 0); ok(r.nouvellePrimeObj, 145);
r = calculer({ ...opt, salaire39: 3200 - 100 + 0 }, { caPersoAtteint: false, caMagasinAtteint: true, statsOk: 0 }); // 40 € → 28 fixe → 3128 : pas de dépassement
ok(r.excedentFixe, 0); ok(r.primeSupplementaire, 0);
r = calculer({ ...opt, salaire39: 3180 }, { caPersoAtteint: false, caMagasinAtteint: true, statsOk: 0 }); // 28 → 3208 : dépassement 8 × 12 = 96 €
ok(r.excedentFixe, 8); ok(r.primeExcFixe, 96);
// RÈGLE 1 : salaire ET prime d'objectif déjà au plafond : seule la prime de 500 € (CA atteint), rien d'autre
r = calculer({ ...opt, salaire39: 3200, primeObj: 300 }, { caPersoAtteint: true });
ok(r.nouveauSalaire39, 3200); ok(r.nouvellePrimeObj, 300); ok(r.augFixe39, 0); ok(r.augPrime, 0); ok(r.primeSupplementaire, 0); ok(r.primeExpert, 500);
r = calculer({ ...opt, salaire39: 3200, primeObj: 300 }, { caPersoAtteint: false, caMagasinAtteint: true, statsOk: 3 }); ok(r.primeExpert, 0); // CA perso non atteint
// RÈGLE 2 : seul le salaire est au plafond (même au-dessus) : prime de 500 € + prime d'objectif augmentée selon le calcul (30 % = 45), fixe non versé
r = calculer({ ...opt, poste: 'Audioprothésiste', salaire39: 5500.22, primeObj: 100 }, { caPersoAtteint: true });
ok(r.nouveauSalaire39, 5500.22); ok(r.augFixe39, 0); ok(r.nouvellePrimeObj, 145); ok(r.primeExpert, 500); ok(r.primeSupplementaire, 0);
// RÈGLE 4 : prime d'objectif qui dépasse 300 : dépassement × nb d'objectifs atteints (cas 2 : 2 objectifs), plafonné à 500 €
r = calculer({ ...opt, primeObj: 290 }, { caPersoAtteint: false, caMagasinAtteint: true, statsOk: 3 }); // 70 € : 49 fixe, 21 prime → 311 : dépassement 11 × 2 = 22
ok(r.nouvellePrimeObj, 300); ok(r.excedentPrime, 11); ok(r.primeExcPrime, 22); ok(r.primeSupplementaire, 22);
r = calculer({ ...opt, primeObj: 300 }, { caPersoAtteint: true }); // salaire non plafonné, prime déjà au max : tout le 30 % (45) × 1 objectif
ok(r.excedentPrime, 45); ok(r.primeExcPrime, 45);
r = calculer({ ...opt, poste: 'Manager', primeObj: 300, salaire39: 3000 }, { caMagasinAtteint: false, caPersoAtteint: true, statsOk: 6, mystere: 80 }); // 100 € : 30 de prime × 3 objectifs = 90
ok(r.excedentPrime, 30); ok(r.primeExcPrime, 90);
// Règle 4 : salaire déjà au plafond mais prime qui franchit 300 : prime exceptionnelle sur le dépassement
r = calculer({ ...opt, salaire39: 3200, primeObj: 290 }, { caPersoAtteint: true }); // 45 → 335 : dépassement 35 × 1
ok(r.nouvellePrimeObj, 300); ok(r.primeExcPrime, 35); ok(r.primeExpert, 500);
// Salaire expert avant l'augmentation : seul le cas 1 s'applique
r = calculer({ ...opt, salaire39: 3200, primeObj: 100 }, { caPersoAtteint: false, caMagasinAtteint: true, statsOk: 5 });
ok(r.montant, 0); ok(r.augPrime, 0); ok(r.primeExpert, 0); assert.ok(r.alertes.some(a => /seul le cas 1/.test(a)));
r = calculer({ ...opt, salaire39: 3200, primeObj: 100 }, { caPersoAtteint: true }); ok(r.montant, 150); ok(r.nouvellePrimeObj, 145); ok(r.primeExpert, 500);
// Les deux primes exceptionnelles réunies : 500 € maximum (dépassement salaire 95 × 12 → 500 ; dépassement prime 45 ; total 545 → 500)
r = calculer({ ...opt, salaire39: 3190, primeObj: 300 }, { caPersoAtteint: true });
ok(r.primeExcFixe, 500); ok(r.primeExcPrime, 45); ok(r.primeSupplementaire, 500);
// Nombre d'objectifs atteints fourni par magasin : multiplicateur de la règle 4
r = calculer({ ...opt, primeObj: 300 }, { caPersoAtteint: true, nbObjectifs: 4 }); ok(r.excedentPrime, 45); ok(r.primeExcPrime, 180); assert.equal(r.nbObjectifs, 4);
r = calculer({ ...opt, primeObj: 300 }, { caPersoAtteint: true, nbObjectifs: 20 }); ok(r.primeExcPrime, 500); // plafonné à 500 €
// Temps partiel 32 h : l'augmentation du fixe est proratisée
r = calculer({ ...opt, heures: 32, salaireTpsTravail: 2051.28, salaire39: 2500 }, { caPersoAtteint: true });
ok(r.augFixe39, 105); ok(r.augFixeTpsTravail, 86.15);
// Entré après janvier 2026 : pas d'augmentation
r = calculer({ ...opt, entree: '2026-03-02' }, { caPersoAtteint: true });
assert.equal(r.eligible, false); ok(r.montant, 0);
// Poste sans plafond : alerte, aucun plafond appliqué
r = calculer({ ...opt, poste: 'Poste inconnu' }, { caPersoAtteint: true });
assert.ok(r.alertes.some(a => /plafond/.test(a))); ok(r.nouveauSalaire39, 2605);

// Critères : seuil de performance = TC (%) × panier ; pack confort = % × panier pack confort
import { criteresOptique, criteresAudio, resultatsPersonne } from './entretien-annuel-criteres.js';
let c = criteresOptique({ tc: 70, panier: 600, sop: 40, pcPct: 40, pcEur: 100, mdc: 66, pm1: 135 });
assert.ok(c.every(x => x.ok), JSON.stringify(c));
c = criteresOptique({ tc: 69, panier: 600, sop: 39.9, pcPct: 40, pcEur: 99, mdc: 66, pm1: 134 });
assert.deepEqual(c.map(x => x.ok), [false, false, true, false, false]);
c = criteresAudio({ panier: 2300, garantie: 70, ventesAdd: 12, depistage: 20 }, 10); assert.ok(c.every(x => x.ok));
assert.equal(criteresAudio({}, null).filter(x => x.ok).length, 0); // données absentes = critère non atteint
const mag = { objectif: 1000000, ca: 1000000, optique: { tc: 70, panier: 600, sop: 40, pcPct: 40, pcEur: 100, mdc: 66, pm1: 135 }, audio: { panier: 2300, garantie: 70, ventesAdd: 12, depistage: 20, ca: 110, caN1: 100 }, mystere: 80 };
let rp = resultatsPersonne({ poste: 'Manager', stats: { obj: 500000, ca: 400000 } }, mag);
assert.equal(rp.statsOk, 10); assert.equal(rp.caMagasinAtteint, true); assert.equal(rp.caPersoAtteint, false); assert.equal(rp.mystere, 80);
rp = resultatsPersonne({ poste: 'Audioprothésiste', stats: { obj: 1, ca: 2, depistage: 20, audio: { panier: 2300, garantie: 70, ventesAdd: 11 } } }, mag);
assert.equal(rp.statsTotal, 5); assert.equal(rp.statsOk, 4); assert.equal(rp.caPersoAtteint, true);
// Projection : à fin novembre (11 mois), 92 % de l'objectif annuel au rythme du moment = objectif atteint à fin décembre
rp = resultatsPersonne({ poste: 'Opticien/Vendeur', stats: { obj: 120000, ca: 111000 } }, { objectif: 1e6, ca: 920000 }, { facteurCA: 12 / 11 });
assert.equal(rp.caPersoAtteint, true); assert.equal(rp.caMagasinAtteint, true); assert.equal(rp.projete, true);
rp = resultatsPersonne({ poste: 'Opticien/Vendeur', stats: { obj: 120000, ca: 95000 } }, { objectif: 1e6, ca: 900000 }, { facteurCA: 12 / 11 });
assert.equal(rp.caPersoAtteint, false); assert.equal(rp.caMagasinAtteint, false);
console.log('Scénarios OK');

const i = process.argv.indexOf('--excel');
if (i > 0) {
  const { createRequire } = await import('node:module'); const require = createRequire(import.meta.url);
  const XLSX = require('xlsx');
  const ws = XLSX.readFile(process.argv[i + 1]).Sheets['2025'];
  const rows = XLSX.utils.sheet_to_json(ws, { raw: true, defval: null });
  let n = 0, tot = 0, sansPlafond = 0, auPlafond = 0, excedent = 0, anomalies = [];
  for (const x of rows) {
    if (!x.NOM) continue; n++;
    const poste = POSTE_EXCEL[x['OPTICIEN /AUDIO']] || null;
    const d = x['DATE ENTREE']; const entree = d instanceof Date ? d.toISOString().slice(0, 10) : null;
    const p = { poste, entree, heures: x['DUREE TRAVAIL'], salaire39: x['SALAIRE A 39H'], salaireTpsTravail: x['SALAIRE ACTUEL AU TEMPS DE TRAVAIL'], primeObj: x['PRIME OBJ'] };
    const c = calculer(p, { caPersoAtteint: true, caMagasinAtteint: true, statsOk: 10, mystere: 100, caEncaisseTTC: 1e6 });
    tot += c.montant; if (c.plafond == null) sansPlafond++; if (c.primeExpert) auPlafond++; if (c.primeSupplementaire > 0) excedent++;
    if (c.nouveauSalaire39 != null && c.plafond != null && c.nouveauSalaire39 > c.plafond + 0.011 && c.nouveauSalaire39 > p.salaire39 + 0.011) anomalies.push(x.NOM);
    if (c.nouvellePrimeObj > 300.011 && c.nouvellePrimeObj > p.primeObj + 0.011) anomalies.push('prime ' + x.NOM);
  }
  console.log({ lignes: n, sansPlafond, auPlafondAvecPrimeExpert: auPlafond, avecExcedent: excedent, anomalies: anomalies.length });
}

// Prorata (test d'atteinte seulement, objectif noté brut) : 2026 = seuil 1 000 000 ; 2027 = 1 100 000
{
  const { resultatsPersonne, prorataObjectif } = await import('./entretien-annuel-criteres.js');
  assert.equal(prorataObjectif(500000), 0.5); assert.equal(prorataObjectif(1000000), 1);
  assert.equal(prorataObjectif(550000, 1100000), 0.5);
  const r = resultatsPersonne({ poste: 'Opticien vendeur', stats: { obj: 200000, ca: 105000 } }, { objectif: 500000, ca: 500000, encaisse: 480000 });
  assert.equal(r.objectifPerso, 200000); assert.equal(r.objectifProrata, 100000); assert.equal(r.caPersoAtteint, true); assert.equal(r.caEncaisseTTC, 480000);
  console.log('Prorata OK');
}

// Expert + cas 2 : pas d'augmentation, mais l'information est remontée au manager
{
  const c = calculer({ poste: 'Opticien/Vendeur', entree: '2020-01-01', heures: 39, salaire39: 3200, salaireTpsTravail: 3200, primeObj: 100 }, { caPersoAtteint: false, caMagasinAtteint: false, statsOk: 4, statsTotal: 5 });
  assert.equal(c.montant, 0); assert.equal(c.expertCas2Bloque, true);
  console.log('Expert cas 2 OK');
}

// ---------- 15/12 : prorata présence / absences, forçage, cases « déjà proratisés », mutations ----------
{
  const { presenceEtAbsences, REGLAGES_DEFAUT } = await import('./entretien-annuel-calcul.js');
  const { resultatsPersonne } = await import('./entretien-annuel-criteres.js');
  const optb = { poste: 'Opticien/Vendeur', entree: '2020-01-01', heures: 39, salaire39: 2500, salaireTpsTravail: 2500, primeObj: 100 };
  // Taux de présence : 9 jours d'école sur un mois de 30 jours calendaires (référence 21,43 j) → 58 %
  let pa = presenceEtAbsences([{ mois: '2026-11', calendaires: 30, jours: { 'Journée école': 9 } }], { ...REGLAGES_DEFAUT, seuilEcoleJours: 0 });
  assert.equal(pa.moisCouverts, 1); ok(pa.tauxPresence, 0.58); assert.equal(pa.absenceRetenue, false);
  // Pas d'école : pas de prorata d'objectif
  pa = presenceEtAbsences([{ mois: '2026-11', calendaires: 30, jours: { 'Congés payes': 5 } }]); assert.equal(pa.tauxPresence, null); ok(pa.joursAbsence, 0);
  // Absences : 9 jours (sous le seuil de 10) : pas de réduction ; 10 jours : réduction
  pa = presenceEtAbsences([{ mois: '2026-10', calendaires: 31, jours: { 'Absence maladie': 4 } }, { mois: '2026-11', calendaires: 30, jours: { 'Absence maladie': 5, 'Congés payes': 12, 'Férié': 1 } }]);
  ok(pa.joursAbsence, 9); assert.equal(pa.absenceRetenue, false);
  pa = presenceEtAbsences([{ mois: '2026-10', calendaires: 31, jours: { 'Absence maladie': 5 } }, { mois: '2026-11', calendaires: 30, jours: { 'Absence maladie': 5 } }]);
  ok(pa.joursAbsence, 10); assert.equal(pa.absenceRetenue, true);
  // Seuil modifiable
  pa = presenceEtAbsences([{ mois: '2026-11', calendaires: 30, jours: { 'Absence maladie': 5 } }], { ...REGLAGES_DEFAUT, seuilAbsenceJours: 3 }); assert.equal(pa.absenceRetenue, true);
  // Montant proratisé : 150 € × taux de présence 0,5 = 75 €
  let c = calculer(optb, { caPersoAtteint: true, tauxPresence: 0.5 }); ok(c.montant, 75); ok(c.augFixe39, 52.5); ok(c.augPrime, 22.5);
  // Absence : 100 jours sur ~260 de référence : coefficient 1 − taux
  c = calculer(optb, { caPersoAtteint: true, tauxAbsence: 0.2, absenceRetenue: true }); ok(c.montant, 120);
  c = calculer(optb, { caPersoAtteint: true, tauxAbsence: 0.2, absenceRetenue: false }); ok(c.montant, 150);
  // Les deux se cumulent
  c = calculer(optb, { caPersoAtteint: true, tauxPresence: 0.5, tauxAbsence: 0.2, absenceRetenue: true }); ok(c.montant, 60);
  // Forçage : montants fixés, hors plafond, motif conservé ; éligible même entré après janvier
  c = calculer({ ...optb, entree: '2026-03-02' }, { caPersoAtteint: false, forcage: { fixe: 80, prime: 20, motif: 'cas particulier', par: 'Olivier' } });
  ok(c.montant, 100); ok(c.augFixeTpsTravail, 80); ok(c.augPrime, 20); ok(c.nouveauSalaire39, 2580); ok(c.nouvellePrimeObj, 120); assert.equal(c.eligible, true); assert.ok(c.forcage && c.forcage.motif === 'cas particulier');
  c = calculer({ ...optb, salaire39: 3190, primeObj: 300 }, { caPersoAtteint: true, forcage: { fixe: 50, prime: 0 } }); ok(c.primeSupplementaire, 0); ok(c.nouveauSalaire39, 3240); // hors plafond
  // Objectif : prorata de taille (magasin à 500 k€) × présence (0,5) = 25 % ; chaque prorata neutralisable
  const st = { obj: 200000, ca: 51000 }, mg = { objectif: 500000, ca: 500000 };
  let rp = resultatsPersonne({ poste: 'Opticien/Vendeur', stats: st }, mg, { tauxPresence: 0.5 });
  ok(rp.objectifProrata, 50000); assert.equal(rp.caPersoAtteint, true);
  rp = resultatsPersonne({ poste: 'Opticien/Vendeur', stats: { obj: 200000, ca: 49000 } }, mg, { tauxPresence: 0.5 }); assert.equal(rp.caPersoAtteint, false);
  rp = resultatsPersonne({ poste: 'Opticien/Vendeur', stats: st }, mg, { tauxPresence: 0.5, proratiseTaille: true }); ok(rp.objectifProrata, 100000); assert.equal(rp.caPersoAtteint, false);
  rp = resultatsPersonne({ poste: 'Opticien/Vendeur', stats: st }, mg, { tauxPresence: 0.5, proratisePresence: true }); ok(rp.objectifProrata, 100000);
  rp = resultatsPersonne({ poste: 'Opticien/Vendeur', stats: st }, mg, { tauxPresence: 0.5, proratiseTaille: true, proratisePresence: true }); ok(rp.objectifProrata, 200000);
  rp = resultatsPersonne({ poste: 'Opticien/Vendeur', stats: st }, mg); ok(rp.objectifProrata, 100000); // sans option : comme avant
  // Mutation : 3 mois dans un magasin à 1 M€ (CA 800 k€), 9 mois dans un magasin à 500 k€ (CA 600 k€) → CA pondéré 650 k€ vs objectif pondéré 625 k€ : atteint
  rp = resultatsPersonne({ poste: 'Opticien/Vendeur', stats: { obj: 100000, ca: 80000 } }, mg, { mutations: [{ mag: { objectif: 1000000, ca: 800000 }, mois: 3 }, { mag: { objectif: 500000, ca: 600000 }, mois: 9 }] });
  ok(rp.caMagasin, 650000); ok(rp.objectifMagasin, 625000); assert.equal(rp.caMagasinAtteint, true); assert.equal(rp.mutation, true);
  ok(rp.prorata, 0.625); ok(rp.objectifProrata, 62500); // prorata de taille pondéré : 3/12 × 1 + 9/12 × 0,5 = 0,625
  rp = resultatsPersonne({ poste: 'Opticien/Vendeur', stats: { obj: 100000, ca: 80000 } }, mg, { mutations: [{ mag: { objectif: 1000000, ca: 600000 }, mois: 6 }, { mag: { objectif: 500000, ca: 400000 }, mois: 6 }] });
  assert.equal(rp.caMagasinAtteint, false); // 500 k€ pondérés < 750 k€
  console.log('Nouveautés du 15/12 OK');
}

// Monteur : même plafond de salaire expert qu'un opticien/vendeur
{
  const { plafondDe } = await import('./entretien-annuel-calcul.js');
  for (const lib of ['Monteur', 'MONTEUR VENDEUR', 'Monteur en optique']) assert.equal(plafondDe(lib), 3200);
  assert.equal(plafondDe('Opticien/Vendeur'), 3200); assert.equal(plafondDe('Poste inconnu'), null);
  console.log('Monteur OK');
}

// Seuil de journées école : 4 jours = formation ponctuelle (pas alternant) ; 66 jours = alternant
{
  const { presenceEtAbsences, REGLAGES_DEFAUT } = await import('./entretien-annuel-calcul.js');
  const mois = j => Array.from({ length: 11 }, (_, i) => ({ mois: '2026-' + String(i + 1).padStart(2, '0'), calendaires: 30, jours: { 'Journée école': j } }));
  assert.equal(presenceEtAbsences(mois(4 / 11), REGLAGES_DEFAUT).tauxPresence, null);
  assert.ok(presenceEtAbsences(mois(6), REGLAGES_DEFAUT).tauxPresence < 1);
  assert.ok(presenceEtAbsences(mois(4 / 11), { ...REGLAGES_DEFAUT, seuilEcoleJours: 0 }).tauxPresence < 1);
  console.log('Seuil école OK');
}
