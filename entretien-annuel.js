// Entretien annuel (janvier) : salaires importés (réservés à Olivier), résultats de l'année lus dans Suivi Stats,
// calcul des augmentations. Module appelé par worker.js pour les chemins /entretien-annuel/*.
// Étape 1 (4 décembre 2026) : tout est réservé à la session AR « ALL » (Olivier). Le manager ne voit jamais un salaire.
// Données : table D1 ea_salaires (une ligne par matricule, remplacée à chaque import).

import { calculer, POSTE_EXCEL } from './entretien-annuel-calcul.js';
import { resultatsPersonne, CIBLES } from './entretien-annuel-criteres.js';

const mat = v => { const s = String(v == null ? '' : v).trim().replace(/\.0+$/, '').replace(/^0+(?=\d)/, ''); return /^\d+$/.test(s) ? s : null; };
const num = v => { if (v === '' || v == null) return null; const n = Number(String(v).replace(/[\s  ]/g, '').replace(',', '.')); return Number.isFinite(n) ? n : null; };
const txt = (v, max = 80) => String(v == null ? '' : v).trim().slice(0, max);

async function schema(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_salaires (matricule TEXT PRIMARY KEY, data_json TEXT NOT NULL, maj_le TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS ea_objectifs (code TEXT PRIMARY KEY, nb INTEGER NOT NULL, maj_le TEXT)').run();
}

// ctx : { request, env, url, corsHeaders, suivi, verifierAr, storeSecret }
export async function traiterEntretienAnnuel(ctx) {
  const { request, env, url } = ctx;
  const chemin = url.pathname.replace(/^\/entretien-annuel\//, '');
  const rep = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...ctx.corsHeaders } });
  if (!env.DB) return rep({ ok: false, error: 'Base D1 non liée au Worker' }, 500);
  const admin = async () => {
    if (request.headers.get('X-Store-Token') !== ctx.storeSecret) return false;
    try { return (await ctx.verifierAr(request.headers.get('X-AR-Session'))) === 'ALL'; } catch (e) { return false; }
  };
  if (!(await admin())) return rep({ ok: false, error: 'Réservé à Olivier : connecte-toi.' }, 401);

  try {
    await schema(env.DB);

    // Import du tableau de salaires (lignes déjà lues par la page à partir de l'Excel) — remplace l'import précédent
    if (chemin === 'salaires-import' && request.method === 'POST') {
      const b = await request.json();
      const lignes = Array.isArray(b.lignes) ? b.lignes : [];
      const garde = [], vus = new Set();
      for (const l of lignes) {
        const m = mat(l.matricule); if (!m || vus.has(m)) continue; vus.add(m);
        garde.push({ matricule: m, nom: txt(l.nom), prenom: txt(l.prenom), magasin: txt(l.magasin), posteExcel: txt(l.poste, 40), heures: num(l.heures), salaire39: num(l.salaire39), salaireTps: num(l.salaireTps), primeObj: num(l.primeObj) });
      }
      if (!garde.length) return rep({ ok: false, error: 'Aucune ligne exploitable (matricule + salaire)' }, 400);
      const maj = new Date().toISOString();
      await env.DB.prepare('DELETE FROM ea_salaires').run();
      for (let i = 0; i < garde.length; i += 50) {
        await env.DB.batch(garde.slice(i, i + 50).map(g => env.DB.prepare('INSERT INTO ea_salaires (matricule, data_json, maj_le) VALUES (?, ?, ?)').bind(g.matricule, JSON.stringify(g), maj)));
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

    if (chemin === 'etat' && request.method === 'GET') {
      const r = await env.DB.prepare('SELECT COUNT(*) AS nb, MAX(maj_le) AS maj FROM ea_salaires').first();
      const o = await env.DB.prepare('SELECT COUNT(*) AS nb, MAX(maj_le) AS maj FROM ea_objectifs').first();
      return rep({ ok: true, salaires: r ? r.nb : 0, maj: r ? r.maj : null, objectifs: o ? o.nb : 0, majObjectifs: o ? o.maj : null, cibles: CIBLES });
    }

    // Calcul pour tout le réseau : résultats de l'année (Suivi Stats) + salaires importés
    if (chemin === 'calcul' && request.method === 'GET') {
      if (!ctx.suivi || typeof ctx.suivi.resultatsAnnuels !== 'function') return rep({ ok: false, error: 'Suivi Stats ne fournit pas encore les résultats annuels (fusionner suivi-stats PR n° 153)' }, 503);
      const res = await ctx.suivi.resultatsAnnuels();
      if (!res || !res.mois) return rep({ ok: false, error: 'Aucun mois enregistré dans Suivi Stats' }, 404);
      const sal = {};
      ((await env.DB.prepare('SELECT matricule, data_json FROM ea_salaires').all()).results || []).forEach(r => { try { sal[r.matricule] = JSON.parse(r.data_json); } catch (e) { } });
      const nbObj = {}; ((await env.DB.prepare('SELECT code, nb FROM ea_objectifs').all()).results || []).forEach(r => { nbObj[String(r.code)] = r.nb; });
      // Seules les succursales sont concernées (franchises hors périmètre) : filtre sur le type du référentiel
      const libelles = {}, succ = new Set(); let typesConnus = false;
      try { (await ctx.magasins()).forEach(m => { libelles[String(m.code)] = m.libelle || ''; if (m.type) typesConnus = true; if (m.type === 'Succursale') succ.add(String(m.code)); }); } catch (e) { }
      const filtrer = typesConnus && succ.size > 0;
      // Année incomplète : le CA cumulé est projeté à fin décembre (× 12 / mois écoulés) pour comparer à l'objectif annuel
      const nbMois = Math.min(12, Math.max(1, parseInt(String(res.mois).slice(5, 7), 10) || 12));
      const facteurCA = 12 / nbMois;
      const lignes = [], vus = new Set();
      for (const p of Object.values(res.personnes || {})) {
        const s = sal[p.matricule]; vus.add(p.matricule);
        const codes = filtrer ? (p.codes || []).filter(c => succ.has(String(c))) : (p.codes || []);
        if (filtrer && !codes.length) continue; // personne rattachée uniquement à des franchises ou à l'international
        const code = codes[0] || null, mag = code ? (res.magasins || {})[code] : null;
        const r = resultatsPersonne({ poste: p.poste, stats: p.stats }, mag, { facteurCA });
        if (code && nbObj[code] != null) r.nbObjectifs = nbObj[code]; // tableau d'Olivier : prioritaire sur le décompte automatique
        const c = calculer({ poste: p.poste || (s && POSTE_EXCEL[s.posteExcel]) || null, entree: p.entree, heures: s ? s.heures : null, salaire39: s ? s.salaire39 : null, salaireTpsTravail: s ? s.salaireTps : null, primeObj: s ? s.primeObj : null }, r);
        if (!s) c.alertes.push('Absent(e) du tableau de salaires');
        if (codes.length > 1) c.alertes.push('Plusieurs magasins (' + codes.join(', ') + ') : résultats du magasin ' + code);
        lignes.push({ matricule: p.matricule, nom: p.nom, prenom: p.prenom, poste: p.poste, entree: p.entree, codes, magasin: code ? (libelles[code] || code) : '', resultats: r, calcul: c, salaire: s ? { heures: s.heures, salaire39: s.salaire39, salaireTps: s.salaireTps, primeObj: s.primeObj } : null });
      }
      const sansRh = Object.values(sal).filter(s => !vus.has(s.matricule)).map(s => ({ matricule: s.matricule, nom: s.nom, prenom: s.prenom, magasin: s.magasin }));
      return rep({ ok: true, succursalesSeulement: filtrer, objectifsImportes: Object.keys(nbObj).length, mois: res.mois, annee: res.annee, nbMois, projection: nbMois < 12, cibles: CIBLES, lignes, sansRh });
    }

    return rep({ ok: false, error: 'Route inconnue' }, 404);
  } catch (e) {
    return rep({ ok: false, error: 'Erreur serveur : ' + String(e && e.message || e) }, 500);
  }
}
