// Entretien annuel : évaluation des critères d'objectifs (contrats annuels) à partir des résultats de l'année.
// Module pur, testé par test-entretien-annuel.mjs. Les cibles sont celles du contrat 2026 (identiques pour tous).

export const CIBLES = {
  annee: 2026,
  optique: { seuilPerf: 42000, sop: 40, mdc: 66, packConfort: 4000, pm1: 135 },
  audio: { panier: 2300, garantie: 70, ventesAdd: 12, evolCaAudio: 10, depistage: 20 }, // dépistage : 30 % dans le contrat 2027
};

const nz = v => (v == null || v === '' || !isFinite(v)) ? null : +v;
const critere = (id, libelle, objectif, reel, unite) => ({ id, libelle, objectif, reel: reel == null ? null : Math.round(reel * 10) / 10, unite, ok: reel != null && reel >= objectif - 1e-9 });

// o = { tc (%), panier (€), sop (%), pcPct (%), pcEur (€), mdc (%), pm1 (€) }
// Seuil de performance = taux de concrétisation (%) × panier moyen ; Pack Confort = % pack confort × panier moyen pack confort
export function criteresOptique(o, cibles = CIBLES) {
  o = o || {}; const c = cibles.optique;
  const seuil = nz(o.tc) != null && nz(o.panier) != null ? o.tc * o.panier : null;
  const pack = nz(o.pcPct) != null && nz(o.pcEur) != null ? o.pcPct * o.pcEur : null;
  return [
    critere('seuilPerf', 'Seuil de performance', c.seuilPerf, seuil, ''),
    critere('sop', '% SOP', c.sop, nz(o.sop), '%'),
    critere('mdc', '% MdC + Intemporelles', c.mdc, nz(o.mdc), '%'),
    critere('packConfort', '% Pack Confort × panier Pack Confort', c.packConfort, pack, ''),
    critere('pm1', 'Panier moyen 1ère paire', c.pm1, nz(o.pm1), '€'),
  ];
}

// a = { panier, garantie, ventesAdd, depistage } ; evolCaAudio = évolution du CA audio du magasin en % (ex. 12.5)
export function criteresAudio(a, evolCaAudio, cibles = CIBLES) {
  a = a || {}; const c = cibles.audio;
  return [
    critere('panierAudio', 'Panier moyen vente audio', c.panier, nz(a.panier), '€'),
    critere('sap', '% SAP (garantie)', c.garantie, nz(a.garantie), '%'),
    critere('ventesAdd', '% ventes additionnelles', c.ventesAdd, nz(a.ventesAdd), '%'),
    critere('evolCaAudio', 'Évolution du CA audio', c.evolCaAudio, nz(evolCaAudio), '%'),
    critere('depistage', '% dépistage / ventes optique', c.depistage, nz(a.depistage), '%'),
  ];
}

export const evolCaAudio = mag => (mag && nz(mag.audio && mag.audio.ca) != null && nz(mag.audio.caN1)) ? (mag.audio.ca / mag.audio.caN1 - 1) * 100 : null;
const norm = s => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
export const estAudio = poste => ['audioprothesiste', 'technicien audio'].includes(norm(poste));

// Résultats d'une personne pour calculer() : personne = { poste, stats }, mag = résultats du magasin (resultatsAnnuels().magasins[code])
// opts.facteurCA : projection à fin d'année du CA cumulé (12 / nb de mois écoulés ; 1 quand l'année est complète).
// Il ne s'applique qu'aux comparaisons de CA à l'objectif annuel ; les critères stat (taux, paniers) sont déjà des moyennes.
// Prorata de l'objectif individuel, utilisé UNIQUEMENT pour tester l'atteinte (l'objectif noté reste brut).
// Résultats 2026 : seuil 1 000 000 € (contrat 2026) ; contrats 2027 : 1 100 000 €.
export const SEUIL_PRORATA = { 2026: 1000000, 2027: 1100000 };
export function prorataObjectif(objMag, seuil = SEUIL_PRORATA[2026]) { return nz(objMag) != null && objMag > 0 && objMag < seuil ? objMag / seuil : 1; }
// 27/12/2026 : OC Mobile (camion, mag.ocm = true) : l'objectif de CA individuel reste celui de la personne (275 000 €), même si l'objectif
// du camion est inférieur : jamais de prorata de taille. Les autres critères se mesurent comme pour un magasin.
const prorataMag = (mag, seuil) => mag && mag.ocm ? 1 : prorataObjectif(mag && mag.objectif, seuil);

