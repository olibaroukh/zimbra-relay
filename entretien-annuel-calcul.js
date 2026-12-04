// Entretien annuel (janvier) : calcul de l'augmentation d'une personne à partir des résultats de l'année écoulée.
// Module pur (aucun accès réseau ni base) : testé avec test-entretien-annuel.mjs, appelé par worker.js.
// Règles : contrats annuels collaborateur / manager (4 décembre 2026). Montants en euros bruts par mois.

export const PARAMS = {
  // Cas 1 = objectif de CA « personnel » (collaborateur) ou « magasin » (manager) atteint : gratification unique.
  collab: { cas1: 150, caMagasin: 40, stats: 30, statsRequis: 3, statsTotal: 5 },
  manager: { cas1: 220, caPerso: 40, stats: 40, statsRequis: 6, statsTotal: 10, mystere: 20, mystereSeuil: 70 },
  partFixe: 0.70,            // 70 % sur le fixe, 30 % sur la prime d'objectif
  primeObjMax: 300,          // plafond de la prime d'objectif (€ brut / mois)
  primeExpert: 500,          // prime versée fin janvier quand le salaire expert est atteint et le CA atteint (évolue, max 1000)
  primeExpertMax: 1000,
  primeExceptionnelleMax: 500, // plafond de chaque prime exceptionnelle, et du total des deux réunies
  heuresPleinTemps: 39,
  // Plafond de salaire (« salaire expert ») pour un temps plein de 39 h, par poste (libellé RH normalisé)
  plafonds: {
    'opticien/vendeur': 3200, 'technicien audio': 3200,
    'optometriste/contactologue': 3500, 'audioprothesiste': 5500,
    'manager': 4000,
  },
  // Pas de contrat (donc pas d'augmentation) pour toute personne entrée après cette date
  entreeMax: '2026-01-31',
  anneeContrat: 2026,
};

const norm = s => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const r2 = v => Math.round(v * 100) / 100;

// Libellés du tableau Excel (colonne « OPTICIEN /AUDIO ») → libellé de l'export RH
export const POSTE_EXCEL = {
  'OPT': 'opticien/vendeur', 'AUDIO': 'audioprothesiste', 'TECH AUDIO': 'technicien audio',
  'MANAGER': 'manager', 'MANAGER CHÂTEAU': 'manager',
};

export function familleDe(poste) { return norm(poste) === 'manager' ? 'manager' : 'collab'; }
export function plafondDe(poste, params = PARAMS) { const p = params.plafonds[norm(poste)]; return p == null ? null : p; }

