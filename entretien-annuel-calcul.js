// Entretien annuel (janvier) : calcul de l'augmentation d'une personne à partir des résultats de l'année écoulée.
// Module pur (aucun accès réseau ni base) : testé avec test-entretien-annuel.mjs, appelé par worker.js.
// Règles : contrats annuels collaborateur / manager (4 décembre 2026). Montants en euros bruts par mois.

export const PARAMS = {
  // Cas 1 = objectif de CA « personnel » (collaborateur) ou « magasin » (manager) atteint : gratification unique.
  collab: { cas1: 150, caMagasin: 40, stats: 30, statsRequis: 3, statsTotal: 5 },
  manager: { cas1: 220, caPerso: 40, stats: 40, statsRequis: 6, statsTotal: 10, mystere: 20, mystereSeuil: 70 },
  // Contrat 2026 « Manager OCM » (camions Nantes, Claye-Souilly, Toulouse ; 30/12/2026) : cas 1 = CA du camion ; cas 2 = demi-journées sans rendez-vous
  // (≤ 55 dans le contrat) 40 € + 6 critères stat sur 10 du camion 40 € + taux d'indus ≤ 1 % 20 € (pas de CA personnel, pas de client mystère)
  ocm: { cas1: 220, demiJournees: 40, stats: 40, statsRequis: 6, statsTotal: 10, indus: 20 },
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

// Réglages modifiables par Olivier (table ea_reglages, écran « Réglages de l'entretien annuel ») : valeurs par défaut.
export const REGLAGES_DEFAUT = {
  objectifMinimum: 220000,    // objectif CA individuel 2027 minimum (€, pour 39 h ; ramené aux heures du contrat et, pour un alternant, au temps de présence) : validation bloquée en dessous, sauf dérogation d'Olivier
  seuilMoyenne: 275000,       // moyenne minimale des objectifs CA individuels 2027 d'un magasin (€)
  seuilEcoleJours: 10,        // en dessous de ce nombre de journées école sur l'année, la personne n'est pas considérée comme alternante (formation ponctuelle)
  seuilAbsenceJours: 10,      // à partir de ce nombre de jours d'absence sur l'année, l'augmentation est réduite du taux d'absence
  // Types d'absence (colonnes du « Rapport agenda validés ») comptés dans le taux d'absence.
  // Ni congés payés, ni congés sans solde, ni fériés, repos, récupération, journées école (traitées à part), ni événements familiaux.
  typesAbsence: ['Absence maladie', 'Absence maladie (Alsace Moselle)', 'Absence Accident Travail', 'Absence Accident Travail (Alsace Moselle)',
    'Absence non payée', 'Congé maternité', 'Congé paternité', 'Congé Parental', 'Chômage Partiel'],
};
export const COL_ECOLE = 'Journée école';

// Taux de présence (alternants) et taux d'absence (tous) d'une personne sur l'année, à partir des mois d'agenda importés.
// mois : [{ mois 'AAAA-MM', calendaires (jours calendaires du mois), jours: { 'nom de colonne': nb de jours } }]
// Référence = jours calendaires × 5 / 7 (même base que le coefficient ETP de Suivi Stats).
export function presenceEtAbsences(mois, reglages = REGLAGES_DEFAUT) {
  const types = new Set((reglages.typesAbsence || []).map(t => norm(t)));
  let ref = 0, ecole = 0, absences = 0;
  const vus = new Set();
  for (const m of mois || []) {
    if (!m || vus.has(m.mois)) continue; vus.add(m.mois);
    ref += (Number(m.calendaires) || 0) * 5 / 7;
    for (const [col, n] of Object.entries(m.jours || {})) {
      const v = Number(n) || 0; if (v <= 0) continue;
      if (norm(col) === norm(COL_ECOLE)) ecole += v; else if (types.has(norm(col))) absences += v;
    }
  }
  const seuil = reglages.seuilAbsenceJours == null ? REGLAGES_DEFAUT.seuilAbsenceJours : reglages.seuilAbsenceJours;
  if (!(ref > 0)) return { moisCouverts: vus.size, ref: 0, joursEcole: 0, joursAbsence: 0, tauxPresence: null, tauxAbsence: null, seuilAbsenceJours: seuil, seuilEcoleJours: reglages.seuilEcoleJours == null ? REGLAGES_DEFAUT.seuilEcoleJours : reglages.seuilEcoleJours, absenceRetenue: false };
  const seuilEcole = reglages.seuilEcoleJours == null ? REGLAGES_DEFAUT.seuilEcoleJours : reglages.seuilEcoleJours;
  const tauxPresence = ecole > 0 && ecole >= seuilEcole ? Math.max(0, Math.min(1, 1 - ecole / ref)) : null;     // null = pas alternant : pas de prorata de l'objectif
  const tauxAbsence = Math.max(0, Math.min(1, absences / ref));
  return { moisCouverts: vus.size, ref: r2(ref), joursEcole: r2(ecole), joursAbsence: r2(absences), tauxPresence: tauxPresence == null ? null : Math.round(tauxPresence * 1000) / 1000, tauxAbsence: Math.round(tauxAbsence * 1000) / 1000, seuilAbsenceJours: seuil, absenceRetenue: absences >= seuil && absences > 0 };
}

const norm = s => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const r2 = v => Math.round(v * 100) / 100;

// Libellés du tableau Excel (colonne « OPTICIEN /AUDIO ») → libellé de l'export RH
export const POSTE_EXCEL = {
  'OPT': 'opticien/vendeur', 'MONTEUR': 'opticien/vendeur', 'AUDIO': 'audioprothesiste', 'TECH AUDIO': 'technicien audio',
  'MANAGER': 'manager', 'MANAGER CHÂTEAU': 'manager',
};

export function familleDe(poste) { return norm(poste) === 'manager' ? 'manager' : 'collab'; }
// Un monteur (quel que soit le libellé RH : « Monteur », « Monteur vendeur »…) a le même salaire expert qu'un opticien/vendeur (règle d'Olivier, 15/12)
export const estMonteur = poste => norm(poste).includes('monteur');
export function plafondDe(poste, params = PARAMS) { const p = params.plafonds[estMonteur(poste) ? 'opticien/vendeur' : norm(poste)]; return p == null ? null : p; }

// personne : { poste, entree 'AAAA-MM-JJ', heures (durée de travail), salaire39 (salaire équivalent 39 h, hors prime),
//              primeObj (prime d'objectif actuelle), salaireTpsTravail (salaire actuel au temps de travail) }
// res : { caPersoAtteint, caMagasinAtteint, statsOk (nb de critères atteints), mystere (/100 ou null), caEncaisseTTC (manager) }
export function calculer(personne, res, params = PARAMS) {
  // personne.famille : famille de contrat 2026 imposée (ex. passé manager en cours d'année : on calcule avec le contrat collaborateur signé en janvier)
  const famille = personne.famille === 'collab' || personne.famille === 'manager' || personne.famille === 'ocm' ? personne.famille : familleDe(personne.poste), alertes = [];
  const sortie = {
    famille, eligible: true, motifNonEligible: null, cas: null, detail: [],
    montant: 0, augFixe39: 0, augFixeTpsTravail: 0, augPrime: 0,
    nouveauSalaire39: personne.salaire39 == null ? null : personne.salaire39,
    nouveauSalaireTpsTravail: personne.salaireTpsTravail == null ? null : personne.salaireTpsTravail,
    nouvellePrimeObj: personne.primeObj == null ? null : personne.primeObj,
    plafond: plafondDe(personne.poste, params), excedentFixe: 0, excedentPrime: 0, primeSupplementaire: 0,
    contratSigne2026: personne.famille === 'collab' ? 'collaborateur' : null,
    primeExpert: 0, primeManagerCA: 0, primeExcFixe: 0, primeExcPrime: 0, nbObjectifs: null, salaireDejaPlafond: false, primeDejaPlafond: false, alertes,
  };

  if (personne.entree && personne.entree > params.entreeMax && !res.forcage) {
    sortie.eligible = false; sortie.motifNonEligible = 'Entré(e) après janvier ' + params.anneeContrat + ' : pas de contrat, pas d\'augmentation';
    return sortie;
  }

  if (personne.famille === 'collab' && familleDe(personne.poste) === 'manager') alertes.push('Passé(e) manager en 2026 : augmentation calculée avec le contrat collaborateur (opticien) signé en janvier 2026');

  // --- Montant de l'augmentation ---
  if (famille === 'collab') {
    const p = params.collab;
    if (res.caPersoAtteint) { sortie.cas = 1; sortie.montant = p.cas1; sortie.detail.push(['CA individuel atteint', p.cas1]); }
    else {
      sortie.cas = 2;
      if (res.caMagasinAtteint) { sortie.montant += p.caMagasin; sortie.detail.push(['CA magasin atteint', p.caMagasin]); }
      if ((res.statsOk || 0) >= p.statsRequis) { sortie.montant += p.stats; sortie.detail.push([p.statsRequis + ' critères stat sur ' + p.statsTotal, p.stats]); }
    }
  } else if (famille === 'ocm') {
    // Contrat camion (OC Mobile) : le « CA magasin » est celui du camion. Un critère sans donnée (null) n'est pas compté et fait l'objet d'une alerte.
    const p = params.ocm;
    sortie.contratSigne2026 = 'manager OCM (camion)';
    if (res.caMagasinAtteint) { sortie.cas = 1; sortie.montant = p.cas1; sortie.detail.push(['CA du camion atteint', p.cas1]); }
    else {
      sortie.cas = 2;
      if (res.demiJourneesOk === true) { sortie.montant += p.demiJournees; sortie.detail.push(['Demi-journées sans rendez-vous (' + res.demiJournees + ' ≤ ' + res.demiJourneesMax + ')', p.demiJournees]); }
      else if (res.demiJourneesOk == null && res.demiJournees == null && res.demiJourneesMax != null) alertes.push('Demi-journées sans rendez-vous du camion non renseignées : critère non compté');
      if ((res.statsOk || 0) >= p.statsRequis) { sortie.montant += p.stats; sortie.detail.push([p.statsRequis + ' critères stat sur ' + p.statsTotal, p.stats]); }
      if (res.indusOk === true) { sortie.montant += p.indus; sortie.detail.push(['Taux d\'indus ≤ ' + res.indusMax + ' %', p.indus]); }
      else if (res.indus == null) alertes.push('Taux d\'indus du camion non renseigné : critère non compté (Olivier peut forcer le montant si besoin)');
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

  // --- Prorata du MONTANT de l'augmentation (15/12) : taux de présence des alternants (journées école) et taux d'absence de tous
  //     (à partir du seuil de jours d'absence des réglages). L'objectif individuel, lui, n'est proratisé que par la présence (voir criteres). ---
  {
    const tp = res.tauxPresence == null ? 1 : Math.max(0, Math.min(1, res.tauxPresence));
    const ta = res.absenceRetenue && res.tauxAbsence != null ? Math.max(0, Math.min(1, 1 - res.tauxAbsence)) : 1;
    const coefAug = Math.round(tp * ta * 10000) / 10000;
    sortie.prorataAugmentation = { presence: tp, absence: ta, coef: coefAug, montantAvant: sortie.montant };
    if (coefAug < 1 && sortie.montant > 0) {
      sortie.montant = r2(sortie.montant * coefAug);
      const morceaux = [];
      if (tp < 1) morceaux.push('présence ' + Math.round(tp * 100) + ' %');
      if (ta < 1) morceaux.push('absences : ' + Math.round(ta * 100) + ' %');
      alertes.push('Montant proratisé (' + morceaux.join(', ') + '), base 39 h : ' + sortie.prorataAugmentation.montantAvant + ' € → ' + sortie.montant + ' €');
      sortie.prorataAugmentation.alerte = true;
    }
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
  const caCle = famille === 'manager' || famille === 'ocm' ? res.caMagasinAtteint : res.caPersoAtteint;
  if (salaireDejaPlafond && caCle) sortie.primeExpert = Math.min(params.primeExpert, params.primeExpertMax);

  // --- Manager : 1/1000e du CA annuel TTC encaissé si le magasin finit à 100 % ou plus ---
  // (contrat camion : même clause de prime annuelle de 1/1000e dans le contrat Manager OCM)
  if ((famille === 'manager' || famille === 'ocm') && res.caMagasinAtteint) {
    if (res.caEncaisseTTC == null) alertes.push('CA TTC encaissé inconnu : prime annuelle manager (1/1000e) non calculée');
    else sortie.primeManagerCA = r2(res.caEncaisseTTC / 1000);
  }

  // Montant réellement versé quand le temps de travail est inférieur à 39 h : le fixe est ramené aux heures, la prime non
  if (sortie.prorataAugmentation && sortie.prorataAugmentation.alerte && coef < 1 && !res.forcage) {
    alertes.push('Versé au temps de travail réel (' + Math.round(personne.heures * 10) / 10 + ' h) : fixe ' + sortie.augFixeTpsTravail + ' € + prime ' + sortie.augPrime + ' € = ' + r2(sortie.augFixeTpsTravail + sortie.augPrime) + ' €');
  }

  // --- Forçage par Olivier (15/12) : cas imprévu, montants fixés à la main, hors enveloppe de l'AR, sans plafond ni prorata ---
  if (res.forcage) {
    const fx = Math.max(0, Number(res.forcage.fixe) || 0), pr = Math.max(0, Number(res.forcage.prime) || 0);
    sortie.calculeAvantForcage = { montant: sortie.montant, augFixeTpsTravail: sortie.augFixeTpsTravail, augPrime: sortie.augPrime };
    sortie.forcage = { fixe: r2(fx), prime: r2(pr), motif: res.forcage.motif || '', par: res.forcage.par || '', maj: res.forcage.maj || null };
    sortie.eligible = true; sortie.motifNonEligible = null;
    sortie.montant = r2(fx + pr);
    sortie.augFixeTpsTravail = r2(fx); sortie.augFixe39 = r2(coef > 0 ? fx / coef : fx); sortie.augPrime = r2(pr);
    if (s39 != null) { sortie.nouveauSalaire39 = r2(s39 + sortie.augFixe39); sortie.nouveauSalaireTpsTravail = personne.salaireTpsTravail == null ? r2(sortie.nouveauSalaire39 * coef) : r2(personne.salaireTpsTravail + sortie.augFixeTpsTravail); }
    sortie.nouvellePrimeObj = r2(prime0 + pr);
    sortie.excedentFixe = 0; sortie.excedentPrime = 0; sortie.primeExcFixe = 0; sortie.primeExcPrime = 0; sortie.primeSupplementaire = 0;
    alertes.push('Montant forcé par Olivier (' + sortie.forcage.fixe + ' € fixe + ' + sortie.forcage.prime + ' € prime)' + (sortie.forcage.motif ? ' : ' + sortie.forcage.motif : ''));
  }
  return sortie;
}
