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
// Plafond de salaire : 3190 + 105 > 3200 → reste 3200 ; les 95 € de fixe non versés complètent la prime d'objectif (100 + 45 + 95 = 240) ; prime expert 500 €
r = calculer({ ...opt, salaire39: 3190 }, { caPersoAtteint: true });
ok(r.nouveauSalaire39, 3200); ok(r.excedentFixe, 95); ok(r.fixeVerseEnPrime, 95); ok(r.fixeNonVerse, 0); ok(r.nouvellePrimeObj, 240); ok(r.primeSupplementaire, 0); ok(r.primeExpert, 500);
r = calculer({ ...opt, salaire39: 3190 }, { caPersoAtteint: false, caMagasinAtteint: true, statsOk: 3 }); ok(r.primeExpert, 0); // CA perso non atteint
// Salaire au plafond ET prime d'objectif au maximum : seule la prime expert (500 €) est versée, aucune prime supplémentaire
r = calculer({ ...opt, salaire39: 3200, primeObj: 300 }, { caPersoAtteint: true });
ok(r.nouveauSalaire39, 3200); ok(r.nouvellePrimeObj, 300); ok(r.primeSupplementaire, 0); ok(r.fixeNonVerse, 105); ok(r.primeNonVersee, 45); ok(r.primeExpert, 500);
// Salaire déjà au-dessus du plafond (jamais baissé) avec prime non maximale : le fixe non versé complète la prime jusqu'à 300 €
r = calculer({ ...opt, poste: 'Audioprothésiste', salaire39: 5500.22, primeObj: 100 }, { caPersoAtteint: true });
ok(r.nouveauSalaire39, 5500.22); ok(r.augFixe39, 0); ok(r.nouvellePrimeObj, 250); ok(r.fixeNonVerse, 0);
r = calculer({ ...opt, poste: 'Audioprothésiste', salaire39: 5500.22, primeObj: 280 }, { caPersoAtteint: true });
ok(r.nouvellePrimeObj, 300); ok(r.fixeNonVerse, 105); ok(r.primeNonVersee, 25);
// Prime d'objectif plafonnée à 300 (salaire avec de la marge) : l'excédent de prime reste « à traiter »
r = calculer({ ...opt, primeObj: 290 }, { caPersoAtteint: true }); ok(r.nouvellePrimeObj, 300); ok(r.excedentPrime, 35); ok(r.primeSupplementaire, 35);
// Temps partiel 32 h : l'augmentation du fixe est proratisée
r = calculer({ ...opt, heures: 32, salaireTpsTravail: 2051.28, salaire39: 2500 }, { caPersoAtteint: true });
ok(r.augFixe39, 105); ok(r.augFixeTpsTravail, 86.15);
// Entré après janvier 2026 : pas d'augmentation
r = calculer({ ...opt, entree: '2026-03-02' }, { caPersoAtteint: true });
assert.equal(r.eligible, false); ok(r.montant, 0);
// Poste sans plafond : alerte, aucun plafond appliqué
r = calculer({ ...opt, poste: 'Monteur' }, { caPersoAtteint: true });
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
rp = resultatsPersonne({ poste: 'Opticien/Vendeur', stats: { obj: 120000, ca: 100000 } }, { objectif: 1e6, ca: 900000 }, { facteurCA: 12 / 11 });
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