// personne : { poste, entree 'AAAA-MM-JJ', heures (durée de travail), salaire39 (salaire équivalent 39 h, hors prime),
//              primeObj (prime d'objectif actuelle), salaireTpsTravail (salaire actuel au temps de travail) }
// res : { caPersoAtteint, caMagasinAtteint, statsOk (nb de critères atteints), mystere (/100 ou null), caEncaisseTTC (manager) }
export function calculer(personne, res, params = PARAMS) {
  const famille = familleDe(personne.poste), alertes = [];
  const sortie = {
    famille, eligible: true, motifNonEligible: null, cas: null, detail: [],
    montant: 0, augFixe39: 0, augFixeTpsTravail: 0, augPrime: 0,
    nouveauSalaire39: personne.salaire39 == null ? null : personne.salaire39,
    nouveauSalaireTpsTravail: personne.salaireTpsTravail == null ? null : personne.salaireTpsTravail,
    nouvellePrimeObj: personne.primeObj == null ? null : personne.primeObj,
    plafond: plafondDe(personne.poste, params), excedentFixe: 0, excedentPrime: 0, primeSupplementaire: 0,
    primeExpert: 0, primeManagerCA: 0, primeExcFixe: 0, primeExcPrime: 0, nbObjectifs: null, salaireDejaPlafond: false, primeDejaPlafond: false, alertes,
  };

  if (personne.entree && personne.entree > params.entreeMax) {
    sortie.eligible = false; sortie.motifNonEligible = 'Entré(e) après janvier ' + params.anneeContrat + ' : pas de contrat, pas d\'augmentation';
    return sortie;
  }

  // --- Montant de l'augmentation ---
  if (famille === 'collab') {
    const p = params.collab;
    if (res.caPersoAtteint) { sortie.cas = 1; sortie.montant = p.cas1; sortie.detail.push(['CA individuel atteint', p.cas1]); }
    else {
      sortie.cas = 2;
      if (res.caMagasinAtteint) { sortie.montant += p.caMagasin; sortie.detail.push(['CA magasin atteint', p.caMagasin]); }
      if ((res.statsOk || 0) >= p.statsRequis) { sortie.montant += p.stats; sortie.detail.push([p.statsRequis + ' critères stat sur ' + p.statsTotal, p.stats]); }
    }
  } else {
    const p = params.manager;
    if (res.caMagasinAtteint) { sortie.cas = 1; sortie.montant = p.cas1; sortie.detail.push(['CA magasin atteint', p.cas1]); }
    else {
      sortie.cas = 2;
      if (res.caPersoAtteint) { sortie.montant += p.caPerso; sortie.detail.push(['CA personnel atteint', p.caPerso]); }
      if ((res.statsOk || 0) >= p.statsRequis) { sortie.montant += p.stats; sortie.detail.push([p.statsRequis + ' critères stat sur ' + p.statsTotal, p.stats]); }
      if (res.mystere != null && res.mystere >= p.mystereSeuil) { sortie.montant += p.mystere; sortie.detail.push(['Client mystère ≥ ' + p.mystereSeuil + '/100', p.mystere]); }
    }
  }

  // Salaire expert (déjà au plafond avant l'augmentation) : seul le cas 1 est en vigueur (règle d'Olivier, 4/12)
  if (personne.salaire39 != null && sortie.plafond != null && personne.salaire39 >= sortie.plafond - 0.005 && sortie.cas === 2) {
    if (sortie.montant > 0) sortie.expertCas2Bloque = true;
    if (sortie.montant > 0) alertes.push('Salaire expert : seul le cas 1 s\'applique (objectif de CA non atteint : pas d\'augmentation)');
    sortie.montant = 0; sortie.detail = [];
  }

  // --- Répartition 70 % fixe / 30 % prime d'objectif, plafonds (règles d'Olivier, 4/12) ---
  //  1. salaire ET prime d'objectif déjà au plafond : seule la prime de 500 € (salaire expert) ;
  //  2. seul le salaire est déjà au plafond : prime de 500 € + prime d'objectif augmentée selon le calcul (la part de fixe n'est pas versée) ;
  //  3. salaire sous le plafond mais qui le dépasse avec l'augmentation : on reste au plafond, le dépassement (€ / mois) × 12,
  //     plafonné à 500 €, est versé en prime exceptionnelle ;
  //  4. prime d'objectif plafonnée ou qui dépasse le plafond : le dépassement × le nombre d'objectifs atteints, plafonné à 500 €,
  //     est versé en prime exceptionnelle (sauf règle 1).
  const augFixe = r2(sortie.montant * params.partFixe), augPrime = r2(sortie.montant - augFixe);
  const s39 = personne.salaire39;
  const prime0 = personne.primeObj == null ? 0 : personne.primeObj;
  if (s39 == null) alertes.push('Salaire inconnu : montants de salaire non calculés');
  if (sortie.plafond == null) alertes.push('Poste « ' + (personne.poste || 'non renseigné') + ' » : aucun plafond de salaire défini');
  // Nombre d'objectifs atteints : tableau par magasin fourni par Olivier (res.nbObjectifs) sinon décompte des lignes de gratification atteintes
  const nbObjectifs = res.nbObjectifs != null ? res.nbObjectifs : sortie.detail.length;
  const EPS = 0.005;
  const salaireDejaPlafond = sortie.plafond != null && s39 != null && s39 >= sortie.plafond - EPS;
  const primeDejaPlafond = prime0 >= params.primeObjMax - EPS;
  sortie.nbObjectifs = nbObjectifs; sortie.salaireDejaPlafond = salaireDejaPlafond; sortie.primeDejaPlafond = primeDejaPlafond;

  // Fixe (exprimé pour 39 h), puis ramené au temps de travail
  let nouveau39 = s39 == null ? null : s39 + augFixe;
  if (nouveau39 != null && sortie.plafond != null && nouveau39 > sortie.plafond) {
    sortie.excedentFixe = r2(nouveau39 - Math.max(s39, sortie.plafond));
    nouveau39 = Math.max(s39, sortie.plafond); // on ne dépasse jamais le plafond (et on ne baisse jamais un salaire déjà au-dessus)
  }
  const fixeEffectif39 = nouveau39 == null ? 0 : r2(nouveau39 - s39);
  const coef = personne.heures ? Math.min(1, personne.heures / params.heuresPleinTemps) : 1;
  sortie.augFixe39 = fixeEffectif39;
  sortie.augFixeTpsTravail = r2(fixeEffectif39 * coef);
  if (nouveau39 != null) {
    sortie.nouveauSalaire39 = r2(nouveau39);
    sortie.nouveauSalaireTpsTravail = personne.salaireTpsTravail == null ? r2(nouveau39 * coef) : r2(personne.salaireTpsTravail + sortie.augFixeTpsTravail);
  }

  // Prime d'objectif plafonnée à 300 €
  let nouvellePrime = prime0 + augPrime;
  if (nouvellePrime > params.primeObjMax) {
    sortie.excedentPrime = r2(nouvellePrime - Math.max(prime0, params.primeObjMax));
    nouvellePrime = Math.max(prime0, params.primeObjMax);
  }
  sortie.augPrime = r2(nouvellePrime - prime0);
  sortie.nouvellePrimeObj = r2(nouvellePrime);

  // Primes exceptionnelles (règles 3 et 4)
  const plafPrimeExc = params.primeExceptionnelleMax;
  if (!salaireDejaPlafond && sortie.excedentFixe > 0) sortie.primeExcFixe = r2(Math.min(plafPrimeExc, sortie.excedentFixe * 12));
  if (sortie.excedentPrime > 0 && !(salaireDejaPlafond && primeDejaPlafond)) sortie.primeExcPrime = r2(Math.min(plafPrimeExc, sortie.excedentPrime * nbObjectifs));
  // Les deux primes exceptionnelles réunies sont plafonnées à 500 € (règle d'Olivier, 4/12)
  sortie.primeSupplementaire = r2(Math.min(plafPrimeExc, sortie.primeExcFixe + sortie.primeExcPrime));
  if (sortie.primeExcFixe > 0) alertes.push('Plafond de salaire dépassé de ' + sortie.excedentFixe + ' €/mois : prime exceptionnelle ' + sortie.primeExcFixe + ' € (× 12, max ' + plafPrimeExc + ' €)');
  if (sortie.primeExcPrime > 0) alertes.push('Prime d\'objectif au plafond (dépassement ' + sortie.excedentPrime + ' € × ' + nbObjectifs + ' objectif(s)) : prime exceptionnelle ' + sortie.primeExcPrime + ' € (max ' + plafPrimeExc + ' €)');

  // --- Prime de salaire expert : salaire DÉJÀ au plafond + CA (personnel ; magasin pour un manager) atteint ---
  const caCle = famille === 'manager' ? res.caMagasinAtteint : res.caPersoAtteint;
  if (salaireDejaPlafond && caCle) sortie.primeExpert = Math.min(params.primeExpert, params.primeExpertMax);

  // --- Manager : 1/1000e du CA annuel TTC encaissé si le magasin finit à 100 % ou plus ---
  if (famille === 'manager' && res.caMagasinAtteint) {
    if (res.caEncaisseTTC == null) alertes.push('CA TTC encaissé inconnu : prime annuelle manager (1/1000e) non calculée');
    else sortie.primeManagerCA = r2(res.caEncaisseTTC / 1000);
  }
  return sortie;
}