// opts.proratiseTaille : l'objectif individuel est déjà proratisé à la taille du magasin (Cosium) : pas de second prorata.
// opts.tauxPresence : taux de présence d'un alternant (journées école, 0 à 1) ; opts.proratisePresence : objectif déjà ajusté à la présence.
// Les deux prorata se cumulent. opts.mutations : [{ mag, mois }] pour une personne passée par plusieurs magasins dans l'année :
// CA et objectif du magasin sont alors pondérés par le nombre de mois dans chaque magasin (le critère stat d'un manager reste celui de `mag`).
export function resultatsPersonne(personne, mag, opts) {
  opts = opts || {};
  const f = opts.facteurCA > 0 ? opts.facteurCA : 1;
  const s = personne.stats || {}, a = s.audio || {};
  const manager = norm(personne.poste) === 'manager';
  const muts = (opts.mutations || []).filter(m => m && m.mag && Number(m.mois) > 0);
  const totMois = muts.reduce((t, m) => t + Number(m.mois), 0);
  let caMagasinAtteint, pro, objMagPondere = null, caMagPondere = null;
  if (muts.length > 1) {
    objMagPondere = muts.reduce((t, m) => t + Number(m.mois) / totMois * (nz(m.mag.objectif) || 0), 0);
    caMagPondere = muts.reduce((t, m) => t + Number(m.mois) / totMois * (nz(m.mag.ca) == null ? 0 : m.mag.ca * f), 0);
    caMagasinAtteint = objMagPondere > 0 && caMagPondere >= objMagPondere;
    pro = muts.reduce((t, m) => t + Number(m.mois) / totMois * prorataMag(m.mag, opts.seuilProrata), 0);
  } else {
    caMagasinAtteint = !!(mag && nz(mag.objectif) && nz(mag.ca) != null && mag.ca * f >= mag.objectif);
    pro = prorataMag(mag, opts.seuilProrata);
  }
  const proTaille = opts.proratiseTaille ? 1 : pro;
  const tp = opts.tauxPresence == null || opts.proratisePresence ? 1 : Math.max(0, Math.min(1, opts.tauxPresence));
  const objProrata = nz(s.obj) == null ? null : s.obj * proTaille * tp;
  const caPersoAtteint = objProrata != null && nz(s.ca) != null && objProrata > 0 && s.ca * f >= objProrata;
  const evol = evolCaAudio(mag);
  let criteres;
  if (manager) criteres = [...criteresOptique(mag && mag.optique), ...criteresAudio(mag && mag.audio, evol)];
  else if (estAudio(personne.poste)) criteres = criteresAudio({ panier: a.panier, garantie: a.garantie, ventesAdd: a.ventesAdd, depistage: s.depistage }, evol);
  else criteres = criteresOptique({ tc: s.tc, panier: s.panier, sop: s.sop, pcPct: s.pcPct, pcEur: s.pcEur, mdc: s.mdc, pm1: s.pm1 });
  return {
    caPersoAtteint, caMagasinAtteint, criteres, statsOk: criteres.filter(c => c.ok).length, statsTotal: criteres.length,
    mystere: manager && mag ? nz(mag.mystere) : null, caEncaisseTTC: mag && nz(mag.encaisse) != null ? mag.encaisse * f : null,
    objectifPerso: nz(s.obj), prorata: proTaille, prorataPresence: tp, proratiseTaille: !!opts.proratiseTaille, proratisePresence: !!opts.proratisePresence, tauxPresence: opts.tauxPresence == null ? null : opts.tauxPresence, mutation: objMagPondere != null, objectifProrata: objProrata, caPerso: nz(s.ca) == null ? null : nz(s.ca) * f, objectifMagasin: objMagPondere != null ? Math.round(objMagPondere) : (mag ? nz(mag.objectif) : null), caMagasin: caMagPondere != null ? Math.round(caMagPondere) : (mag && nz(mag.ca) != null ? mag.ca * f : null), projete: f !== 1,
  };
}
