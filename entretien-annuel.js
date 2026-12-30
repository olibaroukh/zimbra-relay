// Entretien annuel (janvier) : salaires importés (réservés à Olivier), résultats de l'année lus dans Suivi Stats,
// calcul des augmentations. Module appelé par worker.js pour les chemins /entretien-annuel/*.
// Accès (4/12/2026) : Olivier (session « ALL ») et les animateurs réseau pour les magasins de leur périmètre ; imports et calcul réseau = Olivier seul. Le manager ne voit jamais un salaire.
// Données : table D1 ea_salaires (une ligne par matricule, remplacée à chaque import).

import { calculer, POSTE_EXCEL, PARAMS, REGLAGES_DEFAUT, presenceEtAbsences, familleDe } from './entretien-annuel-calcul.js';
import { resultatsPersonne, CIBLES, contratOcm } from './entretien-annuel-criteres.js';

const PARAMS_ENTREE_MAX = PARAMS.entreeMax;
const ENVELOPPE_AR = 260; // enveloppe discrétionnaire par animateur réseau (€ brut / mois, tous ses magasins), 4/12/2026
// Franchises ajoutées au périmètre (animatrice Vanessa : Montgeron, Vitry, Quincy, Fresnes) en plus des succursales
const FRANCHISES_INCLUSES = ['247001', '247002', '247003', '247004'];
// Seuil de moyenne des objectifs CA individuels 2027 (bruts, jamais proratisés), seuil d'absence et types d'absence : réglages d'Olivier (lireReglages), valeurs par défaut dans entretien-annuel-calcul.js
const mat = v => { const s = String(v == null ? '' : v).trim().replace(/\.0+$/, '').replace(/^0+(?=\d)/, ''); return /^\d+$/.test(s) ? s : null; };
const num = v => { if (v === '' || v == null) return null; const n = Number(String(v).replace(/[\s  ]/g, '').replace(',', '.')); return Number.isFinite(n) ? n : null; };
const txt = (v, max = 80) => String(v == null ? '' : v).trim().slice(0, max);

