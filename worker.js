import { WorkerEntrypoint } from 'cloudflare:workers';
import { traiterObjectifs2027 } from './objectifs-2027.js';
import { traiterVoteAgents } from './vote-agents.js';
import { traiterEntretienAnnuel, enregistrerAgendaJours } from './entretien-annuel.js';
import { assurerTaches2027 } from './evaluation-taches-2027.js';
// Relais Zimbra pour bilan-passage + repartition_stocks.html — Olivier Baroukh / Optical Center
// Ce Worker retransmet les appels SOAP et l'upload de pièce jointe vers Zimbra
// à côté serveur, pour contourner le blocage CORS du navigateur.
// Il persiste aussi une copie structurée de chaque bilan dans D1 (routes /store-bilan, /bilans)
// pour alimenter l'analyse centralisée, indépendante du localStorage de chaque animateur.

const ALLOWED_ORIGIN = 'https://olibaroukh.github.io';
const ZIMBRA_SOAP_URL = 'https://zimbra.oc-pratique.com/service/soap';
const ZIMBRA_UPLOAD_URL = 'https://zimbra.oc-pratique.com/service/upload?fmt=raw';

// Token secret pour sécuriser la route /notify
// À changer si compromis — doit correspondre à NOTIFY_SECRET dans index.html
const NOTIFY_SECRET = 'OC-bilan-notify-2026';

// Token secret pour sécuriser les routes de persistance D1 (/store-bilan, /bilans)
// À changer si compromis — doit correspondre à STORE_SECRET dans index.html / dashboard
const STORE_SECRET = 'OC-bilan-store-2026';

// Clé de signature des sessions animateur (HMAC) — 26/09 : sortie du code
// (le repo est public, l'ancienne clé en clair permettait de fabriquer une
// session "ALL"). Lue depuis le secret Cloudflare AR_SESSION_KEY au début de
// chaque requête / cron (voir chargerClesSession). Sans secret : aucune
// session ne peut être créée ni validée.
let AR_SESSION_SECRET = null;
const AR_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h

// ---------- Accompagnement Manager (08/09) ----------
// Un seul itinérant pour l'instant (Emilie) — liste à étendre ici quand
// d'autres itinérants rejoindront, sans nouvelle colonne magasins.csv.
// Idem, secret Cloudflare ACCOMP_SESSION_KEY (26/09).
let ACCOMP_SESSION_SECRET = null;
// Routes de test / debug (26/09, sécurité) : protégées par le secret
// Cloudflare ADMIN_KEY — jamais écrit dans le code ni dans une page publique,
// contrairement à STORE_SECRET. Passé en ?token=... (appel manuel depuis le
// navigateur) ou en en-tête X-Admin-Key.
function estAdmin(request, url, env) {
const t = request.headers.get('X-Admin-Key') || url.searchParams.get('token') || '';
return !!(env && env.ADMIN_KEY) && t === env.ADMIN_KEY;
}
function chargerClesSession(env) {
AR_SESSION_SECRET = (env && env.AR_SESSION_KEY) || null;
ACCOMP_SESSION_SECRET = (env && env.ACCOMP_SESSION_KEY) || null;
}
const ACCOMP_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h, même convention que /ar-login
const ACCOMP_ALLOWED_EMAILS = ['emilie.nahon@optical-center.com', 'olivier.baroukh@optical-center.com'];
const MAGASINS_CSV_URL = 'https://raw.githubusercontent.com/olibaroukh/bilan-passage/main/magasins.csv';
const KAIZEN_REFERENTIEL_URL = 'https://raw.githubusercontent.com/olibaroukh/kaizen/main/kaizen-referentiel.json';
const KAIZEN_POINTS_PAR_ITEM = 0.5;

// ---------- Indicateur RH — import mensuel (19/08) ----------
// Mapping poste -> catégorie effectif (2 catégories, confirmé par Olivier le 19/08).
// Comparaison insensible à la casse (l'export a varié entre "contactologue" et "Contactologue").
const RH_POSTE_AUDIO = ['audioprothésiste', 'technicien audio'];
const RH_POSTE_OPTICIEN = ['manager', 'monteur', 'opticien/vendeur', 'optométriste/contactologue'];

function rhMapPosteCategorie(poste) {
  const p = (poste || '').trim().toLowerCase();
  if (RH_POSTE_AUDIO.includes(p)) return 'audio';
  if (RH_POSTE_OPTICIEN.includes(p)) return 'opticien';
  return null; // hors périmètre magasin (siège, logistique, animateur réseau, etc.)
}

// Un code site RH ("Codes sites", ex: "001020") correspond au code magasins.csv
// ("1020") une fois les zéros de tête retirés — vérifié sur les exports réels
// juin/juillet 2026 (ex: matricule 3381, "001020" == magasin 1020 "NATION -
// CHARONNE - 20ÈME"). `reconnu` reste false si le code résultant n'existe pas
// dans magasins.csv (magasin fermé, siège "001900", etc.) — ne bloque pas
// l'import, juste remonté à l'écran pour info.
function rhMapCodeSiteVersMagasin(codeRh, magasinsCodesSet) {
  const n = parseInt(String(codeRh || '').trim(), 10);
  if (!Number.isFinite(n)) return { code: null, reconnu: false };
  const code = String(n);
  return { code, reconnu: magasinsCodesSet.has(code) };
}

function rhNum(v) {
  if (v === null || v === undefined || v === '') return 0;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}

// 06/11/2026 : coefficients ETP par matricule (voir /rh-import/agenda). Colonnes repérées sans
// tenir compte des accents / majuscules ; une colonne absente compte 0.
const RH_ETP_COLS = ['Journée école', 'Repos temps partiel', 'Temps partiel Thérapeutique'];
function rhCoefficientsEtp(rows, joursCalendaires) {
  const cle = k => String(k).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const ref = joursCalendaires * 5 / 7;
  const coefs = {};
  let colonnes = null;
  for (const row of rows) {
    const matricule = String(row['Matricule'] ?? '').trim().replace(/\.0+$/, '');
    if (!matricule) continue;
    if (!colonnes) colonnes = RH_ETP_COLS.map(c => Object.keys(row).find(k => cle(k) === cle(c)));
    const jours = colonnes.reduce((a, k) => a + (k ? rhNum(row[k]) : 0), 0);
    coefs[matricule] = Math.max(0, Math.min(1, Math.round((1 - jours / ref) * 1000) / 1000));
  }
  return coefs;
}

// 06/11/2026 : l'effectif disponible du score santé suit la même règle que Suivi Stats — chaque salarié
// compte poids (1/n sites) × moyenne de ses coefficients ETP depuis janvier (sans agenda = 1).
// Coefficients conservés dans rh_etp_mensuel (mois, matricule sans zéros de tête, coef), écrits à chaque
// import d'agenda (complet ou « agenda seul »), repris une fois depuis Suivi Stats si la table est vide.
const RH_COEF_ETP_SQL = `COALESCE((SELECT AVG(e.coef) FROM rh_etp_mensuel e WHERE e.matricule = ltrim(es.matricule, '0')
  AND e.mois >= substr(es.mois, 1, 4) || '-01' AND e.mois <= es.mois), 1)`;
let _rhEtpPret = false;
async function ensureRhEtp(env) {
  if (_rhEtpPret || !env.DB) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rh_etp_mensuel (mois TEXT NOT NULL, matricule TEXT NOT NULL, coef REAL NOT NULL, PRIMARY KEY (matricule, mois))`).run();
  const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM rh_etp_mensuel`).first();
  if (!(n && n.n) && _suiviBinding && typeof _suiviBinding.lireEtp === 'function') {
    try {
      const fin = parisTodayIso().slice(0, 7);
      for (let m = (Number(fin.slice(0, 4)) - 1) + '-01'; m <= fin; m = rhMoisSuivant(m)) {
        const coefs = await _suiviBinding.lireEtp(m);
        if (coefs && Object.keys(coefs).length) await rhEcrireEtp(env, m, coefs, true);
      }
    } catch (e) { console.error('Reprise ETP depuis Suivi Stats :', e); }
  } else if (!(n && n.n)) return; // lien Suivi Stats absent : on retentera la reprise au prochain appel
  _rhEtpPret = true;
}
function rhMoisSuivant(mois) {
  const [y, m] = mois.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
}
async function rhEcrireEtp(env, mois, coefs, sansEnsure) {
  if (!sansEnsure) await ensureRhEtp(env);
  const stmts = [env.DB.prepare(`DELETE FROM rh_etp_mensuel WHERE mois = ?`).bind(mois)];
  for (const [m, v] of Object.entries(coefs)) {
    const k = String(m).trim().replace(/\.0+$/, '').replace(/^0+(?=\d)/, '');
    if (k && Number.isFinite(Number(v))) stmts.push(env.DB.prepare(`INSERT OR REPLACE INTO rh_etp_mensuel (mois, matricule, coef) VALUES (?, ?, ?)`).bind(mois, k, Number(v)));
  }
  for (let i = 0; i < stmts.length; i += 400) await env.DB.batch(stmts.slice(i, i + 400));
}

function rhJoursDansMois(mois) {
  const [y, m] = mois.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function rhMoisPrecedent(mois) {
  const [y, m] = mois.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
}

// Colonnes de l'export "Rapport agenda validés" — groupes A/B validés par
// Olivier le 19/08 (voir doc "besoin-rh-paie-indicateur-sante.md" du projet).
// Chômage Partiel volontairement absent des 2 groupes (plus utilisé depuis le Covid).
const RH_GROUPE_A_COLS = [
  'Absence maladie', 'Absence maladie (Alsace Moselle)',
  'Absence Accident Travail', 'Absence Accident Travail (Alsace Moselle)',
  'Absence non payée', 'Congés sans solde',
  'Congé maternité', 'Congé paternité', 'Congé Parental',
  'Naissance', 'Mariage/Pacs',
];

const RH_GROUPE_B_COLS = [
  'Congé Performance', 'Congés Ancienneté', 'Congé Supplémentaire Naissance',
  'Congés payes', 'Repos Anniversaire', 'Décès', 'Déduction Entrée', 'Déduction Sortie',
  'Evènement religieux', 'Férié', 'Garde Enfants', 'Jour de fermeture', 'Journée école',
  'Temps partiel Thérapeutique', 'Récupération', 'Repos hebdomadaire', 'Repos temps partiel',
];

// Pour la règle "longue durée" : maladie/AT sur 2 mois consécutifs.
const RH_MALADIE_AT_COLS = [
  'Absence maladie', 'Absence maladie (Alsace Moselle)',
  'Absence Accident Travail', 'Absence Accident Travail (Alsace Moselle)',
];

// Pour la règle "longue durée" : maternité/parental/paternité déclenche direct.
const RH_MATERNITE_PARENTAL_COLS = ['Congé maternité', 'Congé paternité', 'Congé Parental'];
const RH_LD_MATERNITE_PARENTAL_MIN_JOURS = 15; // seuil validé par Olivier le 08/10

// 05/12/2026 — nouvelle règle « longue durée » validée par Olivier : absence TOTALE (aucun jour de
// présence dans le mois) sur au moins 2 mois consécutifs, tout type d'absence sauf journée école,
// congés payés et congés sans solde (qui ne comptent pas comme absence). Remplace les anciennes règles
// « maladie/AT 2 mois de suite » et « maternité/parental ≥ 15 jours », qui marquaient à tort des
// personnes présentes une bonne partie du mois et ratait les autres types d'absence.
const RH_ABSENCE_TOTALE_COLS = [
  'Absence maladie', 'Absence maladie (Alsace Moselle)',
  'Absence Accident Travail', 'Absence Accident Travail (Alsace Moselle)',
  'Absence non payée', 'Chômage Partiel',
  'Congé maternité', 'Congé paternité', 'Congé Parental', 'Congé Supplémentaire Naissance',
  'Temps partiel Thérapeutique', 'Naissance', 'Mariage/Pacs', 'Décès', 'Garde Enfants', 'Evènement religieux',
  'Congé Performance', 'Congés Ancienneté', 'Repos Anniversaire', 'Récupération',
];

function rhSommeColonnes(row, cols) {
  return cols.reduce((acc, c) => acc + rhNum(row[c]), 0);
}

// ---------- Indicateur RH — impact sur le score de santé (phase 2, 19/08) ----------
// Calcul discuté et validé avec Olivier le 19/08 (voir doc projet
// "besoin-rh-paie-indicateur-sante.md") :
// - sous-effectif soutenu : intégré au sous-score "effectif" existant, ne
//   pénalise que si le magasin est en sous-effectif réel (RH, longue durée
//   exclue de l'effectif disponible) sur 3 mois calendaires CONSÉCUTIFS. Le
//   sur-effectif (déclaratif, bilan de passage) n'est pas touché.
// - absentéisme : nouvelle dimension. Taux du mois = jours groupe A (longue
//   durée INCLUSE, choix d'Olivier pour rester simple) / jours ouvrés
//   théoriques, pondéré par site pour le multi-sites. Note du mois =
//   100 - taux*100. Le sous-score final est la moyenne des notes mensuelles
//   sur tous les mois pour lesquels le magasin a des données RH (fenêtre qui
//   grandit avec l'historique, pas figée à 3 mois comme le sous-effectif).

function rhMoisConsecutifs(moisTries) {
  for (let i = 1; i < moisTries.length; i++) {
    if (rhMoisPrecedent(moisTries[i]) !== moisTries[i - 1]) return false;
  }
  return true;
}

let _rhHealthSignalsCache = null;
let _rhHealthSignalsCacheAt = 0;

// Un seul passage sur toute la donnée RH dispo (tous mois confondus), agrégé
// par magasin et par mois — réutilisé ensuite pour chaque magasin dans
// buildStoreHealthResults() plutôt que refaire une requête par magasin.
// Cache 5 min : cette fonction est appelée à chaque /store-health (donc à
// chaque chargement de l'onglet Tournée), pas seulement au cron hebdo.
async function getRhHealthSignalsMap(env) {
  if (!env.DB) return {};
  const now = Date.now();
  if (_rhHealthSignalsCache && (now - _rhHealthSignalsCacheAt) < 5 * 60 * 1000) return _rhHealthSignalsCache;

  let results;
  try {
    await ensureRhEtp(env);
    results = await lectureRhEnCache(env, 'signaux-etp', `
      SELECT
        es.mois as mois,
        es.code_site as code_site,
        SUM(es.poids * ${RH_COEF_ETP_SQL}) as effectif_total,
        SUM(CASE WHEN a.longue_duree = 1 THEN es.poids * ${RH_COEF_ETP_SQL} ELSE 0 END) as effectif_longue_duree,
        SUM(a.jours_groupe_a * es.poids) as groupe_a_pondere,
        SUM(a.jours_ouvres_theoriques * es.poids) as theo_pondere
      FROM rh_effectif_site_mensuel es
      JOIN rh_agenda_mensuel a ON a.mois = es.mois AND a.matricule = es.matricule
      WHERE es.site_reconnu = 1
      GROUP BY es.mois, es.code_site
      ORDER BY es.mois ASC
    `);
  } catch(e) { console.error('Erreur lecture signaux RH (santé) :', e); return {}; }

  const parMagasin = {};
  for (const r of results) {
    (parMagasin[r.code_site] ??= []).push({
      mois: r.mois,
      effectifDispo: r.effectif_total - r.effectif_longue_duree,
      tauxAbsenteisme: r.theo_pondere > 0 ? (r.groupe_a_pondere / r.theo_pondere) : null,
    });
  }

  const map = {};
  for (const [code, moisArr] of Object.entries(parMagasin)) {
    const notes = moisArr.filter(m => m.tauxAbsenteisme !== null).map(m => Math.max(0, 100 - m.tauxAbsenteisme * 100));
    const absenteismeScore = notes.length ? Math.round((notes.reduce((a, b) => a + b, 0) / notes.length) * 10) / 10 : null;
    const derniers3 = moisArr.slice(-3);
    const consecutifs = derniers3.length === 3 && rhMoisConsecutifs(derniers3.map(m => m.mois));
    // Dernier mois RH connu, indépendamment de la règle des 3 mois consécutifs
    // (qui ne sert qu'à la pénalité "soutenu") — sert de repli pour le
    // sous-score effectif quand un magasin n'a pas de bilan de passage
    // exploitable (cas Lille, 19/08) : mieux vaut la donnée RH réelle du
    // dernier mois que "pas de données".
    const dernierMois = moisArr.length ? moisArr[moisArr.length - 1] : null;
    map[code] = { derniers3, consecutifs, absenteismeScore, moisCount: notes.length, dernierMois };
  }
  _rhHealthSignalsCache = map;
  _rhHealthSignalsCacheAt = now;
  return map;
}

// effTheo vient de magasins.csv (voir getMagasinsServerSide, 19/08) — pas de
// comparaison possible sans lui.
function computeEffectifRH(rhSignal, effTheo) {
  if (!rhSignal || !rhSignal.consecutifs || effTheo === null || effTheo === undefined) {
    return { soutenu: false, ecartMoyen: null };
  }
  const ecarts = rhSignal.derniers3.map(m => m.effectifDispo - effTheo);
  const soutenu = ecarts.every(e => e < 0);
  const ecartMoyen = soutenu ? Math.round((ecarts.reduce((a, b) => a + b, 0) / ecarts.length) * 10) / 10 : null;
  return { soutenu, ecartMoyen };
}
// ---------- Fin indicateur RH ----------

// Taille des lots pour le refresh des notes Google (reste sous la limite de 50
// sous-requêtes externes du plan gratuit Workers). Le cron tourne 3x/semaine
// (MON/WED/FRI) et fait tourner un curseur en D1 pour couvrir tous les magasins.
const GOOGLE_RATINGS_BATCH_SIZE = 40;

// Alias manuels pour des noms reçus via les imports "Pour être dans le vert"
// que ni normalizeName() ni une suggestion automatique ne peuvent rapprocher
// de façon fiable du libellé officiel dans magasins.csv (écart trop grand,
// nom source qui ne suivra jamais le motif standard). Identifiés au cas par
// cas par Olivier — ne pas essayer de deviner, ajouter une entrée ici
// uniquement une fois le magasin réel confirmé.
// `recu` = texte exact tel qu'il arrive (sera normalisé au moment de l'usage) ;
// `code` = code magasin réel dans magasins.csv.
const STORE_STATS_NAME_ALIASES = [
{ recu: 'Bd St Germain', code: '1117' }, // -> BD SAINT-GERMAIN - 5ème (confirmé par Olivier le 16/08)
];

let _magasinsCache = null;
let _magasinsCacheAt = 0;

// Référentiel unique (05/11/2026) : les magasins viennent de Suivi Stats par le lien interne SUIVI
// (liaison de service vers suivi-stats-api, point d'entrée SuiviStatsInterne). Animateur = « Animateur terrain »
// sinon l'AR ; effectifs, effectif théorique et objectif annuel = données mesurées du dernier mois enregistré.
// Repli automatique sur magasins.csv si le lien est indisponible.
let _suiviBinding = null, _suiviEnvDB = null, _secoursEcritAt = 0;
// 27/11/2026 : périmètre d'un animateur = ses magasins (AR du siège ou animateur terrain) + ceux des AR qu'il remplace
// (remplacement temporaire fixé par Olivier dans Suivi Stats › Réglages, du… au…, inclus). 'ALL' = tout le réseau.
let _remplacements = [], _remplacementsAt = 0;
const jourParis = () => new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris' }).format(new Date());
async function tableRemplacements(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS ar_remplacements (id INTEGER PRIMARY KEY AUTOINCREMENT, remplacant TEXT NOT NULL, remplace TEXT NOT NULL, du TEXT NOT NULL, au TEXT NOT NULL, motif TEXT, cree_le TEXT DEFAULT (datetime(\'now\')))').run();
}
async function chargerRemplacements(db, force) {
  if (!db || (!force && Date.now() - _remplacementsAt < 60e3)) return;
  try { await tableRemplacements(db);
    const { results } = await db.prepare('SELECT id, remplacant, remplace, du, au, motif FROM ar_remplacements WHERE au >= ? ORDER BY du').bind(jourParis()).all();
    _remplacements = results || []; _remplacementsAt = Date.now();
  } catch (e) { console.error('remplacements', e); }
}
// Personnes qui ne sont pas AR (directeur pays, direction internationale, direction franchise, franchisé…) :
// identité de session « Nom <email> », périmètre = codes fournis par Suivi Stats (Réglages › Accès des équipes,
// colonne E-mail directeur pays), gardés 10 minutes.
const _perimEmail = new Map();
const emailIdent = ar => { const m = String(ar || '').match(/<([^>]+)>$/); return m ? m[1].toLowerCase() : null; };
async function chargerPerimetreIdent(ar) {
  const e = emailIdent(ar); if (!e || !_suiviBinding || typeof _suiviBinding.perimetreTerrain !== 'function') return;
  const c = _perimEmail.get(e); if (c && Date.now() - c.at < 10 * 60e3) return;
  try { const r = await _suiviBinding.perimetreTerrain(e); _perimEmail.set(e, { codes: new Set(r ? r.codes.map(String) : []), at: Date.now() }); }
  catch (err) { console.error('périmètre', e, err); }
}
// 17/12/2026 (étape 2) : un animateur est reconnu par son COMPTE (Suivi Stats › Réglages › Accès des équipes) et non plus
// seulement par son nom. Le compte désigne le nom d'animateur de la personne : liste « Animateurs régionaux (AR) » ou
// « Animateurs terrain » de son périmètre. S'il y a exactement UN nom qui existe dans le référentiel des magasins, c'est
// son identité (le nom, comme avant : bilans, remplacements et récaps restent rangés sous le même nom). Sinon null :
// la reconnaissance par e-mail / par nom (secours) puis le périmètre par compte prennent le relais, comme avant.
async function identiteDepuisCompte(emailLower, stores) {
  if (!emailLower || !_suiviBinding || typeof _suiviBinding.compteTerrain !== 'function') return null;
  try {
    const c = await _suiviBinding.compteTerrain(emailLower);
    if (!c) return null;
    const noms = [...new Set([...(c.ar || []), ...(c.animateursTerrain || [])].map(String))];
    const connus = new Map(); // nom normalisé -> nom tel qu'il est écrit dans le référentiel
    for (const s of stores || []) for (const n of [s.animateur, s.arSiege]) if (n && !connus.has(normalizeName(n))) connus.set(normalizeName(n), n);
    const valides = [...new Set(noms.map(n => connus.get(normalizeName(n))).filter(Boolean))];
    return valides.length === 1 ? valides[0] : null;
  } catch (e) { console.error('identité par compte', emailLower, e); return null; }
}
function arsVisibles(ar) {
  const j = jourParis(), set = new Set(ar ? [ar] : []);
  _remplacements.forEach(r => { if (r.remplacant === ar && r.du <= j && r.au >= j) set.add(r.remplace); });
  return set;
}
function voitMagasin(s, ar) {
  if (ar === 'ALL') return true;
  if (!s || !ar) return false;
  const e = emailIdent(ar); if (e) { const p = _perimEmail.get(e); return !!p && p.codes.has(String(s.code)); }
  const v = arsVisibles(ar);
  return v.has(s.animateur) || (!!s.arSiege && v.has(s.arSiege));
}
// 28/12/2026 : OC Mobile succursales (camions), absents du référentiel des applis terrain : liste pour l'entretien annuel (code, libellé, AR), mise en cache 10 min
let _camionsCache = null, _camionsCacheAt = 0;
async function camionsOcm() {
  const now = Date.now();
  if (_camionsCache && (now - _camionsCacheAt) < 10 * 60 * 1000) return _camionsCache;
  try {
    if (!_suiviBinding || typeof _suiviBinding.resultatsAnnuels !== 'function') return [];
    const r = await _suiviBinding.resultatsAnnuels();
    _camionsCache = ((r && r.ocm) || []).map(o => ({ code: String(o.code).replace(/^0+(?=\d)/, ''), libelle: o.libelle || String(o.code), ar: o.ar || '' }));
    _camionsCacheAt = now;
  } catch (e) { console.error('Camions OC Mobile indisponibles', e); return _camionsCache || []; }
  return _camionsCache;
}
async function referentielDepuisSuivi() {
if (!_suiviBinding || typeof _suiviBinding.referentielTerrain !== 'function') return null;
try {
const r = await _suiviBinding.referentielTerrain();
if (!r || !Array.isArray(r.magasins) || !r.magasins.length) return null;
return r.magasins.map(m => ({
code: String(m.code || '').trim(), libelle: m.libelle || '', animateur: m.animateur || '', animateurEmail: m.animateurEmail || '',
email: m.email || '', googlePlaceId: m.googlePlaceId || '', concept: m.concept || '', meubleVitrine: !!m.meubleVitrine,
presentoirVerres: !!m.presentoirVerres, alsaceMoselle: !!m.alsaceMoselle, effTheo: m.effTheo == null ? null : m.effTheo,
langue: m.langue || '', devise: m.devise || '', fuseau: m.fuseau || '',
manager: m.manager || '', objectifAnnuel: m.objectifAnnuel == null ? null : m.objectifAnnuel,
effOpt: m.effOpt, effAudio: m.effAudio, statut: m.statut || '', pays: m.pays || '', type: m.type || '', arSiege: m.ar || '', source: 'suivi-stats',
})).filter(x => x.code);
} catch (e) { console.error('Référentiel Suivi Stats indisponible, repli sur magasins.csv :', e); return null; }
}

async function getMagasinsServerSide() {
const now = Date.now();
if (_magasinsCache && (now - _magasinsCacheAt) < 10 * 60 * 1000) return _magasinsCache;
const depuisSuivi = await referentielDepuisSuivi();
if (depuisSuivi) {
_magasinsCache = depuisSuivi; _magasinsCacheAt = now;
// Copie de secours en base (au plus une écriture par heure) : sert si Suivi Stats est momentanément indisponible
if (_suiviEnvDB && (!_secoursEcritAt || now - _secoursEcritAt > 3600e3)) { _secoursEcritAt = now;
try { await _suiviEnvDB.prepare('CREATE TABLE IF NOT EXISTS referentiel_secours (id INTEGER PRIMARY KEY, data TEXT, maj TEXT)').run();
await _suiviEnvDB.prepare('INSERT INTO referentiel_secours (id, data, maj) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, maj = excluded.maj').bind(JSON.stringify(depuisSuivi), new Date().toISOString()).run(); } catch (e) { console.error('Copie de secours du référentiel :', e); } }
return depuisSuivi;
}
// Repli 1 : dernière copie du référentiel unique conservée en base
if (_suiviEnvDB) { try { const s = await _suiviEnvDB.prepare('SELECT data FROM referentiel_secours WHERE id = 1').first(); if (s && s.data) { const rows = JSON.parse(s.data); if (rows.length) { _magasinsCache = rows; _magasinsCacheAt = now; return rows; } } } catch (e) {} }
// Repli 2 (ancien fonctionnement, tant que le fichier existe encore) : magasins.csv
const resp = await fetch(MAGASINS_CSV_URL + '?v=' + now);
const text = await resp.text();
const lines = text.split(/\r?\n/).filter(Boolean);
const header = lines[0].split(';').map(h => h.trim());
const idxAnimateur = header.indexOf('animateur');
const idxCode = header.indexOf('code');
const idxLibelle = header.indexOf('libelle');
const idxEmail = header.indexOf('animateur_email');
const idxStoreEmail = header.indexOf('email');
const idxPlaceId = header.indexOf('google_place_id');
const idxConcept = header.indexOf('concept');
const idxMeubleVitrine = header.indexOf('meuble_vitrine');
const idxPresentoirVerres = header.indexOf('presentoir_verres');
// eff_theo (effectif théorique) : géré par Olivier directement dans ce fichier,
// jamais saisi par l'AR (contrairement à eff_opt/eff_audio, confirmés/corrigés
// à chaque bilan de passage). Lu ici en direct plutôt que via la copie figée
// dans le dernier bilan, pour rester à jour même sans visite récente (19/08,
// suite au cas Lille : "pas de données" alors que l'effectif RH était connu).
const idxEffTheo = header.indexOf('eff_theo');
const idxManager = header.indexOf('manager');
const idxObjectifAnnuel = header.indexOf('Objectif Annuel');
// alsace_moselle (26/09) : "oui" pour les magasins du 57/67/68 — ajoute le
// Vendredi saint et le 26 décembre aux fériés déduits des jours attendus de
// lancement de journée. Vide/"non" = hors Alsace-Moselle.
const idxAlsaceMoselle = header.indexOf('alsace_moselle');
const rows = lines.slice(1).map(line => {
const cols = line.split(';');
const effTheoRaw = idxEffTheo >= 0 ? (cols[idxEffTheo] || '').trim() : '';
const effTheoNum = effTheoRaw ? parseFloat(effTheoRaw.replace(',', '.')) : NaN;
const objAnnuelRaw = idxObjectifAnnuel >= 0 ? (cols[idxObjectifAnnuel] || '').trim() : '';
const objAnnuelNum = objAnnuelRaw ? parseFloat(objAnnuelRaw.replace(',', '.')) : NaN;
return {
code: (cols[idxCode] || '').trim(),
libelle: idxLibelle >= 0 ? (cols[idxLibelle] || '').trim() : '',
animateur: (cols[idxAnimateur] || '').trim(),
animateurEmail: idxEmail >= 0 ? (cols[idxEmail] || '').trim() : '',
email: idxStoreEmail >= 0 ? (cols[idxStoreEmail] || '').trim() : '',
googlePlaceId: idxPlaceId >= 0 ? (cols[idxPlaceId] || '').trim() : '',
concept: idxConcept >= 0 ? (cols[idxConcept] || '').trim() : '',
meubleVitrine: idxMeubleVitrine >= 0 ? /^(oui|1|true)$/i.test((cols[idxMeubleVitrine] || '').trim()) : false,
presentoirVerres: idxPresentoirVerres >= 0 ? /^(oui|1|true)$/i.test((cols[idxPresentoirVerres] || '').trim()) : false,
alsaceMoselle: idxAlsaceMoselle >= 0 ? /^(oui|1|true)$/i.test((cols[idxAlsaceMoselle] || '').trim()) : false,
effTheo: Number.isFinite(effTheoNum) ? effTheoNum : null,
manager: idxManager >= 0 ? (cols[idxManager] || '').trim() : '',
// En k€, saisi une fois par an par Olivier — sert de base au calcul du CA
// prévisionnel annuel (objectifAnnuel × positionnement annuel).
objectifAnnuel: Number.isFinite(objAnnuelNum) ? objAnnuelNum : null,
};
}).filter(r => r.code);
if (rows.length) { _magasinsCache = rows; _magasinsCacheAt = now; } // une liste vide (fichier absent) n'est pas gardée en mémoire
return rows;
}

// --- Kaizen : référentiel de zones/items (statique, hébergé sur GitHub, changements rares) ---
let _kaizenRefCache = null;
let _kaizenRefCacheAt = 0;

async function getKaizenReferentiel() {
const now = Date.now();
if (_kaizenRefCache && (now - _kaizenRefCacheAt) < 10 * 60 * 1000) return _kaizenRefCache;
const resp = await fetch(KAIZEN_REFERENTIEL_URL + '?v=' + now);
const zones = await resp.json();
_kaizenRefCache = zones;
_kaizenRefCacheAt = now;
return zones;
}

// Aplatit le référentiel en une liste d'items filtrée selon le concept du magasin
// (les items marqués Ancien/UDM ne sont retenus que pour le concept correspondant,
// les items "Tous" sont toujours retenus). Les items optionnels (ex. Meuble Vitrine)
// sont exclus du calcul de score mais restent affichables si le magasin les a.
function kaizenItemsApplicables(zones, concept) {
const conceptNorm = (concept || '').trim().toLowerCase();
const out = [];
for (const zone of zones) {
for (const secteur of zone.secteurs) {
for (const item of secteur.items) {
const itemConceptNorm = (item.concept || 'Tous').trim().toLowerCase();
const concernePasConcept = itemConceptNorm === 'tous' || itemConceptNorm === conceptNorm;
if (!concernePasConcept) continue;
out.push({ ...item, zoneNumero: zone.numero, zoneNom: zone.nom, secteurNom: secteur.nom || null });
}
}
}
return out;
}

function kaizenComputeScore(itemsState, itemsApplicables) {
const notes = itemsApplicables.filter(i => !i.optional);
const scoreMax = notes.length * KAIZEN_POINTS_PAR_ITEM;
let score = 0;
for (const item of notes) {
if (itemsState?.[item.id]?.checked) score += KAIZEN_POINTS_PAR_ITEM;
}
return { score: Math.round(score * 10) / 10, scoreMax: Math.round(scoreMax * 10) / 10 };
}

function moisPrecedent(dateRef) {
const d = dateRef ? new Date(dateRef) : new Date();
d.setUTCDate(1);
d.setUTCMonth(d.getUTCMonth() - 1);
return d.toISOString().slice(0, 7); // "YYYY-MM"
}

function moisLabelKaizen(moisStr) {
const [y, m] = moisStr.split('-').map(Number);
const noms = ['janvier','février','mars','avril','mai','juin','juillet','août','septembre','octobre','novembre','décembre'];
return `${noms[m - 1]} ${y}`;
}

// --- Kaizen : suivi des points non conformes qui traînent d'un mois à l'autre ---
// (ajouté 16/08/2026). items_json est déjà stocké par magasin/mois dans
// kaizen_audits — rien de nouveau à collecter, juste à comparer les mois entre
// eux. Une seule requête groupée sur plusieurs mois (pas une requête par item/
// magasin) pour rester très en dessous des limites de sous-requêtes Workers.

// Historique des items_json Kaizen sur les `lookbackMonths` derniers mois
// (moisCourant inclus), tous magasins confondus. Retourne { history, moisListe }
// où history = { magasin_code: { mois: itemsState } } et moisListe[0] = moisCourant.
async function getKaizenItemsHistory(env, moisCourant, lookbackMonths = 6) {
if (!env.DB) return { history: {}, moisListe: [moisCourant] };
const moisListe = [moisCourant];
for (let i = 1; i < lookbackMonths; i++) moisListe.push(moisPrecedent(moisListe[moisListe.length - 1]));
const placeholders = moisListe.map(() => '?').join(',');
const { results } = await env.DB.prepare(
`SELECT magasin_code, mois, items_json FROM kaizen_audits WHERE mois IN (${placeholders})`
).bind(...moisListe).all();
const history = {};
results.forEach(r => {
let itemsState = {};
try { itemsState = JSON.parse(r.items_json || '{}'); } catch(e) {}
(history[r.magasin_code] ??= {})[r.mois] = itemsState;
});
return { history, moisListe };
}

// Combien de mois consécutifs AVANT moisCourant (donc sans compter le mois
// qu'on est en train de clôturer) cet item était déjà non conforme pour ce
// magasin. S'arrête au premier mois sans audit, où l'item est absent de
// l'audit (référentiel/concept différent ce mois-là — on ne devine jamais),
// ou où il était conforme.
function computeItemStreak(history, moisListe, magasinCode, itemId) {
let streak = 0;
for (let i = 1; i < moisListe.length; i++) {
const itemsState = history[magasinCode]?.[moisListe[i]];
if (!itemsState || !(itemId in itemsState)) break;
if (itemsState[itemId]?.checked) break;
streak++;
}
return streak;
}

// Items non conformes ce mois-ci qui l'étaient déjà depuis au moins `threshold`
// mois consécutifs avant celui-ci (donc non résolus depuis 2 mois ou plus au total).
function computeStuckKaizenItems(itemsStateThisMonth, itemsApplicables, history, moisListe, magasinCode, threshold = 1) {
const out = [];
itemsApplicables.filter(i => !i.optional).forEach(item => {
if (itemsStateThisMonth?.[item.id]?.checked) return;
const streak = computeItemStreak(history, moisListe, magasinCode, item.id);
if (streak >= threshold) {
out.push({ label: item.label, zoneNom: item.zoneNom, moisConsecutifs: streak + 1 });
}
});
return out;
}

function htmlStuckKaizenItemsSection(items, scopeLabel) {
const title = `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:16px 0 6px;border-bottom:1px solid #CC1719;padding-bottom:3px">🔁 Points Kaizen non résolus depuis plusieurs mois</h3>`;
if (!items.length) {
return title + `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 16px">Aucun point Kaizen non résolu depuis plusieurs mois ${scopeLabel}. ✅</p>`;
}
return title + htmlStatsTable(
['Magasin', 'Animateur', 'Point non conforme', 'Zone', 'Depuis combien de mois'],
items.map(i => [i.libelle, i.animateur, i.itemLabel, i.zoneNom || '—', i.moisConsecutifs])
);
}

// Simule la clôture pour un mois donné, SANS rien écrire en D1 et SANS envoyer d'email.
// Sert de mode "preview" pour la route de test manuelle /test-kaizen-cloture.
async function previewCloturesKaizen(env, moisOverride) {
if (!env.DB) throw new Error('Base D1 non liée au Worker');
const mois = moisOverride || moisPrecedent();
const stores = await getMagasinsServerSide();

const { results: aCloturer } = await env.DB.prepare(
`SELECT * FROM kaizen_audits WHERE mois = ? AND closed = 0`
).bind(mois).all();

const preview = [];
for (const audit of aCloturer) {
const store = stores.find(s => s.code === audit.magasin_code);
const libelle = store ? store.libelle : audit.magasin_code;

const { results: histo } = await env.DB.prepare(
`SELECT score FROM kaizen_audits WHERE magasin_code = ? AND mois LIKE ?`
).bind(audit.magasin_code, mois.slice(0, 4) + '-%').all();
const cumulAnnuel = Math.round(histo.reduce((s, r) => s + (r.score || 0), 0) * 10) / 10;

const destinataires = [OLIVIER_EMAIL];
if (store?.animateurEmail) destinataires.push(store.animateurEmail);

preview.push({
magasinCode: audit.magasin_code,
libelle,
score: audit.score,
scoreMax: audit.score_max,
cumulAnnuelApresCloture: cumulAnnuel,
destinataires,
sujetEmail: `Kaizen ${libelle} — clôture ${moisLabelKaizen(mois)}`,
});
}

const { results: dejaClotures } = await env.DB.prepare(
`SELECT magasin_code, score, score_max, closed_at FROM kaizen_audits WHERE mois = ? AND closed = 1`
).bind(mois).all();

return { mois, moisLabel: moisLabelKaizen(mois), aCloturer: preview, totalACloturer: preview.length, dejaClotures };
}

// Clôture Kaizen — un seul récap par AR (ses magasins) + un seul récap réseau
// (Olivier), plutôt qu'un email par magasin. Signale aussi, par nom, les
// magasins éligibles Kaizen (colonne `concept` renseignée) qui n'ont ouvert
// AUCUN audit ce mois-ci (pas juste "non clôturé" — littéralement aucune
// ligne kaizen_audits pour ce magasin/mois, même logique que
// getKaizenNotStartedByAR utilisée pour la relance hebdo).
async function cloturerAuditsKaizen(env, moisOverride) {
if (!env.DB) throw new Error('Base D1 non liée au Worker');
const mois = moisOverride || moisPrecedent();
const moisLbl = moisLabelKaizen(mois);
const stores = await getMagasinsServerSide();

const { results: audits } = await env.DB.prepare(
`SELECT * FROM kaizen_audits WHERE mois = ? AND closed = 0`
).bind(mois).all();

// Chargés une seule fois, avant la boucle, pour ne pas multiplier les
// requêtes/lectures par magasin (voir commentaire sur getKaizenItemsHistory).
const zones = await getKaizenReferentiel();
const { history, moisListe } = await getKaizenItemsHistory(env, mois);

const erreurs = [];
const clotures = []; // { code, libelle, animateur, score, scoreMax, cumulAnnuel }
const stuckKaizenItemsAll = []; // { libelle, animateur, itemLabel, zoneNom, moisConsecutifs }
for (const audit of audits) {
try {
const store = stores.find(s => s.code === audit.magasin_code);
const libelle = store ? store.libelle : audit.magasin_code;

await env.DB.prepare(
`UPDATE kaizen_audits SET closed = 1, closed_at = datetime('now') WHERE id = ?`
).bind(audit.id).run();

const { results: histo } = await env.DB.prepare(
`SELECT score FROM kaizen_audits WHERE magasin_code = ? AND mois LIKE ?`
).bind(audit.magasin_code, mois.slice(0, 4) + '-%').all();
const cumulAnnuel = Math.round(histo.reduce((s, r) => s + (r.score || 0), 0) * 10) / 10;

clotures.push({
code: audit.magasin_code,
libelle,
animateur: store ? store.animateur : null,
score: audit.score,
scoreMax: audit.score_max,
cumulAnnuel,
});

if (store) {
let itemsStateThisMonth = {};
try { itemsStateThisMonth = JSON.parse(audit.items_json || '{}'); } catch(e) {}
const itemsApplicables = kaizenItemsApplicables(zones, store.concept);
const stuck = computeStuckKaizenItems(itemsStateThisMonth, itemsApplicables, history, moisListe, audit.magasin_code);
stuck.forEach(it => stuckKaizenItemsAll.push({
libelle, animateur: store.animateur, itemLabel: it.label, zoneNom: it.zoneNom, moisConsecutifs: it.moisConsecutifs,
}));
}
} catch (e) {
erreurs.push(`${audit.magasin_code}: ${String(e)}`);
}
}

// Magasins éligibles Kaizen sans aucune ligne kaizen_audits ce mois-ci (donc
// jamais commencés — à distinguer d'un audit commencé mais non clôturé, qui
// n'existe normalement plus à ce stade puisqu'on vient de tout clôturer).
const eligibleStores = stores.filter(s => s.concept && s.animateur);
const { results: auditesMois } = await env.DB.prepare(
`SELECT DISTINCT magasin_code FROM kaizen_audits WHERE mois = ?`
).bind(mois).all();
const startedCodes = new Set(auditesMois.map(r => r.magasin_code));
const nonFaits = eligibleStores.filter(s => !startedCodes.has(s.code));

const byAR = {};
clotures.forEach(c => { (byAR[c.animateur] ??= { clotures: [], nonFaits: [] }).clotures.push(c); });
nonFaits.forEach(s => { (byAR[s.animateur] ??= { clotures: [], nonFaits: [] }).nonFaits.push(s.libelle); });

function nonFaitsHtml(libelles, titre) {
if (!libelles.length) return '';
return `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:16px 0 6px;border-bottom:1px solid #CC1719;padding-bottom:3px">${escapeHtml(titre)}</h3><p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 16px">${libelles.map(escapeHtml).join(', ')}</p>`;
}

const filtreKz = await filtreMail('kaizen-reseau');
for (const [ar, { clotures: arClotures, nonFaits: arNonFaits }] of Object.entries(byAR)) {
const arEmail = getArEmail(stores, ar);
if (!arEmail || !filtreKz.arOk(arEmail)) continue;   // 27/12/2026 : case de la grille de Suivi Stats

try {
const table = arClotures.length ? htmlStatsTable(
['Magasin', 'Score du mois', 'Cumul annuel'],
arClotures.map(c => [c.libelle, `${c.score} / ${c.scoreMax}`, `${c.cumulAnnuel} / 400`])
) : `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 16px">Aucun audit clôturé ce mois-ci.</p>`;
const arStuckItems = stuckKaizenItemsAll.filter(it => normalizeName(it.animateur) === normalizeName(ar));
const arStuckItemsHtml = htmlStuckKaizenItemsSection(arStuckItems, 'de votre périmètre');
await zimbraSendMail(env, {
to: arEmail,
subject: `Kaizen — clôture ${moisLbl} — ${ar}`,
bodyHtml: wrapEmailBody(table + nonFaitsHtml(arNonFaits, `Aucun audit Kaizen ce mois-ci (${arNonFaits.length})`) + arStuckItemsHtml),
});
} catch (e) {
erreurs.push(`Envoi récap Kaizen échoué pour ${ar}: ${String(e)}`);
}
}

// 27/12/2026 : même récap pour les destinataires non animateurs (franchisés, directeurs pays, direction), sur leur périmètre seulement
for (const v of filtreKz.vues) {
try {
const dans = x => v.codes.has(String(x.code));
const vCl = clotures.filter(dans), vNon = nonFaits.filter(dans);
const libsV = new Set(stores.filter(dans).map(x => x.libelle));
const vStuck = stuckKaizenItemsAll.filter(it => libsV.has(it.libelle));
if (!vCl.length && !vNon.length && !vStuck.length) continue;
const tableV = vCl.length ? htmlStatsTable(['Magasin', 'Score du mois', 'Cumul annuel'], vCl.map(c => [c.libelle, `${c.score} / ${c.scoreMax}`, `${c.cumulAnnuel} / 400`]))
: `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 16px">Aucun audit clôturé ce mois-ci.</p>`;
await zimbraSendMail(env, { to: v.email, subject: `Kaizen — clôture ${moisLbl} — ${v.nom}`, bodyHtml: wrapEmailBody(tableV + nonFaitsHtml(vNon.map(x => x.libelle), `Aucun audit Kaizen ce mois-ci (${vNon.length})`) + htmlStuckKaizenItemsSection(vStuck, 'de votre périmètre')) });
} catch (e) { erreurs.push(`Envoi récap Kaizen échoué pour ${v.email}: ${String(e)}`); }
}

try {
const tableReseau = clotures.length ? htmlStatsTable(
['Magasin', 'Animateur', 'Score du mois', 'Cumul annuel'],
clotures.map(c => [c.libelle, c.animateur || '—', `${c.score} / ${c.scoreMax}`, `${c.cumulAnnuel} / 400`])
) : `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 16px">Aucun audit clôturé ce mois-ci.</p>`;
const nonFaitsLabels = nonFaits.map(s => `${s.libelle} (${s.animateur || '—'})`);
const stuckItemsHtmlReseau = htmlStuckKaizenItemsSection(stuckKaizenItemsAll, 'du réseau');
await envoyerReseau(env, filtreKz, {
subject: `Kaizen — clôture ${moisLbl} — réseau`,
bodyHtml: wrapEmailBody(tableReseau + nonFaitsHtml(nonFaitsLabels, `Magasins sans aucun audit Kaizen ce mois-ci (${nonFaits.length})`) + stuckItemsHtmlReseau),
});
} catch (e) {
erreurs.push(`Envoi récap Kaizen réseau échoué: ${String(e)}`);
}

if (erreurs.length) {
await zimbraSendMail(env, {
to: OLIVIER_EMAIL,
subject: `Kaizen — anomalies clôture ${moisLbl}`,
bodyText: erreurs.join('\n'),
}).catch(() => {});
}
}

// --- Kaizen : agrégations pour /store-health, bilan mensuel, bilan hebdo/com hebdo ---
// (ajouté 13/08/2026, intégration Kaizen aux autres outils)

// Carte {magasin_code: {scoreMois, closedMois, cumulAnnuel, dernierScoreCloture,
// dernierScoreMax, dernierMoisCloture}} pour l'année en cours + dernier mois clôturé
// (toutes années confondues, pour rester robuste au changement d'année civile).
// Utilisée par /store-health, et par le score de santé composite (sous-score kaizen).
async function getKaizenHealthMap(env) {
if (!env.DB) return {};
try {
const moisCourant = new Date().toISOString().slice(0, 7);
const anneeCourante = moisCourant.slice(0, 4);
const { results } = await env.DB.prepare(
`SELECT magasin_code, mois, score, score_max, closed FROM kaizen_audits WHERE mois LIKE ?`
).bind(anneeCourante + '-%').all();
const map = {};
for (const row of results) {
const m = (map[row.magasin_code] ??= { scoreMois: null, scoreMaxMois: null, closedMois: false, cumulAnnuel: 0, dernierScoreCloture: null, dernierScoreMax: null, dernierMoisCloture: null });
m.cumulAnnuel += (row.score || 0);
if (row.mois === moisCourant) {
m.scoreMois = row.score;
m.scoreMaxMois = row.score_max;
m.closedMois = !!row.closed;
}
}
for (const m of Object.values(map)) {
m.cumulAnnuel = Math.round(m.cumulAnnuel * 10) / 10;
}

// Dernier mois clôturé, tous historiques confondus (pas limité à l'année en
// cours, pour rester correct en janvier vis-à-vis de décembre précédent).
const { results: closedRows } = await env.DB.prepare(
`SELECT magasin_code, mois, score, score_max FROM kaizen_audits WHERE closed = 1 ORDER BY mois DESC`
).all();
const seen = new Set();
for (const row of closedRows) {
if (seen.has(row.magasin_code)) continue; // déjà trouvé plus récent pour ce magasin (tri DESC)
seen.add(row.magasin_code);
const m = (map[row.magasin_code] ??= { scoreMois: null, scoreMaxMois: null, closedMois: false, cumulAnnuel: null, dernierScoreCloture: null, dernierScoreMax: null, dernierMoisCloture: null });
m.dernierScoreCloture = row.score;
m.dernierScoreMax = row.score_max;
m.dernierMoisCloture = row.mois;
}

return map;
} catch (e) {
console.error('Erreur calcul Kaizen (store-health):', e);
return {};
}
}

// Carte {animateur: [{libelle, score, scoreMax, closed, audited}]} pour un mois donné.
// Utilisée par le bilan mensuel — ne considère que les magasins éligibles Kaizen
// (colonne `concept` renseignée dans magasins.csv, cf. rollout auto-limité).
async function getKaizenMonthByAR(env, mois) {
if (!env.DB) return {};
try {
const stores = await getMagasinsServerSide();
const eligibleStores = stores.filter(s => s.concept);
if (!eligibleStores.length) return {};
const { results: audits } = await env.DB.prepare(
`SELECT magasin_code, score, score_max, closed FROM kaizen_audits WHERE mois = ?`
).bind(mois).all();
const auditByCode = {};
audits.forEach(a => { auditByCode[a.magasin_code] = a; });

const byAR = {};
for (const store of eligibleStores) {
if (!store.animateur) continue;
const a = auditByCode[store.code];
(byAR[store.animateur] ??= []).push({
libelle: store.libelle,
score: a ? a.score : null,
scoreMax: a ? a.score_max : null,
closed: !!(a && a.closed),
audited: !!a,
});
}
return byAR;
} catch (e) {
console.error('Erreur calcul Kaizen (bilan mensuel):', e);
return {};
}
}

// Carte {animateur: [libellés]} des magasins éligibles Kaizen dont l'audit du
// mois EN COURS n'a pas encore été commencé. Utilisée pour le simple rappel
// dans le bilan hebdo / com hebdo (pas de synthèse IA, juste une liste factuelle
// injectée dans le texte source — même traitement que les magasins sans données
// «Pour être dans le vert»).
async function getKaizenNotStartedByAR(env) {
if (!env.DB) return {};
try {
const stores = await getMagasinsServerSide();
const eligibleStores = stores.filter(s => s.concept);
if (!eligibleStores.length) return {};
const moisCourant = new Date().toISOString().slice(0, 7);
const { results: audits } = await env.DB.prepare(
`SELECT magasin_code FROM kaizen_audits WHERE mois = ?`
).bind(moisCourant).all();
const startedCodes = new Set(audits.map(a => a.magasin_code));
const byAR = {};
for (const store of eligibleStores) {
if (startedCodes.has(store.code)) continue;
if (!store.animateur) continue;
(byAR[store.animateur] ??= []).push(store.libelle);
}
return byAR;
} catch (e) {
console.error('Erreur calcul Kaizen (rappel hebdo):', e);
return {};
}
}

// --- Notes Google (rating + nb d'avis), cache D1 rafraîchi par cron ---
async function getGoogleRatingsCursor(env) {
const row = await env.DB.prepare('SELECT next_offset FROM google_ratings_cursor WHERE id = 1').first();
return row ? row.next_offset : 0;
}

async function setGoogleRatingsCursor(env, offset) {
await env.DB.prepare(
`INSERT INTO google_ratings_cursor (id, next_offset) VALUES (1, ?)
ON CONFLICT(id) DO UPDATE SET next_offset = excluded.next_offset`
).bind(offset).run();
}

async function refreshGoogleRatings(env) {
if (!env.DB) { console.error('Refresh Google ratings : base D1 non liée au Worker'); return; }
if (!env.GOOGLE_PLACES_API_KEY) { console.error('Refresh Google ratings : secret GOOGLE_PLACES_API_KEY manquant'); return; }

const stores = await getMagasinsServerSide();
const withPlaceId = stores.filter(s => s.googlePlaceId).sort((a, b) => String(a.code).localeCompare(String(b.code)));
if (withPlaceId.length === 0) { console.log('Refresh Google ratings : aucun magasin avec Place ID'); return; }

const offset = await getGoogleRatingsCursor(env);
const batch = [];
for (let i = 0; i < GOOGLE_RATINGS_BATCH_SIZE && i < withPlaceId.length; i++) {
batch.push(withPlaceId[(offset + i) % withPlaceId.length]);
}

let ok = 0, ko = 0;
for (const s of batch) {
try {
const url = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(s.googlePlaceId)}&fields=rating,user_ratings_total&key=${env.GOOGLE_PLACES_API_KEY}`;
const resp = await fetch(url);
const data = await resp.json();
if (data.status === 'OK' && data.result) {
await env.DB.prepare(
`INSERT INTO google_ratings (magasin_code, rating, reviews_count, updated_at)
VALUES (?, ?, ?, ?)
ON CONFLICT(magasin_code) DO UPDATE SET rating = excluded.rating, reviews_count = excluded.reviews_count, updated_at = excluded.updated_at`
).bind(s.code, data.result.rating ?? null, data.result.user_ratings_total ?? null, new Date().toISOString()).run();
ok++;
} else {
console.error('Google Place Details échoué pour', s.code, s.libelle, '-', data.status);
ko++;
}
} catch (e) {
console.error('Erreur refresh rating pour', s.code, s.libelle, e);
ko++;
}
}

const newOffset = (offset + batch.length) % withPlaceId.length;
await setGoogleRatingsCursor(env, newOffset);

console.log(`Refresh Google ratings terminé : ${ok} OK, ${ko} échec(s) sur ${batch.length} magasins (lot ${offset}-${offset + batch.length - 1} sur ${withPlaceId.length})`);
}

function getArEmail(stores, arName) {
const target = normalizeName(arName);
const match = stores.find(s => normalizeName(s.animateur) === target && s.animateurEmail);
return match ? match.animateurEmail : null;
}

function normalizeName(s) {
return (s || '')
.normalize('NFD').replace(/[̀-ͯ]/g, '')
.toLowerCase()
.trim()
// Abréviations françaises courantes dans les noms de magasins ("St Gregoire"
// vs "Saint-Grégoire") — appliqué avant la normalisation finale pour que les
// deux s'écrivent de façon identique. \b = mot entier seulement, ne touche
// pas un "st"/"ste" qui serait une partie d'un autre mot.
.replace(/\bste\b/g, 'sainte')
.replace(/\bst\b/g, 'saint')
.replace(/[^a-z0-9]+/g, '.')
.replace(/^\.+|\.+$/g, '');
}

// Distance d'édition simple (insertion/suppression/substitution = coût 1),
// utilisée uniquement pour SUGGÉRER la correspondance magasins.csv la plus
// proche d'un nom "Pour être dans le vert" non reconnu — jamais pour décider
// automatiquement d'un rattachement (trop risqué), seulement pour aider
// Olivier à corriger plus vite.
function levenshteinDistance(a, b) {
const m = a.length, n = b.length;
if (m === 0) return n;
if (n === 0) return m;
let prev = Array.from({ length: n + 1 }, (_, j) => j);
for (let i = 1; i <= m; i++) {
const curr = [i];
for (let j = 1; j <= n; j++) {
const cost = a[i - 1] === b[j - 1] ? 0 : 1;
curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
}
prev = curr;
}
return prev[n];
}

// Pour un nom non reconnu, trouve le magasin de magasins.csv dont le libellé
// normalisé est le plus proche (distance d'édition la plus faible), avec un
// niveau de confiance indicatif. Renvoie null si aucun magasin n'est fourni.
function suggestClosestStore(unmatchedKey, stores) {
let best = null;
for (const s of stores) {
const key = normalizeName(s.libelle || '');
if (!key) continue;
const dist = levenshteinDistance(unmatchedKey, key);
if (!best || dist < best.dist) best = { store: s, dist };
}
if (!best) return null;
const longest = Math.max(unmatchedKey.length, normalizeName(best.store.libelle).length) || 1;
const ratio = best.dist / longest;
const confiance = ratio <= 0.15 ? 'forte' : ratio <= 0.35 ? 'moyenne' : 'faible';
return { libelle: best.store.libelle, code: best.store.code, distance: best.dist, confiance };
}

async function hmacSign(payloadStr) {
if (!AR_SESSION_SECRET) throw new Error('Secret AR_SESSION_KEY absent du Worker');
const enc = new TextEncoder();
const key = await crypto.subtle.importKey('raw', enc.encode(AR_SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payloadStr));
return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// 03/10 (sécurité) : Olivier était reconnu par « le login contient baroukh »,
// ce qui donnait aussi l'accès complet (ALL) à Vanessa Baroukh. Désormais :
// identifiant exact uniquement (olivier.baroukh, avec ou sans domaine).
const OLIVIER_LOGIN = 'olivier.baroukh';
function estLoginOlivier(zimbraUser) {
const u = String(zimbraUser || '').trim().toLowerCase();
const local = u.split('@')[0];
if (normalizeName(local) !== normalizeName(OLIVIER_LOGIN)) return false;
return !u.includes('@') || u === OLIVIER_EMAIL;
}
// Version des jetons : les jetons « ALL » (AR) et les jetons d'accueil donnant
// accès à Formation / Direction émis avant ce correctif sont refusés (une
// reconnexion suffit) — ils ont pu être délivrés à tort.
const SESSION_TOKEN_VERSION = 2;

// ---------- IDdigital : écrans de diffusion des succursales (05/11/2026) ----------
// Clé API dans le secret Cloudflare IDDIGITAL_API_KEY (jamais dans le code). Le jeton obtenu avec POST /v1.0/login
// est gardé en mémoire 30 min. L'adresse exacte de l'API et le format de connexion ne figurant pas dans le manuel,
// la première connexion essaie les variantes plausibles et retient celle qui répond.
const IDD_BASES = ['https://iddigital.accessfrance.eu/api', 'https://iddigital.accessfrance.eu', 'https://api.iddigital.accessfrance.eu'];
let _idd = { base: null, variante: null, token: null, at: 0 };
function iddChercherJeton(o, prof = 0) {
if (!o || prof > 4) return null;
if (typeof o === 'string') return null;
for (const k of Object.keys(o)) { const v = o[k]; if (typeof v === 'string' && /token|jwt/i.test(k) && v.length > 10) return v; }
for (const k of Object.keys(o)) { const t = typeof o[k] === 'object' ? iddChercherJeton(o[k], prof + 1) : null; if (t) return t; }
return null;
}
async function iddConnexion(env, forcer) {
if (!env.IDDIGITAL_API_KEY) throw new Error('Secret IDDIGITAL_API_KEY absent de zimbra-relay');
if (!forcer && _idd.token && Date.now() - _idd.at < 30 * 60000) return _idd;
const k = env.IDDIGITAL_API_KEY, essais = [];
const variantes = [
['json apiKey', () => ({ headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ apiKey: k }) })],
['json api_key', () => ({ headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ api_key: k }) })],
['json key', () => ({ headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ key: k }) })],
['en-tête X-API-KEY', () => ({ headers: { 'X-API-KEY': k, Accept: 'application/json' } })],
['formulaire apiKey', () => { const f = new FormData(); f.append('apiKey', k); return { headers: { Accept: 'application/json' }, body: f }; }],
];
const bases = _idd.base ? [_idd.base].concat(IDD_BASES.filter(b => b !== _idd.base)) : IDD_BASES;
for (const base of bases) for (const [nom, fab] of variantes) {
try {
const r = await fetch(base + '/v1.0/login', { method: 'POST', ...fab() });
const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch (e) {}
const jeton = j ? iddChercherJeton(j) : null;
essais.push(`${base} · ${nom} → ${r.status}`);
if (r.ok && jeton) { _idd = { base, variante: nom, token: jeton, at: Date.now() }; return _idd; }
} catch (e) { essais.push(`${base} · ${nom} → ${String(e && e.message || e).slice(0, 60)}`); }
}
const err = new Error('Connexion IDdigital impossible'); err.essais = essais; throw err;
}
// Envoi d'un PDF vers l'écran d'un magasin (code Suivi Stats) dans une catégorie IDdigital
const IDD_TYPES = ['stats-tracking', 'month-stats', 'bilan-ar', 'task-sheet', 'game-rules'];
// Bilan AR : le bilan de passage va dans la section « Animateur Réseau » (consigne d'Olivier, 05/11/2026)
async function iddSectionAnimateur(c) {
const r = await fetch(`${c.base}/${encodeURIComponent(c.token)}/v1.0/bilan-ar/sections`, { headers: { Accept: 'application/json' } });
const j = await r.json().catch(() => null);
const liste = Array.isArray(j) ? j : (j && (j.sections || j.data || j.result)) || [];
const s = (Array.isArray(liste) ? liste : []).find(x => /animateur/i.test(JSON.stringify(x)));
return s ? (s.id ?? s.sectionId ?? s.ID ?? null) : null;
}
async function iddEnvoyer(env, type, code, pdfB64, nomFichier) {
if (!IDD_TYPES.includes(type)) throw new Error('Catégorie non prise en charge : ' + type);
const c = await iddConnexion(env);
if (!_idd.mags || Date.now() - (_idd.magsAt || 0) > 30 * 60000) { const m = await iddMagasins(env); _idd.mags = m.magasins; _idd.magsAt = Date.now(); }
const cible = String(code).replace(/^0+(?=\d)/, '');
const s = (_idd.mags || []).find(x => String(x.code ?? x.storeCode ?? x.codeSite ?? '').replace(/^0+(?=\d)/, '') === cible);
if (!s) return { ok: false, code: cible, erreur: 'magasin sans écran IDdigital' };
const id = s.id ?? s.storeId;
const octets = Uint8Array.from(atob(String(pdfB64 || '')), x => x.charCodeAt(0));
if (!octets.length) throw new Error('PDF vide');
if (octets.length > 25 * 1024 * 1024) throw new Error('PDF de plus de 25 Mo');
const champs = { storeIds: [id] };
// Bilan AR : champ fileSectionId = id (et non l'ordre d'affichage) de la section « Animateur Réseau », lu dans
// GET bilan-ar/sections ; 1 par défaut (constaté le 05/11). Fiche de tâches : accessType = 1 (fichier 1).
if (type === 'bilan-ar') { let sec = null; try { sec = await iddSectionAnimateur(c); } catch (e) {} champs.fileSectionId = sec != null ? +sec : 1; }
if (type === 'task-sheet') champs.accessType = 1;
const envoi = async jeton => { const f = new FormData(); f.append('form', JSON.stringify(champs));
f.append('file', new Blob([octets], { type: 'application/pdf' }), nomFichier || (type + '-' + cible + '.pdf'));
return fetch(`${c.base}/${encodeURIComponent(jeton)}/v1.0/${type}`, { method: 'POST', headers: { Accept: 'application/json' }, body: f }); };
let r = await envoi(c.token);
if (r.status === 401) { const c2 = await iddConnexion(env, true); r = await envoi(c2.token); } // jeton expiré : on se reconnecte une fois
const j = await r.json().catch(() => null);
return { ok: r.status === 201 || (r.ok && j && j.result === true), statut: r.status, code: cible, idIddigital: id, reponse: j && j.result !== undefined ? j.result : (j && (j.message || j.error)) || null };
}
async function iddMagasins(env) {
const c = await iddConnexion(env);
const r = await fetch(`${c.base}/${encodeURIComponent(c.token)}/v1.0/getStore`, { headers: { Accept: 'application/json' } });
const j = await r.json().catch(() => null);
if (!r.ok) throw new Error('getStore : HTTP ' + r.status);
const liste = Array.isArray(j) ? j : (j && (j.stores || j.data || j.result || j.magasins)) || [];
return { base: c.base, variante: c.variante, magasins: Array.isArray(liste) ? liste : [], brut: Array.isArray(liste) ? null : j };
}

// ---------- Rappel de fin de mois aux AR (26/11/2026) ----------
// Le 25 à 9 h (heure de Paris) : chaque AR des SUCCURSALES FRANCE reçoit, pour ses magasins, ce qu'il reste à faire
// avant la clôture du mois : collaborateurs pas encore vus en entretien et audit Kaizen non commencé / non terminé.
// Copie réseau à Olivier. test = true : un seul mail à Olivier avec toutes les sections, rien n'est envoyé aux AR.
async function rappelFinDeMoisAR(env, test) {
_suiviBinding = env.SUIVI || null; _suiviEnvDB = env.DB || null;
const mois = parisTodayIso().slice(0, 7), [an, mo] = mois.split('-').map(Number);
const MOISL = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const fin = new Date(Date.UTC(an, mo, 0)).getUTCDate(), libMois = `${MOISL[mo - 1]} ${an}`;
const stores = (await getMagasinsServerSide()).filter(x => x.statut !== 'franchise' && (!x.pays || x.pays === 'FRANCE') && x.animateur && x.animateurEmail);
const map = await getEntretiensLancementsMap(env, mois);
const { results: aud } = await env.DB.prepare('SELECT magasin_code, score, score_max FROM kaizen_audits WHERE mois = ?').bind(mois).all();
const kz = {}; (aud || []).forEach(r => kz[String(r.magasin_code)] = r);
const parAr = {};
for (const st of stores) {
const e = map[st.code] || {}, k = kz[st.code];
const restant = e.nbEligibles ? Math.max(0, e.nbEligibles - (e.nbVus || 0)) : 0;
const kaizen = !st.concept ? null : !k ? 'pas commencé' : (k.score_max && k.score < k.score_max ? `en cours (${k.score} / ${k.score_max})` : null);
if (!restant && !kaizen) { (parAr[st.animateurEmail.toLowerCase()] ??= { nom: st.animateur, lignes: [], ok: 0 }).ok++; continue; }
(parAr[st.animateurEmail.toLowerCase()] ??= { nom: st.animateur, lignes: [], ok: 0 }).lignes.push([
`${st.libelle} (${st.code})`,
e.nbEligibles ? (restant ? `${restant} restant(s) sur ${e.nbEligibles}${(e.nonVus || []).length ? ' — pas encore vus : ' + e.nonVus.join(', ') : ''}` : '✓ à jour') : '—',
kaizen || '✓',
]);
}
const section = (a, avecNom) => {
const tete = avecNom ? `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:18px 0 4px">${escapeHtml(a.nom)}</h3>` : '';
if (!a.lignes.length) return tete + `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;margin:0 0 12px">✓ Tous tes magasins sont à jour (${a.ok}).</p>`;
return tete + htmlStatsTable(['Magasin', 'Entretiens individuels', 'Kaizen'], a.lignes) + (a.ok ? `<p style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#666;margin:-12px 0 12px">${a.ok} autre(s) magasin(s) à jour.</p>` : '');
};
const intro = nom => `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px">Bonjour ${escapeHtml(nom || '')},</p><p style="font-family:Arial,Helvetica,sans-serif;font-size:13px">Il reste ${fin - +parisTodayIso().slice(8, 10) + 1} jour(s) avant la clôture de <b>${libMois}</b> (le 1er à 9 h, les audits Kaizen sont clôturés et les entretiens du mois sont comptés). Voici ce qu'il reste à faire dans tes magasins :</p>`;
const pied = `<p style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#666">Entretiens : un par collaborateur (hors manager et absences longue durée), tous types sauf Écoute &amp; Feedback, choisis dans la liste de Suivi magasin. Kaizen : audit du mois à terminer dans l'appli Kaizen.</p>`;
const ars = Object.values(parAr).sort((a, b) => a.nom.localeCompare(b.nom, 'fr'));
let n = 0;
if (test) {
await zimbraSendMail(env, { to: OLIVIER_EMAIL, subject: `TEST – Fin de ${libMois} : ce qu'il reste à faire (rappel du 25 aux AR)`, bodyHtml: wrapEmailBody(`<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px"><b>Test :</b> voici ce que chaque AR recevrait aujourd'hui (rien ne leur a été envoyé).</p>` + ars.map(a => section(a, true)).join('') + pied) });
return { ok: true, detail: `Test envoyé à ${OLIVIER_EMAIL} (${ars.length} AR, ${ars.reduce((x, a) => x + a.lignes.length, 0)} magasin(s) avec quelque chose à faire)` };
}
const filtre = await filtreMail('fin-de-mois');
for (const [email, a] of Object.entries(parAr)) {
if (!filtre.arOk(email)) continue;
try { await zimbraSendMail(env, { to: email, subject: `Fin de ${libMois} : ce qu'il reste à faire dans tes magasins`, bodyHtml: wrapEmailBody(intro(a.nom) + section(a, false) + pied) }); n++; }
catch (e) { console.error('Rappel du 25 échoué pour', email, e); }
}
await envoyerReseau(env, filtre, { subject: `Fin de ${libMois} : rappel envoyé à ${n} AR (copie réseau)`, bodyHtml: wrapEmailBody(ars.map(a => section(a, true)).join('') + pied) });
return { ok: true, detail: `Rappel envoyé à ${n} AR` };
}

// ---------- Rappel mensuel aux AR : critères manuels Managers Leaders / Magasins d'Excellence (05/11/2026) ----------
// Le 1er de chaque mois, chaque animateur reçoit la liste de ses succursales et le lien vers l'écran de saisie de Suivi Stats.
async function envoyerRappelMlme(env) {
_suiviBinding = env.SUIVI || null; _suiviEnvDB = env.DB || null;
const filtre = await filtreMail('rappel-mlme');
const stores = (await getMagasinsServerSide()).filter(s => s.statut !== 'franchise' && s.animateurEmail);
const parAr = {};
stores.forEach(s => { (parAr[s.animateurEmail.toLowerCase()] = parAr[s.animateurEmail.toLowerCase()] || { nom: s.animateur, mags: [] }).mags.push(s); });
const lien = 'https://olibaroukh.github.io/suivi-stats/#mlme';
const mois = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'][new Date().getMonth()];
let n = 0;
for (const [email, a] of Object.entries(parAr)) {
if (!filtre.arOk(email)) continue;
const liste = a.mags.map(s => `<li>${s.libelle} (${s.code})</li>`).join('');
await zimbraSendMail(env, { to: email, subject: `Managers Leaders et Magasins d’Excellence – saisie de ${mois}`,
bodyHtml: `<p>Bonjour ${a.nom || ''},</p><p>Merci de mettre à jour, pour chacune de tes succursales, les critères à saisir des <b>Managers Leaders et Magasins d’Excellence</b> (formation, retour terrain, planning, retours, dress code, vocabulaire, savoir-être) :</p><ul>${liste}</ul><p><a href="${lien}">Ouvrir l’écran de saisie dans Suivi Stats</a> (connexion avec ton compte Zimbra).</p><p>Les autres critères se calculent automatiquement.</p><p>Olivier</p>` });
n++;
}
console.log('Rappel MLME envoyé à', n, 'animateur(s)');
}

// ---------- Accès magasin par code PIN (05/11/2026) ----------
// Un code à 6 chiffres par magasin, envoyé par mail sur la boîte du magasin, saisi une fois par poste dans les applis
// utilisées en magasin (PEDLV, Suivi magasin, Kaizen). Le code n'est jamais stocké en clair (empreinte SHA-256 salée).
// Régénérer un code invalide les sessions des postes déjà connectés (numéro de version).
const MAGASIN_SESSION_TTL_MS = 400 * 24 * 3600 * 1000;
async function pinTable(env) {
await env.DB.prepare('CREATE TABLE IF NOT EXISTS magasin_pins (code TEXT PRIMARY KEY, pin_hash TEXT, version INTEGER, cree_le TEXT, envoye_a TEXT, echecs INTEGER DEFAULT 0, bloque_jusqua TEXT)').run();
// Suivi des postes enregistrés (05/11) : dernière connexion et nombre de connexions depuis le code en vigueur
for (const col of ['derniere_connexion TEXT', 'nb_connexions INTEGER DEFAULT 0']) { try { await env.DB.prepare('ALTER TABLE magasin_pins ADD COLUMN ' + col).run(); } catch (e) {} }
}
async function empreintePin(code, pin) {
const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode((AR_SESSION_SECRET || '') + '|' + code + '|' + pin));
return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function createMagasinSession(code, version) {
const payload = JSON.stringify({ t: 'mag', mag: String(code), pv: version, exp: Date.now() + MAGASIN_SESSION_TTL_MS });
const b64 = btoa(unescape(encodeURIComponent(payload)));
return b64 + '.' + await hmacSign(b64);
}
// Renvoie le code magasin si la session est valide (signature, expiration, code PIN toujours en vigueur), sinon null
async function verifyMagasinSession(env, token) {
if (!AR_SESSION_SECRET || !token || !String(token).includes('.')) return null;
const [b64, sig] = String(token).split('.');
if (sig !== await hmacSign(b64)) return null;
let p; try { p = JSON.parse(decodeURIComponent(escape(atob(b64)))); } catch (e) { return null; }
if (!p || p.t !== 'mag' || !p.mag || !(p.exp > Date.now())) return null;
try { await pinTable(env); const r = await env.DB.prepare('SELECT version FROM magasin_pins WHERE code = ?').bind(p.mag).first(); if (!r || r.version !== p.pv) return null; } catch (e) { return null; }
return p.mag;
}
async function genererPinsMagasins(env, codes, envoyer) {
await pinTable(env);
const stores = await getMagasinsServerSide();
const out = [];
for (const code of codes || []) {
const s = stores.find(x => x.code === String(code));
if (!s) { out.push({ code, ok: false, erreur: 'magasin inconnu' }); continue; }
const pin = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
const prec = await env.DB.prepare('SELECT version FROM magasin_pins WHERE code = ?').bind(s.code).first();
const version = ((prec && prec.version) || 0) + 1, maintenant = new Date().toISOString();
let envoye = null, erreur = null;
if (envoyer) {
if (!s.email) erreur = 'pas d’e-mail magasin dans le référentiel';
else {
try {
await zimbraSendMail(env, { to: s.email, subject: `Code d’accès des applis magasin – ${s.libelle}`,
bodyText: `Bonjour,\n\nVoici le code d’accès du magasin ${s.libelle} (code ${s.code}) pour les applis utilisées en magasin : Pour être dans le vert, Suivi magasin et Kaizen.\n\nCode PIN : ${pin}\n\nIl se saisit une seule fois sur chaque poste ou tablette du magasin, avec le code magasin ${s.code}. Ne le communiquez pas en dehors de l’équipe du magasin.\n\nOlivier`,
bodyHtml: `<p>Bonjour,</p><p>Voici le code d’accès du magasin <b>${s.libelle}</b> (code ${s.code}) pour les applis utilisées en magasin : <b>Pour être dans le vert</b>, <b>Suivi magasin</b> et <b>Kaizen</b>.</p><p style="font-size:22px;letter-spacing:4px"><b>${pin}</b></p><p>Il se saisit <b>une seule fois</b> sur chaque poste ou tablette du magasin, avec le code magasin <b>${s.code}</b>. Ne le communiquez pas en dehors de l’équipe du magasin.</p><p>Olivier</p>` });
envoye = s.email;
} catch (e) { erreur = 'envoi du mail : ' + String(e && e.message || e); }
}
}
await env.DB.prepare('INSERT INTO magasin_pins (code, pin_hash, version, cree_le, envoye_a, echecs, bloque_jusqua) VALUES (?, ?, ?, ?, ?, 0, NULL) ON CONFLICT(code) DO UPDATE SET pin_hash = excluded.pin_hash, version = excluded.version, cree_le = excluded.cree_le, envoye_a = excluded.envoye_a, echecs = 0, bloque_jusqua = NULL, derniere_connexion = NULL, nb_connexions = 0')
.bind(s.code, await empreintePin(s.code, pin), version, maintenant, envoye).run();
// Le code n'est renvoyé (une seule fois, à l'administrateur) que s'il n'a pas pu partir par mail
out.push({ code: s.code, libelle: s.libelle, ok: true, envoye, erreur, pin: envoye ? null : pin });
}
return out;
}

// Poste d'animateur réseau / Siège (05/11/2026) : après une connexion Zimbra personnelle, le poste reçoit une session
// longue (90 jours) au nom de l'animateur (ALL pour Olivier) ; plus de demande de code PIN magasin sur ce poste.
const ANIMATEUR_SESSION_TTL_MS = 90 * 24 * 3600 * 1000;
async function createAnimateurSession(ar) {
const payload = JSON.stringify({ t: 'anim', ar, exp: Date.now() + ANIMATEUR_SESSION_TTL_MS, v: SESSION_TOKEN_VERSION });
const b64 = btoa(unescape(encodeURIComponent(payload)));
return b64 + '.' + await hmacSign(b64);
}
// Renvoie le nom de l'animateur (ou 'ALL') si la session de poste est valide, sinon null
async function verifyAnimateurSession(token) {
if (!AR_SESSION_SECRET || !token || !String(token).includes('.')) return null;
const [b64, sig] = String(token).split('.');
if (sig !== await hmacSign(b64)) return null;
let p; try { p = JSON.parse(decodeURIComponent(escape(atob(b64)))); } catch (e) { return null; }
if (!p || p.t !== 'anim' || !p.ar || !(p.exp > Date.now()) || p.v !== SESSION_TOKEN_VERSION) return null;
return p.ar;
}

async function createArSession(ar) {
const payload = JSON.stringify({ ar, exp: Date.now() + AR_SESSION_TTL_MS, v: SESSION_TOKEN_VERSION });
const b64 = btoa(unescape(encodeURIComponent(payload)));
const sig = await hmacSign(b64);
return b64 + '.' + sig;
}

async function verifyArSession(token) {
if (!AR_SESSION_SECRET) return null;
if (!token || !token.includes('.')) return null;
const [b64, sig] = token.split('.');
const expectedSig = await hmacSign(b64);
if (sig !== expectedSig) return null;
let payload;
try { payload = JSON.parse(decodeURIComponent(escape(atob(b64)))); } catch(e) { return null; }
if (!payload || !payload.ar || !payload.exp || payload.exp < Date.now()) return null;
if (payload.ar === 'ALL' && !(payload.v >= SESSION_TOKEN_VERSION)) return null;
return payload.ar;
}

// Sessions Accompagnement Manager : même principe que hmacSign/createArSession/
// verifyArSession ci-dessus, mais avec sa propre clé (ACCOMP_SESSION_SECRET) et
// un payload {email, nom, exp} plutôt que {ar, exp} — domaine différent (itinérants,
// pas animateurs réseau), pas de raison de partager la clé de signature.
async function accompHmacSign(payloadStr) {
if (!ACCOMP_SESSION_SECRET) throw new Error('Secret ACCOMP_SESSION_KEY absent du Worker');
const enc = new TextEncoder();
const key = await crypto.subtle.importKey('raw', enc.encode(ACCOMP_SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payloadStr));
return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function createAccompSession(email, nom) {
const payload = JSON.stringify({ email, nom, exp: Date.now() + ACCOMP_SESSION_TTL_MS });
const b64 = btoa(unescape(encodeURIComponent(payload)));
const sig = await accompHmacSign(b64);
return b64 + '.' + sig;
}

async function verifyAccompSession(token) {
if (!ACCOMP_SESSION_SECRET) return null;
if (!token || !token.includes('.')) return null;
const [b64, sig] = token.split('.');
const expectedSig = await accompHmacSign(b64);
if (sig !== expectedSig) return null;
let payload;
try { payload = JSON.parse(decodeURIComponent(escape(atob(b64)))); } catch(e) { return null; }
if (!payload || !payload.email || !payload.exp || payload.exp < Date.now()) return null;
return payload;
}

async function requireAccompSession(request, corsHeaders) {
const token = request.headers.get('X-Accomp-Session');
const session = await verifyAccompSession(token);
if (!session) return { session: null, error: jsonError('Session invalide ou expirée', 401, corsHeaders) };
return { session, error: null };
}

function jsonError(msg, status, corsHeaders) {
return new Response(JSON.stringify({ error: msg }), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}

// ── Page d'accueil (02/10) — bilan-passage/accueil ─────────────────────────
// Lanceur unique des applis du réseau, en 4 sections : tous / animateurs /
// formation / olivier. Le registre des applis (nom, lien, section, icône,
// fiche explicative) vit en D1 (accueil_apps) et se gère depuis import.html.
// Les droits par section sont calculés côté serveur au login, jamais par la
// page : les liens d'une section non autorisée ne quittent jamais le Worker.
// Tables créées et pré-remplies automatiquement au premier appel (aucune
// requête à coller dans la console D1).
// 06/10 : 'direction' (Direction réseau, accès nominatifs) et 'olivier'
// (réservée à Olivier, jamais ouvrable à quelqu'un d'autre).
const ACCUEIL_SECTIONS = ['tous', 'animateurs', 'formation', 'direction', 'olivier'];
const ACCUEIL_SECTIONS_NOMINATIVES = ['animateurs', 'formation', 'direction'];
const ACCUEIL_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 j : la session ne donne accès qu'à la liste des liens
const ACCUEIL_ICONE_MAX = 400000; // caractères (data URL ~300 Ko)
let _accueilTablesOk = false;

const ACCUEIL_APPS_INITIALES = [
{ nom: 'Pour être dans le vert', url: 'https://olibaroukh.github.io/pour-etre-dans-le-vert/pour_etre_dans_le_vert.html', section: 'tous', ordre: 1,
description: "Synthèse de performance du magasin à partir des exports mensuels : indicateurs au vert ou au rouge, actions prioritaires, podium.",
usage: "Charger les fichiers exportés (positionnement, stats optique et audio), vérifier le nom du magasin, générer puis envoyer le rapport.",
frequence: "Deux fois par semaine." },
{ nom: 'Kaizen', url: 'https://olibaroukh.github.io/kaizen/', section: 'tous', ordre: 2,
description: "Audit mensuel du magasin : une centaine de points de contrôle répartis par zone, 50 points maximum, photos de preuve.",
usage: "Chercher le magasin, ouvrir chaque zone et cocher les points conformes. L'audit peut se faire en plusieurs fois dans le mois.",
frequence: "Une fois par mois. Clôture automatique le 1er du mois suivant." },
{ nom: 'Suivi Managers', url: 'https://olibaroukh.github.io/suivi-managers/', section: 'tous', ordre: 3,
description: "Trames d'entretien individuel (Écoute & Feedback, Pilotage, Valorisation, Remotivation, Recadrage) et lancement de journée.",
usage: "Choisir le magasin puis la trame, remplir, faire signer et envoyer : le magasin reçoit le mail et le PDF. Les objectifs datés sont rappelés au prochain passage.",
frequence: "Lancement de journée : chaque jour d'ouverture. Entretiens : au moins un par collaborateur et par mois." },
{ nom: 'Bilan de Passage', url: 'https://olibaroukh.github.io/bilan-passage/', section: 'animateurs', ordre: 1,
description: "Compte-rendu de visite magasin : humeur, chiffres, effectif, actions à suivre. Onglets Analyse et Tournée pour l'historique et le score de santé.",
usage: "Sélectionner l'animateur et le magasin, remplir le bilan pendant la visite et l'envoyer (mail et PDF au magasin).",
frequence: "À chaque visite, au moins toutes les 4 semaines par magasin." },
{ nom: 'Évaluation Équipe', url: 'https://olibaroukh.github.io/evaluation-equipe/', section: 'animateurs', ordre: 2,
description: "Évaluation des collaborateurs du magasin, tâche par tâche. Alimente la dimension Équipe du score de santé.",
usage: "Choisir le magasin, évaluer chaque collaborateur et enregistrer. Peut être jointe automatiquement au mail du bilan de passage.",
frequence: "Lors des visites, dès que le niveau d'un collaborateur évolue." },
{ nom: 'Observations Terrain', url: 'https://olibaroukh.github.io/observations-terrain/observations_terrain.html', section: 'animateurs', ordre: 3,
description: "Notes prises au fil de l'eau sur les magasins (et infos générales), reprises dans la com hebdo du dimanche.",
usage: "Choisir le magasin, saisir ou dicter l'observation. « Terminer la journée » envoie un récapitulatif par magasin.",
frequence: "Au fil de l'eau, clôture en fin de journée." },
{ nom: 'Dashboard', url: 'https://olibaroukh.github.io/bilan-passage/dashboard.html', section: 'animateurs', ordre: 4,
description: "Vue d'ensemble de votre périmètre : score de santé, alertes, fiche de chaque magasin avec accès direct aux applis.",
usage: "Se connecter avec son identifiant Zimbra, repérer les magasins en alerte, ouvrir leur fiche.",
frequence: "En début de semaine et avant chaque tournée." },
{ nom: 'Accompagnement Manager', url: 'https://olibaroukh.github.io/accompagnement-manager/', section: 'formation', ordre: 1,
description: "Compte-rendu de visite d'accompagnement d'un manager : équipe présente, collaborateurs, suivi qualité, SWOT, plan d'actions.",
usage: "Sur tablette pendant la visite, remplir étape par étape puis envoyer au manager et à son animateur.",
frequence: "À chaque visite d'accompagnement." },
{ nom: 'Imports', url: 'https://olibaroukh.github.io/bilan-passage/import.html', section: 'olivier', ordre: 1,
description: "Import mensuel RH (effectif et absences), fermetures réseau, gestion de la page d'accueil.",
usage: "Déposer les deux fichiers RH du mois écoulé, saisir les fermetures réseau, ajouter ou modifier les applis de l'accueil.",
frequence: "Le 1er de chaque mois (rappel par mail)." },
{ nom: 'Tour de France', url: 'https://olibaroukh.github.io/tour-de-france/', section: 'olivier', ordre: 2,
description: "Planning de la tournée des magasins du réseau : étapes, déplacements, hébergements.",
usage: "Consulter l'étape à venir et ajuster le planning au fil des passages.",
frequence: "Avant chaque déplacement." },
];

async function ensureAccueilTables(env) {
if (_accueilTablesOk) return;
await env.DB.prepare(`CREATE TABLE IF NOT EXISTS accueil_apps (id INTEGER PRIMARY KEY AUTOINCREMENT, nom TEXT NOT NULL, url TEXT NOT NULL, section TEXT NOT NULL, icone TEXT, description TEXT, usage TEXT, frequence TEXT, ordre INTEGER DEFAULT 0, actif INTEGER DEFAULT 1, updated_at TEXT)`).run();
await env.DB.prepare(`CREATE TABLE IF NOT EXISTS accueil_acces (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL, section TEXT NOT NULL, created_at TEXT, UNIQUE(email, section))`).run();
await env.DB.prepare(`CREATE TABLE IF NOT EXISTS accueil_meta (key TEXT PRIMARY KEY, value TEXT)`).run();
const seeded = await env.DB.prepare(`SELECT value FROM accueil_meta WHERE key = 'seeded'`).first();
if (!seeded) {
const now = new Date().toISOString();
const stmts = ACCUEIL_APPS_INITIALES.map(a => env.DB.prepare(
`INSERT INTO accueil_apps (nom, url, section, icone, description, usage, frequence, ordre, actif, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 1, ?)`
).bind(a.nom, a.url, a.section, a.description, a.usage, a.frequence, a.ordre, now));
stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO accueil_acces (email, section, created_at) VALUES (?, 'formation', ?)`).bind('emilie.nahon@optical-center.com', now));
stmts.push(env.DB.prepare(`INSERT OR REPLACE INTO accueil_meta (key, value) VALUES ('seeded', ?)`).bind(now));
await env.DB.batch(stmts);
}
// 06/10 : les accès nominatifs « Direction » étaient enregistrés sous
// 'olivier' ; ils passent sur la nouvelle section 'direction'.
await env.DB.prepare(`UPDATE OR IGNORE accueil_acces SET section = 'direction' WHERE section = 'olivier'`).run();
await env.DB.prepare(`DELETE FROM accueil_acces WHERE section = 'olivier'`).run();
_accueilTablesOk = true;
}

async function createAccueilSession(email, nom, sections) {
const payload = JSON.stringify({ kind: 'accueil', email, nom, sections, exp: Date.now() + ACCUEIL_SESSION_TTL_MS, v: SESSION_TOKEN_VERSION });
const b64 = btoa(unescape(encodeURIComponent(payload)));
const sig = await hmacSign(b64);
return b64 + '.' + sig;
}

// Pas de champ `ar` dans le payload : un jeton d'accueil n'est donc jamais
// accepté par verifyArSession (routes Analyse, Dashboard, imports…).
async function verifyAccueilSession(token) {
if (!AR_SESSION_SECRET) return null;
if (!token || !token.includes('.')) return null;
const [b64, sig] = token.split('.');
const expectedSig = await hmacSign(b64);
if (sig !== expectedSig) return null;
let payload;
try { payload = JSON.parse(decodeURIComponent(escape(atob(b64)))); } catch(e) { return null; }
if (!payload || payload.kind !== 'accueil' || !payload.exp || payload.exp < Date.now() || !Array.isArray(payload.sections)) return null;
// Anciens jetons (avant le 03/10) ouvrant Formation ou Direction : refusés, reconnexion demandée.
if (!(payload.v >= SESSION_TOKEN_VERSION) && payload.sections.some(x => x === 'formation' || x === 'olivier')) return null;
// 06/10 : la section 'olivier' n'appartient qu'à Olivier (un jeton émis à
// quelqu'un d'autre la perd), et Olivier voit toujours toutes les sections,
// y compris celles ajoutées après l'émission de son jeton.
if (estLoginOlivier(payload.email)) payload.sections = ACCUEIL_SECTIONS.slice();
else payload.sections = payload.sections.filter(x => x !== 'olivier' && ACCUEIL_SECTIONS.includes(x));
return payload;
}

// Admin de l'accueil : Olivier, via sa session d'accueil (section "olivier")
// ou via la session /ar-login déjà utilisée par import.html (ar === 'ALL').
async function isAccueilAdmin(request) {
const ar = await verifyArSession(request.headers.get('X-AR-Session'));
if (ar === 'ALL') return true;
const acc = await verifyAccueilSession(request.headers.get('X-Accueil-Session'));
return !!(acc && acc.sections.includes('olivier'));
}

function accueilAppRow(r) {
return { id: r.id, nom: r.nom, url: r.url, section: r.section, icone: r.icone || '', description: r.description || '', usage: r.usage || '', frequence: r.frequence || '', ordre: r.ordre || 0, actif: r.actif ? 1 : 0 };
}

function bilanMagasinLabel(b) {
return b.magasin?.libelle || b.magasin_libelle || '?';
}

function bilanMagasinCode(b) {
return b.magasin?.code || b.magasin_code || '?';
}

function avgOf(list, field) {
const vals = list.map(b => b[field]).filter(v => v !== undefined && v !== null && v !== '' && !isNaN(Number(v)));
return vals.length ? (vals.reduce((a, v) => a + Number(v), 0) / vals.length) : null;
}

// obsMagasinsByAR (optionnel, 26/08) : {ar: Set(codes magasin observés cette
// semaine)}, issu de obsMagasinsCodesByAR(). "Magasins visités" devient
// l'union bilans + observations (un magasin observé sans bilan compte comme
// visité) ; "Bilans" reste strictement le nombre de vrais bilans de passage,
// une observation n'est jamais comptée comme un bilan.
function computeArStats(byAR, obsMagasinsByAR) {
return Object.entries(byAR).map(([ar, list]) => {
const magasinsBilan = new Set(list.map(bilanMagasinCode));
const magasinsObs = (obsMagasinsByAR && obsMagasinsByAR[ar]) || new Set();
const magasinsTotal = new Set([...magasinsBilan, ...magasinsObs]);
return { label: ar, nbBilans: list.length, nbMagasins: magasinsTotal.size, avgHumeur: avgOf(list, 'humeur'), avgDuree: avgOf(list, 'duree') };
});
}

function computeFullStoreStats(arStores, bilansList, obsLastDateMap) {
const bilansByStore = {};
bilansList.forEach(b => {
const key = normalizeName(bilanMagasinLabel(b));
if (!bilansByStore[key]) bilansByStore[key] = [];
bilansByStore[key].push(b);
});
const obsMap = obsLastDateMap || {};
return arStores.map(s => {
const key = normalizeName(s.libelle);
const list = bilansByStore[key] || [];
const bilanLastDate = list.length ? list.map(b => b.date).sort().slice(-1)[0] : null;
// Dernière visite = la plus récente entre bilan et observation (26/08) —
// un magasin visité seulement via Observations Terrain cette semaine
// n'apparaissait plus "jamais visité" à tort dans le mail de l'AR.
const obsLastDate = obsMap[key] || null;
const lastDate = [bilanLastDate, obsLastDate].filter(Boolean).sort().slice(-1)[0] || null;
return {
label: s.libelle,
nbBilans: list.length,
lastDate,
avgHumeur: list.length ? avgOf(list, 'humeur') : null,
avgDuree: list.length ? avgOf(list, 'duree') : null,
};
});
}

function computeStoreStats(bilansList) {
const byMagasin = {};
bilansList.forEach(b => {
const key = bilanMagasinLabel(b);
if (!byMagasin[key]) byMagasin[key] = [];
byMagasin[key].push(b);
});
return Object.entries(byMagasin).map(([magasin, list]) => {
const lastDate = list.map(b => b.date).sort().slice(-1)[0];
return { label: magasin, nbBilans: list.length, lastDate, avgHumeur: avgOf(list, 'humeur'), avgDuree: avgOf(list, 'duree') };
});
}

function htmlStatsTable(headers, rows) {
const th = headers.map(h => `<th style="text-align:left;padding:8px 12px;background:#0D0D0D;color:#F0EDE6;font-family:Arial,Helvetica,sans-serif;font-size:12px">${encodeAstralAsHtmlEntities(escapeHtml(h))}</th>`).join('');
const trs = rows.map((r, i) => {
const bg = i % 2 === 0 ? '#F5F3EE' : '#FFFFFF';
const tds = r.map(c => {
const content = (c && typeof c === 'object' && 'raw' in c) ? c.raw : encodeAstralAsHtmlEntities(escapeHtml(String(c)));
return `<td style="padding:7px 12px;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;border-bottom:1px solid #E5E2DA">${content}</td>`;
}).join('');
return `<tr style="background:${bg}">${tds}</tr>`;
}).join('');
return `<table style="width:100%;border-collapse:collapse;margin:6px 0 20px"><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table>`;
}

function htmlBulletSections(sectionsMap) {
return Object.entries(sectionsMap).map(([title, bullets]) => {
const items = (Array.isArray(bullets) ? bullets : [bullets]).map(b => `<li style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;line-height:1.5;margin-bottom:4px">${encodeAstralAsHtmlEntities(escapeHtml(b))}</li>`).join('');
return `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:16px 0 6px;border-bottom:1px solid #CC1719;padding-bottom:3px">${encodeAstralAsHtmlEntities(escapeHtml(title))}</h3><ul style="margin:0 0 4px;padding-left:18px">${items}</ul>`;
}).join('');
}

function wrapEmailBody(innerHtml) {
return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;padding:8px">${innerHtml}</div>`;
}

function resumeBilan(b, opts = {}) {
const { includeHumeur = true } = opts;
const actions = (b.actions || []).map(a => `- [${a.status || 'en cours'}] ${a.label || a.text || JSON.stringify(a)}`).join('\n') || 'Aucune action notée';
return [
`Date: ${b.date}${b.passage ? ' (passage n°' + b.passage + ')' : ''}`,
`Magasin: ${b.magasin?.libelle || b.magasin_libelle || '?'} (${b.magasin?.code || b.magasin_code || '?'})`,
`Animateur: ${b.ar || '?'}`,
(includeHumeur && b.humeur !== undefined && b.humeur !== null) ? `Humeur/ambiance (échelle 0 à 4 : 0=Difficile, 1=Mitigé, 2=Correct, 3=Bien, 4=Top !): ${b.humeur}/4` : '',
b.renta ? `Rentabilité salariale (ATTENTION : plus BAS = MEILLEUR, c'est un ratio coût salarial/CA, ne jamais présenter une valeur plus haute que l'objectif comme une réussite) : ${b.renta}%` : '',
b.ca_mensuel ? `CA mensuel: ${b.ca_mensuel}` : '',
b.forts ? `Points forts: ${b.forts}` : '',
b.diff ? `Difficultés: ${b.diff}` : '',
`Actions:\n${actions}`,
b.manager_obs ? `Observations manager: ${b.manager_obs}` : '',
b.remarque_libre ? `Remarque libre: ${b.remarque_libre}` : '',
].filter(Boolean).join('\n');
}

const OLIVIER_EMAIL = 'olivier.baroukh@optical-center.com';
// VANESSA_EMAIL supprimée le 21/08 : les observations terrain sont désormais
// intégrées au com hebdo automatique du dimanche (generateComHebdo /
// generateComHebdoForAR, voir plus bas) au lieu de partir par un bouton
// manuel dédié — generateObsComHebdo/formatObsEmail et les routes
// /obs-generate, /obs-send ont été retirés le même jour (devenus redondants).

// 03/10 : fin de la purge hebdomadaire. observations et store_stats sont
// désormais conservées 24 mois glissants (horodatage created_at ajouté
// automatiquement par ensureRetentionColumns, sans manipulation dans la
// console D1). Le cron du dimanche 20h ne supprime plus que ce qui a plus de
// 24 mois. Les lectures « de la semaine » (com hebdo, bilan hebdo, score de
// santé, dashboard) filtrent sur created_at >= weeklyCutoffSql() — le dernier
// dimanche 20h UTC, c'est-à-dire exactement le moment de l'ancienne purge —
// donc leur comportement est strictement identique à avant.
const RETENTION_MOIS = 24;
let _retentionColsOk = false;
async function ensureRetentionColumns(env) {
if (_retentionColsOk || !env.DB) return;
for (const t of ['store_stats', 'observations']) {
try { await env.DB.prepare(`ALTER TABLE ${t} ADD COLUMN created_at TEXT`).run(); } catch (e) { /* colonne déjà présente */ }
// 13/10 : l'UPDATE ... WHERE created_at IS NULL (migration ponctuelle du 03/10)
// est retiré — il relisait toute la table à chaque démarrage d'instance du
// Worker. Tous les INSERT renseignent created_at depuis le 03/10.
}
_retentionColsOk = true;
}

// ---------- Cache mémoire des lectures D1 lourdes (13/10) ----------
// Le 13/10 le quota gratuit D1 (5 M lignes lues / jour) a été dépassé : le
// score santé relisait toutes les tables à chaque fiche ouverte, et l'onglet
// « Aujourd'hui » du dashboard relance ~10 requêtes toutes les 2 min 30.
// memoD1() garde le résultat en mémoire de l'instance pendant ttlMs et partage
// une même lecture entre requêtes simultanées. Tout POST vide le cache (une
// saisie est donc visible tout de suite sur l'instance qui l'a reçue, et au
// pire après ttlMs ailleurs). Les crons partent aussi d'un cache vide.
// Les résultats mis en cache sont partagés : ne jamais les modifier en place.
const _memoD1 = new Map();
function memoD1(cle, ttlMs, fn) {
const now = Date.now();
const hit = _memoD1.get(cle);
if (hit && (now - hit.at) < ttlMs) return hit.promise;
const promise = Promise.resolve().then(fn);
promise.catch(() => { if (_memoD1.get(cle) && _memoD1.get(cle).promise === promise) _memoD1.delete(cle); });
_memoD1.set(cle, { at: now, promise });
if (_memoD1.size > 100) {
for (const [k, v] of _memoD1) if ((now - v.at) > 15 * 60 * 1000) _memoD1.delete(k);
}
return promise;
}
function viderMemoD1() { _memoD1.clear(); }
const MEMO_SANTE_MS = 5 * 60 * 1000;
const MEMO_ACTIVITE_MS = 60 * 1000;

// ---------- Cache persistant des calculs réseau dans D1 (14/10) ----------
// Le cache mémoire seul ne suffisait pas (75 % du quota le 14/10 à midi) :
// chaque instance du Worker démarre vide, et Suivi Managers recalculait le
// score mensuel de tout le réseau à chaque ouverture. Les calculs réseau
// (score santé hebdo, aperçu du score mensuel) sont désormais stockés en JSON
// dans la table cache_calculs : une lecture = 1 ligne, recalcul au plus toutes
// les CACHE_CALC_MS, pour tout le réseau d'un coup.
// Invalidation (14/10, 13h) : uniquement les saisies peu fréquentes — bilan de
// passage, imports RH, actions sur le score mensuel, imports Kaizen, fermetures
// — et le début de chaque cron. Les saisies fréquentes (rapports PEDLV envoyés
// à /store-stats à chaque génération, lancements, entretiens, Kaizen,
// évaluation équipe, observations) apparaissent au plus tard CACHE_CALC_MS
// après : les invalider relançait le calcul réseau des dizaines de fois par heure.
const CACHE_CALC_MS = 15 * 60 * 1000;
const ROUTES_INVALIDANT_CALCULS = new Set(['/store-bilan', '/rh-import/effectif', '/rh-import/agenda', '/rh-import/etp', '/sante-mensuel', '/kaizen-import-historique', '/kaizen-import-historique-rollback', '/fermetures-reseau']);
let _cacheCalculsOk = false;
async function ensureCacheCalculs(env) {
if (_cacheCalculsOk || !env.DB) return;
await env.DB.prepare(`CREATE TABLE IF NOT EXISTS cache_calculs (cle TEXT PRIMARY KEY, json TEXT NOT NULL, maj INTEGER NOT NULL)`).run();
_cacheCalculsOk = true;
}
function calculMisEnCache(env, cle, ttlMs, fn) {
return memoD1('calc:' + cle, 60 * 1000, async () => {
try {
await ensureCacheCalculs(env);
const row = await env.DB.prepare('SELECT json, maj FROM cache_calculs WHERE cle = ?').bind(cle).first();
if (row && (Date.now() - Number(row.maj)) < ttlMs) return JSON.parse(row.json);
} catch (e) { console.error('cache_calculs lecture :', e); }
const val = await fn();
try {
const json = JSON.stringify(val);
if (json.length < 1800000) {
await env.DB.prepare('INSERT INTO cache_calculs (cle, json, maj) VALUES (?, ?, ?) ON CONFLICT(cle) DO UPDATE SET json = excluded.json, maj = excluded.maj').bind(cle, json, Date.now()).run();
} else console.error('cache_calculs : ' + cle + ' trop volumineux (' + json.length + ' car.), non stocké');
} catch (e) { console.error('cache_calculs écriture :', e); }
return val;
});
}
// Lectures RH mises en cache 24 h (14/10, 13h50) : les jointures RH (effectif
// × agenda × fiche collaborateur, tout le réseau sur plusieurs mois) coûtent
// ~20-25 000 lignes chacune et représentaient la moitié des lectures restantes
// alors que ces données ne changent qu'à l'import RH mensuel. Elles ne sont
// vidées que par un import RH (inclureRh) — pas par un bilan ou un cron.
const CACHE_RH_MS = 24 * 60 * 60 * 1000;
function lectureRhEnCache(env, nom, sql, binds) {
return calculMisEnCache(env, 'rh:' + nom + ':' + (binds || []).join('|'), CACHE_RH_MS, async () => {
const st = env.DB.prepare(sql);
const { results } = await (binds && binds.length ? st.bind(...binds) : st).all();
return results || [];
});
}
async function invaliderCalculs(env, inclureRh) {
viderMemoD1();
if (!env.DB) return;
try {
await ensureCacheCalculs(env);
await env.DB.prepare(inclureRh ? 'DELETE FROM cache_calculs' : "DELETE FROM cache_calculs WHERE cle NOT LIKE 'rh:%'").run();
} catch (e) { console.error('cache_calculs purge :', e); }
}
// Aperçu du score mensuel (mois non encore calculé) : calculé pour tout le
// réseau une fois, puis filtré sur les magasins demandés (le calcul est
// strictement magasin par magasin, aucun effet de la liste sur le résultat).
async function apercuSanteMensuel(env, mois, stores) {
let tous = null;
try { tous = await getMagasinsServerSide(); } catch (e) {}
if (tous && tous.length) {
const all = await calculMisEnCache(env, 'sante-mensuel-apercu:' + mois, CACHE_CALC_MS, () => collecterSanteMensuel(env, mois, tous, null, { apercu: true }));
const parCode = new Map(all.map(l => [l.code, l]));
if (stores.every(st => parCode.has(st.code))) return stores.map(st => parCode.get(st.code));
}
return collecterSanteMensuel(env, mois, stores, null, { apercu: true });
}
// ---------- Réunion mensuelle + brouillons serveur — Suivi Managers (14/10) ----------
// Réunion mensuelle : présents (import RH + ajouts), points structurés (sujet,
// détail, mise en place, objectif + échéance), sujets imposés par Olivier
// (réseau) ou par l'AR (ses magasins) pour un mois donné, signature de chaque
// présent, PDF envoyé au magasin et à l'AR. Une réunion validée compte comme un
// lancement de journée (ligne lancements_journee liée par reunion_id, jamais
// « en retard » : la réunion peut se tenir le soir). Les objectifs datés
// entrent dans suivis_entretien (bandeau « À suivre », actions qui traînent).
// Signatures réduites (JPEG ~3-5 Ko) et stockées dans la base ARCHIVES quand
// elle est liée, pour ne pas faire grossir bilan-passage-db ; jamais lues par
// la liste de l'historique (seulement à l'ouverture d'une réunion précise).
// Brouillons serveur : toutes les tuiles de Suivi Managers, plusieurs par
// magasin, sans signatures, purgés après 30 jours sans modification.
const BROUILLON_PURGE_JOURS = 30;
const TYPES_REUNION = { bilan_mois: 'Bilan du mois précédent', debrief: 'Débrief réunion groupe' };
const SOUS_TYPES_DEBRIEF = { managers: 'Réunion managers', produit: 'Réunion produit', annuelle: 'Réunion annuelle', autre: 'Autre' };
let _reunionTablesOk = false;
async function ensureReunionTables(env) {
if (_reunionTablesOk || !env.DB) return;
await env.DB.batch([
env.DB.prepare(`CREATE TABLE IF NOT EXISTS reunions_magasin (id INTEGER PRIMARY KEY AUTOINCREMENT, magasin_code TEXT NOT NULL, magasin_libelle TEXT, animateur TEXT, type_reunion TEXT NOT NULL, sous_type TEXT, intitule TEXT, rempli_par TEXT, poste_rempli_par TEXT, date TEXT NOT NULL, presents_json TEXT, absents_json TEXT, points_json TEXT, signatures_json TEXT, lancement_id INTEGER, created_at TEXT DEFAULT (datetime('now')))`),
env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_reunions_code_date ON reunions_magasin(magasin_code, date)`),
env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_reunions_date ON reunions_magasin(date)`),
env.DB.prepare(`CREATE TABLE IF NOT EXISTS reunion_sujets (id INTEGER PRIMARY KEY AUTOINCREMENT, portee TEXT NOT NULL, ar TEXT, mois TEXT NOT NULL, titre TEXT NOT NULL, detail TEXT, cree_par TEXT, created_at TEXT DEFAULT (datetime('now')))`),
env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_reunion_sujets_mois ON reunion_sujets(mois)`),
env.DB.prepare(`CREATE TABLE IF NOT EXISTS reunion_sujets_traites (sujet_id INTEGER NOT NULL, magasin_code TEXT NOT NULL, reunion_id INTEGER NOT NULL, PRIMARY KEY (sujet_id, magasin_code))`),
env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_sujets_traites_reunion ON reunion_sujets_traites(reunion_id)`),
env.DB.prepare(`CREATE TABLE IF NOT EXISTS brouillons_suivi (id INTEGER PRIMARY KEY AUTOINCREMENT, magasin_code TEXT NOT NULL, ecran TEXT NOT NULL, libelle TEXT, cree_par TEXT, json TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))`),
env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_brouillons_code ON brouillons_suivi(magasin_code, updated_at)`),
env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_brouillons_updated ON brouillons_suivi(updated_at)`),
]);
for (const sql of [`ALTER TABLE lancements_journee ADD COLUMN reunion_id INTEGER`, `ALTER TABLE suivis_entretien ADD COLUMN reunion_id INTEGER`]) {
try { await env.DB.prepare(sql).run(); } catch (e) { /* colonne déjà présente */ }
}
if (env.ARCHIVES) {
try { await env.ARCHIVES.prepare(`CREATE TABLE IF NOT EXISTS reunion_signatures (reunion_id INTEGER PRIMARY KEY, json TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')))`).run(); } catch (e) { console.error('Table reunion_signatures (ARCHIVES) :', e); }
}
_reunionTablesOk = true;
}
function txt(v, max) { return String(v == null ? '' : v).trim().slice(0, max); }
function isoDateOk(d) { return /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')); }
// Sujets imposés à un magasin pour un mois : réseau + ceux de son AR, moins ceux
// déjà traités dans une réunion validée du magasin.
async function sujetsImposesMagasin(env, magasin, mois) {
const { results } = await env.DB.prepare(
`SELECT s.id, s.portee, s.ar, s.titre, s.detail FROM reunion_sujets s
WHERE s.mois = ? AND (s.portee = 'reseau' OR (s.portee = 'ar' AND s.ar = ?))
AND NOT EXISTS (SELECT 1 FROM reunion_sujets_traites t WHERE t.sujet_id = s.id AND t.magasin_code = ?)
ORDER BY CASE s.portee WHEN 'reseau' THEN 0 ELSE 1 END, s.id`
).bind(mois, magasin.animateur || '', String(magasin.code)).all();
return results || [];
}
function libelleReunion(r) {
const base = TYPES_REUNION[r.type_reunion] || 'Réunion mensuelle';
if (r.type_reunion !== 'debrief') return base;
const st = r.sous_type === 'autre' ? (r.intitule || 'Autre') : (SOUS_TYPES_DEBRIEF[r.sous_type] || '');
return st ? `${base} — ${st}` : base;
}
async function lireSignaturesReunion(env, reunion) {
if (env.ARCHIVES) {
try {
const row = await env.ARCHIVES.prepare(`SELECT json FROM reunion_signatures WHERE reunion_id = ?`).bind(reunion.id).first();
if (row) return JSON.parse(row.json || '{}');
} catch (e) { console.error('Lecture signatures réunion :', e); }
}
try { return JSON.parse(reunion.signatures_json || '{}'); } catch (e) { return {}; }
}
// Dernier dimanche 20h00 UTC écoulé, au format datetime('now') de SQLite.
function weeklyCutoffSql() {
const now = new Date();
const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 20, 0, 0));
d.setUTCDate(d.getUTCDate() - d.getUTCDay());
if (d > now) d.setUTCDate(d.getUTCDate() - 7);
return d.toISOString().replace('T', ' ').slice(0, 19);
}
// Lecture filtrée sur la semaine en cours, avec repli sur la lecture complète
// si la colonne created_at n'existe pas (encore) — jamais de donnée perdue.
async function selectSemaineEnCours(env, sqlFiltre, sqlRepli) {
await ensureRetentionColumns(env);
try {
const { results } = await env.DB.prepare(sqlFiltre).bind(weeklyCutoffSql()).all();
return results || [];
} catch (e) {
const { results } = await env.DB.prepare(sqlRepli).all();
return results || [];
}
}
// ---------- Archives des rapports PEDLV (11/10) ----------
// Base D1 séparée « rapports-archives » (binding ARCHIVES) pour ne pas faire
// grossir bilan-passage-db (plafond de 500 Mo par base sur le plan gratuit,
// 5 Go par compte). La table est créée automatiquement au premier usage.
// Un rapport par magasin et par date d'extraction : une nouvelle génération
// remplace la précédente. Conservation 24 mois (purge du dimanche 20h).
// Le contenu est l'instantané HTML du rapport tel qu'affiché (cartes
// prioritaires comprises), scripts retirés, compressé en gzip puis base64.
let _archivesTableOk = false;
async function ensureArchivesTable(env) {
if (_archivesTableOk || !env.ARCHIVES) return;
await env.ARCHIVES.prepare(`CREATE TABLE IF NOT EXISTS pedlv_rapports (
id INTEGER PRIMARY KEY AUTOINCREMENT,
magasin TEXT NOT NULL,
magasin_key TEXT NOT NULL,
code_magasin TEXT,
periode TEXT,
date_extraction TEXT,
animateur TEXT,
lang TEXT,
encodage TEXT NOT NULL,
taille_html INTEGER,
contenu TEXT NOT NULL,
created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`).run();
await env.ARCHIVES.prepare('CREATE INDEX IF NOT EXISTS idx_pedlv_rapports_code ON pedlv_rapports(code_magasin)').run();
await env.ARCHIVES.prepare('CREATE INDEX IF NOT EXISTS idx_pedlv_rapports_key ON pedlv_rapports(magasin_key, date_extraction)').run();
_archivesTableOk = true;
}

async function decoderArchivePedlv(encodage, contenu) {
if (encodage !== 'gzip-b64') return contenu;
const bin = atob(contenu);
const bytes = new Uint8Array(bin.length);
for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
return await new Response(stream).text();
}
// ---------- Fin helpers archives PEDLV ----------

async function purgeWeeklySources(env) {
await ensureRetentionColumns(env);
const limite = `-${RETENTION_MOIS} months`;
try { await env.DB.prepare(`DELETE FROM observations WHERE created_at < datetime('now', ?)`).bind(limite).run(); } catch(e) { console.error('Purge observations (> 24 mois) échouée:', e); }
try { await env.DB.prepare(`DELETE FROM store_stats WHERE created_at < datetime('now', ?)`).bind(limite).run(); } catch(e) { console.error('Purge store_stats (> 24 mois) échouée:', e); }
if (env.ARCHIVES) {
try { await ensureArchivesTable(env); await env.ARCHIVES.prepare(`DELETE FROM pedlv_rapports WHERE created_at < datetime('now', ?)`).bind(limite).run(); } catch(e) { console.error('Purge archives PEDLV (> 24 mois) échouée:', e); }
}try { await ensureReunionTables(env); await env.DB.prepare(`DELETE FROM brouillons_suivi WHERE updated_at < datetime('now', ?)`).bind(`-${BROUILLON_PURGE_JOURS} days`).run(); } catch(e) { console.error('Purge brouillons Suivi Managers (> 30 j) échouée:', e); }
}

// 29/09 : semaine du lundi au SAMEDI (avant : lundi-vendredi, les bilans du
// samedi n'étaient jamais repris). Le bilan hebdo part désormais le dimanche
// matin : la semaine retenue va du lundi à la veille (samedi). Appelé un autre
// jour (routes de test), on prend la dernière semaine lundi-samedi complète.
function mostRecentWeekRange() {
const now = new Date();
const day = now.getUTCDay();
const diffToSaturday = ((day - 6) + 7) % 7 || 7;
const saturday = new Date(now); saturday.setUTCDate(now.getUTCDate() - diffToSaturday);
const monday = new Date(saturday); monday.setUTCDate(saturday.getUTCDate() - 5);
const fmt = d => d.toISOString().slice(0, 10);
return { from: fmt(monday), to: fmt(saturday) };
}

async function getWeekData(env, override) {
const { from, to } = (override && override.from && override.to) ? override : mostRecentWeekRange();
const { results } = await env.DB.prepare(
'SELECT * FROM bilans WHERE date >= ? AND date <= ? ORDER BY ar, date'
).bind(from, to).all();
const bilans = results.map(r => { try { return JSON.parse(r.data_json); } catch(e) { return r; } });

const stores = await getMagasinsServerSide();
const allARs = [...new Set(stores.map(s => s.animateur).filter(Boolean))].sort();

const byAR = {};
allARs.forEach(a => byAR[a] = []);
bilans.forEach(b => {
const ar = b.ar || 'Non renseigné';
if (!byAR[ar]) byAR[ar] = [];
byAR[ar].push(b);
});

return { from, to, bilans, allARs, byAR };
}

// Résout STORE_STATS_NAME_ALIASES en une map {clé normalisée reçue -> clé
// normalisée du libellé magasins.csv réel}, pour les cas où le texte source
// est trop éloigné du libellé officiel pour un rapprochement automatique.
async function getStoreStatsAliasResolution(env) {
if (!STORE_STATS_NAME_ALIASES.length) return {};
const stores = await getMagasinsServerSide();
const resolution = {};
for (const a of STORE_STATS_NAME_ALIASES) {
const target = stores.find(s => s.code === a.code);
if (target) resolution[normalizeName(a.recu)] = normalizeName(target.libelle);
}
return resolution;
}

// Rattache une ligne store_stats à magasins.csv. Priorité au code magasin
// (colonne code_magasin, transmise par PEDLV depuis le 21/08 — extraite
// directement du fichier "Positionnement mensuel", jamais devinée) : rattachement
// exact, insensible aux fautes de frappe ou variantes du libellé. Si absent
// (anciens rapports envoyés avant le 21/08, ou libellé corrigé à la main dans
// PEDLV — qui n'envoie alors plus le code par précaution), repli sur
// normalizeName() + la table d'alias manuelle (comportement historique).
// Renvoie toujours une clé normalisée sur le libellé magasins.csv, pour que tous
// les points d'appel existants (storeStatsMap[normalizeName(store.libelle)])
// continuent de fonctionner sans changement.
function resolveStoreStatsKey(row, aliasResolution, storesByCode) {
if (row.code_magasin) {
const store = storesByCode.get(String(row.code_magasin).trim());
if (store) return normalizeName(store.libelle);
}
const rawKey = normalizeName(row.magasin);
return aliasResolution[rawKey] || rawKey;
}

// ---------- Pré-remplissage Bilan de Passage (13/10) ----------
let _storeStatsColsBilanOk = false;
async function ensureStoreStatsColonnesBilan(env) {
if (_storeStatsColsBilanOk || !env.DB) return;
for (const col of ['pm_paire1 REAL', 'taux_lukkas REAL', 'pm_prothese REAL', 'pm_vente_audio REAL', 'taux_assur_audio REAL']) {
try { await env.DB.prepare(`ALTER TABLE store_stats ADD COLUMN ${col}`).run(); } catch (e) { /* colonne déjà présente */ }
}
_storeStatsColsBilanOk = true;
}

// Dernière ligne store_stats du magasin, quelle que soit la semaine (les stats
// ne sont plus purgées chaque dimanche — rétention 24 mois). D'abord par code
// magasin ; sinon par nom (anciens envois sans code), via la même résolution
// d'alias que le reste du Worker, sur les 90 derniers jours.
async function getDerniereStoreStats(env, store) {
try {
const parCode = await env.DB.prepare('SELECT * FROM store_stats WHERE code_magasin = ? ORDER BY id DESC LIMIT 1').bind(store.code).first();
if (parCode) return parCode;
} catch (e) {}
try {
const cle = normalizeName(store.libelle);
const aliasResolution = await getStoreStatsAliasResolution(env);
const stores = await getMagasinsServerSide();
const storesByCode = new Map(stores.map(s => [s.code, s]));
let rows;
try {
({ results: rows } = await env.DB.prepare("SELECT * FROM store_stats WHERE code_magasin IS NULL AND created_at >= datetime('now', '-90 days') ORDER BY id DESC LIMIT 2000").all());
} catch (e) {
({ results: rows } = await env.DB.prepare('SELECT * FROM store_stats WHERE code_magasin IS NULL ORDER BY id DESC LIMIT 2000').all());
}
for (const r of rows || []) {
if (resolveStoreStatsKey(r, aliasResolution, storesByCode) === cle) return r;
}
} catch (e) { console.error('getDerniereStoreStats :', e); }
return null;
}

// Première valeur non vide d'une requête tolérante (une table ou colonne
// absente ne doit jamais faire échouer le récap).
async function premiereLigne(env, sqls, binds) {
const rows = await activiteQuery(env, sqls, binds);
return (rows && rows[0]) || null;
}

async function buildBilanPrefill(env, store, source) {
const code = store.code;
const nb = v => (v === null || v === undefined || v === '' || !isFinite(Number(v))) ? null : Number(v);
const r1 = v => v === null ? null : Math.round(v * 10) / 10;

const [stats, bilan, kaizen, evalEq, entretien, lancement, accomp, obsMap] = await Promise.all([
getDerniereStoreStats(env, store),
premiereLigne(env, ['SELECT date, ar, passage FROM bilans WHERE magasin_code = ? ORDER BY date DESC, id DESC LIMIT 1'], [code]),
premiereLigne(env, [
'SELECT mois, closed, COALESCE(updated_at, closed_at) AS maj FROM kaizen_audits WHERE magasin_code = ? ORDER BY mois DESC, id DESC LIMIT 1',
'SELECT mois, closed, closed_at AS maj FROM kaizen_audits WHERE magasin_code = ? ORDER BY mois DESC, id DESC LIMIT 1',
], [code]),
premiereLigne(env, ['SELECT date_controle AS date, ar_nom, tache FROM notes_equipe WHERE magasin_code = ? ORDER BY date_controle DESC, rowid DESC LIMIT 1'], [code]),
premiereLigne(env, ['SELECT date, type, rempli_par FROM entretiens_manager WHERE magasin_code = ? ORDER BY date DESC, rowid DESC LIMIT 1'], [code]),
premiereLigne(env, ['SELECT date, rempli_par FROM lancements_journee WHERE magasin_code = ? ORDER BY date DESC, rowid DESC LIMIT 1'], [code]),
premiereLigne(env, ['SELECT date_visite AS date, statut, itinerant FROM accompagnements WHERE magasin_code = ? ORDER BY date_visite DESC, updated_at DESC LIMIT 1', 'SELECT date_visite AS date, statut, itinerant FROM accompagnements WHERE magasin_code = ? ORDER BY date_visite DESC LIMIT 1'], [code]),
getLastObservationMap(env).catch(() => ({})),
]);

// Date ISO (AAAA-MM-JJ) à partir des formats rencontrés en base
// (« 2026-10-3 » d'Observations Terrain, datetime SQLite, ISO complet).
const isoJour = v => {
if (!v) return null;
const m = String(v).match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null;
};

let kaizenDate = kaizen ? isoJour(kaizen.maj) : null;
if (kaizen && !kaizenDate && /^\d{4}-\d{2}$/.test(kaizen.mois || '')) kaizenDate = kaizen.mois + '-01';

const derniereActivite = {
bilan: bilan ? { date: isoJour(bilan.date), detail: [bilan.passage ? 'passage n°' + bilan.passage : '', bilan.ar || ''].filter(Boolean).join(' — ') || null } : null,
pedlv: stats ? { date: isoJour(stats.created_at), detail: stats.periode || null } : null,
kaizen: kaizen ? { date: kaizenDate, detail: 'audit ' + (kaizen.mois || '') + (kaizen.closed ? ' (clôturé)' : ' (en cours)') } : null,
evaluation: evalEq ? { date: isoJour(evalEq.date), detail: evalEq.tache || null } : null,
observations: obsMap[normalizeName(store.libelle)] ? { date: isoJour(obsMap[normalizeName(store.libelle)]), detail: null } : null,
suiviManagers: entretien ? { date: isoJour(entretien.date), detail: [entretien.type, entretien.rempli_par].filter(Boolean).join(' — ') || null } : null,
lancement: lancement ? { date: isoJour(lancement.date), detail: lancement.rempli_par || null } : null,
accompagnement: accomp ? { date: isoJour(accomp.date), detail: [accomp.statut, accomp.itinerant].filter(Boolean).join(' — ') || null } : null,
};

let kpis = null, sourceKpis = null, suiviInfo = null;
// Priorité (consigne d'Olivier, 05/11/2026) : 1) Suivi Stats (cumul à fin du dernier mois enregistré),
// 2) Pour être dans le vert (extraction Cosium « à date »), 3) saisie manuelle de l'AR.
try {
// 10/11/2026 : source choisie par l'AR (?source=pedlv) → Suivi Stats ignoré, indicateurs absents de PEDLV laissés vides
if (source !== 'pedlv' && _suiviBinding && typeof _suiviBinding.statsMagasin === 'function') {
const sv = await _suiviBinding.statsMagasin(code);
const N = sv && sv.magasin && sv.magasin.N;
if (N && N.P != null) {
await chargerObjectifsReseauPedlv();
const v = x => (x === null || x === undefined || !isFinite(Number(x))) ? null : Number(x);
const m = Number(String(sv.mois || '').slice(5)) || null;
const pm = v(N.V), tc = v(N.AF), objPm = OBJECTIFS_RESEAU_PEDLV.pm, objTc = OBJECTIFS_RESEAU_PEDLV.tc;
const pcEur = v(N.AE), pcPct = v(N.AD);
const posAnnuel = (v(N.P) !== null && v(N.O) && m) ? N.P * 12 / m / (N.O * 1000) * 100 : null;
kpis = {
sop: r1(v(N.AC)), tc: r1(tc), pcPct: r1(pcPct), pcEur: pcEur !== null ? Math.round(pcEur) : null,
panierMoyen: pm !== null ? Math.round(pm) : null, mdc: r1(v(N.AN)), audioDepistage: r1(v(N.BE)), venteAdd: r1(v(N.BC)),
nbProtheses: v(N.AX), ndv: v(N.U), pmPaire1: v(N.W) !== null ? Math.round(N.W) : null, lukkas: r1(v(N.AP)),
pmProthese: v(N.AZ) !== null ? Math.round(N.AZ) : null, pmVenteAudio: v(N.AY) !== null ? Math.round(N.AY) : null, sap: r1(v(N.BA)),
seuilPerf: (pm !== null && tc !== null && objPm && objTc) ? r1(pm * tc / (objPm * objTc) * 100) : null,
seuilPc: (pcEur !== null && pcPct !== null) ? Math.round(pcEur * pcPct) : null,
positionnementAnnuel: posAnnuel !== null ? r1(posAnnuel) : null,
// Positionnement mensuel : Suivi Stats n'a pas le mois en cours → extraction « à date » si elle existe
positionnement: stats ? r1(nb(stats.positionnement)) : null,
};
sourceKpis = 'suivi-stats';
const MOIS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
suiviInfo = { mois: sv.mois, libelle: m ? 'Suivi Stats – cumul à fin ' + MOIS_FR[m - 1] + ' ' + String(sv.mois).slice(0, 4) : 'Suivi Stats' };
}
}
} catch (e) { console.error('Pré-remplissage Suivi Stats indisponible :', e); }
if (!kpis && stats) {
sourceKpis = 'pedlv';
await chargerObjectifsReseauPedlv();
const pm = nb(stats.panier_moyen), tc = nb(stats.taux_tc);
const objPm = OBJECTIFS_RESEAU_PEDLV.pm, objTc = OBJECTIFS_RESEAU_PEDLV.tc;
// Seuil de performance (consigne d'Olivier, 13/10) :
// (Panier moyen × TC) / (objectif panier moyen × objectif TC), en %.
const seuilPerf = (pm !== null && tc !== null && objPm && objTc) ? r1(pm * tc / (objPm * objTc) * 100) : null;
// Seuil Pack Confort (consigne d'Olivier, 13/10) : PM pack confort × % PC
// (fraction) × 100 — % PC est stocké en pourcentage (48 = 48 %), d'où PM × % PC.
// Même échelle que l'objectif de kpis.csv (80 € × 50 % → 4000).
const pcEurBrut = nb(stats.pm_pack_confort), pcPctBrut = nb(stats.taux_pack_confort);
const seuilPc = (pcEurBrut !== null && pcPctBrut !== null) ? Math.round(pcEurBrut * pcPctBrut) : null;
kpis = {
sop: r1(nb(stats.taux_sop)),
tc: r1(tc),
pcPct: r1(nb(stats.taux_pack_confort)),
pcEur: nb(stats.pm_pack_confort) !== null ? Math.round(nb(stats.pm_pack_confort)) : null,
panierMoyen: pm !== null ? Math.round(pm) : null,
mdc: r1(nb(stats.taux_mdc)),
audioDepistage: r1(nb(stats.taux_test_auditif)),
venteAdd: r1(nb(stats.taux_vente_add_audio)),
nbProtheses: nb(stats.protheses_vendues),
ndv: nb(stats.nb_vente_opt),
pmPaire1: nb(stats.pm_paire1) !== null ? Math.round(nb(stats.pm_paire1)) : null,
lukkas: r1(nb(stats.taux_lukkas)),
pmProthese: nb(stats.pm_prothese) !== null ? Math.round(nb(stats.pm_prothese)) : null,
pmVenteAudio: nb(stats.pm_vente_audio) !== null ? Math.round(nb(stats.pm_vente_audio)) : null,
sap: r1(nb(stats.taux_assur_audio)),
seuilPerf,
seuilPc,
positionnement: r1(nb(stats.positionnement)),
};
}

return {
magasin: { code: store.code, libelle: store.libelle },
stats: stats ? { date: isoJour(stats.created_at), periode: stats.periode || null, dateExtraction: stats.date_extraction || null } : null,
kpis,
sourceKpis,
sourceLibelle: sourceKpis === 'suivi-stats' ? suiviInfo.libelle : sourceKpis === 'pedlv' ? ('Pour être dans le vert – extraction' + (stats && stats.periode ? ' ' + stats.periode : '')) : null,
derniereActivite,
};
}
// ---------- Fin pré-remplissage Bilan de Passage ----------

async function getStoreStatsMap(env) {
if (!env.DB) return {};
return memoD1('storeStatsMap', MEMO_SANTE_MS, () => getStoreStatsMapD1(env));
}
async function getStoreStatsMapD1(env) {
let results;
try {
results = await selectSemaineEnCours(env, 'SELECT * FROM store_stats WHERE created_at >= ? ORDER BY id DESC', 'SELECT * FROM store_stats ORDER BY id DESC');
} catch(e) { return {}; }
const aliasResolution = await getStoreStatsAliasResolution(env);
const stores = await getMagasinsServerSide();
const storesByCode = new Map(stores.map(s => [s.code, s]));
const map = {};
for (const r of results) {
const key = resolveStoreStatsKey(r, aliasResolution, storesByCode);
if (!map[key]) {
let prios = [];
try { prios = JSON.parse(r.prios_json || '[]'); } catch(e) {}
map[key] = { ...r, prios };
}
}
return map;
}

async function getStoreStatsCountMap(env) {
if (!env.DB) return {};
let results;
try {
results = await selectSemaineEnCours(env, 'SELECT magasin, code_magasin FROM store_stats WHERE created_at >= ?', 'SELECT magasin, code_magasin FROM store_stats');
} catch(e) { return {}; }
const aliasResolution = await getStoreStatsAliasResolution(env);
const stores = await getMagasinsServerSide();
const storesByCode = new Map(stores.map(s => [s.code, s]));
const counts = {};
for (const r of results) {
const key = resolveStoreStatsKey(r, aliasResolution, storesByCode);
counts[key] = (counts[key] || 0) + 1;
}
return counts;
}

function currentWeekMonday(todayISO) {
const d = new Date((todayISO || new Date().toISOString().slice(0, 10)) + 'T00:00:00Z');
const day = d.getUTCDay();
const diffToMonday = day === 0 ? 6 : day - 1;
d.setUTCDate(d.getUTCDate() - diffToMonday);
return d.toISOString().slice(0, 10);
}

function previousWeekMonday(todayISO) {
const d = new Date(currentWeekMonday(todayISO) + 'T00:00:00Z');
d.setUTCDate(d.getUTCDate() - 7);
return d.toISOString().slice(0, 10);
}

// --- Objectifs réseau PEDLV (24/09) ---
// Pour l'équité entre magasins, le statut vert/orange/rouge de chaque
// indicateur PEDLV est recalculé ICI avec une grille unique (celle d'Olivier),
// et non plus repris de ce qu'envoie le navigateur qui a fait l'import :
// les objectifs réglés dans les Paramètres de PEDLV (localStorage) restent
// valables pour l'affichage dans PEDLV, mais ne pèsent plus sur le score
// santé, la fiche magasin, les rouges qui traînent ni les digests.
// Même barème que PEDLV : vert >= 100 % obj., orange 70-99 %, rouge < 70 %.
//
// La grille se modifie SANS redéployer : fichier objectifs-reseau.json du
// dépôt pour-etre-dans-le-vert (même fichier que celui qui sert de valeurs
// par défaut dans PEDLV). Relu toutes les 5 min au plus. Les valeurs
// ci-dessous ne servent que de secours si le fichier est illisible, ou pour
// une clé absente / invalide dans le fichier.
const OBJECTIFS_RESEAU_URL = 'https://raw.githubusercontent.com/olibaroukh/pour-etre-dans-le-vert/main/objectifs-reseau.json';
const OBJECTIFS_RESEAU_PEDLV_SECOURS = {
pm: 450,    // Panier moyen optique (€)
tc: 95,     // Taux TC (%)
sop: 40,    // Taux SOP (%)
mdc: 66,    // Taux MDC (%)
pack: 50,   // Taux pack confort (%)
pmpc: 80,   // PM pack confort (€)
ta: 30,     // Taux test auditif (%)
tva: 12,    // Taux vente additionnelle audio (%)
};
let OBJECTIFS_RESEAU_PEDLV = { ...OBJECTIFS_RESEAU_PEDLV_SECOURS };
let _objectifsReseauAt = 0;

async function chargerObjectifsReseauPedlv() {
const now = Date.now();
if (_objectifsReseauAt && (now - _objectifsReseauAt) < 5 * 60 * 1000) return;
_objectifsReseauAt = now;
try {
const resp = await fetch(OBJECTIFS_RESEAU_URL + '?v=' + now);
if (!resp.ok) throw new Error('HTTP ' + resp.status);
const data = await resp.json();
const grille = { ...OBJECTIFS_RESEAU_PEDLV_SECOURS };
for (const key of Object.keys(grille)) {
const v = Number(data && data[key]);
if (isFinite(v) && v > 0) grille[key] = v;
}
OBJECTIFS_RESEAU_PEDLV = grille;
} catch (e) {
console.error('objectifs-reseau.json illisible, grille conservée :', e);
}
}

function statutPedlvReseau(valeur, objectif) {
if (objectif === undefined || objectif === null || !objectif) return null;
if (valeur === undefined || valeur === null || valeur === '') return null;
const v = Number(valeur);
if (isNaN(v)) return null;
const ratio = v / objectif;
if (ratio >= 1) return 'vert';
if (ratio >= 0.7) return 'orange';
return 'rouge';
}

// Idempotent : peut être appliqué à l'écriture et à la lecture (les lignes
// importées avant ce correctif sont ainsi elles aussi réévaluées). L'objectif
// du navigateur est conservé à titre d'info dans objectifMagasin.
function normaliserIndicateursPedlv(indicateurs) {
if (!indicateurs || typeof indicateurs !== 'object') return {};
const out = {};
for (const [key, v] of Object.entries(indicateurs)) {
if (!v || typeof v !== 'object' || !(key in OBJECTIFS_RESEAU_PEDLV)) { out[key] = v; continue; }
const objectifReseau = OBJECTIFS_RESEAU_PEDLV[key];
out[key] = {
...v,
objectifMagasin: v.objectifMagasin !== undefined ? v.objectifMagasin : (v.objectif ?? null),
objectif: objectifReseau,
statut: statutPedlvReseau(v.valeur, objectifReseau),
};
}
return out;
}

function parseIndicateursPedlv(json) {
let indicateurs = {};
try { indicateurs = JSON.parse(json || '{}'); } catch(e) {}
return normaliserIndicateursPedlv(indicateurs);
}

function summarizePedlvIndicateurs(indicateurs) {
const entries = Object.entries(indicateurs || {}).filter(([, v]) => v && v.statut);
if (!entries.length) return { rouge: null, total: null };
return { rouge: entries.filter(([, v]) => v.statut === 'rouge').length, total: entries.length };
}

async function getPreviousWeekPedlvMap(env) {
if (!env.DB) return {};
const period = previousWeekMonday();
let results;
try {
({ results } = await env.DB.prepare(
'SELECT magasin_key, pedlv_rouge, pedlv_total FROM store_stats_history WHERE period_key = ?'
).bind(period).all());
} catch(e) { return {}; }
const map = {};
for (const r of results) {
if (r.pedlv_total === null || r.pedlv_total === undefined) continue;
map[r.magasin_key] = { rouge: r.pedlv_rouge, total: r.pedlv_total };
}
return map;
}

// --- PEDLV : suivi des indicateurs rouges qui traînent d'une semaine à l'autre ---
// (ajouté 16/08/2026). indicateurs_json est déjà historisé par semaine dans
// store_stats_history (period_key = lundi de la semaine) — rien de nouveau à
// collecter. Le suivi se base sur `indicateurs` (statut structuré par clé),
// JAMAIS sur `prios` (texte libre régénéré à chaque import côté client, non
// historisé, pas fiable pour dire "c'est le même point qui traîne" — même
// principe que pour le rapprochement des noms de magasins).

async function getPedlvIndicateursHistory(env, periodCourant, lookbackWeeks = 6) {
if (!env.DB) return { history: {}, periodListe: [periodCourant] };
const periodListe = [periodCourant];
for (let i = 1; i < lookbackWeeks; i++) {
const d = new Date(periodListe[periodListe.length - 1] + 'T00:00:00Z');
d.setUTCDate(d.getUTCDate() - 7);
periodListe.push(d.toISOString().slice(0, 10));
}
const placeholders = periodListe.map(() => '?').join(',');
const { results } = await env.DB.prepare(
`SELECT magasin_key, period_key, indicateurs_json FROM store_stats_history WHERE period_key IN (${placeholders})`
).bind(...periodListe).all();
const history = {};
results.forEach(r => {
const indicateurs = parseIndicateursPedlv(r.indicateurs_json);
(history[r.magasin_key] ??= {})[r.period_key] = indicateurs;
});
return { history, periodListe };
}

// Combien de semaines consécutives AVANT periodListe[0] (donc sans compter la
// semaine courante) cet indicateur était déjà rouge pour ce magasin. S'arrête
// à la première semaine sans historique, où l'indicateur est absent (grille
// PEDLV différente ce mois-là — on ne devine jamais), ou où il n'était pas rouge.
function computeIndicateurStreak(history, periodListe, magasinKey, indicateurKey) {
let streak = 0;
for (let i = 1; i < periodListe.length; i++) {
const indicateurs = history[magasinKey]?.[periodListe[i]];
if (!indicateurs || !(indicateurKey in indicateurs)) break;
if (indicateurs[indicateurKey]?.statut !== 'rouge') break;
streak++;
}
return streak;
}

function computeStuckPedlvIndicateurs(indicateursThisWeek, history, periodListe, magasinKey, threshold = 1) {
const out = [];
Object.entries(indicateursThisWeek || {}).forEach(([key, v]) => {
if (!v || v.statut !== 'rouge') return;
const streak = computeIndicateurStreak(history, periodListe, magasinKey, key);
if (streak >= threshold) {
out.push({ indicateur: (v && v.libelle) || key, semainesConsecutives: streak + 1 });
}
});
return out;
}

// Calcule la liste réseau des indicateurs PEDLV rouges qui traînent, pour tous
// les magasins ayant des données "Pour être dans le vert" actuelles.
async function computeStuckPedlvItemsForStores(env, stores, storeStatsMap) {
const periodCourant = currentWeekMonday();
const { history, periodListe } = await getPedlvIndicateursHistory(env, periodCourant);
const out = [];
stores.forEach(s => {
const stat = storeStatsMap[normalizeName(s.libelle || '')];
if (!stat) return;
const indicateursThisWeek = parseIndicateursPedlv(stat.indicateurs_json);
const magasinKey = normalizeName(s.libelle || '');
const stuck = computeStuckPedlvIndicateurs(indicateursThisWeek, history, periodListe, magasinKey);
stuck.forEach(it => out.push({ libelle: s.libelle, animateur: s.animateur, indicateur: it.indicateur, semainesConsecutives: it.semainesConsecutives }));
});
return out;
}

const CHECKLIST_RESEAU_KEY = '__reseau__';

function sanitizeChecklistItems(list) {
const items = [];
const vus = new Set();
for (const it of (list || [])) {
const texte = String((it && it.texte) || '').trim().slice(0, 300);
const id = String((it && it.id) || '').trim().slice(0, 40);
if (!texte || !id || vus.has(id)) continue;
vus.add(id);
items.push({ id, texte });
}
return items;
}

async function readChecklistItems(env, cle) {
const row = await env.DB.prepare('SELECT items_json FROM ar_checklist WHERE ar = ?').bind(cle).first();
try { return sanitizeChecklistItems(JSON.parse((row && row.items_json) || '[]')); } catch (e) { return []; }
}

// Récap hebdo d'Olivier : points réseau de la checklist oubliés (non cochés) sur
// les bilans de la semaine, agrégés par AR et par point — "oublié sur X passages
// sur Y". Section absente si aucun oubli (ou aucun bilan portant la checklist).
function htmlChecklistReseauOubliesSection(byAR) {
const rows = [];
for (const [ar, bilans] of Object.entries(byAR || {})) {
const parPoint = {};
for (const b of (bilans || [])) {
const liste = Array.isArray(b && b.checklistReseau) ? b.checklistReseau : [];
for (const it of liste) {
if (!it || !it.id) continue;
const e = (parPoint[it.id] ??= { texte: it.texte || it.id, total: 0, oublis: 0, magasins: [] });
e.total++;
if (!it.coche) {
e.oublis++;
const lib = (b.magasin && b.magasin.libelle) || '';
if (lib && !e.magasins.includes(lib)) e.magasins.push(lib);
}
}
}
Object.values(parPoint).filter(e => e.oublis > 0).forEach(e => {
rows.push([ar, e.texte, `${e.oublis} sur ${e.total}`, e.magasins.join(', ')]);
});
}
if (!rows.length) return '';
const title = `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:16px 0 6px;border-bottom:1px solid #CC1719;padding-bottom:3px">☑️ Checklist réseau — points oubliés cette semaine</h3>`;
return title + htmlStatsTable(['Animateur', 'Point', 'Oublié (passages)', 'Magasins'], rows);
}

function htmlStuckPedlvIndicateursSection(items, scopeLabel) {
const title = `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:16px 0 6px;border-bottom:1px solid #CC1719;padding-bottom:3px">🔁 Indicateurs PEDLV rouges depuis plusieurs semaines</h3>`;
if (!items.length) {
return title + `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 16px">Aucun indicateur rouge depuis plusieurs semaines ${scopeLabel}. ✅</p>`;
}
return title + htmlStatsTable(
['Magasin', 'Animateur', 'Indicateur', 'Depuis combien de semaines'],
items.map(i => [i.libelle, i.animateur, i.indicateur, i.semainesConsecutives])
);
}

const VISIT_REMINDER_THRESHOLD_DAYS = 28;

async function getLastVisitMap(env) {
if (!env.DB) return {};
const { results } = await env.DB.prepare(
'SELECT magasin_code, MAX(date) as last_date FROM bilans GROUP BY magasin_code'
).all();
const map = {};
for (const r of results) map[r.magasin_code] = r.last_date;
return map;
}

function daysBetween(isoFrom, isoTo) {
const a = new Date(isoFrom + 'T00:00:00Z');
const b = new Date(isoTo + 'T00:00:00Z');
return Math.floor((b - a) / (24 * 60 * 60 * 1000));
}

function computeOverdueStores(stores, lastVisitMap, todayISO, lastObservationMap) {
const obsMap = lastObservationMap || {};
return stores
.filter(s => s.animateur)
.map(s => {
const bilanDate = lastVisitMap[s.code] || null;
const obsDate = obsMap[normalizeName(s.libelle)] || null;
const lastDate = [bilanDate, obsDate].filter(Boolean).sort().slice(-1)[0] || null;
const daysSince = lastDate ? daysBetween(lastDate, todayISO) : null;
return { code: s.code, libelle: s.libelle, animateur: s.animateur, lastDate, daysSince };
})
.filter(s => s.lastDate === null || s.daysSince >= VISIT_REMINDER_THRESHOLD_DAYS)
.sort((a, b) => (b.daysSince ?? 9999) - (a.daysSince ?? 9999));
}

function htmlOverdueSection(overdueStores, scopeLabel) {
const title = `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:16px 0 6px;border-bottom:1px solid #CC1719;padding-bottom:3px">Magasins en retard de visite (${VISIT_REMINDER_THRESHOLD_DAYS}j+)</h3>`;
if (!overdueStores.length) {
return title + `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 16px">Aucun — tous les magasins ${scopeLabel} ont été visités dans les ${VISIT_REMINDER_THRESHOLD_DAYS} derniers jours. ✅</p>`;
}
return title + htmlStatsTable(
['Magasin', 'Animateur', 'Dernière visite', 'Retard'],
overdueStores.map(s => [
s.libelle, s.animateur,
s.lastDate ? s.lastDate.split('-').reverse().join('/') : 'jamais',
s.lastDate ? `${s.daysSince}j` : '—',
])
);
}

// ── Digest hebdo : score de santé (dérive / accumulation de signaux) ──────
// Vient compléter (pas remplacer) la relance visite. Ne reprend jamais un
// magasin déjà signalé en retard de visite : ce signal reste prioritaire et
// géré par sa propre section. La FORMULE (healthSubScores / computeHealthScore)
// reste dupliquée avec index.html par nécessité : un cron ne peut pas exécuter
// le JS de l'app. Les POIDS eux-mêmes, en revanche, ne sont plus dupliqués :
// source unique = table D1 health_weights, lue par getHealthWeights() et
// éditable en direct depuis la modale ⚖️ de l'app (route POST /health-weights,
// réservée à Olivier). POIDS_SANTE_DEFAULT ne sert plus que de valeur de
// repli si la table est vide/inaccessible.
const POIDS_SANTE_DEFAULT = {
actions: 7, effectif: 3, absenteisme: 4, positionnement: 5, pedlv: 8, avis: 4, equipe: 6, kaizen: 7,
entretiens: 6, lancements: 5,
};

// Lit les poids courants depuis D1 (source unique, éditable via la modale ⚖️
// de bilan-passage/index.html). Retombe sur POIDS_SANTE_DEFAULT clé par clé
// si la table est vide, absente, ou en cas d'erreur — ne bloque jamais le
// calcul du score.
async function getHealthWeights(env) {
const weights = { ...POIDS_SANTE_DEFAULT };
if (!env.DB) return weights;
try {
const { results } = await env.DB.prepare('SELECT key, value FROM health_weights').all();
for (const r of results) {
if (r.key in weights) weights[r.key] = r.value;
}
} catch (e) {
console.error('Erreur lecture health_weights, poids par défaut utilisés :', e);
}
return weights;
}

function healthSubScoresServer(s) {
const scores = {};

// Bascule du 19/09 (initialement prévue pour janvier 2027, avancée à la
// demande d'Olivier) : "pas de donnée" ne veut plus dire "exclu du calcul"
// pour la plupart des dimensions — un outil jamais utilisé doit peser sur le
// score, pas être ignoré. Exception maintenue pour 3 dimensions qui dépendent
// d'un import/flux RÉSEAU plutôt que d'un usage du magasin lui-même
// (effectif, absenteisme : import RH mensuel ; avis : rafraîchissement
// Google automatique) — un retard d'import ou un glitch d'API ne doit pas
// faire chuter tout le réseau d'un coup sur ces 3-là ; elles restent
// exclues (null) si la donnée manque, comme avant.
if (s.actionsNonSoldees && Array.isArray(s.actionsNonSoldees.items)) {
const penalty = s.actionsNonSoldees.items
.filter(a => a.fromPrevious)
.reduce((acc, a) => acc + (a.status === 'todo' ? 25 : 15), 0);
scores.actions = Math.max(0, 100 - penalty);
} else {
scores.actions = 0;
}

// Sous-effectif soutenu (RH, 3 mois consécutifs) combiné au sur-effectif
// déclaratif existant : on garde le pire des deux signaux. Le sur-effectif
// n'est pas affecté (le signal RH ne peut jamais faire remonter le score).
// Reste exclu (null) si pas de donnée — dépend de l'import RH réseau, pas
// d'un usage du magasin (voir commentaire en tête de fonction).
if (s.effectif && s.effectif.delta !== null && s.effectif.delta !== undefined) {
let score = s.effectif.delta <= 0 ? 100 : Math.max(0, 100 - s.effectif.delta * 25);
if (s.effectifRH && s.effectifRH.soutenu && s.effectifRH.ecartMoyen !== null) {
score = Math.min(score, Math.max(0, 100 + s.effectifRH.ecartMoyen * 25));
}
scores.effectif = score;
} else if (s.effectifRH && s.effectifRH.soutenu && s.effectifRH.ecartMoyen !== null) {
scores.effectif = Math.max(0, 100 + s.effectifRH.ecartMoyen * 25);
} else {
scores.effectif = null;
}

// Absentéisme (RH, groupe A / jours ouvrés théoriques, longue durée incluse) —
// moyenne des notes mensuelles sur tous les mois disponibles pour ce magasin.
// Reste exclu (null) si pas de donnée — import RH réseau (voir ci-dessus).
if (s.absenteisme && s.absenteisme.score !== null && s.absenteisme.score !== undefined) {
scores.absenteisme = s.absenteisme.score;
} else {
scores.absenteisme = null;
}

if (s.positionnementAnnuel !== null && s.positionnementAnnuel !== undefined) {
scores.positionnement = Math.max(0, Math.min(100, s.positionnementAnnuel));
} else {
scores.positionnement = 0;
}

if (s.pedlv && s.pedlv.total) {
scores.pedlv = Math.max(0, 100 - (s.pedlv.rouge / s.pedlv.total) * 100);
} else {
scores.pedlv = 0;
}

// Avis Google : reste exclu (null) si pas de donnée — dépend du
// rafraîchissement automatique réseau, pas d'un usage du magasin (voir
// commentaire en tête de fonction).
if (s.googleRating && s.googleRating.rating) {
scores.avis = Math.max(0, Math.min(100, (Number(s.googleRating.rating) / 5) * 100));
} else {
scores.avis = null;
}

if (s.niveauEquipe !== null && s.niveauEquipe !== undefined) {
scores.equipe = Math.max(0, Math.min(100, (Number(s.niveauEquipe) / 10) * 100));
} else {
scores.equipe = 0;
}

// Kaizen : score du DERNIER mois clôturé (pas le mois en cours, qui peut être
// partiellement rempli et fausserait le score à la baisse en cours de mois).
// 0 tant qu'aucun mois n'a encore été clôturé pour ce magasin.
if (s.kaizenDernierScoreCloture !== null && s.kaizenDernierScoreCloture !== undefined && s.kaizenDernierScoreMax) {
scores.kaizen = Math.max(0, Math.min(100, (s.kaizenDernierScoreCloture / s.kaizenDernierScoreMax) * 100));
} else {
scores.kaizen = 0;
}

// Entretiens individuels et lancements de journée (phase 3, 18/09) — 0 par
// défaut si s.entretiensLancements est absent (voir commentaire sur
// getEntretiensLancementsMap). Même règle que actions/positionnement/pedlv/
// equipe/kaizen ci-dessus depuis le 19/09.
scores.entretiens = s.entretiensLancements ? s.entretiensLancements.tauxEntretiens : 0;
scores.lancements = s.entretiensLancements ? s.entretiensLancements.tauxLancements : 0;

return scores;
}

function computeHealthScoreServer(s, precomputedSub, weights) {
const sub = precomputedSub || healthSubScoresServer(s);
const poids = weights || POIDS_SANTE_DEFAULT;
let total = 0, possible = 0, totalWeight = 0;
Object.keys(poids).forEach(key => {
totalWeight += poids[key];
if (sub[key] === null) return;
total += sub[key] * poids[key];
possible += poids[key];
});
if (possible < totalWeight * 0.5) return null;
return Math.round(total / possible);
}

const HEALTH_LOW_SCORE_THRESHOLD = 60;
const HEALTH_DRIFT_THRESHOLD = 15;
const HEALTH_DRIFT_LOOKBACK_WEEKS = 4;

// Historique + écriture en requêtes groupées (une seule requête pour tous les
// magasins, pas une par magasin) pour rester loin de la limite de
// sous-requêtes du plan gratuit Workers — ce même cron (dimanche 6h UTC) envoie déjà le
// rapport hebdomadaire et la relance visite dans la même invocation.
async function getHealthScoreHistoryMap(env, currentPeriodKey) {
if (!env.DB) return {};
try {
const cutoff = new Date(currentPeriodKey + 'T00:00:00Z');
cutoff.setUTCDate(cutoff.getUTCDate() - 7 * HEALTH_DRIFT_LOOKBACK_WEEKS);
const cutoffKey = cutoff.toISOString().slice(0, 10);
const { results } = await env.DB.prepare(
`SELECT magasin_code, period_key, score FROM store_health_score_history
WHERE period_key < ? AND period_key >= ? AND score IS NOT NULL
ORDER BY period_key ASC`
).bind(currentPeriodKey, cutoffKey).all();
const map = {};
for (const r of results) {
(map[r.magasin_code] ??= []).push({ period: r.period_key, score: r.score });
}
return map;
} catch(e) { console.error('Erreur lecture historique score santé:', e); return {}; }
}

async function saveHealthScoreHistoryBatch(env, rows) {
if (!env.DB || !rows.length) return;
try {
const stmt = env.DB.prepare(
`INSERT INTO store_health_score_history
(magasin_code, period_key, score, computed_at,
score_actions, score_effectif, score_absenteisme, score_positionnement, score_pedlv, score_avis, score_equipe, score_kaizen, score_entretiens, score_lancements)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(magasin_code, period_key) DO UPDATE SET
score = excluded.score, computed_at = excluded.computed_at,
score_actions = excluded.score_actions, score_effectif = excluded.score_effectif,
score_absenteisme = excluded.score_absenteisme, score_positionnement = excluded.score_positionnement,
score_pedlv = excluded.score_pedlv, score_avis = excluded.score_avis,
score_equipe = excluded.score_equipe, score_kaizen = excluded.score_kaizen,
score_entretiens = excluded.score_entretiens, score_lancements = excluded.score_lancements`
);
const now = new Date().toISOString();
await env.DB.batch(rows.map(r => {
const sub = r.sub || {};
return stmt.bind(
r.code, r.periodKey, r.score, now,
sub.actions ?? null, sub.effectif ?? null, sub.absenteisme ?? null, sub.positionnement ?? null,
sub.pedlv ?? null, sub.avis ?? null, sub.equipe ?? null, sub.kaizen ?? null,
sub.entretiens ?? null, sub.lancements ?? null
);
}));
} catch(e) { console.error('Erreur sauvegarde historique score santé (batch):', e); }
}

async function computeHealthDigest(env) {
const stores = await getMagasinsServerSide();
const withAr = stores.filter(s => s.animateur);
const results = await buildStoreHealthResults(env, withAr);
const periodKey = currentWeekMonday();
const historyMap = await getHealthScoreHistoryMap(env, periodKey);

const toSave = [];
const digest = [];
const noData = [];
for (const s of results) {
const score = s.score;
const sub = s.subScores;
toSave.push({ code: s.code, periodKey, score, sub });
if (s.overdue) continue; // déjà couvert par la relance visite
if (score === null) { noData.push({ code: s.code, libelle: s.libelle, animateur: s.animateur }); continue; } // pas assez de données pour calculer un score (moins de la moitié des critères renseignés)
const history = historyMap[s.code] || [];
const reasons = [];
if (score < HEALTH_LOW_SCORE_THRESHOLD) reasons.push('score faible');
if (history.length) {
const oldest = history[0];
if ((oldest.score - score) >= HEALTH_DRIFT_THRESHOLD) {
reasons.push(`en baisse (${oldest.score} → ${score})`);
}
}
if (reasons.length) digest.push({ code: s.code, libelle: s.libelle, animateur: s.animateur, score, reasons });
}
await saveHealthScoreHistoryBatch(env, toSave);
return { digest: digest.sort((a, b) => a.score - b.score), noData };
}

// noDataStores : magasins sans assez de données pour un score, désormais listés
// nommément (22/08, demande d'Olivier) plutôt que juste comptés — permet de les
// relancer directement sans deviner lesquels dans la liste du périmètre.
function htmlHealthDigestSection(digestStores, scopeLabel, noDataStores) {
const title = `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:16px 0 6px;border-bottom:1px solid #CC1719;padding-bottom:3px">Magasins à surveiller (score de santé)</h3>`;
const noDataCount = noDataStores.length;
const noDataNames = noDataStores.map(s => escapeHtml(s.libelle)).join(', ');
const noDataLine = noDataCount > 0
? `<p style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#6b6b68;margin:0 0 10px;font-style:italic">ℹ️ ${noDataCount} magasin${noDataCount > 1 ? 's' : ''} ${scopeLabel} ${noDataCount > 1 ? "n'ont" : "n'a"} pas encore assez de données pour calculer un score de santé cette semaine (non compté${noDataCount > 1 ? 's' : ''} ci-dessous) : ${noDataNames}.</p>`
: '';
if (!digestStores.length) {
return title + noDataLine + `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 16px">Aucun signal particulier ${scopeLabel} cette semaine. ✅</p>`;
}
return title + noDataLine + htmlStatsTable(
['Magasin', 'Animateur', 'Score', 'Motif'],
digestStores.map(s => [s.libelle, s.animateur, `${s.score}/100`, s.reasons.join(' · ')])
);
}

// Noms reçus via les imports "Pour être dans le vert" qui ne correspondent à
// aucun magasin de magasins.csv — donc jamais comptés nulle part par ailleurs
// (ni dans les tableaux par AR, ni dans le score de santé). Affiché uniquement
// à Olivier (pas d'AR à qui l'attribuer tant que le nom n'est pas reconnu).
function htmlUnmatchedNamesSection(unmatchedNames) {
if (!unmatchedNames.length) return '';
const title = `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:16px 0 6px;border-bottom:1px solid #CC1719;padding-bottom:3px">⚠️ Noms non reconnus (Pour être dans le vert)</h3>`;
const intro = `<p style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#6b6b68;margin:0 0 8px;font-style:italic">Ces noms sont arrivés dans un import mais ne correspondent à aucun magasin de magasins.csv — à vérifier (orthographe du libellé, magasin absent du référentiel...), sans quoi leurs données ne sont jamais rattachées à un animateur.</p>`;
const list = `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 16px">${unmatchedNames.map(n => encodeAstralAsHtmlEntities(escapeHtml(n))).join(', ')}</p>`;
return title + intro + list;
}

// Une action est considérée "qui traîne" à partir du moment où elle a déjà
// été reportée au moins une fois sans être soldée (_repriseCount >= 1, donc
// vue non résolue sur 2 visites ou plus). Le suivi lui-même (_fromPrevious,
// _repriseCount) est déjà géré côté client de Bilan de Passage à chaque
// visite — cette fonction ne fait que RENDRE VISIBLE côté réseau une donnée
// qui existe déjà mais n'était jusqu'ici lisible que magasin par magasin.
const ACTIONS_STUCK_REPRISE_THRESHOLD = 1;

function computeStuckActions(stores, snapshots, threshold = ACTIONS_STUCK_REPRISE_THRESHOLD) {
const out = [];
stores.forEach(s => {
const snap = snapshots[s.code];
if (!snap || !Array.isArray(snap.actions)) return;
snap.actions.forEach(a => {
const repriseCount = a._repriseCount || 0;
const fromPrevious = !!a._fromPrevious;
if (fromPrevious && repriseCount >= threshold) {
out.push({
libelle: s.libelle,
animateur: s.animateur,
text: a.text || a.label || '(action sans libellé)',
repriseCount,
});
}
});
});
return out;
}

function htmlStuckActionsSection(items, scopeLabel) {
const title = `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:16px 0 6px;border-bottom:1px solid #CC1719;padding-bottom:3px">🔁 Actions qui traînent (Bilan de Passage)</h3>`;
if (!items.length) {
return title + `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 16px">Aucune action non soldée depuis plusieurs visites ${scopeLabel}. ✅</p>`;
}
return title + htmlStatsTable(
['Magasin', 'Animateur', 'Action', 'Depuis combien de visites'],
items.map(i => [i.libelle, i.animateur, i.text, i.repriseCount + 1])
);
}

// ── Calendrier réseau des jours ouvrés (26/09) ──
// Dénominateur unique du taux de lancement de journée, identique pour tous
// les magasins (décision d'Olivier : équité, plus de déclaratif PEDLV) :
// jours du mois − dimanches − fériés fermés − fermetures réseau (Kippour…).
// Fériés fermés : tous les fériés légaux SAUF le lundi de Pentecôte (journée
// de solidarité, magasins ouverts). Alsace-Moselle (colonne alsace_moselle de
// magasins.csv) : + Vendredi saint et 26 décembre. Fermetures réseau : table
// D1 fermetures_reseau, saisie par Olivier dans bilan-passage/import.html
// (intitulé, date de début, nombre de jours). Un férié tombant un dimanche
// n'est jamais déduit deux fois (boucle jour par jour).
function isoDateUTC(y, m0, d) { return new Date(Date.UTC(y, m0, d)).toISOString().slice(0, 10); }
function addDaysIso(iso, n) {
const [y, m, d] = iso.split('-').map(Number);
return isoDateUTC(y, m - 1, d + n);
}
function dimanchePaques(y) {
// Algorithme de Meeus/Jones/Butcher (calendrier grégorien)
const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
const mois = Math.floor((h + l - 7 * m + 114) / 31), jour = ((h + l - 7 * m + 114) % 31) + 1;
return isoDateUTC(y, mois - 1, jour);
}
function feriesFermesSet(y, alsaceMoselle) {
const paques = dimanchePaques(y);
const set = new Set([
`${y}-01-01`, addDaysIso(paques, 1), `${y}-05-01`, `${y}-05-08`, addDaysIso(paques, 39),
`${y}-07-14`, `${y}-08-15`, `${y}-11-01`, `${y}-11-11`, `${y}-12-25`,
]);
if (alsaceMoselle) { set.add(addDaysIso(paques, -2)); set.add(`${y}-12-26`); }
return set;
}
function parisTodayIso() {
return new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
}
// ---------------------------------------------------------------------------
// Onglet « Aujourd'hui » du dashboard réseau (03/10) — activité du jour par
// magasin, en lecture seule, sans nouvelle table ni nouveau cron. Une requête
// groupée par source (jamais une requête par magasin), rattachement et calculs
// faits en mémoire. Le « jour » est le jour civil de Paris : les horodatages
// UTC (created_at, updated_at, checked_at) sont convertis avant comparaison.
// Lancement de journée : seul outil attendu chaque jour ouvert (dimanches,
// fériés, fériés Alsace-Moselle et fermetures réseau exclus, même calendrier
// que le taux de lancement) — « manquant » après l'heure butoir.
// PEDLV : store_stats_history.updated_at (dernier envoi par magasin/période),
// donc pour un jour passé, un envoi plus récent masque celui du jour consulté.
// Observations / PEDLV bruts purgés le dimanche soir : l'historique consultable
// côté dashboard s'arrête au lundi de la semaine en cours.
const LANCEMENT_HEURE_BUTOIR = '11:30';
function activiteParseTs(ts) {
if (!ts) return null;
const s = String(ts);
const d = new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
return isNaN(d.getTime()) ? null : d;
}
// 20/12 : fuseau optionnel (celui du magasin) ; sans fuseau = Paris, comme avant.
function fuseauValide(tz) {
if (!tz) return 'Europe/Paris';
try { new Intl.DateTimeFormat('fr-FR', { timeZone: tz }); return tz; } catch (e) { return 'Europe/Paris'; }
}
function activiteParisDate(ts, tz) {
const d = activiteParseTs(ts);
return d ? d.toLocaleDateString('sv-SE', { timeZone: fuseauValide(tz) }) : null;
}
function activiteParisHeure(ts, tz) {
const d = activiteParseTs(ts);
return d ? d.toLocaleTimeString('fr-FR', { timeZone: fuseauValide(tz), hour: '2-digit', minute: '2-digit' }) : null;
}
// Requête tolérante : essaie d'abord avec la colonne d'horodatage, puis sans
// (toutes les tables n'ont pas forcément de created_at). Jamais bloquant :
// une source en erreur est simplement vide dans l'onglet.
async function activiteQuery(env, sqls, binds) {
for (const sql of sqls) {
try {
const { results } = await env.DB.prepare(sql).bind(...binds).all();
return results || [];
} catch (e) { /* on tente la variante suivante */ }
}
console.error('activite-jour : source indisponible —', sqls[sqls.length - 1]);
return [];
}
async function buildActiviteJour(env, scope, jour) {
const today = parisTodayIso();
const maintenant = new Date().toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' });
const tzDe = (st) => fuseauValide(st && st.fuseau);
const heureLocale = (st) => new Date().toLocaleTimeString('fr-FR', { timeZone: tzDe(st), hour: '2-digit', minute: '2-digit' });
const jourLocal = (st) => new Date().toLocaleDateString('sv-SE', { timeZone: tzDe(st) });
const veille = addDaysIso(jour, -1);
const [y, m, d] = jour.split('-').map(Number);
const jourNonPadde = y + '-' + m + '-' + d; // format date_key d'Observations Terrain
const mois = jour.slice(0, 7);

const byCode = new Map(scope.map(s => [s.code, s]));
const byNom = new Map(scope.map(s => [normalizeName(s.libelle), s]));

const [bilans, lancements, entretiens, notes, observations, kaizens, pedlvs, fermetures, derniersBilans, dernieresEvals] = await memoD1('activite:' + jour, MEMO_ACTIVITE_MS, () => Promise.all([
activiteQuery(env, ['SELECT magasin_code, magasin_libelle, ar, date, created_at FROM bilans WHERE date = ? OR created_at >= ?'], [jour, veille]),
activiteQuery(env, [
'SELECT magasin_code, rempli_par, date, created_at, reunion_id FROM lancements_journee WHERE date = ?',
'SELECT magasin_code, rempli_par, date, created_at FROM lancements_journee WHERE date = ?',
'SELECT magasin_code, rempli_par, date FROM lancements_journee WHERE date = ?',
], [jour]),
activiteQuery(env, [
'SELECT type, magasin_code, collaborateur_nom, rempli_par, date, created_at FROM entretiens_manager WHERE date = ?',
'SELECT type, magasin_code, collaborateur_nom, rempli_par, date FROM entretiens_manager WHERE date = ?',
], [jour]),
activiteQuery(env, [
'SELECT magasin_code, tache, ar_nom, date_controle, created_at FROM notes_equipe WHERE date_controle = ?',
'SELECT magasin_code, tache, ar_nom, date_controle FROM notes_equipe WHERE date_controle = ?',
], [jour]),
activiteQuery(env, [
'SELECT magasin, theme, date_key, created_at FROM observations WHERE date_key IN (?, ?)',
'SELECT magasin, theme, date_key FROM observations WHERE date_key IN (?, ?)',
], [jourNonPadde, jour]),
activiteQuery(env, ['SELECT magasin_code, items_json, score, score_max FROM kaizen_audits WHERE mois = ?'], [mois]),
activiteQuery(env, ['SELECT magasin_key, updated_at FROM store_stats_history WHERE updated_at >= ?'], [addDaysIso(jour, -60)]),
getFermeturesReseau(env),
// Dernier bilan / dernière évaluation équipe jusqu'au jour consulté inclus
// (03/10) : affiché « il y a N j » quand rien n'a été fait ce jour-là.
activiteQuery(env, ['SELECT magasin_code, MAX(date) AS d FROM bilans WHERE date <= ? GROUP BY magasin_code'], [jour]),
activiteQuery(env, ['SELECT magasin_code, MAX(date_controle) AS d FROM notes_equipe WHERE date_controle <= ? GROUP BY magasin_code'], [jour]),
]));

const fermSet = fermeturesReseauSet(fermetures);
const feries = feriesFermesSet(y, false);
const feriesAM = feriesFermesSet(y, true);
const jourSemaine = new Date(Date.UTC(y, m - 1, d)).getUTCDay();

const res = {};
for (const s of scope) {
// Calendrier du magasin : jour de repos du pays, fériés français seulement en France,
// heure butoir lue à l'heure locale du magasin (sans fuseau : Paris, comme avant).
const cal = calendrierMagasin(s);
const ferie = cal.france ? (s.alsaceMoselle ? feriesAM.has(jour) : feries.has(jour)) : false;
const todayLocal = jourLocal(s);
const butoirPasse = jour < todayLocal || (jour === todayLocal && heureLocale(s) >= LANCEMENT_HEURE_BUTOIR);
const attendu = jourSemaine !== cal.repos && !ferie && !fermPays(fermSet, cal).has(jour);
res[s.code] = {
code: s.code, libelle: s.libelle, animateur: s.animateur || null,
lancement: { statut: attendu ? (butoirPasse ? 'manquant' : 'attendu') : 'non_attendu', heure: null, par: null },
bilan: null, pedlv: null, kaizen: null, entretien: null, observation: null, equipe: null,
bilanJours: null, equipeJours: null,
};
}
const events = [];
const pushEvent = (store, outil, detail, par, ts, heure) => {
const dts = activiteParseTs(ts);
events.push({ ts: dts ? dts.toISOString() : null, heure: heure || null, code: store.code, libelle: store.libelle, animateur: store.animateur || null, outil, detail: detail || '', par: par || null });
};

for (const r of lancements) {
const s = byCode.get(r.magasin_code); if (!s) continue;
const L = res[s.code].lancement;
const heure = activiteParisHeure(r.created_at, s.fuseau);
// 14/10 : réunion mensuelle = lancement du jour, jamais « en retard » (elle
// peut se tenir le soir) — heure retenue nulle pour le butoir.
if (r.reunion_id) {
L.statut = 'fait'; L.heure = null; L.par = L.par || r.rempli_par || null; L.reunion = true;
pushEvent(s, 'lancement', 'Réunion mensuelle (vaut lancement de journée)', r.rempli_par, r.created_at, heure);
continue;
}
if (L.statut !== 'fait' || (heure && L.heure && heure < L.heure)) { if (!L.reunion) { L.statut = 'fait'; L.heure = heure; L.par = r.rempli_par || null; } }
pushEvent(s, 'lancement', 'Lancement de journée' + (heure && heure > LANCEMENT_HEURE_BUTOIR ? ' (en retard)' : ''), r.rempli_par, r.created_at, heure);
}
// Lancement saisi après l'heure butoir (03/10, cas Franconville 12h19) : compté
// comme fait, mais signalé « en retard ». Sans heure connue, jamais en retard.
for (const code of Object.keys(res)) {
const L = res[code].lancement;
L.enRetard = L.statut === 'fait' && !!L.heure && L.heure > LANCEMENT_HEURE_BUTOIR;
}
for (const r of bilans) {
const s = byCode.get(r.magasin_code); if (!s) continue;
const saisiLe = activiteParisDate(r.created_at, s.fuseau);
if (r.date !== jour && saisiLe !== jour) continue;
const heure = saisiLe === jour ? activiteParisHeure(r.created_at, s.fuseau) : null;
const B = res[s.code].bilan || (res[s.code].bilan = { nb: 0, heure: null, par: null });
B.nb++; if (heure && (!B.heure || heure > B.heure)) B.heure = heure; B.par = r.ar || B.par;
pushEvent(s, 'bilan', 'Bilan de passage' + (r.date !== jour ? ' (visite du ' + r.date.split('-').reverse().join('/') + ')' : ''), r.ar, saisiLe === jour ? r.created_at : null, heure);
}
for (const r of entretiens) {
const s = byCode.get(r.magasin_code); if (!s) continue;
const heure = activiteParisHeure(r.created_at, s.fuseau);
const E = res[s.code].entretien || (res[s.code].entretien = { nb: 0, heure: null, par: null, types: [] });
E.nb++; if (heure && (!E.heure || heure > E.heure)) E.heure = heure; E.par = r.rempli_par || E.par;
if (r.type && !E.types.includes(r.type)) E.types.push(r.type);
pushEvent(s, 'entretien', r.type, r.rempli_par, r.created_at, heure);
}
for (const r of notes) {
const s = byCode.get(r.magasin_code); if (!s) continue;
const heure = activiteParisHeure(r.created_at, s.fuseau);
const Q = res[s.code].equipe || (res[s.code].equipe = { nb: 0, heure: null, par: null });
Q.nb++; if (heure && (!Q.heure || heure > Q.heure)) Q.heure = heure; Q.par = r.ar_nom || Q.par;
pushEvent(s, 'equipe', 'Évaluation équipe' + (r.tache ? ' — ' + r.tache : ''), r.ar_nom, r.created_at, heure);
}
for (const r of observations) {
if (!r.magasin || r.magasin === 'Info générale') continue;
const s = byNom.get(normalizeName(r.magasin)); if (!s) continue;
const heure = activiteParisHeure(r.created_at, s.fuseau);
const O = res[s.code].observation || (res[s.code].observation = { nb: 0, heure: null });
O.nb++; if (heure && (!O.heure || heure > O.heure)) O.heure = heure;
pushEvent(s, 'observation', 'Observation' + (r.theme ? ' — ' + r.theme : ''), null, r.created_at, heure);
}
for (const r of kaizens) {
const s = byCode.get(r.magasin_code); if (!s) continue;
let items = {};
try { items = JSON.parse(r.items_json || '{}'); } catch (e) {}
let nb = 0, dernier = null, par = null;
for (const it of Object.values(items)) {
if (!it || !it.checked_at || activiteParisDate(it.checked_at, s.fuseau) !== jour) continue;
nb++;
if (!dernier || it.checked_at > dernier) { dernier = it.checked_at; par = it.controleur || par; }
}
res[s.code].kaizen = { fait: nb > 0, nbItems: nb, heure: activiteParisHeure(dernier, s.fuseau), par, score: r.score, scoreMax: r.score_max };
if (nb > 0) pushEvent(s, 'kaizen', 'Kaizen — ' + nb + ' item' + (nb > 1 ? 's' : '') + ' contrôlé' + (nb > 1 ? 's' : ''), par, dernier, activiteParisHeure(dernier, s.fuseau));
}
const joursEntre = (iso) => Math.round((Date.parse(jour + 'T00:00:00Z') - Date.parse(String(iso).slice(0, 10) + 'T00:00:00Z')) / 86400000);
for (const r of derniersBilans) { const s = byCode.get(r.magasin_code); if (s && r.d) res[s.code].bilanJours = joursEntre(r.d); }
for (const r of dernieresEvals) { const s = byCode.get(r.magasin_code); if (s && r.d) res[s.code].equipeJours = joursEntre(r.d); }
// PEDLV : dernier envoi connu jusqu'au jour consulté inclus.
const dernierPedlv = {};
for (const r of pedlvs) {
const dj = activiteParisDate(r.updated_at);
if (!dj || dj > jour) continue;
if (!dernierPedlv[r.magasin_key] || r.updated_at > dernierPedlv[r.magasin_key]) dernierPedlv[r.magasin_key] = r.updated_at;
}
for (const s of scope) {
const ts = dernierPedlv[normalizeName(s.libelle)];
if (!ts) continue;
const dj = activiteParisDate(ts, s.fuseau);
const joursDepuis = Math.round((Date.parse(jour + 'T00:00:00Z') - Date.parse(dj + 'T00:00:00Z')) / 86400000);
res[s.code].pedlv = { fait: joursDepuis === 0, heure: joursDepuis === 0 ? activiteParisHeure(ts, s.fuseau) : null, joursDepuis };
if (joursDepuis === 0) pushEvent(s, 'pedlv', 'Pour être dans le vert', null, ts, activiteParisHeure(ts, s.fuseau));
}

events.sort((a, b) => {
if (a.ts && b.ts) return a.ts < b.ts ? 1 : (a.ts > b.ts ? -1 : 0);
return a.ts ? -1 : (b.ts ? 1 : 0);
});
return { jour, today, maintenant, butoir: LANCEMENT_HEURE_BUTOIR, magasins: Object.values(res), events: events.slice(0, 400) };
}
// ===========================================================================
// Score de santé MENSUEL « primes » (03/10/2026) — voir doc projet
// claude/cadrage-score-sante-mensuel-primes.md. Distinct du score de pilotage
// (instantané, photo hebdo) qui n'est pas modifié.
// - Calcul sur le mois civil, règles par dimension ci-dessous.
// - Chaque calcul ou changement de neutralisation crée une NOUVELLE VERSION
//   (rien n'est jamais écrasé) ; journal de toutes les actions.
// - Poids figés au premier calcul du mois (D7) ; note Google et eff_theo
//   (non historisés) figés au premier calcul et réutilisés aux recalculs.
// - Neutralisation : dimension sortie du calcul (ni pénalité ni bonus).
//   Proposée automatiquement ou par un AR, appliquée uniquement par Olivier.
// - Validation par Olivier (gel) ; toute modification ensuite = révision
//   avec motif obligatoire.
// ===========================================================================
const SANTE_REGLES_VERSION = '2026-10-03';
const SANTE_DIMS = ['actions', 'effectif', 'absenteisme', 'positionnement', 'pedlv', 'avis', 'equipe', 'kaizen', 'entretiens', 'lancements'];
// D5 : un AR absent neutralise tout ce qui vient de Bilan de Passage et d'Évaluation équipe.
// 13/11/2026 : Positionnement retiré (lu dans Suivi Stats, ne dépend plus du passage de l'animateur)
const SANTE_DIMS_AR_ABSENT = ['actions', 'equipe'];
const SANTE_SEUIL_COUVERTURE = 0.5; // D6
const SANTE_AVIS_PERIME_JOURS = 35;
const SANTE_MOIS_NOMS = {
janvier: 1, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6, juillet: 7, aout: 8, septembre: 9, octobre: 10, novembre: 11, decembre: 12,
january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
};

function santeMoisDecale(mois, n) {
const [y, m] = mois.split('-').map(Number);
const d = new Date(Date.UTC(y, m - 1 + n, 1));
return d.toISOString().slice(0, 7);
}
function santeFinMois(mois) {
const [y, m] = mois.split('-').map(Number);
return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
// D1 : contestation jusqu'au 5 du mois M+2 (primes versées avec un mois de décalage).
function santeDateLimite(mois) { return santeMoisDecale(mois, 2) + '-05'; }
// « octobre 2026 » / « October 2026 » → « 2026-10 » (période d'un envoi PEDLV).
function santePeriodePedlvVersMois(periode) {
if (!periode) return null;
const s = String(periode).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const an = s.match(/(20\d{2})/);
const nom = Object.keys(SANTE_MOIS_NOMS).find(k => new RegExp('\\b' + k + '\\b').test(s));
if (!an || !nom) return null;
return an[1] + '-' + String(SANTE_MOIS_NOMS[nom]).padStart(2, '0');
}
const santeArrondi1 = x => Math.round(x * 10) / 10;

async function ensureSanteMensuelTables(env) {
await env.DB.batch([
env.DB.prepare(`CREATE TABLE IF NOT EXISTS sante_mensuel_mois (mois TEXT PRIMARY KEY, statut TEXT NOT NULL, version INTEGER NOT NULL, poids_json TEXT, regles_version TEXT, calcule_le TEXT, calcule_par TEXT, valide_le TEXT, valide_par TEXT, revise_le TEXT)`),
env.DB.prepare(`CREATE TABLE IF NOT EXISTS sante_mensuel (mois TEXT NOT NULL, version INTEGER NOT NULL, magasin_code TEXT NOT NULL, magasin_libelle TEXT, animateur TEXT, score INTEGER, couverture REAL, sous_scores_json TEXT, exclusions_json TEXT, neutralisations_json TEXT, entrees_json TEXT, created_at TEXT, PRIMARY KEY (mois, version, magasin_code))`),
env.DB.prepare(`CREATE TABLE IF NOT EXISTS sante_mensuel_neutralisations (id INTEGER PRIMARY KEY AUTOINCREMENT, mois TEXT NOT NULL, magasin_code TEXT NOT NULL, dimension TEXT NOT NULL, motif TEXT, statut TEXT NOT NULL, origine TEXT, propose_par TEXT, propose_le TEXT, decide_par TEXT, decide_le TEXT)`),
env.DB.prepare(`CREATE TABLE IF NOT EXISTS sante_mensuel_journal (id INTEGER PRIMARY KEY AUTOINCREMENT, mois TEXT NOT NULL, magasin_code TEXT, action TEXT NOT NULL, detail TEXT, motif TEXT, auteur TEXT, le TEXT)`),
]);
}

async function santeJournal(env, mois, action, { magasin = null, detail = null, motif = null, auteur = null } = {}) {
await env.DB.prepare(`INSERT INTO sante_mensuel_journal (mois, magasin_code, action, detail, motif, auteur, le) VALUES (?, ?, ?, ?, ?, ?, ?)`)
.bind(mois, magasin, action, detail ? (typeof detail === 'string' ? detail : JSON.stringify(detail)) : null, motif, auteur, new Date().toISOString()).run();
}

// Collecte des données du mois et calcul des 10 sous-scores bruts (avant
// neutralisation). `figes` = { [code]: { avis, effTheo } } repris du premier
// calcul du mois. Une requête groupée par source, jamais par magasin.
async function collecterSanteMensuel(env, mois, stores, figes, opts = {}) {
const debut = mois + '-01';
const fin = santeFinMois(mois);
const moisM1 = santeMoisDecale(mois, -1);
const moisM2 = santeMoisDecale(mois, -2);
const q = async (sql, ...b) => { const { results } = await env.DB.prepare(sql).bind(...b).all(); return results || []; };
const qRh = (nom, sql, ...b) => lectureRhEnCache(env, nom, sql, b);
await ensureRhEtp(env);

const [bilans, notes, rhRows, rhElig, entretiens, lancements, kaizens, ratings, fermetures] = await Promise.all([
q(`SELECT id, magasin_code, date, ca_annuel, data_json FROM (
SELECT id, magasin_code, date, ca_annuel, data_json, ROW_NUMBER() OVER (PARTITION BY magasin_code ORDER BY date DESC, id DESC) AS rn
FROM bilans WHERE date >= ? AND date <= ?) WHERE rn = 1`, debut, fin),
q(`SELECT magasin_code, tache, note FROM notes_equipe WHERE annee = ? AND (date_controle IS NULL OR date_controle = '' OR date_controle <= ?)`, Number(mois.slice(0, 4)), fin),
qRh('mensuel-absences-etp', `SELECT es.mois AS mois, es.code_site AS code_site, SUM(es.poids * ${RH_COEF_ETP_SQL}) AS eff_total,
SUM(CASE WHEN a.longue_duree = 1 THEN es.poids * ${RH_COEF_ETP_SQL} ELSE 0 END) AS eff_ld,
SUM(a.jours_groupe_a * es.poids) AS ga, SUM(a.jours_ouvres_theoriques * es.poids) AS th
FROM rh_effectif_site_mensuel es JOIN rh_agenda_mensuel a ON a.mois = es.mois AND a.matricule = es.matricule
WHERE es.site_reconnu = 1 AND es.mois >= ? AND es.mois <= ? GROUP BY es.mois, es.code_site`, santeMoisDecale(mois, -6), mois),
qRh('mensuel-eligibles', `SELECT es.mois AS mois, es.code_site AS code_site, es.matricule AS matricule, em.poste AS poste, em.prenom AS prenom, em.nom AS nom, a.longue_duree AS longue_duree
FROM rh_effectif_site_mensuel es JOIN rh_effectif_mensuel em ON em.mois = es.mois AND em.matricule = es.matricule
LEFT JOIN rh_agenda_mensuel a ON a.mois = es.mois AND a.matricule = es.matricule
WHERE es.site_reconnu = 1
AND es.mois = (SELECT MAX(mois) FROM rh_effectif_site_mensuel WHERE mois <= ?)`, mois),
q(`SELECT DISTINCT magasin_code, collaborateur_matricule FROM entretiens_manager
WHERE date >= ? AND date <= ? AND type IN (${TYPES_ENTRETIENS_COMPTES.map(() => '?').join(',')}) AND collaborateur_matricule IS NOT NULL`,
debut, fin, ...TYPES_ENTRETIENS_COMPTES),
q(`SELECT magasin_code, COUNT(DISTINCT date) AS jours FROM lancements_journee WHERE date >= ? AND date <= ? GROUP BY magasin_code`, debut, fin),
q(`SELECT magasin_code, score, score_max, closed FROM kaizen_audits WHERE mois = ?`, mois),
q(`SELECT magasin_code, rating, reviews_count, updated_at FROM google_ratings`),
getFermeturesReseau(env),
]);
// PEDLV : tous les envois conservés (24 mois), dernier envoi dont la période = M (D3).
await ensureRetentionColumns(env);
const pedlvRows = await q(`SELECT id, magasin, code_magasin, periode, date_extraction, indicateurs_json, created_at FROM store_stats
WHERE created_at >= ? ORDER BY id ASC`, santeMoisDecale(mois, -1) + '-01');
const aliasResolution = await getStoreStatsAliasResolution(env);
const storesByCode = new Map(stores.map(s => [s.code, s]));
const pedlvParCle = {};
for (const r of pedlvRows) {
if (santePeriodePedlvVersMois(r.periode) !== mois) continue;
pedlvParCle[resolveStoreStatsKey(r, aliasResolution, storesByCode)] = r; // ordre croissant : le dernier gagne
}

const bilanParCode = {}; bilans.forEach(r => { bilanParCode[r.magasin_code] = r; });
const notesParCode = {};
notes.forEach(n => { ((notesParCode[n.magasin_code] ??= {})[n.tache] ??= []).push(n.note); });
const rh = {};
rhRows.forEach(r => { (rh[r.code_site] ??= {})[r.mois] = { effectifDispo: (r.eff_total || 0) - (r.eff_ld || 0), effectifTotal: r.eff_total || 0, taux: r.th > 0 ? r.ga / r.th : null }; });
const rhMoisEligibles = rhElig.length ? rhElig[0].mois : null;
const rhImportPresent = rhRows.some(r => r.mois === mois);
const motifRhAbsent = rhImportPresent ? 'Aucun salarié rattaché à ce magasin dans l\'import RH du mois' : 'Import RH du mois absent';
const eligibles = rhEligiblesParMagasin(rhElig, stores); // hors manager (08/10)
const absBilan = await getAbsencesLdBilans(env, mois);
const vus = {}; entretiens.concat(await entretiensAnnuelsSignes(env, mois)).forEach(r => { const m = normMatricule(r.collaborateur_matricule); if (m) (vus[r.magasin_code] ??= new Set()).add(m); });
const lancParCode = {}; lancements.forEach(r => { lancParCode[r.magasin_code] = r.jours; });
const kaizenParCode = {}; kaizens.forEach(r => { kaizenParCode[r.magasin_code] = r; });
const ratingParCode = {}; ratings.forEach(r => { ratingParCode[r.magasin_code] = r; });
const fermSet = fermeturesReseauSet(fermetures);
// Mois écoulé : tous les jours ouverts du mois. Mois en cours (aperçu) : jours
// ouverts écoulés jusqu'à hier (même règle que le score de pilotage, 03/10 —
// cas Bonneuil : 2 lancements sur 2 jours écoulés affichaient 7 %).
const joursOuvertsDe = joursAttendusParMagasin(mois, fermSet);
const finMs = Date.parse(fin + 'T23:59:59Z');

// 06/11/2026 (règle d'Olivier) : sans bilan de passage dans le mois, Actions et Positionnement reprennent
// les sous-scores du dernier mois VALIDÉ où ils ont été mesurés (un bilan existait), au lieu d'être neutralisés.
const repriseBilan = {};
try {
  const anc = await q(`SELECT s.mois AS mois, s.magasin_code AS code, s.sous_scores_json AS sous, s.entrees_json AS entrees
    FROM sante_mensuel s JOIN sante_mensuel_mois m ON m.mois = s.mois AND m.version = s.version
    WHERE m.statut = 'valide' AND s.mois < ? ORDER BY s.mois DESC`, mois);
  for (const r of anc) {
    if (repriseBilan[r.code]) continue;
    let e = {}, so = {}; try { e = JSON.parse(r.entrees || '{}'); so = JSON.parse(r.sous || '{}'); } catch (x) { continue; }
    if (!e.bilan || so.actions == null || so.positionnement == null) continue;
    repriseBilan[r.code] = { mois: r.mois, actions: so.actions, positionnement: so.positionnement, bilan: e.bilan };
  }
} catch (e) { console.error('Reprise bilan (score santé) :', e); }
const posSuivi = await positionnementsSuivi(mois);

return stores.map(store => {
const code = store.code;
const fige = (figes && figes[code]) || null;
const sous = {}; const exclusions = {}; const entrees = {}; const propositions = [];

// Actions + Positionnement : dernier bilan de passage daté dans le mois.
const b = bilanParCode[code];
if (b) {
let data = {}; try { data = JSON.parse(b.data_json || '{}'); } catch (e) {}
const actions = Array.isArray(data.actions) ? data.actions : [];
const reportees = actions.filter(a => a && a._fromPrevious);
const penalite = reportees.reduce((acc, a) => acc + (a._status === 'todo' ? 25 : 15), 0);
sous.actions = Math.max(0, 100 - penalite);
const pos = toNumOrNull(b.ca_annuel);
sous.positionnement = pos === null ? 0 : Math.max(0, Math.min(100, pos));
entrees.bilan = { id: b.id, date: b.date, actionsReportees: reportees.length, actionsAFaire: reportees.filter(a => a._status === 'todo').length, positionnementAnnuel: pos };
} else if (repriseBilan[code]) {
const rp = repriseBilan[code];
sous.actions = rp.actions; sous.positionnement = rp.positionnement;
entrees.bilan = null;
entrees.bilanRepris = { mois: rp.mois, id: rp.bilan.id, date: rp.bilan.date };
} else {
sous.actions = 0; sous.positionnement = 0;
entrees.bilan = null;
propositions.push({ dimension: 'actions', motif: 'Aucun bilan de passage dans le mois' });
propositions.push({ dimension: 'positionnement', motif: 'Aucun bilan de passage dans le mois' });
}
// Positionnement : Suivi Stats prioritaire sur le bilan (13/11/2026)
const posS = posSuivi && posSuivi.parCode[String(code)];
if (posS != null) {
sous.positionnement = Math.max(0, Math.min(100, posS));
entrees.positionnement = { source: 'suivi-stats', mois: posSuivi.mois, valeur: posS };
const iP = propositions.findIndex(x => x.dimension === 'positionnement'); if (iP >= 0) propositions.splice(iP, 1);
}

// Équipe : niveau Évaluation équipe au dernier jour du mois (moyenne des
// 3 meilleures notes par tâche, puis moyenne des tâches — règle du pilotage).
const taches = notesParCode[code];
if (taches) {
const moyennes = Object.values(taches).map(arr => { const t = [...arr].sort((x, y) => y - x).slice(0, 3); return t.reduce((s, n) => s + n, 0) / t.length; });
const niveau = santeArrondi1(moyennes.reduce((s, m) => s + m, 0) / moyennes.length);
sous.equipe = Math.max(0, Math.min(100, (niveau / 10) * 100));
entrees.equipe = { niveau, nbTaches: moyennes.length };
} else { sous.equipe = 0; entrees.equipe = null; }

// Effectif + Absentéisme (03/10, règle d'Olivier) :
// - Effectif = effectif saisi dans le bilan de passage du mois (eff_opt + eff_audio)
//   s'il existe, sinon effectif disponible de l'import RH du mois (hors longue
//   durée), comparé à eff_theo (figé au 1er calcul). Sur-effectif : 100 − 25 × écart ;
//   sous-effectif RH soutenu sur 3 mois consécutifs : 100 + 25 × écart moyen ; pire des deux.
// - Absentéisme = taux de l'import RH du mois.
// APERÇU uniquement (mois en cours, import RH pas encore fait) : le dernier import
// RH disponible remplace celui du mois, signalé « indicatif ».
const effTheo = fige && fige.effTheo !== undefined ? fige.effTheo : store.effTheo;
entrees.effTheo = effTheo;
const rhM = rh[code] && rh[code][mois];
let moisRhRef = rhM ? mois : null;
if (!rhM && opts.apercu) {
const moisRh = Object.keys(rh[code] || {}).filter(m => m <= mois).sort();
moisRhRef = moisRh.length ? moisRh[moisRh.length - 1] : null;
}
const rRef = moisRhRef ? rh[code][moisRhRef] : null;
const indicatif = !!(rRef && moisRhRef !== mois);
entrees.rh = moisRhRef ? { mois: moisRhRef, indicatif } : null;

if (rRef && rRef.taux !== null) {
sous.absenteisme = santeArrondi1(Math.max(0, 100 - rRef.taux * 100));
entrees.absenteisme = { tauxPct: santeArrondi1(rRef.taux * 100), rhMois: moisRhRef, indicatif };
} else if (rRef) { sous.absenteisme = null; exclusions.absenteisme = 'Jours ouvrés théoriques nuls'; }
else { sous.absenteisme = null; exclusions.absenteisme = opts.apercu ? 'Aucun import RH disponible' : motifRhAbsent; }

let effBilan = null;
if (b) { try { const mg = (JSON.parse(b.data_json || '{}').magasin) || {}; const o = toNumOrNull(mg.eff_opt), a = toNumOrNull(mg.eff_audio); if (o !== null && a !== null) effBilan = o + a; } catch (e) {} }
if (effTheo === null || effTheo === undefined) { sous.effectif = null; exclusions.effectif = 'Effectif théorique non renseigné'; }
else if (effBilan === null && !rRef) { sous.effectif = null; exclusions.effectif = opts.apercu ? 'Ni bilan du mois ni import RH disponible' : 'Ni effectif saisi dans un bilan du mois, ni ' + motifRhAbsent.charAt(0).toLowerCase() + motifRhAbsent.slice(1); }
else {
const base = effBilan !== null ? effBilan : rRef.effectifDispo;
const delta = santeArrondi1(base - effTheo);
let score = delta <= 0 ? 100 : Math.max(0, 100 - delta * 25);
let soutenu = false, ecartMoyen = null;
if (rRef) {
const r1 = rh[code][santeMoisDecale(moisRhRef, -1)], r2 = rh[code][santeMoisDecale(moisRhRef, -2)];
if (r1 && r2) {
const ecarts = [r2, r1, rRef].map(x => x.effectifDispo - effTheo);
if (ecarts.every(e => e < 0)) { soutenu = true; ecartMoyen = santeArrondi1(ecarts.reduce((s, e) => s + e, 0) / 3); score = Math.min(score, Math.max(0, 100 + ecartMoyen * 25)); }
}
}
sous.effectif = score;
entrees.effectif = { effectif: santeArrondi1(base), delta, sousEffectifSoutenu: soutenu, ecartMoyen3Mois: ecartMoyen,
source: effBilan !== null ? 'bilan' : 'rh', bilanDate: effBilan !== null ? b.date : null, rhMois: effBilan !== null ? null : moisRhRef,
indicatif: effBilan === null && indicatif };
}

// PEDLV : dernier envoi de la période M (D3).
const p = pedlvParCle[normalizeName(store.libelle)];
const resume = p ? computePedlvSummary(p) : null;
if (resume && resume.total) {
sous.pedlv = Math.max(0, 100 - (resume.rouge / resume.total) * 100);
entrees.pedlv = { envoiId: p.id, envoyeLe: p.created_at, periode: p.periode, dateExtraction: p.date_extraction, rouges: resume.rouge, total: resume.total };
} else { sous.pedlv = 0; entrees.pedlv = null; }

// Avis Google (D4) : note figée au premier calcul du mois.
const avis = fige && fige.avis !== undefined ? fige.avis : (ratingParCode[code] ? { rating: ratingParCode[code].rating, reviews: ratingParCode[code].reviews_count, majLe: ratingParCode[code].updated_at } : null);
entrees.avis = avis;
if (avis && avis.rating) {
sous.avis = Math.max(0, Math.min(100, (Number(avis.rating) / 5) * 100));
const maj = avis.majLe ? Date.parse(String(avis.majLe).includes('T') ? avis.majLe : String(avis.majLe).replace(' ', 'T') + 'Z') : NaN;
if (!isNaN(maj) && (finMs - maj) / 86400000 > SANTE_AVIS_PERIME_JOURS) propositions.push({ dimension: 'avis', motif: 'Note Google non rafraîchie depuis plus de ' + SANTE_AVIS_PERIME_JOURS + ' jours' });
} else { sous.avis = null; exclusions.avis = 'Pas de note Google disponible'; }

// Kaizen : score du mois M (/score max → /100).
const k = kaizenParCode[code];
if (k && k.score_max) { sous.kaizen = Math.max(0, Math.min(100, (k.score / k.score_max) * 100)); entrees.kaizen = { score: k.score, scoreMax: k.score_max, cloture: !!k.closed }; }
else { sous.kaizen = 0; entrees.kaizen = null; }
if (!store.concept) propositions.push({ dimension: 'kaizen', motif: 'Magasin non éligible Kaizen (concept non renseigné)' });

// Entretiens : collaborateurs RH du mois (hors manager), moins les absences
// longue durée (bilan de passage, sinon RH), vus dans le mois (08/10).
if (!rhMoisEligibles) { sous.entretiens = null; exclusions.entretiens = 'Aucun import RH disponible'; }
else {
const eg = eligibles[code];
const elig = eg ? eg.eligibles : new Set();
const att = entretiensAttendus(eg, absBilan[code]);
if (!elig.size) { sous.entretiens = null; exclusions.entretiens = 'Aucun collaborateur éligible (RH ' + rhMoisEligibles + ')'; }
else if (!att.attendus) { sous.entretiens = null; exclusions.entretiens = 'Tout l\'effectif est en absence longue durée (' + att.absLd + ')'; }
else {
const v = vus[code] || new Set(); let n = 0; elig.forEach(m => { if (v.has(normMatricule(m))) n++; });
// 25/11/2026 (cas Écoles) : un collaborateur déclaré en absence longue durée mais vu quand même
// compte au numérateur ET au dénominateur (3/3 au lieu de 2/2) ; le taux reste plafonné à 100 %.
const attendusAff = Math.max(att.attendus, n);
sous.entretiens = Math.min(100, Math.round((n / att.attendus) * 100));
entrees.entretiens = { eligibles: attendusAff, effectifHorsManager: att.effectif, absencesLongueDuree: att.absLd, sourceAbsences: att.source, vus: n, rhMois: rhMoisEligibles };
}
}

// Lancements : jours lancés / jours ouverts du mois.
const joursOuverts = joursOuvertsDe(store);
const joursLances = lancParCode[code] || 0;
sous.lancements = joursOuverts ? Math.min(100, Math.round((joursLances / joursOuverts) * 100)) : 0;
entrees.lancements = { joursLances, joursOuverts };

for (const d of SANTE_DIMS) if (typeof sous[d] === 'number') sous[d] = santeArrondi1(sous[d]);
return { code, libelle: store.libelle, animateur: store.animateur || null, sous, exclusions, entrees, propositions, figes: { avis, effTheo } };
});
}

function santeScoreFinal(sous, exclusions, neutralisees, poids) {
if (neutralisees.has('*')) return { score: null, couverture: 0 };
let total = 0, possible = 0, totalPoids = 0;
for (const d of SANTE_DIMS) {
const p = Number(poids[d]) || 0;
totalPoids += p;
if (neutralisees.has(d) || sous[d] === null || sous[d] === undefined || exclusions[d]) continue;
total += sous[d] * p; possible += p;
}
const couverture = totalPoids ? possible / totalPoids : 0;
if (!possible || couverture < SANTE_SEUIL_COUVERTURE) return { score: null, couverture: santeArrondi1(couverture * 100) };
return { score: Math.round(total / possible), couverture: santeArrondi1(couverture * 100) };
}

async function santeNeutralisationsAppliquees(env, mois) {
const { results } = await env.DB.prepare(`SELECT id, magasin_code, dimension, motif, origine, propose_par, decide_par, decide_le FROM sante_mensuel_neutralisations WHERE mois = ? AND statut = 'appliquee'`).bind(mois).all();
const map = {};
(results || []).forEach(r => { (map[r.magasin_code] ??= {})[r.dimension] = { id: r.id, motif: r.motif, origine: r.origine, proposePar: r.propose_par, par: r.decide_par, le: r.decide_le }; });
return map;
}

// Écrit une nouvelle version complète du mois (lignes = résultat de collecterSanteMensuel
// ou copie de la version précédente). Une seule requête groupée (batch).
async function santeEcrireVersion(env, mois, lignes, poids, auteur, opts = {}) {
const etat = await env.DB.prepare(`SELECT * FROM sante_mensuel_mois WHERE mois = ?`).bind(mois).first();
const version = etat ? etat.version + 1 : 1;
const neutra = await santeNeutralisationsAppliquees(env, mois);
const now = new Date().toISOString();
const stmts = lignes.map(l => {
const n = neutra[l.code] || {};
const { score, couverture } = santeScoreFinal(l.sous, l.exclusions, new Set(Object.keys(n)), poids);
return env.DB.prepare(`INSERT INTO sante_mensuel (mois, version, magasin_code, magasin_libelle, animateur, score, couverture, sous_scores_json, exclusions_json, neutralisations_json, entrees_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
.bind(mois, version, l.code, l.libelle, l.animateur, score, couverture, JSON.stringify(l.sous), JSON.stringify(l.exclusions || {}), JSON.stringify(n), JSON.stringify({ ...l.entrees, _figes: l.figes }), now);
});
if (etat) {
stmts.push(env.DB.prepare(`UPDATE sante_mensuel_mois SET version = ?, calcule_le = ?, calcule_par = ?, revise_le = CASE WHEN statut = 'valide' THEN ? ELSE revise_le END WHERE mois = ?`).bind(version, now, auteur, now, mois));
} else {
stmts.push(env.DB.prepare(`INSERT INTO sante_mensuel_mois (mois, statut, version, poids_json, regles_version, calcule_le, calcule_par) VALUES (?, 'provisoire', ?, ?, ?, ?, ?)`).bind(mois, version, JSON.stringify(poids), SANTE_REGLES_VERSION, now, auteur));
}
for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
return version;
}

async function santeLignesVersion(env, mois, version) {
const { results } = await env.DB.prepare(`SELECT * FROM sante_mensuel WHERE mois = ? AND version = ?`).bind(mois, version).all();
return (results || []).map(r => {
let entrees = {}; try { entrees = JSON.parse(r.entrees_json || '{}'); } catch (e) {}
const figes = entrees._figes || null; delete entrees._figes;
return {
code: r.magasin_code, libelle: r.magasin_libelle, animateur: r.animateur, score: r.score, couverture: r.couverture,
sous: JSON.parse(r.sous_scores_json || '{}'), exclusions: JSON.parse(r.exclusions_json || '{}'),
neutralisations: JSON.parse(r.neutralisations_json || '{}'), entrees, figes,
};
});
}

// Calcul (ou recalcul) complet d'un mois à partir des données. Crée une version.
async function calculerSanteMensuel(env, mois, auteur, motif) {
await ensureSanteMensuelTables(env);
const etat = await env.DB.prepare(`SELECT * FROM sante_mensuel_mois WHERE mois = ?`).bind(mois).first();
const stores = (await getMagasinsServerSide()).filter(s => s.code);
let poids, figes = null;
if (etat) {
poids = JSON.parse(etat.poids_json || '{}');
figes = {};
(await santeLignesVersion(env, mois, etat.version)).forEach(l => { if (l.figes) figes[l.code] = l.figes; });
} else {
poids = await getHealthWeights(env);
}
const lignes = await collecterSanteMensuel(env, mois, stores, figes);
// Propositions automatiques : créées une seule fois par (magasin, dimension)
// tant qu'aucune décision n'existe déjà.
const { results: existantes } = await env.DB.prepare(`SELECT magasin_code, dimension FROM sante_mensuel_neutralisations WHERE mois = ?`).bind(mois).all();
const deja = new Set((existantes || []).map(r => r.magasin_code + '|' + r.dimension));
const now = new Date().toISOString();
const nouvelles = [];
lignes.forEach(l => l.propositions.forEach(p => {
if (deja.has(l.code + '|' + p.dimension)) return;
deja.add(l.code + '|' + p.dimension);
nouvelles.push(env.DB.prepare(`INSERT INTO sante_mensuel_neutralisations (mois, magasin_code, dimension, motif, statut, origine, propose_par, propose_le) VALUES (?, ?, ?, ?, 'proposee', 'auto', 'Système', ?)`).bind(mois, l.code, p.dimension, p.motif, now));
}));
for (let i = 0; i < nouvelles.length; i += 50) await env.DB.batch(nouvelles.slice(i, i + 50));
const version = await santeEcrireVersion(env, mois, lignes, poids, auteur);
await santeJournal(env, mois, etat ? (etat.statut === 'valide' ? 'revision_recalcul' : 'recalcul') : 'calcul', { detail: { version, magasins: lignes.length, propositionsAuto: nouvelles.length }, motif: motif || null, auteur });
return version;
}

// Recalcule seulement les scores finaux (mêmes sous-scores, mêmes entrées)
// après un changement de neutralisation — nouvelle version, sans relire les données.
async function santeReappliquer(env, mois, auteur) {
const etat = await env.DB.prepare(`SELECT * FROM sante_mensuel_mois WHERE mois = ?`).bind(mois).first();
if (!etat) return null;
const lignes = (await santeLignesVersion(env, mois, etat.version)).map(l => ({ ...l, entrees: l.entrees }));
return santeEcrireVersion(env, mois, lignes, JSON.parse(etat.poids_json || '{}'), auteur);
}

// Cron du 1er : calcul provisoire du mois écoulé, uniquement s'il n'existe pas encore.
async function calculerSanteMensuelProvisoireCron(env) {
await ensureSanteMensuelTables(env);
const mois = santeMoisDecale(parisTodayIso().slice(0, 7), -1);
const etat = await env.DB.prepare(`SELECT mois FROM sante_mensuel_mois WHERE mois = ?`).bind(mois).first();
if (etat) return;
await calculerSanteMensuel(env, mois, 'Calcul automatique (1er du mois)');
}

// ===========================================================================
// 08/11/2026 (règles d'Olivier) : SCORE SANTÉ ANNUEL, calculé à la volée (rien
// n'est enregistré) à partir des mois VALIDÉS de l'année civile, dès janvier.
// - Critères réévalués chaque mois : moyenne des sous-scores mensuels où la
//   dimension a été comptée (un mois où elle est neutralisée ou exclue est
//   retiré de la moyenne, pas compté 0).
// - Équipe : niveau du dernier mois validé où elle est comptée (le mensuel
//   cumule déjà tous les contrôles depuis le 1er janvier).
// - Mois « pas de score » (couverture < 50 %) ou magasin neutralisé en entier :
//   mois exclu pour ce magasin.
// - Poids : ceux du dernier mois validé de l'année. Seuil de 50 % inchangé.
// ===========================================================================
// 12/11/2026 (règle d'Olivier) : le niveau d'équipe est un cumul depuis la 1re évaluation
// de l'année (3 meilleures notes par tâche, puis moyenne des tâches), lu DIRECTEMENT dans
// les notes jusqu'à `fin` (AAAA-MM-JJ) : même calcul qu'Évaluation équipe et que le dashboard.
// Les notes importées de l'historique n'ont pas de date de contrôle : elles comptent toujours (12/11).
async function santeNiveauxEquipe(env, annee, fin) {
const { results } = await env.DB.prepare(`SELECT magasin_code, tache, note, date_controle FROM notes_equipe WHERE annee = ? AND (date_controle IS NULL OR date_controle = '' OR date_controle <= ?)`).bind(annee, fin).all();
const par = {};
for (const n of (results || [])) {
if (n.note === null || n.note === undefined) continue;
const m = (par[n.magasin_code] ??= { taches: {}, dernier: null });
(m.taches[n.tache] ??= []).push(Number(n.note));
if (n.date_controle && (!m.dernier || String(n.date_controle) > m.dernier)) m.dernier = String(n.date_controle);
}
const out = {};
for (const [code, m] of Object.entries(par)) {
const moyennes = Object.values(m.taches).map(arr => { const t = [...arr].sort((x, y) => y - x).slice(0, 3); return t.reduce((a, b) => a + b, 0) / t.length; });
if (!moyennes.length) continue;
out[code] = { niveau: santeArrondi1(moyennes.reduce((a, b) => a + b, 0) / moyennes.length), nbTaches: moyennes.length, dernierControle: m.dernier };
}
return out;
}

// Mois NON validé : le sous-score Équipe est remplacé par le niveau lu en direct (notes
// jusqu'à la fin du mois). Un mois validé n'est jamais modifié (règle d'Olivier, 12/11).
function santeRafraichirEquipe(lignes, niveaux) {
let change = false;
const out = lignes.map(l => {
const e = niveaux[l.code]; if (!e) return l;
const sousEq = Math.max(0, Math.min(100, (e.niveau / 10) * 100));
const ancien = l.entrees && l.entrees.equipe ? l.entrees.equipe.niveau : null;
if (l.sous && l.sous.equipe === sousEq && ancien === e.niveau) return l;
change = true;
return { ...l, sous: { ...l.sous, equipe: sousEq }, entrees: { ...l.entrees, equipe: { niveau: e.niveau, nbTaches: e.nbTaches, dernierControle: e.dernierControle } } };
});
return { lignes: out, change };
}

async function santeAnnuel(env, annee, stores, jusqua = null) {
// jusqua (AAAA-MM, facultatif) : score annuel « à fin de ce mois » (Suivi Stats fige le score du mois traité).
const debut = annee + '-01', fin = (jusqua && /^\d{4}-\d{2}$/.test(jusqua) && jusqua.slice(0, 4) === String(annee)) ? jusqua : annee + '-12';
const { results: moisRows } = await env.DB.prepare(`SELECT * FROM sante_mensuel_mois WHERE statut = 'valide' AND mois >= ? AND mois <= ? ORDER BY mois`).bind(debut, fin).all();
const moisValides = moisRows || [];
if (!moisValides.length) return { moisValides: [], poids: null, poidsMois: null, magasins: [] };
const dernier = moisValides[moisValides.length - 1];
const poids = JSON.parse(dernier.poids_json || '{}');
const { results: rows } = await env.DB.prepare(`SELECT s.* FROM sante_mensuel s JOIN sante_mensuel_mois m ON m.mois = s.mois AND m.version = s.version
WHERE m.statut = 'valide' AND s.mois >= ? AND s.mois <= ? ORDER BY s.mois`).bind(debut, fin).all();
const parCode = {};
for (const r of (rows || [])) {
let sous = {}, exclusions = {}, neutralisations = {};
try { sous = JSON.parse(r.sous_scores_json || '{}'); exclusions = JSON.parse(r.exclusions_json || '{}'); neutralisations = JSON.parse(r.neutralisations_json || '{}'); } catch (e) { continue; }
let entrees = {}; try { entrees = JSON.parse(r.entrees_json || '{}'); } catch (e) { }
(parCode[r.magasin_code] ??= []).push({ mois: r.mois, score: r.score, couverture: r.couverture, libelle: r.magasin_libelle, animateur: r.animateur, sous, exclusions, neutralisations, entrees });
}
const storesMap = new Map(stores.map(s => [s.code, s]));
// 12/11/2026 : Équipe = niveau au dernier contrôle remonté (notes jusqu'à la fin de `jusqua`, sinon à ce jour).
const niveauxEq = await santeNiveauxEquipe(env, annee, (jusqua && fin === jusqua) ? santeFinMois(jusqua) : annee + '-12-31');
const magasins = [];
for (const [code, lignes] of Object.entries(parCode)) {
const st = storesMap.get(code) || {};
const derniereLigne = lignes[lignes.length - 1];
const moisScores = lignes.map(l => ({ mois: l.mois, score: l.score ?? null, couverture: l.couverture ?? null, entier: !!l.neutralisations['*'] }));
const retenus = lignes.filter(l => !l.neutralisations['*'] && l.score !== null && l.score !== undefined);
const sous = {}, exclusions = {}, detail = {};
const eqDirect = niveauxEq[code] || null;
const derniereRetenue = retenus[retenus.length - 1];
for (const d of SANTE_DIMS) {
if (d === 'equipe' && eqDirect && derniereRetenue && !derniereRetenue.neutralisations[d]) {
sous[d] = Math.max(0, Math.min(100, (eqDirect.niveau / 10) * 100));
detail[d] = { mode: 'direct', nbMois: retenus.length, mois: [], niveau: eqDirect.niveau, dernierControle: eqDirect.dernierControle };
continue;
}
const comptes = retenus.filter(l => !l.neutralisations[d] && !l.exclusions[d] && l.sous[d] !== null && l.sous[d] !== undefined);
if (!comptes.length) {
sous[d] = null;
exclusions[d] = retenus.length ? 'Jamais comptée sur les mois retenus' : 'Aucun mois retenu';
detail[d] = { mode: d === 'equipe' ? 'dernier' : 'moyenne', nbMois: 0, mois: [] };
continue;
}
if (d === 'equipe') {
const l = comptes[comptes.length - 1];
sous[d] = Number(l.sous[d]);
detail[d] = { mode: 'dernier', nbMois: comptes.length, mois: [l.mois] };
} else {
sous[d] = santeArrondi1(comptes.reduce((s, l) => s + Number(l.sous[d]), 0) / comptes.length);
detail[d] = { mode: 'moyenne', nbMois: comptes.length, mois: comptes.map(l => l.mois) };
}
}
const final = retenus.length ? santeScoreFinal(sous, exclusions, new Set(), poids) : { score: null, couverture: 0 };
// 27/12/2026 : entretiens individuels cumulés depuis janvier (collaborateurs vus / attendus, mois par mois, mois validés retenus) : critère « 1 entretien par collaborateur et par mois » dès 2027
const cumulEntretiens = { vus: 0, attendus: 0, nbMois: 0 };
retenus.forEach(l => { const e = l.entrees && l.entrees.entretiens; if (l.neutralisations.entretiens || !e || !(Number(e.eligibles) > 0)) return; cumulEntretiens.vus += Math.min(Number(e.vus) || 0, Number(e.eligibles)); cumulEntretiens.attendus += Number(e.eligibles); cumulEntretiens.nbMois++; });
magasins.push({
code, libelle: st.libelle || derniereLigne.libelle || code, animateur: st.animateur || derniereLigne.animateur || null,
score: final.score, couverture: final.couverture, nbMoisRetenus: retenus.length, nbMoisPresents: lignes.length,
sous, exclusions, detail, moisScores,
niveauEquipe: eqDirect ? eqDirect.niveau : null, dernierControleEquipe: eqDirect ? eqDirect.dernierControle : null,
entretiensCumul: cumulEntretiens.attendus > 0 ? cumulEntretiens : null,
});
}
// Rangs (réseau et par AR) sur tous les magasins notés.
const notes = magasins.filter(m => m.score !== null).sort((a, b) => b.score - a.score);
const rangR = {}, rangA = {}, parAr = {};
notes.forEach((m, i) => { rangR[m.code] = i + 1; (parAr[m.animateur || ''] ??= []).push(m); });
Object.values(parAr).forEach(arr => arr.forEach((m, i) => { rangA[m.code] = i + 1; }));
magasins.forEach(m => { m.rangReseau = rangR[m.code] ?? null; m.rangAr = rangA[m.code] ?? null; });
return { moisValides: moisValides.map(m => ({ mois: m.mois, version: m.version, valideLe: m.valide_le, reviseLe: m.revise_le })), poids, poidsMois: dernier.mois, magasins };
}

async function handleSanteMensuel(request, env, url, corsHeaders) {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
const estOlivier = sessionAr === 'ALL';
const auteur = estOlivier ? 'Olivier' : sessionAr;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
await ensureSanteMensuelTables(env);
const stores = (await getMagasinsServerSide()).filter(s => s.code);
const codesScope = new Set(stores.filter(s => estOlivier || voitMagasin(s, sessionAr)).map(s => s.code));
const moisCourant = parisTodayIso().slice(0, 7);
const moisOk = m => /^\d{4}-(0[1-9]|1[0-2])$/.test(m || '') && m <= moisCourant;

if (request.method === 'GET') {
// 08/11/2026 : score annuel (?annee=AAAA), calculé à la volée sur les mois validés.
const anneeParam = url.searchParams.get('annee');
if (anneeParam) {
if (!/^\d{4}$/.test(anneeParam) || anneeParam > moisCourant.slice(0, 4)) return jsonError('Année invalide', 400, corsHeaders);
const { results: tousMois } = await env.DB.prepare(`SELECT mois, statut, version FROM sante_mensuel_mois ORDER BY mois DESC`).all();
const jusqua = url.searchParams.get('jusqua');
const r = await santeAnnuel(env, Number(anneeParam), stores, jusqua);
return json({
ok: true, annuel: true, annee: Number(anneeParam), jusqua: jusqua || null, estOlivier, moisCourant, reglesVersion: SANTE_REGLES_VERSION,
dims: SANTE_DIMS, poids: r.poids, poidsMois: r.poidsMois, moisValides: r.moisValides, moisCalcules: tousMois || [],
magasins: r.magasins.filter(m => codesScope.has(m.code)),
});
}
const mois = url.searchParams.get('mois') || santeMoisDecale(moisCourant, -1);
if (!moisOk(mois)) return jsonError('Mois invalide', 400, corsHeaders);
const { results: moisCalcules } = await env.DB.prepare(`SELECT mois, statut, version FROM sante_mensuel_mois ORDER BY mois DESC`).all();
const etat = await env.DB.prepare(`SELECT * FROM sante_mensuel_mois WHERE mois = ?`).bind(mois).first();
let lignes, apercu = false, poids;
if (etat) {
lignes = await santeLignesVersion(env, mois, etat.version); poids = JSON.parse(etat.poids_json || '{}');
if (etat.statut !== 'valide') {
const r = santeRafraichirEquipe(lignes, await santeNiveauxEquipe(env, Number(mois.slice(0, 4)), santeFinMois(mois)));
if (r.change) lignes = r.lignes.map(l => ({ ...l, ...santeScoreFinal(l.sous, l.exclusions || {}, new Set(Object.keys(l.neutralisations || {})), poids) }));
}
}
else {
// Aperçu indicatif (mois en cours ou mois non encore calculé) : rien n'est enregistré.
apercu = true; poids = await getHealthWeights(env);
const neutra = await santeNeutralisationsAppliquees(env, mois);
lignes = (await apercuSanteMensuel(env, mois, stores)).map(l => {
const n = neutra[l.code] || {};
return { ...l, neutralisations: n, ...santeScoreFinal(l.sous, l.exclusions, new Set(Object.keys(n)), poids) };
});
}
// Mois précédent (dernière version enregistrée) pour l'évolution ▲/▼.
const etatPrec = await env.DB.prepare(`SELECT * FROM sante_mensuel_mois WHERE mois = ?`).bind(santeMoisDecale(mois, -1)).first();
const prec = {};
if (etatPrec) (await santeLignesVersion(env, etatPrec.mois, etatPrec.version)).forEach(l => { prec[l.code] = l.score; });
const { results: props } = await env.DB.prepare(`SELECT * FROM sante_mensuel_neutralisations WHERE mois = ? AND statut = 'proposee' ORDER BY id`).bind(mois).all();
const libelles = new Map(stores.map(s => [s.code, s]));
const out = {
ok: true, mois, apercu, estOlivier, moisCourant,
statut: etat ? etat.statut : null, version: etat ? etat.version : null,
calculeLe: etat ? etat.calcule_le : null, calculePar: etat ? etat.calcule_par : null,
valideLe: etat ? etat.valide_le : null, validePar: etat ? etat.valide_par : null, reviseLe: etat ? etat.revise_le : null,
reglesVersion: etat ? etat.regles_version : SANTE_REGLES_VERSION, dateLimite: santeDateLimite(mois),
poids, dims: SANTE_DIMS, dimsArAbsent: SANTE_DIMS_AR_ABSENT,
moisCalcules: moisCalcules || [],
magasins: lignes.filter(l => codesScope.has(l.code)).map(l => ({ ...l, scorePrecedent: prec[l.code] ?? null, propositions: undefined, figes: undefined })),
propositions: (props || []).filter(p => codesScope.has(p.magasin_code)).map(p => ({ ...p, libelle: (libelles.get(p.magasin_code) || {}).libelle || p.magasin_code, animateur: (libelles.get(p.magasin_code) || {}).animateur || null })),
};
if (estOlivier && url.searchParams.get('journal') === '1') {
const { results: j } = await env.DB.prepare(`SELECT * FROM sante_mensuel_journal WHERE mois = ? ORDER BY id`).bind(mois).all();
const { results: toutes } = await env.DB.prepare(`SELECT * FROM sante_mensuel_neutralisations WHERE mois = ? ORDER BY id`).bind(mois).all();
out.journal = j || []; out.neutralisationsHistorique = toutes || [];
}
return json(out);
}

// POST : actions.
let body; try { body = await request.json(); } catch (e) { return jsonError('Requête invalide', 400, corsHeaders); }
const { action, mois } = body || {};
if (!moisOk(mois)) return jsonError('Mois invalide', 400, corsHeaders);
const etat = await env.DB.prepare(`SELECT * FROM sante_mensuel_mois WHERE mois = ?`).bind(mois).first();
const valide = etat && etat.statut === 'valide';
const motifRevision = String(body.motifRevision || '').trim();
const exigerOlivier = () => estOlivier ? null : jsonError('Action réservée à Olivier', 403, corsHeaders);
const exigerRevision = () => (valide && !motifRevision) ? jsonError('Mois validé : un motif de révision est obligatoire pour toute modification.', 409, corsHeaders) : null;
const now = new Date().toISOString();

if (action === 'calculer') {
const e = exigerOlivier() || exigerRevision(); if (e) return e;
if (mois >= moisCourant) return jsonError('Le mois en cours ne peut pas être calculé : il n\'est pas terminé.', 400, corsHeaders);
const version = await calculerSanteMensuel(env, mois, auteur, motifRevision || null);
return json({ ok: true, version });
}

if (action === 'neutraliser') {
// Olivier : appliqué directement. AR : proposition, sans effet tant qu'Olivier ne l'a pas validée (D8).
const motif = String(body.motif || '').trim();
if (!motif) return jsonError('Motif obligatoire', 400, corsHeaders);
let codes = Array.isArray(body.magasins) ? body.magasins.map(String) : [];
let dims = Array.isArray(body.dimensions) ? body.dimensions.filter(d => d === '*' || SANTE_DIMS.includes(d)) : [];
if (body.arAbsent) {
codes = stores.filter(s => s.animateur === body.arAbsent).map(s => s.code);
dims = SANTE_DIMS_AR_ABSENT.slice();
}
codes = codes.filter(c => codesScope.has(c));
if (!codes.length || !dims.length) return jsonError('Aucun magasin ou aucune dimension valide', 400, corsHeaders);
if (estOlivier) { const e = exigerRevision(); if (e) return e; }
const statut = estOlivier ? 'appliquee' : 'proposee';
const stmts = [];
for (const c of codes) for (const d of dims) {
stmts.push(env.DB.prepare(`UPDATE sante_mensuel_neutralisations SET statut = 'remplacee', decide_par = ?, decide_le = ? WHERE mois = ? AND magasin_code = ? AND dimension = ? AND statut IN ('proposee', 'appliquee')`).bind(auteur, now, mois, c, d));
stmts.push(env.DB.prepare(`INSERT INTO sante_mensuel_neutralisations (mois, magasin_code, dimension, motif, statut, origine, propose_par, propose_le, decide_par, decide_le) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
.bind(mois, c, d, motif, statut, estOlivier ? 'olivier' : 'ar', auteur, now, estOlivier ? auteur : null, estOlivier ? now : null));
}
for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
await santeJournal(env, mois, estOlivier ? (valide ? 'revision_neutralisation' : 'neutralisation') : 'proposition_ar', { magasin: codes.length === 1 ? codes[0] : null, detail: { magasins: codes, dimensions: dims, arAbsent: body.arAbsent || null }, motif: motifRevision ? motif + ' — révision : ' + motifRevision : motif, auteur });
const version = (estOlivier && etat) ? await santeReappliquer(env, mois, auteur) : null;
return json({ ok: true, statut, version });
}

if (action === 'decider' || action === 'retirer') {
const e = exigerOlivier() || exigerRevision(); if (e) return e;
const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).map(Number).filter(Boolean);
if (!ids.length) return jsonError('Aucune neutralisation indiquée', 400, corsHeaders);
const nouveauStatut = action === 'retirer' ? 'retiree' : (body.accepter ? 'appliquee' : 'refusee');
const statutAttendu = action === 'retirer' ? 'appliquee' : 'proposee';
const stmts = ids.map(id => env.DB.prepare(`UPDATE sante_mensuel_neutralisations SET statut = ?, decide_par = ?, decide_le = ? WHERE id = ? AND mois = ? AND statut = ?`).bind(nouveauStatut, auteur, now, id, mois, statutAttendu));
for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
await santeJournal(env, mois, (valide ? 'revision_' : '') + (action === 'retirer' ? 'retrait_neutralisation' : (body.accepter ? 'proposition_acceptee' : 'proposition_refusee')), { detail: { ids }, motif: motifRevision || null, auteur });
const version = (etat && nouveauStatut !== 'refusee') ? await santeReappliquer(env, mois, auteur) : null;
return json({ ok: true, version });
}

if (action === 'supprimer') {
// 03/10 : suppression complète d'un mois NON validé (essais) — versions,
// neutralisations et propositions. Le journal est conservé (trace de la suppression).
const e = exigerOlivier(); if (e) return e;
if (!etat) return jsonError('Ce mois n\'est pas calculé.', 400, corsHeaders);
if (valide) return jsonError('Un mois validé ne peut pas être supprimé.', 409, corsHeaders);
await env.DB.batch([
env.DB.prepare(`DELETE FROM sante_mensuel WHERE mois = ?`).bind(mois),
env.DB.prepare(`DELETE FROM sante_mensuel_neutralisations WHERE mois = ?`).bind(mois),
env.DB.prepare(`DELETE FROM sante_mensuel_mois WHERE mois = ?`).bind(mois),
]);
await santeJournal(env, mois, 'suppression', { detail: { versionSupprimee: etat.version }, auteur });
return json({ ok: true });
}

if (action === 'valider') {
const e = exigerOlivier(); if (e) return e;
if (!etat) return jsonError('Mois non calculé : lance d\'abord le calcul.', 400, corsHeaders);
if (valide) return jsonError('Mois déjà validé.', 409, corsHeaders);
const { results: enAttente } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM sante_mensuel_neutralisations WHERE mois = ? AND statut = 'proposee'`).bind(mois).all();
if (enAttente[0].n > 0) return jsonError(enAttente[0].n + ' proposition(s) de neutralisation en attente : accepte-les ou refuse-les avant de valider.', 409, corsHeaders);
const { results: rhCount } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM rh_agenda_mensuel WHERE mois = ?`).bind(mois).all();
const motifSansRh = String(body.motifSansRh || '').trim();
if (!rhCount[0].n && !motifSansRh) return jsonError('RH_ABSENT', 409, corsHeaders);
// 12/11/2026 : le niveau d'équipe affiché avant validation est celui lu en direct ; on le fige tel quel.
let versionValidee = etat.version;
const rafr = santeRafraichirEquipe(await santeLignesVersion(env, mois, etat.version), await santeNiveauxEquipe(env, Number(mois.slice(0, 4)), santeFinMois(mois)));
if (rafr.change) versionValidee = await santeEcrireVersion(env, mois, rafr.lignes, JSON.parse(etat.poids_json || '{}'), auteur);
await env.DB.prepare(`UPDATE sante_mensuel_mois SET statut = 'valide', valide_le = ?, valide_par = ? WHERE mois = ?`).bind(now, auteur, mois).run();
await santeJournal(env, mois, 'validation', { detail: { version: versionValidee, niveauEquipeActualise: rafr.change }, motif: motifSansRh ? 'Validé sans import RH : ' + motifSansRh : null, auteur });
return json({ ok: true });
}

return jsonError('Action inconnue', 400, corsHeaders);
}

// 20/12/2026 (fermetures par pays) : colonne `pays` (vide = tous les pays ; sinon le pays du référentiel en majuscules,
// ex. ISRAEL, ESPAGNE). Créée à la demande, les fermetures déjà saisies restent valables pour tous les pays.
let _fermPaysColonne = false;
async function assurerColonnePaysFermetures(env) {
  if (_fermPaysColonne || !env.DB) return;
  try { await env.DB.prepare(`ALTER TABLE fermetures_reseau ADD COLUMN pays TEXT`).run(); } catch (e) { /* déjà présente */ }
  _fermPaysColonne = true;
}
async function getFermeturesReseau(env) {
if (!env.DB) return [];
await assurerColonnePaysFermetures(env);
try {
const { results } = await env.DB.prepare(
`SELECT id, intitule, date_debut, nb_jours, pays FROM fermetures_reseau ORDER BY date_debut`
).all();
return results || [];
} catch (e) {
try {
const { results } = await env.DB.prepare(`SELECT id, intitule, date_debut, nb_jours FROM fermetures_reseau ORDER BY date_debut`).all();
return results || [];
} catch (e2) { return []; }
}
}
// Jours de fermeture. Le Set renvoyé contient les jours valables pour TOUS les pays (comportement d'avant) ;
// `set.parPays[PAYS]` contient ceux d'un seul pays (voir fermPays).
function fermeturesReseauSet(fermetures) {
const set = new Set();
set.parPays = {};
(fermetures || []).forEach(f => {
const n = Math.max(1, parseInt(f.nb_jours, 10) || 1);
const pays = String(f.pays || '').trim().toUpperCase();
const cible = pays ? (set.parPays[pays] = set.parPays[pays] || new Set()) : set;
for (let i = 0; i < n; i++) cible.add(addDaysIso(f.date_debut, i));
});
return set;
}
// Jours fermés pour le calendrier d'un magasin (tous pays + son pays). Sans calendrier : France.
function fermPays(fermSet, cal) {
const pays = !cal || cal.france ? 'FRANCE' : cal.cle;
const sp = fermSet && fermSet.parPays && fermSet.parPays[pays];
if (!sp) return fermSet;
const u = new Set(fermSet); sp.forEach(j => u.add(j)); return u;
}
// Nombre de jours attendus dans le mois `mois` (YYYY-MM), éventuellement
// arrêté à `jusquAuIso` inclus (jours écoulés).
// 20/12/2026 (socle pays) : 5e paramètre facultatif `calendrier` = { france, repos } (voir calendrierMagasin).
// Sans lui, comportement inchangé : repos le dimanche, fériés français, Alsace-Moselle.
function compterJoursAttendus(mois, alsaceMoselle, fermSet, jusquAuIso, calendrier) {
fermSet = fermPays(fermSet, calendrier);
const [y, m] = mois.split('-').map(Number);
const repos = calendrier && calendrier.repos != null ? calendrier.repos : 0;
const feries = calendrier && calendrier.france === false ? new Set() : feriesFermesSet(y, alsaceMoselle);
const nbJours = new Date(Date.UTC(y, m, 0)).getUTCDate();
let n = 0;
for (let d = 1; d <= nbJours; d++) {
const iso = isoDateUTC(y, m - 1, d);
if (jusquAuIso && iso > jusquAuIso) break;
if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === repos) continue;
if (feries.has(iso) || fermSet.has(iso)) continue;
n++;
}
return n;
}
// Jours attendus pour le taux de lancement. Mois en cours : jours écoulés
// jusqu'à HIER inclus (le lancement du jour n'est peut-être pas encore fait
// au moment du calcul — ex. bilan hebdo du dimanche 8h), avec repli sur
// aujourd'hui si aucun jour n'est encore écoulé (1er du mois). Les lancements
// d'aujourd'hui comptent quand même au numérateur ; taux plafonné à 100 %.
// Mois passé : mois complet.
function joursAttendusLancement(mois, alsaceMoselle, fermSet, calendrier) {
const today = parisTodayIso();
const moisCourant = today.slice(0, 7);
if (mois !== moisCourant) return compterJoursAttendus(mois, alsaceMoselle, fermSet, undefined, calendrier);
const hier = compterJoursAttendus(mois, alsaceMoselle, fermSet, addDaysIso(today, -1), calendrier);
return hier > 0 ? hier : compterJoursAttendus(mois, alsaceMoselle, fermSet, today, calendrier);
}
// 20/12/2026 (socle pays) : calendrier d'un magasin. France (ou pays vide) : dimanche + fériés français, comme avant.
// Autre pays : jour de repos du pays (samedi pour Israël, dimanche ailleurs), sans les fériés français ;
// les fermetures déclarées dans « Fermetures réseau » s'appliquent à tous les magasins (par pays : étape suivante).
const REPOS_PAYS = { ISRAEL: 6 };
function calendrierMagasin(st) {
const pays = String((st && st.pays) || '').trim().toUpperCase();
const france = !pays || pays === 'FRANCE';
return { france, repos: REPOS_PAYS[pays] != null ? REPOS_PAYS[pays] : 0, cle: france ? 'F' : pays };
}
// Jours attendus d'un magasin pour un mois, mis en cache par calendrier (évite de recalculer pour chaque magasin).
function joursAttendusParMagasin(mois, fermSet) {
const cache = {};
return st => {
const am = !!(st && st.alsaceMoselle), cal = calendrierMagasin(st), k = (am ? 'A' : 'S') + cal.cle;
if (cache[k] === undefined) cache[k] = joursAttendusLancement(mois, am, fermSet, cal);
return cache[k];
};
}

// Suivi Managers → score de santé, phase 3 (18/09) — deux nouveaux signaux :
// couverture des entretiens individuels et cadence des lancements de journée.
// Contrairement à toutes les autres dimensions (exclues du score si pas de
// donnée), celles-ci valent 0 sans donnée — décision explicite d'Olivier :
// silence = magasin non piloté ce mois-ci, pas "pas encore mesuré". Cette
// règle reste propre à ces deux dimensions pour l'instant ; les autres
// basculeront sur le même principe en janvier 2027 (décision actée, pas
// encore appliquée).
// Dénominateur du taux de lancement (26/09) : calendrier réseau commun
// (voir joursAttendusLancement), plus le déclaratif PEDLV ni l'estimation RH.
// `moisCible` (YYYY-MM) optionnel : utilisé par le bilan mensuel du 1er pour
// calculer le mois écoulé (sans lui, le 1er renvoyait le mois qui commence).
// Types d'entretien qui comptent dans la couverture « entretiens individuels »
// (26/09, Suivi Managers v2) — UNE seule liste, lue par le score de santé, le
// tableau du récap mensuel et la jauge hebdo. Recadrage compté depuis le
// 08/10 (décision Olivier : un recadrage vaut un entretien de pilotage fait).
// Écoute & Feedback volontairement absente (règle du 18/09 maintenue le 26/09,
// à rediscuter avec les équipes terrain) : pour l'inclure, ajouter 'ecoute_fb'.
const TYPES_ENTRETIENS_COMPTES = ['pilotage_optique', 'pilotage_audio', 'recadrage', 'valorisation', 'remotivation'];
// 27/12/2026 : l'entretien annuel (janvier) SIGNÉ par le collaborateur et le manager compte comme l'entretien individuel du mois où il est signé
async function entretiensAnnuelsSignes(env, mois) {
try { return ((await env.DB.prepare("SELECT code AS magasin_code, matricule AS collaborateur_matricule FROM ea_saisies WHERE statut = 'signe' AND substr(maj_le, 1, 7) = ?").bind(mois).all()).results || []); } catch (e) { return []; }
}

// ── Entretiens attendus (08/10) ─────────────────────────────────────────────
// Attendus du mois = collaborateurs RH du magasin, HORS manager (il ne se fait
// pas son propre entretien), MOINS le nombre d'absences longue durée.
// Manager : poste RH « Manager » (insensible à la casse). Si aucun salarié du
// magasin n'a ce poste dans l'import, repli sur le nom de la colonne `manager`
// de magasins.csv (prénom nom, dans un sens ou dans l'autre).
// Absences longue durée : case du bilan de passage (pré-remplie depuis l'import
// RH, modifiable par l'AR) — dernier bilan daté entre le 1er du mois précédent
// et la fin du mois ; à défaut, décompte RH (longue_duree = 1, hors manager).
// 25/11/2026 : matricule comparé sans zéros en tête, espaces ni « .0 » (export RH vs saisie Suivi magasin).
// 26/11/2026 : mois AAAA-MM décalé de n mois (écran Anomalies)
function moisDecaleIso(m, n) { const [a, mo] = m.split('-').map(Number); const d = new Date(Date.UTC(a, mo - 1 + n, 1)); return d.toISOString().slice(0, 7); }
function normMatricule(v) { const x = String(v == null ? '' : v).trim().replace(/\.0+$/, '').replace(/^0+(?=\d)/, ''); return x || null; }
function rhEstPosteManager(poste) {
return String(poste || '').trim().toLowerCase() === 'manager';
}
function rhCorrespondNomManager(store, prenom, nom) {
const cible = normalizeName(store && store.manager);
if (!cible) return false;
return normalizeName(`${prenom || ''} ${nom || ''}`) === cible || normalizeName(`${nom || ''} ${prenom || ''}`) === cible;
}
// rows : [{ code_site, matricule, poste, prenom, nom, longue_duree }] (un mois RH).
// Renvoie { [code]: { eligibles: Set(matricules hors manager), ldRh: nb d'éligibles en longue durée } }.
function rhEligiblesParMagasin(rows, stores) {
const storesByCode = new Map((stores || []).map(st => [st.code, st]));
const parCode = {};
(rows || []).forEach(r => { (parCode[r.code_site] ??= []).push(r); });
const out = {};
for (const [code, lignes] of Object.entries(parCode)) {
const aUnPosteManager = lignes.some(r => rhEstPosteManager(r.poste));
const store = storesByCode.get(code);
const eligibles = new Set(); const ld = new Set();
lignes.forEach(r => {
if (rhEstPosteManager(r.poste)) return;
if (!aUnPosteManager && rhCorrespondNomManager(store, r.prenom, r.nom)) return;
eligibles.add(r.matricule);
if (Number(r.longue_duree) === 1) ld.add(r.matricule);
});
out[code] = { eligibles, ldRh: ld.size };
}
return out;
}
// Absences longue durée saisies dans le bilan de passage pour le mois `mois`.
// Renvoie { [code]: { n, date } } (seulement les magasins où la case est remplie).
async function getAbsencesLdBilans(env, mois) {
const debut = santeMoisDecale(mois, -1) + '-01';
const fin = santeFinMois(mois);
let rows = [];
try {
({ results: rows } = await env.DB.prepare(
`SELECT magasin_code, date, abs_ld FROM (
SELECT magasin_code, date, json_extract(data_json, '$.magasin.abs_ld') AS abs_ld,
ROW_NUMBER() OVER (PARTITION BY magasin_code ORDER BY date DESC, id DESC) AS rn
FROM bilans WHERE date >= ? AND date <= ?
AND json_extract(data_json, '$.magasin.abs_ld') IS NOT NULL AND json_extract(data_json, '$.magasin.abs_ld') != ''
) WHERE rn = 1`
).bind(debut, fin).all());
} catch (e) { console.error('Lecture absences longue durée (bilans) :', e); }
const out = {};
(rows || []).forEach(r => {
const n = parseInt(String(r.abs_ld).replace(',', '.'), 10);
if (Number.isFinite(n) && n >= 0) out[r.magasin_code] = { n, date: r.date };
});
return out;
}
// Calcul commun des attendus pour un magasin.
function entretiensAttendus(elig, absBilan) {
const effectif = elig ? elig.eligibles.size : 0;
const absLd = absBilan ? absBilan.n : (elig ? elig.ldRh : 0);
const source = absBilan ? 'bilan' : 'rh';
return { effectif, absLd, source, attendus: Math.max(0, effectif - absLd) };
}

async function getEntretiensLancementsMap(env, moisCible) {
if (!env.DB) return {};
const moisActuel = moisCible || parisTodayIso().slice(0, 7);

let eligibleRows = [];
try {
eligibleRows = await lectureRhEnCache(env, 'eligibles-dernier-mois',
`SELECT es.code_site, es.matricule, em.poste, em.prenom, em.nom, a.longue_duree
FROM rh_effectif_site_mensuel es
JOIN rh_effectif_mensuel em ON em.mois = es.mois AND em.matricule = es.matricule
LEFT JOIN rh_agenda_mensuel a ON a.mois = es.mois AND a.matricule = es.matricule
INNER JOIN (
SELECT code_site, MAX(mois) as maxmois FROM rh_effectif_site_mensuel WHERE site_reconnu = 1 GROUP BY code_site
) latest ON latest.code_site = es.code_site AND latest.maxmois = es.mois
WHERE es.site_reconnu = 1`
);
} catch (e) {}

const storesRef = await getMagasinsServerSide();
const eligiblesParMagasin = rhEligiblesParMagasin(eligibleRows, storesRef);
const absBilanParMagasin = await getAbsencesLdBilans(env, moisActuel);

let entretienRows = [];
try {
({ results: entretienRows } = await env.DB.prepare(
`SELECT DISTINCT magasin_code, collaborateur_matricule
FROM entretiens_manager
WHERE date LIKE ? AND type IN (${TYPES_ENTRETIENS_COMPTES.map(() => '?').join(',')})
AND collaborateur_matricule IS NOT NULL`
).bind(moisActuel + '%', ...TYPES_ENTRETIENS_COMPTES).all());
} catch (e) {}
const vusParMagasin = {};
entretienRows.concat(await entretiensAnnuelsSignes(env, moisActuel)).forEach(r => {
const m = normMatricule(r.collaborateur_matricule);
if (m) (vusParMagasin[r.magasin_code] = vusParMagasin[r.magasin_code] || new Set()).add(m);
});
// 25/11/2026 (cas Vélizy) : détail affiché dans le dashboard — collaborateurs attendus non vus
// et entretiens du mois qui ne comptent pas, avec la raison.
const nomRh = {};
const mgrRh = new Set();
eligibleRows.forEach(r => { const m = normMatricule(r.matricule); if (m) { nomRh[r.code_site + '|' + m] = [r.prenom, r.nom].filter(Boolean).join(' ').trim(); if (rhEstPosteManager(r.poste)) mgrRh.add(r.code_site + '|' + m); } });
let tousEntretiensMois = [];
try {
({ results: tousEntretiensMois } = await env.DB.prepare(
`SELECT magasin_code, type, collaborateur_matricule, collaborateur_nom, date FROM entretiens_manager WHERE date LIKE ? ORDER BY date, id`
).bind(moisActuel + '%').all());
} catch (e) {}
const entretiensMoisParMagasin = {};
(tousEntretiensMois || []).forEach(r => { (entretiensMoisParMagasin[r.magasin_code] = entretiensMoisParMagasin[r.magasin_code] || []).push(r); });

// Jours attendus par magasin (26/09) — calendrier réseau commun, seule
// différence possible entre magasins : l'Alsace-Moselle (2 fériés de plus).
const stores = storesRef;
const fermSet = fermeturesReseauSet(await getFermeturesReseau(env));
const joursAttendusDe = joursAttendusParMagasin(moisActuel, fermSet);
const joursOuvertsParMagasin = {};
stores.forEach(store => {
if (store.code) joursOuvertsParMagasin[store.code] = joursAttendusDe(store);
});

let lancementRows = [];
try {
({ results: lancementRows } = await env.DB.prepare(
`SELECT magasin_code, COUNT(DISTINCT date) as jours FROM lancements_journee WHERE date LIKE ? GROUP BY magasin_code`
).bind(moisActuel + '%').all());
} catch (e) {}
const lancementsParMagasin = {};
lancementRows.forEach(r => { lancementsParMagasin[r.magasin_code] = r.jours; });

// 18/09 : décompte brut par type de trame (demandé pour la carte "Effectif"
// du dashboard — 4 lignes : pilotage, écoute & feedback, recadrage,
// lancements). N'a pas d'impact sur tauxEntretiens/tauxLancements ci-dessus
// (qui restent basés sur la couverture collaborateurs/jours).
let typeCountRows = [];
try {
({ results: typeCountRows } = await env.DB.prepare(
`SELECT magasin_code, type, COUNT(*) as n FROM entretiens_manager WHERE date LIKE ? GROUP BY magasin_code, type`
).bind(moisActuel + '%').all());
} catch (e) {}
const typeCountsParMagasin = {};
typeCountRows.forEach(r => {
(typeCountsParMagasin[r.magasin_code] = typeCountsParMagasin[r.magasin_code] || {})[r.type] = r.n;
});

const map = {};
const allCodes = new Set([
...Object.keys(eligiblesParMagasin), ...Object.keys(lancementsParMagasin), ...Object.keys(joursOuvertsParMagasin),
...Object.keys(typeCountsParMagasin),
]);
allCodes.forEach(code => {
const elig = eligiblesParMagasin[code];
const eligibles = elig ? elig.eligibles : new Set();
const att = entretiensAttendus(elig, absBilanParMagasin[code]);
const vus = vusParMagasin[code] || new Set();
let nbVusBrut = 0;
eligibles.forEach(m => { if (vus.has(normMatricule(m))) nbVusBrut++; });
// 25/11/2026 (cas Écoles) : un collaborateur en longue durée vu quand même compte au numérateur
// ET au dénominateur (3/3 au lieu de 2/2) ; le taux reste plafonné à 100 %.
const nbVus = nbVusBrut;
const nbLdVus = Math.max(0, nbVusBrut - att.attendus);
// Tout l'effectif en longue durée : rien d'attendu, donc rien de manquant.
const tauxEntretiens = att.attendus > 0 ? Math.min(100, Math.round((nbVus / att.attendus) * 100)) : (att.effectif > 0 ? 100 : 0);

const joursOuverts = joursOuvertsParMagasin[code];
const joursLances = lancementsParMagasin[code] || 0;
const tauxLancements = joursOuverts ? Math.min(100, Math.round((joursLances / joursOuverts) * 100)) : 0;

const eligNorm = new Set([...eligibles].map(normMatricule).filter(Boolean));
const nonVus = [...eligNorm].filter(m => !vus.has(m)).map(m => nomRh[code + '|' + m] || ('matricule ' + m));
const dejaVus = new Set(), nonComptes = [];
(entretiensMoisParMagasin[code] || []).forEach(r => {
const m = normMatricule(r.collaborateur_matricule), nom = r.collaborateur_nom || (m ? 'matricule ' + m : '?');
let raison = null;
if (!TYPES_ENTRETIENS_COMPTES.includes(r.type)) raison = r.type === 'ecoute_fb' ? 'Écoute & Feedback : hors comptage' : 'type non compté (' + r.type + ')';
else if (!m) raison = 'collaborateur sans matricule (saisi à la main)';
else if (!eligNorm.has(m)) raison = mgrRh.has(code + '|' + m) ? 'manager du magasin : hors comptage' : 'absent de l\'effectif RH du magasin (dernier export RH)';
else if (dejaVus.has(m)) raison = 'collaborateur déjà vu ce mois-ci';
if (raison) nonComptes.push({ nom, date: r.date, raison }); else dejaVus.add(m);
});
const tc = typeCountsParMagasin[code] || {};
const nbPilotage = (tc.pilotage_optique || 0) + (tc.pilotage_audio || 0) + (tc.recadrage || 0); // recadrage compté (08/10)
const nbEcouteFb = tc.ecoute_fb || 0;
const nbRecadrage = tc.recadrage || 0;
const nbValorisation = tc.valorisation || 0;
const nbRemotivation = tc.remotivation || 0;

map[code] = {
// nbEligibles = entretiens ATTENDUS (hors manager, absences longue durée déduites).
tauxEntretiens, nbEligibles: att.attendus + nbLdVus, nbLdVus, nbVus, nbEffectif: att.effectif, nbAbsencesLd: att.absLd, sourceAbsencesLd: att.source,
tauxLancements, joursOuverts: joursOuverts || 0, joursLances,
nbPilotage, nbEcouteFb, nbRecadrage, nbValorisation, nbRemotivation, nbLancements: joursLances,
nonVus, nonComptes,
};
});
return map;
}

// Même logique que la route /store-health, factorisée pour être appelée aussi
// bien par la route (scope filtré par session AR) que par le cron du digest
// (scope = tous les magasins, sans notion de session).
// Données du score santé, chargées une fois pour tout le réseau et gardées
// MEMO_SANTE_MS (13/10) — une fiche magasin ne relit plus toutes les tables.
function chargerDonneesSante(env) {
return memoD1('donneesSante', MEMO_SANTE_MS, async () => {
const healthWeights = await getHealthWeights(env);
const snapshots = await getLastBilanSnapshots(env);
const lastObservationMap = await getLastObservationMap(env);
const ratingsMap = {};
try {
const { results: ratingRows } = await env.DB.prepare('SELECT magasin_code, rating, reviews_count FROM google_ratings').all();
ratingRows.forEach(r => { ratingsMap[r.magasin_code] = { rating: r.rating, reviewsCount: r.reviews_count }; });
} catch(e) {}
const storeStatsMap = await getStoreStatsMap(env);
const previousWeekPedlvMap = await getPreviousWeekPedlvMap(env);
const niveauxEquipeMap = await getNiveauxEquipeMap(env);
const kaizenHealthMap = await getKaizenHealthMap(env);
const rhHealthMap = await getRhHealthSignalsMap(env);
const entretiensLancementsMap = await getEntretiensLancementsMap(env);
const posSuivi = await positionnementsSuivi(null);
return { healthWeights, snapshots, lastObservationMap, ratingsMap, storeStatsMap, previousWeekPedlvMap, niveauxEquipeMap, kaizenHealthMap, rhHealthMap, entretiensLancementsMap, posSuivi };
});
}
// Score santé hebdo : calculé pour tout le réseau et mis en cache (14/10), puis
// filtré sur le périmètre demandé en gardant l'ordre du tri réseau.
async function buildStoreHealthResults(env, scope) {
let tous = null;
try { tous = await getMagasinsServerSide(); } catch (e) {}
if (tous && tous.length) {
const all = await calculMisEnCache(env, 'sante-hebdo:' + new Date().toISOString().slice(0, 10), CACHE_CALC_MS, () => buildStoreHealthResultsD1(env, tous));
const codes = new Set(scope.map(st => st.code));
const connus = new Set(all.map(r => r.code));
if ([...codes].every(c => connus.has(c))) return all.filter(r => codes.has(r.code));
}
return buildStoreHealthResultsD1(env, scope);
}
async function buildStoreHealthResultsD1(env, scope) {
const todayISO = new Date().toISOString().slice(0, 10);
const { healthWeights, snapshots, lastObservationMap, ratingsMap, storeStatsMap, previousWeekPedlvMap, niveauxEquipeMap, kaizenHealthMap, rhHealthMap, entretiensLancementsMap, posSuivi } = await chargerDonneesSante(env);

return scope.map(store => {
const snap = snapshots[store.code] || null;
const bilanDate = snap ? snap.date : null;
const obsDate = lastObservationMap[normalizeName(store.libelle)] || null;
const lastVisitDate = [bilanDate, obsDate].filter(Boolean).sort().slice(-1)[0] || null;
const daysSinceVisit = lastVisitDate ? daysBetween(lastVisitDate, todayISO) : null;
const kz = kaizenHealthMap[store.code] || null;
const rhSignal = rhHealthMap[store.code] || null;
const result = {
code: store.code,
libelle: store.libelle,
animateur: store.animateur,
lastVisitDate,
daysSinceVisit,
lastBilanDate: bilanDate,
lastObservationDate: obsDate,
overdue: lastVisitDate === null || daysSinceVisit >= VISIT_REMINDER_THRESHOLD_DAYS,
effectif: computeEffectifStatus(snap, store.effTheo, rhSignal),
effectifRH: computeEffectifRH(rhSignal, store.effTheo),
absenteisme: { score: rhSignal ? rhSignal.absenteismeScore : null, moisCount: rhSignal ? rhSignal.moisCount : 0 },
positionnementAnnuel: (posSuivi && posSuivi.parCode[String(store.code)] != null) ? posSuivi.parCode[String(store.code)] : (snap ? snap.positionnementAnnuel : null),
positionnementAnnuelSource: (posSuivi && posSuivi.parCode[String(store.code)] != null) ? { source: 'suivi-stats', mois: posSuivi.mois } : (snap && snap.positionnementAnnuel != null ? { source: 'bilan', date: snap.date } : null),
googleRating: ratingsMap[store.code] || null,
actionsNonSoldees: snap ? {
count: (snap.actions || []).length,
items: (snap.actions || []).map(a => ({
text: a.text,
repriseCount: a._repriseCount || 0,
fromPrevious: !!a._fromPrevious,
status: a._status || null,
// 27/09 : échéance et responsable, pour signaler dans le dashboard les
// actions du dernier bilan dont la date est dépassée (sans effet sur le score).
date: /^\d{4}-\d{2}-\d{2}/.test(a.date || '') ? String(a.date).slice(0, 10) : null,
who: a.who || null,
})),
} : null,
pedlv: computePedlvSummary(storeStatsMap[normalizeName(store.libelle)]),
pedlvTrend: previousWeekPedlvMap[normalizeName(store.libelle)] || null,
niveauEquipe: niveauxEquipeMap[store.code] ?? null,
objectifNiveauEquipe: OBJECTIF_NIVEAU_EQUIPE,
kaizenScoreMois: kz ? kz.scoreMois : null,
kaizenScoreMaxMois: kz ? kz.scoreMaxMois : null,
kaizenClosedMois: kz ? kz.closedMois : false,
kaizenCumulAnnuel: kz ? kz.cumulAnnuel : null,
kaizenDernierScoreCloture: kz ? kz.dernierScoreCloture : null,
kaizenDernierScoreMax: kz ? kz.dernierScoreMax : null,
kaizenDernierMoisCloture: kz ? kz.dernierMoisCloture : null,
entretiensLancements: entretiensLancementsMap[store.code] || { tauxEntretiens: 0, tauxLancements: 0, nbEligibles: 0, nbVus: 0, joursOuverts: 0, joursLances: 0, nbPilotage: 0, nbEcouteFb: 0, nbRecadrage: 0, nbValorisation: 0, nbRemotivation: 0, nbLancements: 0 },
};
// Score global + détail des 8 sous-scores — mêmes fonctions que le digest
// hebdo et l'historisation (aucune nouvelle logique de calcul). Ajouté ici
// pour que dashboard.html n'ait pas à dupliquer POIDS_SANTE une 3e fois
// (déjà dupliqué worker.js / bilan-passage/index.html).
result.subScores = healthSubScoresServer(result);
result.score = computeHealthScoreServer(result, result.subScores, healthWeights);
return result;
}).sort((a, b) => (b.daysSinceVisit ?? 9999) - (a.daysSinceVisit ?? 9999));
}

function lastVisitCell(lastDateAllTime, todayISO) {
if (!lastDateAllTime) {
return { raw: `<span style="color:#CC1719;font-weight:bold">jamais</span>` };
}
const daysSince = daysBetween(lastDateAllTime, todayISO);
const label = escapeHtml(lastDateAllTime.split('-').reverse().join('/'));
if (daysSince >= VISIT_REMINDER_THRESHOLD_DAYS) {
return { raw: `<span style="color:#CC1719;font-weight:bold">${label}</span>` };
}
return label;
}

function overdueCountCell(count) {
if (!count) return '0';
return { raw: `<span style="color:#CC1719;font-weight:bold">${count}</span>` };
}

function toNumOrNull(v) {
if (v === undefined || v === null || v === '') return null;
const n = parseFloat(v);
return Number.isFinite(n) ? n : null;
}

// 13/11/2026 (consigne d'Olivier) : critère Positionnement du score santé = dernier positionnement annuel de
// Suivi Stats (cumul à fin du mois traité, sinon dernier mois enregistré avant) au lieu de la saisie du bilan.
// Repli sur le bilan si le lien Suivi Stats est indisponible ou si le magasin n'y figure pas.
async function positionnementsSuivi(mois) {
try {
if (!_suiviBinding || typeof _suiviBinding.positionnementsAnnuels !== 'function') return null;
const r = await _suiviBinding.positionnementsAnnuels(mois || null);
return r && r.mois ? r : null;
} catch (e) { console.error('Positionnements Suivi Stats :', e); return null; }
}

async function getLastBilanSnapshots(env) {
if (!env.DB) return {};
return memoD1('lastBilanSnapshots', MEMO_SANTE_MS, () => getLastBilanSnapshotsD1(env));
}
async function getLastBilanSnapshotsD1(env) {
const { results } = await env.DB.prepare(`
SELECT magasin_code, date, ca_annuel, data_json FROM (
SELECT magasin_code, date, ca_annuel, data_json,
ROW_NUMBER() OVER (PARTITION BY magasin_code ORDER BY date DESC, id DESC) as rn
FROM bilans
) WHERE rn = 1
`).all();
const map = {};
for (const row of results) {
let data = {};
try { data = JSON.parse(row.data_json); } catch(e) {}
const mag = data.magasin || {};
map[row.magasin_code] = {
date: row.date,
positionnementAnnuel: toNumOrNull(row.ca_annuel),
effOpt: toNumOrNull(mag.eff_opt),
effAudio: toNumOrNull(mag.eff_audio),
effTheo: toNumOrNull(mag.eff_theo),
actions: Array.isArray(data.actions) ? data.actions : [],
};
}
return map;
}

const OBSERVATION_MAGASIN_ALIASES = {
'vitry': 'Vitry-sur-Seine',
'quincy': 'Quincy-sous-Sénart',
};

async function getLastObservationMap(env) {
if (!env.DB) return {};
let results;
try {
({ results } = await env.DB.prepare('SELECT magasin, last_date FROM observation_last_visit').all());
} catch(e) { return {}; }
const map = {};
for (const row of results) {
const key = normalizeName(row.magasin);
const resolved = OBSERVATION_MAGASIN_ALIASES[key] || row.magasin;
map[normalizeName(resolved)] = row.last_date;
}
return map;
}

// effTheo est lu en direct depuis magasins.csv (voir getMagasinsServerSide,
// 19/08) — il n'est de toute façon jamais saisi par l'AR. effOpt/effAudio
// (effectif réel confirmé/corrigé en visite) restent tirés du dernier bilan
// quand il existe. Repli RH (19/08, suite au cas Lille) : un magasin sans
// bilan exploitable mais avec des données RH (import mensuel) utilise
// l'effectif réel RH du dernier mois connu plutôt que de rester sans score —
// même formule, donc toujours neutre sur un sous-effectif isolé (la pénalité
// "soutenu" reste gérée séparément par computeEffectifRH).
function computeEffectifStatus(snapshot, effTheo, rhSignal) {
if (effTheo === null || effTheo === undefined) return { label: 'pas de données', delta: null };
if (snapshot && snapshot.effOpt !== null && snapshot.effAudio !== null) {
const delta = Math.round((snapshot.effOpt + snapshot.effAudio - effTheo) * 10) / 10;
const label = delta === 0 ? 'OK' : (delta > 0 ? `+${delta}` : `${delta}`);
return { label, delta };
}
if (rhSignal && rhSignal.dernierMois) {
const delta = Math.round((rhSignal.dernierMois.effectifDispo - effTheo) * 10) / 10;
const label = delta === 0 ? 'OK' : (delta > 0 ? `+${delta}` : `${delta}`);
return { label, delta };
}
return { label: 'pas de données', delta: null };
}

function computePedlvSummary(row) {
if (!row) return null;
const indicateurs = parseIndicateursPedlv(row.indicateurs_json);
const entries = Object.entries(indicateurs).filter(([, v]) => v && v.statut);
if (!entries.length) return null;
const rouge = entries.filter(([, v]) => v.statut === 'rouge').length;
return { rouge, total: entries.length, indicateurs, periode: row.periode || null };
}

function buildArStoreCoverage(stores, storeStatsMap) {
const byAR = {};
stores.forEach(s => {
if (!s.animateur) return;
if (!byAR[s.animateur]) byAR[s.animateur] = { withData: [], withoutData: [] };
const stat = storeStatsMap[normalizeName(s.libelle || '')];
if (stat) byAR[s.animateur].withData.push({ libelle: s.libelle, stat });
else byAR[s.animateur].withoutData.push(s.libelle);
});
return byAR;
}

// storeStatsMap est indexé par nom normalisé (venant du texte libre "magasin"
// des imports "Pour être dans le vert"). buildArStoreCoverage() ne regarde que
// le sens "un magasin connu a-t-il des données ?" — cette fonction regarde le
// sens inverse : des données sont arrivées sous un nom qui ne correspond à
// AUCUN magasin de magasins.csv (donc jamais rattachées à un AR, silencieusement
// invisibles ailleurs). Sert à distinguer "pas encore de données cette semaine"
// (normal) de "les données arrivent mais sous un nom non reconnu" (à corriger).
function findUnmatchedStoreStatsNames(stores, storeStatsMap) {
const knownKeys = new Set(stores.map(s => normalizeName(s.libelle || '')));
const unmatched = [];
for (const [key, stat] of Object.entries(storeStatsMap)) {
if (!knownKeys.has(key)) unmatched.push(stat.magasin || key);
}
return unmatched;
}

function storeStatsSummaryText(entry) {
const s = entry.stat;
const parts = [
s.ca_total !== null ? `CA: ${Number(s.ca_total).toFixed(1)}k€` : '',
s.objectif !== null ? `objectif: ${Number(s.objectif).toFixed(1)}k€` : '',
s.raf !== null ? `RAF/jour: ${Number(s.raf).toFixed(1)}k€` : '',
s.panier_moyen !== null ? `panier moyen: ${Number(s.panier_moyen).toFixed(0)}€` : '',
].filter(Boolean).join(', ');
const topPrios = (entry.stat.prios || []).slice(0, 2).map(p => p.titre).filter(Boolean);
return `${entry.libelle} — ${parts}` + (topPrios.length ? ` | Points de vigilance : ${topPrios.join(' ; ')}` : '');
}

function escapeHtml(s) {
return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Suivi Managers (17/09) — une date affichée dans un mail (sujet ou corps)
// doit être en jj/mm/aaaa, jamais l'ISO aaaa-mm-jj envoyé par le client. Le
// data_json stocké en base reste en ISO (non touché ici), seul l'affichage change.
function formatDateFr(iso) {
const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
return m ? `${m[3]}/${m[2]}/${m[1]}` : (iso || '');
}

function encodeAstralAsHtmlEntities(s) {
return (s || '').replace(/[\u{10000}-\u{10FFFF}]/gu, ch => `&#${ch.codePointAt(0)};`);
}

function textToHtmlEmail(bodyText) {
const lines = (bodyText || '').split('\n');
let html = '';
let inParagraph = false;
const closeP = () => { if (inParagraph) { html += '</p>'; inParagraph = false; } };
for (const rawLine of lines) {
const line = rawLine.trim();
const sectionMatch = line.match(/^---\s*(.+?)\s*---$/);
if (sectionMatch) {
closeP();
html += `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:15px;margin:22px 0 8px;border-bottom:2px solid #CC1719;padding-bottom:4px">${encodeAstralAsHtmlEntities(escapeHtml(sectionMatch[1]))}</h3>`;
} else if (line === '') {
closeP();
} else {
if (!inParagraph) { html += '<p style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#2C2C2A;margin:0 0 10px">'; inParagraph = true; }
else html += '<br>';
html += encodeAstralAsHtmlEntities(escapeHtml(line));
}
}
closeP();
return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;padding:8px">${html}</div>`;
}

// Suivi Managers (16/09, simplifié le 17/09) — le contenu complet vit
// désormais dans le PDF joint (même identité visuelle que les autres
// outils, généré côté client) ; le corps du mail reste court. Si jamais
// aucun PDF n'a pu être généré côté client (hasPdf=false), on retombe sur
// l'ancien dump JSON + images de signature en repli, pour ne jamais perdre
// le contenu même si le PDF échoue.
// ── Suivi Managers v2 (26/09) : libellés, suivis datés, alertes ──
// Libellés des trames — une seule table pour le mail, le bilan hebdo et les
// alertes. Écoute & Feedback garde un seul `type` en base ('ecoute_fb') ; le
// modèle choisi (4 trames au catalogue) est porté par data_json.modele.
const LIBELLES_ENTRETIEN = {
ecoute_fb: 'Écoute & Feedback de vente', pilotage_audio: 'Pilotage Audio', pilotage_optique: 'Pilotage Optique',
recadrage: 'Entretien de recadrage', valorisation: 'Entretien de valorisation', remotivation: 'Entretien de remotivation',
};
const LIBELLES_MODELE_EFB = {
taux_concretisation: 'Taux de concrétisation', decouverte_optique: 'Découverte client optique',
decouverte_audio: 'Découverte client audio', vierge: 'Trame vierge',
};
const TYPES_ENTRETIEN_VALIDES = Object.keys(LIBELLES_ENTRETIEN);

function libelleEntretien(type, data) {
const base = LIBELLES_ENTRETIEN[type] || 'Entretien manager';
if (type === 'ecoute_fb') {
const modele = (data && data.modele) || 'taux_concretisation';
return `${base} — ${LIBELLES_MODELE_EFB[modele] || LIBELLES_MODELE_EFB.taux_concretisation}`;
}
return base;
}

// Suivis datés envoyés par l'appli (objectifs de Pilotage, étapes et prochain
// point de Remotivation, engagement / objectif SMART d'Écoute & Feedback).
// Le client construit la liste, le serveur la nettoie : date ISO obligatoire,
// libellé tronqué, 20 éléments maximum par entretien.
function sanitizeSuivis(suivis) {
if (!Array.isArray(suivis)) return [];
return suivis
.map(x => ({ libelle: String((x && x.libelle) || '').trim().slice(0, 300), echeance: String((x && x.echeance) || '').trim() }))
.filter(x => x.libelle && /^\d{4}-\d{2}-\d{2}$/.test(x.echeance))
.slice(0, 20);
}

// Clôture des suivis ouverts d'un magasin (bouton « Fait » du bandeau, ou
// reprise fait / pas fait au prochain entretien). Le magasin_code est exigé
// dans le WHERE : un id seul ne permet jamais de clôturer le suivi d'un autre
// magasin.
async function cloturerSuivis(env, magasinCode, reprises, par, via, entretienId) {
const valides = (Array.isArray(reprises) ? reprises : [])
.filter(r => r && Number.isInteger(Number(r.id)) && ['fait', 'pas_fait'].includes(r.statut))
.slice(0, 50);
if (!valides.length || !magasinCode) return 0;
const stmt = env.DB.prepare(
`UPDATE suivis_entretien SET statut = ?, cloture_par = ?, cloture_le = datetime('now'), cloture_via = ?, cloture_entretien_id = ?
WHERE id = ? AND magasin_code = ? AND statut = 'ouvert'`
);
await env.DB.batch(valides.map(r => stmt.bind(r.statut, par || null, via, entretienId || null, Number(r.id), String(magasinCode))));
return valides.length;
}

// Bilan hebdo (26/09) — objectifs d'entretien dont l'échéance est passée et
// qui ne sont toujours pas soldés. UNE seule requête pour tout le réseau
// (limite de sous-requêtes Workers), filtrée ensuite par AR côté code. Le
// rattachement AR suit magasins.csv du jour (pas l'animateur figé à l'envoi).
async function getSuivisEnRetard(env, stores) {
if (!env.DB) return [];
let rows = [];
try {
({ results: rows } = await env.DB.prepare(
`SELECT magasin_code, magasin_libelle, collaborateur_nom, type_entretien, libelle, echeance
FROM suivis_entretien WHERE statut = 'ouvert' AND echeance < ? ORDER BY echeance ASC LIMIT 500`
).bind(parisTodayIso()).all());
} catch (e) { return []; } // table pas encore créée : section simplement vide
const parCode = {};
stores.forEach(s => { parCode[String(s.code)] = s; });
const today = parisTodayIso();
const jours = (iso) => Math.round((Date.parse(today + 'T00:00:00Z') - Date.parse(iso + 'T00:00:00Z')) / 86400000);
return rows.map(r => {
const store = parCode[String(r.magasin_code)];
return {
libelleMagasin: store ? store.libelle : (r.magasin_libelle || r.magasin_code),
animateur: store ? store.animateur : null,
collaborateur: r.collaborateur_nom || '—',
type: r.type_entretien === 'reunion_mensuelle' ? 'Réunion mensuelle' : (LIBELLES_ENTRETIEN[r.type_entretien] || r.type_entretien),
libelle: r.libelle, echeance: r.echeance, retard: jours(r.echeance),
};
});
}

function htmlSuivisEnRetardSection(items, scopeLabel) {
const title = `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:16px 0 6px;border-bottom:1px solid #CC1719;padding-bottom:3px">🔁 Objectifs d'entretien en retard (Suivi Managers)</h3>`;
if (!items.length) {
return title + `<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 16px">Aucun objectif d'entretien en retard ${scopeLabel}. ✅</p>`;
}
return title + htmlStatsTable(
['Magasin', 'Animateur', 'Collaborateur', 'Entretien', 'Objectif', 'Échéance', 'Retard'],
items.map(i => [i.libelleMagasin, i.animateur || '—', i.collaborateur, i.type, i.libelle, formatDateFr(i.echeance), `${i.retard} j`])
);
}

function buildEntretienManagerEmailHtml({ libelleType, magasin, remplipar, date, data, collaborateurNom, hasPdf }) {
const collabLine = collaborateurNom ? `<p><b>Collaborateur :</b> ${escapeHtml(collaborateurNom)}</p>` : '';
if (hasPdf) {
return `<div style="font-family:Arial,sans-serif;">
<h2 style="color:#CC1719;">${escapeHtml(libelleType)}</h2>
<p><b>Magasin :</b> ${escapeHtml(magasin.libelle)}</p>
${collabLine}
<p><b>Réalisé par :</b> ${escapeHtml(remplipar)} — <b>Date :</b> ${escapeHtml(formatDateFr(date))}</p>
<p>Le compte-rendu complet est joint à ce mail au format PDF.</p>
</div>`;
}
const { signatureManager, signatureCollaborateur, ...dataSansSignatures } = data || {};
const sigImg = (label, dataUrl) => dataUrl
  ? `<div style="margin-top:10px;"><b>${label} :</b><br><img src="${dataUrl}" style="max-width:220px;max-height:90px;border:1px solid #ddd;border-radius:4px;padding:4px;background:#fff;"></div>`
  : `<div style="margin-top:10px;color:#888;"><b>${label} :</b> non signé</div>`;
return `<div style="font-family:Arial,sans-serif;">
<h2 style="color:#CC1719;">${escapeHtml(libelleType)}</h2>
<p><b>Magasin :</b> ${escapeHtml(magasin.libelle)}</p>
${collabLine}
<p><b>Réalisé par :</b> ${escapeHtml(remplipar)} — <b>Date :</b> ${escapeHtml(formatDateFr(date))}</p>
<p style="color:#888;font-size:12px;">(PDF non généré pour cet envoi — contenu brut ci-dessous)</p>
<pre style="background:#F0EDE6;padding:12px;white-space:pre-wrap;">${escapeHtml(JSON.stringify(dataSansSignatures, null, 2))}</pre>
${sigImg('Signature du manager', signatureManager)}
${sigImg('Signature du collaborateur', signatureCollaborateur)}
</div>`;
}

async function zimbraSendMail(env, { to, subject, bodyText, bodyHtml }) {
const authResp = await fetch(ZIMBRA_SOAP_URL, {
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({
Header: { context: { _jsns: 'urn:zimbra', format: { _content: 'js', type: 'js' } } },
Body: {
AuthRequest: {
_jsns: 'urn:zimbraAccount',
account: { by: 'name', _content: env.ZIMBRA_CRON_USER },
password: { _content: env.ZIMBRA_CRON_PASS }
}
}
})
});
const authData = await authResp.json();
const token = authData?.Body?.AuthResponse?.authToken?.[0]?._content;
if (!token) throw new Error('Authentification Zimbra (compte cron) échouée');

const sendResp = await fetch(ZIMBRA_SOAP_URL, {
method: 'POST',
headers: { 'Content-Type': 'application/json', 'Cookie': `ZM_AUTH_TOKEN=${token}` },
body: JSON.stringify({
Header: { context: { _jsns: 'urn:zimbra', format: { _content: 'js', type: 'js' }, authToken: [{ _content: token }] } },
Body: {
SendMsgRequest: {
_jsns: 'urn:zimbraMail',
m: { su: { _content: subject }, e: [{ t: 't', a: to }], mp: { ct: 'text/html', content: { _content: bodyHtml || textToHtmlEmail(bodyText) } } }
}
}
})
});
if (!sendResp.ok) throw new Error('Envoi email échoué (' + sendResp.status + ')');
// Zimbra peut répondre 200 avec une erreur SOAP dans le corps : on la remonte au lieu de croire l'envoi réussi
const sendData = await sendResp.json().catch(() => null);
const faute = sendData && sendData.Body && sendData.Body.Fault;
if (faute) throw new Error('Envoi email refusé par Zimbra : ' + ((faute.Reason && faute.Reason.Text) || (faute.Detail && JSON.stringify(faute.Detail)) || 'erreur SOAP'));
}

// Suivi Managers (17/09) — variante avec pièce jointe PDF, même compte
// d'automatisation que zimbraSendMail (jamais de mot de passe demandé au
// manager qui remplit la trame). Reprend le flux déjà validé côté client
// pour Bilan de Passage / Accompagnement Manager (auth -> upload -> envoi
// avec attach.aid), simplement exécuté ici côté Worker avec le compte cron.
// pdfBase64 est une chaîne base64 brute (pas de préfixe data:...;base64,).
async function zimbraSendMailWithAttachment(env, { to, subject, bodyHtml, pdfBase64, filename }) {
const authResp = await fetch(ZIMBRA_SOAP_URL, {
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({
Header: { context: { _jsns: 'urn:zimbra', format: { _content: 'js', type: 'js' } } },
Body: {
AuthRequest: {
_jsns: 'urn:zimbraAccount',
account: { by: 'name', _content: env.ZIMBRA_CRON_USER },
password: { _content: env.ZIMBRA_CRON_PASS }
}
}
})
});
const authData = await authResp.json();
const token = authData?.Body?.AuthResponse?.authToken?.[0]?._content;
if (!token) throw new Error('Authentification Zimbra (compte cron) échouée');

const bin = atob(pdfBase64);
const bytes = new Uint8Array(bin.length);
for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
const pdfBlob = new Blob([bytes], { type: 'application/pdf' });
const formData = new FormData();
formData.append('file', pdfBlob, filename || 'document.pdf');
const upResp = await fetch(ZIMBRA_UPLOAD_URL, {
method: 'POST',
headers: { 'Cookie': `ZM_AUTH_TOKEN=${token}` },
body: formData,
});
const upText = await upResp.text();
const upMatch = upText.match(/^\s*(\d+)\s*,\s*'([^']*)'\s*,\s*'([^']*)'/);
if (!upMatch || upMatch[1] !== '200') throw new Error('Échec upload pièce jointe : ' + upText.slice(0, 200));
const attachId = upMatch[3];

const sendResp = await fetch(ZIMBRA_SOAP_URL, {
method: 'POST',
headers: { 'Content-Type': 'application/json', 'Cookie': `ZM_AUTH_TOKEN=${token}` },
body: JSON.stringify({
Header: { context: { _jsns: 'urn:zimbra', format: { _content: 'js', type: 'js' }, authToken: [{ _content: token }] } },
Body: {
SendMsgRequest: {
_jsns: 'urn:zimbraMail',
m: { su: { _content: subject }, e: [{ t: 't', a: to }], mp: { ct: 'text/html', content: { _content: bodyHtml } }, attach: { aid: attachId } }
}
}
})
});
if (!sendResp.ok) throw new Error('Envoi email échoué (' + sendResp.status + ')');
}

async function generateWeeklyReport(env, override, vues = []) {
const { from, to, bilans, byAR: byARreel } = await getWeekData(env, override);
const stores = await getMagasinsServerSide();
const storeStatsMap = await getStoreStatsMap(env);
const coverageReel = buildArStoreCoverage(stores, storeStatsMap);
vuesAvecCles(vues, stores);
const byAR = { ...byARreel }, byVue = {};
const coverage = { ...coverageReel };
const unmatchedNames = findUnmatchedStoreStatsNames(stores, storeStatsMap);
const hasStoreStats = Object.keys(storeStatsMap).length > 0;
const kaizenNotStartedByAR = await getKaizenNotStartedByAR(env);
// Observations Terrain (26/08) : intégrées à la synthèse IA de l'AR au même
// titre que les bilans/PEDLV/Kaizen, comme déjà fait pour le com hebdo du
// dimanche (generateComHebdoForAR) — sinon un AR sans bilan cette semaine
// mais actif sur Observations Terrain ressortait à tort avec une synthèse vide.
const { byAR: obsByAR } = await getObservationsGroupedByAR(env, stores);
// 27/12/2026 : périmètres des destinataires non animateurs (franchisés, directeurs pays, direction) : même synthèse, sur leurs magasins
for (const v of vues) {
const libs = vueLibelles(stores, v);
if (!libs.size) continue;
byAR[v.cle] = byVue[v.cle] = vueBilans(bilans, v);
coverage[v.cle] = buildArStoreCoverage(vueStores(stores, v), storeStatsMap)[v.cle] || { withData: [], withoutData: [] };
kaizenNotStartedByAR[v.cle] = Object.values(kaizenNotStartedByAR).flat().filter(n => libs.has(n));
obsByAR[v.cle] = Object.values(obsByAR).flat().filter(r => v.codes.has(String(r.storeCode)));
}

const sections = Object.entries(byAR).map(([ar, list]) => {
const parts = [];
parts.push(list.length
? `=== ${ar} (${list.length} bilan(s) de passage) ===\n` + list.map(resumeBilan).join('\n\n---\n\n')
: `=== ${ar} ===\nAucun bilan de passage enregistré cette semaine.`);
const cov = coverage[ar];
if (cov) {
if (cov.withData.length) {
parts.push(`Données «Pour être dans le vert» pour ${ar} :\n` + cov.withData.map(storeStatsSummaryText).join('\n'));
}
if (cov.withoutData.length) {
parts.push(`Magasins de ${ar} sans données «Pour être dans le vert» cette semaine : ${cov.withoutData.join(', ')}.`);
}
}
const kzNotStarted = kaizenNotStartedByAR[ar] || [];
if (kzNotStarted.length) {
parts.push(`Kaizen : audit du mois pas encore commencé pour ${kzNotStarted.join(', ')}.`);
}
const arObs = obsByAR[ar] || [];
if (arObs.length) {
parts.push(`Observations terrain de la semaine pour ${ar} :\n` + arObs.map(formatObservationLine).join('\n'));
}
return parts.join('\n\n');
}).join('\n\n\n');

const systemPrompt = `Tu prépares le bilan hebdomadaire du réseau Optical Center. Pour CHAQUE animateur listé (même ceux sans bilan cette semaine), produis 2 à 4 puces COURTES (une phrase chacune maximum) en te basant sur TOUTES les données disponibles pour lui : bilans de passage (sujets abordés, résultats), données «Pour être dans le vert» si présentes (CA, objectif, RAF, points de vigilance), observations terrain si présentes (constats notés au fil de l'eau, sans lien avec une visite formelle), et rappel Kaizen si présent (audit du mois pas encore commencé pour certains magasins — reste factuel et neutre, ne pas en faire une puce alarmiste). Si des magasins de cet animateur n'ont pas de données «Pour être dans le vert» cette semaine, ajoute UNE puce factuelle et neutre le mentionnant (pas de jugement, juste l'information). Si un animateur n'a ni bilan, ni données, ni observation, une seule puce suffit. Reste factuel, base-toi uniquement sur les données fournies. Le tableau chiffré est déjà généré séparément, ne répète pas les chiffres bruts de comptage (nombre de bilans/magasins/observations) dans tes puces — concentre-toi sur le contenu qualitatif et les résultats. ATTENTION sur la rentabilité salariale (renta) : c'est un ratio coût salarial/CA où plus BAS est MEILLEUR — ne jamais qualifier une valeur supérieure à l'objectif de positive, c'est l'inverse d'un CA ou d'un taux de vente classique.

Réponds uniquement en JSON valide, sans texte avant/après, sans balises markdown, sous la forme :
IMPORTANT JSON : n'utilise JAMAIS le caractère guillemet droit (") à l'intérieur des valeurs de texte (ça casse le JSON) — utilise des guillemets français « » ou pas de guillemets du tout, y compris pour citer "Pour être dans le vert" ou tout autre nom entre guillemets.
{ "Nom Animateur 1": ["puce 1", "puce 2"], "Nom Animateur 2": ["puce 1", "puce 2"], ... }
Utilise exactement les noms d'animateurs tels que donnés en entrée, comme clés.`;

let byArBullets = {};
const hasObservations = Object.values(obsByAR).some(list => list.length);
const debugInfo = { from, to, totalBilans: bilans.length, hasStoreStats, hasObservations, byAR: Object.fromEntries(Object.entries(byAR).map(([k,v]) => [k, v.length])) };

if ((bilans.length || hasStoreStats || hasObservations) && env.ANTHROPIC_API_KEY) {
const claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
method: 'POST',
headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 4000, thinking: { type: 'disabled' }, system: systemPrompt, messages: [{ role: 'user', content: sections }] }),
});
const claudeData = await claudeResp.json();
if (claudeResp.ok) {
const rawText = (claudeData.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
try { byArBullets = extractJson(rawText); }
catch(e) { byArBullets = { 'Erreur': ['Réponse IA non-JSON : ' + e.message + ' | debug: ' + JSON.stringify({stop_reason: claudeData.stop_reason, contentBlockTypes: (claudeData.content || []).map(c => c.type), model: claudeData.model, usage: claudeData.usage}).slice(0, 500)] }; }
} else {
byArBullets = { 'Erreur': ['Erreur génération synthèse IA : ' + JSON.stringify(claudeData)] };
}
}

const subject = `Bilan hebdomadaire réseau — semaine du ${from.split('-').reverse().join('/')} au ${to.split('-').reverse().join('/')}`;
// les synthèses des vues sont mises à part : le mail d'Olivier (réseau) n'en tient pas compte
const byVueBullets = {};
for (const v of vues) if (byArBullets[v.cle]) { byVueBullets[v.cle] = byArBullets[v.cle]; delete byArBullets[v.cle]; }
return { subject, from, to, byAR: byARreel, byVue, byVueBullets, byArBullets, coverage: coverageReel, unmatchedNames, debugInfo };
}

function formatHumeur(v) { return v === null || v === undefined ? '—' : v.toFixed(1); }

function formatDuree(v) {
if (v === null || v === undefined) return '—';
const totalMin = Math.round(v * 60);
const h = Math.floor(totalMin / 60);
const m = totalMin % 60;
return `${h}h${String(m).padStart(2, '0')}`;
}

async function saveWeeklyReport(env, reportType, scope, weekFrom, weekTo, content) {
if (!env.DB) return;
try {
await env.DB.prepare(
`INSERT INTO weekly_reports (report_type, scope, week_from, week_to, content) VALUES (?, ?, ?, ?, ?)`
).bind(reportType, scope, weekFrom, weekTo, content).run();
} catch(e) { console.error('Erreur sauvegarde weekly_reports:', e); }
}

function bulletsToText(sectionsMap) {
return Object.entries(sectionsMap).map(([title, bullets]) =>
title + ' :\n' + (Array.isArray(bullets) ? bullets : [bullets]).map(b => '- ' + b).join('\n')
).join('\n\n');
}

const MOIS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
function moisLabel(isoDate) {
const d = new Date(isoDate + 'T00:00:00Z');
return MOIS_FR[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
}

function mostRecentMonthRange() {
const now = new Date();
const firstOfThisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
const lastOfPrevMonth = new Date(firstOfThisMonth.getTime() - 24 * 60 * 60 * 1000);
const firstOfPrevMonth = new Date(Date.UTC(lastOfPrevMonth.getUTCFullYear(), lastOfPrevMonth.getUTCMonth(), 1));
const fmt = d => d.toISOString().slice(0, 10);
return { from: fmt(firstOfPrevMonth), to: fmt(lastOfPrevMonth) };
}

async function getWeeklyReportsForRange(env, from, to) {
if (!env.DB) return [];
try {
const { results } = await env.DB.prepare(
'SELECT * FROM weekly_reports WHERE week_from >= ? AND week_from <= ? ORDER BY scope, week_from'
).bind(from, to).all();
return results;
} catch(e) { return []; }
}

async function generateMonthlyReport(env, override, vues = []) {
const { from, to } = override || mostRecentMonthRange();
const { byAR } = await getWeekData(env, { from, to });
const storesRef = await getMagasinsServerSide();
vuesAvecCles(vues, storesRef);
const weeklyRows = await getWeeklyReportsForRange(env, from, to);
const arStats = computeArStats(byAR);
const mois = from.slice(0, 7);
const kaizenByAR = await getKaizenMonthByAR(env, mois);
// 27/12/2026 : périmètres des destinataires non animateurs (synthèses hebdo enregistrées sous leur nom, Kaizen de leurs magasins)
const kzReel = Object.values(kaizenByAR).flat();
for (const v of vues) { const libs = vueLibelles(storesRef, v); if (libs.size) kaizenByAR[v.cle] = kzReel.filter(k => libs.has(k.libelle)); }

const bilanHebdoByScope = {};
const comHebdoByScope = {};
weeklyRows.forEach(r => {
const target = r.report_type === 'bilan_hebdo' ? bilanHebdoByScope : comHebdoByScope;
if (!target[r.scope]) target[r.scope] = [];
target[r.scope].push(`Semaine du ${r.week_from} :\n${r.content}`);
});

const allARs = Array.from(new Set([...Object.keys(byAR), ...Object.keys(kaizenByAR)]));
vues.forEach(v => { if (kaizenByAR[v.cle] && !allARs.includes(v.cle)) allARs.push(v.cle); });
const sections = allARs.map(ar => {
const parts = [`=== ${ar} ===`];
const bh = bilanHebdoByScope[ar] || [];
const ch = comHebdoByScope[ar] || [];
if (bh.length) parts.push(`Synthèses hebdo du mois (bilans) :\n` + bh.join('\n\n'));
if (ch.length) parts.push(`Com hebdo du mois :\n` + ch.join('\n\n'));
if (!bh.length && !ch.length) parts.push('(Aucune synthèse hebdomadaire enregistrée ce mois-ci pour cet animateur.)');
const kz = kaizenByAR[ar] || [];
if (kz.length) {
const kzText = kz.map(s => s.audited
? `${s.libelle} : ${s.score}/${s.scoreMax}${s.closed ? '' : ' (en cours, pas encore clôturé)'}`
: `${s.libelle} : audit Kaizen non réalisé ce mois-ci`
).join('\n');
parts.push(`Kaizen du mois (audit 5S, /${kz[0]?.scoreMax ?? 50} points) :\n${kzText}`);
}
return parts.join('\n\n');
}).join('\n\n\n');

const systemPrompt = `Tu prépares le bilan MENSUEL du réseau Optical Center, à partir des synthèses hebdomadaires déjà rédigées durant le mois pour chaque animateur, et des résultats Kaizen (audit mensuel 5S par magasin) du mois. Pour CHAQUE animateur listé, produis 3 à 5 puces courtes qui dégagent les tendances du mois : évolution semaine après semaine, sujets récurrents, points d'amélioration, réussites. Intègre les résultats Kaizen quand ils sont fournis — ce sont des données nouvelles (pas déjà affichées dans le tableau chiffré), mentionne les scores notables et signale explicitement tout magasin n'ayant pas encore été audité ce mois-ci, sans dramatiser. Le tableau chiffré du mois (bilans de passage) est fourni séparément, ne répète pas ces chiffres bruts — concentre-toi sur les tendances qualitatives dans la durée. Si un animateur n'a aucune synthèse hebdo ni donnée Kaizen ce mois-ci, une seule puce neutre suffit. Reste factuel, base-toi uniquement sur les données fournies. ATTENTION sur la rentabilité salariale (renta) : c'est un ratio coût salarial/CA où plus BAS est MEILLEUR — ne jamais qualifier une valeur supérieure à l'objectif de positive.

Réponds uniquement en JSON valide, sans texte avant/après, sans balises markdown, sous la forme :
IMPORTANT JSON : n'utilise JAMAIS le caractère guillemet droit (") à l'intérieur des valeurs de texte (ça casse le JSON) — utilise des guillemets français « » ou pas de guillemets du tout, y compris pour citer "Pour être dans le vert" ou tout autre nom entre guillemets.
{ "Nom Animateur 1": ["puce 1", "puce 2", "puce 3"], "Nom Animateur 2": [...], ... }
Utilise exactement les noms d'animateurs tels que donnés en entrée, comme clés.`;

let byArBullets = {};
if (weeklyRows.length && env.ANTHROPIC_API_KEY) {
const claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
method: 'POST',
headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 4500, thinking: { type: 'disabled' }, system: systemPrompt, messages: [{ role: 'user', content: sections }] }),
});
const claudeData = await claudeResp.json();
if (claudeResp.ok) {
const rawText = (claudeData.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
try { byArBullets = extractJson(rawText); }
catch(e) { byArBullets = { 'Erreur': ['Réponse IA non-JSON : ' + e.message + ' | debug: ' + JSON.stringify({stop_reason: claudeData.stop_reason, contentBlockTypes: (claudeData.content || []).map(c => c.type), model: claudeData.model, usage: claudeData.usage}).slice(0, 500)] }; }
} else {
byArBullets = { 'Erreur': ['Erreur génération synthèse IA : ' + JSON.stringify(claudeData)] };
}
}

const subject = `Bilan mensuel réseau — ${moisLabel(from)}`;
const byVueBullets = {};
for (const v of vues) if (byArBullets[v.cle]) { byVueBullets[v.cle] = byArBullets[v.cle]; delete byArBullets[v.cle]; }
return { subject, from, to, byAR, arStats, byArBullets, byVueBullets, weeklyRowsCount: weeklyRows.length };
}

// Tableau taux entretiens / lancements par magasin (phase 3, 18/09 — révisé
// le 18/09 pour exclure Écoute&FB) — types comptés : TYPES_ENTRETIENS_COMPTES
// (pilotage optique/audio, valorisation, remotivation depuis le 26/09,
// recadrage depuis le 08/10) ; écoute_fb exclu, un magasin sans donnée à 0%.
// Dénominateur = entretiens attendus (hors manager, absences longue durée déduites).
function htmlEntretiensLancementsTable(stores, map, moisLabel) {
const rows = stores.map(s => {
const d = map[s.code] || { tauxLancements: 0, tauxEntretiens: 0, nbVus: 0, nbEligibles: 0 };
return [s.libelle, `${d.tauxLancements}%`, `${d.tauxEntretiens}% (${d.nbVus}/${d.nbEligibles})`];
});
return `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:16px 0 6px;border-bottom:1px solid #CC1719;padding-bottom:3px">Suivi Managers — taux ${moisLabel ? 'de ' + moisLabel : 'du mois'}</h3>` +
htmlStatsTable(['Magasin', 'Lancements de journée', 'Entretiens individuels'], rows);
}

// 27/12/2026 : qui reçoit quel mail automatique (grille de Suivi Stats › Réglages › Qui reçoit la com hebdo ?).
// typeId : 'bilan-hebdo' | 'relance-visite' | 'fin-de-mois' | 'bilan-mensuel'. Si Suivi Stats est injoignable, on garde l'ancien comportement.
async function filtreMail(typeId) {
let liste = null;
if (_suiviBinding && typeof _suiviBinding.mailsDestinataires === 'function') {
try { const l = await _suiviBinding.mailsDestinataires(typeId); if (Array.isArray(l)) liste = l; } catch (e) { console.error('Destinataires du mail ' + typeId + ' indisponibles :', e); }
}
if (!liste) return { arOk: () => true, reseau: [OLIVIER_EMAIL], vues: [] };
// mode : ar (son mail d'animateur) | reseau (copie du mail du réseau complet) | vue (mail rédigé sur son périmètre) ; absent = ancien format
const m = new Map(liste.filter(x => !x.mode || x.mode === 'ar').map(x => [String(x.email).toLowerCase(), !!x.recoit]));
const reseau = liste.filter(x => x.recoit && (x.mode ? x.mode === 'reseau' : x.categorie === 'direction')).map(x => String(x.email).toLowerCase());
const vues = liste.filter(x => x.recoit && x.mode === 'vue' && (x.codes || []).length).map(x => ({ nom: x.nom || x.email, email: String(x.email).toLowerCase(), codes: new Set(x.codes.map(String)), perimetreLibelle: x.perimetreLibelle || '' }));
return { arOk: email => m.get(String(email || '').toLowerCase()) === true, reseau: liste.some(x => x.mode === 'reseau' || x.categorie === 'direction') ? reseau : [OLIVIER_EMAIL], vues };
}
// Vues (périmètres de destinataires non animateurs) : chaque vue devient un « pseudo-animateur » qui porte son nom (clé unique) sur les magasins de son périmètre.
function vuesAvecCles(vues, stores) {
const reels = new Set(stores.map(x => normalizeName(x.animateur)).filter(Boolean));
vues.forEach(v => { v.cle = reels.has(normalizeName(v.nom)) ? `${v.nom} (périmètre)` : v.nom; });
return vues;
}
const vueStores = (stores, v) => stores.filter(x => v.codes.has(String(x.code))).map(x => ({ ...x, animateur: v.cle, animateurEmail: v.email }));
const vueLibelles = (stores, v) => new Set(vueStores(stores, v).map(x => x.libelle));
const vueBilans = (bilans, v) => bilans.filter(b => v.codes.has(String(bilanMagasinCode(b))));
const vueRelabel = (liste, libs, v) => liste.filter(i => libs.has(i.libelleMagasin || i.libelle)).map(i => ({ ...i, animateur: v.cle }));
// Copie « réseau » : même mail pour chaque personne de la direction cochée.
async function envoyerReseau(env, filtre, mail) {
for (const to of filtre.reseau) { try { await zimbraSendMail(env, { ...mail, to }); } catch (e) { console.error('Envoi mail réseau échoué pour', to, e); } }
}
async function sendMonthlyReport(env, override) {
const filtre = await filtreMail('bilan-mensuel');
const { subject, arStats, byArBullets, byVueBullets } = await generateMonthlyReport(env, override, filtre.vues);
let stores = await getMagasinsServerSide();
// 26/09 : le bilan mensuel part le 1er — on calcule le mois écoulé (même
// plage que generateMonthlyReport), pas le mois qui commence.
const moisBilan = (override || mostRecentMonthRange()).from.slice(0, 7);
const moisBilanLabel = moisLabelKaizen(moisBilan);
const entretiensLancementsMap = await getEntretiensLancementsMap(env, moisBilan);

const olivierTable = htmlStatsTable(
['Animateur', 'Magasins visités', 'Bilans', 'Humeur moy. /4', 'Durée moy.'],
arStats.map(s => [s.label, s.nbMagasins, s.nbBilans, formatHumeur(s.avgHumeur), formatDuree(s.avgDuree)])
);
const olivierBullets = htmlBulletSections(byArBullets);
const olivierSuiviManagers = htmlEntretiensLancementsTable(stores.filter(s => s.animateur), entretiensLancementsMap, moisBilanLabel);
await envoyerReseau(env, filtre, { subject, bodyHtml: wrapEmailBody(olivierTable + olivierBullets + olivierSuiviManagers) });

// 27/12/2026 : destinataires non animateurs = « pseudo-animateurs » sur les magasins de leur périmètre seulement
const estVue = {};
for (const v of filtre.vues) { if (!vueLibelles(stores, v).size) continue; estVue[v.cle] = true; stores = [...stores, ...vueStores(stores, v)]; }
for (const [ar, bullets] of Object.entries({ ...byArBullets, ...byVueBullets })) {
if (ar === 'Erreur') continue;
const arEmail = getArEmail(stores, ar);
if (!arEmail || (!estVue[ar] && !filtre.arOk(arEmail))) continue;
const arBulletsHtml = htmlBulletSections({ [ar]: bullets });
const arStoresList = stores.filter(s => s.animateur === ar);
const arSuiviManagers = htmlEntretiensLancementsTable(arStoresList, entretiensLancementsMap, moisBilanLabel);
try {
await zimbraSendMail(env, { to: arEmail, subject: `Bilan mensuel — ${ar}`, bodyHtml: wrapEmailBody(arBulletsHtml + arSuiviManagers) });
} catch(e) { console.error('Envoi bilan mensuel échoué pour', ar, e); }
}
}

// Jauge progressive (18/09) — même donnée que le tableau du bilan mensuel,
// mais affichée pendant le mois pour que les AR voient venir le retard avant
// la clôture plutôt que de le découvrir a posteriori dans le récap mensuel.
function htmlEntretiensLancementsGaugeSection(stores, map, scopeLabel) {
if (!stores.length) return '';
const moisActuelLabel = moisLabelKaizen(parisTodayIso().slice(0, 7));
const title = `<h3 style="font-family:Arial,Helvetica,sans-serif;color:#CC1719;font-size:14px;margin:16px 0 6px;border-bottom:1px solid #CC1719;padding-bottom:3px">📋 Entretiens & lancements — ${moisActuelLabel} (en cours)</h3>`;
const rows = stores.map(s => {
const d = map[s.code] || { nbVus: 0, nbEligibles: 0, joursLances: 0, joursOuverts: 0 };
return [s.libelle, `${d.nbVus}/${d.nbEligibles}`, `${d.joursLances}/${d.joursOuverts || '?'}`];
});
return title + htmlStatsTable(['Magasin', 'Collaborateurs pilotés', 'Jours avec lancement'], rows);
}

async function sendWeeklyReport(env, override, arFilter) {
const filtre = await filtreMail('bilan-hebdo');
const vues = arFilter ? [] : filtre.vues;
const { subject, from, to, byAR, byVue, byVueBullets, byArBullets, coverage, unmatchedNames } = await generateWeeklyReport(env, override, vues);
let stores = await getMagasinsServerSide();
const storeStatsCountMap = await getStoreStatsCountMap(env);
const lastVisitMap = await getLastVisitMap(env);
const lastObservationMap = await getLastObservationMap(env);
const lastBilanSnapshots = await getLastBilanSnapshots(env);
let stuckActionsAll = computeStuckActions(stores, lastBilanSnapshots);
const storeStatsMap = await getStoreStatsMap(env);
let stuckPedlvAll = await computeStuckPedlvItemsForStores(env, stores, storeStatsMap);
const entretiensLancementsMap = await getEntretiensLancementsMap(env);
let suivisEnRetardAll = await getSuivisEnRetard(env, stores);
const todayISO = new Date().toISOString().slice(0, 10);
const overdueAll = computeOverdueStores(stores, lastVisitMap, todayISO, lastObservationMap);
const lastVisitByLibelle = {};
stores.forEach(s => {
const bilanDate = lastVisitMap[s.code] || null;
const obsDate = lastObservationMap[normalizeName(s.libelle)] || null;
lastVisitByLibelle[normalizeName(s.libelle)] = [bilanDate, obsDate].filter(Boolean).sort().slice(-1)[0] || null;
});
const overdueCountByAr = {};
overdueAll.forEach(s => { overdueCountByAr[s.animateur] = (overdueCountByAr[s.animateur] || 0) + 1; });
// Observations Terrain (26/08) : un magasin observé sans bilan cette semaine
// doit compter dans "Magasins visités" (jamais dans "Bilans") — voir
// computeArStats et computeFullStoreStats.
const { byAR: obsByAR } = await getObservationsGroupedByAR(env, stores);
const obsMagasinsByAR = obsMagasinsCodesByAR(obsByAR);

if (!arFilter) {
const arStats = computeArStats(byAR, obsMagasinsByAR);
const olivierTable = htmlStatsTable(
['Animateur', 'Magasins visités', 'Bilans', 'Humeur moy. /4', 'Durée moy.', 'Pour être dans le vert', 'En retard (28j+)'],
arStats.map(s => {
const cov = coverage[s.label];
const covLabel = cov ? `${cov.withData.length}/${cov.withData.length + cov.withoutData.length}` : '—';
return [s.label, s.nbMagasins, s.nbBilans, formatHumeur(s.avgHumeur), formatDuree(s.avgDuree), covLabel, overdueCountCell(overdueCountByAr[s.label] || 0)];
})
);
const olivierBullets = htmlBulletSections(byArBullets);
const unmatchedSection = htmlUnmatchedNamesSection(unmatchedNames || []);
const stuckActionsSection = htmlStuckActionsSection(stuckActionsAll, 'du réseau');
const stuckPedlvSection = htmlStuckPedlvIndicateursSection(stuckPedlvAll, 'du réseau');
const gaugeSection = htmlEntretiensLancementsGaugeSection(stores.filter(s => s.animateur), entretiensLancementsMap, 'du réseau');
const checklistSection = htmlChecklistReseauOubliesSection(byAR);
const suivisRetardSection = htmlSuivisEnRetardSection(suivisEnRetardAll, 'dans le réseau');
await envoyerReseau(env, filtre, { subject, bodyHtml: wrapEmailBody(olivierTable + olivierBullets + checklistSection + stuckActionsSection + stuckPedlvSection + suivisRetardSection + unmatchedSection + gaugeSection) });
await saveWeeklyReport(env, 'bilan_hebdo', 'ALL', from, to, bulletsToText(byArBullets));
}

// 27/12/2026 : les périmètres des destinataires non animateurs rejoignent la boucle comme des « pseudo-animateurs »
// (magasins, bilans et listes de leur périmètre seulement ; jamais ceux des autres)
const estVue = {};
for (const v of vues) {
const libs = vueLibelles(stores, v); if (!libs.size) continue;
estVue[v.cle] = true;
stores = [...stores, ...vueStores(stores, v)];
stuckActionsAll = [...stuckActionsAll, ...vueRelabel(stuckActionsAll, libs, v)];
stuckPedlvAll = [...stuckPedlvAll, ...vueRelabel(stuckPedlvAll, libs, v)];
suivisEnRetardAll = [...suivisEnRetardAll, ...vueRelabel(suivisEnRetardAll, libs, v)];
byAR[v.cle] = byVue[v.cle] || [];
}
for (const [ar, bullets] of Object.entries({ ...byArBullets, ...byVueBullets })) {
if (ar === 'Erreur') continue;
if (arFilter && normalizeName(ar) !== normalizeName(arFilter)) continue;
if (!arFilter) await saveWeeklyReport(env, 'bilan_hebdo', ar, from, to, bulletsToText({ [ar]: bullets }));

const arEmail = getArEmail(stores, ar);
if (!arEmail || (!arFilter && !estVue[ar] && !filtre.arOk(arEmail))) continue;
const arBilans = byAR[ar] || [];
const arStores = stores.filter(s => normalizeName(s.animateur) === normalizeName(ar));
const storeStats = arStores.length ? computeFullStoreStats(arStores, arBilans, lastObservationMap) : computeStoreStats(arBilans);
const arTable = storeStats.length
? htmlStatsTable(
['Magasin', 'Bilans', 'Dernière visite', 'Humeur moy. /4', 'Durée moy.', 'PEDLV (utilisations)'],
storeStats.map(s => [
s.label, s.nbBilans, lastVisitCell(lastVisitByLibelle[normalizeName(s.label)], todayISO), formatHumeur(s.avgHumeur), formatDuree(s.avgDuree),
storeStatsCountMap[normalizeName(s.label)] || 0,
])
)
: '';
const arBulletsHtml = htmlBulletSections({ [ar]: bullets });
const arStuckActions = stuckActionsAll.filter(a => normalizeName(a.animateur) === normalizeName(ar));
const arStuckActionsHtml = htmlStuckActionsSection(arStuckActions, 'de votre périmètre');
const arStuckPedlv = stuckPedlvAll.filter(i => normalizeName(i.animateur) === normalizeName(ar));
const arStuckPedlvHtml = htmlStuckPedlvIndicateursSection(arStuckPedlv, 'de votre périmètre');
const arGaugeHtml = htmlEntretiensLancementsGaugeSection(arStores, entretiensLancementsMap, 'de votre périmètre');
const arSuivisRetardHtml = htmlSuivisEnRetardSection(suivisEnRetardAll.filter(i => normalizeName(i.animateur) === normalizeName(ar)), 'sur votre périmètre');
try {
await zimbraSendMail(env, { to: arEmail, subject: `Bilan hebdomadaire — ${ar}`, bodyHtml: wrapEmailBody(arTable + arBulletsHtml + arStuckActionsHtml + arStuckPedlvHtml + arSuivisRetardHtml + arGaugeHtml) });
} catch(e) { console.error('Envoi bilan hebdo échoué pour', ar, e); }
}
}

async function sendVisitReminders(env) {
const filtre = await filtreMail('relance-visite');
const stores = await getMagasinsServerSide();
const lastVisitMap = await getLastVisitMap(env);
const lastObservationMap = await getLastObservationMap(env);
const todayISO = new Date().toISOString().slice(0, 10);
const overdueAll = computeOverdueStores(stores, lastVisitMap, todayISO, lastObservationMap);

// Digest score de santé (dérive / accumulation de signaux) — vient
// compléter cette même relance visite plutôt qu'un envoi séparé, comme
// discuté. Ne casse jamais l'envoi de la relance visite en cas de souci
// (ex: table store_health_score_history pas encore créée).
let healthDigestAll = [];
let noDataAll = [];
try {
const healthResult = await computeHealthDigest(env);
healthDigestAll = healthResult.digest;
noDataAll = healthResult.noData;
} catch(e) { console.error('Erreur calcul digest score de santé:', e); }

if (!overdueAll.length && !healthDigestAll.length) return;

const byAR = {};
overdueAll.forEach(s => {
(byAR[s.animateur] ??= { overdue: [], digest: [] }).overdue.push(s);
});
healthDigestAll.forEach(s => {
(byAR[s.animateur] ??= { overdue: [], digest: [] }).digest.push(s);
});

// Regroupement par AR des magasins sans assez de données pour un score — ne crée
// jamais d'envoi à lui seul (ne modifie pas byAR), vient seulement enrichir
// un mail déjà déclenché par un retard ou un signal de santé cette semaine-là.
const noDataByAr = {};
noDataAll.forEach(s => { (noDataByAr[s.animateur] ??= []).push(s); });

for (const [ar, { overdue, digest }] of Object.entries(byAR)) {
const arEmail = getArEmail(stores, ar);
if (!arEmail || !filtre.arOk(arEmail)) continue;
const subjectBits = [];
if (overdue.length) subjectBits.push(`${overdue.length} en retard`);
if (digest.length) subjectBits.push(`${digest.length} à surveiller`);
try {
await zimbraSendMail(env, {
to: arEmail,
subject: `⚠️ Relance visite — ${subjectBits.join(' · ')}`,
bodyHtml: wrapEmailBody(htmlOverdueSection(overdue, 'de votre périmètre') + htmlHealthDigestSection(digest, 'de votre périmètre', noDataByAr[ar] || [])),
});
} catch(e) { console.error('Envoi relance visite échoué pour', ar, e); }
}

// 27/12/2026 : même relance pour les destinataires non animateurs (franchisés, directeurs pays, direction), sur leur périmètre seulement
for (const v of filtre.vues) {
const dansVue = x => v.codes.has(String(x.code));
const overdue = overdueAll.filter(dansVue), digest = healthDigestAll.filter(dansVue), noData = noDataAll.filter(dansVue);
if (!overdue.length && !digest.length) continue;
const bits = [];
if (overdue.length) bits.push(`${overdue.length} en retard`);
if (digest.length) bits.push(`${digest.length} à surveiller`);
try {
await zimbraSendMail(env, { to: v.email, subject: `⚠️ Relance visite — ${bits.join(' · ')}`, bodyHtml: wrapEmailBody(htmlOverdueSection(overdue, 'de votre périmètre') + htmlHealthDigestSection(digest, 'de votre périmètre', noData)) });
} catch(e) { console.error('Envoi relance visite échoué pour', v.email, e); }
}

try {
const subjectBits = [];
if (overdueAll.length) subjectBits.push(`${overdueAll.length} en retard`);
if (healthDigestAll.length) subjectBits.push(`${healthDigestAll.length} à surveiller`);
await envoyerReseau(env, filtre, {
subject: `⚠️ Relance visite — ${subjectBits.join(' · ')} sur le réseau`,
bodyHtml: wrapEmailBody(htmlOverdueSection(overdueAll, 'du réseau') + htmlHealthDigestSection(healthDigestAll, 'du réseau', noDataAll)),
});
} catch(e) { console.error('Envoi relance visite (réseau) échoué:', e); }
}

function stripJsonFences(text) {
let t = text.trim();
t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
return t.trim();
}

function repairEscapedUnicode(str) {
return str.replace(/\\u([0-9a-fA-F]{4})/g, (m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function repairEscapedUnicodeDeep(value) {
if (typeof value === 'string') return repairEscapedUnicode(value);
if (Array.isArray(value)) return value.map(repairEscapedUnicodeDeep);
if (value && typeof value === 'object') {
const out = {};
for (const [k, v] of Object.entries(value)) out[k] = repairEscapedUnicodeDeep(v);
return out;
}
return value;
}

// 29/11/2026 : réparation des deux défauts vus dans les réponses de l'IA (coms non envoyées) :
// 1. retour à la ligne / tabulation bruts à l'intérieur d'un texte → « Bad control character » ;
// 2. guillemet droit non échappé à l'intérieur d'un texte (ex. un petit "bonjour" qui change tout) → JSON coupé.
// Un guillemet n'est considéré comme fermant que s'il est suivi (espaces ignorés) de , } ] : ou de la fin du texte.
function reparerJson(t) {
let out = '', dans = false;
for (let i = 0; i < t.length; i++) {
const c = t[i];
if (!dans) { out += c; if (c === '"') dans = true; continue; }
if (c === '\\') { out += c + (t[i + 1] || ''); i++; continue; }
if (c === '"') {
let j = i + 1; while (j < t.length && /\s/.test(t[j])) j++;
if (j >= t.length || ',}]:'.includes(t[j])) { out += c; dans = false; } else out += '\\"';
continue;
}
if (c === '\n') { out += '\\n'; continue; }
if (c === '\r') { continue; }
if (c === '\t') { out += '\\t'; continue; }
if (c.charCodeAt(0) < 32) { out += ' '; continue; }
out += c;
}
return out;
}
// Parcourt le texte (en respectant les chaînes JSON) et renvoie le dernier objet {...}
// équilibré qui se parse, ou null.
function dernierObjetJsonValide(text) {
const trouves = [];
let profondeur = 0, debut = -1, dansChaine = false, echap = false;
for (let i = 0; i < text.length; i++) {
const ch = text[i];
if (dansChaine) { if (echap) echap = false; else if (ch === '\\') echap = true; else if (ch === '"') dansChaine = false; continue; }
if (ch === '"') { if (profondeur > 0) dansChaine = true; continue; }
if (ch === '{') { if (profondeur === 0) debut = i; profondeur++; }
else if (ch === '}' && profondeur > 0) { profondeur--; if (profondeur === 0 && debut >= 0) { trouves.push(text.slice(debut, i + 1)); debut = -1; } }
}
for (let k = trouves.length - 1; k >= 0; k--) { try { return JSON.parse(trouves[k]); } catch (e) { /* suivant */ } }
return null;
}

function extractJson(text) {
const cleaned = stripJsonFences(text);
try {
return repairEscapedUnicodeDeep(JSON.parse(cleaned));
} catch (e) {
const match = cleaned.match(/\{[\s\S]*\}/);
const brut = match ? match[0] : cleaned;
try { return repairEscapedUnicodeDeep(JSON.parse(brut)); } catch (e2) {
// 27/12/2026 : l'IA a écrit un premier JSON, « Attends, … », puis un second JSON (échec « Com hebdo »).
// On prend le DERNIER objet JSON complet du texte (la version finale).
const dernier = dernierObjetJsonValide(cleaned);
if (dernier) return repairEscapedUnicodeDeep(dernier);
try { return repairEscapedUnicodeDeep(JSON.parse(reparerJson(brut))); }
catch (e3) { throw enrichJsonParseError(e2, brut); }
}
}
}

// V8 inclut la position du caractère fautif dans le message d'erreur de
// JSON.parse ("... at position 1234"). On s'en sert pour extraire un
// contexte AUTOUR du vrai point de casse, plutôt que de toujours logger le
// début du texte — inutile si le problème est plus loin (cas réel du 06/09,
// où les 1500 premiers caractères affichés à Olivier ne montraient jamais
// l'endroit du bug).
function enrichJsonParseError(err, text) {
const m = /position (\d+)/.exec(err.message || '');
if (!m) return err;
const pos = parseInt(m[1], 10);
const debut = Math.max(0, pos - 300);
const fin = Math.min(text.length, pos + 300);
const contexte = text.slice(debut, fin);
return new Error(err.message + ' | contexte autour du caractère ' + pos + ' : ...' + contexte + '...');
}

// Regroupe les observations terrain (table `observations`, alimentée par
// l'app Observations Terrain) par animateur, pour les intégrer au com hebdo
// du dimanche (ajouté le 21/08 — jusque-là seul le bouton manuel de l'app,
// retiré le même jour, communiquait ce contenu). Rattachement par libellé
// magasin exact (normalizeName), cohérent avec le reste du système : depuis
// le 21/08 la liste de magasins de l'app vient de magasins.csv, donc les
// libellés reçus correspondent déjà — sauf residus d'avant cette date, ou
// entrées "Info generale" non rattachées à un magasin. Ces deux cas partent
// dans `networkOnly` : visibles dans le com hebdo réseau, jamais dans un com
// hebdo par AR puisqu'on ne sait pas à qui les rattacher.
async function getObservationsGroupedByAR(env, stores) {
if (!env.DB) return { byAR: {}, networkOnly: [] };
let results;
try {
results = await selectSemaineEnCours(env, 'SELECT magasin, theme, tone, texte, jour_label FROM observations WHERE created_at >= ? ORDER BY id', 'SELECT magasin, theme, tone, texte, jour_label FROM observations ORDER BY id');
} catch(e) { return { byAR: {}, networkOnly: [] }; }
const storeByName = new Map(stores.map(s => [normalizeName(s.libelle), s]));
const byAR = {};
const networkOnly = [];
for (const r of results) {
if (r.magasin === 'Info generale') { networkOnly.push(r); continue; }
const store = storeByName.get(normalizeName(r.magasin));
if (!store || !store.animateur) { networkOnly.push(r); continue; }
(byAR[store.animateur] ??= []).push({ ...r, storeCode: store.code, storeLibelle: store.libelle });
}
return { byAR, networkOnly };
}

// Réduit le résultat de getObservationsGroupedByAR à {ar: Set(codes magasin)},
// pour compter les magasins "visités via observation" dans le bilan hebdo
// (26/08) sans dupliquer un observation = un bilan — un magasin avec 3
// observations la même semaine ne compte que pour 1 magasin visité.
function obsMagasinsCodesByAR(obsByAR) {
const out = {};
for (const [ar, list] of Object.entries(obsByAR)) {
out[ar] = new Set(list.map(r => r.storeCode).filter(Boolean));
}
return out;
}

function formatObservationLine(r) {
return `[${r.jour_label || ''}][${r.magasin}][${r.theme}][${r.tone === 'p' ? '+' : '-'}] ${r.texte}`;
}

// Clôture de journée Observations Terrain (22/08) : à chaque clic sur
// "Terminer la journée" côté client, un mail par magasin visité ce jour-là,
// envoyé à Olivier uniquement, en plus du com hebdo automatique du dimanche
// (inchangé). Le contenu vient directement du client (déjà en mémoire côté
// app, jamais reconstitué depuis D1 par date seule) pour ne jamais mélanger
// les observations d'un autre AR saisies le même jour sur d'autres magasins.
// Le magasin reçu (libellé tel que choisi dans le menu déroulant, donc déjà
// fiable) est résolu en code + libellé officiel via magasins.csv, même
// logique que getObservationsGroupedByAR.
async function sendObsDayCloseEmails(env, { ar, date, dateLabel, items }) {
const stores = await getMagasinsServerSide();
const storeByName = new Map(stores.map(s => [normalizeName(s.libelle), s]));
const dateAffichee = dateLabel || date || '';
const arAffiche = ar || 'non renseigné';

const byMagasin = {};
for (const it of items) {
(byMagasin[it.m] ??= []).push(it);
}

let sent = 0;
const erreurs = [];
const filtreObs = await filtreMail('obs-fin-journee');
for (const [magasinRecu, obsList] of Object.entries(byMagasin)) {
const store = storeByName.get(normalizeName(magasinRecu));
const libelle = store ? store.libelle : magasinRecu;
const code = store ? store.code : '?';
const items_html = obsList.map(o => `<div style="margin-bottom:10px"><div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#888884;margin-bottom:2px">${escapeHtml(o.th)} — ${o.t === 'p' ? 'Positif' : 'A ameliorer'}</div><div style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A">${encodeAstralAsHtmlEntities(escapeHtml(o.tx))}</div></div>`).join('');
const bodyHtml = wrapEmailBody(
`<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 14px"><b>Animateur :</b> ${escapeHtml(arAffiche)}<br><b>Magasin :</b> ${escapeHtml(libelle)} (${escapeHtml(code)})<br><b>Date :</b> ${escapeHtml(dateAffichee)}</p>` + items_html
);
const subject = `Observation terrain — ${dateAffichee} — ${libelle}`;
try {
await envoyerReseau(env, filtreObs, { subject, bodyHtml });
sent++;
} catch (e) {
erreurs.push(`${magasinRecu}: ${String(e)}`);
}
// Copie à l'animateur réseau du magasin (28/08, demande d'Olivier) — résolution
// côté serveur via magasins.csv (`animateurEmail`), jamais via le filtre AR affiché
// à l'écran côté client, cohérent avec le reste du système (bilan hebdo, com hebdo).
// Envoi séparé de celui d'Olivier (même pattern que sendWeeklyReport/sendComHebdo),
// dans un try/catch dédié : un échec ici ne doit jamais faire perdre le mail à
// Olivier, et inversement.
if (store && store.animateurEmail && store.animateurEmail !== OLIVIER_EMAIL) {
try {
await zimbraSendMail(env, { to: store.animateurEmail, subject, bodyHtml });
} catch (e) {
erreurs.push(`${magasinRecu} (AR ${store.animateur || '?'}): ${String(e)}`);
}
}
}
return { sent, total: Object.keys(byMagasin).length, erreurs };
}

async function generateComHebdoCore(contentSource, framing, env) {
if (!env.ANTHROPIC_API_KEY) throw new Error('Clé API Anthropic non configurée sur le Worker');

const systemPrompt = `Tu aides à rédiger une communication hebdomadaire interne à partir des remontées terrain de la semaine (bilans de passage, indicateurs, observations), ${framing}.

RÈGLES DE STYLE (à respecter strictement) :
- Ton motivant, jamais alarmiste.
- Ne JAMAIS pointer un magasin par son nom sur un point négatif — rester général ou parler de tendances plutôt que de nommer un magasin en difficulté.
- Cite toujours les magasins par leur nom (jamais par un prénom de manager ou un surnom) quand tu les mentionnes positivement.
- Tu écris en français.
- ATTENTION sur la rentabilité salariale (renta) : c'est un ratio coût salarial/CA où plus BAS est MEILLEUR — ne jamais qualifier une valeur supérieure à l'objectif de positive.

FORMATS ATTENDUS (réponds uniquement en JSON valide, sans texte avant/après, sans balises markdown) :
IMPORTANT JSON : n'utilise JAMAIS le caractère guillemet droit (") à l'intérieur des valeurs de texte (ça casse le JSON) — utilise des guillemets français « » ou pas de guillemets du tout, y compris pour citer "Pour être dans le vert" ou tout autre nom entre guillemets.
{
"slack1": {"titre": "emoji + titre court", "contenu": "1-2 phrases courtes, concises, sans détail superflu", "conclusion": "1 phrase percutante et brève"},
"slack2": {"titre": "emoji + titre court (angle différent de slack1)", "contenu": "1-2 phrases courtes, concises, sans détail superflu", "conclusion": "1 phrase percutante et brève"},
"slack3": {"titre": "emoji + titre court (angle différent de slack1 et slack2)", "contenu": "1-2 phrases courtes, concises, sans détail superflu", "conclusion": "1 phrase percutante et brève"},
"message_general": "message autonome avec emojis, 4-8 phrases, ton motivant, à poster tel quel",
"email_objet": "objet de l'email, sans emoji",
"email_corps": "email narratif plus long (8-15 phrases), SANS AUCUN EMOJI (contrainte technique Zimbra), ton professionnel et motivant"
}

IMPORTANT sur la longueur des messages Slack (slack1/slack2/slack3) : reste bref — vise un texte total (titre + contenu + conclusion) réduit d'environ un tiers par rapport à ce qui te semblerait naturel pour un message Slack. Va droit au but, une idée par message, pas de justification détaillée. Le message général et l'email, eux, gardent leur longueur habituelle.

Les 3 messages Slack doivent couvrir des angles différents (ex: un fait marquant de la semaine, un point de vigilance sans nommer de magasin, un encouragement/objectif pour la semaine à venir) — évite les répétitions entre eux.`;

const userPrompt = `Voici les remontées terrain de la semaine :\n\n${contentSource}`;

const claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
method: 'POST',
headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 5000, thinking: { type: 'disabled' }, system: systemPrompt, messages: [{ role: 'user', content: userPrompt }] }),
});
const claudeData = await claudeResp.json();
if (!claudeResp.ok) throw new Error('Erreur API Claude : ' + JSON.stringify(claudeData));

const rawText = (claudeData.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
try {
return extractJson(rawText);
} catch (e) {
throw new Error('Réponse IA non-JSON, impossible à parser : ' + e.message + ' | debug: ' + JSON.stringify({stop_reason: claudeData.stop_reason, contentBlockTypes: (claudeData.content || []).map(c => c.type), model: claudeData.model, usage: claudeData.usage}).slice(0, 500));
}
}

async function generateComHebdo(env, override) {
const { from, to, byAR } = await getWeekData(env, override);
const stores = await getMagasinsServerSide();
const storeStatsMap = await getStoreStatsMap(env);
const coverage = buildArStoreCoverage(stores, storeStatsMap);
const kaizenNotStartedByAR = await getKaizenNotStartedByAR(env);
const { byAR: obsByAR, networkOnly: obsNetworkOnly } = await getObservationsGroupedByAR(env, stores);

const sections = Object.entries(byAR)
.filter(([, list]) => list.length)
.map(([ar, list]) => `=== ${ar} (${list.length} bilan(s)) ===\n` + list.map(b => resumeBilan(b, { includeHumeur: false })).join('\n\n---\n\n'))
.join('\n\n\n');

const totalWithData = Object.values(coverage).reduce((s, c) => s + c.withData.length, 0);
const totalStores = Object.values(coverage).reduce((s, c) => s + c.withData.length + c.withoutData.length, 0);
const statsLines = Object.entries(coverage)
.filter(([, c]) => c.withData.length)
.map(([ar, c]) => `${ar} :\n` + c.withData.map(storeStatsSummaryText).join('\n'))
.join('\n\n');
const kzLines = Object.entries(kaizenNotStartedByAR)
.map(([ar, list]) => `${ar} : ${list.join(', ')}`)
.join('\n');
const obsAllLines = [...Object.values(obsByAR).flat(), ...obsNetworkOnly].map(formatObservationLine).join('\n');

const contentSource = [
sections || '(Aucun bilan de passage enregistré cette semaine sur le réseau.)',
statsLines
? `\n\nDonnées «Pour être dans le vert» cette semaine (${totalWithData}/${totalStores} magasins ont transmis) :\n${statsLines}`
: `\n\n(Aucun magasin n'a transmis de données «Pour être dans le vert» cette semaine, sur ${totalStores} magasins au total.)`,
kzLines ? `\n\nAudits Kaizen du mois pas encore commencés :\n${kzLines}` : '',
obsAllLines ? `\n\nObservations terrain de la semaine :\n${obsAllLines}` : '',
].join('');

const blocks = await generateComHebdoCore(contentSource, 'pour le directeur réseau qui communique sur l\'ensemble du réseau Optical Center', env);
return { from, to, blocks, coverage };
}

async function generateComHebdoForAR(arName, arBilans, arCoverage, env, kaizenNotStarted, arObservations) {
const bilanSource = arBilans.length
? arBilans.map(b => resumeBilan(b, { includeHumeur: false })).join('\n\n---\n\n')
: '(Aucun bilan de passage enregistré cette semaine pour ces magasins.)';

let statsSource = '';
if (arCoverage) {
if (arCoverage.withData.length) statsSource += `\n\nDonnées «Pour être dans le vert» :\n` + arCoverage.withData.map(storeStatsSummaryText).join('\n');
if (arCoverage.withoutData.length) statsSource += `\n\nMagasins sans données «Pour être dans le vert» cette semaine : ${arCoverage.withoutData.join(', ')}.`;
}
if (kaizenNotStarted && kaizenNotStarted.length) {
statsSource += `\n\nAudit Kaizen du mois pas encore commencé pour : ${kaizenNotStarted.join(', ')}.`;
}
if (arObservations && arObservations.length) {
statsSource += `\n\nObservations terrain de la semaine :\n` + arObservations.map(formatObservationLine).join('\n');
}

const blocks = await generateComHebdoCore(bilanSource + statsSource, `pour l'animateur réseau ${arName} qui communique à son équipe sur ses propres magasins`, env);
return blocks;
}

function formatComHebdoAsEmail(blocks) {
return [
`--- SLACK 1 ---`,
`${blocks.slack1?.titre}\n${blocks.slack1?.contenu}\n${blocks.slack1?.conclusion}`,
``,
`--- SLACK 2 ---`,
`${blocks.slack2?.titre}\n${blocks.slack2?.contenu}\n${blocks.slack2?.conclusion}`,
``,
`--- SLACK 3 ---`,
`${blocks.slack3?.titre}\n${blocks.slack3?.contenu}\n${blocks.slack3?.conclusion}`,
``,
`--- MESSAGE GÉNÉRAL ---`,
blocks.message_general,
``,
`--- EMAIL (objet: ${blocks.email_objet}) ---`,
blocks.email_corps,
].join('\n');
}

// 27/12/2026 : destinataires de la com hebdo gérés dans Suivi Stats (Réglages › Com hebdo). Renvoie null si Suivi Stats
// est injoignable ou n'a pas encore la fonction : on garde alors le comportement d'avant (animateurs seulement).
async function comHebdoDestinataires() {
if (!_suiviBinding || typeof _suiviBinding.comHebdoDestinataires !== 'function') return null;
try { const l = await _suiviBinding.comHebdoDestinataires(); return Array.isArray(l) ? l : null; }
catch (e) { console.error('Destinataires com hebdo indisponibles :', e); return null; }
}
const fusionnerCouverture = liste => ({ withData: liste.flatMap(c => (c && c.withData) || []), withoutData: liste.flatMap(c => (c && c.withoutData) || []) });
// Com d'un destinataire qui n'est pas un animateur (franchisé, directeur pays, direction) : même rédaction que pour un
// animateur, sur les magasins de son périmètre (bilans de la semaine, données PEDLV, Kaizen, observations).
async function comHebdoPourPerimetre(env, d, ctx) {
const codes = new Set((d.codes || []).map(String));
const mags = ctx.stores.filter(x => codes.has(String(x.code)));
if (!mags.length) return null;
const libs = new Set(mags.map(x => x.libelle));
const bilans = ctx.bilans.filter(b => codes.has(String((b.magasin && b.magasin.code) || b.magasin_code || '')));
const cov = buildArStoreCoverage(mags.map(x => ({ ...x, animateur: '*' })), ctx.storeStatsMap)['*'] || { withData: [], withoutData: [] };
const kz = Object.values(ctx.kaizenNotStartedByAR).flat().filter(n => libs.has(n));
const obs = Object.values(ctx.obsByAR).flat().filter(r => codes.has(String(r.storeCode)));
if (!ctx.manuel && !bilans.length && !cov.withData.length && !kz.length && !obs.length) return null;
const qui = d.perimetreLibelle ? `${d.nom}, qui suit ce périmètre : ${d.perimetreLibelle},` : `${d.nom}`;
return await generateComHebdoForAR(qui, bilans, cov, env, kz, obs);
}

async function sendComHebdo(env, override, arFilter, seulReseau, seulDest) {
// 27/12/2026 : avec un animateur précis, pas besoin de régénérer (par IA) la com du réseau : seules les dates servent.
// 27/12/2026 : Olivier est un destinataire comme les autres (catégorie Direction dans Suivi Stats). Le message « réseau
// complet » (rédigé sur tout le réseau) part à chaque destinataire de la Direction dont le périmètre est tout le réseau ;
// les autres reçoivent la com de leur périmètre. Sans configuration (Suivi Stats injoignable) ou si Olivier n'est pas dans
// la liste : envoi à Olivier comme avant, pour ne rien perdre.
const destsTop = (arFilter || seulReseau) ? null : await comHebdoDestinataires();
const estOlivier = x => String(x.email).toLowerCase() === String(OLIVIER_EMAIL).toLowerCase();
const olivierGere = !!(destsTop && destsTop.some(estOlivier));
const cibleReseau = seulDest ? (destsTop || []).filter(x => x.reseauComplet && String(x.email).toLowerCase() === String(seulDest).toLowerCase())
: (destsTop ? destsTop.filter(x => x.recoit && x.reseauComplet) : []);
const besoinReseau = seulReseau || (!arFilter && (seulDest ? cibleReseau.length > 0 : (!olivierGere || cibleReseau.length > 0)));
const { from, to, blocks } = besoinReseau ? await generateComHebdo(env, override) : await getWeekData(env, override);
const subjectPrefix = `Com hebdo (brouillon) — semaine du ${from.split('-').reverse().join('/')} au ${to.split('-').reverse().join('/')}`;

if (besoinReseau) {
// Note (23/08) : pas de section "Noms non reconnus (Pour être dans le vert)" ici —
// déjà présente dans le bilan hebdomadaire du dimanche matin (sendWeeklyReport), doublon
// jugé inutile par Olivier.
const networkBody = formatComHebdoAsEmail(blocks);
const mailsReseau = seulReseau || (!seulDest && !olivierGere) ? [OLIVIER_EMAIL] : cibleReseau.map(x => x.email);
for (const to_ of mailsReseau) await zimbraSendMail(env, { to: to_, subject: subjectPrefix + ' — réseau complet', bodyText: networkBody });
await saveWeeklyReport(env, 'com_hebdo', 'ALL', from, to, networkBody);
if (seulReseau) return { failures: [] };   // renvoi du seul message réseau d'Olivier (sans les animateurs)
if (seulDest) return { failures: [] };
}

const { byAR, bilans: bilansSemaine } = await getWeekData(env, override || { from, to });
const stores = await getMagasinsServerSide();
await chargerRemplacements(env.DB);
const dests = destsTop || (arFilter ? null : await comHebdoDestinataires());   // null = pas de configuration : animateurs seulement, comme avant
const recoitParEmail = new Map((dests || []).map(x => [String(x.email).toLowerCase(), !!x.recoit]));
const storeStatsMap = await getStoreStatsMap(env);
const coverage = buildArStoreCoverage(stores, storeStatsMap);
const kaizenNotStartedByAR = await getKaizenNotStartedByAR(env);
const { byAR: obsByAR } = await getObservationsGroupedByAR(env, stores);
const failures = [];
const emailsAnimateurs = new Set(stores.map(x => String(x.animateurEmail || '').toLowerCase()).filter(Boolean));

const arEntries = seulDest ? [] : arFilter ? [[arFilter, byAR[arFilter] || []]] : Object.entries(byAR);
for (const [ar, ownBilans] of arEntries) {
// Remplacements temporaires : un animateur reçoit aussi la com des magasins de l'animateur qu'il remplace (dates incluses)
const noms = [...arsVisibles(ar)];
const arBilans = noms.flatMap(n => (n === ar ? ownBilans : byAR[n]) || []);
const arCov = noms.length > 1 ? fusionnerCouverture(noms.map(n => coverage[n])) : coverage[ar];
const hasStats = arCov && arCov.withData.length > 0;
const kzNotStarted = noms.flatMap(n => kaizenNotStartedByAR[n] || []);
const arObs = noms.flatMap(n => obsByAR[n] || []);
if (!arFilter && !arBilans.length && !hasStats && !kzNotStarted.length && !arObs.length) continue;
const arEmail = getArEmail(stores, ar);
if (!arFilter && arEmail && dests && recoitParEmail.get(String(arEmail).toLowerCase()) !== true) continue;   // liste de Suivi Stats = seule référence (décoché ou sans compte : rien)
if (!arEmail) {
failures.push({ ar, reason: "aucun email configuré (colonne animateur_email manquante dans magasins.csv)" });
continue;
}
try {
const arBlocks = await generateComHebdoForAR(ar, arBilans, arCov, env, kzNotStarted, arObs);
await saveWeeklyReport(env, 'com_hebdo', ar, from, to, formatComHebdoAsEmail(arBlocks));
await zimbraSendMail(env, { to: arEmail, subject: subjectPrefix + ` — ${ar}`, bodyText: formatComHebdoAsEmail(arBlocks) });
} catch(e) {
console.error('Envoi com hebdo échoué pour', ar, e);
failures.push({ ar, reason: (e && e.message) ? e.message : String(e) });
}
}

// Autres destinataires (franchisés, directeurs pays, direction, animateurs sans e-mail dans le référentiel…)
if (dests && !arFilter && !seulReseau) {
const ctx = { stores, bilans: bilansSemaine || [], storeStatsMap, kaizenNotStartedByAR, obsByAR, manuel: !!seulDest };
const cibles = seulDest ? dests.filter(x => String(x.email).toLowerCase() === String(seulDest).toLowerCase())
: dests.filter(x => x.recoit && !x.reseauComplet && !emailsAnimateurs.has(String(x.email).toLowerCase()));
for (const d of cibles) {
try {
const blocs = await comHebdoPourPerimetre(env, d, ctx);
if (!blocs) { if (seulDest) failures.push({ ar: d.nom, reason: 'aucun magasin dans ce périmètre' }); continue; }
await saveWeeklyReport(env, 'com_hebdo', d.nom, from, to, formatComHebdoAsEmail(blocs));
await zimbraSendMail(env, { to: d.email, subject: subjectPrefix + ` — ${d.nom}`, bodyText: formatComHebdoAsEmail(blocs) });
} catch (e) {
console.error('Envoi com hebdo échoué pour', d.nom, e);
failures.push({ ar: d.nom, reason: (e && e.message) ? e.message : String(e) });
}
}
}

if (failures.length) {
const anomaliesBody = [
`--- COMS NON ENVOYÉES CETTE SEMAINE ---`,
failures.map(f => `${f.ar} : ${f.reason}`).join('\n\n'),
].join('\n');
try {
await zimbraSendMail(env, { to: OLIVIER_EMAIL, subject: subjectPrefix + ((arFilter || seulDest) ? ` — ⚠️ échec renvoi ${arFilter || seulDest}` : ' — ⚠️ anomalies'), bodyText: anomaliesBody });
} catch(e) { console.error('Envoi du mail anomalies com hebdo échoué:', e); }
}
return { failures };
}

// ============================================================
// Évaluation Équipe — support (ajouté 06/08/2026)
// ============================================================

const OBJECTIF_NIVEAU_EQUIPE = 8.0;

function anneeCouranteEval() {
return new Date().getUTCFullYear();
}

// Carte {magasin_code: niveau_equipe} pour TOUS les magasins ayant au moins une
// note cette année — réutilisée par /store-health pour intégrer le niveau
// équipe au score de santé, sans dupliquer la logique de /evaluation/reseau
// (qui reste inchangée pour ne pas prendre de risque sur une route déjà en prod).
async function getNiveauxEquipeMap(env) {
if (!env.DB) return {};
try {
const annee = anneeCouranteEval();
const { results: notes } = await env.DB.prepare(`
SELECT magasin_code, tache, note FROM notes_equipe WHERE annee = ?
`).bind(annee).all();

const parMagasin = {};
for (const n of notes) {
const m = (parMagasin[n.magasin_code] ??= {});
(m[n.tache] ??= []).push(n.note);
}

const niveaux = {};
for (const [code, taches] of Object.entries(parMagasin)) {
const moyennes = Object.values(taches).map(notesArr => {
const top3 = [...notesArr].sort((a, b) => b - a).slice(0, 3);
return top3.reduce((s, n) => s + n, 0) / top3.length;
});
niveaux[code] = moyennes.length
? Math.round((moyennes.reduce((s, m2) => s + m2, 0) / moyennes.length) * 10) / 10
: null;
}
return niveaux;
} catch (e) {
console.error('Erreur calcul niveaux équipe (store-health):', e);
return {};
}
}

async function buildNiveauxEvalCsv(env) {
const annee = anneeCouranteEval();
const magasinsRef = await getMagasinsServerSide();

const { results: notes } = await env.DB.prepare(`
SELECT magasin_code, tache, note FROM notes_equipe WHERE annee = ?
`).bind(annee).all();

await assurerTaches2027(env);
const { results: taches } = await env.DB.prepare(`
SELECT DISTINCT tache FROM criteres_taches WHERE active_depuis_annee <= ? ORDER BY tache
`).bind(annee).all();
const nomsTaches = taches.map(t => t.tache);

const parMagasin = {};
for (const n of notes) {
const m = (parMagasin[n.magasin_code] ??= {});
(m[n.tache] ??= []).push(n.note);
}

const header = ['Code magasin', 'Magasin', 'AR', ...nomsTaches, 'Niveau équipe', 'Objectif', 'Écart'];
const lignes = [header];

for (const mag of magasinsRef) {
const parTache = parMagasin[mag.code] || {};
const moyennesParTache = nomsTaches.map(t => {
const notesArr = parTache[t];
if (!notesArr || !notesArr.length) return '';
const top3 = [...notesArr].sort((a, b) => b - a).slice(0, 3);
return (top3.reduce((s, n) => s + n, 0) / top3.length).toFixed(1);
});
const valeurs = moyennesParTache.filter(v => v !== '').map(Number);
const niveau = valeurs.length ? valeurs.reduce((s, v) => s + v, 0) / valeurs.length : null;
const ecart = niveau != null ? (niveau - OBJECTIF_NIVEAU_EQUIPE).toFixed(1) : '';

lignes.push([
mag.code, mag.libelle, mag.animateur || '',
...moyennesParTache,
niveau != null ? niveau.toFixed(1) : '',
OBJECTIF_NIVEAU_EQUIPE.toFixed(1),
ecart,
]);
}

return lignes.map(row => row.map(csvEscapeEval).join(';')).join('\r\n');
}

function csvEscapeEval(v) {
const s = String(v ?? '');
return /[;"\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

async function envoyerExportMensuelEval(env) {
if (!env.DB) return;

const annee = anneeCouranteEval();
const magasinsRef = await getMagasinsServerSide();

const { results: notes } = await env.DB.prepare(`
SELECT magasin_code, tache, note FROM notes_equipe WHERE annee = ?
`).bind(annee).all();

const parMagasin = {};
for (const n of notes) {
const m = (parMagasin[n.magasin_code] ??= {});
(m[n.tache] ??= []).push(n.note);
}

const rows = magasinsRef.map(mag => {
const parTache = parMagasin[mag.code] || {};
const moyennes = Object.values(parTache).map(notesArr => {
const top3 = [...notesArr].sort((a, b) => b - a).slice(0, 3);
return top3.reduce((s, n) => s + n, 0) / top3.length;
});
const niveau = moyennes.length ? moyennes.reduce((s, m2) => s + m2, 0) / moyennes.length : null;
return [mag.libelle, mag.code, mag.animateur || '', niveau != null ? niveau.toFixed(1) : '—'];
});

const table = htmlStatsTable(['Magasin', 'Code', 'AR', 'Niveau équipe'], rows);
const filtreEval = await filtreMail('export-eval');
try {
await envoyerReseau(env, filtreEval, {
subject: `Évaluation Équipe — export réseau ${annee}`,
bodyHtml: wrapEmailBody(table),
});
} catch (e) {
console.error('Erreur envoi export mensuel Évaluation Équipe:', e);
}
// 27/12/2026 : chaque animateur réseau coché reçoit l'export de SES magasins
const parAr = {};
magasinsRef.forEach((mag, i) => { if (mag.animateur) (parAr[mag.animateur] ??= []).push(rows[i]); });
for (const [ar, rowsAr] of Object.entries(parAr)) {
const arEmail = getArEmail(magasinsRef, ar);
if (!arEmail || !filtreEval.arOk(arEmail)) continue;
try { await zimbraSendMail(env, { to: arEmail, subject: `Évaluation Équipe — export ${annee} — ${ar}`, bodyHtml: wrapEmailBody(htmlStatsTable(['Magasin', 'Code', 'AR', 'Niveau équipe'], rowsAr)) }); }
catch (e) { console.error('Erreur envoi export Évaluation Équipe pour', ar, e); }
}
// 27/12/2026 : export sur le périmètre des destinataires non animateurs (leurs magasins seulement)
for (const v of filtreEval.vues) {
try {
const rowsV = rows.filter(r => v.codes.has(String(r[1])));
if (!rowsV.length) continue;
await zimbraSendMail(env, { to: v.email, subject: `Évaluation Équipe — export ${annee} — ${v.nom}`, bodyHtml: wrapEmailBody(htmlStatsTable(['Magasin', 'Code', 'AR', 'Niveau équipe'], rowsV)) });
} catch (e) { console.error('Erreur envoi export Évaluation Équipe pour', v.email, e); }
}
}

// Rappel mensuel (22/08) : chaque 1er du mois, Olivier doit charger le fichier
// RH (effectif/poste/genre) et le fichier Absences du mois qui vient de se
// terminer sur la page d'import de l'indicateur RH. Casé sur le cron mensuel
// existant (1er du mois, 8h UTC) plutôt que d'en créer un nouveau — le plafond
// de 5 Cron Triggers du plan gratuit Cloudflare est déjà atteint.
async function sendRhImportReminder(env) {
const moisEcoule = moisLabelKaizen(moisPrecedent());
const bodyHtml = wrapEmailBody(
`<p style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#2C2C2A;margin:0 0 12px">Pensez à charger le fichier RH (effectif/poste/genre) et le fichier Absences de <b>${moisEcoule}</b> sur la page d'import :</p>` +
`<p style="margin:0 0 12px"><a href="https://olibaroukh.github.io/bilan-passage/import.html" style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#CC1719">https://olibaroukh.github.io/bilan-passage/import.html</a></p>`
);
try {
await zimbraSendMail(env, {
to: OLIVIER_EMAIL,
subject: `Rappel — import RH & Absences (${moisEcoule})`,
bodyHtml,
});
} catch (e) {
console.error('Erreur envoi rappel import RH:', e);
}
}

// Trace légère de chaque appel IA /analyze (magasin unique ou tournée) pour
// pouvoir répondre plus tard à "qu'est-ce qui a coûté cher ce jour-là" sans
// dépendre des logs Cloudflare (retenus 3 jours seulement) ni deviner. Ne
// doit jamais faire échouer l'analyse elle-même si l'écriture D1 rate.
async function logAnalyzeCall(env, { ar, mode, nbMagasins, inputTokens, outputTokens }) {
if (!env.DB) return;
try {
await env.DB.prepare(
`INSERT INTO analyze_calls_log (ar, mode, nb_magasins, input_tokens, output_tokens, called_at) VALUES (?, ?, ?, ?, ?, ?)`
).bind(ar || null, mode || null, nbMagasins ?? null, inputTokens ?? null, outputTokens ?? null, new Date().toISOString()).run();
} catch(e) { console.error('Erreur log analyze_calls_log:', e); }
}

// Enveloppe chaque job planifié : en cas d'échec, envoie une alerte email à
// Olivier en plus du console.error (les logs Cloudflare ne sont retenus que
// 3 jours et ne sont pas surveillés activement — sans ça, un job qui plante
// avant d'avoir pu envoyer ses propres emails est invisible, silencieusement,
// jusqu'à ce que quelqu'un remarque l'absence d'un rapport). N'avale jamais
// l'erreur d'origine sans la logger, et si même l'envoi de l'alerte échoue
// (Zimbra down par exemple), on le logge aussi plutôt que de perdre l'info.

// ============================================================================
// Accompagnement Manager — relances à 90 jours (24/09/2026)
// ============================================================================
const ACCOMP_RELANCE_JOURS = 90;
const ACCOMP_APP_URL = 'https://olibaroukh.github.io/accompagnement-manager/';

function accompItinerantEmail(row) {
if (row.itinerant_email) return row.itinerant_email;
// Comptes-rendus finalisés avant le 24/09 : pas d'email stocké, déduit du nom
// ("Emilie Nahon" -> emilie.nahon@optical-center.com).
const slug = String(row.itinerant || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim().replace(/\s+/g, '.');
return slug ? slug + '@optical-center.com' : null;
}

function accompDateFr(iso) {
const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
return m ? `${m[3]}/${m[2]}/${m[1]}` : (iso || '');
}

function accompEscape(s) {
return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

async function runAccompagnementRelances(env, { dry }) {
const seuil = new Date(Date.now() - ACCOMP_RELANCE_JOURS * 86400000).toISOString().slice(0, 10);
const { results } = await env.DB.prepare(
`SELECT id, magasin_code, magasin_libelle, manager, itinerant, itinerant_email, date_visite, contenu_json
FROM accompagnements
WHERE statut = 'finalise' AND COALESCE(relance_desactivee, 0) = 0 AND relance_itinerant_at IS NULL AND date_visite <= ?
ORDER BY date_visite`
).bind(seuil).all();

const envoyes = [], annules = [], erreurs = [];
for (const row of (results || [])) {
// Annulée si une visite plus récente a été finalisée pour le même magasin
const plusRecent = await env.DB.prepare(
`SELECT id, date_visite FROM accompagnements WHERE magasin_code = ? AND statut = 'finalise' AND date_visite > ? AND id != ? LIMIT 1`
).bind(row.magasin_code, row.date_visite, row.id).first();
if (plusRecent) {
annules.push({ id: row.id, magasin: row.magasin_libelle, date_visite: row.date_visite, remplace_par: plusRecent.date_visite });
if (!dry) await env.DB.prepare('UPDATE accompagnements SET relance_desactivee = 2 WHERE id = ?').bind(row.id).run();
continue;
}
const to = accompItinerantEmail(row);
let contenu = {};
try { contenu = JSON.parse(row.contenu_json || '{}'); } catch (e) {}
const actions = ((contenu.plan && contenu.plan.actions) || []).filter(a => a && a.action);
const lien = ACCOMP_APP_URL + '?relance=' + row.id;
const subject = `Relance à 90 jours — ${row.magasin_libelle} (visite du ${accompDateFr(row.date_visite)})`;
// Texte provisoire — en attente du texte définitif d'Olivier
const bodyHtml = wrapEmailBody(`
<p>Bonjour,</p>
<p>Il y a ${ACCOMP_RELANCE_JOURS} jours, le <strong>${accompDateFr(row.date_visite)}</strong>, vous accompagniez <strong>${accompEscape(row.manager || 'le manager')}</strong> au magasin <strong>${accompEscape(row.magasin_libelle)}</strong>.</p>
<p>Pensez à contacter le magasin pour faire le point sur le plan d'action décidé ce jour-là :</p>
${actions.length ? '<ul>' + actions.map(a => `<li>${accompEscape(a.action)}${a.responsable ? ' — ' + accompEscape(a.responsable) : ''}${a.echeance ? ' (échéance ' + accompDateFr(a.echeance) + ')' : ''}</li>`).join('') + '</ul>' : '<p><em>Aucune action au plan.</em></p>'}
<p style="margin:22px 0"><a href="${lien}" style="background:#E2231A;color:#fff;text-decoration:none;font-weight:bold;padding:11px 18px;border-radius:6px">Préparer la relance au magasin</a></p>
<p style="color:#767676;font-size:12px">Le lien ouvre le compte-rendu dans Accompagnement Manager : la relance au magasin part ensuite de votre propre boîte mail.</p>`);
if (!to) { erreurs.push({ id: row.id, magasin: row.magasin_libelle, erreur: 'email itinérant introuvable' }); continue; }
if (dry) { envoyes.push({ id: row.id, magasin: row.magasin_libelle, date_visite: row.date_visite, to, subject, nbActions: actions.length }); continue; }
try {
await zimbraSendMail(env, { to, subject, bodyHtml });
await env.DB.prepare(`UPDATE accompagnements SET relance_itinerant_at = datetime('now') WHERE id = ?`).bind(row.id).run();
envoyes.push({ id: row.id, magasin: row.magasin_libelle, date_visite: row.date_visite, to });
} catch (e) {
erreurs.push({ id: row.id, magasin: row.magasin_libelle, erreur: String(e) });
}
}
if (erreurs.length && !dry) {
try {
await zimbraSendMail(env, { to: OLIVIER_EMAIL, subject: `⚠️ Relances Accompagnement Manager — ${erreurs.length} échec(s)`, bodyText: JSON.stringify(erreurs, null, 2) });
} catch (e) { console.error(e); }
}
return { seuil, envoyes, annules, erreurs };
}

async function withCronAlert(env, jobName, fn) {
try {
await fn();
} catch (e) {
console.error(`Erreur ${jobName}:`, e);
try {
await zimbraSendMail(env, {
to: OLIVIER_EMAIL,
subject: `⚠️ Échec cron — ${jobName}`,
bodyText: `Le job planifié "${jobName}" a échoué le ${new Date().toISOString()}.\n\nErreur :\n${e && e.stack ? e.stack : String(e)}`,
});
} catch (mailErr) {
console.error(`Échec de l'ENVOI de l'alerte cron pour ${jobName} (en plus de l'erreur d'origine) :`, mailErr);
}
}
}

const GESTIONNAIRE_PRINCIPAL = {
async fetch(request, env) {
_suiviBinding = env.SUIVI || null; _suiviEnvDB = env.DB || null;
chargerClesSession(env);
await chargerRemplacements(env.DB);
{ const t = request.headers.get('X-AR-Session'), ta = request.headers.get('X-Animateur-Session');
  if (t || ta) { try { const id = (t && await verifyArSession(t)) || (ta && await verifyAnimateurSession(ta)); if (id && emailIdent(id)) await chargerPerimetreIdent(id); } catch (e) {} } }
if (request.method === 'POST') viderMemoD1();
const _cheminRequete = new URL(request.url).pathname;
if (request.method === 'POST' && ROUTES_INVALIDANT_CALCULS.has(_cheminRequete)) await invaliderCalculs(env, _cheminRequete.startsWith('/rh-import'));
await chargerObjectifsReseauPedlv();
const corsHeaders = {
'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
'Access-Control-Allow-Headers': 'Content-Type, X-Zimbra-Auth-Token, X-Notify-Token, X-Store-Token, X-AR-Session, X-Accomp-Session, X-Accueil-Session, X-Magasin-Session, X-Animateur-Session',
'Access-Control-Max-Age': '86400',
};

if (request.method === 'OPTIONS') {
return new Response(null, { status: 204, headers: corsHeaders });
}

const url = new URL(request.url);

// 07/11/2026 : observation avant fermeture de la clé partagée (partie D) — chaque appel qui n'utilise QUE la clé
// partagée (aucune session magasin / animateur / AR / accompagnement / accueil) est compté par jour, appli et route.
// 07/11/2026 : partie D — fermeture de la clé partagée par la variable Cloudflare CLE_PARTAGEE_FERMEE = oui
// (Workers & Pages › zimbra-relay › Settings › Variables). Réversible immédiatement : effacer la variable ou mettre « non ».
// Seules restent ouvertes les routes de connexion (qui délivrent justement une session).
// 10/11/2026 : /cosium-import reste ouvert à la clé partagée : l'extension Chrome « Envoyer à PEDLV » tourne sur la page
// Cosium et ne peut pas lire la session du poste (enregistrée dans PEDLV). Route en DÉPÔT seul (aucune donnée lue, 48 h,
// 1,5 Mo max) ; la relecture /cosium-import-get par PEDLV reste soumise à la session du poste.
// 10/11/2026 : /accueil-apps aussi — page d'accueil « Les outils du réseau » : sans connexion, seule la liste publique
// des liens (section « tous ») est renvoyée ; les sections réservées exigent toujours la session Accueil.
const ROUTES_SANS_SESSION = new Set(['/magasin-login', '/ar-login', '/accompagnement-login', '/accueil-login', '/poste-animateur', '/nutrition-log/ping', '/nutrition-log', '/cle-usage', '/cosium-import', '/accueil-apps']);
const cleFermee = /^(oui|1|true)$/i.test(String(env.CLE_PARTAGEE_FERMEE || ''));
// 27/11/2026 (sécurité) : une session n'est reconnue que si elle est VALIDE (signature, expiration, version du PIN).
// Avant, la simple présence d'un en-tête de session (même inventé) suffisait à passer ce contrôle, et la clé partagée
// est lisible dans les pages publiques : n'importe qui pouvait lire les routes protégées par la seule clé.
// Le jeton Zimbra et la clé « notify » ne servent pas de session ici (la clé notify est elle aussi publique).
const sessionValide = async () => {
  const h = k => request.headers.get(k);
  try {
    if (h('X-Magasin-Session') && await verifyMagasinSession(env, h('X-Magasin-Session'))) return true;
    if (h('X-Animateur-Session') && await verifyAnimateurSession(h('X-Animateur-Session'))) return true;
    if (h('X-AR-Session') && await verifyArSession(h('X-AR-Session'))) return true;
    if (h('X-Accomp-Session') && await verifyAccompSession(h('X-Accomp-Session'))) return true;
    if (h('X-Accueil-Session') && await verifyAccueilSession(h('X-Accueil-Session'))) return true;
  } catch (e) { /* session illisible = pas de session */ }
  return false;
};
if (request.headers.get('X-Store-Token') === STORE_SECRET && env.DB && url.hostname !== 'relais.interne' && !(await sessionValide())) {
  const bloque = cleFermee && !ROUTES_SANS_SESSION.has(url.pathname);
  try {
    const ref = request.headers.get('Referer') || '', appli = (ref.match(/^https?:\/\/[^/]+\/([^/?#]+)/) || [])[1] || (ref ? new URL(ref).hostname : 'inconnue');
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS cle_usage (jour TEXT, appli TEXT, chemin TEXT, nb INTEGER, PRIMARY KEY (jour, appli, chemin))').run();
    await env.DB.prepare('INSERT INTO cle_usage (jour, appli, chemin, nb) VALUES (?, ?, ?, 1) ON CONFLICT(jour, appli, chemin) DO UPDATE SET nb = nb + 1')
      .bind(new Date().toISOString().slice(0, 10), (bloque ? '[bloqué] ' : '') + appli.slice(0, 60), url.pathname.slice(0, 80)).run();
  } catch (e) { /* l'observation ne doit jamais bloquer un appel */ }
  if (bloque) return new Response(JSON.stringify({ ok: false, code: 'POSTE_REQUIS', error: 'Ce poste n’est pas enregistré : saisissez le code PIN du magasin (ou connectez-vous).' }), { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
if (url.pathname === '/cle-usage' && request.method === 'GET') {
  if (request.headers.get('X-Store-Token') !== STORE_SECRET || (await verifyArSession(request.headers.get('X-AR-Session'))) !== 'ALL') return new Response(JSON.stringify({ ok: false, error: 'Réservé à Olivier' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  let lignes = [];
  try { const r = await env.DB.prepare("SELECT appli, chemin, SUM(nb) AS nb, MAX(jour) AS dernier FROM cle_usage WHERE jour >= date('now', '-14 day') GROUP BY appli, chemin ORDER BY nb DESC").all(); lignes = r.results || []; } catch (e) { /* table pas encore créée */ }
  return new Response(JSON.stringify({ ok: true, lignes }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}

// Enregistrement d'un poste d'animateur réseau / Siège : session AR (connexion Zimbra) → session de poste 90 jours
// 27/11/2026 : un animateur (session AR ou poste animateur) ne peut lire / écrire que les magasins de son périmètre
// (ses magasins + remplacements en cours). Contrôle commun à toutes les routes qui reçoivent un magasin dans l'adresse
// (?magasin_code= ou ?code= quand c'est un magasin du référentiel). Un poste magasin n'est pas concerné ici.
if (url.hostname !== 'relais.interne' && !request.headers.get('X-Magasin-Session')) {
  const cParam = String(url.searchParams.get('magasin_code') || url.searchParams.get('code') || '').trim().replace(/^0+(?=\d)/, '');
  if (cParam && /^\d{3,6}A?$/.test(cParam)) {
    const arP = (await verifyArSession(request.headers.get('X-AR-Session'))) || (await verifyAnimateurSession(request.headers.get('X-Animateur-Session')));
    if (arP && arP !== 'ALL') { const st = (await getMagasinsServerSide()).find(x => x.code === cParam);
      if (st && !voitMagasin(st, arP)) return new Response(JSON.stringify({ ok: false, error: 'Magasin hors de votre périmètre' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } }); }
  }
}
// 27/11/2026 : périmètre de l'animateur connecté (listes « Animateur » des applis : seulement ce qu'il a le droit de voir)
if (request.method === 'GET' && url.pathname === '/mon-perimetre') {
const ar = (await verifyArSession(request.headers.get('X-AR-Session'))) || (await verifyAnimateurSession(request.headers.get('X-Animateur-Session')));
if (!ar) return new Response(JSON.stringify({ ok: false, error: 'Connexion animateur requise' }), { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
const j = jourParis(), remp = _remplacements.filter(r => r.remplacant === ar && r.du <= j && r.au >= j).map(r => ({ remplace: r.remplace, du: r.du, au: r.au }));
if (emailIdent(ar)) await chargerPerimetreIdent(ar);
const vus = ar === 'ALL' ? null : (await getMagasinsServerSide()).filter(s => voitMagasin(s, ar));
const arsVus = vus ? [...new Set([...(emailIdent(ar) ? [] : arsVisibles(ar)), ...vus.map(s => s.animateur).filter(Boolean)])].sort((a, b) => a.localeCompare(b, 'fr')) : null;
return new Response(JSON.stringify({ ok: true, ar, nom: String(ar).replace(/\s*<[^>]+>$/, ''), tout: ar === 'ALL', ars: arsVus, codes: vus ? vus.map(s => s.code) : null, remplacements: remp }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
if (request.method === 'POST' && url.pathname === '/poste-animateur') {
const ar = await verifyArSession(request.headers.get('X-AR-Session'));
if (!ar) return new Response(JSON.stringify({ ok: false, error: 'Connexion animateur requise' }), { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
return new Response(JSON.stringify({ ok: true, token: await createAnimateurSession(ar), ar, expiresInMs: ANIMATEUR_SESSION_TTL_MS }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}

// Envoi d'un document sur l'écran IDdigital d'un magasin depuis une appli terrain (PEDLV, bilan, évaluation…).
// Autorisé : poste du magasin (session magasin, uniquement son magasin) ou animateur / Siège (session AR ou poste
// d'animateur, magasins de son périmètre). Catégories ouvertes : voir IDD_TYPES_APPLIS.
const IDD_TYPES_APPLIS = ['month-stats', 'bilan-ar', 'task-sheet'];
if (request.method === 'POST' && url.pathname === '/iddigital/envoyer') {
const j = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
try {
const b = await request.json().catch(() => ({}));
const code = String(b.code || '').trim().replace(/^0+(?=\d)/, ''), type = String(b.type || '');
if (!code || !b.pdf || !IDD_TYPES_APPLIS.includes(type)) return j({ ok: false, error: 'Magasin, catégorie ou PDF manquant' }, 400);
const mag = await verifyMagasinSession(env, request.headers.get('X-Magasin-Session'));
let ar = null;
if (!mag) ar = (await verifyAnimateurSession(request.headers.get('X-Animateur-Session'))) || (await verifyArSession(request.headers.get('X-AR-Session')));
if (!mag && !ar) return j({ ok: false, error: 'Poste non enregistré : connexion magasin ou animateur requise' }, 401);
if (mag && mag !== code) return j({ ok: false, error: 'Ce poste est enregistré pour un autre magasin' }, 403);
if (ar && ar !== 'ALL') { const s = (await getMagasinsServerSide()).find(x => x.code === code); if (!voitMagasin(s, ar)) return j({ ok: false, error: 'Magasin hors de votre périmètre' }, 403); }
const r = await iddEnvoyer(env, type, code, String(b.pdf), b.nom ? String(b.nom) : null);
return j(r, r.ok ? 200 : 502);
} catch (e) { return j({ ok: false, error: 'Envoi impossible : ' + String(e && e.message || e) }, 500); }
}

// 03/12/2026 : formulaire « Objectifs 2027 » des réunions managers (module objectifs-2027.js ; clé de réunion OBJ_CLE).
// Chemins /objectifs-2027/* : init, magasin, reponse, compteur (clé de réunion) ; export, supprimer (session AR « ALL »).
if (url.pathname.startsWith('/objectifs-2027/')) {
return await traiterObjectifs2027({ request, env, url, corsHeaders, magasins: getMagasinsServerSide, suivi: _suiviBinding, verifierAr: verifyArSession });
}

// 19/12/2026 : vote « agents IA » de la réunion produit (module vote-agents.js ; même clé de réunion OBJ_CLE que les objectifs 2027).
// Chemins /vote-agents/* : config, voter, resultats (clé de réunion) ; admin/config, admin/export, admin/reset (session AR « ALL »).
if (url.pathname.startsWith('/vote-agents/')) {
return await traiterVoteAgents({ request, env, url, corsHeaders, verifierAr: verifyArSession });
}

// 04/12/2026 : détail de l'ETP par magasin (qui est pris en compte, avec quel ETP) pour les fenêtres des présentations de réunion managers.
// GET /rh/equipe-etp?mois=AAAA-MM (défaut : dernier mois importé). Réservé à la session AR « ALL » (Olivier) : contient des noms de salariés.
// Même règle que le score santé : ETP d'une personne sur un magasin = poids (1/nombre de sites) × moyenne de ses coefficients de temps de travail depuis janvier.
if (url.pathname === '/rh/equipe-etp' && request.method === 'GET') {
  const j = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders } });
  try {
    let ar = null; try { ar = await verifyArSession(request.headers.get('X-AR-Session')); } catch (e) { }
    if (ar !== 'ALL') return j({ ok: false, error: 'Réservé à Olivier : connecte-toi.' }, 401);
    await ensureRhEtp(env);
    let mois = String(url.searchParams.get('mois') || '').trim();
    if (!/^\d{4}-\d{2}$/.test(mois)) { const mo = await env.DB.prepare('SELECT MAX(mois) AS mois FROM rh_effectif_site_mensuel WHERE site_reconnu = 1').first(); mois = mo && mo.mois; }
    if (!mois) return j({ ok: false, error: 'Aucun effectif RH importé' }, 404);
    const { results } = await env.DB.prepare(
      `SELECT es.code_site AS code, (COALESCE(em.prenom, '') || ' ' || COALESCE(em.nom, '')) AS nom, em.poste AS poste, es.poids AS poids, ${RH_COEF_ETP_SQL} AS coef, a.longue_duree AS ld
       FROM rh_effectif_site_mensuel es JOIN rh_effectif_mensuel em ON em.mois = es.mois AND em.matricule = es.matricule
       LEFT JOIN rh_agenda_mensuel a ON a.mois = es.mois AND a.matricule = es.matricule
       WHERE es.mois = ? AND es.site_reconnu = 1 ORDER BY es.code_site, em.nom, em.prenom`
    ).bind(mois).all();
    const r2 = x => Math.round(Number(x) * 100) / 100;
    const magasins = {};
    for (const r of (results || [])) {
      const poids = Number(r.poids) || 0, coef = Number(r.coef);
      (magasins[r.code] = magasins[r.code] || []).push({ nom: String(r.nom || '').trim(), poste: r.poste || '', poids: r2(poids), coef: r2(coef), etp: r2(poids * coef), ld: r.ld ? 1 : 0 });
    }
    return j({ ok: true, mois, magasins });
  } catch (e) { return j({ ok: false, error: 'Lecture impossible : ' + String(e && e.message || e) }, 500); }
}

// 04/12/2026 : Entretien annuel (augmentations de janvier) — module entretien-annuel.js, réservé à la session AR « ALL » (Olivier).
// Chemins /entretien-annuel/* : salaires-import (POST), etat, calcul (GET). Aucun salaire n'est jamais servi à un autre compte.
if (url.pathname.startsWith('/entretien-annuel/')) {
return await traiterEntretienAnnuel({ request, env, url, corsHeaders, magasins: getMagasinsServerSide, suivi: _suiviBinding, verifierAr: verifyArSession, storeSecret: STORE_SECRET,
  autoriseMagasin: async (ar, code) => { if (ar === 'ALL') return true; if (emailIdent(ar)) await chargerPerimetreIdent(ar); const c = String(code).replace(/^0+(?=\d)/, ''); const mg = (await getMagasinsServerSide()).find(x => x.code === c); if (mg) return voitMagasin(mg, ar); const cam = (await camionsOcm()).find(x => x.code === c); return !!cam && voitMagasin({ code: cam.code, animateur: cam.ar, arSiege: cam.ar }, ar); },
  camionsOcm,
  envoyerMail: o => zimbraSendMailWithAttachment(env, o),
  envoyerMailSimple: o => zimbraSendMail(env, o), emailOlivier: OLIVIER_EMAIL,
  verifierMagasin: t => verifyMagasinSession(env, t),
  envoyerEcran: (code, pdfB64, nom) => iddEnvoyer(env, 'game-rules', code, pdfB64, nom) });
}

// Connexion d'un poste magasin : code magasin + code PIN → session magasin (≈ 13 mois). 5 essais ratés → 15 min de blocage.
if (request.method === 'POST' && url.pathname === '/magasin-login') {
const j = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
try {
const b = await request.json().catch(() => ({}));
const code = String(b.code || '').trim().replace(/^0+(?=\d)/, ''), pin = String(b.pin || '').trim();
if (!code || !/^\d{6}$/.test(pin)) return j({ ok: false, error: 'Code magasin et code PIN à 6 chiffres requis' }, 400);
await pinTable(env);
const r = await env.DB.prepare('SELECT pin_hash, version, echecs, bloque_jusqua FROM magasin_pins WHERE code = ?').bind(code).first();
if (!r) return j({ ok: false, error: 'Aucun code PIN pour ce magasin : demandez-le à votre animateur réseau' }, 401);
if (r.bloque_jusqua && r.bloque_jusqua > new Date().toISOString()) return j({ ok: false, error: 'Trop d’essais : réessayez dans quelques minutes' }, 429);
if (await empreintePin(code, pin) !== r.pin_hash) {
const e = (r.echecs || 0) + 1;
await env.DB.prepare('UPDATE magasin_pins SET echecs = ?, bloque_jusqua = ? WHERE code = ?').bind(e >= 5 ? 0 : e, e >= 5 ? new Date(Date.now() + 15 * 60000).toISOString() : null, code).run();
return j({ ok: false, error: 'Code PIN incorrect' }, 401);
}
await env.DB.prepare('UPDATE magasin_pins SET echecs = 0, bloque_jusqua = NULL, derniere_connexion = ?, nb_connexions = COALESCE(nb_connexions, 0) + 1 WHERE code = ?').bind(new Date().toISOString(), code).run();
const s = (await getMagasinsServerSide()).find(x => x.code === code);
return j({ ok: true, token: await createMagasinSession(code, r.version), magasin: { code, libelle: s ? s.libelle : '' } });
} catch (e) { return j({ ok: false, error: 'Erreur de connexion : ' + String(e) }, 500); }
}

// Référentiel unique au format de l'ancien magasins.csv (mêmes colonnes, séparateur ;), pour les applis terrain.
if (request.method === 'GET' && url.pathname === '/referentiel/magasins.csv') {
const rows = (await getMagasinsServerSide()).map(r => ({ ...r }));
// Effectifs : la saisie de l'AR au dernier bilan de passage prime (les effectifs bougent en cours de mois) ;
// à défaut, effectifs de l'export RH du dernier mois de Suivi Stats.
const effBilans = {};
try {
const r = await env.DB.prepare('SELECT b.magasin_code AS code, b.data_json AS data FROM bilans b JOIN (SELECT magasin_code, MAX(date) AS d FROM bilans GROUP BY magasin_code) x ON b.magasin_code = x.magasin_code AND b.date = x.d').all();
for (const l of (r.results || [])) { try { const mg = (JSON.parse(l.data || '{}').magasin) || {}; const o = toNumOrNull(mg.eff_opt), a = toNumOrNull(mg.eff_audio); if (o !== null || a !== null) effBilans[String(l.code)] = { o, a }; } catch (e) {} }
} catch (e) { console.error('Effectifs des bilans indisponibles :', e); }
for (const r0 of rows) { const r = r0; const b = effBilans[String(r.code)]; if (b) { if (b.o !== null) r.effOpt = b.o; if (b.a !== null) r.effAudio = b.a; } }
const nb = v => v == null || v === '' ? '' : String(v).replace('.', ',');
const on = v => v ? 'oui' : 'non';
const propre = v => String(v == null ? '' : v).replace(/[;\r\n]/g, ' ');
const lignes = ['code;libelle;email;manager;eff_opt;eff_audio;eff_theo;animateur;animateur_email;google_place_id;concept;meuble_vitrine;presentoir_verres;statut;Objectif Annuel;alsace_moselle;langue;devise;fuseau;pays']
.concat(rows.map(r => [r.code, r.libelle, r.email, r.manager, nb(r.effOpt), nb(r.effAudio), nb(r.effTheo), r.animateur, r.animateurEmail, r.googlePlaceId, r.concept, on(r.meubleVitrine), on(r.presentoirVerres), r.statut || '', nb(r.objectifAnnuel), on(r.alsaceMoselle), r.langue || '', r.devise || '', r.fuseau || '', r.pays || ''].map(propre).join(';')));
return new Response(lignes.join('\n') + '\n', { headers: { ...corsHeaders, 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'X-Source-Referentiel': rows.length && rows[0].source === 'suivi-stats' ? 'suivi-stats' : 'magasins.csv' } });
}

if (request.method !== 'POST' && !(request.method === 'GET' && (url.pathname === '/bilans' || url.pathname === '/bilan-get' || url.pathname === '/pedlv-archives' || url.pathname === '/pedlv-archive-get' || url.pathname === '/accueil-apps' || url.pathname === '/accueil-admin' || url.pathname === '/test-weekly-report' || url.pathname === '/com-hebdo' || url.pathname === '/test-com-hebdo' || url.pathname === '/test-monthly-report' || url.pathname === '/test-kaizen-cloture' || url.pathname === '/google-ratings' || url.pathname === '/health-weights' || url.pathname === '/test-google-ratings-refresh' || url.pathname === '/test-visit-reminders' || url.pathname === '/store-health' || url.pathname === '/activite-jour' || url.pathname === '/sante-mensuel' || url.pathname === '/store-health-detail' || url.pathname === '/score-magasin' || url.pathname === '/bilan-prefill' || url.pathname === '/ar-dashboard' || url.pathname === '/last-actions' || url.pathname === '/evaluation/magasin' || url.pathname === '/evaluation/reseau' || url.pathname === '/evaluation/export-reseau' || url.pathname === '/kaizen-etat' || url.pathname === '/kaizen-historique' || url.pathname === '/kaizen-photo' || url.pathname === '/debug-magasins-non-reconnus' || url.pathname === '/rh-effectif' || url.pathname === '/rh-taux-collab' || url.pathname === '/accompagnement-list' || url.pathname === '/accompagnement-get' || url.pathname === '/accompagnement-magasin-data' || url.pathname === '/accompagnement-swot-items' || url.pathname === '/cron/accompagnement-relances' || url.pathname === '/historique-managers' || url.pathname === '/suivis-magasin' || url.pathname === '/suivis-collaborateur' || url.pathname === '/collab-stats' || url.pathname === '/rh-collaborateurs' || url.pathname === '/store-monthly-stats' || url.pathname === '/focus-jour' || url.pathname === '/nutrition-log/ping' || url.pathname === '/nutrition-log/summary' || url.pathname === '/ar-checklist' || url.pathname === '/fermetures-reseau' || url.pathname === '/brouillons' || url.pathname === '/brouillon-get' || url.pathname === '/reunion-sujets' || url.pathname === '/reunion-sujets-admin' || url.pathname === '/reunion-get'))) {
return new Response('Méthode non autorisée', { status: 405, headers: corsHeaders });
}

try {
// ── Import Cosium (extension Chrome « Envoyer à PEDLV ») — ajouté le 29/10/2026 ──
// /cosium-import     : l'extension dépose les 5 CSV du mois en cours → renvoie un id
// /cosium-import-get : PEDLV récupère les CSV à partir de cet id (POST, pour ne pas toucher au filtre GET)
// Conservation 48 h, purge à chaque nouveau dépôt (pas de cron supplémentaire).
if (url.pathname === '/cosium-import' || url.pathname === '/cosium-import-get') {
if (request.headers.get('X-Store-Token') !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const jsonCosium = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
const bodyCosium = await request.json().catch(() => null);
if (!bodyCosium) return jsonError('Corps JSON invalide', 400, corsHeaders);

if (url.pathname === '/cosium-import') {
const typesCosium = ['pos', 'stats_opt', 'stats_audio', 'ca_audio', 'pm1'];
const filesCosium = bodyCosium.files || {};
for (const t of typesCosium) {
if (typeof filesCosium[t] !== 'string' || !filesCosium[t].includes(';')) return jsonError('Fichier manquant ou invalide : ' + t, 400, corsHeaders);
}
const payloadCosium = JSON.stringify({ files: filesCosium, periode: bodyCosium.periode || null });
if (payloadCosium.length > 1500000) return jsonError('Fichiers trop volumineux', 413, corsHeaders);
const idCosium = crypto.randomUUID();
const maintenant = Date.now();
await env.DB.prepare('DELETE FROM cosium_imports WHERE created_at < ?').bind(maintenant - 48 * 3600 * 1000).run();
await env.DB.prepare('INSERT INTO cosium_imports (id, created_at, payload) VALUES (?, ?, ?)').bind(idCosium, maintenant, payloadCosium).run();
return jsonCosium({ ok: true, id: idCosium });
}

const idDemande = String(bodyCosium.id || '');
if (!/^[0-9a-f-]{36}$/.test(idDemande)) return jsonError('Identifiant invalide', 400, corsHeaders);
const ligneCosium = await env.DB.prepare('SELECT payload, created_at FROM cosium_imports WHERE id = ?').bind(idDemande).first();
if (!ligneCosium) return jsonError('Import introuvable ou expiré (48 h) — relance « Envoyer à PEDLV » depuis Cosium', 404, corsHeaders);
return jsonCosium({ ok: true, created_at: ligneCosium.created_at, ...JSON.parse(ligneCosium.payload) });
}

if (url.pathname === '/upload') {
const token = request.headers.get('X-Zimbra-Auth-Token');
if (!token) {
return new Response('Jeton manquant', { status: 400, headers: corsHeaders });
}
const contentType = request.headers.get('Content-Type') || '';
const bodyBuffer = await request.arrayBuffer();
const uploadRes = await fetch(ZIMBRA_UPLOAD_URL, {
method: 'POST',
headers: { 'Content-Type': contentType, 'Cookie': `ZM_AUTH_TOKEN=${token}` },
body: bodyBuffer,
});
const text = await uploadRes.text();
return new Response(text, {
status: uploadRes.status,
headers: { 'Content-Type': 'text/plain', ...corsHeaders },
});
}

if (url.pathname === '/notify') {
const notifyToken = request.headers.get('X-Notify-Token');
if (notifyToken !== NOTIFY_SECRET) {
return new Response('Non autorisé', { status: 401, headers: corsHeaders });
}
const { to, subject, body, zimbraUser, zimbraPass } = await request.json();
if (!to || !subject || !body || !zimbraUser || !zimbraPass) {
return new Response('Paramètres manquants', { status: 400, headers: corsHeaders });
}
const authResp = await fetch(ZIMBRA_SOAP_URL, {
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({
Header: { context: { _jsns: 'urn:zimbra', format: { _content: 'js', type: 'js' } } },
Body: {
AuthRequest: {
_jsns: 'urn:zimbraAccount',
account: { by: 'name', _content: zimbraUser },
password: { _content: zimbraPass }
}
}
})
});
const authData = await authResp.json();
const token = authData?.Body?.AuthResponse?.authToken?.[0]?._content;
if (!token) {
return new Response('Auth Zimbra échouée', { status: 401, headers: corsHeaders });
}
const sendResp = await fetch(ZIMBRA_SOAP_URL, {
method: 'POST',
headers: { 'Content-Type': 'application/json', 'Cookie': `ZM_AUTH_TOKEN=${token}` },
body: JSON.stringify({
Header: {
context: {
_jsns: 'urn:zimbra',
format: { _content: 'js', type: 'js' },
authToken: [{ _content: token }]
}
},
Body: {
SendMsgRequest: {
_jsns: 'urn:zimbraMail',
m: {
su: { _content: subject },
e: [{ t: 't', a: to }],
mp: { ct: 'text/plain', content: { _content: body } }
}
}
}
})
});
const sendText = await sendResp.text();
return new Response(sendText, {
status: sendResp.status,
headers: { 'Content-Type': 'application/json', ...corsHeaders }
});
}

if (url.pathname === '/ar-login') {
// 05/11/2026 : la clé partagée n'est plus exigée ici — l'identification Zimbra personnelle suffit (préparation de la fermeture de la clé)

const { zimbraUser, zimbraPass } = await request.json();
if (!zimbraUser || !zimbraPass) return jsonError('Identifiant et mot de passe requis', 400, corsHeaders);

const authResp = await fetch(ZIMBRA_SOAP_URL, {
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({
Header: { context: { _jsns: 'urn:zimbra', format: { _content: 'js', type: 'js' } } },
Body: {
AuthRequest: {
_jsns: 'urn:zimbraAccount',
account: { by: 'name', _content: zimbraUser },
password: { _content: zimbraPass }
}
}
})
});
const authData = await authResp.json();
const zimbraToken = authData?.Body?.AuthResponse?.authToken?.[0]?._content;
if (!zimbraToken) return jsonError('Identifiants Zimbra invalides', 401, corsHeaders);

const localPart = zimbraUser.split('@')[0];
const normalizedLogin = normalizeName(localPart);
let ar = null;
if (estLoginOlivier(zimbraUser)) {
ar = 'ALL';
} else {
const stores = await getMagasinsServerSide();
const emailLogin = (zimbraUser || '').trim().toLowerCase();
// 0. (17/12/2026) Reconnaissance par le COMPTE Suivi Stats (étape 2) : prioritaire.
ar = await identiteDepuisCompte(emailLogin, stores);
if (ar) { /* reconnu par son compte */ }
else {
// 1. Correspondance directe et fiable : l'email utilisé pour l'authentification
// Zimbra est comparé à la colonne `animateur_email`, déjà utilisée pour l'envoi
// des mails automatiques aux AR (donc déjà validée par l'usage, pas une heuristique).
const emailMatch = stores.find(s => s.animateurEmail && s.animateurEmail.trim().toLowerCase() === emailLogin);
if (emailMatch) {
ar = emailMatch.animateur;
} else {
// 2. Repli sur l'heuristique par nom normalisé, pour les magasins dont
// `animateur_email` ne serait pas encore renseigné dans magasins.csv.
const uniqueARs = [...new Set(stores.map(s => s.animateur).filter(Boolean))];
ar = uniqueARs.find(a => normalizeName(a) === normalizedLogin) || null;
}
}
}
// 27/11/2026 : pas AR → directeur pays, direction internationale / franchise, franchisé… (périmètre fourni par Suivi Stats)
if (!ar && _suiviBinding && typeof _suiviBinding.perimetreTerrain === 'function') {
try { const pt = await _suiviBinding.perimetreTerrain((zimbraUser || '').trim().toLowerCase());
if (pt && pt.codes.length) { ar = `${pt.nom} <${(zimbraUser || '').trim().toLowerCase()}>`; _perimEmail.set(emailIdent(ar), { codes: new Set(pt.codes.map(String)), at: Date.now() }); } } catch (e) { console.error('périmètre connexion', e); }
}
if (!ar) {
// 08/10 : identifiants Zimbra valides mais personne d'autorisé derrière.
// Deux cas, chacun avec un message lisible pour la personne qui essaie :
//  1. Boîte mail d'un MAGASIN (colonne `email` de magasins.csv, ex.
//     colomiers@) : cas normal, pas une erreur de référentiel → aucun mail
//     à Olivier (c'était la source des alertes répétées plusieurs fois par jour).
//  2. Compte personnel non référencé comme AR : peut être un vrai oubli dans
//     magasins.csv → alerte à Olivier, mais au plus une fois par 24 h et par
//     identifiant (table D1 `ar_login_alertes` ; le Cache API ne fonctionne pas
//     sur *.workers.dev).
const loginNorm = (zimbraUser || '').trim().toLowerCase();
const storesRef = await getMagasinsServerSide().catch(() => []);
const magasinCompte = storesRef.find(s => s.email && s.email.trim().toLowerCase() === loginNorm);
if (magasinCompte) {
return new Response(JSON.stringify({
error: `Accès réservé aux animateurs régionaux. « ${zimbraUser} » est la boîte mail du magasin ${magasinCompte.libelle || ''}. Cet espace n'est pas ouvert aux comptes magasin : connecte-toi avec ton identifiant Zimbra personnel (prenom.nom@optical-center.com) si tu es animateur.`,
code: 'COMPTE_MAGASIN'
}), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}

let doitAlerter = true;
try {
await env.DB.prepare(`CREATE TABLE IF NOT EXISTS ar_login_alertes (login TEXT PRIMARY KEY, last_at INTEGER NOT NULL)`).run();
const last = await env.DB.prepare(`SELECT last_at FROM ar_login_alertes WHERE login = ?`).bind(loginNorm).first();
if (last && (Date.now() - last.last_at) < 24 * 60 * 60 * 1000) doitAlerter = false;
} catch (e) { console.error('Anti-doublon alerte ar-login indisponible:', e); }
if (doitAlerter) {
// `fetch(request, env)` n'a pas de `ctx` ici (pas de waitUntil) — on attend
// l'envoi avant de répondre, surcoût acceptable sur ce chemin rare.
try {
await zimbraSendMail(env, {
to: OLIVIER_EMAIL,
subject: `⚠️ Connexion refusée — aucun AR ne correspond`,
bodyText: `Identifiants Zimbra valides pour "${zimbraUser}", mais aucun animateur ne correspond dans magasins.csv (ni par email, ni par nom). L'accès a été refusé et la personne a vu un message « accès réservé aux animateurs ».\n\nSi cette personne doit avoir accès : vérifier que la colonne "animateur_email" de magasins.csv contient bien "${zimbraUser}", ou à défaut que la colonne "animateur" suit le motif prenom.nom (login testé : "${normalizedLogin}").\n\n(Une seule alerte par identifiant et par 24 h.)`,
});
await env.DB.prepare(`INSERT INTO ar_login_alertes (login, last_at) VALUES (?, ?) ON CONFLICT(login) DO UPDATE SET last_at = excluded.last_at`).bind(loginNorm, Date.now()).run();
} catch (e) { console.error('Échec envoi alerte ar-login:', e); }
}
return new Response(JSON.stringify({
error: `Accès non autorisé. Ton identifiant « ${zimbraUser} » est valide, mais cet espace est réservé aux animateurs régionaux et ton compte n'y est pas rattaché. Si tu penses que c'est une erreur, contacte Olivier Baroukh.`,
code: 'NON_AUTORISE'
}), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}

const sessionToken = await createArSession(ar);
return new Response(JSON.stringify({ ok: true, sessionToken, ar, expiresInMs: AR_SESSION_TTL_MS, zimbraToken }), {
status: 200,
headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

// ── Page d'accueil (02/10) : login, liste des applis, administration ──────
if (url.pathname === '/accueil-login') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
await ensureAccueilTables(env);
const { zimbraUser, zimbraPass } = await request.json();
if (!zimbraUser || !zimbraPass) return jsonError('Identifiant et mot de passe requis', 400, corsHeaders);
const user = String(zimbraUser).trim();
const authResp = await fetch(ZIMBRA_SOAP_URL, {
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({
Header: { context: { _jsns: 'urn:zimbra', format: { _content: 'js', type: 'js' } } },
Body: { AuthRequest: { _jsns: 'urn:zimbraAccount', account: { by: 'name', _content: user }, password: { _content: zimbraPass } } }
})
});
const authData = await authResp.json();
const zimbraToken = authData?.Body?.AuthResponse?.authToken?.[0]?._content;
if (!zimbraToken) return jsonError('Identifiants Zimbra invalides', 401, corsHeaders);

const emailLower = user.toLowerCase();
const localPart = emailLower.split('@')[0];
const normalizedLogin = normalizeName(localPart);
const nom = localPart.split('.').map(p => p ? p.charAt(0).toUpperCase() + p.slice(1) : p).join(' ');
const sections = new Set(['tous']);
// Même résolution d'identité que /ar-login (sans l'alerte mail : ici une
// personne qui n'est pas animateur peut légitimement se connecter).
let ar = null;
if (estLoginOlivier(user)) {
ar = 'ALL';
} else {
const stores = await getMagasinsServerSide();
ar = await identiteDepuisCompte(emailLower, stores); // 17/12/2026 : le compte d'abord (étape 2)
if (!ar) {
const emailMatch = stores.find(s => s.animateurEmail && s.animateurEmail.trim().toLowerCase() === emailLower);
if (emailMatch) ar = emailMatch.animateur;
else {
const uniqueARs = [...new Set(stores.map(s => s.animateur).filter(Boolean))];
ar = uniqueARs.find(a => normalizeName(a) === normalizedLogin) || null;
}
}
}
// 29/11/2026 : pas AR → directeur pays, direction franchise, franchisé… : s'il a des magasins dans les applis terrain
// (périmètre fourni par Suivi Stats), il a aussi les applis animateurs et sa session est déposée pour les autres applis.
if (!ar && _suiviBinding && typeof _suiviBinding.perimetreTerrain === 'function') {
try { const pt = await _suiviBinding.perimetreTerrain(emailLower);
if (pt && pt.codes.length) { ar = `${pt.nom} <${emailLower}>`; _perimEmail.set(emailLower, { codes: new Set(pt.codes.map(String)), at: Date.now() }); } } catch (e) { console.error('périmètre accueil', e); }
}
if (ar === 'ALL') ACCUEIL_SECTIONS.forEach(s => sections.add(s));
else if (ar) sections.add('animateurs');
const { results: acces } = await env.DB.prepare(`SELECT section FROM accueil_acces WHERE lower(email) = ?`).bind(emailLower).all();
for (const a of (acces || [])) if (ACCUEIL_SECTIONS_NOMINATIVES.includes(a.section)) sections.add(a.section);

const sectionsList = ACCUEIL_SECTIONS.filter(s => sections.has(s));
const token = await createAccueilSession(emailLower, nom, sectionsList);
// Session AR standard en plus pour les animateurs et Olivier : la page
// d'accueil la dépose dans le navigateur pour que Bilan de Passage, le
// Dashboard et les imports soient déjà connectés (même domaine).
const arSession = ar ? { token: await createArSession(ar), ar, expiresInMs: AR_SESSION_TTL_MS } : null;
return new Response(JSON.stringify({ ok: true, token, nom, sections: sectionsList, expiresInMs: ACCUEIL_SESSION_TTL_MS, arSession }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

if (url.pathname === '/accueil-apps') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
await ensureAccueilTables(env);
const session = await verifyAccueilSession(request.headers.get('X-Accueil-Session'));
const sections = session ? session.sections : ['tous'];
const placeholders = sections.map(() => '?').join(',');
const { results } = await env.DB.prepare(
`SELECT * FROM accueil_apps WHERE actif = 1 AND section IN (${placeholders}) ORDER BY section, ordre, nom`
).bind(...sections).all();
return new Response(JSON.stringify({ ok: true, sections, nom: session ? session.nom : null, sessionValide: !!session, apps: (results || []).map(accueilAppRow) }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} catch (e) {
return jsonError('Erreur lecture accueil : ' + String(e), 500, corsHeaders);
}
}

// GET : toutes les applis (y compris masquées) + accès nominatifs.
// POST {action: 'app-save' | 'app-delete' | 'acces-add' | 'acces-delete', ...}
if (url.pathname === '/accueil-admin') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
if (!(await isAccueilAdmin(request))) return jsonError('Réservé à Olivier', 403, corsHeaders);
try {
await ensureAccueilTables(env);
if (request.method === 'POST') {
const body = await request.json();
const now = new Date().toISOString();
if (body.action === 'app-save') {
const a = body.app || {};
const nom = String(a.nom || '').trim().slice(0, 60);
const lien = String(a.url || '').trim();
const section = String(a.section || '');
const icone = String(a.icone || '');
if (!nom) return jsonError('Nom requis', 400, corsHeaders);
if (!/^https:\/\/\S+$/.test(lien)) return jsonError('Lien invalide (doit commencer par https://)', 400, corsHeaders);
if (!ACCUEIL_SECTIONS.includes(section)) return jsonError('Section inconnue', 400, corsHeaders);
if (icone && !/^data:image\/(png|jpeg|webp|svg\+xml);base64,/.test(icone) && !/^https:\/\/\S+$/.test(icone)) return jsonError('Icône invalide', 400, corsHeaders);
if (icone.length > ACCUEIL_ICONE_MAX) return jsonError('Icône trop lourde (300 Ko maximum)', 400, corsHeaders);
const champs = [nom, lien, section, icone || null,
String(a.description || '').slice(0, 600), String(a.usage || '').slice(0, 600), String(a.frequence || '').slice(0, 200),
parseInt(a.ordre, 10) || 0, a.actif === 0 || a.actif === false ? 0 : 1, now];
if (a.id) {
await env.DB.prepare(`UPDATE accueil_apps SET nom = ?, url = ?, section = ?, icone = ?, description = ?, usage = ?, frequence = ?, ordre = ?, actif = ?, updated_at = ? WHERE id = ?`).bind(...champs, parseInt(a.id, 10)).run();
} else {
await env.DB.prepare(`INSERT INTO accueil_apps (nom, url, section, icone, description, usage, frequence, ordre, actif, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(...champs).run();
}
} else if (body.action === 'app-delete') {
await env.DB.prepare(`DELETE FROM accueil_apps WHERE id = ?`).bind(parseInt(body.id, 10)).run();
} else if (body.action === 'acces-add') {
const email = String(body.email || '').trim().toLowerCase();
const section = String(body.section || '');
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return jsonError('Adresse email invalide', 400, corsHeaders);
if (!ACCUEIL_SECTIONS_NOMINATIVES.includes(section)) return jsonError(section === 'olivier' ? 'La section Olivier vous est réservée' : 'Section inconnue', 400, corsHeaders);
await env.DB.prepare(`INSERT OR IGNORE INTO accueil_acces (email, section, created_at) VALUES (?, ?, ?)`).bind(email, section, now).run();
} else if (body.action === 'acces-delete') {
await env.DB.prepare(`DELETE FROM accueil_acces WHERE id = ?`).bind(parseInt(body.id, 10)).run();
} else {
return jsonError('Action inconnue', 400, corsHeaders);
}
}
const { results: apps } = await env.DB.prepare(`SELECT * FROM accueil_apps ORDER BY section, ordre, nom`).all();
const { results: acces } = await env.DB.prepare(`SELECT id, email, section FROM accueil_acces ORDER BY section, email`).all();
return new Response(JSON.stringify({ ok: true, apps: (apps || []).map(accueilAppRow), acces: acces || [] }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} catch (e) {
return jsonError('Erreur administration accueil : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/accompagnement-login') {
const { user, pass } = await request.json();
if (!user || !pass) return jsonError('Identifiant et mot de passe requis', 400, corsHeaders);
const emailLower = user.trim().toLowerCase();
if (!ACCOMP_ALLOWED_EMAILS.includes(emailLower)) {
return jsonError("Cet identifiant n'est pas autorisé sur Accompagnement Manager.", 403, corsHeaders);
}
const authResp = await fetch(ZIMBRA_SOAP_URL, {
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body: JSON.stringify({
Header: { context: { _jsns: 'urn:zimbra', format: { _content: 'js', type: 'js' } } },
Body: {
AuthRequest: {
_jsns: 'urn:zimbraAccount',
account: { by: 'name', _content: user },
password: { _content: pass }
}
}
})
});
const authData = await authResp.json();
const zimbraToken = authData?.Body?.AuthResponse?.authToken?.[0]?._content;
if (!zimbraToken) return jsonError('Identifiants Zimbra invalides', 401, corsHeaders);
const localPart = user.split('@')[0];
const nom = localPart.split('.').map(p => p ? p.charAt(0).toUpperCase() + p.slice(1) : p).join(' ');
const token = await createAccompSession(emailLower, nom);
return new Response(JSON.stringify({ ok: true, token, nom, zimbraToken }), {
status: 200,
headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

if (url.pathname === '/accompagnement-save') {
const { session, error } = await requireAccompSession(request, corsHeaders);
if (error) return error;
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const data = await request.json();
if (!data.magasin_code || !data.date_visite) {
return jsonError('Champs requis manquants (magasin_code, date_visite)', 400, corsHeaders);
}
if (data.id) {
await env.DB.prepare(
`UPDATE accompagnements SET magasin_code=?, magasin_libelle=?, manager=?, itinerant=?, date_visite=?, contenu_json=?, updated_at=datetime('now')
WHERE id=? AND statut='brouillon'`
).bind(
data.magasin_code, data.magasin_libelle || '', data.manager || '',
data.itinerant || session.nom, data.date_visite, data.contenu_json || '{}', data.id
).run();
return new Response(JSON.stringify({ ok: true, id: data.id }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} else {
const result = await env.DB.prepare(
`INSERT INTO accompagnements (magasin_code, magasin_libelle, manager, itinerant, date_visite, statut, contenu_json)
VALUES (?, ?, ?, ?, ?, 'brouillon', ?)`
).bind(
data.magasin_code, data.magasin_libelle || '', data.manager || '',
data.itinerant || session.nom, data.date_visite, data.contenu_json || '{}'
).run();
return new Response(JSON.stringify({ ok: true, id: result.meta.last_row_id }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}
}

if (url.pathname === '/accompagnement-get') {
const { session, error } = await requireAccompSession(request, corsHeaders);
if (error) return error;
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const id = url.searchParams.get('id');
if (!id) return jsonError('Paramètre id requis', 400, corsHeaders);
const row = await env.DB.prepare('SELECT * FROM accompagnements WHERE id = ?').bind(id).first();
if (!row) return jsonError('Compte-rendu introuvable', 404, corsHeaders);
return new Response(JSON.stringify(row), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

if (url.pathname === '/accompagnement-list') {
const { session, error } = await requireAccompSession(request, corsHeaders);
if (error) return error;
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const { results } = await env.DB.prepare(
// 23/09 : tous les utilisateurs voient tous les comptes-rendus (plus de filtre
// par itinérant) — le front filtre par magasin.
'SELECT id, magasin_code, magasin_libelle, manager, itinerant, date_visite, statut, updated_at, relance_desactivee, relance_itinerant_at, relance_magasin_at FROM accompagnements ORDER BY date_visite DESC, updated_at DESC LIMIT 500'
).all();
return new Response(JSON.stringify({ ok: true, items: results || [] }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

if (url.pathname === '/accompagnement-finalize') {
const { session, error } = await requireAccompSession(request, corsHeaders);
if (error) return error;
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const { id } = await request.json();
if (!id) return jsonError('Paramètre id requis', 400, corsHeaders);
const row = await env.DB.prepare('SELECT * FROM accompagnements WHERE id = ?').bind(id).first();
if (!row) return jsonError('Compte-rendu introuvable', 404, corsHeaders);
if (row.statut === 'finalise') {
return new Response(JSON.stringify({ ok: true, already: true }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}
// L'envoi de l'email (avec le PDF en pièce jointe) est désormais orchestré
// côté client, comme pour Bilan de Passage (auth Zimbra fraîche, /upload,
// puis /soap avec attach.aid) — cette route ne fait plus que verrouiller
// l'enregistrement une fois l'envoi confirmé par le client.
await env.DB.prepare(
`UPDATE accompagnements SET statut='finalise', finalized_at=datetime('now'), updated_at=datetime('now'), itinerant_email=? WHERE id=?`
).bind(session.email || null, id).run();
return new Response(JSON.stringify({ ok: true }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

if (url.pathname === '/accompagnement-delete') {
const { session, error } = await requireAccompSession(request, corsHeaders);
if (error) return error;
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const { id } = await request.json();
if (!id) return jsonError('Paramètre id requis', 400, corsHeaders);
await env.DB.prepare('DELETE FROM accompagnements WHERE id = ?').bind(id).run();
return new Response(JSON.stringify({ ok: true }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

// ---------- Accompagnement Manager — lot 1 (23/09/2026) ----------
// Données magasin agrégées pour pré-remplir un compte-rendu en un seul appel :
// référentiel, indicateurs de santé (score, Google, Kaizen, niveau équipe),
// collaborateurs RH + dernières stats PEDLV, tâches Évaluation Équipe actives
// avec la note du magasin, actions en cours du dernier bilan de passage.
// Aucune nouvelle logique de calcul : tout est repris des fonctions existantes
// (buildStoreHealthResults, requêtes de /rh-collaborateurs, /collab-stats,
// /evaluation/magasin). Le front fige ces valeurs dans contenu_json.
if (url.pathname === '/accompagnement-magasin-data') {
const { session, error } = await requireAccompSession(request, corsHeaders);
if (error) return error;
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const code = url.searchParams.get('code');
if (!code) return jsonError('Paramètre code requis', 400, corsHeaders);
try {
const stores = await getMagasinsServerSide();
const store = stores.find(s => s.code === code);
if (!store) return jsonError('Magasin inconnu dans magasins.csv', 404, corsHeaders);

// 1. Santé (score + sous-scores, Google, Kaizen, niveau équipe, actions)
const [h] = await buildStoreHealthResults(env, [store]);

// 2. Collaborateurs du dernier mois RH + dernières stats PEDLV
const moisRow = await env.DB.prepare(
`SELECT MAX(mois) as mois FROM rh_effectif_site_mensuel WHERE code_site = ? AND site_reconnu = 1`
).bind(code).first();
const moisRh = moisRow && moisRow.mois;
let collaborateurs = [];
if (moisRh) {
const { results } = await env.DB.prepare(
`SELECT es.matricule, em.prenom, em.nom, em.poste
FROM rh_effectif_site_mensuel es
JOIN rh_effectif_mensuel em ON em.mois = es.mois AND em.matricule = es.matricule
WHERE es.code_site = ? AND es.mois = ? AND es.site_reconnu = 1
ORDER BY em.nom`
).bind(code, moisRh).all();
collaborateurs = (results || []).map(r => ({
matricule: r.matricule,
nom: ((r.prenom || '') + ' ' + (r.nom || '')).trim(),
poste: r.poste || '',
stats: null,
}));
}
if (collaborateurs.length) {
// Matricules RH sur 10 chiffres vs PEDLV sans zéros de tête (voir /collab-stats)
const matKey = m => String(m).trim().replace(/^0+/, '');
const matricules = [...new Set(collaborateurs.map(c => matKey(c.matricule)))];
const placeholders = matricules.map(() => '?').join(',');
const { results: statsRows } = await env.DB.prepare(
`SELECT c1.matricule, c1.periode,
c1.nb_vente_opt AS nbVenteOpt, c1.tx_concret_opt AS txConcretOpt, c1.sop AS sop,
c1.pack_confort_pct AS packConfortPct, c1.pack_confort_pm AS packConfortPm, c1.mdc AS mdc,
c1.pct_test_auditif AS pctTestAuditif, c1.pm_audio AS pmAudio, c1.tx_concret_audio AS txConcretAudio,
c1.ap4 AS ap4, c1.ca_accessoires_pct AS caAccessoiresPct,
c1.pm_opt AS pmOpt, c1.ca_audio AS caAudio
FROM collab_stats_mensuel c1
INNER JOIN (
SELECT LTRIM(matricule, '0') AS mk, MAX(periode) AS maxp FROM collab_stats_mensuel WHERE LTRIM(matricule, '0') IN (${placeholders}) GROUP BY LTRIM(matricule, '0')
) c2 ON LTRIM(c1.matricule, '0') = c2.mk AND c1.periode = c2.maxp`
).bind(...matricules).all();
const parMatricule = {};
for (const r of (statsRows || [])) parMatricule[matKey(r.matricule)] = r;
for (const c of collaborateurs) c.stats = parMatricule[matKey(c.matricule)] || null;
}
// Stats par collaborateur « depuis janvier » : Suivi Stats (export Cosium par vendeur, cumul à fin du dernier mois enregistré)
let suiviMois = null;
if (collaborateurs.length && _suiviBinding && typeof _suiviBinding.statsMagasin === 'function') {
try {
const sv = await _suiviBinding.statsMagasin(code);
if (sv && Array.isArray(sv.equipe)) {
suiviMois = sv.mois || null;
const mk = m => String(m).trim().replace(/^0+/, '');
const idx = {}; sv.equipe.forEach(p => { if (p && p.matricule && p.s) idx[mk(p.matricule)] = p.s; });
const r1 = v => (v === null || v === undefined || !isFinite(Number(v))) ? null : Math.round(Number(v) * 10) / 10;
for (const c of collaborateurs) {
const s = idx[mk(c.matricule)]; if (!s) { c.suivi = null; continue; }
const a = s.audio || {};
c.suivi = { nbVenteOpt: s.ndv != null ? Math.round(s.ndv) : null, txConcretOpt: r1(s.tc), sop: r1(s.sop), packConfortPct: r1(s.pcPct),
packConfortPm: s.pcEur != null ? Math.round(s.pcEur) : null, mdc: r1(s.mdc), pctTestAuditif: r1(s.depistage),
nbProtheses: a.protheses != null ? Math.round(a.protheses) : null, pmAudio: a.panier != null ? Math.round(a.panier) : null,
txConcretAudio: r1(a.tc), ap4: r1(a.garantie), caAccessoiresPct: r1(a.ventesAdd) };
}
}
} catch (e) { console.error('Stats collaborateurs Suivi Stats indisponibles :', e); }
}

// 3. Tâches actives Évaluation Équipe + note du magasin (moyenne des 3 meilleures)
const annee = anneeCouranteEval();
await assurerTaches2027(env);
const { results: tachesRows } = await env.DB.prepare(
`SELECT DISTINCT tache FROM criteres_taches WHERE active_depuis_annee <= ? ORDER BY tache`
).bind(annee).all();
const { results: notesRows } = await env.DB.prepare(
`SELECT tache, note FROM notes_equipe WHERE magasin_code = ? AND annee = ?`
).bind(code, annee).all();
const notesParTache = {};
for (const n of (notesRows || [])) (notesParTache[n.tache] ??= []).push(n.note);
const taches = (tachesRows || []).map(t => {
const top3 = [...(notesParTache[t.tache] || [])].sort((a, b) => b - a).slice(0, 3);
return {
tache: t.tache,
note: top3.length ? Math.round((top3.reduce((s, n) => s + n, 0) / top3.length) * 10) / 10 : null,
};
});

// 4. Actions en cours du dernier bilan de passage (texte complet)
let actions = [];
if (h && h.lastBilanDate) {
const row = await env.DB.prepare(
'SELECT data_json FROM bilans WHERE magasin_code = ? ORDER BY date DESC, id DESC LIMIT 1'
).bind(code).first();
let data = {};
try { data = JSON.parse(row?.data_json || '{}'); } catch (e) {}
actions = (Array.isArray(data.actions) ? data.actions : []).map(a => ({
text: a.text || '',
comment: a.comment || '',
who: a.who || '',
date: a.date || '',
status: a._status || null,
repriseCount: a._repriseCount || 0,
}));
}

return new Response(JSON.stringify({
ok: true,
capturedAt: new Date().toISOString(),
magasin: {
code: store.code, libelle: store.libelle, manager: store.manager, email: store.email,
animateur: store.animateur, animateurEmail: store.animateurEmail,
},
sante: {
score: h ? h.score : null,
subScores: h ? h.subScores : null,
googleRating: h ? h.googleRating : null,
kaizenScoreMois: h ? h.kaizenScoreMois : null,
kaizenScoreMaxMois: h ? h.kaizenScoreMaxMois : null,
kaizenCumulAnnuel: h ? h.kaizenCumulAnnuel : null,
niveauEquipe: h ? h.niveauEquipe : null,
objectifNiveauEquipe: OBJECTIF_NIVEAU_EQUIPE,
},
collaborateurs: { moisRh: moisRh || null, liste: collaborateurs, suiviMois },
taches,
dernierBilan: { date: h ? h.lastBilanDate : null, actions },
}), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture données magasin : ' + String(e), 500, corsHeaders);
}
}

// Référentiel des items SWOT, commun à tous les itinérants. Les items de base
// (liste fournie par Olivier) ont origine='base', ceux ajoutés depuis l'appli
// origine='ajout'. Suppression = désactivation (actif=0) : les comptes-rendus
// existants gardent le libellé copié dans leur contenu_json.
if (url.pathname === '/accompagnement-swot-items') {
const { session, error } = await requireAccompSession(request, corsHeaders);
if (error) return error;
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const { results } = await env.DB.prepare(
`SELECT id, libelle, origine, cree_par FROM accompagnement_swot_items WHERE actif = 1 ORDER BY ordre, libelle`
).all();
return new Response(JSON.stringify({ ok: true, items: results || [] }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture items SWOT : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/accompagnement-swot-item-save') {
const { session, error } = await requireAccompSession(request, corsHeaders);
if (error) return error;
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const { id, libelle } = await request.json();
const lib = String(libelle || '').trim();
if (!lib) return jsonError('Libellé requis', 400, corsHeaders);
try {
const doublon = await env.DB.prepare(
`SELECT id FROM accompagnement_swot_items WHERE actif = 1 AND LOWER(libelle) = LOWER(?) AND id != ?`
).bind(lib, id || 0).first();
if (doublon) return jsonError('Cet item existe déjà', 409, corsHeaders);
if (id) {
await env.DB.prepare(`UPDATE accompagnement_swot_items SET libelle = ?, updated_at = datetime('now') WHERE id = ?`).bind(lib, id).run();
return new Response(JSON.stringify({ ok: true, id }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
const maxRow = await env.DB.prepare(`SELECT COALESCE(MAX(ordre), 0) AS m FROM accompagnement_swot_items`).first();
const result = await env.DB.prepare(
`INSERT INTO accompagnement_swot_items (libelle, origine, cree_par, ordre) VALUES (?, 'ajout', ?, ?)`
).bind(lib, session.nom, (maxRow?.m || 0) + 1).run();
return new Response(JSON.stringify({ ok: true, id: result.meta.last_row_id }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur enregistrement item SWOT : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/accompagnement-swot-item-delete') {
const { session, error } = await requireAccompSession(request, corsHeaders);
if (error) return error;
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const { id } = await request.json();
if (!id) return jsonError('Paramètre id requis', 400, corsHeaders);
try {
await env.DB.prepare(`UPDATE accompagnement_swot_items SET actif = 0, updated_at = datetime('now') WHERE id = ?`).bind(id).run();
return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur suppression item SWOT : ' + String(e), 500, corsHeaders);
}
}
// ---------- Fin Accompagnement Manager — lot 1 ----------
// ---------- Accompagnement Manager — relances à 90 jours (24/09/2026) ----------
// Déclenché chaque matin par cron-job.org (les 5 Cron Triggers Cloudflare sont
// pris), protégé par un secret dédié CRONJOB_SECRET (en-tête X-Cron-Token ou
// ?token=). Pour chaque compte-rendu finalisé arrivé à J+90 : mail de rappel à
// l'itinérant avec un lien vers l'appli, d'où il/elle envoie lui-même la
// relance au magasin depuis sa boîte (même mécanisme que Bilan de Passage).
// &dry=1 : liste ce qui partirait, sans rien envoyer ni rien marquer.
if (url.pathname === '/cron/accompagnement-relances') {
const cronToken = request.headers.get('X-Cron-Token') || url.searchParams.get('token');
if (!env.CRONJOB_SECRET || cronToken !== env.CRONJOB_SECRET) return new Response('Non autorisé', { status: 401, headers: corsHeaders });
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const dry = url.searchParams.get('dry') === '1';
try {
const report = await runAccompagnementRelances(env, { dry });
return new Response(JSON.stringify({ ok: true, dry, ...report }, null, 2), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
if (!dry) {
try { await zimbraSendMail(env, { to: OLIVIER_EMAIL, subject: '⚠️ Échec — relances Accompagnement Manager', bodyText: 'Erreur le ' + new Date().toISOString() + ' :\n' + (e && e.stack ? e.stack : String(e)) }); } catch (mailErr) { console.error(mailErr); }
}
return jsonError('Erreur relances accompagnement : ' + String(e), 500, corsHeaders);
}
}

// Case « Pas de relance » — modifiable même sur un compte-rendu finalisé.
if (url.pathname === '/accompagnement-relance-toggle') {
const { session, error } = await requireAccompSession(request, corsHeaders);
if (error) return error;
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const { id, desactivee } = await request.json();
if (!id) return jsonError('Paramètre id requis', 400, corsHeaders);
await env.DB.prepare('UPDATE accompagnements SET relance_desactivee = ? WHERE id = ?').bind(desactivee ? 1 : 0, id).run();
return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}

// Appelé par l'appli une fois la relance au magasin envoyée depuis la boîte
// de l'itinérant (l'envoi lui-même se fait côté client, comme la finalisation).
if (url.pathname === '/accompagnement-relance-magasin-sent') {
const { session, error } = await requireAccompSession(request, corsHeaders);
if (error) return error;
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const { id } = await request.json();
if (!id) return jsonError('Paramètre id requis', 400, corsHeaders);
await env.DB.prepare(`UPDATE accompagnements SET relance_magasin_at = datetime('now') WHERE id = ?`).bind(id).run();
return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
// Destinataires supplémentaires de la relance à 90 jours : mémorisés avec le compte-rendu
// (contenu.envoi.relanceDestinatairesSup), modifiables même une fois le compte-rendu finalisé.
if (url.pathname === '/accompagnement-relance-destinataires') {
const { session, error } = await requireAccompSession(request, corsHeaders);
if (error) return error;
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const { id, destinataires } = await request.json();
if (!id) return jsonError('Paramètre id requis', 400, corsHeaders);
const liste = (Array.isArray(destinataires) ? destinataires : [])
.map(e => String(e || '').trim().toLowerCase())
.filter((e, i, a) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && a.indexOf(e) === i)
.slice(0, 20);
const row = await env.DB.prepare('SELECT contenu_json FROM accompagnements WHERE id = ?').bind(id).first();
if (!row) return jsonError('Compte-rendu introuvable', 404, corsHeaders);
let contenu = {};
try { contenu = JSON.parse(row.contenu_json || '{}'); } catch (e) { contenu = {}; }
if (!contenu || typeof contenu !== 'object') contenu = {};
if (!contenu.envoi || typeof contenu.envoi !== 'object') contenu.envoi = {};
contenu.envoi.relanceDestinatairesSup = liste;
await env.DB.prepare('UPDATE accompagnements SET contenu_json = ? WHERE id = ?').bind(JSON.stringify(contenu), id).run();
return new Response(JSON.stringify({ ok: true, destinataires: liste }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
// ---------- Fin relances à 90 jours ----------


if (url.pathname === '/store-bilan') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) {
return new Response('Non autorisé', { status: 401, headers: corsHeaders });
}
if (!env.DB) {
return new Response('Base D1 non liée au Worker', { status: 500, headers: corsHeaders });
}
const data = await request.json();
const magasinCode = data?.magasin?.code || null;
const magasinLibelle = data?.magasin?.libelle || null;
if (!magasinCode || !data?.date) {
return new Response('Champs requis manquants (magasin.code, date)', { status: 400, headers: corsHeaders });
}
// 14/10 : l'appli réessaie et renvoie les bilans en attente → anti-doublon sur
// l'identifiant unique (uid) posé par l'appli au premier envoi.
if (data.uid) {
const deja = await env.DB.prepare(`SELECT id FROM bilans WHERE magasin_code = ? AND date = ? AND json_extract(data_json, '$.uid') = ? LIMIT 1`).bind(String(magasinCode), data.date, String(data.uid)).first();
if (deja) return new Response(JSON.stringify({ ok: true, id: deja.id, deja: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
await env.DB.prepare(
`INSERT INTO bilans (magasin_code, magasin_libelle, ar, date, passage, humeur, ca_mensuel, ca_annuel, renta, data_json)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
).bind(
magasinCode,
magasinLibelle,
data.ar || null,
data.date,
data.passage || null,
data.humeur !== undefined && data.humeur !== '' ? parseInt(data.humeur) : null,
data.ca_mensuel || null,
data.ca_annuel || null,
data.renta || null,
JSON.stringify(data)
).run();
return new Response(JSON.stringify({ ok: true }), {
status: 200,
headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

// ============================================================================
// Route dédiée pour que le Worker Jarvis (séparé, jarvis.oli-baroukh.workers.dev)
// puisse envoyer des mails via le compte Zimbra d'automatisation déjà utilisé
// ici (zimbraSendMail), sans dupliquer les identifiants Zimbra sur ce second
// Worker. Protégée par un secret DÉDIÉ (JARVIS_MAIL_SECRET), distinct de
// STORE_SECRET, pour ne pas mélanger les portées d'autorisation. Ajouté le
// 22/09/2026 dans le cadre du projet Jarvis — n'affecte aucune route existante.
// ============================================================================
if (url.pathname === '/jarvis-mail' && request.method === 'POST') {
const jarvisToken = request.headers.get('X-Jarvis-Mail-Token');
if (!env.JARVIS_MAIL_SECRET || jarvisToken !== env.JARVIS_MAIL_SECRET) {
return new Response('Non autorisé', { status: 401, headers: corsHeaders });
}
const data = await request.json();
if (!data?.to || !data?.subject || !(data?.bodyHtml || data?.bodyText)) {
return new Response('Champs requis manquants (to, subject, bodyHtml ou bodyText)', { status: 400, headers: corsHeaders });
}
try {
await zimbraSendMail(env, {
to: data.to,
subject: data.subject,
bodyText: data.bodyText,
bodyHtml: data.bodyHtml,
});
return new Response(JSON.stringify({ ok: true }), {
status: 200,
headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} catch (e) {
return new Response('Erreur envoi mail : ' + String(e), { status: 500, headers: corsHeaders });
}
}

if (url.pathname === '/last-actions') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const magasinCode = url.searchParams.get('magasin_code');
if (!magasinCode) return jsonError('Paramètre magasin_code requis', 400, corsHeaders);
try {
const row = await env.DB.prepare(
'SELECT date, data_json FROM bilans WHERE magasin_code = ? ORDER BY date DESC, id DESC LIMIT 1'
).bind(magasinCode).first();
if (!row) return new Response(JSON.stringify({ ok: true, date: null, actions: [] }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
let data = {};
try { data = JSON.parse(row.data_json); } catch(e) {}
return new Response(JSON.stringify({ ok: true, date: row.date, actions: data.actions || [] }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture dernier bilan : ' + String(e), 500, corsHeaders);
}
}

// ---------- Historique des bilans (11/10) ----------
// /bilans : liste filtrée par session AR (chaque AR ne voit que ses magasins,
// ALL voit tout le réseau). Paramètres :
//   magasin_code   un seul magasin
//   magasin_codes  liste séparée par des virgules (intersectée avec le périmètre)
//   light=1        data_json SANS les photos (liste d'historique, payload léger)
//   from / to / limit
// /bilan-get?id= : un bilan complet (photos comprises) pour régénérer le PDF.
// /import-bilans-local (POST) : remontée des bilans restés sur l'appareil,
// avec anti-doublon (magasin_code + date + passage).
if (url.pathname === '/bilans') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);

let allowedCodes = null;
if (sessionAr !== 'ALL') {
const stores = await getMagasinsServerSide();
allowedCodes = stores.filter(s => voitMagasin(s, sessionAr)).map(s => s.code);
}

const magasinCode = url.searchParams.get('magasin_code');
if (magasinCode && allowedCodes && !allowedCodes.includes(magasinCode)) {
return jsonError('Accès non autorisé à ce magasin', 403, corsHeaders);
}
const codesParam = (url.searchParams.get('magasin_codes') || '').split(',').map(s => s.trim()).filter(Boolean);
const light = url.searchParams.get('light') === '1';
const from = url.searchParams.get('from');
const to = url.searchParams.get('to');
const limit = Math.min(parseInt(url.searchParams.get('limit') || '200'), 1000);

const dataCol = light
? "CASE WHEN json_valid(data_json) THEN json_remove(data_json, '$.photos') ELSE data_json END AS data_json"
: 'data_json';
let query = 'SELECT id, magasin_code, magasin_libelle, ar, date, passage, humeur, ca_mensuel, ca_annuel, renta, ' + dataCol + ', created_at FROM bilans WHERE 1=1';
const binds = [];
const emptyResp = () => new Response(JSON.stringify({ ok: true, results: [] }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
if (magasinCode) {
query += ' AND magasin_code = ?'; binds.push(magasinCode);
} else if (codesParam.length) {
const codes = allowedCodes ? codesParam.filter(c => allowedCodes.includes(c)) : codesParam;
if (!codes.length) return emptyResp();
query += ' AND magasin_code IN (SELECT value FROM json_each(?))';
binds.push(JSON.stringify(codes));
} else if (allowedCodes) {
if (!allowedCodes.length) return emptyResp();
query += ' AND magasin_code IN (SELECT value FROM json_each(?))';
binds.push(JSON.stringify(allowedCodes));
}
if (from) { query += ' AND date >= ?'; binds.push(from); }
if (to) { query += ' AND date <= ?'; binds.push(to); }
query += ' ORDER BY date DESC, id DESC LIMIT ?';
binds.push(limit);

const { results } = await env.DB.prepare(query).bind(...binds).all();
return new Response(JSON.stringify({ ok: true, results }), {
status: 200,
headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

if (url.pathname === '/bilan-get') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
const id = parseInt(url.searchParams.get('id') || '');
if (!id) return jsonError('Paramètre id requis', 400, corsHeaders);
const row = await env.DB.prepare('SELECT id, magasin_code, data_json FROM bilans WHERE id = ?').bind(id).first();
if (!row) return jsonError('Bilan introuvable', 404, corsHeaders);
if (sessionAr !== 'ALL') {
const stores = await getMagasinsServerSide();
const allowed = stores.filter(s => voitMagasin(s, sessionAr)).map(s => s.code);
if (!allowed.includes(row.magasin_code)) return jsonError('Accès non autorisé à ce magasin', 403, corsHeaders);
}
let data; try { data = JSON.parse(row.data_json); } catch (e) { data = null; }
return new Response(JSON.stringify({ ok: true, id: row.id, data }), {
status: 200,
headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

if (url.pathname === '/import-bilans-local' && request.method === 'POST') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
let body; try { body = await request.json(); } catch (e) { return jsonError('JSON invalide', 400, corsHeaders); }
const list = Array.isArray(body?.bilans) ? body.bilans.slice(0, 25) : [];
if (!list.length) return jsonError('Aucun bilan à importer', 400, corsHeaders);
let allowedCodes = null;
if (sessionAr !== 'ALL') {
const stores = await getMagasinsServerSide();
allowedCodes = stores.filter(s => voitMagasin(s, sessionAr)).map(s => s.code);
}
let inserted = 0, skipped = 0, refused = 0;
for (const data of list) {
const code = data?.magasin?.code || null;
const dateStr = typeof data?.date === 'string' ? data.date.slice(0, 10) : '';
if (!code || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) { refused++; continue; }
if (allowedCodes && !allowedCodes.includes(code)) { refused++; continue; }
const passage = data.passage !== undefined && data.passage !== null && data.passage !== '' ? String(data.passage) : null;
// Anti-doublon : même magasin, même date, même n° de passage = déjà en base.
const exists = await env.DB.prepare(
'SELECT id FROM bilans WHERE magasin_code = ? AND date = ? AND passage IS ? LIMIT 1'
).bind(code, dateStr, passage).first();
if (exists) { skipped++; continue; }
const clean = { ...data, date: dateStr, passage, photos: null, _importeDepuisAppareil: true };
delete clean.pdfB64;
// created_at = date de la visite (et non la date d'import), pour que ces
// anciens bilans n'apparaissent pas comme « saisis aujourd'hui » dans
// l'onglet Aujourd'hui du dashboard.
await env.DB.prepare(
`INSERT INTO bilans (magasin_code, magasin_libelle, ar, date, passage, humeur, ca_mensuel, ca_annuel, renta, data_json, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
).bind(
code,
data?.magasin?.libelle || null,
data.ar || null,
dateStr,
passage,
data.humeur !== undefined && data.humeur !== '' && data.humeur !== null && !isNaN(parseInt(data.humeur)) ? parseInt(data.humeur) : null,
data.ca_mensuel || null,
data.ca_annuel || null,
data.renta || null,
JSON.stringify(clean),
dateStr + ' 12:00:00'
).run();
inserted++;
}
return new Response(JSON.stringify({ ok: true, inserted, skipped, refused }), {
status: 200,
headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}
// ---------- Fin historique des bilans ----------

if (url.pathname === '/sante-mensuel') {
// Score de santé mensuel « primes » (03/10) — voir handleSanteMensuel().
try { return await handleSanteMensuel(request, env, url, corsHeaders); }
catch (e) { return jsonError('Erreur score mensuel : ' + String(e), 500, corsHeaders); }
}

if (url.pathname === '/activite-jour') {
// Onglet « Aujourd'hui » du dashboard réseau (03/10) — voir buildActiviteJour().
// Même périmètre que /store-health : Olivier (ALL) voit tout le réseau, chaque
// AR uniquement ses magasins (filtre appliqué ici, jamais côté client).
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
const today = parisTodayIso();
let jour = url.searchParams.get('jour') || today;
if (!/^\d{4}-\d{2}-\d{2}$/.test(jour) || jour > today || jour < addDaysIso(today, -62)) jour = today;
try {
const stores = await getMagasinsServerSide();
const scope = (sessionAr === 'ALL' ? stores : stores.filter(s => voitMagasin(s, sessionAr))).filter(s => s.code);
const data = await buildActiviteJour(env, scope, jour);
return new Response(JSON.stringify({ ok: true, ...data }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur activité du jour : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/store-health') {
// Le calcul en lui-même vit dans buildStoreHealthResults() (fichier,
// plus haut) — factorisé pour être réutilisable par le cron du digest
// hebdo (computeHealthDigest), qui n'a pas de session AR.
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);

const stores = await getMagasinsServerSide();
let scope = sessionAr === 'ALL' ? stores : stores.filter(s => voitMagasin(s, sessionAr));

const magasinCode = url.searchParams.get('magasin_code');
if (magasinCode) {
scope = scope.filter(s => s.code === magasinCode);
if (!scope.length) return jsonError('Accès non autorisé à ce magasin', 403, corsHeaders);
}

try {
const results = await buildStoreHealthResults(env, scope);
let networkTrend = [];
if (!magasinCode && scope.length) {
// Une seule requête non filtrée (pas de IN(...) avec un paramètre par magasin —
// dépasse la limite de variables SQL de D1 dès qu'on approche la centaine de
// magasins). Filtrage et moyenne par période faits en mémoire côté JS.
const codesScope = new Set(scope.map(s => s.code));
const { results: allRows } = await memoD1('histoScores', MEMO_SANTE_MS, () => env.DB.prepare(
`SELECT magasin_code, period_key, score FROM store_health_score_history WHERE score IS NOT NULL ORDER BY period_key ASC`
).all());
const parPeriode = {};
for (const r of allRows) {
if (!codesScope.has(r.magasin_code)) continue;
(parPeriode[r.period_key] ??= []).push(r.score);
}
networkTrend = Object.entries(parPeriode)
.map(([periode, scores]) => ({ periode, score: Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10, nbMagasins: scores.length }))
.sort((a, b) => a.periode.localeCompare(b.periode))
.slice(-26);
}
return new Response(JSON.stringify({ ok: true, results, networkTrend }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur calcul fiche santé magasins : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/score-magasin') {
// Suivi Managers (13/10) : score de santé du magasin, consultable par son
// manager — hebdo (même calcul que le dashboard AR) + mensuel (mois en cours
// en aperçu, mois calculés tels qu'enregistrés). Décision d'Olivier : pas de
// contrôle d'accès pour le moment (jeton magasin seul, pas de session AR).
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const code = url.searchParams.get('magasin_code');
if (!code) return jsonError('Paramètre magasin_code requis', 400, corsHeaders);
const stores = await getMagasinsServerSide();
const store = stores.find(s => s.code === code);
if (!store) return jsonError('Magasin inconnu', 404, corsHeaders);
try {
const poids = await getHealthWeights(env);

// --- Hebdo : score courant + historique (26 semaines) ---
let hebdo = null;
try {
const [base] = await buildStoreHealthResults(env, [store]);
const sous = healthSubScoresServer(base);
const score = computeHealthScoreServer(base, sous, poids);
const pedlvIndic = (base.pedlv && base.pedlv.indicateurs) ? Object.entries(base.pedlv.indicateurs)
.filter(([, v]) => v && v.statut).map(([cle, v]) => ({ cle, valeur: v.valeur, objectif: v.objectif, statut: v.statut })) : [];
const { results: hist } = await env.DB.prepare(
`SELECT period_key, score, score_actions, score_effectif, score_absenteisme, score_positionnement,
score_pedlv, score_avis, score_equipe, score_kaizen, score_entretiens, score_lancements
FROM store_health_score_history WHERE magasin_code = ? ORDER BY period_key DESC LIMIT 26`
).bind(code).all();
hebdo = {
score, sous,
details: {
actions: base.actionsNonSoldees ? {
reportees: base.actionsNonSoldees.items.filter(a => a.fromPrevious).length,
aFaire: base.actionsNonSoldees.items.filter(a => a.fromPrevious && a.status === 'todo').length,
items: base.actionsNonSoldees.items.filter(a => a.fromPrevious).slice(0, 10).map(a => ({ text: a.text, status: a.status, date: a.date, who: a.who })),
} : null,
dernierBilan: base.lastVisitDate || null,
effectif: base.effectif || null, effectifRH: base.effectifRH || null,
absenteisme: base.absenteisme || null,
positionnementAnnuel: base.positionnementAnnuel ?? null,
pedlv: base.pedlv ? { rouge: base.pedlv.rouge, total: base.pedlv.total, indicateurs: pedlvIndic } : null,
avis: base.googleRating || null,
equipe: { niveau: base.niveauEquipe ?? null, objectif: base.objectifNiveauEquipe || null },
kaizen: { moisEnCours: base.kaizenScoreMois ?? null, dernierCloture: base.kaizenDernierMoisCloture || null,
dernierScore: base.kaizenDernierScoreCloture ?? null, dernierMax: base.kaizenDernierScoreMax ?? null },
entretiensLancements: base.entretiensLancements || null,
},
historique: (hist || []).reverse().map(r => ({
periode: r.period_key, score: r.score,
sous: { actions: r.score_actions, effectif: r.score_effectif, absenteisme: r.score_absenteisme, positionnement: r.score_positionnement,
pedlv: r.score_pedlv, avis: r.score_avis, equipe: r.score_equipe, kaizen: r.score_kaizen, entretiens: r.score_entretiens, lancements: r.score_lancements },
})),
};
} catch (e) { console.error('score-magasin (hebdo) :', e); }

// --- Mensuel : mois en cours (aperçu, rien n'est enregistré) + 6 derniers mois calculés ---
let mensuel = null;
try {
await ensureSanteMensuelTables(env);
const moisCourant = parisTodayIso().slice(0, 7);
let enCours = null;
try {
const neutra = await santeNeutralisationsAppliquees(env, moisCourant);
const [l] = await apercuSanteMensuel(env, moisCourant, [store]);
if (l) {
const n = neutra[code] || {};
enCours = { mois: moisCourant, poids, sous: l.sous, exclusions: l.exclusions, entrees: l.entrees, neutralisations: n,
...santeScoreFinal(l.sous, l.exclusions, new Set(Object.keys(n)), poids) };
}
} catch (e) { console.error('score-magasin (mensuel en cours) :', e); }
const { results: moisCalc } = await env.DB.prepare(`SELECT mois, statut, version, poids_json FROM sante_mensuel_mois WHERE mois < ? ORDER BY mois DESC LIMIT 6`).bind(moisCourant).all();
const historique = [];
for (const m of moisCalc || []) {
const r = await env.DB.prepare(`SELECT score, couverture, sous_scores_json, exclusions_json, neutralisations_json, entrees_json FROM sante_mensuel WHERE mois = ? AND version = ? AND magasin_code = ?`).bind(m.mois, m.version, code).first();
if (!r) continue;
let entrees = {}; try { entrees = JSON.parse(r.entrees_json || '{}'); } catch (e) {}
delete entrees._figes;
let poidsMois = {}; try { poidsMois = JSON.parse(m.poids_json || '{}'); } catch (e) {}
historique.push({ mois: m.mois, statut: m.statut, score: r.score, couverture: r.couverture, poids: poidsMois,
sous: JSON.parse(r.sous_scores_json || '{}'), exclusions: JSON.parse(r.exclusions_json || '{}'),
neutralisations: JSON.parse(r.neutralisations_json || '{}'), entrees });
}
mensuel = { enCours, historique };
} catch (e) { console.error('score-magasin (mensuel) :', e); }

return new Response(JSON.stringify({ ok: true, magasin: { code: store.code, libelle: store.libelle }, poids, hebdo, mensuel }),
{ status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur score magasin : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/bilan-prefill') {
// Bilan de Passage (13/10) : écran de sélection magasin — dernière saisie dans
// chaque appli + valeurs des indicateurs connues en base, pour pré-remplir le
// bloc « Indicateurs clés ». Le récap détaillé reste servi par /store-health-detail.
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
const code = url.searchParams.get('magasin_code');
if (!code) return jsonError('Paramètre magasin_code requis', 400, corsHeaders);
const stores = await getMagasinsServerSide();
const store = stores.find(s => s.code === code);
if (!store) return jsonError('Magasin inconnu', 404, corsHeaders);
if (!voitMagasin(store, sessionAr)) return jsonError('Magasin hors de votre périmètre', 403, corsHeaders);
try {
const data = await buildBilanPrefill(env, store, url.searchParams.get('source') === 'pedlv' ? 'pedlv' : 'suivi');
return new Response(JSON.stringify({ ok: true, ...data }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur pré-remplissage bilan : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/store-health-detail') {
// Écran détail magasin du dashboard réseau — assemble des données déjà
// calculées ailleurs (score/sous-scores, PEDLV, Kaizen, équipe, RH) sans
// dupliquer leur logique. Voir /store-health pour la vue liste équivalente.
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);

const code = url.searchParams.get('magasin_code');
if (!code) return jsonError('Paramètre magasin_code requis', 400, corsHeaders);

const stores = await getMagasinsServerSide();
const store = stores.find(s => s.code === code);
if (!store) return jsonError('Magasin inconnu', 404, corsHeaders);
if (!voitMagasin(store, sessionAr)) return jsonError('Magasin hors de votre périmètre', 403, corsHeaders);

try {
// --- Score global + sous-scores (déjà calculés par buildStoreHealthResults) ---
const [base] = await buildStoreHealthResults(env, [store]);

// --- Historique du score (26 dernières semaines, total + 10 sous-scores) ---
const { results: historyRows } = await env.DB.prepare(
`SELECT period_key, score, score_actions, score_effectif, score_absenteisme, score_positionnement,
score_pedlv, score_avis, score_equipe, score_kaizen, score_entretiens, score_lancements
FROM store_health_score_history WHERE magasin_code = ? ORDER BY period_key ASC LIMIT 26`
).bind(code).all();
const history = historyRows.map(r => ({
periode: r.period_key, score: r.score,
sousScores: {
actions: r.score_actions, effectif: r.score_effectif, absenteisme: r.score_absenteisme,
positionnement: r.score_positionnement, pedlv: r.score_pedlv, avis: r.score_avis,
equipe: r.score_equipe, kaizen: r.score_kaizen, entretiens: r.score_entretiens, lancements: r.score_lancements,
},
}));

// --- Positionnement mensuel (Pedlv) + annuel (dernier bilan de passage) ---
const storeStatsMap = await getStoreStatsMap(env);
const statsRow = storeStatsMap[normalizeName(store.libelle)] || null;
// Positionnement mensuel (24/09) : valeur calculée et envoyée par PEDLV
// (projection fin de mois, identique au KPI affiché dans PEDLV). Ne plus le
// recalculer ici : store_stats.raf est un RAF PAR JOUR, pas le reste à faire
// total, et (objectif - raf) / objectif donnait un chiffre proche de 100 %.
// Les lignes antérieures à ce correctif n'ont pas la colonne -> null.
let positionnementMensuel = null;
if (statsRow && statsRow.positionnement != null) {
positionnementMensuel = Math.round(Number(statsRow.positionnement) * 10) / 10;
}

// --- Pedlv détaillé : les 8 indicateurs du score santé, avec ancienneté si rouge ---
const pedlvSummary = computePedlvSummary(statsRow);
let pedlvIndicateurs = [];
if (pedlvSummary && pedlvSummary.indicateurs) {
const currentPeriod = currentWeekMonday();
const { history: pedlvHistory, periodListe } = await getPedlvIndicateursHistory(env, currentPeriod, 6);
const magasinKey = normalizeName(store.libelle);
pedlvIndicateurs = Object.entries(pedlvSummary.indicateurs).map(([key, v]) => ({
cle: key, valeur: v.valeur, objectif: v.objectif, statut: v.statut, categorie: v.categorie,
semainesRouge: v.statut === 'rouge' ? computeIndicateurStreak(pedlvHistory, periodListe, magasinKey, key) : 0,
}));
}

// --- Kaizen : points non conformes depuis plusieurs mois ---
let kaizenPointsNonResolus = [];
try {
const moisCourant = new Date().toISOString().slice(0, 7);
const zones = await getKaizenReferentiel();
const itemsApplicables = kaizenItemsApplicables(zones, store.concept);
const auditRow = await env.DB.prepare(`SELECT items_json FROM kaizen_audits WHERE magasin_code = ? AND mois = ?`).bind(code, moisCourant).first();
const itemsStateThisMonth = auditRow ? JSON.parse(auditRow.items_json || '{}') : {};
const { history: kzHistory, moisListe } = await getKaizenItemsHistory(env, moisCourant, 6);
kaizenPointsNonResolus = computeStuckKaizenItems(itemsStateThisMonth, itemsApplicables, kzHistory, moisListe, code, 1);
} catch(e) { console.error('Erreur points Kaizen non résolus (détail magasin):', e); }

// --- Équipe : tâches et responsables (sans le "second", pas nécessaire ici) ---
let equipeTaches = [];
try {
const annee = anneeCouranteEval();
const { results: notes } = await env.DB.prepare(
`SELECT tache, note FROM notes_equipe WHERE magasin_code = ? AND annee = ?`
).bind(code, annee).all();
const { results: fiches } = await env.DB.prepare(
`SELECT tache, responsable FROM responsables_taches WHERE magasin_code = ?`
).bind(code).all();
const notesByTache = {};
notes.forEach(n => (notesByTache[n.tache] ??= []).push(n.note));
const tachesSet = new Set([...fiches.map(f => f.tache), ...notes.map(n => n.tache)]);
equipeTaches = [...tachesSet].map(tache => {
const noteList = (notesByTache[tache] || []).sort((a, b) => b - a).slice(0, 3);
const moyenne = noteList.length ? Math.round((noteList.reduce((s, n) => s + n, 0) / noteList.length) * 10) / 10 : null;
const fiche = fiches.find(f => f.tache === tache);
return { tache, responsable: fiche ? fiche.responsable : null, moyenne };
});
} catch(e) { console.error('Erreur tâches équipe (détail magasin):', e); }

// --- Manager du magasin (colonne manager de magasins.csv, plus simple et plus fiable que l'import RH) ---
const manager = store.manager || null;

// --- Checklist réseau (24/09) : état des points réseau sur les 6 derniers
// bilans du magasin qui la portent (bilans envoyés depuis la mise en place).
let checklistReseauPassages = [];
try {
const { results: ckRows } = await env.DB.prepare(
'SELECT date, ar, passage, data_json FROM bilans WHERE magasin_code = ? ORDER BY date DESC, id DESC LIMIT 20'
).bind(code).all();
for (const r of ckRows) {
let dj = {};
try { dj = JSON.parse(r.data_json || '{}'); } catch(e) {}
const liste = Array.isArray(dj.checklistReseau) ? dj.checklistReseau.filter(it => it && it.id) : [];
if (!liste.length) continue;
checklistReseauPassages.push({
date: r.date, ar: r.ar, passage: r.passage,
total: liste.length,
coches: liste.filter(it => it.coche).length,
oublis: liste.filter(it => !it.coche).map(it => it.texte || it.id),
});
if (checklistReseauPassages.length >= 6) break;
}
} catch(e) { checklistReseauPassages = []; }

// --- CA prévisionnel annuel = objectif annuel (magasins.csv, en k€) × positionnement annuel (%) ---
const caPrevisionnelAnnuel = (store.objectifAnnuel !== null && base.positionnementAnnuel !== null && base.positionnementAnnuel !== undefined)
? Math.round(store.objectifAnnuel * base.positionnementAnnuel) / 100
: null;

// --- Suivi manager (27/09) : actions / objectifs datés posés en entretien
// (table suivis_entretien, Suivi Managers v2). Tous les suivis encore ouverts,
// quelle que soit l'échéance (le bandeau de Suivi Managers ne montre que
// retard + 7 jours), plus les suivis clôturés ces 30 derniers jours pour voir
// ce qui a été fait / pas fait. Une seule requête ; table absente -> liste vide.
let suivisManager = { today: parisTodayIso(), ouverts: [], clotures: [] };
try {
const { results: svRows } = await env.DB.prepare(
`SELECT s.id, s.collaborateur_nom, s.type_entretien, s.libelle, s.echeance, s.statut,
s.created_at, s.cloture_par, s.cloture_le, e.rempli_par, e.date AS entretien_date
FROM suivis_entretien s LEFT JOIN entretiens_manager e ON e.id = s.entretien_id
WHERE s.magasin_code = ? AND (s.statut = 'ouvert' OR s.cloture_le >= datetime('now', '-30 days'))
ORDER BY s.echeance ASC, s.id ASC LIMIT 150`
).bind(code).all();
svRows.forEach(r => {
const item = {
id: r.id, collaborateur: r.collaborateur_nom || null, type: r.type_entretien, libelle: r.libelle,
echeance: r.echeance, posePar: r.rempli_par || null, poseLe: r.entretien_date || (r.created_at ? String(r.created_at).slice(0, 10) : null),
};
if (r.statut === 'ouvert') suivisManager.ouverts.push(item);
else suivisManager.clotures.push({ ...item, statut: r.statut, cloturePar: r.cloture_par || null, clotureLe: r.cloture_le ? String(r.cloture_le).slice(0, 10) : null });
});
suivisManager.clotures.sort((a, b) => String(b.clotureLe || '').localeCompare(String(a.clotureLe || '')));
} catch(e) { console.error('Suivis manager (détail magasin):', e); }

// --- Accompagnement Manager (27/09) : plan d'action de la dernière visite
// d'accompagnement du magasin (brouillon ou finalisée — la plus récente, comme
// la relance à 90 jours qui ne considère que la dernière visite).
let accompagnement = null;
try {
const acc = await env.DB.prepare(
`SELECT id, date_visite, statut, itinerant, manager, contenu_json FROM accompagnements
WHERE magasin_code = ? ORDER BY date_visite DESC, updated_at DESC LIMIT 1`
).bind(code).first();
if (acc) {
let contenu = {};
try { contenu = JSON.parse(acc.contenu_json || '{}'); } catch (e) {}
const actions = ((contenu.plan && contenu.plan.actions) || [])
.filter(a => a && String(a.action || '').trim())
.slice(0, 60)
.map(a => ({
action: String(a.action), responsable: a.responsable || null,
echeance: /^\d{4}-\d{2}-\d{2}/.test(a.echeance || '') ? String(a.echeance).slice(0, 10) : null,
statut: a.statut || 'A faire', origine: a.origine || null,
}));
accompagnement = { id: acc.id, dateVisite: acc.date_visite, statut: acc.statut, itinerant: acc.itinerant || null, manager: acc.manager || null, actions };
}
} catch(e) { console.error('Accompagnement (détail magasin):', e); }

return new Response(JSON.stringify({
ok: true,
magasin: { code: store.code, libelle: store.libelle, animateur: store.animateur, concept: store.concept },
...base,
positionnementMensuel,
objectifAnnuel: store.objectifAnnuel,
caPrevisionnelAnnuel,
history,
pedlvIndicateurs,
kaizenPointsNonResolus,
equipeTaches,
manager,
checklistReseauPassages,
suivisManager,
accompagnement,
}), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur détail magasin : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/store-advice' && request.method === 'POST') {
// Conseils d'action IA pour la fiche détail magasin du dashboard — reprend
// exactement les données déjà assemblées pour /store-health-detail (recalculées
// ici côté serveur, jamais reçues du client, pour ne jamais faire confiance à
// des données qu'on pourrait manipuler avant de les envoyer à l'IA).
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
if (!env.ANTHROPIC_API_KEY) return jsonError('Clé API Anthropic non configurée sur le Worker', 500, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const body = await request.json().catch(() => ({}));
const code = body.magasin_code;
if (!code) return jsonError('Paramètre magasin_code requis', 400, corsHeaders);

const stores = await getMagasinsServerSide();
const store = stores.find(s => s.code === code);
if (!store) return jsonError('Magasin inconnu', 404, corsHeaders);
if (!voitMagasin(store, sessionAr)) return jsonError('Magasin hors de votre périmètre', 403, corsHeaders);

try {
const [base] = await buildStoreHealthResults(env, [store]);
const storeStatsMap = await getStoreStatsMap(env);
const statsRow = storeStatsMap[normalizeName(store.libelle)] || null;
const pedlvSummary = computePedlvSummary(statsRow);
const pedlvRouges = pedlvSummary && pedlvSummary.indicateurs
? Object.entries(pedlvSummary.indicateurs).filter(([, v]) => v.statut === 'rouge').map(([k, v]) => `${k} (valeur ${v.valeur}, objectif ${v.objectif})`)
: [];

const moisCourant = new Date().toISOString().slice(0, 7);
const zones = await getKaizenReferentiel();
const itemsApplicables = kaizenItemsApplicables(zones, store.concept);
const auditRow = await env.DB.prepare(`SELECT items_json FROM kaizen_audits WHERE magasin_code = ? AND mois = ?`).bind(code, moisCourant).first();
const itemsStateThisMonth = auditRow ? JSON.parse(auditRow.items_json || '{}') : {};
const { history: kzHistory, moisListe } = await getKaizenItemsHistory(env, moisCourant, 6);
const kaizenPointsNonResolus = computeStuckKaizenItems(itemsStateThisMonth, itemsApplicables, kzHistory, moisListe, code, 1);

const actionsNonSoldees = (base.actionsNonSoldees && base.actionsNonSoldees.items || []).filter(a => a.fromPrevious);

const lignes = [
`Magasin : ${store.libelle} (${store.code}), animateur ${store.animateur || 'non renseigné'}.`,
`Score de santé global : ${base.score !== null ? base.score + '/100' : 'pas assez de données'}.`,
`Dernière visite : ${base.lastVisitDate ? base.lastVisitDate + ' (' + base.daysSinceVisit + ' jours)' : 'jamais'}.`,
`Sous-scores : ${Object.entries(base.subScores || {}).map(([k, v]) => `${k}=${v !== null ? Math.round(v) : 'N/A'}`).join(', ')}.`,
actionsNonSoldees.length ? `Actions de bilan de passage non soldées depuis plusieurs visites : ${actionsNonSoldees.map(a => a.text).join(' ; ')}.` : `Aucune action de bilan de passage en retard.`,
kaizenPointsNonResolus.length ? `Points Kaizen non conformes depuis plusieurs mois : ${kaizenPointsNonResolus.map(k => k.label + (k.zoneNom ? ' (' + k.zoneNom + ')' : '')).join(' ; ')}.` : `Pas de point Kaizen non résolu.`,
pedlvRouges.length ? `Indicateurs Pedlv actuellement dans le rouge : ${pedlvRouges.join(' ; ')}.` : `Aucun indicateur Pedlv dans le rouge.`,
`Effectif vs théorique : ${base.effectif ? base.effectif.label : 'pas de donnée'}${base.effectifRH && base.effectifRH.soutenu ? ' (sous-effectif soutenu depuis 3 mois)' : ''}.`,
base.niveauEquipe !== null && base.niveauEquipe !== undefined ? `Note équipe (évaluation équipe) : ${base.niveauEquipe}/10.` : `Pas de donnée d'évaluation équipe.`,
];

const systemPrompt = `Tu es un assistant qui aide un animateur réseau (AR) d'Optical Center à préparer sa prochaine visite dans un magasin précis. On te donne un état des lieux structuré du magasin (score de santé, actions en retard, points Kaizen non résolus, indicateurs commerciaux Pedlv en alerte, effectif, équipe). Produis une liste courte de 3 à 5 actions concrètes et priorisées à mener sur ce point de vente, en commençant par la plus urgente. Reste factuel, base-toi uniquement sur les données fournies (n'invente rien), sois direct et actionnable — pas de généralités. Format : liste à puces, une action par ligne.`;

const claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
method: 'POST',
headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
body: JSON.stringify({
model: 'claude-sonnet-5', max_tokens: 800, thinking: { type: 'disabled' },
system: systemPrompt,
messages: [{ role: 'user', content: lignes.join('\n') }],
}),
});
const claudeData = await claudeResp.json();
if (!claudeResp.ok) return jsonError('Erreur API Claude : ' + JSON.stringify(claudeData), 500, corsHeaders);
const texte = (claudeData.content || []).map(b => b.text || '').join('\n').trim();

return new Response(JSON.stringify({ ok: true, conseils: texte }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur génération conseils : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/ar-dashboard') {
// "Mon dashboard" — équivalent de la fiche magasin, mais agrégé sur tout le
// périmètre d'un animateur. Réutilise buildStoreHealthResults (comme
// /store-health) et la même logique de continuité Kaizen que
// /store-health-detail, appliquée à chaque magasin du périmètre.
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);

const arName = url.searchParams.get('ar');
if (!arName) return jsonError('Paramètre ar requis', 400, corsHeaders);
if (sessionAr !== 'ALL' && !arsVisibles(sessionAr).has(arName)) return jsonError('Périmètre hors de votre accès', 403, corsHeaders);

const allStores = await getMagasinsServerSide();
const scope = allStores.filter(s => s.animateur === arName || s.arSiege === arName);
if (!scope.length) return jsonError('Aucun magasin trouvé pour cet animateur', 404, corsHeaders);

try {
const results = await buildStoreHealthResults(env, scope);
// results est trié par ancienneté de visite (voir buildStoreHealthResults) —
// jamais dans le même ordre que scope. Tout appariement magasin par magasin
// doit passer par le code, jamais par la position dans le tableau (bug latent
// corrigé le 06/09, touchait déjà caPrevisionnelTotal avant les pondérations).
const scopeByCode = new Map(scope.map(s => [s.code, s]));

// --- Historique moyen (mêmes colonnes que /store-health-detail, moyennées sur le périmètre) ---
const codesScope = new Set(scope.map(s => s.code));
const { results: allRows } = await memoD1('histoScoresDetail', MEMO_SANTE_MS, () => env.DB.prepare(
`SELECT magasin_code, period_key, score, score_actions, score_effectif, score_absenteisme, score_positionnement,
score_pedlv, score_avis, score_equipe, score_kaizen, score_entretiens, score_lancements
FROM store_health_score_history WHERE score IS NOT NULL ORDER BY period_key ASC`
).all());
const parPeriode = {};
for (const r of allRows) {
if (!codesScope.has(r.magasin_code)) continue;
(parPeriode[r.period_key] ??= []).push(r);
}
const avgOf = (rows, key) => {
const vals = rows.map(r => r[key]).filter(v => v !== null && v !== undefined);
return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : null;
};
const history = Object.entries(parPeriode).map(([periode, rows]) => ({
periode, score: avgOf(rows, 'score'),
sousScores: {
actions: avgOf(rows, 'score_actions'), effectif: avgOf(rows, 'score_effectif'), absenteisme: avgOf(rows, 'score_absenteisme'),
positionnement: avgOf(rows, 'score_positionnement'), pedlv: avgOf(rows, 'score_pedlv'), avis: avgOf(rows, 'score_avis'),
equipe: avgOf(rows, 'score_equipe'), kaizen: avgOf(rows, 'score_kaizen'),
entretiens: avgOf(rows, 'score_entretiens'), lancements: avgOf(rows, 'score_lancements'),
},
})).sort((a, b) => a.periode.localeCompare(b.periode)).slice(-26);

// --- Agrégats simples ---
const moyenneListe = vals => { const v = vals.filter(x => x !== null && x !== undefined); return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null; };
// Moyenne pondérée : pairs = [[valeur, poids], ...]. Utilisée partout où une
// moyenne simple entre magasins de tailles très différentes serait trompeuse
// (ex. taux d'absentéisme 1 personne/4 vs 1/8 : signalé par Olivier le 06/09).
const moyennePonderee = pairs => {
const valides = pairs.filter(([v, p]) => v !== null && v !== undefined && p !== null && p !== undefined && p > 0);
const totalPoids = valides.reduce((s, [, p]) => s + p, 0);
if (!totalPoids) return null;
return Math.round((valides.reduce((s, [v, p]) => s + v * p, 0) / totalPoids) * 10) / 10;
};
const scoreMoyen = moyenneListe(results.map(r => r.score));
// Positionnement pondéré par l'objectif annuel : un magasin à 2000k€ d'objectif
// pèse plus dans la moyenne qu'un magasin à 500k€, plutôt que de compter pareil.
const positionnementAnnuelMoyen = moyennePonderee(results.map(r => [r.positionnementAnnuel, (scopeByCode.get(r.code) || {}).objectifAnnuel]));
const objectifAnnuelTotal = scope.reduce((sum, s) => sum + (s.objectifAnnuel || 0), 0);
const caPrevisionnelTotal = Math.round(results.reduce((sum, r) => {
const store = scopeByCode.get(r.code);
if (store && store.objectifAnnuel !== null && r.positionnementAnnuel !== null && r.positionnementAnnuel !== undefined) {
return sum + (store.objectifAnnuel * r.positionnementAnnuel) / 100;
}
return sum;
}, 0));
const subKeys = ['actions', 'effectif', 'absenteisme', 'positionnement', 'pedlv', 'avis', 'equipe', 'kaizen'];
const subScoresMoyens = {};
for (const k of subKeys) subScoresMoyens[k] = moyenneListe(results.map(r => r.subScores ? r.subScores[k] : null));

// --- Actions non soldées agrégées (toutes stores confondus, avec le nom du magasin) ---
const actionsAgregees = [];
for (const r of results) {
(r.actionsNonSoldees && r.actionsNonSoldees.items || []).filter(a => a.fromPrevious).forEach(a =>
actionsAgregees.push({ magasin: r.libelle, text: a.text, repriseCount: a.repriseCount })
);
}

// --- Points Kaizen non résolus agrégés (une passe par magasin du périmètre) ---
const kaizenAgreges = [];
try {
const moisCourant = new Date().toISOString().slice(0, 7);
const zones = await getKaizenReferentiel();
const { history: kzHistory, moisListe } = await getKaizenItemsHistory(env, moisCourant, 6);
for (const store of scope) {
const itemsApplicables = kaizenItemsApplicables(zones, store.concept);
const auditRow = await env.DB.prepare(`SELECT items_json FROM kaizen_audits WHERE magasin_code = ? AND mois = ?`).bind(store.code, moisCourant).first();
const itemsStateThisMonth = auditRow ? JSON.parse(auditRow.items_json || '{}') : {};
const pts = computeStuckKaizenItems(itemsStateThisMonth, itemsApplicables, kzHistory, moisListe, store.code, 1);
pts.forEach(p => kaizenAgreges.push({ magasin: store.libelle, ...p }));
}
} catch (e) { console.error('Erreur points Kaizen agrégés (dashboard AR):', e); }

// --- Pedlv agrégé : les 8 indicateurs, moyenne PONDÉRÉE par le vrai volume du
// magasin — nb_vente_opt (ligne TOTAL du fichier Cosium) côté optique,
// protheses_vendues côté audio. Les deux sont déjà envoyés par PEDLV, aucune
// estimation nécessaire (suggestion d'Olivier, 06/09).
const storeStatsMap = await getStoreStatsMap(env);
const pedlvAgregatData = {};
for (const store of scope) {
const statsRow = storeStatsMap[normalizeName(store.libelle)] || null;
const summary = computePedlvSummary(statsRow);
if (!summary || !summary.indicateurs) continue;
for (const [key, v] of Object.entries(summary.indicateurs)) {
if (!pedlvAgregatData[key]) pedlvAgregatData[key] = { valeursPonderees: [], objectifs: [], nbRouge: 0, nbTotal: 0 };
const acc = pedlvAgregatData[key];
const poids = v.categorie === 'audio' ? (statsRow && statsRow.protheses_vendues) : (statsRow && statsRow.nb_vente_opt);
if (v.valeur !== null && v.valeur !== undefined) acc.valeursPonderees.push([v.valeur, poids ?? 1]);
if (v.objectif !== null && v.objectif !== undefined) acc.objectifs.push(v.objectif);
acc.nbTotal++;
if (v.statut === 'rouge') acc.nbRouge++;
}
}
const modeListe = vals => {
const v = vals.filter(x => x !== null && x !== undefined);
if (!v.length) return null;
const compte = new Map();
for (const x of v) compte.set(x, (compte.get(x) || 0) + 1);
let meilleur = v[0], meilleurCompte = 0;
for (const [val, c] of compte) if (c > meilleurCompte) { meilleur = val; meilleurCompte = c; }
return meilleur;
};
const pedlvIndicateursAgreges = Object.entries(pedlvAgregatData).map(([cle, acc]) => ({
cle, valeurMoyenne: moyennePonderee(acc.valeursPonderees), objectifMoyen: modeListe(acc.objectifs), nbRouge: acc.nbRouge, nbTotal: acc.nbTotal,
}));

// --- Équipe agrégée : note moyenne du secteur + moyenne par tâche + tâches vacantes ---
const niveauEquipeMoyen = moyennePonderee(results.map(r => [
r.niveauEquipe !== null && r.niveauEquipe !== undefined ? Number(r.niveauEquipe) : null,
(scopeByCode.get(r.code) || {}).effTheo,
]));
let equipeTachesAgregees = [];
try {
const annee = anneeCouranteEval();
const codes = scope.map(s => s.code);
const codesJson = JSON.stringify(codes);
const { results: notes } = await env.DB.prepare(`SELECT magasin_code, tache, note FROM notes_equipe WHERE magasin_code IN (SELECT value FROM json_each(?)) AND annee = ?`).bind(codesJson, annee).all();
const { results: fiches } = await env.DB.prepare(`SELECT magasin_code, tache, responsable FROM responsables_taches WHERE magasin_code IN (SELECT value FROM json_each(?))`).bind(codesJson).all();
const notesByTache = {};
notes.forEach(n => { (notesByTache[n.tache] ??= {}); (notesByTache[n.tache][n.magasin_code] ??= []).push(n.note); });
const fichesByTache = {};
fiches.forEach(f => { (fichesByTache[f.tache] ??= {})[f.magasin_code] = f.responsable; });
const tachesSet = new Set([...notes.map(n => n.tache), ...fiches.map(f => f.tache)]);
equipeTachesAgregees = [...tachesSet].map(tache => {
const parMagasin = notesByTache[tache] || {};
const moyennesParMagasin = Object.values(parMagasin).map(noteList => {
const top3 = noteList.slice().sort((a, b) => b - a).slice(0, 3);
return top3.reduce((a, b) => a + b, 0) / top3.length;
});
const respMap = fichesByTache[tache] || {};
const magasinsVacants = scope.filter(s => !respMap[s.code]).map(s => s.libelle);
return { tache, moyenne: moyenneListe(moyennesParMagasin), nbVacant: magasinsVacants.length, nbTotal: scope.length, magasinsVacants };
});
} catch (e) { console.error('Erreur tâches équipe agrégées (dashboard AR):', e); }

// --- Effectif agrégé : magasins en sous-effectif soutenu + en sur-effectif ---
const sousEffectifSoutenu = results.filter(r => r.effectifRH && r.effectifRH.soutenu).map(r => r.libelle);
const sureffectif = results.filter(r => r.effectif && r.effectif.delta !== null && r.effectif.delta !== undefined && r.effectif.delta > 0).map(r => r.libelle);

// --- Taux d'absentéisme du secteur, VRAIMENT pondéré ---
// Piège signalé par Olivier (06/09) : moyenner les notes déjà calculées par
// magasin traite un magasin de 4 personnes comme un magasin de 20 — 1 absent
// sur 4 (25%) pèserait alors autant que 1 absent sur 20 (5%). Correction :
// on repart des jours-personnes bruts (même requête que getRhHealthSignalsMap),
// on les additionne sur tout le secteur POUR CHAQUE MOIS d'abord, puis on
// calcule un taux mensuel du secteur — la pondération se fait donc au niveau
// des personnes, pas des magasins.
let tauxAbsenteismeMoyen = null;
try {
const codesAbsScope = scope.map(s => s.code);
const codesAbsJson = JSON.stringify(codesAbsScope);
const { results: absRows } = await env.DB.prepare(`
SELECT es.mois as mois, SUM(a.jours_groupe_a * es.poids) as groupe_a_pondere, SUM(a.jours_ouvres_theoriques * es.poids) as theo_pondere
FROM rh_effectif_site_mensuel es
JOIN rh_agenda_mensuel a ON a.mois = es.mois AND a.matricule = es.matricule
WHERE es.site_reconnu = 1 AND es.code_site IN (SELECT value FROM json_each(?))
GROUP BY es.mois ORDER BY es.mois ASC
`).bind(codesAbsJson).all();
const notesMensuelles = absRows
.filter(r => r.theo_pondere > 0)
.map(r => Math.max(0, 100 - (r.groupe_a_pondere / r.theo_pondere) * 100));
if (notesMensuelles.length) {
const noteMoyenne = notesMensuelles.reduce((a, b) => a + b, 0) / notesMensuelles.length;
tauxAbsenteismeMoyen = Math.round((100 - noteMoyenne) * 10) / 10;
}
} catch (e) { console.error('Erreur taux absentéisme pondéré (dashboard AR):', e); }

return new Response(JSON.stringify({
ok: true, ar: arName, nbMagasins: scope.length,
scoreMoyen, positionnementAnnuelMoyen, objectifAnnuelTotal, caPrevisionnelTotal,
subScoresMoyens, history, results, actionsAgregees, kaizenAgreges,
pedlvIndicateursAgreges, niveauEquipeMoyen, equipeTachesAgregees, sousEffectifSoutenu, sureffectif, tauxAbsenteismeMoyen,
}), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur dashboard animateur : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/ar-advice' && request.method === 'POST') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
if (!env.ANTHROPIC_API_KEY) return jsonError('Clé API Anthropic non configurée sur le Worker', 500, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const body = await request.json().catch(() => ({}));
const arName = body.ar;
if (!arName) return jsonError('Paramètre ar requis', 400, corsHeaders);
if (sessionAr !== 'ALL' && !arsVisibles(sessionAr).has(arName)) return jsonError('Périmètre hors de votre accès', 403, corsHeaders);

const allStores = await getMagasinsServerSide();
const scope = allStores.filter(s => s.animateur === arName || s.arSiege === arName);
if (!scope.length) return jsonError('Aucun magasin trouvé pour cet animateur', 404, corsHeaders);

try {
const results = await buildStoreHealthResults(env, scope);
const moisCourant = new Date().toISOString().slice(0, 7);
const zones = await getKaizenReferentiel();
const { history: kzHistory, moisListe } = await getKaizenItemsHistory(env, moisCourant, 6);
const kaizenAgreges = [];
for (const store of scope) {
const itemsApplicables = kaizenItemsApplicables(zones, store.concept);
const auditRow = await env.DB.prepare(`SELECT items_json FROM kaizen_audits WHERE magasin_code = ? AND mois = ?`).bind(store.code, moisCourant).first();
const itemsStateThisMonth = auditRow ? JSON.parse(auditRow.items_json || '{}') : {};
computeStuckKaizenItems(itemsStateThisMonth, itemsApplicables, kzHistory, moisListe, store.code, 1)
.forEach(p => kaizenAgreges.push(`${store.libelle} : ${p.label}${p.zoneNom ? ' (' + p.zoneNom + ')' : ''} — ${p.moisConsecutifs} mois`));
}
const actionsAgregees = [];
for (const r of results) {
(r.actionsNonSoldees && r.actionsNonSoldees.items || []).filter(a => a.fromPrevious).forEach(a =>
actionsAgregees.push(`${r.libelle} : ${a.text} (${a.repriseCount + 1} visites)`)
);
}
const magasinsEnAlerte = results.filter(r => r.score !== null && r.score < HEALTH_LOW_SCORE_THRESHOLD).map(r => `${r.libelle} (score ${r.score})`);

const lignes = [
`Périmètre de l'animateur réseau ${arName} : ${scope.length} magasins.`,
magasinsEnAlerte.length ? `Magasins en alerte (score bas) : ${magasinsEnAlerte.join(' ; ')}.` : `Aucun magasin en alerte sur le score global.`,
actionsAgregees.length ? `Actions de bilan de passage non soldées depuis plusieurs visites : ${actionsAgregees.join(' ; ')}.` : `Aucune action de bilan de passage en retard sur le périmètre.`,
kaizenAgreges.length ? `Points Kaizen non conformes depuis plusieurs mois : ${kaizenAgreges.join(' ; ')}.` : `Pas de point Kaizen non résolu sur le périmètre.`,
];

const systemPrompt = `Tu es un assistant qui aide un animateur réseau (AR) d'Optical Center à prioriser sa semaine sur l'ensemble de son périmètre de magasins. On te donne un état des lieux structuré (magasins en alerte, actions en retard, points Kaizen non résolus). Produis une liste courte de 3 à 5 priorités concrètes pour la semaine, en commençant par la plus urgente, en précisant le magasin concerné pour chaque priorité. Reste factuel, base-toi uniquement sur les données fournies (n'invente rien), sois direct et actionnable.`;

const claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
method: 'POST',
headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
body: JSON.stringify({
model: 'claude-sonnet-5', max_tokens: 900, thinking: { type: 'disabled' },
system: systemPrompt,
messages: [{ role: 'user', content: lignes.join('\n') }],
}),
});
const claudeData = await claudeResp.json();
if (!claudeResp.ok) return jsonError('Erreur API Claude : ' + JSON.stringify(claudeData), 500, corsHeaders);
const texte = (claudeData.content || []).map(b => b.text || '').join('\n').trim();

return new Response(JSON.stringify({ ok: true, conseils: texte }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur génération conseils AR : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/analyze') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) {
return new Response(JSON.stringify({ error: 'Non autorisé' }), { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
if (!env.ANTHROPIC_API_KEY) {
return new Response(JSON.stringify({ error: 'Clé API Anthropic non configurée sur le Worker (secret ANTHROPIC_API_KEY manquant ou non déployé)' }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
const { mode, bilans } = await request.json();
if (!Array.isArray(bilans) || !bilans.length) {
return new Response(JSON.stringify({ error: 'Aucune donnée à analyser' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}

let systemPrompt, userContent;
if (mode === 'group') {
systemPrompt = `Tu es un assistant qui aide un animateur réseau (AR) d'Optical Center à préparer sa tournée terrain. On te donne l'historique récent de plusieurs magasins. Pour chaque magasin, produis une synthèse courte et actionnable : tendance générale, actions non résolues qui traînent, et 1 à 2 points de vigilance prioritaires. Reste factuel, base-toi uniquement sur les données fournies, sois concis (pas de blabla). Structure ta réponse par magasin avec un titre clair.`;
userContent = bilans.map((storeBilans, i) =>
`=== Magasin ${i + 1} ===\n` + storeBilans.map(resumeBilan).join('\n\n---\n\n')
).join('\n\n\n');
} else {
systemPrompt = `Tu es un assistant qui aide un animateur réseau (AR) d'Optical Center à analyser l'historique d'un magasin. On te donne les bilans de passage successifs. Identifie les tendances (amélioration/dégradation), les actions récurrentes qui ne sont jamais résolues, et les points d'alerte. Reste factuel, base-toi uniquement sur les données fournies, sois concis et actionnable.`;
userContent = bilans.map(resumeBilan).join('\n\n---\n\n');
}

const claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
method: 'POST',
headers: {
'Content-Type': 'application/json',
'x-api-key': env.ANTHROPIC_API_KEY,
'anthropic-version': '2023-06-01',
},
body: JSON.stringify({
model: 'claude-sonnet-5',
max_tokens: 1500,
thinking: { type: 'disabled' },
system: systemPrompt,
messages: [{ role: 'user', content: userContent }],
}),
});
const claudeData = await claudeResp.json();
if (!claudeResp.ok) {
return new Response(JSON.stringify({ error: claudeData }), {
status: claudeResp.status,
headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}
const analysis = (claudeData.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
await logAnalyzeCall(env, {
ar: sessionAr,
mode: mode || 'single',
nbMagasins: mode === 'group' ? bilans.length : 1,
inputTokens: claudeData.usage ? claudeData.usage.input_tokens : null,
outputTokens: claudeData.usage ? claudeData.usage.output_tokens : null,
});
return new Response(JSON.stringify({ ok: true, analysis }), {
status: 200,
headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

// ---------- Archives des rapports PEDLV (11/10) — routes ----------
// POST /pedlv-archive        : dépôt d'un rapport magasin (X-Store-Token)
// GET  /pedlv-archives       : liste (session AR : ses magasins ; ALL : tout)
// GET  /pedlv-archive-get?id : HTML du rapport, décompressé
if (url.pathname === '/pedlv-archive' && request.method === 'POST') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.ARCHIVES) return jsonError("Base d'archives non liée au Worker (binding ARCHIVES)", 503, corsHeaders);
let b; try { b = await request.json(); } catch (e) { return jsonError('JSON invalide', 400, corsHeaders); }
if (!b?.magasin || typeof b.contenu !== 'string' || !b.contenu) return jsonError('Champs magasin et contenu requis', 400, corsHeaders);
if (b.contenu.length > 1800000) return jsonError('Rapport trop volumineux pour être archivé', 413, corsHeaders);
const encodage = b.encodage === 'gzip-b64' ? 'gzip-b64' : 'html';
const aliasResolution = await getStoreStatsAliasResolution(env);
const stores = await getMagasinsServerSide();
const storesByCode = new Map(stores.map(st => [st.code, st]));
const magasinKey = resolveStoreStatsKey({ magasin: b.magasin, code_magasin: b.codeMagasin }, aliasResolution, storesByCode);
const store = stores.find(st => normalizeName(st.libelle) === magasinKey);
const code = store ? store.code : (b.codeMagasin ? String(b.codeMagasin).trim() : null);
const dateEx = b.dateExtraction ? String(b.dateExtraction).slice(0, 40) : null;
await ensureArchivesTable(env);
await env.ARCHIVES.batch([
env.ARCHIVES.prepare('DELETE FROM pedlv_rapports WHERE magasin_key = ? AND date_extraction IS ?').bind(magasinKey, dateEx),
env.ARCHIVES.prepare(
`INSERT INTO pedlv_rapports (magasin, magasin_key, code_magasin, periode, date_extraction, animateur, lang, encodage, taille_html, contenu)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
).bind(
store ? store.libelle : String(b.magasin).slice(0, 120), magasinKey, code,
b.periode ? String(b.periode).slice(0, 60) : null, dateEx,
b.animateur ? String(b.animateur).slice(0, 120) : null,
b.lang ? String(b.lang).slice(0, 5) : null,
encodage, Number.isFinite(b.tailleHtml) ? b.tailleHtml : null, b.contenu
)
]);
return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}

if (url.pathname === '/pedlv-archives' || url.pathname === '/pedlv-archive-get') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.ARCHIVES) return jsonError("L'archivage des rapports n'est pas encore activé (base d'archives non liée).", 503, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
let allowedCodes = null;
if (sessionAr !== 'ALL') {
const stores = await getMagasinsServerSide();
allowedCodes = stores.filter(s => voitMagasin(s, sessionAr)).map(s => s.code);
}
await ensureArchivesTable(env);

if (url.pathname === '/pedlv-archives') {
let query = 'SELECT id, magasin, code_magasin, periode, date_extraction, animateur, taille_html, created_at FROM pedlv_rapports WHERE 1=1';
const binds = [];
const codeFiltre = url.searchParams.get('code');
if (codeFiltre) {
if (allowedCodes && !allowedCodes.includes(codeFiltre)) return jsonError('Accès non autorisé à ce magasin', 403, corsHeaders);
query += ' AND code_magasin = ?'; binds.push(codeFiltre);
} else if (allowedCodes) {
if (!allowedCodes.length) return new Response(JSON.stringify({ ok: true, ar: sessionAr, results: [] }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
query += ' AND code_magasin IN (' + allowedCodes.map(() => '?').join(',') + ')';
binds.push(...allowedCodes);
}
query += ' ORDER BY created_at DESC, id DESC LIMIT ?';
binds.push(Math.min(parseInt(url.searchParams.get('limit') || '500'), 1000));
const { results } = await env.ARCHIVES.prepare(query).bind(...binds).all();
return new Response(JSON.stringify({ ok: true, ar: sessionAr, results: results || [] }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}

const id = parseInt(url.searchParams.get('id') || '');
if (!id) return jsonError('Paramètre id requis', 400, corsHeaders);
const row = await env.ARCHIVES.prepare('SELECT id, magasin, code_magasin, date_extraction, encodage, contenu FROM pedlv_rapports WHERE id = ?').bind(id).first();
if (!row) return jsonError('Rapport introuvable', 404, corsHeaders);
if (allowedCodes && !allowedCodes.includes(row.code_magasin)) return jsonError('Accès non autorisé à ce magasin', 403, corsHeaders);
let html;
try { html = await decoderArchivePedlv(row.encodage, row.contenu); }
catch (e) { return jsonError('Rapport archivé illisible : ' + String(e), 500, corsHeaders); }
return new Response(JSON.stringify({ ok: true, id: row.id, magasin: row.magasin, dateExtraction: row.date_extraction, html }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
// ---------- Fin archives PEDLV — routes ----------

if (url.pathname === '/store-stats') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const s = await request.json();
if (!s.magasin) return jsonError('Champ magasin requis', 400, corsHeaders);
// 15/12 : refus d'un envoi PEDLV sans code magasin ET sous le nom générique
// "Optical Center" (valeur de repli du client quand le fichier Positionnement ne
// contient aucun magasin, ex. version par collaborateur). Un tel envoi ne peut être
// rattaché à aucun magasin et écrasait l'historique hebdomadaire commun. Les envois
// sans code mais avec un vrai nom restent acceptés (rattachement par nom + alias).
if (!s.codeMagasin && String(s.magasin).trim().toLowerCase() === 'optical center') {
console.warn('store-stats refusé : magasin non identifié (nom générique, pas de code)');
return jsonError('Envoi refusé : magasin non identifié. Chargez le Positionnement mensuel du magasin dans PEDLV.', 422, corsHeaders);
}
// Statuts PEDLV recalculés avec la grille réseau (voir OBJECTIFS_RESEAU_PEDLV).
s.indicateurs = normaliserIndicateursPedlv(s.indicateurs || {});
await ensureRetentionColumns(env);
const colsStoreStats = 'magasin, code_magasin, periode, date_extraction, ca_total, ca_opt, ca_audio, panier_moyen, taux_tc, taux_sop, taux_mdc, protheses_vendues, taux_essai, objectif, raf, prios_json, taux_test_auditif, taux_vente_add_audio, taux_pack_confort, pm_pack_confort, indicateurs_json, nb_vente_opt, jours_ouvres_mois, positionnement';
const valsStoreStats = '?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?';
const bindsStoreStats = [
s.magasin, s.codeMagasin || null, s.periode || null, s.dateExtraction || null,
s.caTotal ?? null, s.caOpt ?? null, s.caAudio ?? null, s.panierMoyen ?? null,
s.tauxTc ?? null, s.tauxSop ?? null, s.tauxMdc ?? null,
s.prothesesVendues ?? null, s.tauxEssai ?? null, s.objectif ?? null, s.raf ?? null,
JSON.stringify(s.prios || []),
s.tauxTestAuditif ?? null, s.tauxVenteAddAudio ?? null,
s.tauxPackConfort ?? null, s.pmPackConfort ?? null,
JSON.stringify(s.indicateurs || {}), s.nbVenteOpt ?? null, s.joursOuvresMois ?? null,
(s.positionnement != null && isFinite(Number(s.positionnement))) ? Number(s.positionnement) : null
];
let insStoreStats;
try {
insStoreStats = await env.DB.prepare(`INSERT INTO store_stats (${colsStoreStats}, created_at) VALUES (${valsStoreStats}, datetime('now'))`).bind(...bindsStoreStats).run();
} catch (e) {
// Repli : colonne created_at absente (ne devrait pas arriver après ensureRetentionColumns).
insStoreStats = await env.DB.prepare(`INSERT INTO store_stats (${colsStoreStats}) VALUES (${valsStoreStats})`).bind(...bindsStoreStats).run();
}
// Indicateurs complémentaires (13/10, pré-remplissage Bilan de Passage) :
// PM 1ère paire, % Lukkas, PM prothèse, PM vente audio, % assurance audio (SAP).
// Écrits à part, après l'insert principal — si les colonnes manquent ou si
// l'UPDATE échoue, la ligne store_stats est déjà enregistrée, rien n'est perdu.
try {
const idStoreStats = insStoreStats && insStoreStats.meta && insStoreStats.meta.last_row_id;
const numOuNull = v => (v != null && v !== '' && isFinite(Number(v))) ? Number(v) : null;
const extra = {
pm_paire1: numOuNull(s.pmPaire1), taux_lukkas: numOuNull(s.tauxLukkas),
pm_prothese: numOuNull(s.pmProthese), pm_vente_audio: numOuNull(s.pmVenteAudio), taux_assur_audio: numOuNull(s.tauxAssurAudio),
};
const cols = Object.keys(extra).filter(k => extra[k] !== null);
if (idStoreStats && cols.length) {
await ensureStoreStatsColonnesBilan(env);
await env.DB.prepare(`UPDATE store_stats SET ${cols.map(k => k + ' = ?').join(', ')} WHERE id = ?`).bind(...cols.map(k => extra[k]), idStoreStats).run();
}
} catch (e) { console.error('store-stats : indicateurs complémentaires non enregistrés :', e); }

try {
const periodKey = currentWeekMonday();
const aliasResolution = await getStoreStatsAliasResolution(env);
const stores = await getMagasinsServerSide();
const storesByCode = new Map(stores.map(st => [st.code, st]));
const magasinKey = resolveStoreStatsKey({ magasin: s.magasin, code_magasin: s.codeMagasin }, aliasResolution, storesByCode);
const { rouge, total } = summarizePedlvIndicateurs(s.indicateurs);
await env.DB.prepare(
`INSERT INTO store_stats_history (magasin, magasin_key, period_key, ca_total, objectif, raf, panier_moyen, pedlv_rouge, pedlv_total, indicateurs_json, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(magasin_key, period_key) DO UPDATE SET
magasin = excluded.magasin, ca_total = excluded.ca_total, objectif = excluded.objectif,
raf = excluded.raf, panier_moyen = excluded.panier_moyen, pedlv_rouge = excluded.pedlv_rouge,
pedlv_total = excluded.pedlv_total, indicateurs_json = excluded.indicateurs_json, updated_at = excluded.updated_at`
).bind(
s.magasin, magasinKey, periodKey,
s.caTotal ?? null, s.objectif ?? null, s.raf ?? null, s.panierMoyen ?? null,
rouge, total, JSON.stringify(s.indicateurs || {}), new Date().toISOString()
).run();
} catch(e) { console.error('Erreur maj store_stats_history:', e); }

return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur enregistrement : ' + String(e), 500, corsHeaders);
}
}

// ---------- Indicateur RH — import mensuel (19/08) ----------

if (url.pathname === '/rh-import/effectif') {
  const storeToken = request.headers.get('X-Store-Token');
  if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
  if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
  const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
  if (sessionAr !== 'ALL') return jsonError('Réservé à Olivier', 403, corsHeaders);

  try {
    const body = await request.json();
    const mois = (body.mois || '').trim();
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (!/^\d{4}-\d{2}$/.test(mois)) return jsonError('Champ "mois" requis, format YYYY-MM', 400, corsHeaders);
    if (!rows.length) return jsonError('Aucune ligne à importer', 400, corsHeaders);

    const stores = await getMagasinsServerSide();
    const magasinsCodes = new Set(stores.map(s => s.code));

    const now = new Date().toISOString();
    const sitesNonReconnus = new Map();
    let nbSalaries = 0, nbSansSite = 0, nbHorsReseau = 0, nbImportes = 0;
    const stmts = [];

    // Quota D1 gratuit = 100 000 lignes écrites/jour : un réimport ne réécrit la
    // répartition par site que des salariés dont elle a changé (signature identique → rien).
    const rhSignatureSites = list => list
      .map(x => x.code_site + ':' + x.site_reconnu + ':' + x.poste_categorie + ':' + Number(x.poids).toFixed(6))
      .sort().join('|');
    const { results: sitesExistants } = await env.DB.prepare(
      `SELECT matricule, code_site, site_reconnu, poste_categorie, poids FROM rh_effectif_site_mensuel WHERE mois = ?`
    ).bind(mois).all();
    const sitesParMatricule = new Map();
    for (const r of sitesExistants) {
      if (!sitesParMatricule.has(r.matricule)) sitesParMatricule.set(r.matricule, []);
      sitesParMatricule.get(r.matricule).push(r);
    }

    for (const row of rows) {
      const matricule = String(row['Matricule'] ?? '').trim();
      if (!matricule) continue;
      nbSalaries++;

      const poste = String(row['Poste'] ?? '').trim();
      const posteCategorie = rhMapPosteCategorie(poste);
      const codesSitesRaw = String(row['Codes sites'] ?? '').trim();
      const nomsSitesRaw = String(row['Noms sites'] ?? '').trim();
      const codesSites = codesSitesRaw ? codesSitesRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
      const nomsSites = nomsSitesRaw ? nomsSitesRaw.split(',').map(s => s.trim()) : [];
      // Dédoublonnage APRÈS mapping : l'export RH peut répéter un site dans la même cellule
      // (ex: "163002,163002,163001" ou "137002_F0125,137002_F0125,137002" → tous "137002"),
      // ce qui violait la PK (mois, matricule, code_site).
      const sitesUniques = new Map();
      codesSites.forEach((codeRh, i) => {
        const { code, reconnu } = rhMapCodeSiteVersMagasin(codeRh, magasinsCodes);
        const codeFinal = code || codeRh;
        if (!sitesUniques.has(codeFinal)) sitesUniques.set(codeFinal, { reconnu, nom: nomsSites[i] || '' });
      });
      const nbSites = sitesUniques.size;
      if (!nbSites) nbSansSite++;

      // L'export RH couvre tout le groupe (siège, OC Mobile, Belgique, magasins
      // hors magasins.csv…). Seuls les salariés rattachés à au moins un magasin
      // du réseau sont enregistrés : toutes les lectures filtrent sur
      // site_reconnu = 1, les autres ne servaient à rien et coûtaient environ
      // 80 % du quota D1 d'écriture (01/10). Si le salarié était déjà présent
      // pour ce mois (import précédent), sa répartition est retirée.
      const dansReseau = [...sitesUniques.values()].some(x => x.reconnu);
      if (!dansReseau) {
        if (nbSites) nbHorsReseau++;
        if ((sitesParMatricule.get(matricule) || []).length) {
          stmts.push(env.DB.prepare(`DELETE FROM rh_effectif_site_mensuel WHERE mois = ? AND matricule = ?`).bind(mois, matricule));
        }
        continue;
      }
      nbImportes++;

      stmts.push(env.DB.prepare(
        `INSERT INTO rh_effectif_mensuel (mois, matricule, nom, prenom, genre, poste, poste_categorie, codes_sites, nb_sites, date_entree, date_depart, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(mois, matricule) DO UPDATE SET
           nom=excluded.nom, prenom=excluded.prenom, genre=excluded.genre, poste=excluded.poste,
           poste_categorie=excluded.poste_categorie, codes_sites=excluded.codes_sites, nb_sites=excluded.nb_sites,
           date_entree=excluded.date_entree, date_depart=excluded.date_depart, created_at=excluded.created_at
         WHERE rh_effectif_mensuel.nom IS NOT excluded.nom OR rh_effectif_mensuel.prenom IS NOT excluded.prenom
            OR rh_effectif_mensuel.genre IS NOT excluded.genre OR rh_effectif_mensuel.poste IS NOT excluded.poste
            OR rh_effectif_mensuel.poste_categorie IS NOT excluded.poste_categorie OR rh_effectif_mensuel.codes_sites IS NOT excluded.codes_sites
            OR rh_effectif_mensuel.nb_sites IS NOT excluded.nb_sites OR rh_effectif_mensuel.date_entree IS NOT excluded.date_entree
            OR rh_effectif_mensuel.date_depart IS NOT excluded.date_depart`
      ).bind(
        mois, matricule,
        String(row['Nom'] ?? '').trim() || null, String(row['Prénom'] ?? '').trim() || null,
        String(row['Genre'] ?? '').trim() || null, poste || null, posteCategorie,
        codesSitesRaw || null, nbSites,
        String(row["Date d'entrée"] ?? '').trim() || null, String(row['Date de départ'] ?? '').trim() || null,
        now
      ));

      sitesUniques.forEach(({ reconnu, nom }, codeFinal) => { if (!reconnu) sitesNonReconnus.set(codeFinal, nom); });
      const nouveauxSites = [...sitesUniques.entries()].map(([codeFinal, { reconnu }]) => ({
        code_site: codeFinal, site_reconnu: reconnu ? 1 : 0, poste_categorie: posteCategorie, poids: 1 / nbSites,
      }));
      const existants = sitesParMatricule.get(matricule) || [];
      if (rhSignatureSites(existants) === rhSignatureSites(nouveauxSites)) continue;

      // Répartition changée : on repart de zéro pour ce salarié et ce mois.
      if (existants.length) stmts.push(env.DB.prepare(`DELETE FROM rh_effectif_site_mensuel WHERE mois = ? AND matricule = ?`).bind(mois, matricule));

      sitesUniques.forEach(({ reconnu }, codeFinal) => {
        stmts.push(env.DB.prepare(
          `INSERT INTO rh_effectif_site_mensuel (mois, matricule, code_site, site_reconnu, poste_categorie, poids)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).bind(mois, matricule, codeFinal, reconnu ? 1 : 0, posteCategorie, 1 / nbSites));
      });
    }

    for (let i = 0; i < stmts.length; i += 400) {
      await env.DB.batch(stmts.slice(i, i + 400));
    }

    // 05/11/2026 : export RH unique — le fichier complet (tout le groupe) est aussi transmis à Suivi Stats,
    // qui n'a plus besoin qu'on le lui redépose. Jamais bloquant pour l'import de bilan-passage.
    let suiviStats = null;
    if (_suiviBinding && typeof _suiviBinding.deposerRh === 'function') {
      try { suiviStats = await _suiviBinding.deposerRh(mois, rows); }
      catch (e) { suiviStats = { ok: false, erreur: String(e && e.message || e) }; }
    }
    return new Response(JSON.stringify({
      ok: true, mois, nbSalaries, nbSansSite, nbHorsReseau, nbImportes, suiviStats,
      sitesNonReconnus: [...sitesNonReconnus.entries()].map(([code, nom]) => ({ code, nom })),
    }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  } catch (e) {
    return jsonError('Erreur import effectif : ' + String(e), 500, corsHeaders);
  }
}

// Mois RH déjà en base, pour qu'import.html demande confirmation avant
// d'écraser un mois existant (incident du 30/09 : septembre importé sous août).
if (url.pathname === '/rh-import/mois-existants') {
  const storeToken = request.headers.get('X-Store-Token');
  if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
  if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
  const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
  if (sessionAr !== 'ALL') return jsonError('Réservé à Olivier', 403, corsHeaders);
  try {
    const { results } = await env.DB.prepare(
      `SELECT mois, COUNT(DISTINCT matricule) AS nb FROM rh_effectif_site_mensuel WHERE site_reconnu = 1 GROUP BY mois ORDER BY mois DESC`
    ).all();
    return new Response(JSON.stringify({ ok: true, mois: results || [] }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  } catch (e) {
    return jsonError('Erreur lecture mois RH : ' + String(e), 500, corsHeaders);
  }
}

// 06/11/2026 : mois passés — agenda seul, pour l'ETP uniquement (Suivi Stats + table rh_etp_mensuel du score
// santé). N'écrit ni effectif ni absences : l'effectif d'un mois passé n'est plus exportable tel qu'il était.
if (url.pathname === '/rh-import/etp') {
  const storeToken = request.headers.get('X-Store-Token');
  if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
  const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
  if (sessionAr !== 'ALL') return jsonError('Réservé à Olivier', 403, corsHeaders);
  try {
    const body = await request.json();
    const mois = (body.mois || '').trim();
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (!/^\d{4}-\d{2}$/.test(mois)) return jsonError('Champ "mois" requis, format YYYY-MM', 400, corsHeaders);
    if (!rows.length) return jsonError('Aucune ligne à importer', 400, corsHeaders);
    if (!_suiviBinding || typeof _suiviBinding.deposerEtp !== 'function') return jsonError('Lien Suivi Stats indisponible', 500, corsHeaders);
    const coefsEtp = rhCoefficientsEtp(rows, rhJoursDansMois(mois));
    const suiviStats = await _suiviBinding.deposerEtp(mois, coefsEtp);
    await rhEcrireEtp(env, mois, coefsEtp); // pour le score santé (seul ajout dans la base : les coefficients)
    return new Response(JSON.stringify({ ok: true, mois, nbSalaries: rows.length, suiviStats }), {
      status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  } catch (e) {
    return jsonError('Erreur ETP : ' + String(e && e.message || e), 500, corsHeaders);
  }
}

if (url.pathname === '/rh-import/agenda') {
  const storeToken = request.headers.get('X-Store-Token');
  if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
  if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
  const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
  if (sessionAr !== 'ALL') return jsonError('Réservé à Olivier', 403, corsHeaders);

  try {
    const body = await request.json();
    const mois = (body.mois || '').trim();
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (!/^\d{4}-\d{2}$/.test(mois)) return jsonError('Champ "mois" requis, format YYYY-MM', 400, corsHeaders);
    if (!rows.length) return jsonError('Aucune ligne à importer', 400, corsHeaders);

    // Agenda filtré sur les salariés du réseau enregistrés par l'import
    // effectif du même mois (à envoyer AVANT l'agenda). Comparaison sans les
    // zéros de tête au cas où les deux exports ne formatent pas le matricule
    // pareil.
    const matKey = m => String(m ?? '').trim().replace(/^0+/, '');
    const { results: reseauRows } = await env.DB.prepare(
      `SELECT DISTINCT matricule FROM rh_effectif_site_mensuel WHERE mois = ? AND site_reconnu = 1`
    ).bind(mois).all();
    const matriculesReseau = new Set(reseauRows.map(r => matKey(r.matricule)));
    // 05/12/2026 : agenda d'un mois passé dont l'effectif n'a pas (ou plus) été importé : on se base sur le
    // dernier effectif connu (le mois le plus proche avant, sinon le plus récent) pour ne garder que le réseau.
    if (!matriculesReseau.size) {
      const { results: repli } = await env.DB.prepare(
        `SELECT DISTINCT matricule FROM rh_effectif_site_mensuel WHERE site_reconnu = 1 AND mois = COALESCE(
           (SELECT MAX(mois) FROM rh_effectif_site_mensuel WHERE site_reconnu = 1 AND mois <= ?),
           (SELECT MAX(mois) FROM rh_effectif_site_mensuel WHERE site_reconnu = 1))`
      ).bind(mois).all();
      for (const r of repli) matriculesReseau.add(matKey(r.matricule));
    }
    if (!matriculesReseau.size) {
      return jsonError(`Aucun salarié du réseau pour ${mois} : importer l'effectif avant l'agenda`, 400, corsHeaders);
    }

    const joursCalendaires = rhJoursDansMois(mois);
    const moisPrecedent = rhMoisPrecedent(mois);
    // 05/12/2026 : colonne absence_totale (1 = aucun jour de présence dans le mois, avec au moins un jour
    // d'absence d'un type retenu). Ajoutée à la volée, comme les autres colonnes ajoutées après coup.
    try { await env.DB.prepare('ALTER TABLE rh_agenda_mensuel ADD COLUMN absence_totale INTEGER').run(); } catch (e) { /* colonne déjà présente */ }
    const { results: prevRows } = await env.DB.prepare(
      `SELECT matricule, absence_totale FROM rh_agenda_mensuel WHERE mois = ?`
    ).bind(moisPrecedent).all();
    const absenceTotaleMoisPrecedent = new Map(prevRows.map(r => [matKey(r.matricule), r.absence_totale ? 1 : 0]));

    const now = new Date().toISOString();
    const stmts = [];
    let nbSalaries = 0, nbLongueDuree = 0, nbHorsReseau = 0, nbImportes = 0;
    const lignesReseauEa = []; // 15/12/2026 : jours par colonne conservés pour l'entretien annuel (présence des alternants, absences)

    for (const row of rows) {
      const matricule = String(row['Matricule'] ?? '').trim();
      if (!matricule) continue;
      nbSalaries++;
      if (!matriculesReseau.has(matKey(matricule))) { nbHorsReseau++; continue; }
      nbImportes++;
      lignesReseauEa.push(row);

      const joursGroupeA = rhSommeColonnes(row, RH_GROUPE_A_COLS);
      const joursGroupeB = rhSommeColonnes(row, RH_GROUPE_B_COLS);
      const maladieAtJours = rhSommeColonnes(row, RH_MALADIE_AT_COLS);
      const reposHebdo = rhNum(row['Repos hebdomadaire']);
      const feries = rhNum(row['Férié']);
      const fermeture = rhNum(row['Jour de fermeture']);
      const joursOuvresTheoriques = joursCalendaires - reposHebdo - feries - fermeture;

      // Absence totale du mois : aucun jour de présence et au moins un jour d'absence retenu. Longue durée =
      // absence totale ce mois-ci ET le mois précédent (le mois précédent doit donc avoir été importé).
      const absenceTotale = (rhNum(row['Nombre de jours de présence']) === 0 && rhSommeColonnes(row, RH_ABSENCE_TOTALE_COLS) > 0) ? 1 : 0;
      const longueDuree = (absenceTotale && absenceTotaleMoisPrecedent.get(matKey(matricule))) ? 1 : 0;
      if (longueDuree) nbLongueDuree++;

      stmts.push(env.DB.prepare(
        `INSERT INTO rh_agenda_mensuel (mois, matricule, type_contrat, jours_groupe_a, jours_groupe_b, jours_calendaires, jours_repos_hebdo, jours_feries, jours_fermeture_magasin, jours_ouvres_theoriques, maladie_at_jours, longue_duree, created_at, absence_totale)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(mois, matricule) DO UPDATE SET
           type_contrat=excluded.type_contrat, jours_groupe_a=excluded.jours_groupe_a, jours_groupe_b=excluded.jours_groupe_b,
           jours_calendaires=excluded.jours_calendaires, jours_repos_hebdo=excluded.jours_repos_hebdo, jours_feries=excluded.jours_feries,
           jours_fermeture_magasin=excluded.jours_fermeture_magasin, jours_ouvres_theoriques=excluded.jours_ouvres_theoriques,
           maladie_at_jours=excluded.maladie_at_jours, longue_duree=excluded.longue_duree, created_at=excluded.created_at, absence_totale=excluded.absence_totale
         WHERE rh_agenda_mensuel.type_contrat IS NOT excluded.type_contrat OR rh_agenda_mensuel.jours_groupe_a IS NOT excluded.jours_groupe_a
            OR rh_agenda_mensuel.jours_groupe_b IS NOT excluded.jours_groupe_b OR rh_agenda_mensuel.jours_calendaires IS NOT excluded.jours_calendaires
            OR rh_agenda_mensuel.jours_repos_hebdo IS NOT excluded.jours_repos_hebdo OR rh_agenda_mensuel.jours_feries IS NOT excluded.jours_feries
            OR rh_agenda_mensuel.jours_fermeture_magasin IS NOT excluded.jours_fermeture_magasin
            OR rh_agenda_mensuel.jours_ouvres_theoriques IS NOT excluded.jours_ouvres_theoriques
            OR rh_agenda_mensuel.maladie_at_jours IS NOT excluded.maladie_at_jours OR rh_agenda_mensuel.longue_duree IS NOT excluded.longue_duree
            OR rh_agenda_mensuel.absence_totale IS NOT excluded.absence_totale`
      ).bind(
        mois, matricule, String(row['Type contrat'] ?? '').trim() || null,
        joursGroupeA, joursGroupeB, joursCalendaires, reposHebdo, feries, fermeture, joursOuvresTheoriques,
        maladieAtJours, longueDuree, now, absenceTotale
      ));
    }

    // Garde-fou : un effectif réseau présent mais aucun matricule de l'agenda
    // retrouvé = formats de matricule incompatibles, on n'écrit rien.
    if (!nbImportes) {
      return jsonError(`Aucun matricule de l'agenda ne correspond à l'effectif ${mois} (format de matricule différent ?)`, 400, corsHeaders);
    }

    for (let i = 0; i < stmts.length; i += 400) {
      await env.DB.batch(stmts.slice(i, i + 400));
    }

    // 15/12/2026 : jours d'agenda par colonne et par mois pour l'entretien annuel. Jamais bloquant.
    let eaAgenda = null;
    try { eaAgenda = await enregistrerAgendaJours(env.DB, mois, joursCalendaires, lignesReseauEa); } catch (e) { console.error('Agenda entretien annuel :', e); eaAgenda = { erreur: String(e && e.message || e) }; }

    // 06/11/2026 : effectif réel en équivalent temps plein pour Suivi Stats (règle validée par Olivier).
    // Coefficient par salarié = 1 − (journées école + repos temps partiel + temps partiel thérapeutique)
    // ÷ (jours du mois × 5/7), borné à [0 ; 1]. Seul le coefficient est transmis (jamais le motif),
    // pour tous les salariés du fichier ; Suivi Stats fait la moyenne des mois depuis janvier.
    // Jamais bloquant pour l'import de bilan-passage.
    let suiviStats = null;
    if (_suiviBinding && typeof _suiviBinding.deposerEtp === 'function') {
      try {
        suiviStats = await _suiviBinding.deposerEtp(mois, rhCoefficientsEtp(rows, joursCalendaires));
      } catch (e) { suiviStats = { ok: false, erreur: String(e && e.message || e) }; }
    }
    try { await rhEcrireEtp(env, mois, rhCoefficientsEtp(rows, joursCalendaires)); } catch (e) { console.error('ETP score santé :', e); }

    return new Response(JSON.stringify({ ok: true, mois, nbSalaries, nbLongueDuree, nbHorsReseau, nbImportes, suiviStats, entretienAnnuel: eaAgenda }), {
      status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  } catch (e) {
    return jsonError('Erreur import agenda : ' + String(e), 500, corsHeaders);
  }
}

// Route de lecture — effectif réel par magasin (dernier mois chargé), pour
// pré-remplir Bilan de Passage et Pour être dans le vert (phase 3, 20/08).
// 06/11/2026 : Pour être dans le vert — temps de travail des collaborateurs pré-rempli avec le coefficient ETP
// du dernier agenda validés importé. Poste enregistré obligatoire (PIN magasin, animateur ou AR) ; seuls les
// salariés rattachés aux magasins du demandeur sont renvoyés ; coefficient seul, jamais le motif.
if (url.pathname === '/rh-taux-collab') {
  const j = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  if (request.headers.get('X-Store-Token') !== STORE_SECRET) return j({ ok: false, error: 'Non autorisé' }, 401);
  try {
    const mag = await verifyMagasinSession(env, request.headers.get('X-Magasin-Session'));
    const ar = mag ? null : ((await verifyAnimateurSession(request.headers.get('X-Animateur-Session'))) || (await verifyArSession(request.headers.get('X-AR-Session'))));
    if (!mag && !ar) return j({ ok: false, error: 'Poste non enregistré' }, 401);
    const mats = [...new Set(String(url.searchParams.get('matricules') || '').split(',').map(m => m.trim().replace(/\.0+$/, '').replace(/^0+(?=\d)/, '')).filter(Boolean))].slice(0, 200);
    if (!mats.length) return j({ ok: true, mois: null, taux: {} });
    await ensureRhEtp(env);
    const dern = await env.DB.prepare('SELECT MAX(mois) AS mois FROM rh_etp_mensuel').first();
    const mois = dern && dern.mois;
    if (!mois) return j({ ok: true, mois: null, taux: {} });
    // Magasins autorisés
    let codes = null; // null = tous (Olivier)
    if (mag) codes = new Set([String(mag)]);
    else if (ar !== 'ALL') codes = new Set((await getMagasinsServerSide()).filter(x => voitMagasin(x, ar)).map(x => String(x.code)));
    const derEff = await env.DB.prepare('SELECT MAX(mois) AS mois FROM rh_effectif_site_mensuel').first();
    const ph = mats.map(() => '?').join(',');
    const { results } = await env.DB.prepare(
      `SELECT ltrim(es.matricule, '0') AS m, es.code_site AS code, e.coef AS coef
       FROM rh_effectif_site_mensuel es JOIN rh_etp_mensuel e ON e.matricule = ltrim(es.matricule, '0') AND e.mois = ?
       WHERE es.mois = ? AND ltrim(es.matricule, '0') IN (${ph})`
    ).bind(mois, derEff && derEff.mois, ...mats).all();
    const taux = {};
    for (const r of results || []) if (!codes || codes.has(String(r.code))) taux[r.m] = r.coef;
    return j({ ok: true, mois, taux });
  } catch (e) { return j({ ok: false, error: String(e && e.message || e) }, 500); }
}

if (url.pathname === '/rh-effectif') {
  const storeToken = request.headers.get('X-Store-Token');
  if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
  if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

  try {
    const magasinCode = url.searchParams.get('magasin_code');
    // Pour être dans le vert n'a pas de code magasin fiable (son "Code Magasin"
    // vient d'un système de caisse distinct, jamais garanti aligné sur
    // magasins.csv) — seulement des libellés. `noms` permet de résoudre
    // côté serveur par nom, avec la même logique normalizeName() + table
    // d'alias déjà utilisée et validée pour store_stats, plutôt que de
    // dupliquer une correspondance approximative côté client.
    const nomsRaw = url.searchParams.get('noms');
    // Le mois le plus récent est désormais calculé PAR MAGASIN quand un code
    // magasin précis est demandé (Bilan de Passage) — sinon un magasin dont
    // l'import RH accuse un mois de retard par rapport au reste du réseau
    // perdait silencieusement son pré-remplissage dès qu'un autre magasin
    // avançait au mois suivant (même bug racine que /rh-collaborateurs,
    // découvert le 17/09 sur Fresnes). En mode réseau (noms, PEDLV), le
    // comportement reste global pour l'instant — non concerné par ce bug.
    const row = magasinCode
      ? await env.DB.prepare(
          `SELECT MAX(mois) as mois FROM rh_effectif_site_mensuel WHERE code_site = ? AND site_reconnu = 1`
        ).bind(magasinCode).first()
      : await env.DB.prepare(`SELECT MAX(mois) as mois FROM rh_effectif_site_mensuel`).first();
    const dernierMois = row && row.mois;
    if (!dernierMois) {
      return new Response(JSON.stringify({ ok: true, mois: null, magasins: {} }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
    }

    await ensureRhEtp(env);
    let query = `SELECT es.code_site AS code_site, es.poste_categorie AS poste_categorie, SUM(es.poids * ${RH_COEF_ETP_SQL}) as total
                 FROM rh_effectif_site_mensuel es
                 WHERE es.mois = ? AND es.site_reconnu = 1 AND es.poste_categorie IS NOT NULL`;
    const binds = [dernierMois];
    if (magasinCode) { query += ' AND es.code_site = ?'; binds.push(magasinCode); }
    query += ' GROUP BY es.code_site, es.poste_categorie';

    const { results } = await env.DB.prepare(query).bind(...binds).all();
    const magasins = {};
    for (const r of results) {
      if (!magasins[r.code_site]) magasins[r.code_site] = { eff_opt: 0, eff_audio: 0 };
      const val = Math.round(r.total * 10) / 10;
      if (r.poste_categorie === 'opticien') magasins[r.code_site].eff_opt = val;
      if (r.poste_categorie === 'audio') magasins[r.code_site].eff_audio = val;
    }

    // 08/10 : absences longue durée du magasin (hors manager) — pré-remplit la
    // case du bilan de passage, déduite ensuite des entretiens attendus.
    if (magasinCode) {
      try {
        const { results: ldRows } = await env.DB.prepare(
          `SELECT es.code_site, es.matricule, em.poste, em.prenom, em.nom, a.longue_duree
           FROM rh_effectif_site_mensuel es
           JOIN rh_effectif_mensuel em ON em.mois = es.mois AND em.matricule = es.matricule
           LEFT JOIN rh_agenda_mensuel a ON a.mois = es.mois AND a.matricule = es.matricule
           WHERE es.mois = ? AND es.site_reconnu = 1 AND es.code_site = ?`
        ).bind(dernierMois, magasinCode).all();
        const elig = rhEligiblesParMagasin(ldRows, await getMagasinsServerSide())[magasinCode];
        if (elig) (magasins[magasinCode] ??= { eff_opt: 0, eff_audio: 0 }).abs_ld = elig.ldRh;
      } catch (e) { console.error('Absences longue durée (rh-effectif) :', e); }
    }

    if (nomsRaw) {
      const stores = await getMagasinsServerSide();
      const aliasResolution = await getStoreStatsAliasResolution(env);
      const noms = nomsRaw.split(',').map(s => s.trim()).filter(Boolean);
      const parNom = {};
      for (const nom of noms) {
        const rawKey = normalizeName(nom);
        const key = aliasResolution[rawKey] || rawKey;
        const store = stores.find(s => normalizeName(s.libelle) === key);
        if (store && magasins[store.code]) parNom[nom] = magasins[store.code];
      }
      return new Response(JSON.stringify({ ok: true, mois: dernierMois, magasins: parNom }), {
        status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
      });
    }

    return new Response(JSON.stringify({ ok: true, mois: dernierMois, magasins }), {
      status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  } catch (e) {
    return jsonError('Erreur lecture effectif : ' + String(e), 500, corsHeaders);
  }
}

// ---------- Fin indicateur RH ----------

// ---------- Suivi Managers (16/09) ----------
// Trames d'entretien manager (Écoute&FB, Pilotage Audio, Pilotage Optique) +
// lancements de journée. Même principe que store-observation : écriture
// publique protégée par X-Store-Token, résolution animateur/magasin côté
// serveur depuis magasins.csv (jamais fait confiance au client), mail au
// magasin à l'envoi. Historique réservé aux AR + Olivier via /ar-login.
if (url.pathname === '/entretien-manager') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const body = await request.json();
const { type, magasinCode, collaborateurMatricule, collaborateurNom, remplipar, date, data, pdfBase64, pdfFilename, suivis, reprises } = body;
if (!TYPES_ENTRETIEN_VALIDES.includes(type)) return jsonError('Type invalide', 400, corsHeaders);
if (!remplipar || !date) return jsonError('Champs manquants', 400, corsHeaders);

const stores = await getMagasinsServerSide();
const magasin = stores.find(s => String(s.code) === String(magasinCode)) || null;
const animateur = magasin ? magasin.animateur : null;

// 09/10 (anti-doublons) : même magasin + même date + même type + même
// collaborateur déjà enregistré → on ne crée rien (ni ligne, ni suivis, ni
// mail) et on renvoie l'existant. Même clé que le repérage « doublon
// probable » de l'Historique. Sans collaborateur, pas de contrôle.
const cleCollab = String(collaborateurMatricule || collaborateurNom || '').trim();
if (cleCollab) {
const existant = await env.DB.prepare(
`SELECT id FROM entretiens_manager WHERE CAST(COALESCE(magasin_code, '') AS TEXT) = ? AND date = ? AND type = ?
AND COALESCE(NULLIF(collaborateur_matricule, ''), collaborateur_nom, '') = ? LIMIT 1`
).bind(String(magasinCode || ''), date, type, cleCollab).first();
if (existant) return new Response(JSON.stringify({ ok: true, id: existant.id, deja: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}

const insert = await env.DB.prepare(
`INSERT INTO entretiens_manager
(type, magasin_code, magasin_libelle, animateur, collaborateur_matricule, collaborateur_nom, rempli_par, date, data_json)
VALUES (?,?,?,?,?,?,?,?,?)`
).bind(
type, magasinCode || null, magasin ? magasin.libelle : null, animateur,
collaborateurMatricule || null, collaborateurNom || null, remplipar, date, JSON.stringify(data || {})
).run();
const entretienId = insert && insert.meta ? insert.meta.last_row_id : null;

// Suivis datés + reprise des suivis précédents (26/09). Jamais bloquant :
// l'entretien est déjà enregistré, un souci ici (table suivis_entretien pas
// encore créée…) ne doit pas faire échouer l'envoi du mail.
try {
const propres = sanitizeSuivis(suivis);
if (propres.length && magasinCode) {
const stmt = env.DB.prepare(
`INSERT INTO suivis_entretien
(entretien_id, magasin_code, magasin_libelle, animateur, collaborateur_matricule, collaborateur_nom, type_entretien, libelle, echeance)
VALUES (?,?,?,?,?,?,?,?,?)`
);
await env.DB.batch(propres.map(x => stmt.bind(
entretienId, String(magasinCode), magasin ? magasin.libelle : null, animateur,
collaborateurMatricule || null, collaborateurNom || null, type, x.libelle, x.echeance
)));
}
await cloturerSuivis(env, magasinCode, reprises, remplipar, 'entretien', entretienId);
} catch (e) { console.error('Suivis entretien non enregistrés:', e); }

if (magasin && magasin.email) {
const libelleType = libelleEntretien(type, data);
const subject = `Entretien manager — ${libelleType} — ${magasin.libelle} — ${formatDateFr(date)}`;
const bodyHtml = buildEntretienManagerEmailHtml({ libelleType, magasin, remplipar, date, data, collaborateurNom, hasPdf: !!pdfBase64 });
try {
if (pdfBase64) {
await zimbraSendMailWithAttachment(env, { to: magasin.email, subject, bodyHtml, pdfBase64, filename: pdfFilename });
} else {
await zimbraSendMail(env, { to: magasin.email, subject, bodyHtml });
}
} catch (e) { console.error('Échec envoi mail entretien manager:', e); }
}

return new Response(JSON.stringify({ ok: true, id: entretienId }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur enregistrement entretien : ' + String(e), 500, corsHeaders);
}
}

// Bandeau « À suivre » (26/09) — suivis ouverts d'un magasin : en retard ou
// arrivant à échéance dans les 7 prochains jours.
if (url.pathname === '/suivis-magasin') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const magasinCode = url.searchParams.get('magasin_code');
if (!magasinCode) return jsonError('magasin_code manquant', 400, corsHeaders);
try {
const today = parisTodayIso();
const limite = addDaysIso(today, 7);
const { results } = await env.DB.prepare(
`SELECT id, collaborateur_matricule, collaborateur_nom, type_entretien, libelle, echeance
FROM suivis_entretien WHERE magasin_code = ? AND statut = 'ouvert' AND echeance <= ?
ORDER BY echeance ASC, id ASC LIMIT 100`
).bind(String(magasinCode), limite).all();
return new Response(JSON.stringify({ ok: true, today, suivis: results }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
// Table pas encore créée : bandeau vide plutôt qu'une erreur à l'écran.
return new Response(JSON.stringify({ ok: true, today: parisTodayIso(), suivis: [], warning: String(e) }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
}

// Reprise au prochain entretien (26/09) — tous les suivis encore ouverts d'un
// collaborateur pour un même type d'entretien (toutes échéances confondues).
if (url.pathname === '/suivis-collaborateur') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const magasinCode = url.searchParams.get('magasin_code');
const matricule = url.searchParams.get('matricule');
const type = url.searchParams.get('type');
if (!magasinCode || !matricule || !type) return jsonError('Paramètres manquants', 400, corsHeaders);
try {
const { results } = await env.DB.prepare(
`SELECT id, libelle, echeance, created_at FROM suivis_entretien
WHERE magasin_code = ? AND collaborateur_matricule = ? AND type_entretien = ? AND statut = 'ouvert'
ORDER BY echeance ASC, id ASC LIMIT 50`
).bind(String(magasinCode), String(matricule), String(type)).all();
return new Response(JSON.stringify({ ok: true, suivis: results }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return new Response(JSON.stringify({ ok: true, suivis: [], warning: String(e) }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
}

// Bouton « Fait » du bandeau (26/09) — horodaté et signé du prénom saisi.
if (url.pathname === '/suivi-cloture') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const { id, magasinCode, par } = await request.json();
if (!id || !magasinCode || !par) return jsonError('Champs manquants', 400, corsHeaders);
await cloturerSuivis(env, magasinCode, [{ id, statut: 'fait' }], String(par).slice(0, 80), 'bandeau', null);
return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur clôture suivi : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/lancement-journee') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const body = await request.json();
const { magasinCode, remplipar, posteRemplipar, date, presents, objectifs, noteLibre, mensuel, pdfBase64, pdfFilename } = body;
if (!remplipar || !posteRemplipar || !date) return jsonError('Champs manquants', 400, corsHeaders);

const stores = await getMagasinsServerSide();
const magasin = stores.find(s => String(s.code) === String(magasinCode)) || null;
const animateur = magasin ? magasin.animateur : null;

// 09/10 (anti-doublons) : un seul lancement par magasin et par jour.
// 14/10 : un lancement créé par une réunion mensuelle ne bloque pas un vrai
// lancement le même jour (le score compte les jours, pas les saisies).
let existantL;
try {
existantL = await env.DB.prepare(
`SELECT id FROM lancements_journee WHERE CAST(COALESCE(magasin_code, '') AS TEXT) = ? AND date = ? AND reunion_id IS NULL LIMIT 1`
).bind(String(magasinCode || ''), date).first();
} catch (e) {
existantL = await env.DB.prepare(
`SELECT id FROM lancements_journee WHERE CAST(COALESCE(magasin_code, '') AS TEXT) = ? AND date = ? LIMIT 1`
).bind(String(magasinCode || ''), date).first();
}
if (existantL) return new Response(JSON.stringify({ ok: true, id: existantL.id, deja: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });

await env.DB.prepare(
`INSERT INTO lancements_journee
(magasin_code, magasin_libelle, animateur, rempli_par, poste_rempli_par, date, presents_json, objectifs, note_libre, mensuel_json)
VALUES (?,?,?,?,?,?,?,?,?,?)`
).bind(
magasinCode || null, magasin ? magasin.libelle : null, animateur,
remplipar, posteRemplipar, date, JSON.stringify(presents || []), objectifs || '', noteLibre || '', JSON.stringify(mensuel || {})
).run();

if (magasin && magasin.email) {
const subject = `Lancement de journée — ${magasin.libelle} — ${formatDateFr(date)}`;
const mensuelLabels = { ca: 'CA', positionnement: 'Positionnement mensuel', caAudio: 'CA audio', nbVenteOpt: 'Nb de vente optique', nbProthese: 'Nb de prothèses' };
const mensuelLine = mensuel ? Object.entries(mensuelLabels).filter(([k]) => mensuel[k]).map(([k, label]) => `${label} : ${escapeHtml(String(mensuel[k]))}`).join(' — ') : '';
const bodyHtml = pdfBase64
  ? `<div style="font-family:Arial,sans-serif;"><h2 style="color:#CC1719;">Lancement de journée</h2><p><b>Magasin :</b> ${escapeHtml(magasin.libelle)}</p><p><b>Réalisé par :</b> ${escapeHtml(remplipar)} (${escapeHtml(posteRemplipar)}) — <b>Date :</b> ${escapeHtml(formatDateFr(date))}</p><p>Le compte-rendu complet est joint à ce mail au format PDF.</p></div>`
  : `<div style="font-family:Arial,sans-serif;"><h2 style="color:#CC1719;">Lancement de journée</h2><p><b>Magasin :</b> ${escapeHtml(magasin.libelle)}</p><p><b>Réalisé par :</b> ${escapeHtml(remplipar)} (${escapeHtml(posteRemplipar)}) — <b>Date :</b> ${escapeHtml(formatDateFr(date))}</p>${mensuelLine ? `<p><b>Données du mois :</b> ${mensuelLine}</p>` : ''}<p><b>Présents :</b> ${escapeHtml((presents || []).join(', '))}</p><p><b>Objectifs du jour :</b><br>${escapeHtml(objectifs || '').replace(/\n/g, '<br>')}</p><p><b>Note libre :</b><br>${escapeHtml(noteLibre || '').replace(/\n/g, '<br>')}</p></div>`;
try {
if (pdfBase64) {
await zimbraSendMailWithAttachment(env, { to: magasin.email, subject, bodyHtml, pdfBase64, filename: pdfFilename });
} else {
await zimbraSendMail(env, { to: magasin.email, subject, bodyHtml });
}
} catch (e) { console.error('Échec envoi mail lancement journée:', e); }
}

return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur enregistrement lancement : ' + String(e), 500, corsHeaders);
}
}

// ---------- Brouillons serveur Suivi Managers (14/10) ----------
// Liste (en-têtes seulement, jamais le contenu), lecture, enregistrement
// (création ou mise à jour), suppression. Toujours bornés au magasin.
if (url.pathname === '/brouillons' || url.pathname === '/brouillon-get' || url.pathname === '/brouillon-save' || url.pathname === '/brouillon-supprimer') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const jsonOk = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
try {
await ensureReunionTables(env);
if (url.pathname === '/brouillons') {
const code = url.searchParams.get('magasin_code');
if (!code) return jsonError('magasin_code manquant', 400, corsHeaders);
const { results } = await env.DB.prepare(
`SELECT id, ecran, libelle, cree_par, updated_at FROM brouillons_suivi WHERE magasin_code = ? AND updated_at >= datetime('now', ?) ORDER BY updated_at DESC LIMIT 50`
).bind(String(code), `-${BROUILLON_PURGE_JOURS} days`).all();
return jsonOk({ ok: true, brouillons: results || [] });
}
if (url.pathname === '/brouillon-get') {
const id = Number(url.searchParams.get('id'));
const code = url.searchParams.get('magasin_code');
if (!Number.isInteger(id) || !code) return jsonError('Paramètres manquants', 400, corsHeaders);
const row = await env.DB.prepare(`SELECT id, ecran, libelle, cree_par, json, updated_at FROM brouillons_suivi WHERE id = ? AND magasin_code = ?`).bind(id, String(code)).first();
if (!row) return jsonError('Brouillon introuvable (déjà envoyé ou supprimé)', 404, corsHeaders);
return jsonOk({ ok: true, brouillon: { id: row.id, ecran: row.ecran, libelle: row.libelle, creePar: row.cree_par, updatedAt: row.updated_at, data: JSON.parse(row.json || '{}') } });
}
const body = await request.json().catch(() => null);
if (!body || !body.magasinCode) return jsonError('magasinCode manquant', 400, corsHeaders);
const code = String(body.magasinCode);
if (url.pathname === '/brouillon-supprimer') {
const id = Number(body.id);
if (!Number.isInteger(id)) return jsonError('id manquant', 400, corsHeaders);
await env.DB.prepare(`DELETE FROM brouillons_suivi WHERE id = ? AND magasin_code = ?`).bind(id, code).run();
return jsonOk({ ok: true });
}
// /brouillon-save
const ecran = txt(body.ecran, 40);
if (!/^screen-[a-z-]+$/.test(ecran)) return jsonError('Écran invalide', 400, corsHeaders);
const json = JSON.stringify(body.data || {});
if (json.length > 300000) return jsonError('Brouillon trop volumineux', 413, corsHeaders);
const libelle = txt(body.libelle, 200), creePar = txt(body.creePar, 80);
const id = Number(body.id);
if (Number.isInteger(id) && id > 0) {
const r = await env.DB.prepare(`UPDATE brouillons_suivi SET ecran = ?, libelle = ?, cree_par = COALESCE(NULLIF(?, ''), cree_par), json = ?, updated_at = datetime('now') WHERE id = ? AND magasin_code = ?`)
.bind(ecran, libelle, creePar, json, id, code).run();
if (r && r.meta && r.meta.changes) return jsonOk({ ok: true, id });
}
const ins = await env.DB.prepare(`INSERT INTO brouillons_suivi (magasin_code, ecran, libelle, cree_par, json) VALUES (?, ?, ?, ?, ?)`).bind(code, ecran, libelle, creePar, json).run();
return jsonOk({ ok: true, id: ins && ins.meta ? ins.meta.last_row_id : null });
} catch (e) {
return jsonError('Erreur brouillon : ' + String(e), 500, corsHeaders);
}
}

// ---------- Sujets imposés pour la réunion mensuelle (14/10) ----------
// Côté magasin (jeton magasin) : sujets du mois à traiter. Côté AR / Olivier
// (session AR) : liste, création, suppression. Olivier crée des sujets réseau,
// un AR des sujets pour ses magasins.
if (url.pathname === '/reunion-sujets') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
await ensureReunionTables(env);
const code = url.searchParams.get('magasin_code');
const mois = url.searchParams.get('mois') || parisTodayIso().slice(0, 7);
if (!code || !/^\d{4}-\d{2}$/.test(mois)) return jsonError('Paramètres invalides', 400, corsHeaders);
const stores = await getMagasinsServerSide();
const magasin = stores.find(s => String(s.code) === String(code));
if (!magasin) return jsonError('Magasin inconnu', 404, corsHeaders);
const sujets = await sujetsImposesMagasin(env, magasin, mois);
return new Response(JSON.stringify({ ok: true, mois, sujets }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur sujets imposés : ' + String(e), 500, corsHeaders);
}
}
if (url.pathname === '/reunion-sujets-admin' || url.pathname === '/reunion-sujet-save' || url.pathname === '/reunion-sujet-supprimer') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
const jsonOk = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
try {
await ensureReunionTables(env);
if (url.pathname === '/reunion-sujets-admin') {
const depuis = parisTodayIso().slice(0, 7);
const sql = sessionAr === 'ALL'
? `SELECT s.*, (SELECT COUNT(*) FROM reunion_sujets_traites t WHERE t.sujet_id = s.id) AS nb_traites FROM reunion_sujets s WHERE s.mois >= ? ORDER BY s.mois, s.portee DESC, s.id`
: `SELECT s.*, (SELECT COUNT(*) FROM reunion_sujets_traites t WHERE t.sujet_id = s.id) AS nb_traites FROM reunion_sujets s WHERE s.mois >= ? AND (s.portee = 'reseau' OR s.ar = ?) ORDER BY s.mois, s.portee DESC, s.id`;
const stmt = env.DB.prepare(sql);
const { results } = await (sessionAr === 'ALL' ? stmt.bind(depuis) : stmt.bind(depuis, sessionAr)).all();
const stores = await getMagasinsServerSide();
const nbMagasinsAr = {};
stores.forEach(s => { nbMagasinsAr[s.animateur] = (nbMagasinsAr[s.animateur] || 0) + 1; });
const sujets = (results || []).map(s => ({ ...s, nb_magasins: s.portee === 'reseau' ? stores.length : (nbMagasinsAr[s.ar] || 0), modifiable: sessionAr === 'ALL' || (s.portee === 'ar' && s.ar === sessionAr) }));
return jsonOk({ ok: true, ar: sessionAr, estOlivier: sessionAr === 'ALL', sujets });
}
const body = await request.json().catch(() => null);
if (!body) return jsonError('Corps invalide', 400, corsHeaders);
if (url.pathname === '/reunion-sujet-supprimer') {
const id = Number(body.id);
if (!Number.isInteger(id)) return jsonError('id manquant', 400, corsHeaders);
const s = await env.DB.prepare(`SELECT * FROM reunion_sujets WHERE id = ?`).bind(id).first();
if (!s) return jsonError('Sujet introuvable', 404, corsHeaders);
if (!(sessionAr === 'ALL' || (s.portee === 'ar' && s.ar === sessionAr))) return jsonError('Ce sujet ne t\'appartient pas', 403, corsHeaders);
await env.DB.prepare(`DELETE FROM reunion_sujets WHERE id = ?`).bind(id).run();
return jsonOk({ ok: true });
}
// /reunion-sujet-save
const mois = txt(body.mois, 7), titre = txt(body.titre, 200), detail = txt(body.detail, 3000);
if (!/^\d{4}-\d{2}$/.test(mois) || !titre) return jsonError('Mois et titre obligatoires', 400, corsHeaders);
const portee = sessionAr === 'ALL' ? 'reseau' : 'ar';
const id = Number(body.id);
if (Number.isInteger(id) && id > 0) {
const s = await env.DB.prepare(`SELECT * FROM reunion_sujets WHERE id = ?`).bind(id).first();
if (!s) return jsonError('Sujet introuvable', 404, corsHeaders);
if (!(sessionAr === 'ALL' || (s.portee === 'ar' && s.ar === sessionAr))) return jsonError('Ce sujet ne t\'appartient pas', 403, corsHeaders);
await env.DB.prepare(`UPDATE reunion_sujets SET mois = ?, titre = ?, detail = ? WHERE id = ?`).bind(mois, titre, detail, id).run();
return jsonOk({ ok: true, id });
}
const ins = await env.DB.prepare(`INSERT INTO reunion_sujets (portee, ar, mois, titre, detail, cree_par) VALUES (?, ?, ?, ?, ?, ?)`)
.bind(portee, portee === 'ar' ? sessionAr : null, mois, titre, detail, sessionAr).run();
return jsonOk({ ok: true, id: ins && ins.meta ? ins.meta.last_row_id : null });
} catch (e) {
return jsonError('Erreur sujets imposés : ' + String(e), 500, corsHeaders);
}
}

// ---------- Validation d'une réunion mensuelle (14/10) ----------
if (url.pathname === '/reunion-mensuelle') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
await ensureReunionTables(env);
const b = await request.json();
const stores = await getMagasinsServerSide();
const magasin = stores.find(s => String(s.code) === String(b.magasinCode)) || null;
if (!magasin) return jsonError('Magasin inconnu', 400, corsHeaders);
const typeReunion = TYPES_REUNION[b.typeReunion] ? b.typeReunion : null;
const remplipar = txt(b.remplipar, 80), poste = txt(b.poste, 80), date = txt(b.date, 10);
if (!typeReunion || !remplipar || !isoDateOk(date)) return jsonError('Type, prénom et date obligatoires', 400, corsHeaders);
const sousType = typeReunion === 'debrief' && SOUS_TYPES_DEBRIEF[b.sousType] ? b.sousType : null;
const intitule = txt(b.intitule, 150);
const presents = (Array.isArray(b.presents) ? b.presents : []).slice(0, 60).map(p => ({ nom: txt(p && p.nom, 100), fonction: txt(p && p.fonction, 80), signature: typeof (p && p.signature) === 'string' && p.signature.startsWith('data:image/') && p.signature.length < 60000 ? p.signature : null })).filter(p => p.nom);
const absents = (Array.isArray(b.absents) ? b.absents : []).slice(0, 60).map(n => txt(n, 100)).filter(Boolean);
if (!presents.length) return jsonError('Aucun présent', 400, corsHeaders);
if (presents.some(p => !p.signature)) return jsonError('Chaque présent doit signer (ou être décoché)', 400, corsHeaders);
const points = (Array.isArray(b.points) ? b.points : []).slice(0, 40).map(p => ({
sujetId: Number.isInteger(Number(p && p.sujetId)) && Number(p.sujetId) > 0 ? Number(p.sujetId) : null,
portee: ['reseau', 'ar'].includes(p && p.portee) ? p.portee : null,
titre: txt(p && p.titre, 200), detail: txt(p && p.detail, 3000), miseEnPlace: txt(p && p.miseEnPlace, 3000),
objectif: txt(p && p.objectif, 500), echeance: isoDateOk(p && p.echeance) ? p.echeance : '',
})).filter(p => p.titre);
// Sujets imposés du mois : tous présents et tous renseignés (mise en place).
const imposes = await sujetsImposesMagasin(env, magasin, date.slice(0, 7));
for (const s of imposes) {
const p = points.find(x => x.sujetId === s.id);
if (!p) return jsonError(`Sujet imposé manquant : « ${s.titre} »`, 400, corsHeaders);
if (!p.miseEnPlace) return jsonError(`Mise en place à renseigner pour le sujet imposé « ${s.titre} »`, 400, corsHeaders);
p.titre = s.titre; p.detail = s.detail || ''; p.portee = s.portee;
}
// Anti-doublon : même magasin, même date, même type de réunion (et même sous-type).
const existant = await env.DB.prepare(`SELECT id FROM reunions_magasin WHERE magasin_code = ? AND date = ? AND type_reunion = ? AND COALESCE(sous_type, '') = ? LIMIT 1`)
.bind(String(magasin.code), date, typeReunion, sousType || '').first();
if (existant) return new Response(JSON.stringify({ ok: true, id: existant.id, deja: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });

const signatures = {};
presents.forEach((p, i) => { signatures[i] = p.signature; });
const presentsSansSig = presents.map(p => ({ nom: p.nom, fonction: p.fonction }));
const ins = await env.DB.prepare(
`INSERT INTO reunions_magasin (magasin_code, magasin_libelle, animateur, type_reunion, sous_type, intitule, rempli_par, poste_rempli_par, date, presents_json, absents_json, points_json, signatures_json)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
).bind(String(magasin.code), magasin.libelle, magasin.animateur || null, typeReunion, sousType, intitule, remplipar, poste, date,
JSON.stringify(presentsSansSig), JSON.stringify(absents), JSON.stringify(points), env.ARCHIVES ? null : JSON.stringify(signatures)).run();
const reunionId = ins && ins.meta ? ins.meta.last_row_id : null;
if (env.ARCHIVES && reunionId) {
try { await env.ARCHIVES.prepare(`INSERT OR REPLACE INTO reunion_signatures (reunion_id, json) VALUES (?, ?)`).bind(reunionId, JSON.stringify(signatures)).run(); }
catch (e) {
console.error('Signatures réunion non archivées, repli base principale :', e);
await env.DB.prepare(`UPDATE reunions_magasin SET signatures_json = ? WHERE id = ?`).bind(JSON.stringify(signatures), reunionId).run();
}
}
const libelle = libelleReunion({ type_reunion: typeReunion, sous_type: sousType, intitule });
// Compte comme lancement de journée (sauf si un lancement existe déjà ce jour-là).
let lancementId = null;
try {
const dejaL = await env.DB.prepare(`SELECT id FROM lancements_journee WHERE CAST(COALESCE(magasin_code, '') AS TEXT) = ? AND date = ? LIMIT 1`).bind(String(magasin.code), date).first();
if (!dejaL) {
const insL = await env.DB.prepare(
`INSERT INTO lancements_journee (magasin_code, magasin_libelle, animateur, rempli_par, poste_rempli_par, date, presents_json, objectifs, note_libre, mensuel_json, reunion_id)
VALUES (?,?,?,?,?,?,?,?,?,?,?)`
).bind(String(magasin.code), magasin.libelle, magasin.animateur || null, remplipar, poste || 'Réunion mensuelle', date,
JSON.stringify(presents.map(p => p.nom)), 'Réunion mensuelle — ' + libelle, '', '{}', reunionId).run();
lancementId = insL && insL.meta ? insL.meta.last_row_id : null;
await env.DB.prepare(`UPDATE reunions_magasin SET lancement_id = ? WHERE id = ?`).bind(lancementId, reunionId).run();
}
} catch (e) { console.error('Lancement lié à la réunion non créé :', e); }
// Sujets imposés traités + objectifs datés → suivis (bandeau « À suivre »).
try {
const stmts = [];
for (const p of points) {
if (p.sujetId && imposes.some(s => s.id === p.sujetId)) stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO reunion_sujets_traites (sujet_id, magasin_code, reunion_id) VALUES (?, ?, ?)`).bind(p.sujetId, String(magasin.code), reunionId));
if (p.objectif && p.echeance) stmts.push(env.DB.prepare(
`INSERT INTO suivis_entretien (entretien_id, magasin_code, magasin_libelle, animateur, collaborateur_matricule, collaborateur_nom, type_entretien, libelle, echeance, reunion_id)
VALUES (NULL, ?, ?, ?, NULL, 'Équipe', 'reunion_mensuelle', ?, ?, ?)`
).bind(String(magasin.code), magasin.libelle, magasin.animateur || null, (p.titre + ' — ' + p.objectif).slice(0, 300), p.echeance, reunionId));
}
if (stmts.length) await env.DB.batch(stmts);
} catch (e) { console.error('Suivis / sujets traités de la réunion non enregistrés :', e); }
// Mails : magasin + AR.
const subject = `Réunion mensuelle — ${libelle} — ${magasin.libelle} — ${formatDateFr(date)}`;
const bodyHtml = `<div style="font-family:Arial,sans-serif;"><h2 style="color:#E2231A;">Réunion mensuelle</h2><p><b>Magasin :</b> ${escapeHtml(magasin.libelle)}</p><p><b>Type :</b> ${escapeHtml(libelle)}</p><p><b>Animée par :</b> ${escapeHtml(remplipar)}${poste ? ' (' + escapeHtml(poste) + ')' : ''} — <b>Date :</b> ${escapeHtml(formatDateFr(date))}</p><p><b>Présents (${presents.length}) :</b> ${escapeHtml(presents.map(p => p.nom).join(', '))}</p>${absents.length ? `<p><b>Absents :</b> ${escapeHtml(absents.join(', '))}</p>` : ''}<p><b>Points traités :</b></p><ul>${points.map(p => `<li>${escapeHtml(p.titre)}${p.objectif ? ' — objectif : ' + escapeHtml(p.objectif) + (p.echeance ? ' (' + escapeHtml(formatDateFr(p.echeance)) + ')' : '') : ''}</li>`).join('')}</ul>${b.pdfBase64 ? '<p>Le compte-rendu complet, signé par les présents, est joint au format PDF.</p>' : ''}</div>`;
const destinataires = [magasin.email, magasin.animateurEmail].filter((x, i, a) => x && a.indexOf(x) === i);
for (const to of destinataires) {
try {
if (b.pdfBase64) await zimbraSendMailWithAttachment(env, { to, subject, bodyHtml, pdfBase64: b.pdfBase64, filename: b.pdfFilename || 'Reunion.pdf' });
else await zimbraSendMail(env, { to, subject, bodyHtml });
} catch (e) { console.error('Échec envoi mail réunion mensuelle à ' + to + ' :', e); }
}
return new Response(JSON.stringify({ ok: true, id: reunionId, lancementId }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur enregistrement réunion : ' + String(e), 500, corsHeaders);
}
}

// Une réunion complète (avec signatures) pour régénérer son PDF depuis l'historique.
if (url.pathname === '/reunion-get') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
try {
await ensureReunionTables(env);
const id = Number(url.searchParams.get('id'));
const r = await env.DB.prepare(`SELECT * FROM reunions_magasin WHERE id = ?`).bind(id).first();
if (!r) return jsonError('Réunion introuvable', 404, corsHeaders);
if (sessionAr !== 'ALL') {
const stores = await getMagasinsServerSide();
const m = stores.find(s => String(s.code) === String(r.magasin_code));
if (!voitMagasin(m, sessionAr)) return jsonError('Accès non autorisé à ce magasin', 403, corsHeaders);
}
const sig = await lireSignaturesReunion(env, r);
const presents = JSON.parse(r.presents_json || '[]').map((p, i) => ({ ...p, signature: sig[i] || null }));
return new Response(JSON.stringify({ ok: true, reunion: { ...r, signatures_json: undefined, presents, absents: JSON.parse(r.absents_json || '[]'), points: JSON.parse(r.points_json || '[]'), libelle: libelleReunion(r) } }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture réunion : ' + String(e), 500, corsHeaders);
}
}

// Suppression d'un entretien ou d'un lancement de journée depuis l'Historique
// de Suivi Managers (29/09) — réservée à Olivier (session AR 'ALL'), pour
// retirer les doublons. Supprimer un entretien supprime aussi les suivis datés
// qu'il avait créés (sinon ils resteraient en alerte « À suivre »). Les suivis
// qu'il avait clôturés restent clôturés.
if (url.pathname === '/historique-managers-supprimer') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
if (sessionAr !== 'ALL') return jsonError('Suppression réservée à Olivier', 403, corsHeaders);
try {
const { kind, id } = await request.json();
const n = Number(id);
if (!Number.isInteger(n) || n <= 0 || !['entretien', 'lancement', 'reunion'].includes(kind)) return jsonError('Paramètres invalides', 400, corsHeaders);
let suivisSupprimes = 0;
if (kind === 'entretien') {
try {
const r = await env.DB.prepare(`DELETE FROM suivis_entretien WHERE entretien_id = ?`).bind(n).run();
suivisSupprimes = (r && r.meta && r.meta.changes) || 0;
} catch (e) { /* table absente : rien à supprimer */ }
const del = await env.DB.prepare(`DELETE FROM entretiens_manager WHERE id = ?`).bind(n).run();
if (!(del && del.meta && del.meta.changes)) return jsonError('Entretien introuvable', 404, corsHeaders);
} else if (kind === 'reunion') {
// Réunion supprimée : son lancement lié, ses objectifs datés, ses sujets
// marqués traités (ils redeviennent à traiter) et ses signatures archivées.
await ensureReunionTables(env);
const del = await env.DB.prepare(`DELETE FROM reunions_magasin WHERE id = ?`).bind(n).run();
if (!(del && del.meta && del.meta.changes)) return jsonError('Réunion introuvable', 404, corsHeaders);
const r1 = await env.DB.prepare(`DELETE FROM suivis_entretien WHERE reunion_id = ?`).bind(n).run();
suivisSupprimes = (r1 && r1.meta && r1.meta.changes) || 0;
await env.DB.batch([
env.DB.prepare(`DELETE FROM lancements_journee WHERE reunion_id = ?`).bind(n),
env.DB.prepare(`DELETE FROM reunion_sujets_traites WHERE reunion_id = ?`).bind(n),
]);
if (env.ARCHIVES) { try { await env.ARCHIVES.prepare(`DELETE FROM reunion_signatures WHERE reunion_id = ?`).bind(n).run(); } catch (e) {} }
} else {
const del = await env.DB.prepare(`DELETE FROM lancements_journee WHERE id = ?`).bind(n).run();
if (!(del && del.meta && del.meta.changes)) return jsonError('Lancement introuvable', 404, corsHeaders);
}
return new Response(JSON.stringify({ ok: true, suivisSupprimes }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur suppression : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/historique-managers') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);

try {
let allowedCodes = null;
if (sessionAr !== 'ALL') {
const stores = await getMagasinsServerSide();
allowedCodes = stores.filter(s => voitMagasin(s, sessionAr)).map(s => s.code);
}
const magasinCode = url.searchParams.get('magasin_code');
if (magasinCode && allowedCodes && !allowedCodes.includes(magasinCode)) return jsonError('Accès non autorisé à ce magasin', 403, corsHeaders);
const type = url.searchParams.get('type');
const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 200);

const scopeClause = (col) => {
if (magasinCode) return { sql: ` AND ${col} = ?`, binds: [magasinCode] };
if (allowedCodes) return allowedCodes.length ? { sql: ` AND ${col} IN (${allowedCodes.map(() => '?').join(',')})`, binds: allowedCodes } : { sql: ' AND 0', binds: [] };
return { sql: '', binds: [] };
};

const result = { entretiens: [], lancements: [] };

if (type !== 'lancements') {
const sc = scopeClause('magasin_code');
const { results } = await env.DB.prepare(
`SELECT * FROM entretiens_manager WHERE 1=1${sc.sql} ORDER BY date DESC, id DESC LIMIT ?`
).bind(...sc.binds, limit).all();
result.entretiens = results.map(r => ({ ...r, data_json: JSON.parse(r.data_json || '{}') }));
}
if (type !== 'entretiens') {
const sc = scopeClause('magasin_code');
const { results } = await env.DB.prepare(
`SELECT * FROM lancements_journee WHERE 1=1${sc.sql} ORDER BY date DESC, id DESC LIMIT ?`
).bind(...sc.binds, limit).all();
result.lancements = results.map(r => ({ ...r, presents_json: JSON.parse(r.presents_json || '[]'), mensuel_json: JSON.parse(r.mensuel_json || '{}') }));
}
if (type !== 'entretiens' && type !== 'lancements') {
try {
await ensureReunionTables(env);
const sc = scopeClause('magasin_code');
const { results } = await env.DB.prepare(
`SELECT id, magasin_code, magasin_libelle, animateur, type_reunion, sous_type, intitule, rempli_par, date, presents_json, absents_json, points_json FROM reunions_magasin WHERE 1=1${sc.sql} ORDER BY date DESC, id DESC LIMIT ?`
).bind(...sc.binds, limit).all();
result.reunions = (results || []).map(r => ({ id: r.id, magasin_code: r.magasin_code, magasin_libelle: r.magasin_libelle, rempli_par: r.rempli_par, date: r.date, libelle: libelleReunion(r), nb_presents: JSON.parse(r.presents_json || '[]').length, nb_absents: JSON.parse(r.absents_json || '[]').length, nb_points: JSON.parse(r.points_json || '[]').length }));
} catch (e) { result.reunions = []; console.error('Historique réunions :', e); }
}

return new Response(JSON.stringify({ ok: true, ...result }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture historique : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/collab-stats') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const matricules = (url.searchParams.get('matricules') || '').split(',').map(s => s.trim()).filter(Boolean);
if (!matricules.length) return new Response(JSON.stringify({ ok: true, collaborateurs: {} }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });

// 23/09 : l'import RH stocke les matricules sur 10 chiffres ("0000002488"),
// PEDLV sans les zéros de tête ("2488") — comparaison sur LTRIM(...,'0') des
// deux côtés, réponse indexée par le matricule tel que demandé.
const matKey = m => String(m).trim().replace(/^0+/, '');
const keys = [...new Set(matricules.map(matKey))];
const placeholders = keys.map(() => '?').join(',');
const { results } = await env.DB.prepare(
`SELECT c1.matricule, c1.periode, c1.nom_vendeur,
c1.pm_opt AS pmOpt, c1.mdc AS mdc, c1.nb_vente_opt AS nbVenteOpt, c1.sop AS sop,
c1.tx_concret_opt AS txConcretOpt, c1.pack_confort_pct AS packConfortPct, c1.pack_confort_pm AS packConfortPm,
c1.pm_1ere_paire AS pm1erePaire, c1.pm_audio AS pmAudio, c1.tx_concret_audio AS txConcretAudio,
c1.ap4 AS ap4, c1.pct_test_auditif AS pctTestAuditif, c1.ca_audio AS caAudio, c1.ca_accessoires_pct AS caAccessoiresPct
FROM collab_stats_mensuel c1
INNER JOIN (
SELECT LTRIM(matricule, '0') AS mk, MAX(periode) AS maxp FROM collab_stats_mensuel WHERE LTRIM(matricule, '0') IN (${placeholders}) GROUP BY LTRIM(matricule, '0')
) c2 ON LTRIM(c1.matricule, '0') = c2.mk AND c1.periode = c2.maxp`
).bind(...keys).all();

const parCle = {};
for (const row of results) parCle[matKey(row.matricule)] = row;
const collaborateurs = {};
for (const m of matricules) { const row = parCle[matKey(m)]; if (row) collaborateurs[m] = { ...row, matricule: m }; }
// 10/11/2026 : choix de la source par l'utilisateur (?source=pedlv) — PEDLV seul : extraction « à date », valeurs modifiables,
// indicateurs absents de PEDLV laissés vides (consigne d'Olivier). Par défaut : Suivi Stats prioritaire comme avant.
const sourceDemandee = url.searchParams.get('source') === 'pedlv' ? 'pedlv' : 'suivi';
if (sourceDemandee === 'pedlv') {
for (const m of Object.keys(collaborateurs)) { const c = collaborateurs[m]; collaborateurs[m] = { ...c, source: 'pedlv', sourceLibelle: 'Pour être dans le vert – extraction' + (c.periode ? ' ' + c.periode : ''), champsVerrouilles: [] }; }
}
// 05/11/2026 : priorité aux stats Suivi Stats (cumul à fin du dernier mois enregistré), puis PEDLV, puis saisie
if (sourceDemandee === 'suivi' && _suiviBinding && typeof _suiviBinding.statsVendeurs === 'function') {
try {
const sv = await _suiviBinding.statsVendeurs(matricules);
const MOIS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const lib = sv && sv.mois ? 'Suivi Stats – cumul à fin ' + MOIS_FR[+String(sv.mois).slice(5) - 1] + ' ' + String(sv.mois).slice(0, 4) : 'Suivi Stats';
const r1 = v => (v === null || v === undefined || !isFinite(Number(v))) ? null : Math.round(Number(v) * 10) / 10;
const r0 = v => (v === null || v === undefined || !isFinite(Number(v))) ? null : Math.round(Number(v));
for (const m of matricules) {
const s = sv && sv.parMatricule && sv.parMatricule[m]; if (!s) continue;
const a = s.audio || {};
const v = { pmOpt: r0(s.panier), nbVenteOpt: r0(s.ndv), txConcretOpt: r1(s.tc), sop: r1(s.sop), packConfortPct: r1(s.pcPct), packConfortPm: r0(s.pcEur),
mdc: r1(s.mdc), pm1erePaire: r0(s.pm1), pctTestAuditif: r1(s.depistage), transitionPct: r1(s.transition),
pmAudio: r0(a.panier), txConcretAudio: r1(a.tc), ap4: r1(a.garantie), caAccessoiresPct: r1(a.ventesAdd), pmProthese: r0(a.pmProthese), ouiezen: r1(a.ouiezen), ar3: r1(s.arHG), arMax: r1(s.arHG), unifIndiv: r1(s.unifIndivMag) }; // 07/11 : AR MAX = antireflet HG ; Unif Indiv = valeur du magasin
const verrou = Object.keys(v).filter(k => v[k] !== null);
if (!verrou.length) continue;
const base = collaborateurs[m] || { matricule: m };
for (const k of verrou) base[k] = v[k];
collaborateurs[m] = { ...base, matricule: m, periode: sv.mois, source: 'suivi-stats', sourceLibelle: lib, champsVerrouilles: verrou };
}
} catch (e) { console.error('Stats Suivi Stats indisponibles pour /collab-stats :', e); }
}
return new Response(JSON.stringify({ ok: true, collaborateurs }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture stats collaborateur : ' + String(e), 500, corsHeaders);
}
}

// PEDLV (27/12/2026) : historique mensuel pour la tendance des actions prioritaires.
// POST { matricules:[…], codes:[…], avant:'AAAA-MM', mois:4 } → mois strictement antérieurs à `avant`.
//  - matricules : vendeurs (table collab_stats_mensuel, dernier envoi de chaque mois)
//  - codes : magasins (table store_stats, dernier envoi de chaque mois, mois lu dans date_extraction)
// Lecture seule ; mêmes droits que /collab-stats (jeton partagé PEDLV).
// Focus du jour (28/12/2026) : actions proposées par PEDLV pour le Lancement de journée
// de Suivi managers. POST = envoi par PEDLV (à chaque génération du rapport, une ligne par
// magasin, écrasée), GET = lecture par Suivi managers (?magasin_code=).
if (url.pathname === '/focus-jour') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
await env.DB.prepare('CREATE TABLE IF NOT EXISTS focus_jour (magasin_code TEXT PRIMARY KEY, magasin TEXT, periode TEXT, date_extraction TEXT, focus_json TEXT, maj TEXT)').run();
if (request.method === 'GET') {
const code = url.searchParams.get('magasin_code');
if (!code) return jsonError('magasin_code requis', 400, corsHeaders);
const row = await env.DB.prepare('SELECT magasin, periode, date_extraction, focus_json, maj FROM focus_jour WHERE magasin_code = ?').bind(String(code)).first();
let focus = null;
try { focus = row ? JSON.parse(row.focus_json || 'null') : null; } catch (e) {}
return new Response(JSON.stringify({ ok: true, focus, periode: row ? row.periode : null, dateExtraction: row ? row.date_extraction : null, maj: row ? row.maj : null }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
const b = await request.json();
const f = b && b.focus;
if (!f || typeof f !== 'object') return jsonError('focus requis', 400, corsHeaders);
let code = b.codeMagasin ? String(b.codeMagasin) : '';
if (!code && b.magasin) {
const stores = await getMagasinsServerSide();
const st = stores.find(x => normalizeName(x.libelle) === normalizeName(b.magasin));
if (st) code = String(st.code);
}
if (!code) return jsonError('Magasin non identifié', 422, corsHeaders);
const cut = (v, n) => String(v == null ? '' : v).slice(0, n);
const liste = (a, champs) => (Array.isArray(a) ? a : []).slice(0, 6).map(x => { const o = {}; champs.forEach(([k, n]) => { o[k] = cut(x && x[k], n); }); return o; });
const propre = {
periode: cut(f.periode, 40),
equipe: liste(f.equipe, [['k', 10], ['levier', 60], ['texte', 200], ['contexte', 160]]).map((o, i) => ({ ...o, systemique: !!(f.equipe[i] && f.equipe[i].systemique) })),
individuelles: liste(f.individuelles, [['k', 10], ['levier', 60], ['texte', 240], ['pour', 60]]),
entraide: liste(f.entraide, [['k', 10], ['levier', 60], ['aidant', 60], ['aidantVal', 30], ['pour', 60], ['texte', 260]]),
};
await env.DB.prepare(`INSERT INTO focus_jour (magasin_code, magasin, periode, date_extraction, focus_json, maj) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(magasin_code) DO UPDATE SET magasin = excluded.magasin, periode = excluded.periode, date_extraction = excluded.date_extraction, focus_json = excluded.focus_json, maj = excluded.maj`)
.bind(code, cut(b.magasin, 120), cut(b.periode, 40), cut(b.dateExtraction, 40), JSON.stringify(propre), new Date().toISOString()).run();
return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur focus du jour : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/pedlv-historique') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const body = await request.json();
const avant = /^\d{4}-\d{2}$/.test(String(body.avant || '')) ? String(body.avant) : null;
if (!avant) return jsonError('Champ avant requis (AAAA-MM)', 400, corsHeaders);
const nbMois = Math.min(6, Math.max(1, parseInt(body.mois, 10) || 4));
const matricules = (Array.isArray(body.matricules) ? body.matricules : []).map(x => String(x).trim()).filter(Boolean).slice(0, 60);
const codes = (Array.isArray(body.codes) ? body.codes : []).map(x => String(x).trim()).filter(Boolean).slice(0, 400);
const num = v => (v === null || v === undefined || !isFinite(Number(v))) ? null : Number(v);
const sortie = {};

if (matricules.length) {
const matKey = m => String(m).trim().replace(/^0+/, '');
const keys = [...new Set(matricules.map(matKey))];
const { results } = await env.DB.prepare(
`SELECT matricule, periode, pm_opt, mdc, nb_vente_opt, sop, tx_concret_opt, pack_confort_pct, pack_confort_pm
FROM collab_stats_mensuel WHERE LTRIM(matricule, '0') IN (${keys.map(() => '?').join(',')}) AND periode < ? ORDER BY periode DESC`
).bind(...keys, avant).all();
const parCle = {};
for (const r of results || []) {
const k = matKey(r.matricule);
(parCle[k] = parCle[k] || []).push({ periode: r.periode, pm: num(r.pm_opt), mdc: num(r.mdc), nb: num(r.nb_vente_opt), sop: num(r.sop), tc: num(r.tx_concret_opt), pack: num(r.pack_confort_pct), pmpc: num(r.pack_confort_pm) });
}
for (const m of matricules) { const l = parCle[matKey(m)]; if (l && l.length) sortie[m] = l.slice(0, nbMois); }
}

if (codes.length) {
const { results } = await env.DB.prepare(
`SELECT id, code_magasin, date_extraction, panier_moyen, taux_tc, taux_sop, taux_mdc, taux_pack_confort, pm_pack_confort, nb_vente_opt
FROM store_stats WHERE code_magasin IN (${codes.map(() => '?').join(',')}) AND created_at >= datetime('now', '-8 months') ORDER BY id ASC`
).bind(...codes).all();
const parCodeMois = {};
for (const r of results || []) {
const mm = String(r.date_extraction || '').match(/(\d{2})\/(\d{2})\/(\d{4})/);
if (!mm) continue;
const periode = mm[3] + '-' + mm[2];
if (periode >= avant) continue;
// lignes triées par id croissant : la dernière écrase les précédentes du même mois
(parCodeMois[String(r.code_magasin)] = parCodeMois[String(r.code_magasin)] || {})[periode] = { periode, pm: num(r.panier_moyen), tc: num(r.taux_tc), sop: num(r.taux_sop), mdc: num(r.taux_mdc), pack: num(r.taux_pack_confort), pmpc: num(r.pm_pack_confort), nb: num(r.nb_vente_opt) };
}
for (const c of codes) {
const mois = parCodeMois[c]; if (!mois) continue;
sortie[c] = Object.values(mois).sort((a, b) => (a.periode < b.periode ? 1 : -1)).slice(0, nbMois);
}
}
return new Response(JSON.stringify({ ok: true, historique: sortie }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture historique PEDLV : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/collab-stats-capture') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const body = await request.json();
const { periode, rows } = body;
if (!periode || !Array.isArray(rows) || !rows.length) return jsonError('Données manquantes', 400, corsHeaders);

const stmt = env.DB.prepare(
`INSERT INTO collab_stats_mensuel
(matricule, periode, nom_vendeur, pm_opt, mdc, nb_vente_opt, sop, tx_concret_opt, pack_confort_pct, pack_confort_pm,
pm_1ere_paire, pm_audio, tx_concret_audio, ap4, pct_test_auditif, ca_audio, ca_accessoires_pct, updated_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, datetime('now'))
ON CONFLICT(matricule, periode) DO UPDATE SET
nom_vendeur=excluded.nom_vendeur, pm_opt=excluded.pm_opt, mdc=excluded.mdc, nb_vente_opt=excluded.nb_vente_opt,
sop=excluded.sop, tx_concret_opt=excluded.tx_concret_opt, pack_confort_pct=excluded.pack_confort_pct,
pack_confort_pm=excluded.pack_confort_pm, pm_1ere_paire=excluded.pm_1ere_paire, pm_audio=excluded.pm_audio,
tx_concret_audio=excluded.tx_concret_audio, ap4=excluded.ap4, pct_test_auditif=excluded.pct_test_auditif,
ca_audio=excluded.ca_audio, ca_accessoires_pct=excluded.ca_accessoires_pct, updated_at=datetime('now')`
);
const batch = rows
.filter(r => r.matricule && r.matricule !== 'null' && r.matricule.trim() !== '-')
.map(r => stmt.bind(
r.matricule, periode, r.nomVendeur || null,
r.pmOpt ?? null, r.mdc ?? null, r.nbVenteOpt ?? null, r.sop ?? null, r.txConcretOpt ?? null,
r.packConfortPct ?? null, r.packConfortPm ?? null, r.pm1erePaire ?? null,
r.pmAudio ?? null, r.txConcretAudio ?? null, r.ap4 ?? null,
r.pctTestAuditif ?? null, r.caAudio ?? null, r.caAccessoiresPct ?? null
));
if (batch.length) await env.DB.batch(batch);

return new Response(JSON.stringify({ ok: true, count: batch.length }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur capture stats collaborateur : ' + String(e), 500, corsHeaders);
}
}

// Suivi Managers (17/09) — données mensuelles magasin, réutilisées à deux
// endroits : le ratio "CA audio/CA mag" de Pilotage Audio, et le bloc de
// données mensuelles en tête du Lancement de journée. Toujours la ligne
// store_stats la plus récente pour ce magasin (même logique que
// getStoreStatsMap, réutilisée telle quelle plutôt que dupliquée).
if (url.pathname === '/store-monthly-stats') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const magasinCode = url.searchParams.get('magasin_code');
if (!magasinCode) return jsonError('magasin_code requis', 400, corsHeaders);
const stores = await getMagasinsServerSide();
const store = stores.find(s => String(s.code) === String(magasinCode));
if (!store) return new Response(JSON.stringify({ ok: true, periode: null }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });

// Positionnement annuel (26/09, trame de Valorisation) : ratio magasin repris
// du DERNIER bilan de passage (colonne ca_annuel, même source que la fiche
// magasin) — requête ciblée sur ce seul magasin, jamais bloquante.
let positionnementAnnuel = null, positionnementAnnuelDate = null;
try {
const b = await env.DB.prepare(
`SELECT date, ca_annuel FROM bilans WHERE magasin_code = ? AND ca_annuel IS NOT NULL AND ca_annuel != '' ORDER BY date DESC, id DESC LIMIT 1`
).bind(String(store.code)).first();
if (b) { positionnementAnnuel = toNumOrNull(b.ca_annuel); positionnementAnnuelDate = b.date || null; }
} catch (e) {}
// 05/11/2026 : positionnement annuel mesuré (Suivi Stats, cumul à fin du dernier mois) prioritaire sur la saisie du bilan
let positionnementAnnuelSource = positionnementAnnuel != null ? 'bilan' : null;
// 10/11/2026 : source PEDLV choisie → pas de positionnement annuel (absent de PEDLV, laissé à saisir)
const sourcePedlvMag = url.searchParams.get('source') === 'pedlv';
if (sourcePedlvMag) { positionnementAnnuel = null; positionnementAnnuelDate = null; positionnementAnnuelSource = null; }
try {
if (!sourcePedlvMag && _suiviBinding && typeof _suiviBinding.statsMagasin === 'function') {
const sv = await _suiviBinding.statsMagasin(magasinCode);
const N = sv && sv.magasin && sv.magasin.N, m = sv && Number(String(sv.mois || '').slice(5));
if (N && N.P != null && N.O && m) { positionnementAnnuel = Math.round(N.P * 12 / m / (N.O * 1000) * 1000) / 10; positionnementAnnuelDate = sv.mois; positionnementAnnuelSource = 'suivi-stats'; }
}
} catch (e) {}

const statsMap = await getStoreStatsMap(env);
const row = statsMap[normalizeName(store.libelle)];
if (!row) return new Response(JSON.stringify({ ok: true, periode: null, positionnementAnnuel, positionnementAnnuelDate, positionnementAnnuelSource }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });

const caTotal = row.ca_total != null ? Number(row.ca_total) : null;
const caAudio = row.ca_audio != null ? Number(row.ca_audio) : null;
// Positionnement (24/09) : repris tel quel de PEDLV (colonne positionnement),
// voir la fiche magasin — raf est un RAF par jour, inutilisable pour ce calcul.
const positionnementMensuel = row.positionnement != null
? Math.round(Number(row.positionnement) * 10) / 10
: null;
const caAudioMagPct = (caTotal && caTotal !== 0 && caAudio != null)
? Math.round((caAudio / caTotal) * 1000) / 10
: null;
// ca_total / ca_audio / ca_opt sont stockés en k€ dans store_stats (même
// convention que le reste du Worker, ex. les digests "CA: Xk€") — convertis
// ici en € entiers pour l'affichage Lancement/Pilotage, jamais montrés bruts.
const toEurosRounded = (kEuros) => kEuros != null ? Math.round(kEuros * 1000) : null;

return new Response(JSON.stringify({
ok: true, periode: row.periode || null,
caTotal: toEurosRounded(caTotal), caAudio: toEurosRounded(caAudio), caOpt: toEurosRounded(row.ca_opt != null ? Number(row.ca_opt) : null),
nbVenteOpt: row.nb_vente_opt != null ? Number(row.nb_vente_opt) : null,
protheses: row.protheses_vendues != null ? Number(row.protheses_vendues) : null,
positionnementMensuel, caAudioMagPct, positionnementAnnuel, positionnementAnnuelDate, positionnementAnnuelSource,
}), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture stats mensuelles magasin : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/rh-collaborateurs') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const magasinCode = url.searchParams.get('magasin_code');
if (!magasinCode) return jsonError('magasin_code requis', 400, corsHeaders);

const moisRow = await env.DB.prepare(
`SELECT MAX(mois) as mois FROM rh_effectif_site_mensuel WHERE code_site = ? AND site_reconnu = 1`
).bind(magasinCode).first();
const dernierMois = moisRow && moisRow.mois;
if (!dernierMois) return new Response(JSON.stringify({ ok: true, mois: null, collaborateurs: [] }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });

const { results } = await env.DB.prepare(
`SELECT es.matricule, (em.prenom || ' ' || em.nom) AS nom, em.poste
FROM rh_effectif_site_mensuel es
JOIN rh_effectif_mensuel em ON em.mois = es.mois AND em.matricule = es.matricule
WHERE es.code_site = ? AND es.mois = ? AND es.site_reconnu = 1
ORDER BY em.nom`
).bind(magasinCode, dernierMois).all();

return new Response(JSON.stringify({ ok: true, mois: dernierMois, collaborateurs: results }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture collaborateurs : ' + String(e), 500, corsHeaders);
}
}
// ---------- Fin Suivi Managers ----------

if (url.pathname === '/store-observation') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const o = await request.json();
if (!o.m || !o.th || !o.tx || !o.t || !o.d) return jsonError('Champs requis manquants', 400, corsHeaders);
await ensureRetentionColumns(env);
try {
await env.DB.prepare(
`INSERT INTO observations (obs_id, magasin, theme, tone, texte, jour_label, date_key, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`
).bind(o.id || null, o.m, o.th, o.t, o.tx, o.dl || null, o.d).run();
} catch (e) {
await env.DB.prepare(
`INSERT INTO observations (obs_id, magasin, theme, tone, texte, jour_label, date_key)
VALUES (?, ?, ?, ?, ?, ?, ?)`
).bind(o.id || null, o.m, o.th, o.t, o.tx, o.dl || null, o.d).run();
}

if (o.m !== 'Info générale') {
try {
await env.DB.prepare(
`INSERT INTO observation_last_visit (magasin, last_date) VALUES (?, ?)
ON CONFLICT(magasin) DO UPDATE SET last_date = CASE WHEN excluded.last_date > last_date THEN excluded.last_date ELSE last_date END`
).bind(o.m, o.d).run();
} catch(e) { console.error('Erreur maj observation_last_visit:', e); }
}

return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur enregistrement : ' + String(e), 500, corsHeaders);
}
}

// /obs-generate et /obs-send retirés le 21/08 : les observations terrain
// partent désormais automatiquement dans le com hebdo du dimanche (voir
// generateComHebdo/generateComHebdoForAR) au lieu d'un envoi manuel dédié.

// /obs-day-close (22/08) : clôture de journée depuis le bouton "Terminer la
// journée" d'Observations Terrain — un mail par magasin visité ce jour-là,
// à Olivier uniquement, en plus (pas à la place) du com hebdo du dimanche.
if (url.pathname === '/obs-day-close') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
try {
const body = await request.json();
if (!Array.isArray(body.items) || !body.items.length) return jsonError('Aucune observation à envoyer', 400, corsHeaders);
const result = await sendObsDayCloseEmails(env, body);
return new Response(JSON.stringify({ ok: true, ...result }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur envoi clôture journée : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/com-hebdo') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
if (sessionAr !== 'ALL') return jsonError('Fonctionnalité réservée au profil réseau complet', 403, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const { from, to, blocks } = await generateComHebdo(env);
return new Response(JSON.stringify({ ok: true, from, to, blocks }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur génération com hebdo : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/test-com-hebdo') {
if (!estAdmin(request, url, env)) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sendMode = url.searchParams.get('send');
const arFilter = url.searchParams.get('ar');
const overrideFrom = url.searchParams.get('from');
const overrideTo = url.searchParams.get('to');
const override = (overrideFrom && overrideTo) ? { from: overrideFrom, to: overrideTo } : null;
try {
const { from, to, blocks, coverage } = await generateComHebdo(env, override);
if (sendMode === 'all') {
const result = await sendComHebdo(env, override, arFilter || null);
return new Response(JSON.stringify({ ok: true, sendMode, arFilter: arFilter || null, from, to, failures: result.failures }, null, 2), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} else if (sendMode === '1') {
const subject = `Com hebdo réseau (brouillon) — semaine du ${from.split('-').reverse().join('/')} au ${to.split('-').reverse().join('/')}`;
await zimbraSendMail(env, { to: OLIVIER_EMAIL, subject, bodyText: formatComHebdoAsEmail(blocks) });
}
return new Response(JSON.stringify({ ok: true, sendMode: sendMode || 'preview', from, to, blocks, coverage }, null, 2), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur génération/envoi com hebdo : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/test-weekly-report') {
if (!estAdmin(request, url, env)) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sendEmail = url.searchParams.get('send') === '1';
const arFilter = url.searchParams.get('ar');
const overrideFrom = url.searchParams.get('from');
const overrideTo = url.searchParams.get('to');
const override = (overrideFrom && overrideTo) ? { from: overrideFrom, to: overrideTo } : null;
try {
const { subject, byAR, byArBullets, coverage, debugInfo } = await generateWeeklyReport(env, override);
const arStats = computeArStats(byAR);
let sentTo = [];
if (sendEmail) {
await sendWeeklyReport(env, override, arFilter || null);
if (arFilter) {
const stores = await getMagasinsServerSide();
const arEmail = getArEmail(stores, arFilter);
sentTo = arEmail ? [arEmail] : [];
} else {
sentTo = [OLIVIER_EMAIL];
}
}
return new Response(JSON.stringify({
ok: true, emailSent: sendEmail, sentTo, subject, arStats, byArBullets, coverage, debugInfo
}, null, 2), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur génération/envoi du rapport : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/debug-magasins-non-reconnus') {
if (!estAdmin(request, url, env)) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const stores = await getMagasinsServerSide();
const storeStatsMap = await getStoreStatsMap(env);
const unmatchedNames = findUnmatchedStoreStatsNames(stores, storeStatsMap);
const detail = unmatchedNames.map(nom => {
const suggestion = suggestClosestStore(normalizeName(nom), stores);
return {
nomRecu: nom,
cleNormalisee: normalizeName(nom),
suggestion: suggestion ? {
libelleMagasinsCsv: suggestion.libelle,
codeMagasin: suggestion.code,
distanceEdition: suggestion.distance,
confiance: suggestion.confiance,
} : null,
};
});
return new Response(JSON.stringify({
ok: true,
nbMagasinsConnus: stores.length,
nbNomsRecusAuTotal: Object.keys(storeStatsMap).length,
nbNomsNonReconnus: detail.length,
magasinsNonReconnus: detail,
}, null, 2), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur calcul noms non reconnus : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/test-monthly-report') {
if (!estAdmin(request, url, env)) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sendEmail = url.searchParams.get('send') === '1';
const overrideFrom = url.searchParams.get('from');
const overrideTo = url.searchParams.get('to');
const override = (overrideFrom && overrideTo) ? { from: overrideFrom, to: overrideTo } : null;
try {
const { subject, from, to, arStats, byArBullets, weeklyRowsCount } = await generateMonthlyReport(env, override);
let sentTo = [];
if (sendEmail) {
await sendMonthlyReport(env, override);
sentTo = [OLIVIER_EMAIL];
}
return new Response(JSON.stringify({
ok: true, emailSent: sendEmail, sentTo, subject, from, to, weeklyRowsCount, arStats, byArBullets
}, null, 2), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur génération/envoi du bilan mensuel : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/test-kaizen-cloture') {
if (!estAdmin(request, url, env)) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
// mois au format YYYY-MM, optionnel — par défaut le mois précédent (comportement réel du cron)
const moisParam = url.searchParams.get('mois');
if (moisParam && !/^\d{4}-\d{2}$/.test(moisParam)) return jsonError('Paramètre mois invalide, format attendu YYYY-MM', 400, corsHeaders);
const commit = url.searchParams.get('commit') === '1';
try {
if (!commit) {
const preview = await previewCloturesKaizen(env, moisParam);
return new Response(JSON.stringify({ ok: true, mode: 'preview', note: 'Aucune écriture D1, aucun email envoyé. Ajouter &commit=1 pour exécuter réellement la clôture.', ...preview }, null, 2), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} else {
const avant = await previewCloturesKaizen(env, moisParam);
await cloturerAuditsKaizen(env, moisParam);
const apres = await previewCloturesKaizen(env, moisParam);
return new Response(JSON.stringify({ ok: true, mode: 'commit', mois: avant.mois, cloturesEffectuees: avant.aCloturer, restantANonClos: apres.totalACloturer }, null, 2), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
}
} catch (e) {
return jsonError('Erreur test clôture Kaizen : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/google-ratings') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const { results } = await env.DB.prepare('SELECT magasin_code, rating, reviews_count, updated_at FROM google_ratings').all();
const ratings = {};
for (const r of results) {
ratings[r.magasin_code] = { rating: r.rating, reviewsCount: r.reviews_count, updatedAt: r.updated_at };
}
return new Response(JSON.stringify({ ok: true, ratings }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture google_ratings : ' + String(e), 500, corsHeaders);
}
}

// Poids du score de santé (source unique — voir getHealthWeights). GET public
// en lecture (déjà visible côté client de toute façon), POST réservé à
// Olivier via la modale ⚖️ de bilan-passage/index.html.
// --- Checklist de passage (24/09) ---
// Deux listes, toutes deux en base (table ar_checklist, une ligne par AR +
// une ligne spéciale CHECKLIST_RESEAU_KEY pour les points réseau) :
// - points personnels : aide-mémoire propre à chaque AR (identifié par sa
//   session /ar-login), jamais remontés — leurs cases restent dans le navigateur ;
// - points réseau : créés par Olivier seul (session 'ALL'), affichés à tous les
//   AR ; leur état coché / non coché est envoyé avec le bilan (data_json.checklistReseau)
//   et repris dans le dashboard et le récap hebdo d'Olivier.
// Table : ar_checklist (ar TEXT PRIMARY KEY, items_json TEXT, updated_at TEXT).
if (url.pathname === '/ar-checklist' || url.pathname === '/ar-checklist-reseau') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
const jsonOk = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
try {
// Sans session valide : les points réseau restent lisibles (tous les AR
// doivent les voir, même non connectés) ; les points perso et toute
// écriture exigent la session.
if (!sessionAr) {
if (request.method === 'GET') {
const reseau = await readChecklistItems(env, CHECKLIST_RESEAU_KEY);
return jsonOk({ ok: true, ar: null, estOlivier: false, items: null, reseau, sessionRequise: true });
}
return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
}
if (request.method === 'GET') {
const perso = await readChecklistItems(env, sessionAr);
const reseau = await readChecklistItems(env, CHECKLIST_RESEAU_KEY);
return jsonOk({ ok: true, ar: sessionAr, estOlivier: sessionAr === 'ALL', items: perso, reseau });
}
const body = await request.json().catch(() => null);
if (!body || !Array.isArray(body.items)) return jsonError('items (tableau) requis', 400, corsHeaders);
if (body.items.length > 100) return jsonError('100 points maximum', 400, corsHeaders);
let cle = sessionAr;
if (url.pathname === '/ar-checklist-reseau') {
if (sessionAr !== 'ALL') return jsonError('Seul Olivier peut modifier les points réseau', 403, corsHeaders);
cle = CHECKLIST_RESEAU_KEY;
}
const items = sanitizeChecklistItems(body.items);
await env.DB.prepare(
`INSERT INTO ar_checklist (ar, items_json, updated_at) VALUES (?, ?, ?)
ON CONFLICT(ar) DO UPDATE SET items_json = excluded.items_json, updated_at = excluded.updated_at`
).bind(cle, JSON.stringify(items), new Date().toISOString()).run();
return jsonOk({ ok: true, items });
} catch (e) {
return jsonError('Erreur checklist : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/health-weights' && request.method === 'GET') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
const weights = await getHealthWeights(env);
return new Response(JSON.stringify({ ok: true, weights }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture health_weights : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/health-weights' && request.method === 'POST') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (sessionAr !== 'ALL') return jsonError('Réservé à Olivier', 403, corsHeaders);
try {
const body = await request.json();
const now = new Date().toISOString();
const stmts = [];
for (const key of Object.keys(POIDS_SANTE_DEFAULT)) {
if (!(key in body)) continue;
const value = parseInt(body[key], 10);
if (!Number.isFinite(value) || value < 0 || value > 10) return jsonError(`Poids invalide pour "${key}" (attendu 0-10)`, 400, corsHeaders);
stmts.push(env.DB.prepare(
`INSERT INTO health_weights (key, value, updated_at) VALUES (?, ?, ?)
 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
).bind(key, value, now));
}
if (!stmts.length) return jsonError('Aucun poids reconnu dans la requête', 400, corsHeaders);
await env.DB.batch(stmts);
const weights = await getHealthWeights(env);
return new Response(JSON.stringify({ ok: true, weights }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur écriture health_weights : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/test-google-ratings-refresh') {
if (!estAdmin(request, url, env)) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
try {
await refreshGoogleRatings(env);
const { results } = await env.DB.prepare('SELECT magasin_code, rating, reviews_count, updated_at FROM google_ratings ORDER BY magasin_code').all();
return new Response(JSON.stringify({ ok: true, count: results.length, results }, null, 2), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur refresh Google ratings : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/test-visit-reminders') {
if (!estAdmin(request, url, env)) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sendEmail = url.searchParams.get('send') === '1';
try {
const stores = await getMagasinsServerSide();
const lastVisitMap = await getLastVisitMap(env);
const todayISO = new Date().toISOString().slice(0, 10);
const overdueAll = computeOverdueStores(stores, lastVisitMap, todayISO);
if (sendEmail) await sendVisitReminders(env);
return new Response(JSON.stringify({ ok: true, emailSent: sendEmail, count: overdueAll.length, overdueAll }, null, 2), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur génération/envoi relance visite : ' + String(e), 500, corsHeaders);
}
}

// ============================================================
// Évaluation Équipe — routes (ajoutées 06/08/2026)
// ============================================================

if (url.pathname === '/evaluation/controle') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);

const { magasin_code, magasin_libelle, tache, criteres } = await request.json();
if (!magasin_code || !tache || !Array.isArray(criteres) || criteres.length !== 10) {
return jsonError('Payload invalide : magasin_code, tache et 10 critères requis', 400, corsHeaders);
}

if (sessionAr !== 'ALL') {
const stores = await getMagasinsServerSide();
const allowed = stores.some(s => s.code === magasin_code && voitMagasin(s, sessionAr));
if (!allowed) return jsonError('Magasin hors de votre périmètre', 403, corsHeaders);
}

const note = criteres.filter(Boolean).length;
const annee = anneeCouranteEval();
const date_controle = new Date().toISOString().slice(0, 10);

try {
await env.DB.prepare(`
INSERT INTO notes_equipe
(magasin_code, magasin_libelle, tache, annee, note, criteres_json, date_controle, source, ar_login, ar_nom)
VALUES (?, ?, ?, ?, ?, ?, ?, 'saisie', ?, ?)
`).bind(magasin_code, magasin_libelle || magasin_code, tache, annee, note, JSON.stringify(criteres), date_controle, sessionAr, sessionAr).run();
} catch (e) {
return jsonError('Erreur enregistrement contrôle : ' + String(e), 500, corsHeaders);
}

return new Response(JSON.stringify({ ok: true, note, date_controle }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

if (url.pathname === '/evaluation/magasin') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);

const code = url.searchParams.get('code');
if (!code) return jsonError('Paramètre code requis', 400, corsHeaders);

if (sessionAr !== 'ALL') {
const stores = await getMagasinsServerSide();
const allowed = stores.some(s => s.code === code && voitMagasin(s, sessionAr));
if (!allowed) return jsonError('Magasin hors de votre périmètre', 403, corsHeaders);
}

try {
const annee = anneeCouranteEval();

const { results: notes } = await env.DB.prepare(`
SELECT id, tache, note, date_controle, ar_nom, source, criteres_json
FROM notes_equipe WHERE magasin_code = ? AND annee = ?
ORDER BY tache, created_at DESC
`).bind(code, annee).all();

const { results: fiches } = await env.DB.prepare(`
SELECT tache, responsable, responsable_depuis, second, second_depuis
FROM responsables_taches WHERE magasin_code = ?
`).bind(code).all();

await assurerTaches2027(env);
const { results: criteresRows } = await env.DB.prepare(`
SELECT tache, ordre, libelle FROM criteres_taches
WHERE active_depuis_annee <= ? ORDER BY tache, ordre
`).bind(annee).all();

const parTache = {};
for (const c of criteresRows) {
(parTache[c.tache] ??= { criteres: [], notes: [] }).criteres.push(c.libelle);
}
for (const n of notes) {
(parTache[n.tache] ??= { criteres: [], notes: [] }).notes.push(n);
}
for (const f of fiches) {
parTache[f.tache] ??= { criteres: [], notes: [] };
parTache[f.tache].fiche = f;
}

const taches = Object.entries(parTache).map(([tache, data]) => {
const meilleures = [...data.notes].sort((a, b) => b.note - a.note).slice(0, 3);
const moyenne = meilleures.length
? Math.round((meilleures.reduce((s, n) => s + n.note, 0) / meilleures.length) * 10) / 10
: null;
return {
tache,
nb_criteres: data.criteres.length,
criteres: data.criteres,
fiche: data.fiche || null,
nb_controles: data.notes.length,
moyenne_3_meilleures: moyenne,
dernier_controle: data.notes[0] || null,
historique: data.notes,
};
});

const moyennesValides = taches.filter(t => t.moyenne_3_meilleures !== null);
const niveauEquipe = moyennesValides.length
? Math.round((moyennesValides.reduce((s, t) => s + t.moyenne_3_meilleures, 0) / moyennesValides.length) * 10) / 10
: null;

return new Response(JSON.stringify({
ok: true, magasin_code: code, annee,
niveau_equipe: niveauEquipe, objectif: OBJECTIF_NIVEAU_EQUIPE, taches,
}), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture magasin : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/evaluation/fiche') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);

const { magasin_code, tache, responsable, responsable_depuis, second, second_depuis } = await request.json();
if (!magasin_code || !tache) return jsonError('magasin_code et tache requis', 400, corsHeaders);

if (sessionAr !== 'ALL') {
const stores = await getMagasinsServerSide();
const allowed = stores.some(s => s.code === magasin_code && voitMagasin(s, sessionAr));
if (!allowed) return jsonError('Magasin hors de votre périmètre', 403, corsHeaders);
}

try {
await env.DB.prepare(`
INSERT INTO responsables_taches (magasin_code, tache, responsable, responsable_depuis, second, second_depuis)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (magasin_code, tache) DO UPDATE SET
responsable = excluded.responsable, responsable_depuis = excluded.responsable_depuis,
second = excluded.second, second_depuis = excluded.second_depuis, updated_at = datetime('now')
`).bind(magasin_code, tache, responsable || null, responsable_depuis || null, second || null, second_depuis || null).run();
} catch (e) {
return jsonError('Erreur enregistrement fiche : ' + String(e), 500, corsHeaders);
}

return new Response(JSON.stringify({ ok: true }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

if (url.pathname === '/evaluation/correction') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
if (sessionAr !== 'ALL') return jsonError('Seul Olivier peut corriger une note', 403, corsHeaders);

const { id, criteres } = await request.json();
if (!id || !Array.isArray(criteres) || criteres.length !== 10) {
return jsonError('id et 10 critères requis', 400, corsHeaders);
}
const note = criteres.filter(Boolean).length;

try {
await env.DB.prepare(`
UPDATE notes_equipe SET note = ?, criteres_json = ?, modifie_par = ?, modifie_le = datetime('now')
WHERE id = ?
`).bind(note, JSON.stringify(criteres), sessionAr, id).run();
} catch (e) {
return jsonError('Erreur correction : ' + String(e), 500, corsHeaders);
}

return new Response(JSON.stringify({ ok: true, note }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

if (url.pathname === '/evaluation/supprimer-controle') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
if (sessionAr !== 'ALL') return jsonError('Seul Olivier peut supprimer un contrôle', 403, corsHeaders);

const { id } = await request.json();
if (!id) return jsonError('id requis', 400, corsHeaders);

try {
await env.DB.prepare('DELETE FROM notes_equipe WHERE id = ?').bind(id).run();
} catch (e) {
return jsonError('Erreur suppression : ' + String(e), 500, corsHeaders);
}

return new Response(JSON.stringify({ ok: true }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

if (url.pathname === '/evaluation/reseau') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);

try {
const annee = anneeCouranteEval();
const stores = await getMagasinsServerSide();
const allowedCodes = sessionAr === 'ALL' ? null : new Set(stores.filter(s => voitMagasin(s, sessionAr)).map(s => s.code));

await assurerTaches2027(env);
const { results: activeTachesRows } = await env.DB.prepare(`
SELECT DISTINCT tache FROM criteres_taches WHERE active_depuis_annee <= ?
`).bind(annee).all();
const activeTaches = activeTachesRows.map(r => r.tache);

const { results: notes } = await env.DB.prepare(`
SELECT magasin_code, magasin_libelle, tache, note FROM notes_equipe WHERE annee = ?
`).bind(annee).all();

const parMagasin = {};
for (const n of notes) {
if (allowedCodes && !allowedCodes.has(n.magasin_code)) continue;
const m = (parMagasin[n.magasin_code] ??= { taches: {} });
(m.taches[n.tache] ??= []).push(n.note);
}

const niveaux = {};
const controles = {};
for (const [code, data] of Object.entries(parMagasin)) {
const moyennes = Object.values(data.taches).map(notesArr => {
const top3 = [...notesArr].sort((a, b) => b - a).slice(0, 3);
return top3.reduce((s, n) => s + n, 0) / top3.length;
});
niveaux[code] = moyennes.length
? Math.round((moyennes.reduce((s, m2) => s + m2, 0) / moyennes.length) * 10) / 10
: null;

const minControles = activeTaches.length
? Math.min(...activeTaches.map(t => (data.taches[t] || []).length))
: 0;
controles[code] = Math.min(minControles, 3);
}

return new Response(JSON.stringify({ ok: true, annee, niveaux, controles }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} catch (e) {
return jsonError('Erreur calcul niveaux réseau : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/evaluation/export-reseau') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur invalide ou expirée, reconnecte-toi.', 401, corsHeaders);
if (sessionAr !== 'ALL') return jsonError('Réservé à Olivier', 403, corsHeaders);

try {
const csv = await buildNiveauxEvalCsv(env);
return new Response('﻿' + csv, {
status: 200,
headers: {
'Content-Type': 'text/csv; charset=utf-8',
'Content-Disposition': `attachment; filename="evaluation-equipe-${anneeCouranteEval()}.csv"`,
...corsHeaders,
},
});
} catch (e) {
return jsonError('Erreur export réseau : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/kaizen-etat') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const code = url.searchParams.get('code');
const mois = url.searchParams.get('mois');
if (!code || !mois) return jsonError('Paramètres code et mois requis', 400, corsHeaders);

try {
const stores = await getMagasinsServerSide();
const store = stores.find(s => s.code === code);
if (!store) return jsonError('Magasin inconnu', 404, corsHeaders);

const zones = await getKaizenReferentiel();
const itemsApplicables = kaizenItemsApplicables(zones, store.concept);

const row = await env.DB.prepare(
`SELECT * FROM kaizen_audits WHERE magasin_code = ? AND mois = ?`
).bind(code, mois).first();

const itemsState = row ? JSON.parse(row.items_json) : {};
const { score, scoreMax } = kaizenComputeScore(itemsState, itemsApplicables);

return new Response(JSON.stringify({
ok: true,
magasin_code: code,
magasin_libelle: store.libelle,
concept: store.concept,
meuble_vitrine: store.meubleVitrine,
presentoir_verres: store.presentoirVerres,
mois,
zones,
items_state: itemsState,
score, score_max: scoreMax,
closed: row ? !!row.closed : false,
imported: row ? !!row.imported : false,
}), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur lecture audit Kaizen : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/kaizen-toggle') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const { magasin_code, mois, item_id, checked, controleur } = await request.json();
if (!magasin_code || !mois || !item_id || !controleur) {
return jsonError('Payload invalide : magasin_code, mois, item_id et controleur requis', 400, corsHeaders);
}

// Mode "visite de contrôle" (14/09) : un AR ou Olivier authentifié (vraie
// session Zimbra, réutilise /ar-login comme Bilan de Passage) qui coche/décoche
// un item verrouille cet item précis — le magasin garde un accès libre et sans
// connexion sur tout le reste de l'audit, mais ne peut plus retoucher CET item
// tant qu'un AR/Olivier authentifié ne l'a pas explicitement déverrouillé
// (route /kaizen-lock) ou que le mois suivant ne remette l'audit à zéro.
// Sans session valide, sessionAr est null (comportement magasin inchangé).
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
// 25/11/2026 (cas Victor Hugo) : un magasin ne coche que l'audit du mois en cours (heure de Paris) ;
// une page restée ouverte depuis le mois précédent enregistrait dans l'ancien audit.
if (!sessionAr && mois !== parisTodayIso().slice(0, 7)) {
return jsonError('Nous avons changé de mois : recharge la page pour ouvrir l\'audit du mois en cours.', 409, corsHeaders);
}

try {
const stores = await getMagasinsServerSide();
const store = stores.find(s => s.code === magasin_code);
if (!store) return jsonError('Magasin inconnu', 404, corsHeaders);

const existing = await env.DB.prepare(
`SELECT * FROM kaizen_audits WHERE magasin_code = ? AND mois = ?`
).bind(magasin_code, mois).first();

if (existing && existing.closed) {
return jsonError('Cet audit est clôturé, il ne peut plus être modifié', 409, corsHeaders);
}

const itemsState = existing ? JSON.parse(existing.items_json) : {};

const currentItem = itemsState[item_id];
if (currentItem && currentItem.locked && !sessionAr) {
const parDepuis = currentItem.locked_by ? `par ${currentItem.locked_by} ` : '';
const depuisLe = currentItem.locked_at ? `le ${currentItem.locked_at.slice(0, 10)} ` : '';
return jsonError(`Cet item a été verrouillé ${parDepuis}${depuisLe}lors d'une visite de contrôle — seul un animateur réseau authentifié peut le déverrouiller.`, 423, corsHeaders);
}

itemsState[item_id] = {
checked: !!checked,
// Identité fiable quand authentifié (issue de la session vérifiée, pas du
// champ texte libre) ; sinon comportement magasin inchangé (prénom saisi).
controleur: sessionAr || controleur,
checked_at: new Date().toISOString(),
locked: !!sessionAr,
locked_by: sessionAr || null,
locked_at: sessionAr ? new Date().toISOString() : null,
};

const zones = await getKaizenReferentiel();
const itemsApplicables = kaizenItemsApplicables(zones, store.concept);
const { score, scoreMax } = kaizenComputeScore(itemsState, itemsApplicables);

if (existing) {
await env.DB.prepare(
`UPDATE kaizen_audits SET items_json = ?, score = ?, score_max = ?, updated_at = datetime('now') WHERE id = ?`
).bind(JSON.stringify(itemsState), score, scoreMax, existing.id).run();
} else {
await env.DB.prepare(
`INSERT INTO kaizen_audits (magasin_code, mois, items_json, score, score_max) VALUES (?, ?, ?, ?, ?)`
).bind(magasin_code, mois, JSON.stringify(itemsState), score, scoreMax).run();
}

return new Response(JSON.stringify({ ok: true, score, score_max: scoreMax, locked: !!sessionAr }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} catch (e) {
return jsonError('Erreur sauvegarde audit Kaizen : ' + String(e), 500, corsHeaders);
}
}

// Déverrouillage (ou verrouillage manuel sans toucher checked/controleur) d'un
// item — toujours réservé à un AR/Olivier authentifié. Utilisée principalement
// pour rendre un item verrouillé à nouveau modifiable par le magasin, sans que
// l'AR ait besoin de re-cocher/décocher l'item pour ça.
if (url.pathname === '/kaizen-lock') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (!sessionAr) return jsonError('Session animateur réseau requise pour verrouiller/déverrouiller un item', 401, corsHeaders);

const { magasin_code, mois, item_id, locked } = await request.json();
if (!magasin_code || !mois || !item_id || typeof locked !== 'boolean') {
return jsonError('Payload invalide : magasin_code, mois, item_id et locked (booléen) requis', 400, corsHeaders);
}

try {
const existing = await env.DB.prepare(
`SELECT * FROM kaizen_audits WHERE magasin_code = ? AND mois = ?`
).bind(magasin_code, mois).first();
if (!existing) return jsonError('Aucun audit trouvé pour ce magasin/mois', 404, corsHeaders);
if (existing.closed) return jsonError('Cet audit est clôturé, il ne peut plus être modifié', 409, corsHeaders);

const itemsState = JSON.parse(existing.items_json);
if (!itemsState[item_id]) return jsonError('Aucun contrôle existant pour cet item', 404, corsHeaders);

itemsState[item_id] = {
...itemsState[item_id],
locked,
locked_by: locked ? sessionAr : null,
locked_at: locked ? new Date().toISOString() : null,
};

await env.DB.prepare(
`UPDATE kaizen_audits SET items_json = ?, updated_at = datetime('now') WHERE id = ?`
).bind(JSON.stringify(itemsState), existing.id).run();

return new Response(JSON.stringify({ ok: true, locked }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} catch (e) {
return jsonError('Erreur verrouillage item Kaizen : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/kaizen-photo' && request.method === 'POST') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.KAIZEN_PHOTOS) return jsonError('Bucket R2 non lié au Worker (binding KAIZEN_PHOTOS manquant)', 500, corsHeaders);

const key = url.searchParams.get('key');
const code = url.searchParams.get('code');
if (!key || !code) return jsonError('Paramètres key et code requis', 400, corsHeaders);
if (!key.startsWith(code + '/')) return jsonError('Clé photo invalide pour ce magasin', 400, corsHeaders);

try {
const contentType = request.headers.get('Content-Type') || 'image/jpeg';
const bytes = await request.arrayBuffer();
await env.KAIZEN_PHOTOS.put(key, bytes, { httpMetadata: { contentType } });
return new Response(JSON.stringify({ ok: true, key }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} catch (e) {
return jsonError('Erreur upload photo Kaizen : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/kaizen-photo' && request.method === 'GET') {
if (!env.KAIZEN_PHOTOS) return jsonError('Bucket R2 non lié au Worker (binding KAIZEN_PHOTOS manquant)', 500, corsHeaders);

const key = url.searchParams.get('key');
if (!key) return jsonError('Paramètre key requis', 400, corsHeaders);

try {
const object = await env.KAIZEN_PHOTOS.get(key);
if (!object) return jsonError('Photo introuvable', 404, corsHeaders);
return new Response(object.body, {
status: 200,
headers: { 'Content-Type': object.httpMetadata?.contentType || 'image/jpeg', ...corsHeaders },
});
} catch (e) {
return jsonError('Erreur lecture photo Kaizen : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/kaizen-historique') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);

const code = url.searchParams.get('code');
if (!code) return jsonError('Paramètre code requis', 400, corsHeaders);

try {
const { results } = await env.DB.prepare(
`SELECT mois, score, score_max, closed, imported FROM kaizen_audits WHERE magasin_code = ? ORDER BY mois DESC LIMIT 12`
).bind(code).all();

const anneeCourante = new Date().getFullYear().toString();
const cumulAnnuel = Math.round(
results.filter(r => r.mois.startsWith(anneeCourante)).reduce((s, r) => s + (r.score || 0), 0) * 10
) / 10;

return new Response(JSON.stringify({ ok: true, historique: results, cumul_annuel: cumulAnnuel }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} catch (e) {
return jsonError('Erreur historique Kaizen : ' + String(e), 500, corsHeaders);
}
}

// Import ponctuel de l'historique Kaizen pré-app (Google Forms / Excel, sans
// détail par item — score global seulement). Réservé à Olivier (session ALL).
// Chaque ligne importée est marquée `imported = 1` pour pouvoir tout annuler
// proprement via /kaizen-import-historique-rollback. N'écrase JAMAIS un mois
// déjà présent en base (natif ou déjà importé) — uniquement les mois absents.
const KZ_IMPORT_ALIASES = { '001046M': '1046', 'P01001': '1001' };

if (url.pathname === '/kaizen-import-historique') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (sessionAr !== 'ALL') return jsonError('Réservé à Olivier', 403, corsHeaders);

try {
const body = await request.json();
const rows = Array.isArray(body.rows) ? body.rows : [];
if (!rows.length) return jsonError('Aucune ligne à importer', 400, corsHeaders);

const stores = await getMagasinsServerSide();
const magasinsCodes = new Set(stores.map(s => s.code));

const parsed = [];
const rejected = [];
for (const row of rows) {
let code = row.code === null || row.code === undefined ? '' : String(row.code).trim();
if (KZ_IMPORT_ALIASES[code]) code = KZ_IMPORT_ALIASES[code];
const dateAudit = String(row.dateAudit || '').trim();
const score = Number(row.score);
const prenom = String(row.prenom || '').trim();

if (!code) { rejected.push({ code: row.code, dateAudit, prenom, score: row.score, raison: 'code magasin manquant' }); continue; }
if (!magasinsCodes.has(code)) { rejected.push({ code, dateAudit, prenom, score: row.score, raison: 'code magasin inconnu de magasins.csv' }); continue; }
const mois = /^\d{4}-\d{2}-\d{2}$/.test(dateAudit) ? dateAudit.slice(0, 7) : null;
if (!mois) { rejected.push({ code, dateAudit, prenom, score: row.score, raison: 'date invalide' }); continue; }
if (!Number.isFinite(score) || score < 0 || score > 50) { rejected.push({ code, mois, prenom, score: row.score, raison: 'score invalide' }); continue; }

parsed.push({ code, mois, score, prenom, dateAudit });
}

// Dédoublonnage (magasin, mois) : la ligne avec la date d'audit la plus
// récente est conservée (représente l'état le plus abouti de l'audit ce mois-là).
const byKey = new Map();
for (const p of parsed) {
const key = p.code + '|' + p.mois;
const existing = byKey.get(key);
if (!existing || p.dateAudit > existing.dateAudit) byKey.set(key, p);
}
const deduped = [...byKey.values()];

const { results: existingRows } = await env.DB.prepare(`SELECT magasin_code, mois FROM kaizen_audits`).all();
const existingKeys = new Set(existingRows.map(r => r.magasin_code + '|' + r.mois));

let inserted = 0, skippedExisting = 0;
const skippedDetails = [];
const stmts = [];
for (const p of deduped) {
const key = p.code + '|' + p.mois;
if (existingKeys.has(key)) { skippedExisting++; skippedDetails.push({ code: p.code, mois: p.mois }); continue; }
const itemsJson = JSON.stringify({ _imported: true, _source: 'historique_kaizen.xlsx', _controleur: p.prenom });
stmts.push(env.DB.prepare(
`INSERT INTO kaizen_audits (magasin_code, mois, items_json, score, score_max, closed, closed_at, imported)
VALUES (?, ?, ?, ?, 50, 1, datetime('now'), 1)`
).bind(p.code, p.mois, itemsJson, p.score));
inserted++;
}
for (let i = 0; i < stmts.length; i += 400) {
await env.DB.batch(stmts.slice(i, i + 400));
}

return new Response(JSON.stringify({
ok: true,
totalLignes: rows.length,
importables: parsed.length,
dedupliques: deduped.length,
inserted,
skippedExisting,
skippedDetails,
rejected,
}), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
} catch (e) {
return jsonError('Erreur import historique Kaizen : ' + String(e), 500, corsHeaders);
}
}

// ── Jours attendus (26/09) — préremplissage du champ "jours ouvrés" de PEDLV
// avec le calendrier réseau. GET ?mois=YYYY-MM&date=YYYY-MM-DD&code=XXXX
// (date = date d'extraction → jours écoulés ; code → règle Alsace-Moselle).
if (url.pathname === '/jours-ouvres' && request.method === 'GET') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
const mois = url.searchParams.get('mois') || '';
if (!/^\d{4}-\d{2}$/.test(mois)) return jsonError('Paramètre mois invalide (YYYY-MM)', 400, corsHeaders);
const date = url.searchParams.get('date') || '';
const code = (url.searchParams.get('code') || '').trim();
let alsaceMoselle = false, calendrier;
if (code) {
const stores = await getMagasinsServerSide();
const st = stores.find(s => s.code === code || s.code.replace(/^0+/, '') === code.replace(/^0+/, ''));
alsaceMoselle = !!(st && st.alsaceMoselle);
calendrier = calendrierMagasin(st);
}
const fermSet = fermeturesReseauSet(await getFermeturesReseau(env));
const joursMois = compterJoursAttendus(mois, alsaceMoselle, fermSet, undefined, calendrier);
const joursEcoules = /^\d{4}-\d{2}-\d{2}$/.test(date) && date.startsWith(mois)
? compterJoursAttendus(mois, alsaceMoselle, fermSet, date, calendrier) : null;
return new Response(JSON.stringify({ ok: true, mois, joursMois, joursEcoules, alsaceMoselle }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}

// ── Fermetures réseau (26/09) — Kippour ou toute autre fermeture de tous les
// magasins, gérées par Olivier depuis bilan-passage/import.html.
// GET liste · POST {intitule, date_debut, nb_jours, pays?} ajout (pays vide ou TOUS = tous les pays) · POST {deleteId} suppression.
if (url.pathname === '/fermetures-reseau') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (sessionAr !== 'ALL') return jsonError('Réservé à Olivier', 403, corsHeaders);
try {
if (request.method === 'POST') {
const body = await request.json();
if (body.deleteId != null) {
await env.DB.prepare(`DELETE FROM fermetures_reseau WHERE id = ?`).bind(parseInt(body.deleteId, 10)).run();
} else {
const intitule = String(body.intitule || '').trim().slice(0, 120);
const dateDebut = String(body.date_debut || '').trim();
const nbJours = parseInt(body.nb_jours, 10);
let paysF = String(body.pays || '').trim().toUpperCase().slice(0, 40); if (paysF === 'TOUS') paysF = '';
if (!intitule) return jsonError('Intitulé requis', 400, corsHeaders);
if (!/^\d{4}-\d{2}-\d{2}$/.test(dateDebut)) return jsonError('Date de début invalide', 400, corsHeaders);
if (!(nbJours >= 1 && nbJours <= 31)) return jsonError('Nombre de jours invalide (1 à 31)', 400, corsHeaders);
await assurerColonnePaysFermetures(env);
await env.DB.prepare(
`INSERT INTO fermetures_reseau (intitule, date_debut, nb_jours, created_at, pays) VALUES (?, ?, ?, ?, ?)`
).bind(intitule, dateDebut, nbJours, new Date().toISOString(), paysF).run();
}
}
const fermetures = await getFermeturesReseau(env);
return new Response(JSON.stringify({ ok: true, fermetures }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} catch (e) {
return jsonError('Erreur fermetures réseau : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/kaizen-import-historique-rollback') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.DB) return jsonError('Base D1 non liée au Worker', 500, corsHeaders);
const sessionAr = await verifyArSession(request.headers.get('X-AR-Session'));
if (sessionAr !== 'ALL') return jsonError('Réservé à Olivier', 403, corsHeaders);

try {
const { results } = await env.DB.prepare(`SELECT COUNT(*) as n FROM kaizen_audits WHERE imported = 1`).all();
const count = results[0]?.n || 0;
await env.DB.prepare(`DELETE FROM kaizen_audits WHERE imported = 1`).run();
return new Response(JSON.stringify({ ok: true, deleted: count }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} catch (e) {
return jsonError('Erreur suppression historique importé : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/kaizen-photo' && request.method === 'POST') {
const storeToken = request.headers.get('X-Store-Token');
if (storeToken !== STORE_SECRET) return jsonError('Non autorisé', 401, corsHeaders);
if (!env.KAIZEN_PHOTOS) return jsonError('Bucket R2 non lié au Worker (KAIZEN_PHOTOS)', 500, corsHeaders);

const code = url.searchParams.get('code');
const key = url.searchParams.get('key');
if (!code || !key) return jsonError('Paramètres code et key requis', 400, corsHeaders);
if (!key.startsWith(code + '/')) return jsonError('Clé invalide', 400, corsHeaders);

try {
const bytes = await request.arrayBuffer();
if (bytes.byteLength === 0) return jsonError('Fichier vide', 400, corsHeaders);
const contentType = request.headers.get('Content-Type') || 'image/jpeg';
await env.KAIZEN_PHOTOS.put(key, bytes, { httpMetadata: { contentType } });
return new Response(JSON.stringify({ ok: true, key }), {
status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} catch (e) {
return jsonError('Erreur upload photo : ' + String(e), 500, corsHeaders);
}
}

if (url.pathname === '/kaizen-photo' && request.method === 'GET') {
if (!env.KAIZEN_PHOTOS) return jsonError('Bucket R2 non lié au Worker (KAIZEN_PHOTOS)', 500, corsHeaders);
const key = url.searchParams.get('key');
if (!key) return jsonError('Paramètre key requis', 400, corsHeaders);

const obj = await env.KAIZEN_PHOTOS.get(key);
if (!obj) return new Response('Introuvable', { status: 404, headers: corsHeaders });

return new Response(obj.body, {
status: 200,
headers: {
'Content-Type': obj.httpMetadata?.contentType || 'image/jpeg',
'Cache-Control': 'public, max-age=300',
...corsHeaders,
},
});
}

// ============================================================
// NUTRITION LOG — Routes Jarvis (ajouté 2026-09-20)
// ============================================================

// Routes nutrition — CORS ouvert (*) car appelées depuis la PWA iPhone (origin variable)
const nutCors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Store-Token',
};

if (url.pathname.startsWith('/nutrition-log') && request.method === 'OPTIONS') {
  return new Response(null, { status: 204, headers: nutCors });
}

if (url.pathname === '/nutrition-log' && request.method === 'POST') {
  const _nt1 = request.headers.get('X-Store-Token') || '';
  if (!env.NUTRITION_KEY || _nt1 !== env.NUTRITION_KEY) return new Response(JSON.stringify({ error: 'Non autorise' }), { status: 401, headers: { 'Content-Type': 'application/json', ...nutCors } });
  let body;
  try { body = await request.json(); } catch { return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...nutCors } }); }
  const { type, name, date, checked } = body;
  if (!type || !name || !date) return new Response(JSON.stringify({ error: 'Champs manquants' }), { status: 400, headers: { 'Content-Type': 'application/json', ...nutCors } });
  if (!['meal', 'supplement'].includes(type)) return new Response(JSON.stringify({ error: 'type invalide' }), { status: 400, headers: { 'Content-Type': 'application/json', ...nutCors } });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return new Response(JSON.stringify({ error: 'Format date invalide' }), { status: 400, headers: { 'Content-Type': 'application/json', ...nutCors } });
  const userToken = _nt1.substring(0, 8);
  try {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM nutrition_log WHERE type = ? AND name = ? AND date = ? AND user_token = ?').bind(type, String(name), date, userToken),
      env.DB.prepare("INSERT INTO nutrition_log (type, name, date, checked, user_token, created_at) VALUES (?, ?, ?, ?, ?, datetime('now'))").bind(type, String(name), date, checked ? 1 : 0, userToken),
    ]);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json', ...nutCors } });
  } catch (err) {
    return new Response(JSON.stringify({ error: 'D1 error: ' + err.message }), { status: 500, headers: { 'Content-Type': 'application/json', ...nutCors } });
  }
}

if (url.pathname === '/nutrition-log/ping') {
  const _nt2 = request.headers.get('X-Store-Token') || '';
  if (!env.NUTRITION_KEY || _nt2 !== env.NUTRITION_KEY) return new Response(JSON.stringify({ error: 'Non autorise' }), { status: 401, headers: { 'Content-Type': 'application/json', ...nutCors } });
  try {
    const result = await env.DB.prepare('SELECT COUNT(*) as cnt FROM nutrition_log').first();
    return new Response(JSON.stringify({ ok: true, rows: result.cnt }), { status: 200, headers: { 'Content-Type': 'application/json', ...nutCors } });
  } catch (err) {
    return new Response(JSON.stringify({ error: 'D1 error: ' + err.message }), { status: 500, headers: { 'Content-Type': 'application/json', ...nutCors } });
  }
}

if (url.pathname === '/nutrition-log/summary') {
  const _nt3 = request.headers.get('X-Store-Token') || '';
  if (!env.NUTRITION_KEY || _nt3 !== env.NUTRITION_KEY) return new Response(JSON.stringify({ error: 'Non autorise' }), { status: 401, headers: { 'Content-Type': 'application/json', ...nutCors } });
  const date = url.searchParams.get('date') || new Date().toISOString().split('T')[0];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return new Response(JSON.stringify({ error: 'Format date invalide' }), { status: 400, headers: { 'Content-Type': 'application/json', ...nutCors } });
  try {
    const { results } = await env.DB.prepare('SELECT type, name, checked, created_at FROM nutrition_log WHERE date = ? ORDER BY type, created_at').bind(date).all();
    const meals = results.filter(r => r.type === 'meal');
    const supplements = results.filter(r => r.type === 'supplement');
    return new Response(JSON.stringify({
      date,
      meals: { total: meals.length, checked: meals.filter(r => r.checked).length, items: meals },
      supplements: { total: supplements.length, checked: supplements.filter(r => r.checked).length, items: supplements },
    }), { status: 200, headers: { 'Content-Type': 'application/json', ...nutCors } });
  } catch (err) {
    return new Response(JSON.stringify({ error: 'D1 error: ' + err.message }), { status: 500, headers: { 'Content-Type': 'application/json', ...nutCors } });
  }
}

// par défaut : relais SOAP (AuthRequest, SendMsgRequest, ...)
const body = await request.text();
const zimbraResponse = await fetch(ZIMBRA_SOAP_URL, {
method: 'POST',
headers: { 'Content-Type': 'application/json' },
body,
});
const text = await zimbraResponse.text();
return new Response(text, {
status: zimbraResponse.status,
headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
} catch (err) {
return new Response(JSON.stringify({ error: String(err) }), {
status: 502,
headers: { 'Content-Type': 'application/json', ...corsHeaders },
});
}
},

async scheduled(event, env, ctx) {
_suiviBinding = env.SUIVI || null; _suiviEnvDB = env.DB || null;
chargerClesSession(env);
await invaliderCalculs(env, false);
await chargerObjectifsReseauPedlv();
const cron = event.cron;
if (cron === '0 14 * * SUN' || cron === '0 7 * * SUN') {
ctx.waitUntil(withCronAlert(env, 'Com hebdo', () => sendComHebdo(env)));
} else if (cron === '0 20 * * SUN' || cron === '0 22 * * SUN') {
ctx.waitUntil(withCronAlert(env, 'Purge (données de plus de 24 mois)', () => purgeWeeklySources(env)));
} else if (cron === '0 6 * * SUN') {
// 29/09 : décalé du samedi au dimanche (beaucoup de magasins utilisent les
// outils le samedi). Trigger Cloudflare à passer de "0 6 * * SAT" à "0 6 * * SUN".
ctx.waitUntil(withCronAlert(env, 'Bilan hebdomadaire', () => sendWeeklyReport(env)));
ctx.waitUntil(withCronAlert(env, 'Relance visite', () => sendVisitReminders(env)));
} else if (cron === '0 8 1 * *') {
ctx.waitUntil(withCronAlert(env, 'Bilan mensuel', () => sendMonthlyReport(env)));
ctx.waitUntil(withCronAlert(env, 'Export mensuel éval équipe', () => envoyerExportMensuelEval(env)));
const clotureKaizen = withCronAlert(env, 'Clôture Kaizen', () => cloturerAuditsKaizen(env));
ctx.waitUntil(clotureKaizen);
// 03/10 : score de santé mensuel provisoire du mois écoulé, après la clôture Kaizen.
ctx.waitUntil(clotureKaizen.then(() => withCronAlert(env, 'Score de santé mensuel (provisoire)', () => calculerSanteMensuelProvisoireCron(env))));
ctx.waitUntil(withCronAlert(env, 'Rappel import RH', () => sendRhImportReminder(env)));
ctx.waitUntil(withCronAlert(env, 'Rappel Managers Leaders / Magasins d’Excellence', () => envoyerRappelMlme(env)));
} else if (cron === '0 7 25 * *' || cron === '0 8 25 * *') {
// 26/11/2026 : rappel de fin de mois aux AR le 25 à 9 h (heure de Paris) ; deux déclenchements, seul celui de 9 h envoie (été / hiver)
// 27/11/2026 : l'heure était lue « 09 h » (format français) → nombre invalide → rappel jamais envoyé ; seule la partie « heure » est prise.
const pH = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(event.scheduledTime || Date.now())).find(x => x.type === 'hour');
const hP = pH ? +pH.value : -1;
if (hP === 9) ctx.waitUntil(withCronAlert(env, 'Rappel de fin de mois aux AR', () => rappelFinDeMoisAR(env, false)));
} else if (cron === '0 4 * * MON' || cron === '0 4 * * WED' || cron === '0 4 * * FRI') {
ctx.waitUntil(withCronAlert(env, 'Refresh Google ratings', () => refreshGoogleRatings(env)));
} else {
console.error('Cron non reconnu, aucune action déclenchée:', cron);
ctx.waitUntil(zimbraSendMail(env, {
to: OLIVIER_EMAIL,
subject: `⚠️ Cron non reconnu sur zimbra-relay`,
bodyText: `Le trigger "${cron}" a déclenché scheduled() mais ne correspond à aucun job connu dans le code.\n\nÀ vérifier : la configuration des Cron Triggers (Cloudflare Dashboard → zimbra-relay → Triggers) a peut-être changé sans que le code ait été mis à jour en conséquence.`,
}).catch(e => console.error('Échec envoi alerte cron non reconnu:', e)));
}
}
};
export default GESTIONNAIRE_PRINCIPAL;

// ---------- Lien interne pour Suivi Stats (05/11/2026) ----------
// Accessible uniquement par une liaison de service (suivi-stats-api › RELAIS), jamais depuis internet.
// Suivi Stats y lit, côté serveur, les avis Google, le score santé et les bilans de passage, sans clé partagée
// ni session AR dans le navigateur : l'appel interne reprend les mêmes calculs que les routes HTTP, en vue réseau complète.
export class RelaisInterne extends WorkerEntrypoint {
async _appel(chemin) {
chargerClesSession(this.env);
const ses = await createArSession('ALL');
const req = new Request('https://relais.interne' + chemin, { headers: { 'X-Store-Token': STORE_SECRET, 'X-AR-Session': ses } });
const r = await GESTIONNAIRE_PRINCIPAL.fetch(req, this.env);
return r.json();
}
googleRatings() { return this._appel('/google-ratings'); }
cleUsage() { return this._appel('/cle-usage'); }
santeMensuel(mois) { return this._appel('/sante-mensuel?mois=' + encodeURIComponent(String(mois || ''))); }
// 08/11/2026 : score santé annuel à fin d'un mois (Suivi Stats : fiche magasin, dossier de visite)
santeAnnuel(mois) { const m = String(mois || ''); if (!/^\d{4}-\d{2}$/.test(m)) return { ok: false, error: 'Mois invalide' }; return this._appel('/sante-mensuel?annee=' + m.slice(0, 4) + '&jusqua=' + m); }
bilans(du, au) { return this._appel('/bilans?light=1&limit=1000&from=' + encodeURIComponent(String(du || '')) + '&to=' + encodeURIComponent(String(au || ''))); }
async kaizenCumul(mois) {
// Somme des points des audits Kaizen de l'année, de janvier au mois indiqué (AAAA-MM), par magasin
const m = String(mois || ''); if (!/^\d{4}-\d{2}$/.test(m)) return {};
const { results } = await this.env.DB.prepare('SELECT magasin_code AS code, SUM(score) AS total FROM kaizen_audits WHERE mois >= ? AND mois <= ? GROUP BY magasin_code').bind(m.slice(0, 4) + '-01', m).all();
const out = {}; (results || []).forEach(r => { if (r.code) out[String(r.code)] = Math.round((r.total || 0) * 10) / 10; });
return out;
}
async salairesRenta(annee, typesAbsence) {
// 17/12/2026 : renta salariale individuelle (Suivi Stats). Lien INTERNE uniquement (jamais une route publique) :
//  - salaire au temps de travail par matricule (tableau de salaires de l'entretien annuel) ;
//  - jours d'absence NON PAYÉES par Optical Center (types donnés par Suivi Stats) et jours de référence, d'après l'agenda RH importé de l'année.
// Suivi Stats n'en garde ni la valeur ni le salaire : il calcule un pourcentage et une couleur.
try {
const { results } = await this.env.DB.prepare('SELECT matricule, data_json FROM ea_salaires').all();
const out = {};
for (const r of (results || [])) { try { const d = JSON.parse(r.data_json); const v = Number(d.salaireTps != null ? d.salaireTps : d.salaire39); if (v > 0) out[String(r.matricule)] = Math.round(v * 100) / 100; } catch (e) { } }
const absences = {}; let moisAgenda = 0;
try {
const a = String(annee || new Date().getFullYear());
const types = new Set((typesAbsence || []).map(t => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()));
const rows = ((await this.env.DB.prepare('SELECT mois, matricule, calendaires, jours_json FROM ea_agenda_jours WHERE mois >= ? AND mois <= ?').bind(a + '-01', a + '-12').all()).results || []);
const vus = new Set();
for (const x of rows) {
vus.add(x.mois);
const m = String(x.matricule).replace(/^0+(?=\d)/, '');
const o = absences[m] = absences[m] || { jours: 0, ref: 0 };
o.ref += (Number(x.calendaires) || 0) * 5 / 7;
let j; try { j = JSON.parse(x.jours_json); } catch (e) { j = {}; }
for (const [col, n] of Object.entries(j || {})) { const k = String(col).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); if (types.has(k)) o.jours += Number(n) || 0; }
}
moisAgenda = vus.size;
} catch (e) { /* agenda RH pas encore importé : pas d'ajustement d'absences */ }
return { ok: true, salaires: out, absences, moisAgenda };
} catch (e) { return { ok: false, error: String(e && e.message || e), salaires: {}, absences: {}, moisAgenda: 0 }; }
}
async rhGenre(mois) {
// Hommes / femmes par magasin d'après le dernier import RH (bilan-passage) au plus tard au mois indiqué ; multi-sites au prorata
const m = String(mois || ''); if (!/^\d{4}-\d{2}$/.test(m)) return { mois: null, magasins: {} };
const { results } = await this.env.DB.prepare(`SELECT es.mois AS mois, es.code_site AS code, em.genre AS genre, SUM(es.poids) AS n
FROM rh_effectif_site_mensuel es JOIN rh_effectif_mensuel em ON em.mois = es.mois AND em.matricule = es.matricule
WHERE es.site_reconnu = 1 AND es.mois = (SELECT MAX(mois) FROM rh_effectif_site_mensuel WHERE mois <= ?)
GROUP BY es.mois, es.code_site, em.genre`).bind(m).all();
const out = {}; let moisRh = null;
for (const r of (results || [])) {
moisRh = r.mois; const g = String(r.genre || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const o = out[String(r.code)] = out[String(r.code)] || { femmes: 0, hommes: 0, autres: 0 };
if (/^(f|femme|feminin|mme|madame)/.test(g)) o.femmes += r.n || 0; else if (/^(h|m|homme|masculin|monsieur)/.test(g)) o.hommes += r.n || 0; else o.autres += r.n || 0;
}
return { mois: moisRh, magasins: out };
}
async rhAbsenteisme(mois) {
// 20/11/2026 : absentéisme cumulé de janvier au mois indiqué, par magasin, pour les cockpits Suivi Stats.
// MÊME définition que la dimension « absentéisme » du score santé : jours des motifs du groupe A (RH_GROUPE_A_COLS,
// longue durée incluse) / jours ouvrés théoriques, pondérés par site (multi-sites). Seuls les totaux de jours sont
// transmis (aucune donnée individuelle) ; Suivi Stats recalcule le taux à chaque niveau (magasin, AR, groupe).
const m = String(mois || ''); if (!/^\d{4}-\d{2}$/.test(m)) return { moisRh: [], magasins: {} };
const { results } = await this.env.DB.prepare(`SELECT es.mois AS mois, es.code_site AS code, SUM(a.jours_groupe_a * es.poids) AS ga, SUM(a.jours_ouvres_theoriques * es.poids) AS th
FROM rh_effectif_site_mensuel es JOIN rh_agenda_mensuel a ON a.mois = es.mois AND a.matricule = es.matricule
WHERE es.site_reconnu = 1 AND es.mois >= ? AND es.mois <= ? GROUP BY es.mois, es.code_site`).bind(m.slice(0, 4) + '-01', m).all();
const out = {}, moisVus = new Set();
for (const r of (results || [])) {
moisVus.add(r.mois);
const o = out[String(r.code)] = out[String(r.code)] || { absence: 0, theorique: 0, nbMois: 0 };
o.absence += r.ga || 0; o.theorique += r.th || 0; o.nbMois++;
}
for (const c in out) { out[c].absence = Math.round(out[c].absence * 100) / 100; out[c].theorique = Math.round(out[c].theorique * 100) / 100; }
return { moisRh: [...moisVus].sort(), magasins: out, motifs: RH_GROUPE_A_COLS };
}
async iddigitalEnvoyer(type, code, pdfB64, nomFichier) {
try { return await iddEnvoyer(this.env, type, code, pdfB64, nomFichier); }
catch (e) { return { ok: false, code, erreur: String(e && e.message || e) }; }
}
async iddigitalTest() {
// Test de connexion IDdigital : connexion + liste des magasins accessibles ; rien n'est envoyé aux écrans
try { const m = await iddMagasins(this.env); return { ok: true, base: m.base, variante: m.variante, nb: m.magasins.length, magasins: m.magasins.slice(0, 400), brut: m.brut }; }
catch (e) { return { ok: false, erreur: String(e && e.message || e), essais: e && e.essais ? e.essais : null }; }
}
// 26/11/2026 : écran « Anomalies » de Suivi Stats (contrôle quotidien) — ce qu'un magasin aurait sinon signalé lui-même
// (cas Vélizy, Victor Hugo, 1056, Écoles). Lecture seule.
async anomalies() {
chargerClesSession(this.env); _suiviBinding = this.env.SUIVI || null; _suiviEnvDB = this.env.DB || null;
const env = this.env, mois = parisTodayIso().slice(0, 7), items = [];
const stores = await getMagasinsServerSide(); const st = {}; stores.forEach(x => st[String(x.code)] = x);
// Anomalies déjà vues par Olivier (« Vu, rien à faire ») : masquées
await env.DB.prepare(`CREATE TABLE IF NOT EXISTS anomalies_vues (cle TEXT PRIMARY KEY, par TEXT, le TEXT DEFAULT (datetime('now')))`).run();
const vues = new Set(((await env.DB.prepare('SELECT cle FROM anomalies_vues').all()).results || []).map(r => r.cle));
const ajoute = (type, code, detail, action, extra, cle) => { if (vues.has(cle)) return; const x = st[String(code)] || {}; items.push(Object.assign({ cle, type, code: String(code), libelle: x.libelle || '', animateur: x.animateur || '', detail, action }, extra || {})); };
const fr = d => d ? String(d).slice(8, 10) + '/' + String(d).slice(5, 7) + '/' + String(d).slice(0, 4) : '';
// 1. Audits Kaizen d'un mois passé jamais clôturés (page restée ouverte, audit créé après la clôture du 1er)
try { const { results } = await env.DB.prepare(`SELECT id, magasin_code, mois, score, score_max, created_at FROM kaizen_audits WHERE closed = 0 AND mois < ? ORDER BY mois`).bind(mois).all();
(results || []).forEach(r => ajoute('kaizen_non_cloture', r.magasin_code, `Audit Kaizen « ${r.mois} » (${r.score}/${r.score_max}) créé le ${fr(r.created_at)}, jamais clôturé ni compté`, `D1 : SELECT id, mois, score, closed, created_at FROM kaizen_audits WHERE magasin_code = '${r.magasin_code}' ORDER BY mois DESC;`, { id: r.id, actionLecteur: 'Signalé à Olivier (audit à reclasser)' }, 'kaizen:' + r.id)); } catch (e) {}
// 2. Entretiens et lancements ENVOYÉS ce mois-ci mais datés d'un mois antérieur : à vérifier (un entretien réellement
// fait le 30 et saisi le 2 est juste ; un brouillon du 31 envoyé en novembre ne l'est pas). Les mois passés sont figés.
const depuis = mois + '-01';
try { const { results } = await env.DB.prepare(`SELECT id, magasin_code, type, collaborateur_nom, date, created_at FROM entretiens_manager WHERE created_at >= ? AND substr(date, 1, 7) < substr(created_at, 1, 7)`).bind(depuis).all();
(results || []).forEach(r => ajoute('entretien_date_passee', r.magasin_code, `Entretien ${r.type} (${r.collaborateur_nom || '?'}) daté du ${fr(r.date)}, envoyé le ${fr(r.created_at)} : compte pour ${r.date.slice(5, 7)}/${r.date.slice(0, 4)}. À vérifier : s'il a vraiment eu lieu ce jour-là, rien à faire`, `D1 : UPDATE entretiens_manager SET date = substr(created_at, 1, 10) WHERE id = ${r.id};`, { id: r.id, actionLecteur: 'Vérifier la date avec le manager et la signaler à Olivier si elle est fausse' }, 'ent:' + r.id)); } catch (e) {}
try { const { results } = await env.DB.prepare(`SELECT id, magasin_code, date, created_at FROM lancements_journee WHERE created_at >= ? AND substr(date, 1, 7) < substr(created_at, 1, 7)`).bind(depuis).all();
(results || []).forEach(r => ajoute('lancement_date_passee', r.magasin_code, `Lancement de journée daté du ${fr(r.date)}, envoyé le ${fr(r.created_at)} : à vérifier`, `D1 : UPDATE lancements_journee SET date = substr(created_at, 1, 10) WHERE id = ${r.id};`, { id: r.id, actionLecteur: 'Vérifier la date avec le manager et la signaler à Olivier si elle est fausse' }, 'lanc:' + r.id)); } catch (e) {}
// 3. Entretiens du mois non comptés (hors Écoute & Feedback et 2e entretien d'un même collaborateur, voulus)
// 4. Absences longue durée déclarées au bilan mais collaborateur vu en entretien
try { const map = await getEntretiensLancementsMap(env, mois);
for (const [code, e] of Object.entries(map || {})) {
(e.nonComptes || []).filter(x => /matricule|effectif RH/.test(x.raison)).forEach(x => ajoute('entretien_non_compte', code, `Entretien de ${x.nom} du ${fr(x.date)} non compté : ${x.raison}`, /matricule/.test(x.raison) ? 'Le manager doit choisir le collaborateur dans la liste (pas de saisie à la main)' : 'Vérifier l’export RH du magasin (import RH dans bilan-passage)', null, 'nc:' + code + ':' + x.date + ':' + x.nom));
if (e.nbLdVus) ajoute('ld_contredite', code, `${e.nbLdVus} collaborateur(s) déclaré(s) en absence longue durée au dernier bilan mais vu(s) en entretien ce mois-ci`, 'L’AR corrige l’absence longue durée au prochain bilan de passage', null, 'ld:' + code + ':' + mois);
} } catch (e) {}
// 5. Brouillons Suivi magasin d'un mois passé jamais envoyés
try { const { results } = await env.DB.prepare(`SELECT id, magasin_code, ecran, libelle, cree_par, created_at FROM brouillons_suivi WHERE substr(created_at, 1, 7) < ?`).bind(mois).all();
(results || []).forEach(r => ajoute('brouillon_ancien', r.magasin_code, `Brouillon « ${r.libelle || r.ecran} » (${r.cree_par || '?'}) commencé le ${fr(r.created_at)} et jamais envoyé`, `${r.cree_par || 'Son auteur'} l’envoie (la date sera mise au jour de l’envoi) ou le supprime`, null, 'br:' + r.id)); } catch (e) {}
return { ok: true, mois, genereLe: new Date().toISOString(), items };
}
async rappelFinDeMoisAR(test) { return rappelFinDeMoisAR(this.env, test !== false); }
async anomalieVue(cle, par) {
const c = String(cle || '').slice(0, 300); if (!c) return { ok: false, erreur: 'clé absente' };
await this.env.DB.prepare(`CREATE TABLE IF NOT EXISTS anomalies_vues (cle TEXT PRIMARY KEY, par TEXT, le TEXT DEFAULT (datetime('now')))`).run();
await this.env.DB.prepare('INSERT OR REPLACE INTO anomalies_vues (cle, par) VALUES (?, ?)').bind(c, String(par || '')).run();
return { ok: true };
}
// 29/11/2026 : renvoi de la com hebdo d'un animateur depuis Suivi Stats (Diffusion), réservé à Olivier
async comHebdoArs() {
_suiviBinding = this.env.SUIVI || null; _suiviEnvDB = this.env.DB || null;
return [...new Set((await getMagasinsServerSide()).map(s => s.animateur).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'fr'));
}
async comHebdoRelancer(ar) {
_suiviBinding = this.env.SUIVI || null; _suiviEnvDB = this.env.DB || null; chargerClesSession(this.env);
if (!ar) throw new Error('Choisir un animateur');
// '__RESEAU__' = le message « réseau complet » d'Olivier seul (sans renvoyer les animateurs)
const r = ar === '__RESEAU__' ? await sendComHebdo(this.env, null, null, true)
: String(ar).startsWith('__DEST__:') ? await sendComHebdo(this.env, null, null, false, String(ar).slice(9))
: await sendComHebdo(this.env, null, String(ar));
return { ok: !(r.failures || []).length, failures: r.failures || [] };
}
async remplacementsListe() {
_suiviBinding = this.env.SUIVI || null; _suiviEnvDB = this.env.DB || null;
await tableRemplacements(this.env.DB);
const { results } = await this.env.DB.prepare('SELECT id, remplacant, remplace, du, au, motif, cree_le FROM ar_remplacements ORDER BY du DESC LIMIT 200').all();
const ars = [...new Set((await getMagasinsServerSide()).flatMap(s => [s.animateur, s.arSiege]).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'fr'));
return { remplacements: results || [], ars, aujourdhui: jourParis() };
}
async remplacementAjouter(o) {
await tableRemplacements(this.env.DB);
const r = { remplacant: String(o.remplacant || '').trim(), remplace: String(o.remplace || '').trim(), du: String(o.du || ''), au: String(o.au || ''), motif: String(o.motif || '').slice(0, 200) };
if (!r.remplacant || !r.remplace || r.remplacant === r.remplace) throw new Error('Choisir deux animateurs différents');
if (!/^\d{4}-\d{2}-\d{2}$/.test(r.du) || !/^\d{4}-\d{2}-\d{2}$/.test(r.au) || r.au < r.du) throw new Error('Dates invalides');
await this.env.DB.prepare('INSERT INTO ar_remplacements (remplacant, remplace, du, au, motif) VALUES (?, ?, ?, ?, ?)').bind(r.remplacant, r.remplace, r.du, r.au, r.motif).run();
await chargerRemplacements(this.env.DB, true);
return { ok: true };
}
async remplacementSupprimer(id) {
await tableRemplacements(this.env.DB);
await this.env.DB.prepare('DELETE FROM ar_remplacements WHERE id = ?').bind(+id).run();
await chargerRemplacements(this.env.DB, true);
return { ok: true };
}
async listePins() {
chargerClesSession(this.env); _suiviBinding = this.env.SUIVI || null; _suiviEnvDB = this.env.DB || null;
await pinTable(this.env);
const { results } = await this.env.DB.prepare('SELECT code, version, cree_le, envoye_a, derniere_connexion, nb_connexions FROM magasin_pins').all();
const idx = {}; (results || []).forEach(r => idx[r.code] = r);
return (await getMagasinsServerSide()).map(s => ({ code: s.code, libelle: s.libelle, email: s.email || '', animateur: s.animateur || '', pin: idx[s.code] ? { version: idx[s.code].version, creeLe: idx[s.code].cree_le, envoyeA: idx[s.code].envoye_a, derniereConnexion: idx[s.code].derniere_connexion || null, nbConnexions: idx[s.code].nb_connexions || 0 } : null }));
}
async genererPins(codes, envoyer) {
chargerClesSession(this.env); _suiviBinding = this.env.SUIVI || null; _suiviEnvDB = this.env.DB || null;
return genererPinsMagasins(this.env, codes, envoyer !== false);
}
}