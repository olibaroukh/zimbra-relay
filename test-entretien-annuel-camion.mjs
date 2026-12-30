// Entretien annuel : contrat 2026 « Manager OCM » des camions : node test-entretien-annuel-camion.mjs
import assert from 'node:assert/strict';
import { calculer } from './entretien-annuel-calcul.js';
import { resultatsPersonne, contratOcm, CIBLES_OCM } from './entretien-annuel-criteres.js';

// Demi-journées réalisées (plafond du contrat : 55) : Nantes 33, Claye-Souilly 32, Toulouse 29 ; les autres camions : pas de contrat spécifique
assert.equal(contratOcm('OC MOBILE NANTES', {}).dj, 33);
assert.equal(contratOcm('OC Mobile Claye-Souilly', {}).dj, 32);
assert.equal(contratOcm('OCM TOULOUSE', {}).dj, 29);
assert.equal(contratOcm('OC MOBILE LILLE', {}), null);
assert.equal(contratOcm('OC MOBILE NANTES', {}).indus, 0); assert.equal(contratOcm('OC Mobile Claye-Souilly', {}).indus, 1.18); assert.equal(contratOcm('OCM TOULOUSE', {}).indus, 0.28); assert.equal(contratOcm('OC MOBILE LYON', { indus: 0.5 }), null);

// Camion : 10 critères lus sur le camion avec les cibles du contrat joint (MdC 90 %, panier 1re paire 120 €, ventes add. 15 %, dépistage 30 %, CA audio > 0 %)
const optiqueOk = { tc: 50, panier: 900, sop: 45, pcPct: 50, pcEur: 90, mdc: 91, pm1: 121 }; // 5 critères atteints
const audioOk = { panier: 2400, garantie: 71, ventesAdd: 16, depistage: 31, ca: 110, caN1: 100 }; // 5 critères atteints
const camion = (over = {}) => ({ objectif: 300000, ca: 250000, optique: optiqueOk, audio: audioOk, ...over });
const perso = { poste: 'Opticien/Vendeur', stats: { obj: 275000, ca: 270000 } };
const res = (mag, ct) => resultatsPersonne(perso, mag, { contratOcm: ct });
const ct = (dj, indus) => ({ type: 'camion', dj, djMax: 55, indus, indusMax: 1 });

// Cibles propres aux camions
let r = res(camion(), ct(33, 0.5));
assert.equal(r.criteres.length, 10); assert.equal(r.statsOk, 10); assert.equal(CIBLES_OCM.optique.mdc, 90);
r = res(camion({ optique: { ...optiqueOk, mdc: 70, pm1: 130 } }), ct(33, 0.5));   // 70 % < 90 % : critère manqué malgré les 66 % des contrats habituels ; 130 ≥ 120
assert.equal(r.criteres.find(c => c.id === 'mdc').ok, false); assert.equal(r.statsOk, 9);
r = res(camion({ audio: { ...audioOk, ca: 100, caN1: 100 } }), ct(33, 0.5));     // évolution 0 % : « > 0 % » non atteint
assert.equal(r.criteres.find(c => c.id === 'evolCaAudio').ok, false);

// Cas 1 : CA du camion atteint → 220 €
r = res(camion({ ca: 310000 }), ct(33, 0.5));
let c = calculer({ poste: 'Opticien/Vendeur', famille: 'ocm', entree: '2019-01-01', salaire39: 2500, primeObj: 0 }, r);
assert.equal(c.famille, 'ocm'); assert.equal(c.cas, 1); assert.equal(c.montant, 220);

// Cas 2 : demi-journées 40 + 6/10 stats 40 + indus 20 = 100 ; pas de CA personnel, pas de client mystère
r = res(camion(), ct(33, 0.5));
c = calculer({ poste: 'Opticien/Vendeur', famille: 'ocm', entree: '2019-01-01', salaire39: 2500, primeObj: 0 }, r);
assert.equal(c.cas, 2); assert.equal(c.montant, 100); assert.equal(c.detail.length, 3);
// CA personnel atteint sans effet sur le camion
assert.equal(r.caPersoAtteint, true);
// Demi-journées au-dessus du plafond (60 > 55) : -40
r = res(camion(), ct(60, 0.5)); c = calculer({ poste: 'Opticien/Vendeur', famille: 'ocm', entree: '2019-01-01', salaire39: 2500, primeObj: 0 }, r); assert.equal(c.montant, 60);
// Indus 1,5 % > 1 % : -20 ; indus inconnu : critère non compté + alerte
r = res(camion(), ct(33, 1.5)); c = calculer({ poste: 'Opticien/Vendeur', famille: 'ocm', entree: '2019-01-01', salaire39: 2500, primeObj: 0 }, r); assert.equal(c.montant, 80);
r = res(camion(), ct(33, null)); c = calculer({ poste: 'Opticien/Vendeur', famille: 'ocm', entree: '2019-01-01', salaire39: 2500, primeObj: 0 }, r);
assert.equal(c.montant, 80); assert.ok(c.alertes.some(a => /indus/.test(a)));
// Moins de 6 critères stat sur 10 : -40
r = res(camion({ optique: { tc: 10, panier: 100, sop: 1, pcPct: 1, pcEur: 1, mdc: 1, pm1: 1 }, audio: { ...audioOk, panier: 1, garantie: 1 } }), ct(33, 0.5));
assert.equal(r.statsOk, 3); c = calculer({ poste: 'Opticien/Vendeur', famille: 'ocm', entree: '2019-01-01', salaire39: 2500, primeObj: 0 }, r); assert.equal(c.montant, 60);
// Camion sans critère demi-journée (autres camions, à venir) : pas de ligne ni d'alerte demi-journée
r = res(camion(), { type: 'camion-sans-dj', dj: null, djMax: null, indus: 0.5, indusMax: 1 });
c = calculer({ poste: 'Opticien/Vendeur', famille: 'ocm', entree: '2019-01-01', salaire39: 2500, primeObj: 0 }, r); assert.equal(c.montant, 60); assert.ok(!c.alertes.some(a => /Demi-journées/.test(a)));
// Prime annuelle 1/1000e du CA encaissé du camion si le CA du camion est atteint (clause du contrat Manager OCM)
r = res(camion({ ca: 310000, encaisse: 400000 }), ct(33, 0.5)); c = calculer({ poste: 'Opticien/Vendeur', famille: 'ocm', entree: '2019-01-01', salaire39: 2500, primeObj: 0 }, r); assert.equal(c.primeManagerCA, 400);
console.log('entretien annuel camions (contrat Manager OCM) : OK');