async function schema(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_mouvements (matricule TEXT PRIMARY KEY, data_json TEXT NOT NULL, maj_le TEXT, maj_par TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_salaires (matricule TEXT PRIMARY KEY, data_json TEXT NOT NULL, maj_le TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_saisies (code TEXT NOT NULL, matricule TEXT NOT NULL, data_json TEXT NOT NULL, statut TEXT NOT NULL DEFAULT \'brouillon\', maj_le TEXT, PRIMARY KEY (code, matricule))').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_validations (code TEXT PRIMARY KEY, signature_ar TEXT NOT NULL, maj_le TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_ajouts (code TEXT NOT NULL, matricule TEXT NOT NULL, data_json TEXT NOT NULL, maj_le TEXT, PRIMARY KEY (code, matricule))').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_derogations (code TEXT PRIMARY KEY, statut TEXT NOT NULL, moyenne REAL, motif TEXT, demande_par TEXT, maj_le TEXT)').run();
  try { await db.prepare('ALTER TABLE ea_derogations ADD COLUMN sous_min INTEGER').run(); } catch (e) { /* colonne déjà là */ }   // 21/12 : nombre de personnes sous l'objectif minimum couvertes par l'accord
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_obj_mag2027 (code TEXT PRIMARY KEY, objectif REAL NOT NULL, maj_le TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_swot (code TEXT PRIMARY KEY, data_json TEXT NOT NULL, maj_le TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_reglages (cle TEXT PRIMARY KEY, valeur TEXT NOT NULL, maj_le TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_objectifs (code TEXT PRIMARY KEY, nb INTEGER NOT NULL, maj_le TEXT)').run();
  // 15/12/2026 : cases « objectifs déjà proratisés » (par magasin), mutations en cours d'année (par matricule), forçages d'Olivier (par matricule),
  // jours d'agenda RH par colonne et par mois (taux de présence des alternants, taux d'absence).
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_options_magasin (code TEXT PRIMARY KEY, proratise_taille INTEGER NOT NULL DEFAULT 0, proratise_presence INTEGER NOT NULL DEFAULT 0, maj_le TEXT, maj_par TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_mutations (matricule TEXT PRIMARY KEY, data_json TEXT NOT NULL, maj_le TEXT, maj_par TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_forcages (matricule TEXT PRIMARY KEY, data_json TEXT NOT NULL, maj_le TEXT)').run();
  // 21/12/2026 : personne passée manager en cours d'année 2026 (augmentation calculée avec le contrat collaborateur signé en janvier)
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_enveloppe_envois (matricule TEXT PRIMARY KEY, data_json TEXT NOT NULL, envoye_le TEXT, envoye_par TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_multi (matricule TEXT PRIMARY KEY, data_json TEXT NOT NULL, maj_le TEXT, maj_par TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_passe_manager (matricule TEXT PRIMARY KEY, maj_le TEXT, maj_par TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_agenda_jours (mois TEXT NOT NULL, matricule TEXT NOT NULL, calendaires INTEGER NOT NULL, jours_json TEXT NOT NULL, maj_le TEXT, PRIMARY KEY (mois, matricule))').run();
}

// Réglages d'Olivier (table ea_reglages, clé « reglages ») fusionnés avec les valeurs par défaut
export async function lireReglages(env) {
  let sauve = {};
  try { const x = await env.DB.prepare("SELECT valeur FROM ea_reglages WHERE cle = 'reglages'").first(); if (x) sauve = JSON.parse(x.valeur) || {}; } catch (e) { }
  const nb = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : d; };
  const types = Array.isArray(sauve.typesAbsence) ? [...new Set(sauve.typesAbsence.map(t => txt(t, 80)).filter(Boolean))].slice(0, 60) : REGLAGES_DEFAUT.typesAbsence;
  return { objectifMinimum: nb(sauve.objectifMinimum, REGLAGES_DEFAUT.objectifMinimum, 0, 5e6), seuilMoyenne: nb(sauve.seuilMoyenne, REGLAGES_DEFAUT.seuilMoyenne, 0, 5e6), seuilAbsenceJours: nb(sauve.seuilAbsenceJours, REGLAGES_DEFAUT.seuilAbsenceJours, 0, 366), seuilEcoleJours: nb(sauve.seuilEcoleJours, REGLAGES_DEFAUT.seuilEcoleJours, 0, 366), typesAbsence: types };
}

// Appelé par l'import « Rapport agenda validés » (worker.js) : conserve, pour chaque salarié du réseau et par mois, les jours de chaque colonne
// d'absence et de « Journée école » (colonnes à 0 ignorées), pour calculer ensuite le taux de présence et le taux d'absence de l'année.
const COLONNES_IGNOREES = /^(matricule|nom|pr[eé]nom|magasins|type contrat|dur[eé]e total|unnamed|nombre de jours|heures travaill|tr )/i;
export async function enregistrerAgendaJours(db, mois, joursCalendaires, rows) {
  await schema(db);
  const maj = new Date().toISOString(), stmts = [];
  for (const row of rows || []) {
    const m = mat(row['Matricule']); if (!m) continue;
    const jours = {};
    for (const [k, v] of Object.entries(row)) {
      if (COLONNES_IGNOREES.test(String(k).trim()) || /p[eé]riodes\s*$/i.test(String(k))) continue;
      const n = num(v); if (n != null && n > 0 && n <= 366) jours[String(k).trim()] = n;
    }
    stmts.push(db.prepare('INSERT INTO ea_agenda_jours (mois, matricule, calendaires, jours_json, maj_le) VALUES (?, ?, ?, ?, ?) ON CONFLICT(mois, matricule) DO UPDATE SET calendaires = excluded.calendaires, jours_json = excluded.jours_json, maj_le = excluded.maj_le').bind(mois, m, joursCalendaires, JSON.stringify(jours), maj));
  }
  for (let i = 0; i < stmts.length; i += 400) await db.batch(stmts.slice(i, i + 400));
  return stmts.length;
}

async function calculReseau(ctx, env) {
  if (!ctx.suivi || typeof ctx.suivi.resultatsAnnuels !== 'function') return { erreur: 'Suivi Stats ne fournit pas encore les résultats annuels', statut: 503 };
  const res = await ctx.suivi.resultatsAnnuels();
  if (!res || !res.mois) return { erreur: 'Aucun mois enregistré dans Suivi Stats', statut: 404 };
  const sal = {};
  ((await env.DB.prepare('SELECT matricule, data_json FROM ea_salaires').all()).results || []).forEach(r => { try { sal[r.matricule] = JSON.parse(r.data_json); } catch (e) { } });
  const nbObj = {}; ((await env.DB.prepare('SELECT code, nb FROM ea_objectifs').all()).results || []).forEach(r => { nbObj[String(r.code)] = r.nb; });
  // Succursales + les 4 franchises de FRANCHISES_INCLUSES (autres franchises hors périmètre) : filtre sur le type du référentiel
  const libelles = {}, succ = new Set(); let typesConnus = false;
  try { (await ctx.magasins()).forEach(m => { libelles[String(m.code)] = m.libelle || ''; if (m.type) typesConnus = true; if (m.type === 'Succursale' || FRANCHISES_INCLUSES.includes(String(m.code))) succ.add(String(m.code)); }); } catch (e) { }
  // 27/12/2026 : OC Mobile succursales (camions, absents du référentiel des applis terrain) : comptés comme des succursales
  const ocmCodes = new Set(); (res.ocm || []).forEach(o => { const c = String(o.code); ocmCodes.add(c); succ.add(c); if (!libelles[c]) libelles[c] = o.libelle || c; });
  const magDe = c => { const m = (res.magasins || {})[String(c)]; return m && ocmCodes.has(String(c)) ? { ...m, ocm: true } : m; };
  const filtrer = typesConnus && succ.size > 0;
  // Année incomplète : le CA cumulé est projeté à fin décembre (× 12 / mois écoulés) pour comparer à l'objectif annuel
  const nbMois = Math.min(12, Math.max(1, parseInt(String(res.mois).slice(5, 7), 10) || 12));
  const facteurCA = 12 / nbMois;
  // Corrections saisies à la main pendant l'entretien (CA personnel / CA magasin, avec explication) : l'augmentation est recalculée avec elles
  const corr = {};
  ((await env.DB.prepare('SELECT code, matricule, data_json FROM ea_saisies').all()).results || []).forEach(x => { try { const d = JSON.parse(x.data_json); if (d.corrections && Object.keys(d.corrections).length && !d.absent) corr[x.code + '|' + x.matricule] = { c: d.corrections, m: d.motifs || {} }; } catch (e) { } });
  // 15/12/2026 : réglages, cases « déjà proratisés », mutations, forçages, agenda RH (présence / absences)
  const regl = await lireReglages(env);
  const options = {}; ((await env.DB.prepare('SELECT code, proratise_taille, proratise_presence FROM ea_options_magasin').all()).results || []).forEach(x => { options[String(x.code).trim().replace(/^0+(?=\d)/, '')] = { taille: !!x.proratise_taille, presence: !!x.proratise_presence }; });
  const mutations = {}; ((await env.DB.prepare('SELECT matricule, data_json FROM ea_mutations').all()).results || []).forEach(x => { try { const d = JSON.parse(x.data_json); if (d && Array.isArray(d.lignes) && d.lignes.length) mutations[x.matricule] = d.lignes; } catch (e) { } });
  const forcages = {}; ((await env.DB.prepare('SELECT matricule, data_json, maj_le FROM ea_forcages').all()).results || []).forEach(x => { try { forcages[x.matricule] = { ...JSON.parse(x.data_json), maj: x.maj_le }; } catch (e) { } });
  const multis = {}; ((await env.DB.prepare('SELECT matricule, data_json FROM ea_multi').all()).results || []).forEach(x => { try { multis[x.matricule] = JSON.parse(x.data_json); } catch (e) { } });
  const passes = {}; ((await env.DB.prepare('SELECT matricule FROM ea_passe_manager').all()).results || []).forEach(x => { passes[x.matricule] = true; });
  const agenda = {}, moisAgenda = new Set();
  ((await env.DB.prepare("SELECT mois, matricule, calendaires, jours_json FROM ea_agenda_jours WHERE mois >= ? AND mois <= ?").bind(String(res.annee || CIBLES.annee) + '-01', String(res.annee || CIBLES.annee) + '-12').all()).results || []).forEach(x => {
    try { (agenda[x.matricule] = agenda[x.matricule] || []).push({ mois: x.mois, calendaires: x.calendaires, jours: JSON.parse(x.jours_json) }); moisAgenda.add(x.mois); } catch (e) { }
  });
  const lignes = [], vus = new Set();
  for (const p of Object.values(res.personnes || {})) {
    const s = sal[p.matricule]; vus.add(p.matricule);
    const codes = filtrer ? (p.codes || []).filter(c => succ.has(String(c))) : (p.codes || []);
    if (filtrer && !codes.length) continue; // personne rattachée uniquement à des franchises ou à l'international
    // 21/12/2026 : collaborateur sur plusieurs magasins : par défaut le 1er magasin ; au choix de l'équipe : un magasin retenu, ou une répartition en % (objectif et prorata pondérés)
    const mu = codes.length > 1 ? multis[mat(p.matricule)] : null; let code = codes[0] || null, multiOpts = null;
    // OC Mobile : par défaut, la personne est évaluée sur son camion (objectif individuel de 275 000 € conservé) ; la fiche permet de choisir son magasin ou une répartition
    const codeOcm = codes.find(c => ocmCodes.has(String(c)));
    if (codeOcm && !mu) code = String(codeOcm);
    if (mu && mu.mode === 'retenu' && codes.map(String).includes(String(mu.code))) code = String(mu.code);
    else if (mu && mu.mode === 'repartition' && Array.isArray(mu.parts)) {
      const ps = mu.parts.filter(x => codes.map(String).includes(String(x.code)) && magDe(x.code));
      if (ps.length > 1) { code = String(ps.slice().sort((a, b) => b.part - a.part)[0].code); multiOpts = ps.map(x => ({ mag: magDe(x.code), mois: Math.round(x.part * 12) / 100 })); }
    }
    const mag = code ? magDe(code) : null;
    const cleM = mat(p.matricule), pa = presenceEtAbsences(agenda[cleM] || [], regl), opt = options[String(code == null ? '' : code).trim().replace(/^0+(?=\d)/, '')] || {};
    // Mutation : lignes (magasin, mois) saisies ; le magasin actuel est ajouté avec les mois restants s'il n'y figure pas
    let mutLignes = mutations[cleM] ? mutations[cleM].map(l => ({ code: String(l.code), mois: Number(l.mois) })) : null, mutOpts = null;
    if (mutLignes && code && !mutLignes.some(l => l.code === String(code))) mutLignes.push({ code: String(code), mois: Math.max(1, Math.round((12 - mutLignes.reduce((t, l) => t + l.mois, 0)) * 10) / 10) });
    if (mutLignes) { mutOpts = mutLignes.map(l => ({ mag: magDe(l.code), mois: l.mois })).filter(x => x.mag); if (mutOpts.length < 2) mutOpts = null; }
    if (!mutOpts && multiOpts) mutOpts = multiOpts;
    // Passé manager en 2026 : résultats et montant calculés comme un opticien / vendeur (contrat collaborateur signé en janvier) ; le plafond de salaire reste celui du poste actuel
    const posteEff = p.poste || (s && POSTE_EXCEL[s.posteExcel]) || null, passeMgr = !!passes[cleM] && familleDe(posteEff) === 'manager';
    // 30/12/2026 : contrat 2026 « Manager OCM » des camions concernés (Nantes, Claye-Souilly, Toulouse) : CA du camion, stats du camion, demi-journées, indus.
    // Appliqué seulement si la personne est évaluée sur le camion seul (pas de répartition entre points de vente) et n'est pas « passée manager ».
    const ctOcm = code && ocmCodes.has(String(code)) && !mutOpts && !passeMgr ? contratOcm(libelles[String(code)], mag) : null;
    const r = resultatsPersonne({ poste: passeMgr ? 'opticien/vendeur' : p.poste, stats: p.stats }, mag, { facteurCA, proratiseTaille: !!opt.taille, proratisePresence: !!opt.presence, tauxPresence: pa.tauxPresence, mutations: mutOpts, contratOcm: ctOcm });
    r.tauxAbsence = pa.tauxAbsence; r.absenceRetenue = pa.absenceRetenue;
    if (forcages[cleM]) r.forcage = forcages[cleM];
    if (code && nbObj[code] != null) r.nbObjectifs = nbObj[code]; // tableau d'Olivier : prioritaire sur le décompte automatique
    const cp = codes.map(c => corr[c + '|' + p.matricule]).find(Boolean), corrige = [];
    if (cp) {
      r.origine = { caPerso: r.caPerso, caMagasin: r.caMagasin };
      const vp = Number(cp.c.caPerso), vm = Number(cp.c.caMagasin);
      if (cp.c.caPerso != null && cp.c.caPerso !== '' && Number.isFinite(vp) && cp.m.caPerso) { r.caPerso = vp; r.caPersoAtteint = r.objectifProrata != null && r.objectifProrata > 0 && vp >= r.objectifProrata; corrige.push('caPerso'); }
      if (cp.c.caMagasin != null && cp.c.caMagasin !== '' && Number.isFinite(vm) && cp.m.caMagasin) { r.caMagasin = vm; r.caMagasinAtteint = !!(r.objectifMagasin && vm >= r.objectifMagasin); corrige.push('caMagasin'); }
    }
    r.corrige = corrige;
    const c = calculer({ poste: posteEff, famille: passeMgr ? 'collab' : (ctOcm ? 'ocm' : undefined), entree: p.entree, heures: s ? s.heures : null, salaire39: s ? s.salaire39 : null, salaireTpsTravail: s ? s.salaireTps : null, primeObj: s ? s.primeObj : null }, r);
    // Prime de salaire expert : 500 € calculés automatiquement (on ne connaît pas l'historique) ; l'AR peut saisir le montant réellement dû
    // (ex. 600 € si 500 € touchés l'an dernier, +100 € par an, plafond 1000 €). Au contrat : toujours le montant à verser + 100 € (600 € en automatique, 700 € dans l'exemple).
    // Ne concerne pas les primes exceptionnelles, indépendantes.
    if (c.primeExpert > 0) {
      c.primeExpertAuto = c.primeExpert; c.primeExpertContrat = Math.min(c.primeExpert + 100, 1000);
      const vx = cp && cp.c.primeExpert != null && cp.c.primeExpert !== '' ? Number(cp.c.primeExpert) : NaN;
      if (cp && cp.m.primeExpert && Number.isFinite(vx) && vx >= 0) {
        c.primeExpert = Math.min(Math.round(vx), 1000); c.primeExpertContrat = Math.min(c.primeExpert + 100, 1000); corrige.push('primeExpert');
      }
    }
    if (!s) c.alertes.push('Absent(e) du tableau de salaires');
    if (codes.length > 1) c.alertes.push('Plusieurs magasins (' + codes.join(', ') + ') : ' + (multiOpts ? 'répartition ' + mu.parts.map(x => x.code + ' ' + x.part + ' %').join(' / ') : (mu ? 'magasin retenu ' + code : 'résultats du magasin ' + code + ' (à choisir ou à répartir sur la fiche)')));
    lignes.push({ heures: s ? s.heures : null, matricule: p.matricule, nom: p.nom, prenom: p.prenom, poste: p.poste, entree: p.entree, codes, multi: mu || null, magasin: code ? (libelles[code] || code) : '', resultats: r, calcul: c, agenda: pa, mutation: mutLignes, options: opt, passeManager: passeMgr, salaire: s ? { heures: s.heures, salaire39: s.salaire39, salaireTps: s.salaireTps, primeObj: s.primeObj, cumulPrimes: s.cumulPrimes == null ? null : s.cumulPrimes, joursAbsenceRh: s.joursAbsenceRh == null ? null : s.joursAbsenceRh } : null });
  }
  const sansRh = Object.values(sal).filter(s => !vus.has(s.matricule)).map(s => ({ matricule: s.matricule, nom: s.nom, prenom: s.prenom, magasin: s.magasin }));
  return { ok: true, reglages: regl, moisAgenda: [...moisAgenda].sort(), succursalesSeulement: filtrer, ocm: res.ocm || [], objectifsImportes: Object.keys(nbObj).length, mois: res.mois, annee: res.annee, nbMois, projection: nbMois < 12, cibles: CIBLES, lignes, sansRh };
}

// Tableau des gratifications du contrat (cas 1 / cas 2) avec, pour chaque ligne, le résultat réel et si elle est acquise
function gratifications(manager, r, casRetenu) {
  const P = manager ? PARAMS.manager : PARAMS.collab;
  const caPerso = { id: 'caPerso', libelle: 'Chiffre d\'affaires annuel individuel totalement réalisé', reel: r.caPerso, objectif: r.objectifProrata != null ? r.objectifProrata : r.objectifPerso, objectifBrut: r.objectifPerso, prorataTaille: r.proratiseTaille ? 1 : (r.prorata == null ? 1 : r.prorata), tailleDeja: !!r.proratiseTaille, prorataPresence: r.prorataPresence == null ? 1 : r.prorataPresence, presenceDeja: !!r.proratisePresence, tauxPresence: r.tauxPresence == null ? null : r.tauxPresence, unite: '€', ok: !!r.caPersoAtteint };
  const caMag = { id: 'caMagasin', libelle: 'Chiffre d\'affaires annuel du magasin totalement réalisé', reel: r.caMagasin, objectif: r.objectifMagasin, unite: '€', ok: !!r.caMagasinAtteint };
  const stats = { id: 'stats', libelle: P.statsRequis + ' des ' + P.statsTotal + ' critères de stat ' + (manager ? 'du magasin' : 'individuelles') + ' totalement réalisés', reel: r.statsOk, objectif: P.statsRequis, sur: P.statsTotal, unite: 'critères', ok: (r.statsOk || 0) >= P.statsRequis, criteres: r.criteres };
  if (manager) {
    const myst = { id: 'mystere', libelle: 'Client mystère supérieur ou égal à ' + P.mystereSeuil + '/100', reel: r.mystere, objectif: P.mystereSeuil, unite: '/100', ok: r.mystere != null && r.mystere >= P.mystereSeuil };
    return { casRetenu, cas1: [{ ...caMag, montant: P.cas1 }], cas2: [{ ...caPerso, montant: P.caPerso }, { ...stats, montant: P.stats }, { ...myst, montant: P.mystere }], totalCas2: P.caPerso + P.stats + P.mystere, labelCas1: 'Cas 1 : l\'objectif de CA du magasin est réalisé', labelCas2: 'Cas 2 : l\'objectif de CA du magasin n\'est pas réalisé' };
  }
  return { casRetenu, cas1: [{ ...caPerso, montant: P.cas1 }], cas2: [{ ...caMag, montant: P.caMagasin }, { ...stats, montant: P.stats }], totalCas2: P.caMagasin + P.stats, labelCas1: 'Cas 1 : l\'objectif de CA personnel est réalisé', labelCas2: 'Cas 2 : l\'objectif de CA personnel n\'est pas réalisé' };
}

// Membres d'un magasin : personnes rattachées par Suivi Stats + personnes ajoutées à la main (oubliées de la liste)
// Mouvements de janvier 2027 : changement de poste (contrat 2027 collaborateur / manager) et changement de magasin (la personne passe dans la liste du NOUVEAU magasin)
async function lireMouvements(env) {
  const out = {};
  ((await env.DB.prepare('SELECT matricule, data_json FROM ea_mouvements').all()).results || []).forEach(x => { try { out[x.matricule] = JSON.parse(x.data_json); } catch (e) { } });
  return out;
}
const sansZeros = c => String(c == null ? '' : c).trim().replace(/^0+(?=\d)/, '');
async function membres(env, r, code) {
  const ajouts = ((await env.DB.prepare('SELECT matricule, data_json FROM ea_ajouts WHERE code = ?').bind(code).all()).results || []);
  const mv = await lireMouvements(env), cc = sansZeros(code);
  const base = r.lignes.filter(l => (l.codes || []).map(String).includes(code) && !(mv[l.matricule] && mv[l.matricule].nouveauCode && sansZeros(mv[l.matricule].nouveauCode) !== cc));
  const vus = new Set(base.map(l => String(l.matricule)));
  const out = base.slice();
  for (const a of ajouts) {
    let d = {}; try { d = JSON.parse(a.data_json); } catch (e) { }
    if (d.manuel) out.push({ matricule: a.matricule, nom: d.nom, prenom: d.prenom, poste: d.poste, entree: d.entree || null, manuel: true, ajoute: true, codes: [code] });
    else if (!vus.has(String(a.matricule))) { const l = r.lignes.find(x => String(x.matricule) === String(a.matricule)); if (l) out.push({ ...l, ajoute: true }); }
  }
  // arrivées d'autres magasins (changement de magasin en janvier 2027)
  for (const [m, d] of Object.entries(mv)) {
    if (!d.nouveauCode || sansZeros(d.nouveauCode) !== cc || out.some(l => String(l.matricule) === String(m))) continue;
    const l = r.lignes.find(x => String(x.matricule) === String(m)); if (l) out.push({ ...l, arriveDe: d.deCode || null, codes: [code] });
  }
  return out.map(l => { const d = mv[l.matricule] || {}; return { ...l, mouvement: (d.contrat2027 || d.nouveauCode) ? d : null, manager2027: d.contrat2027 ? d.contrat2027 === 'manager' : String(l.poste || '').toLowerCase().includes('manager') }; });
}

// Enveloppe de l'animateur réseau : total déjà réparti sur tous les magasins du même AR
async function enveloppeAr(ctx, env, code, sauf) {
  let mags = []; try { mags = await ctx.magasins(); } catch (e) { }
  const ar = (mags.find(m => String(m.code) === String(code)) || {}).animateur || '';
  const codes = new Set(mags.filter(m => ar && (m.animateur || '') === ar).map(m => String(m.code)));
  codes.add(String(code));
  let utilise = 0; const mv = await lireMouvements(env);
  ((await env.DB.prepare('SELECT code, matricule, data_json FROM ea_saisies').all()).results || []).forEach(x => {
    if (!codes.has(String(x.code)) || (sauf && x.code === sauf.code && x.matricule === sauf.matricule)) return;
    if (mv[x.matricule] && mv[x.matricule].nouveauCode && sansZeros(mv[x.matricule].nouveauCode) !== sansZeros(x.code)) return;
    try { const e = JSON.parse(x.data_json).enveloppe; if (e) utilise += (e.fixe || 0) + (e.prime || 0); } catch (er) { }
  });
  return { ar, plafond: ENVELOPPE_AR, utilise: Math.round(utilise * 100) / 100 };
}

// 21/12/2026 : suivi de l'envoi à la RH des montants pris sur l'enveloppe. L'enveloppe reste modifiable après la validation de l'équipe ;
// « Clôturer » envoie à Olivier un mail avec ce qui est nouveau ou modifié depuis le dernier envoi (Olivier le transmet à sa RH).
async function codesDeLAr(ctx, code) {
  let mags = []; try { mags = await ctx.magasins(); } catch (e) { }
  const ar = (mags.find(m => String(m.code) === String(code)) || {}).animateur || '';
  const codes = new Set(mags.filter(m => ar && (m.animateur || '') === ar).map(m => String(m.code)));
  codes.add(String(code));
  return { ar, codes, mags };
}
const memeEnv = (a, b) => ((a && a.fixe) || 0) === ((b && b.fixe) || 0) && ((a && a.prime) || 0) === ((b && b.prime) || 0);
// Pour chaque personne des magasins de l'AR : montant actuel, montant déjà envoyé, statut
async function etatEnvoiEnveloppe(env, codes) {
  const out = {}; let dernier = null;
  const prev = {}; ((await env.DB.prepare('SELECT matricule, data_json, envoye_le FROM ea_enveloppe_envois').all()).results || []).forEach(x => { try { prev[x.matricule] = { ...JSON.parse(x.data_json), envoye_le: x.envoye_le }; } catch (e) { } });
  ((await env.DB.prepare('SELECT code, matricule, data_json FROM ea_saisies').all()).results || []).forEach(x => {
    if (!codes.has(String(x.code))) return;
    let e = null; try { e = JSON.parse(x.data_json).enveloppe || null; } catch (er) { }
    const p = prev[x.matricule] || null;
    if (!e && !p) return;
    out[x.matricule] = { code: x.code, cur: e ? { fixe: e.fixe || 0, prime: e.prime || 0, maj: e.maj || null, par: e.par || null } : null, prev: p ? { fixe: p.fixe || 0, prime: p.prime || 0, nom: p.nom || '', code: p.code || x.code, envoye_le: p.envoye_le } : null };
    const o = out[x.matricule]; o.statut = memeEnv(o.cur, o.prev) ? 'envoye' : (o.prev ? (o.cur ? 'modifie' : 'retire') : 'a_envoyer');
    if (p && p.envoye_le && (!dernier || p.envoye_le > dernier)) dernier = p.envoye_le;
  });
  return { personnes: out, dernierEnvoi: dernier, enAttente: Object.values(out).filter(o => o.statut !== 'envoye').length };
}
// Marges d'une personne : jamais au-delà du plafond de salaire ni de la prime d'objectif maximale (après son augmentation calculée) ; experts exclus
function margesEnveloppe(l) {
  const c = l.calcul || {};
  if (l.manuel) return { eligible: true, fixe: null, prime: null, motif: 'personne saisie à la main : plafonds non vérifiés' };
  if (c.salaireDejaPlafond) return { eligible: false, fixe: 0, prime: 0, motif: 'salaire expert déjà atteint' };
  const sal = c.nouveauSalaire39, pl = c.plafond, pr = c.nouvellePrimeObj;
  return { eligible: true, fixe: pl != null && sal != null ? Math.max(0, Math.round((pl - sal) * 100) / 100) : null, prime: pr != null ? Math.max(0, Math.round((PARAMS.primeObjMax - pr) * 100) / 100) : null, motif: pl == null || sal == null ? 'salaire inconnu : plafond non vérifié' : null };
}

// ctx : { request, env, url, corsHeaders, suivi, verifierAr, storeSecret }
// Moyenne des objectifs bruts saisis pour les personnes présentes du magasin (21/12 : manager compris ; absents et objectifs non renseignés exclus)
// et contrôle de l'objectif minimum (21/12 : 220 000 € pour 39 h, ramené aux heures du contrat et, pour un alternant, au temps de présence).
async function moyenneEquipe(env, r, code) {
  const saisies = {};
  ((await env.DB.prepare('SELECT matricule, data_json FROM ea_saisies WHERE code = ?').bind(code).all()).results || []).forEach(x => { try { saisies[x.matricule] = JSON.parse(x.data_json); } catch (e) { } });
  const regl = await lireReglages(env), valeurs = [], poids = [], sousMin = [];
  const membresEq = await membres(env, r, code);
  // 27/12/2026 : collaborateur réparti sur plusieurs points de vente (camion compris) : son objectif 2027 compte dans la moyenne de chaque point de vente
  // au prorata de sa présence (part saisie dans « Plusieurs magasins ») ; la saisie est lue où qu'elle ait été faite
  const partDe = l => { const mu = l.multi; if (!mu || mu.mode !== 'repartition' || !Array.isArray(mu.parts)) return 1; const x = mu.parts.find(y => sansZeros(y.code) === sansZeros(code)); return x ? Math.max(0, Number(x.part) / 100) : 0; };
  for (const l of membresEq) if (l.multi && l.multi.mode === 'repartition' && !saisies[l.matricule]) {
    const x = await env.DB.prepare('SELECT data_json FROM ea_saisies WHERE matricule = ? ORDER BY maj_le DESC').bind(String(l.matricule)).first();
    if (x) { try { saisies[l.matricule] = JSON.parse(x.data_json); } catch (e) { } }
  }
  membresEq.forEach(l => {
    const sa = saisies[l.matricule]; if (!sa || sa.absent || sa.objectif2027 == null) return;
    const v = Number(sa.objectif2027); if (!Number.isFinite(v)) return;
    const w = partDe(l); if (!(w > 0)) return;
    valeurs.push(v); poids.push(w);
    let min = regl.objectifMinimum;
    if (l.heures > 0 && l.heures < PARAMS.heuresPleinTemps) min *= l.heures / PARAMS.heuresPleinTemps;
    if (l.agenda && l.agenda.tauxPresence != null) min *= Math.max(0, Math.min(100, l.agenda.tauxPresence)) / 100;
    min = Math.round(min);
    if (min > 0 && v < min) sousMin.push({ matricule: l.matricule, nom: ((l.prenom || '') + ' ' + (l.nom || '')).trim(), objectif: Math.round(v), minimum: min });
  });
  const n = valeurs.length, totPoids = poids.reduce((a, b) => a + b, 0), valeur = n && totPoids > 0 ? Math.round(valeurs.reduce((a, b, i) => a + b * poids[i], 0) / totPoids) : null;
  const der = await env.DB.prepare('SELECT statut, moyenne, motif, demande_par, maj_le, sous_min FROM ea_derogations WHERE code = ?').bind(code).first();
  const seuilMoyenne = regl.seuilMoyenne;
  const sous = valeur != null && valeur < seuilMoyenne;
  // une dérogation accordée vaut pour la moyenne et le nombre de personnes sous le minimum au moment de l'accord : si cela se dégrade, il faut un nouvel accord
  const accordee = !!(der && der.statut === 'accordee' && valeur != null && valeur >= Math.round(Number(der.moyenne) || 0) && sousMin.length <= (Number(der.sous_min) || 0));
  return { valeur, n, seuil: seuilMoyenne, sous, minimum: regl.objectifMinimum, sousMin, ok: (!sous && !sousMin.length) || accordee, derogation: der ? { statut: der.statut, moyenne: der.moyenne, motif: der.motif, demandePar: der.demande_par, maj: der.maj_le } : null };
}

export async function traiterEntretienAnnuel(ctx) {
  let { request } = ctx; const { env, url } = ctx;
  const chemin = url.pathname.replace(/^\/entretien-annuel\//, '');
  const rep = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...ctx.corsHeaders } });
  if (!env.DB) return rep({ ok: false, error: 'Base D1 non liée au Worker' }, 500);
  // Accès : Olivier (session « ALL ») et les animateurs réseau, limités aux magasins de leur périmètre ; le manager n'a pas d'accès direct
  let ar = null;
  if (request.headers.get('X-Store-Token') === ctx.storeSecret) { try { ar = await ctx.verifierAr(request.headers.get('X-AR-Session')); } catch (e) { } }
  // 15/12/2026 : accès du MANAGER d'un magasin par le poste enregistré (code PIN du magasin, en-tête X-Magasin-Session), sans compte Zimbra.
  // Strictement limité à SON magasin, à la vue « manager » (jamais de salaire ni d'enveloppe) et à quelques routes ; jamais les droits de l'AR.
  let codeManager = null;
  // Une session AR présentée mais périmée donne 401 (l'appli redemande la connexion Zimbra) : elle ne doit jamais retomber en « manager » parce qu'un poste magasin est aussi enregistré sur le même navigateur
  if (!ar && !request.headers.get('X-AR-Session') && request.headers.get('X-Store-Token') === ctx.storeSecret && ctx.verifierMagasin) { try { codeManager = await ctx.verifierMagasin(request.headers.get('X-Magasin-Session')); } catch (e) { } }
  if (codeManager) {
    if (!['equipe', 'saisie', 'swot', 'options-magasin', 'mutation', 'multi-magasins', 'cas-particulier'].includes(chemin)) return rep({ ok: false, error: 'Non autorisé pour un manager.' }, 403);
    const meme = c => String(c == null ? '' : c).trim().replace(/^0+(?=\d)/, '') === String(codeManager).trim().replace(/^0+(?=\d)/, '');
    if (request.method === 'GET') {
      if (!meme(url.searchParams.get('code'))) return rep({ ok: false, error: 'Magasin hors de votre périmètre.' }, 403);
      url.searchParams.set('vue', 'manager');
    } else {
      const c = await request.clone().json().catch(() => ({}));
      if (!c || !meme(c.code)) return rep({ ok: false, error: 'Magasin hors de votre périmètre.' }, 403);
      c.parAr = false; // le manager n'a jamais les droits de l'AR (équipe validée = verrouillée pour lui)
      if (c.matricule != null && chemin !== 'swot' && chemin !== 'options-magasin') { // seulement une personne de SON équipe
        const rr = await calculReseau(ctx, env);
        if (rr.erreur || !(await membres(env, rr, String(c.code).trim())).some(l => String(l.matricule) === String(c.matricule))) return rep({ ok: false, error: 'Personne hors de votre équipe.' }, 403);
      }
      request = new Request(request.url, { method: request.method, headers: request.headers, body: JSON.stringify(c) });
    }
    ar = 'MANAGER:' + codeManager;
  }
  if (!ar) return rep({ ok: false, error: 'Connexion animateur réseau requise.' }, 401);
  const estAdmin = ar === 'ALL', estManager = !!codeManager;
  // Salaires : seuls Olivier et les animateurs réseau nommés ; les sessions « Nom <adresse> » (directeurs pays, franchisés, autres) sont refusées
  if (!estAdmin && /@/.test(String(ar))) return rep({ ok: false, error: 'Réservé aux animateurs réseau.' }, 403);
  if (['salaires-import', 'objectifs-import', 'objectifs-magasins-import', 'reinitialiser', 'etat', 'calcul', 'derogations', 'derogation-decision', 'signature-olivier', 'reglages', 'forcage'].includes(chemin) && !estAdmin) return rep({ ok: false, error: 'Réservé à Olivier.' }, 403);
  if (!estAdmin && !estManager && chemin !== 'rechercher' && chemin !== 'camions') {
    let codeReq = url.searchParams.get('code');
    if (!codeReq && request.method === 'POST') { const c = await request.clone().json().catch(() => ({})); codeReq = c && c.code; }
    if (!codeReq || !(ctx.autoriseMagasin && await ctx.autoriseMagasin(ar, String(codeReq).trim()))) return rep({ ok: false, error: 'Magasin hors de votre périmètre.' }, 403);
  }

  try {
    await schema(env.DB);

    // Import du tableau de salaires (lignes déjà lues par la page à partir de l'Excel) — remplace l'import précédent
    if (chemin === 'salaires-import' && request.method === 'POST') {
      const b = await request.json();
      const lignes = Array.isArray(b.lignes) ? b.lignes : [];
      // Deux fichiers possibles, de même format : « succursales » (par défaut) et « franchises » ; chaque import ne remplace que ses propres lignes
      const source = b.source === 'franchises' ? 'franchises' : 'succursales';
      const garde = [], vus = new Set();
      for (const l of lignes) {
        const m = mat(l.matricule); if (!m || vus.has(m)) continue; vus.add(m);
        garde.push({ matricule: m, nom: txt(l.nom), prenom: txt(l.prenom), source, magasin: txt(l.magasin), posteExcel: txt(l.poste, 40), heures: num(l.heures), salaire39: num(l.salaire39), salaireTps: num(l.salaireTps), primeObj: num(l.primeObj), cumulPrimes: num(l.cumulPrimes), joursAbsenceRh: num(l.joursAbsenceRh) });
      }
      if (!garde.length) return rep({ ok: false, error: 'Aucune ligne exploitable (matricule + salaire)' }, 400);
      const maj = new Date().toISOString();
      await env.DB.prepare("DELETE FROM ea_salaires WHERE COALESCE(json_extract(data_json, '$.source'), 'succursales') = ?").bind(source).run();
      for (let i = 0; i < garde.length; i += 50) {
        await env.DB.batch(garde.slice(i, i + 50).map(g => env.DB.prepare('INSERT OR REPLACE INTO ea_salaires (matricule, data_json, maj_le) VALUES (?, ?, ?)').bind(g.matricule, JSON.stringify(g), maj)));
      }
      return rep({ ok: true, nb: garde.length, maj });
    }

    // Nombre d'objectifs atteints par magasin (tableau fourni par Olivier) : multiplicateur de la règle 4 (prime d'objectif plafonnée)
    if (chemin === 'objectifs-import' && request.method === 'POST') {
      const b = await request.json();
      const code = v => { const t = String(v == null ? '' : v).trim().toUpperCase().replace(/\.0+$/, '').replace(/^0+(?=\d)/, ''); return /^[0-9A-Z-]+$/.test(t) ? t : null; };
      const garde = [], vus = new Set();
      for (const l of (Array.isArray(b.lignes) ? b.lignes : [])) {
        const c = code(l.code), n = num(l.nb);
        if (!c || vus.has(c) || n == null || n < 0 || n > 50) continue; vus.add(c); garde.push([c, Math.round(n)]);
      }
      if (!garde.length) return rep({ ok: false, error: 'Aucune ligne exploitable (code magasin + nombre d\'objectifs)' }, 400);
      const maj = new Date().toISOString();
      await env.DB.prepare('DELETE FROM ea_objectifs').run();
      for (let i = 0; i < garde.length; i += 50) await env.DB.batch(garde.slice(i, i + 50).map(([c, n]) => env.DB.prepare('INSERT INTO ea_objectifs (code, nb, maj_le) VALUES (?, ?, ?)').bind(c, n, maj)));
      return rep({ ok: true, nb: garde.length, maj });
    }

    // Objectifs annuels 2027 des magasins (CA) : pas encore dans Suivi Stats au moment des entretiens → importés ici
    if (chemin === 'objectifs-magasins-import' && request.method === 'POST') {
      const b = await request.json();
      const code = v => { const t = String(v == null ? '' : v).trim().toUpperCase().replace(/\.0+$/, '').replace(/^0+(?=\d)/, ''); return /^[0-9A-Z-]+$/.test(t) ? t : null; };
      const garde = [], vus = new Set();
      for (const l of (Array.isArray(b.lignes) ? b.lignes : [])) {
        const c = code(l.code), n = num(l.objectif);
        if (!c || vus.has(c) || n == null || n < 10000 || n > 100000000) continue; vus.add(c); garde.push([c, Math.round(n)]);
      }
      if (!garde.length) return rep({ ok: false, error: 'Aucune ligne exploitable (code magasin + objectif annuel en €)' }, 400);
      const maj = new Date().toISOString();
      await env.DB.prepare('DELETE FROM ea_obj_mag2027').run();
      for (let i = 0; i < garde.length; i += 50) await env.DB.batch(garde.slice(i, i + 50).map(([c, n]) => env.DB.prepare('INSERT INTO ea_obj_mag2027 (code, objectif, maj_le) VALUES (?, ?, ?)').bind(c, n, maj)));
      return rep({ ok: true, nb: garde.length, maj });
    }
    // Remise à zéro des saisies de test (entretiens, validations, ajouts, dérogations). Garde : salaires, objectifs importés, signature d'Olivier.
    if (chemin === 'reinitialiser' && request.method === 'POST') {
      const b = await request.json();
      if (b.confirmation !== 'EFFACER') return rep({ ok: false, error: 'Confirmation manquante' }, 400);
      for (const t of ['ea_saisies', 'ea_validations', 'ea_ajouts', 'ea_derogations', 'ea_swot', 'ea_options_magasin', 'ea_mutations', 'ea_forcages', 'ea_mouvements', 'ea_passe_manager', 'ea_enveloppe_envois', 'ea_multi']) await env.DB.prepare('DELETE FROM ' + t).run();
      return rep({ ok: true });
    }

    // 28/12/2026 : camions OC Mobile (succursales actives) pour la liste des magasins de l'entretien annuel : tous pour Olivier, ceux de son périmètre pour un AR
    if (chemin === 'camions' && request.method === 'GET') {
      const tous = typeof ctx.camionsOcm === 'function' ? await ctx.camionsOcm() : [];
      const liste = [];
      for (const c of tous) { if (estAdmin || (ctx.autoriseMagasin && await ctx.autoriseMagasin(ar, c.code))) liste.push({ code: c.code, libelle: c.libelle }); }
      return rep({ ok: true, camions: liste });
    }

    if (chemin === 'etat' && request.method === 'GET') {
      const r = await env.DB.prepare('SELECT COUNT(*) AS nb, MAX(maj_le) AS maj FROM ea_salaires').first();
      const o = await env.DB.prepare('SELECT COUNT(*) AS nb, MAX(maj_le) AS maj FROM ea_objectifs').first();
      const m27 = await env.DB.prepare('SELECT COUNT(*) AS nb, MAX(maj_le) AS maj FROM ea_obj_mag2027').first();
      const fr = await env.DB.prepare("SELECT COUNT(*) AS nb, MAX(maj_le) AS maj FROM ea_salaires WHERE json_extract(data_json, '$.source') = 'franchises'").first();
      return rep({ ok: true, salaires: r ? r.nb : 0, maj: r ? r.maj : null, salairesFranchises: fr ? fr.nb : 0, majFranchises: fr ? fr.maj : null, objectifs: o ? o.nb : 0, majObjectifs: o ? o.maj : null, objMagasins: m27 ? m27.nb : 0, majObjMagasins: m27 ? m27.maj : null, cibles: CIBLES });
    }

    // Calcul pour tout le réseau : résultats de l'année (Suivi Stats) + salaires importés
    if (chemin === 'calcul' && request.method === 'GET') {
      const r = await calculReseau(ctx, env);
      if (r.erreur) return rep({ ok: false, error: r.erreur }, r.statut);
      const envs = {};
      const sais = {};
      ((await env.DB.prepare('SELECT matricule, data_json, statut FROM ea_saisies').all()).results || []).forEach(x => { try { const d = JSON.parse(x.data_json); if (d.enveloppe) envs[x.matricule] = d.enveloppe; sais[x.matricule] = { objectif2027: d.objectif2027 == null ? null : d.objectif2027, absent: !!d.absent, statut: x.statut }; } catch (er) { } });
      const vals = {};
      ((await env.DB.prepare('SELECT code FROM ea_validations').all()).results || []).forEach(x => { vals[String(x.code)] = true; });
      const toutes = new Set(r.lignes.flatMap(l => (l.codes || []).map(String))); const envoiTous = (await etatEnvoiEnveloppe(env, toutes)).personnes;
      r.lignes.forEach(l => { if (envoiTous[l.matricule]) l.envoiRh = envoiTous[l.matricule].statut; if (envs[l.matricule]) l.enveloppe = envs[l.matricule]; l.saisieExport = Object.assign({ objectif2027: null, absent: false, statut: null }, sais[l.matricule] || {}, { valide: !!(l.codes || []).some(c => vals[String(c)]) }); });
      return rep(r);
    }

    // Écran manager : équipe d'un magasin, SANS salaire (uniquement augmentation / primes calculées) + saisies déjà enregistrées
    if (chemin === 'equipe' && request.method === 'GET') {
      const code = String(url.searchParams.get('code') || '').trim();
      if (!code) return rep({ ok: false, error: 'Code magasin manquant' }, 400);
      const r = await calculReseau(ctx, env);
      if (r.erreur) return rep({ ok: false, error: r.erreur }, r.statut);
      const saisies = {};
      ((await env.DB.prepare('SELECT matricule, data_json, statut, maj_le FROM ea_saisies WHERE code = ?').bind(code).all()).results || []).forEach(x => { try { saisies[x.matricule] = { ...JSON.parse(x.data_json), statut: x.statut, maj: x.maj_le }; } catch (e) { } });
      const val = await env.DB.prepare('SELECT signature_ar, maj_le FROM ea_validations WHERE code = ?').bind(code).first();
      const vueManager = url.searchParams.get('vue') === 'manager'; // le manager ne voit pas sa propre fiche : elle est traitée avec l'AR (ou Olivier)
      const envoiEq = vueManager ? {} : (await etatEnvoiEnveloppe(env, (await codesDeLAr(ctx, code)).codes)).personnes;
      let libMag = {}; try { (await ctx.magasins()).forEach(x => { libMag[String(x.code)] = x.libelle; }); } catch (e) { } (r.ocm || []).forEach(x => { if (!libMag[String(x.code)]) libMag[String(x.code)] = x.libelle || String(x.code); });
      const equipe = (await membres(env, r, code)).filter(l => !(vueManager && l.manager2027)).map(l => {
        const c = l.calcul || {}, ap = l.resultats || {};
        const nouveau = (!l.entree && !l.manuel) || (l.entree && String(l.entree).slice(0, 10) > PARAMS_ENTREE_MAX);
        return {
          matricule: l.matricule, nom: l.nom, prenom: l.prenom, poste: l.poste, entree: l.entree, nouveau,
          manager: String(l.poste || '').toLowerCase().includes('manager'),
          resultats: { caPersoAtteint: ap.caPersoAtteint, caMagasinAtteint: ap.caMagasinAtteint, statsOk: ap.statsOk, statsTotal: ap.statsTotal, criteres: ap.criteres, objectifPerso: ap.objectifPerso, objectifProrata: ap.objectifProrata, origine: ap.origine || null, corrige: ap.corrige || [], caPerso: ap.caPerso, caMagasin: ap.caMagasin, objectifMagasin: ap.objectifMagasin, mystere: ap.mystere, projete: ap.projete },
          augmentation: ((nouveau && !c.forcage) || l.manuel) ? null : { cas: c.cas || null, montant: c.montant || 0, fixe: c.augFixeTpsTravail || 0, primeObj: c.augPrime || 0, expertCas2: !!c.expertCas2Bloque, motifs: [c.excedentFixe > 0 && !c.salaireDejaPlafond ? 'salaire' : null, c.excedentPrime > 0 ? 'prime' : null, c.salaireDejaPlafond ? 'expert' : null].filter(Boolean), primeExpert: c.primeExpert || 0, primeExpertAuto: c.primeExpertAuto || 0, primeExpertContrat: c.primeExpertContrat || 0, primeSupplementaire: c.primeSupplementaire || 0, primeManagerCA: c.primeManagerCA || 0 },
          gratifications: (nouveau || l.manuel) ? null : gratifications(!l.passeManager && String(l.poste || '').toLowerCase().includes('manager'), ap, c.cas),
          passeManager: !!l.passeManager,
          salaireAr: vueManager || !l.salaire ? null : { heures: l.salaire.heures, salaire39: l.salaire.salaire39, primeObj: l.salaire.primeObj, cumulPrimes: l.salaire.cumulPrimes == null ? null : l.salaire.cumulPrimes, joursAbsenceRh: l.salaire.joursAbsenceRh == null ? null : l.salaire.joursAbsenceRh, nouveauSalaire39: c.nouveauSalaire39, nouvellePrimeObj: c.nouvellePrimeObj, plafond: c.plafond, salaireDejaPlafond: !!c.salaireDejaPlafond, primeDejaPlafond: !!c.primeDejaPlafond, alertes: c.alertes || [] },
          ajoute: !!l.ajoute, manuel: !!l.manuel,
          manager2027: !!l.manager2027, mouvement: l.mouvement ? { contrat2027: l.mouvement.contrat2027 || null, nouveauCode: l.mouvement.nouveauCode || null } : null, arriveDe: l.arriveDe || null,
          // 15/12/2026 : prorata de l'augmentation (présence des alternants, absences), mutation, forçage (détail réservé à Olivier)
          prorata: l.manuel || !l.agenda ? null : { tauxPresence: l.agenda.tauxPresence, joursEcole: l.agenda.joursEcole, joursAbsence: l.agenda.joursAbsence, tauxAbsence: l.agenda.tauxAbsence, absenceRetenue: l.agenda.absenceRetenue, seuilAbsenceJours: l.agenda.seuilAbsenceJours, moisCouverts: l.agenda.moisCouverts, coefAugmentation: c.prorataAugmentation ? c.prorataAugmentation.coef : null, montantAvant: c.prorataAugmentation ? c.prorataAugmentation.montantAvant : null },
          mutation: l.mutation || null,
          ocm: (() => { const c = (l.codes || []).map(String).find(x => (r.ocm || []).some(y => String(y.code) === x)); return c ? { code: c, libelle: libMag[c] || c } : null; })(),
          multiMagasins: (l.codes || []).length > 1 ? { codes: l.codes.map(c => ({ code: String(c), libelle: (libMag[String(c)] || String(c)) })), choix: l.multi || null } : null,
          forcage: c.forcage ? (estAdmin ? { ...c.forcage, calculeAvant: c.calculeAvantForcage || null } : { actif: true }) : null,
          enveloppeMarges: vueManager ? null : margesEnveloppe(l),
          enveloppeStatut: vueManager || !envoiEq[l.matricule] ? null : envoiEq[l.matricule].statut,
          saisie: saisies[l.matricule] || null,
        };
      });
      return rep({ ok: true, code, mois: r.mois, projection: r.projection, options: ((await env.DB.prepare('SELECT proratise_taille, proratise_presence FROM ea_options_magasin WHERE code = ?').bind(code).first()) || {}), equipe, cibles: r.cibles, vue: vueManager ? 'manager' : 'ar', enveloppe: vueManager ? null : { ...(await enveloppeAr(ctx, env, code)), enAttenteRh: Object.values(envoiEq).filter(o => o.statut !== 'envoye').length, dernierEnvoiRh: Object.values(envoiEq).reduce((a, o) => o.prev && o.prev.envoye_le && (!a || o.prev.envoye_le > a) ? o.prev.envoye_le : a, null) }, validation: { valide: !!val, signatureAr: val ? val.signature_ar : null, maj: val ? val.maj_le : null }, swot: await (async () => { const x = await env.DB.prepare('SELECT data_json, maj_le FROM ea_swot WHERE code = ?').bind(code).first(); let d = {}; try { d = x ? JSON.parse(x.data_json) : {}; } catch (e) { } return { s: d.s || '', w: d.w || '', o: d.o || '', t: d.t || '', rx: d.rx || '', rs: d.rs || '', rt: d.rt || '', ri: d.ri || '', envois: d.envois || {}, maj: x ? x.maj_le : null }; })(), moyenne: await moyenneEquipe(env, r, code), magasin2027: await (async () => { const x = await env.DB.prepare('SELECT objectif FROM ea_obj_mag2027 WHERE code = ?').bind(String(code).replace(/^0+(?=\d)/, '').toUpperCase()).first(); const o = x ? Number(x.objectif) : null; return { objectif: o, facteur: o == null ? null : Math.min(1, o / 1100000) }; })(), signatureOlivier: ((await env.DB.prepare("SELECT valeur FROM ea_reglages WHERE cle = 'signature_olivier'").first()) || {}).valeur || null,
        // Magasins de Vanessa (franchises) : l'AR signe à la fois pour elle et à la place d'Olivier sur les contrats manager
        signeParAr: FRANCHISES_INCLUSES.includes(String(code).trim()) });
    }

    // Enveloppe de l'AR : répartition libre (part fixe / part prime d'objectif) entre les personnes non expertes, dans la limite de 260 €
    // Changement de poste / de magasin en janvier 2027 : contrat 2027 à utiliser, ou nouveau magasin (la personne quitte cette liste et rejoint celle du nouveau magasin)
    if (chemin === 'mouvement' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20), m = String(b.matricule || '');
      if (!code || !m) return rep({ ok: false, error: 'Paramètres manquants' }, 400);
      const r = await calculReseau(ctx, env); if (r.erreur) return rep({ ok: false, error: r.erreur }, 500);
      const l = (await membres(env, r, code)).find(x => String(x.matricule) === m);
      if (!l) return rep({ ok: false, error: 'Personne hors de cette équipe' }, 404);
      if (estManager) return rep({ ok: false, error: 'Réservé à l\'animateur réseau et à Olivier' }, 403);
      if (estManager && await env.DB.prepare('SELECT 1 AS x FROM ea_validations WHERE code = ?').bind(code).first()) return rep({ ok: false, error: 'Équipe déjà validée : seul l\'animateur réseau peut modifier' }, 409);
      const contrat = b.contrat2027 === 'manager' || b.contrat2027 === 'collaborateur' ? b.contrat2027 : null;
      let nouveauCode = txt(b.nouveauCode, 20).replace(/^0+(?=\d)/, '') || null;
      let mags = []; try { mags = await ctx.magasins(); } catch (e) { }
      if (nouveauCode && mags.length && !mags.some(x => sansZeros(x.code) === nouveauCode)) return rep({ ok: false, error: 'Magasin inconnu : ' + nouveauCode }, 400);
      if (nouveauCode && nouveauCode === sansZeros(code)) nouveauCode = null;
      const avant = (await lireMouvements(env))[m] || {};
      const deCode = nouveauCode ? (avant.nouveauCode && avant.deCode ? avant.deCode : code) : null;
      if (!contrat && !nouveauCode) await env.DB.prepare('DELETE FROM ea_mouvements WHERE matricule = ?').bind(m).run();
      else await env.DB.prepare('INSERT INTO ea_mouvements (matricule, data_json, maj_le, maj_par) VALUES (?, ?, ?, ?) ON CONFLICT(matricule) DO UPDATE SET data_json = excluded.data_json, maj_le = excluded.maj_le, maj_par = excluded.maj_par').bind(m, JSON.stringify({ contrat2027: contrat, nouveauCode, deCode }), new Date().toISOString(), String(ar)).run();
      return rep({ ok: true });
    }

    // Passé manager en cours d'année 2026 : la personne a signé un contrat collaborateur en janvier, son augmentation se calcule donc comme celle d'un opticien
    // (contrat 2027 manager inchangé). Réservé à l'animateur réseau et à Olivier.
    if (chemin === 'passe-manager' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20), m = mat(b.matricule);
      if (!code || !m) return rep({ ok: false, error: 'Paramètres manquants' }, 400);
      if (estManager) return rep({ ok: false, error: 'Réservé à l\'animateur réseau et à Olivier' }, 403);
      const r = await calculReseau(ctx, env); if (r.erreur) return rep({ ok: false, error: r.erreur }, 500);
      const l = (await membres(env, r, code)).find(x => mat(x.matricule) === m);
      if (!l) return rep({ ok: false, error: 'Personne hors de cette équipe' }, 404);
      if (b.actif) {
        if (!(familleDe(l.poste) === 'manager')) return rep({ ok: false, error: 'Case réservée aux personnes dont le poste est Manager' }, 400);
        await env.DB.prepare('INSERT INTO ea_passe_manager (matricule, maj_le, maj_par) VALUES (?, ?, ?) ON CONFLICT(matricule) DO UPDATE SET maj_le = excluded.maj_le, maj_par = excluded.maj_par').bind(m, new Date().toISOString(), txt(ar, 80)).run();
      } else await env.DB.prepare('DELETE FROM ea_passe_manager WHERE matricule = ?').bind(m).run();
      return rep({ ok: true, actif: !!b.actif });
    }

    if (chemin === 'enveloppe' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20), m = String(b.matricule || '');
      const fixe = Math.round((num(b.fixe) || 0) * 100) / 100, prime = Math.round((num(b.prime) || 0) * 100) / 100;
      if (!code || !m) return rep({ ok: false, error: 'Paramètres manquants' }, 400);
      if (fixe < 0 || prime < 0) return rep({ ok: false, error: 'Montants négatifs impossibles' }, 400);
      const r = await calculReseau(ctx, env);
      if (r.erreur) return rep({ ok: false, error: r.erreur }, r.statut);
      const l = (await membres(env, r, code)).find(x => String(x.matricule) === m);
      if (!l) return rep({ ok: false, error: 'Personne absente de cette équipe' }, 404);
      const mg = margesEnveloppe(l);
      if ((fixe > 0 || prime > 0) && !mg.eligible) return rep({ ok: false, error: 'Salaire expert déjà atteint : rien à prendre sur l\'enveloppe' }, 409);
      if (mg.fixe != null && fixe > mg.fixe + 0.005) return rep({ ok: false, error: 'Dépasserait le plafond de salaire : ' + mg.fixe + ' € maximum sur le fixe' }, 409);
      if (mg.prime != null && prime > mg.prime + 0.005) return rep({ ok: false, error: 'Dépasserait la prime d\'objectif maximale : ' + mg.prime + ' € maximum sur la prime' }, 409);
      const env0 = await enveloppeAr(ctx, env, code, { code, matricule: m });
      if (env0.utilise + fixe + prime > ENVELOPPE_AR + 0.005) return rep({ ok: false, error: 'Enveloppe dépassée : ' + Math.round((ENVELOPPE_AR - env0.utilise) * 100) / 100 + ' € disponibles au maximum pour cette personne (enveloppe de ' + ENVELOPPE_AR + ' € par animateur réseau)' }, 409);
      const ex = await env.DB.prepare('SELECT data_json, statut FROM ea_saisies WHERE code = ? AND matricule = ?').bind(code, m).first();
      let d = {}; try { d = ex ? JSON.parse(ex.data_json) : {}; } catch (e) { }
      d.enveloppe = fixe > 0 || prime > 0 ? { fixe, prime, maj: new Date().toISOString(), par: estAdmin ? 'Olivier' : String(ar) } : null;
      await env.DB.prepare('INSERT INTO ea_saisies (code, matricule, data_json, statut, maj_le) VALUES (?, ?, ?, ?, ?) ON CONFLICT(code, matricule) DO UPDATE SET data_json = excluded.data_json, maj_le = excluded.maj_le').bind(code, m, JSON.stringify(d), ex ? ex.statut : 'brouillon', new Date().toISOString()).run();
      return rep({ ok: true, enveloppe: await enveloppeAr(ctx, env, code) });
    }


    // Clôture de l'enveloppe : mail à Olivier (qui le transmet à la RH) avec ce qui est nouveau / modifié / retiré depuis le dernier envoi. Autorisé après la validation de l'équipe ; l'AR peut rouvrir et renvoyer.
    if (chemin === 'enveloppe-cloture' && request.method === 'POST') {
      if (estManager) return rep({ ok: false, error: 'Réservé à l\'animateur réseau.' }, 403);
      const b = await request.json(), code = txt(b.code, 20);
      if (!code) return rep({ ok: false, error: 'Code magasin manquant' }, 400);
      if (!ctx.envoyerMailSimple || !ctx.emailOlivier) return rep({ ok: false, error: 'Envoi de mail indisponible' }, 503);
      const { ar: nomAr, codes, mags } = await codesDeLAr(ctx, code);
      const etat = await etatEnvoiEnveloppe(env, codes);
      const aEnvoyer = Object.entries(etat.personnes).filter(([m, o]) => o.statut !== 'envoye');
      if (!aEnvoyer.length) return rep({ ok: false, error: 'Rien de nouveau à envoyer : tout a déjà été transmis' }, 409);
      const r = await calculReseau(ctx, env);
      if (r.erreur) return rep({ ok: false, error: r.erreur }, r.statut);
      const cache = {}, esc = v => String(v == null ? '' : v).replace(/[<>&]/g, ''), eur = v => v == null ? '—' : (Math.round(v * 100) / 100).toLocaleString('fr-FR') + ' €';
      const lignes = [];
      for (const [m, o] of aEnvoyer) {
        const cd = String(o.code);
        if (!cache[cd]) cache[cd] = await membres(env, r, cd);
        const l = cache[cd].find(x => String(x.matricule) === m);
        const mag = mags.find(x => String(x.code) === cd) || {};
        const c = (l && l.calcul) || {}, sal = l && l.salaire ? l.salaire : {};
        const fixe = o.cur ? o.cur.fixe : 0, prime = o.cur ? o.cur.prime : 0;
        const nom = l ? ((l.prenom || '') + ' ' + (l.nom || '')).trim() : (o.prev && o.prev.nom) || ('matricule ' + m);
        const base39 = c.nouveauSalaire39, basePrime = c.nouvellePrimeObj;
        lignes.push({ m, nom, mag: mag.libelle || cd, statut: o.statut, fixe, prime, ancien: sal.salaire39 == null ? null : sal.salaire39,
          nouveau: base39 == null ? null : Math.round((base39 + fixe) * 100) / 100, nouvellePrime: basePrime == null ? null : Math.round((basePrime + prime) * 100) / 100, avant: o.prev ? o.prev.fixe + o.prev.prime : 0 });
      }
      const lib = { a_envoyer: 'Nouveau', modifie: 'Modifié', retire: 'Retiré' };
      const tr = lignes.map(x => '<tr><td>' + esc(x.mag) + '</td><td>' + esc(x.nom) + '</td><td>' + esc(x.m) + '</td><td>' + lib[x.statut] + '</td><td align="right">' + eur(x.ancien) + '</td><td align="right">' + eur(x.fixe) + '</td><td align="right">' + eur(x.prime) + '</td><td align="right"><b>' + eur(x.nouveau) + '</b></td><td align="right"><b>' + eur(x.nouvellePrime) + '</b></td></tr>').join('');
      const corps = '<p>L\'animateur réseau <b>' + esc(estAdmin ? (nomAr || 'Olivier') : ar) + '</b> a utilisé son enveloppe de ' + ENVELOPPE_AR + ' € (augmentations discrétionnaires, en plus des augmentations calculées). À transmettre à la RH pour la saisie des salaires.</p>'
        + '<table border="1" cellpadding="4" cellspacing="0" style="border-collapse:collapse;font-size:13px;"><tr style="background:#eee;"><th>Magasin</th><th>Personne</th><th>Matricule</th><th>Statut</th><th>Salaire actuel (39 h)</th><th>Enveloppe : fixe / mois</th><th>Enveloppe : prime d\'objectif / mois</th><th>Nouveau salaire (39 h) avec enveloppe</th><th>Nouvelle prime d\'objectif avec enveloppe</th></tr>' + tr + '</table>'
        + '<p style="font-size:12px;">« Modifié » ou « Retiré » : annule et remplace le montant envoyé précédemment (en cas de changement après un premier envoi). Montants bruts mensuels, base 39 h ; le salaire au temps de travail réel est dans l\'export Excel de l\'entretien annuel.</p>';
      await ctx.envoyerMailSimple({ to: ctx.emailOlivier, subject: 'Entretien annuel — enveloppe ' + (estAdmin ? (nomAr || 'AR') : ar) + ' : ' + lignes.length + ' salaire(s) à saisir', bodyHtml: corps });
      const maj = new Date().toISOString();
      for (const [m, o] of aEnvoyer) {
        const x = lignes.find(y => y.m === m);
        if (o.cur) await env.DB.prepare('INSERT INTO ea_enveloppe_envois (matricule, data_json, envoye_le, envoye_par) VALUES (?, ?, ?, ?) ON CONFLICT(matricule) DO UPDATE SET data_json = excluded.data_json, envoye_le = excluded.envoye_le, envoye_par = excluded.envoye_par').bind(m, JSON.stringify({ fixe: o.cur.fixe, prime: o.cur.prime, nom: x.nom, code: o.code }), maj, estAdmin ? 'Olivier' : String(ar)).run();
        else await env.DB.prepare('DELETE FROM ea_enveloppe_envois WHERE matricule = ?').bind(m).run();
      }
      return rep({ ok: true, nb: lignes.length, envoyeLe: maj });
    }

    // Envoi du contrat signé (PDF fabriqué par la page) au magasin et à l'animateur réseau : équipe validée + entretien signé obligatoires
    if (chemin === 'envoyer' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20), m = String(b.matricule || '');
      const pdf = typeof b.pdfBase64 === 'string' && /^[A-Za-z0-9+/=]+$/.test(b.pdfBase64) && b.pdfBase64.length < 6e6 ? b.pdfBase64 : null;
      if (!code || !m || !pdf) return rep({ ok: false, error: 'Contrat PDF manquant' }, 400);
      const val = await env.DB.prepare('SELECT 1 AS x FROM ea_validations WHERE code = ?').bind(code).first();
      if (!val) return rep({ ok: false, error: 'L\'équipe doit d\'abord être validée par l\'animateur réseau' }, 409);
      const ex = await env.DB.prepare('SELECT data_json, statut FROM ea_saisies WHERE code = ? AND matricule = ?').bind(code, m).first();
      if (!ex || ex.statut !== 'signe') return rep({ ok: false, error: 'Le contrat doit être signé par le collaborateur et le manager' }, 409);
      let mags = []; try { mags = await ctx.magasins(); } catch (e) { }
      const mag = mags.find(x => String(x.code) === code) || {};
      const dest = [...new Set([mag.email, mag.animateurEmail].filter(Boolean))];
      if (!dest.length) return rep({ ok: false, error: 'Aucune adresse mail (magasin ou animateur) dans le référentiel' }, 422);
      if (!ctx.envoyerMail) return rep({ ok: false, error: 'Envoi de mail indisponible' }, 503);
      const nom = txt(b.nom, 80) || 'collaborateur', fichier = txt(b.filename, 120).replace(/[^\w .()-]/g, '_') || 'Contrat annuel 2027.pdf';
      const sujet = 'Contrat annuel 2027 signé — ' + nom + ' — ' + (mag.libelle || code);
      const corps = '<p>Bonjour,</p><p>Veuillez trouver ci-joint le contrat annuel 2027 signé de <b>' + nom.replace(/[<>&]/g, '') + '</b> (' + String(mag.libelle || code).replace(/[<>&]/g, '') + ').</p><p>Cordialement,<br>Suivi Managers — Optical Center</p>';
      const erreurs = [];
      for (const to of dest) { try { await ctx.envoyerMail({ to, subject: sujet, bodyHtml: corps, pdfBase64: pdf, filename: fichier }); } catch (e) { erreurs.push(to + ' : ' + String(e && e.message || e)); } }
      if (erreurs.length === dest.length) return rep({ ok: false, error: 'Envoi impossible : ' + erreurs.join(' ; ') }, 502);
      let d = {}; try { d = JSON.parse(ex.data_json); } catch (e) { }
      d.envoyeLe = new Date().toISOString(); d.envoyeA = dest;
      await env.DB.prepare('UPDATE ea_saisies SET data_json = ? WHERE code = ? AND matricule = ?').bind(JSON.stringify(d), code, m).run();
      return rep({ ok: true, envoyeA: dest, erreurs });
    }

    // SWOT du magasin (4 zones de texte) et règles du jeu (4 zones de texte) : saisi par le manager / l'AR, verrouillé pour le manager après validation de l'équipe par l'AR
    if (chemin === 'swot' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20);
      if (!code) return rep({ ok: false, error: 'Code magasin manquant' }, 400);
      const val = await env.DB.prepare('SELECT 1 AS x FROM ea_validations WHERE code = ?').bind(code).first();
      if (val && b.parAr !== true) return rep({ ok: false, error: 'Équipe validée : seul l\'animateur réseau peut modifier le SWOT' }, 409);
      const ex = await env.DB.prepare('SELECT data_json FROM ea_swot WHERE code = ?').bind(code).first();
      let d = {}; try { d = ex ? JSON.parse(ex.data_json) : {}; } catch (e) { }
      // SWOT (s, w, o, t) et règles du jeu = exigences, souhaits, tolérances, interdits (rx, rs, rt, ri) : seules les zones envoyées sont modifiées
      for (const k of ['s', 'w', 'o', 't', 'rx', 'rs', 'rt', 'ri']) if (b[k] !== undefined) d[k] = txt(b[k], 900);
      await env.DB.prepare('INSERT INTO ea_swot (code, data_json, maj_le) VALUES (?, ?, ?) ON CONFLICT(code) DO UPDATE SET data_json = excluded.data_json, maj_le = excluded.maj_le').bind(code, JSON.stringify(d), new Date().toISOString()).run();
      return rep({ ok: true });
    }
    // Envoi du SWOT ou des règles du jeu (PDF fabriqué par la page) au magasin et à l'animateur réseau : équipe validée obligatoire
    if (chemin === 'envoyer-document' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20), type = b.type === 'regles' ? 'regles' : (b.type === 'swot' ? 'swot' : null);
      const pdf = typeof b.pdfBase64 === 'string' && /^[A-Za-z0-9+/=]+$/.test(b.pdfBase64) && b.pdfBase64.length < 6e6 ? b.pdfBase64 : null;
      if (!code || !type || !pdf) return rep({ ok: false, error: 'Document PDF manquant' }, 400);
      if (!(await env.DB.prepare('SELECT 1 AS x FROM ea_validations WHERE code = ?').bind(code).first())) return rep({ ok: false, error: 'L\'équipe doit d\'abord être validée par l\'animateur réseau' }, 409);
      let mags = []; try { mags = await ctx.magasins(); } catch (e) { }
      const mag = mags.find(x => String(x.code) === code) || {};
      const lib = String(mag.libelle || code).replace(/[<>&]/g, ''), nomDoc = type === 'swot' ? 'SWOT du magasin' : 'Règles du jeu';
      const fichier = txt(b.filename, 120).replace(/[^\w .()-]/g, '_') || (nomDoc + '.pdf');
      let dest, erreurs = [];
      if (type === 'regles') {
        // Règles du jeu : envoyées directement sur l'écran cockpit du magasin (IDdigital, catégorie « game-rules »), pas par mail
        if (!ctx.envoyerEcran) return rep({ ok: false, error: 'Envoi vers l\'écran du magasin indisponible' }, 503);
        let r; try { r = await ctx.envoyerEcran(code, pdf, fichier); } catch (e) { return rep({ ok: false, error: 'Envoi vers l\'écran impossible : ' + String(e && e.message || e) }, 502); }
        if (!r || !r.ok) return rep({ ok: false, error: r && r.erreur ? 'Envoi vers l\'écran impossible : ' + r.erreur : 'L\'écran du magasin a refusé le document (statut ' + (r && r.statut) + ')' }, 502);
        dest = ['écran du magasin'];
      } else {
        dest = [...new Set([mag.email, mag.animateurEmail].filter(Boolean))];
        if (!dest.length) return rep({ ok: false, error: 'Aucune adresse mail (magasin ou animateur) dans le référentiel' }, 422);
        if (!ctx.envoyerMail) return rep({ ok: false, error: 'Envoi de mail indisponible' }, 503);
        const sujet = nomDoc + ' — ' + lib;
        const corps = '<p>Bonjour,</p><p>Veuillez trouver ci-joint : <b>' + nomDoc + '</b> du magasin ' + lib + ', validé avec l\'animateur réseau lors des entretiens annuels.</p><p>Cordialement,<br>Suivi Managers — Optical Center</p>';
        for (const to of dest) { try { await ctx.envoyerMail({ to, subject: sujet, bodyHtml: corps, pdfBase64: pdf, filename: fichier }); } catch (e) { erreurs.push(to + ' : ' + String(e && e.message || e)); } }
        if (erreurs.length === dest.length) return rep({ ok: false, error: 'Envoi impossible : ' + erreurs.join(' ; ') }, 502);
      }
      const ex = await env.DB.prepare('SELECT data_json FROM ea_swot WHERE code = ?').bind(code).first();
      let d = {}; try { d = ex ? JSON.parse(ex.data_json) : {}; } catch (e) { }
      d.envois = Object.assign(d.envois || {}, { [type]: { le: new Date().toISOString(), a: dest } });
      await env.DB.prepare('INSERT INTO ea_swot (code, data_json, maj_le) VALUES (?, ?, ?) ON CONFLICT(code) DO UPDATE SET data_json = excluded.data_json').bind(code, JSON.stringify(d), new Date().toISOString()).run();
      return rep({ ok: true, envoyeA: dest, erreurs });
    }

    // Personne oubliée de la liste : recherche dans tout le réseau (succursales), ajout à un magasin, ajout à la main, retrait
    if (chemin === 'rechercher' && request.method === 'GET') {
      const q = String(url.searchParams.get('q') || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
      if (q.length < 3) return rep({ ok: true, resultats: [] });
      const r = await calculReseau(ctx, env);
      if (r.erreur) return rep({ ok: false, error: r.erreur }, r.statut);
      const n = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      const resultats = r.lignes.filter(l => (n(l.prenom + ' ' + l.nom) + ' ' + n(l.nom + ' ' + l.prenom) + ' ' + l.matricule).includes(q)).slice(0, 15).map(l => ({ matricule: l.matricule, nom: l.nom, prenom: l.prenom, poste: l.poste, magasin: l.magasin }));
      return rep({ ok: true, resultats });
    }
    if (chemin === 'ajouter' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20);
      if (!code) return rep({ ok: false, error: 'Code magasin manquant' }, 400);
      if (await env.DB.prepare('SELECT 1 AS x FROM ea_validations WHERE code = ?').bind(code).first() && b.parAr !== true) return rep({ ok: false, error: 'Équipe déjà validée : l\'animateur réseau doit rouvrir la validation' }, 409);
      let id, data;
      if (b.manuel) {
        const nom = txt(b.manuel.nom, 60), prenom = txt(b.manuel.prenom, 60), poste = txt(b.manuel.poste, 60), entree = /^\d{4}-\d{2}-\d{2}$/.test(String(b.manuel.entree || '')) ? b.manuel.entree : null;
        if (!nom || !prenom || !poste) return rep({ ok: false, error: 'Prénom, nom et poste obligatoires' }, 400);
        id = 'X' + Date.now(); data = { manuel: true, nom, prenom, poste, entree };
      } else {
        id = mat(b.matricule); if (!id) return rep({ ok: false, error: 'Matricule invalide' }, 400); data = { manuel: false };
      }
      await env.DB.prepare('INSERT OR REPLACE INTO ea_ajouts (code, matricule, data_json, maj_le) VALUES (?, ?, ?, ?)').bind(code, id, JSON.stringify(data), new Date().toISOString()).run();
      return rep({ ok: true, matricule: id });
    }
    if (chemin === 'retirer' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20), m = String(b.matricule || '');
      if (!code || !m) return rep({ ok: false, error: 'Paramètres manquants' }, 400);
      if (await env.DB.prepare('SELECT 1 AS x FROM ea_validations WHERE code = ?').bind(code).first() && b.parAr !== true) return rep({ ok: false, error: 'Équipe déjà validée' }, 409);
      await env.DB.prepare('DELETE FROM ea_ajouts WHERE code = ? AND matricule = ?').bind(code, m).run();
      return rep({ ok: true });
    }

    // Validation de l'équipe par l'animateur réseau : signature unique, reportée sur tous les contrats de l'équipe
    if (chemin === 'valider' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20);
      const sig = typeof b.signatureAr === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(b.signatureAr) && b.signatureAr.length <= 150000 ? b.signatureAr : null;
      if (!code) return rep({ ok: false, error: 'Code magasin manquant' }, 400);
      if (!sig) return rep({ ok: false, error: 'Signature de l\'animateur réseau manquante' }, 400);
      const r = await calculReseau(ctx, env);
      if (r.erreur) return rep({ ok: false, error: r.erreur }, r.statut);
      const saisies = {};
      ((await env.DB.prepare('SELECT matricule, data_json FROM ea_saisies WHERE code = ?').bind(code).all()).results || []).forEach(x => { try { saisies[x.matricule] = JSON.parse(x.data_json); } catch (e) { } });
      const manquants = (await membres(env, r, code)).filter(l => { const s = saisies[l.matricule]; return !(s && (s.absent || s.objectif2027 != null)); }).map(l => ((l.prenom || '') + ' ' + (l.nom || '')).trim());
      if (manquants.length) return rep({ ok: false, error: 'Objectif 2027 (ou case Absent) manquant pour : ' + manquants.join(', ') }, 409);
      const moy = await moyenneEquipe(env, r, code);
      if (!moy.ok) {
        const morceaux = [];
        if (moy.sous) morceaux.push('La moyenne des objectifs individuels (' + moy.valeur + ' €) est inférieure à ' + moy.seuil + ' €.');
        if (moy.sousMin.length) morceaux.push('Objectif inférieur au minimum de ' + moy.minimum + ' € (pour 39 h) pour : ' + moy.sousMin.map(x => x.nom + ' (' + x.objectif + ' € au lieu de ' + x.minimum + ' €)').join(', ') + '.');
        return rep({ ok: false, moyenneBasse: true, moyenne: moy.valeur, seuil: moy.seuil, sousMin: moy.sousMin, error: morceaux.join(' ') + ' Seul Olivier peut accepter cet écart : envoie-lui une demande de dérogation.' }, 409);
      }
      await env.DB.prepare('INSERT INTO ea_validations (code, signature_ar, maj_le) VALUES (?, ?, ?) ON CONFLICT(code) DO UPDATE SET signature_ar = excluded.signature_ar, maj_le = excluded.maj_le').bind(code, sig, new Date().toISOString()).run();
      return rep({ ok: true });
    }
    // Dérogation : moyenne des objectifs inférieure au seuil. L'AR (ou Olivier) demande, seul Olivier décide, avant la signature de l'AR
    if (chemin === 'derogation-demande' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20), motif = txt(b.motif, 600);
      if (!code) return rep({ ok: false, error: 'Code magasin manquant' }, 400);
      if (!motif) return rep({ ok: false, error: 'Explique pourquoi la moyenne est plus basse' }, 400);
      if (await env.DB.prepare('SELECT 1 AS x FROM ea_validations WHERE code = ?').bind(code).first()) return rep({ ok: false, error: 'Équipe déjà validée' }, 409);
      const r = await calculReseau(ctx, env);
      if (r.erreur) return rep({ ok: false, error: r.erreur }, r.statut);
      const moy = await moyenneEquipe(env, r, code);
      if (moy.valeur == null) return rep({ ok: false, error: 'Aucun objectif saisi' }, 409);
      if (!moy.sous && !moy.sousMin.length) return rep({ ok: false, error: 'La moyenne et les objectifs minimums sont déjà respectés' }, 409);
      await env.DB.prepare('INSERT INTO ea_derogations (code, statut, moyenne, motif, demande_par, maj_le, sous_min) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(code) DO UPDATE SET statut = excluded.statut, moyenne = excluded.moyenne, motif = excluded.motif, demande_par = excluded.demande_par, maj_le = excluded.maj_le, sous_min = excluded.sous_min').bind(code, FRANCHISES_INCLUSES.includes(code) ? 'accordee' : 'demandee', moy.valeur, motif, txt(estAdmin ? 'Olivier' : ar, 80), new Date().toISOString(), moy.sousMin.length).run();
      // Magasins de Vanessa : l'AR est autonome, sa dérogation est accordée d'office (motif conservé)
      return rep({ ok: true, accordee: FRANCHISES_INCLUSES.includes(code) });
    }
    if (chemin === 'derogations' && request.method === 'GET') {
      const mags = ctx.magasins ? await ctx.magasins() : [];
      const lignes = ((await env.DB.prepare("SELECT code, statut, moyenne, motif, demande_par, maj_le FROM ea_derogations WHERE statut = 'demandee' ORDER BY maj_le").all()).results || []).map(x => ({ code: x.code, libelle: (mags.find(m => String(m.code) === String(x.code)) || {}).libelle || '', moyenne: x.moyenne, motif: x.motif, demandePar: x.demande_par, maj: x.maj_le }));
      return rep({ ok: true, seuil: (await lireReglages(env)).seuilMoyenne, demandes: lignes });
    }
    if (chemin === 'derogation-decision' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20);
      if (!code) return rep({ ok: false, error: 'Code magasin manquant' }, 400);
      const der = await env.DB.prepare('SELECT moyenne FROM ea_derogations WHERE code = ?').bind(code).first();
      if (!der) return rep({ ok: false, error: 'Aucune demande pour ce magasin' }, 404);
      await env.DB.prepare('UPDATE ea_derogations SET statut = ?, maj_le = ? WHERE code = ?').bind(b.accord === true ? 'accordee' : 'refusee', new Date().toISOString(), code).run();
      return rep({ ok: true });
    }
    // Signature d'Olivier enregistrée une fois, appliquée automatiquement sur les contrats manager
    if (chemin === 'signature-olivier' && request.method === 'POST') {
      const b = await request.json();
      const sig = typeof b.signature === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(b.signature) && b.signature.length <= 150000 ? b.signature : null;
      if (!sig) return rep({ ok: false, error: 'Signature manquante' }, 400);
      await env.DB.prepare("INSERT INTO ea_reglages (cle, valeur, maj_le) VALUES ('signature_olivier', ?, ?) ON CONFLICT(cle) DO UPDATE SET valeur = excluded.valeur, maj_le = excluded.maj_le").bind(sig, new Date().toISOString()).run();
      return rep({ ok: true });
    }
    if (chemin === 'signature-olivier' && request.method === 'GET') {
      const x = await env.DB.prepare("SELECT valeur FROM ea_reglages WHERE cle = 'signature_olivier'").first();
      return rep({ ok: true, signature: x ? x.valeur : null });
    }
    if (chemin === 'rouvrir' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20);
      if (!code) return rep({ ok: false, error: 'Code magasin manquant' }, 400);
      await env.DB.prepare('DELETE FROM ea_validations WHERE code = ?').bind(code).run();
      return rep({ ok: true });
    }

    // Enregistrement de la saisie d'une personne (objectif CA individuel 2027, bilan, Réussir 2027, motifs de modification)
    if (chemin === 'saisie' && request.method === 'POST') {
      const b = await request.json();
      const code = txt(b.code, 20), m = mat(b.matricule) || (/^X\d{6,15}$/.test(String(b.matricule || '')) ? String(b.matricule) : null);
      if (!code || !m) return rep({ ok: false, error: 'Code magasin ou matricule manquant' }, 400);
      const ancienne = await env.DB.prepare('SELECT statut, data_json FROM ea_saisies WHERE code = ? AND matricule = ?').bind(code, m).first();
      const valide = !!(await env.DB.prepare('SELECT 1 AS x FROM ea_validations WHERE code = ?').bind(code).first());
      let avant = {}; try { avant = ancienne ? JSON.parse(ancienne.data_json) : {}; } catch (e) { }
      const parAr = b.parAr === true; // l'AR (ou Olivier) peut tout modifier ; le manager ne touche plus à l'objectif ni aux corrections une fois l'équipe validée
      const motifs = {}; Object.entries(b.motifs || {}).slice(0, 20).forEach(([k, v]) => { motifs[txt(k, 40)] = txt(v, 500); });
      const champs = {}; Object.entries(b.champs || {}).slice(0, 30).forEach(([k, v]) => { champs[txt(k, 40)] = txt(v, 4000); });
      const sig = v => (typeof v === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(v) && v.length <= 150000) ? v : null;
      const signatures = { collab: sig(b.signatures && b.signatures.collab), manager: sig(b.signatures && b.signatures.manager) };
      const data = { enveloppe: avant.enveloppe || null, montantManuel: num(b.montantManuel), absent: !!b.absent, objectif2027: num(b.objectif2027), champs, corrections: (b.corrections && typeof b.corrections === 'object') ? Object.fromEntries(Object.entries(b.corrections).slice(0, 20).map(([k, v]) => [txt(k, 40), num(v)])) : {}, motifs, signatures };
      if (valide && !parAr) { data.objectif2027 = avant.objectif2027 == null ? null : avant.objectif2027; data.corrections = avant.corrections || {}; data.motifs = avant.motifs || {}; }
      if (data.objectif2027 != null && (data.objectif2027 < 0 || data.objectif2027 > 5e6)) return rep({ ok: false, error: 'Objectif hors limites' }, 400);
      for (const k of Object.keys(data.corrections)) if (!data.motifs[k]) return rep({ ok: false, error: 'Explication obligatoire pour « ' + k + ' » modifié' }, 400);
      const maj = new Date().toISOString();
      const statut = data.absent ? 'absent' : (data.signatures.collab && data.signatures.manager ? 'signe' : 'brouillon');
      await env.DB.prepare('INSERT INTO ea_saisies (code, matricule, data_json, statut, maj_le) VALUES (?, ?, ?, ?, ?) ON CONFLICT(code, matricule) DO UPDATE SET data_json = excluded.data_json, statut = excluded.statut, maj_le = excluded.maj_le').bind(code, m, JSON.stringify(data), statut, maj).run();
      return rep({ ok: true, maj, statut });
    }


    // ---------- 15/12/2026 ----------
    // Réglages (Olivier seul) : seuil de moyenne des objectifs 2027, seuil de jours d'absence, types d'absence retenus ; couverture de l'agenda RH
    if (chemin === 'reglages' && request.method === 'GET') {
      const mois = ((await env.DB.prepare('SELECT mois, COUNT(*) AS nb FROM ea_agenda_jours GROUP BY mois ORDER BY mois').all()).results || []).map(x => ({ mois: x.mois, nb: x.nb }));
      const annee = CIBLES.annee, couverts = new Set(mois.map(x => x.mois));
      const manquants = []; for (let m = 1; m <= 12; m++) { const k = annee + '-' + String(m).padStart(2, '0'); if (!couverts.has(k)) manquants.push(k); }
      return rep({ ok: true, reglages: await lireReglages(env), defaut: REGLAGES_DEFAUT, agenda: { annee, mois, manquants } });
    }
    if (chemin === 'reglages' && request.method === 'POST') {
      const b = await request.json(), r = b.reglages || b;
      const objectifMinimum = r.objectifMinimum == null || r.objectifMinimum === '' ? REGLAGES_DEFAUT.objectifMinimum : num(r.objectifMinimum);
      if (objectifMinimum == null || objectifMinimum < 0 || objectifMinimum > 5e6) return rep({ ok: false, error: 'Objectif minimum invalide' }, 400);
      const seuilMoyenne = num(r.seuilMoyenne), seuilAbsenceJours = num(r.seuilAbsenceJours), seuilEcoleJours = r.seuilEcoleJours == null || r.seuilEcoleJours === '' ? REGLAGES_DEFAUT.seuilEcoleJours : num(r.seuilEcoleJours);
      if (seuilMoyenne == null || seuilMoyenne < 0 || seuilMoyenne > 5e6) return rep({ ok: false, error: 'Seuil de moyenne invalide' }, 400);
      if (seuilAbsenceJours == null || seuilAbsenceJours < 0 || seuilAbsenceJours > 366) return rep({ ok: false, error: 'Seuil d\'absence invalide (en jours)' }, 400);
      if (seuilEcoleJours == null || seuilEcoleJours < 0 || seuilEcoleJours > 366) return rep({ ok: false, error: 'Seuil de journées école invalide' }, 400);
      const typesAbsence = Array.isArray(r.typesAbsence) ? [...new Set(r.typesAbsence.map(t => txt(t, 80)).filter(Boolean))].slice(0, 60) : null;
      if (!typesAbsence) return rep({ ok: false, error: 'Liste des types d\'absence manquante' }, 400);
      await env.DB.prepare("INSERT INTO ea_reglages (cle, valeur, maj_le) VALUES ('reglages', ?, ?) ON CONFLICT(cle) DO UPDATE SET valeur = excluded.valeur, maj_le = excluded.maj_le").bind(JSON.stringify({ objectifMinimum, seuilMoyenne, seuilAbsenceJours, seuilEcoleJours, typesAbsence }), new Date().toISOString()).run();
      return rep({ ok: true, reglages: await lireReglages(env) });
    }

    // Cases « objectifs déjà proratisés » d'un magasin (taille du magasin / temps de présence des alternants) : ouvertes à toute personne du périmètre.
    // Elles ne jouent que sur le test d'atteinte de l'objectif individuel 2026 (augmentation), jamais sur les objectifs 2027.
    if (chemin === 'options-magasin' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20);
      if (!code) return rep({ ok: false, error: 'Code magasin manquant' }, 400);
      await env.DB.prepare('INSERT INTO ea_options_magasin (code, proratise_taille, proratise_presence, maj_le, maj_par) VALUES (?, ?, ?, ?, ?) ON CONFLICT(code) DO UPDATE SET proratise_taille = excluded.proratise_taille, proratise_presence = excluded.proratise_presence, maj_le = excluded.maj_le, maj_par = excluded.maj_par').bind(code, b.proratiseTaille ? 1 : 0, b.proratisePresence ? 1 : 0, new Date().toISOString(), txt(ar, 80)).run();
      return rep({ ok: true, proratiseTaille: !!b.proratiseTaille, proratisePresence: !!b.proratisePresence });
    }

    // Mutation en cours d'année : magasins successifs et nombre de mois dans chacun (2026 : saisie à la main ; ensuite : historique RH). Liste vide = case décochée.
    // Collaborateur sur plusieurs magasins : magasin retenu pour le calcul, ou répartition en % entre ses magasins (objectif et prorata pondérés)
    if (chemin === 'multi-magasins' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20), m = mat(b.matricule);
      if (!code || !m) return rep({ ok: false, error: 'Code magasin ou matricule manquant' }, 400);
      if (estManager && await env.DB.prepare('SELECT 1 AS x FROM ea_validations WHERE code = ?').bind(code).first()) return rep({ ok: false, error: 'Équipe déjà validée : seul l\'animateur réseau peut modifier' }, 409);
      const rr = await calculReseau(ctx, env); if (rr.erreur) return rep({ ok: false, error: rr.erreur }, rr.statut);
      const l = rr.lignes.find(x => mat(x.matricule) === m);
      const sien = new Set(((l && l.codes) || []).map(String));
      if (sien.size < 2) return rep({ ok: false, error: 'Cette personne n\'est rattachée qu\'à un seul magasin' }, 400);
      const ch = String(b.choix || '').trim().replace(/^0+(?=\d)/, '');
      if (b.mode === 'defaut') { await env.DB.prepare('DELETE FROM ea_multi WHERE matricule = ?').bind(m).run(); return rep({ ok: true, choix: null }); }
      let data;
      if (b.mode === 'retenu') {
        const c0 = [...sien].find(c => c.replace(/^0+(?=\d)/, '') === ch); if (!c0) return rep({ ok: false, error: 'Magasin hors des magasins de cette personne' }, 400);
        data = { mode: 'retenu', code: c0 };
      } else if (b.mode === 'repartition') {
        const parts = [];
        for (const x of (Array.isArray(b.parts) ? b.parts : [])) {
          const c0 = [...sien].find(c => c.replace(/^0+(?=\d)/, '') === String(x && x.code || '').trim().replace(/^0+(?=\d)/, '')), n = num(x && x.part);
          if (!c0 || n == null || n <= 0 || n > 100) continue; parts.push({ code: c0, part: Math.round(n * 10) / 10 });
        }
        if (parts.length < 2) return rep({ ok: false, error: 'Indique une part pour au moins deux magasins' }, 400);
        if (Math.abs(parts.reduce((t, x) => t + x.part, 0) - 100) > 0.6) return rep({ ok: false, error: 'Le total des parts doit faire 100 %' }, 400);
        data = { mode: 'repartition', parts };
      } else return rep({ ok: false, error: 'Mode inconnu' }, 400);
      await env.DB.prepare('INSERT INTO ea_multi (matricule, data_json, maj_le, maj_par) VALUES (?, ?, ?, ?) ON CONFLICT(matricule) DO UPDATE SET data_json = excluded.data_json, maj_le = excluded.maj_le, maj_par = excluded.maj_par').bind(m, JSON.stringify(data), new Date().toISOString(), txt(ar, 80)).run();
      return rep({ ok: true, choix: data });
    }

    if (chemin === 'mutation' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20), m = mat(b.matricule);
      if (!code || !m) return rep({ ok: false, error: 'Code magasin ou matricule manquant' }, 400);
      let mags = []; try { mags = await ctx.magasins(); } catch (e) { }
      const connus = new Set(mags.map(x => String(x.code)));
      const lignes = [];
      for (const l of (Array.isArray(b.lignes) ? b.lignes : []).slice(0, 8)) {
        const c = txt(l && l.code, 20).replace(/^0+(?=\d)/, ''), n = num(l && l.mois);
        if (!c || n == null) continue;
        if (!(n > 0 && n <= 12)) return rep({ ok: false, error: 'Durée du passage invalide (entre 0,5 et 12 mois)' }, 400);
        if (connus.size && !connus.has(c)) return rep({ ok: false, error: 'Magasin inconnu : ' + c }, 400);
        lignes.push({ code: c, mois: Math.round(n * 2) / 2 });
      }
      if (lignes.reduce((t, l) => t + l.mois, 0) > 12.0001) return rep({ ok: false, error: 'Le total des mois dépasse 12' }, 400);
      if (!lignes.length) await env.DB.prepare('DELETE FROM ea_mutations WHERE matricule = ?').bind(m).run();
      else await env.DB.prepare('INSERT INTO ea_mutations (matricule, data_json, maj_le, maj_par) VALUES (?, ?, ?, ?) ON CONFLICT(matricule) DO UPDATE SET data_json = excluded.data_json, maj_le = excluded.maj_le, maj_par = excluded.maj_par').bind(m, JSON.stringify({ lignes }), new Date().toISOString(), txt(ar, 80)).run();
      return rep({ ok: true, lignes });
    }

    // Forçage de l'augmentation (Olivier seul) : montants fixés à la main, hors enveloppe de l'AR, sans plafond ni prorata. Motif obligatoire.
    if (chemin === 'forcage' && request.method === 'POST') {
      const b = await request.json(), m = mat(b.matricule);
      if (!m) return rep({ ok: false, error: 'Matricule manquant' }, 400);
      if (b.supprimer === true) { await env.DB.prepare('DELETE FROM ea_forcages WHERE matricule = ?').bind(m).run(); return rep({ ok: true, supprime: true }); }
      const fixe = num(b.fixe), prime = num(b.prime), motif = txt(b.motif, 600);
      if (fixe == null && prime == null) return rep({ ok: false, error: 'Indique un montant (fixe et / ou prime)' }, 400);
      if ((fixe || 0) < 0 || (prime || 0) < 0 || (fixe || 0) > 2000 || (prime || 0) > 2000) return rep({ ok: false, error: 'Montants hors limites (0 à 2 000 € par mois)' }, 400);
      if (!motif) return rep({ ok: false, error: 'Le motif est obligatoire' }, 400);
      await env.DB.prepare('INSERT INTO ea_forcages (matricule, data_json, maj_le) VALUES (?, ?, ?) ON CONFLICT(matricule) DO UPDATE SET data_json = excluded.data_json, maj_le = excluded.maj_le').bind(m, JSON.stringify({ fixe: Math.round((fixe || 0) * 100) / 100, prime: Math.round((prime || 0) * 100) / 100, motif, par: 'Olivier' }), new Date().toISOString()).run();
      return rep({ ok: true });
    }

    // Cas particulier non prévu par les règles : le manager ou l'AR l'explique, Olivier reçoit un mail et peut ensuite forcer le montant
    if (chemin === 'cas-particulier' && request.method === 'POST') {
      const b = await request.json(), code = txt(b.code, 20), m = mat(b.matricule), texte = txt(b.texte, 1500);
      if (!code || !m) return rep({ ok: false, error: 'Code magasin ou matricule manquant' }, 400);
      if (!texte) return rep({ ok: false, error: 'Explique le cas en quelques mots' }, 400);
      if (!ctx.envoyerMailSimple || !ctx.emailOlivier) return rep({ ok: false, error: 'Envoi de mail indisponible' }, 503);
      let mags = []; try { mags = await ctx.magasins(); } catch (e) { }
      const mag = mags.find(x => String(x.code) === code) || {};
      const esc = v => String(v == null ? '' : v).replace(/[<>&]/g, '');
      const nom = txt(b.nom, 80) || ('matricule ' + m);
      const corps = '<p>Un cas particulier non prévu par les règles a été signalé pour l\'entretien annuel.</p><ul><li><b>Magasin :</b> ' + esc(mag.libelle || code) + '</li><li><b>Personne :</b> ' + esc(nom) + ' (matricule ' + esc(m) + ')</li><li><b>Signalé par :</b> ' + esc(ar) + '</li></ul><p><b>Explication :</b><br>' + esc(texte).replace(/\n/g, '<br>') + '</p><p>Tu peux forcer le montant de l\'augmentation depuis la fiche de la personne dans Suivi managers (réservé à toi).</p>';
      await ctx.envoyerMailSimple({ to: ctx.emailOlivier, subject: 'Entretien annuel — cas particulier : ' + nom + ' — ' + (mag.libelle || code), bodyHtml: corps });
      return rep({ ok: true });
    }

    return rep({ ok: false, error: 'Route inconnue' }, 404);
  } catch (e) {
    return rep({ ok: false, error: 'Erreur serveur : ' + String(e && e.message || e) }, 500);
  }
}
