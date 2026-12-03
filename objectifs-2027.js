// Objectifs 2027 : formulaire des managers (réunions managers), compteur en direct pour le diaporama,
// export réservé à Olivier. Module autonome, appelé par worker.js pour les chemins /objectifs-2027/*.
//
// Accès :
//  - formulaire (init, magasin, reponse, compteur) : « clé de réunion » = variable Cloudflare OBJ_CLE
//    (Workers & Pages › zimbra-relay › Settings › Variables). Sans cette variable, tout est refusé.
//    La clé est dans le QR code affiché en réunion ; elle protège notamment la liste des collaborateurs.
//  - export / suppression : session AR « ALL » (Olivier), comme /evaluation/export-reseau.
// Données : table D1 objectifs_2027 (une ligne par magasin, la dernière réponse remplace la précédente).

const MAX_TXT = 1500;

function sansAccent(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim(); }
function prenomDe(ar) {
  const t = String(ar || '').replace(/<.*?>/g, '').trim().split(/\s+/).filter(Boolean);
  if (!t.length) return '';
  // « Prénom NOM » (le NOM est en majuscules) ou « NOM Prénom » : on prend le mot qui n'est pas tout en majuscules
  const mixte = t.find(x => x !== x.toUpperCase());
  const p = mixte || t[0];
  return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
}
function cleOk(env, k) {
  const a = String((env && env.OBJ_CLE) || ''), b = String(k || '');
  if (a.length < 4 || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function schema(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS objectifs_2027 (code TEXT PRIMARY KEY, magasin TEXT, region TEXT, manager TEXT, data_json TEXT NOT NULL, cree_le TEXT, maj_le TEXT, nb_maj INTEGER DEFAULT 0)').run();
}
const num = v => { if (v === '' || v == null) return null; const n = Number(String(v).replace(/[\s  ]/g, '').replace(',', '.')); return Number.isFinite(n) ? n : null; };
const txt = v => String(v == null ? '' : v).replace(/\s+\n/g, '\n').trim().slice(0, MAX_TXT);
const arrondi = (v, d = 0) => v == null ? null : Math.round(v * Math.pow(10, d)) / Math.pow(10, d);

// ctx : { request, env, url, corsHeaders, magasins(), suivi, verifierAr }
export async function traiterObjectifs2027(ctx) {
  const { request, env, url } = ctx;
  const chemin = url.pathname.replace(/^\/objectifs-2027\//, '');
  const cors = chemin === 'compteur' ? { ...ctx.corsHeaders, 'Access-Control-Allow-Origin': '*' } : ctx.corsHeaders;
  const rep = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors } });
  if (!env.DB) return rep({ ok: false, error: 'Base D1 non liée au Worker' }, 500);

  const estAdminOlivier = async () => {
    try { return (await ctx.verifierAr(request.headers.get('X-AR-Session'))) === 'ALL'; } catch (e) { return false; }
  };
  // OC Mobile ajoutés à la main (pas dans le référentiel) : libellé, code, prénom de l'AR
  const OCM_MANUEL = [['NANTES', 'Nantes', 'David'], ['CLAYE', 'Claye-Souilly', 'Aurélie'], ['TOULOUSE', 'Toulouse', 'Mickael'], ['THIONVILLE', 'Thionville', 'Nikola'], ['GRENOBLE', 'Grenoble', 'Cyril'], ['BORDEAUX', 'Bordeaux', 'Mickael'], ['STRASBOURG', 'Strasbourg', 'Nikola']];
  // Julien est animateur de magasins franchisés : exclu du formulaire et des totaux
  const magasinsTous = async () => {
    const tous = (await ctx.magasins()).filter(m => m && m.code && !/A$/.test(String(m.code)) && String(m.animateur || '').trim() && sansAccent(prenomDe(m.animateur)) !== 'julien');
    const ars = [...new Set(tous.map(m => String(m.animateur).trim()))];
    const ocm = OCM_MANUEL.map(([c, lib, pre]) => ({ code: 'OCM-' + c, libelle: 'OCM ' + lib, animateur: ars.find(a => sansAccent(prenomDe(a)) === sansAccent(pre)) || pre, manager: '', manuel: true }));
    return tous.concat(ocm);
  };
  const regionDe = m => prenomDe(m.animateur);

  try {
    await schema(env.DB);

    // ---------- Administration (Olivier) ----------
    if (chemin === 'export' && request.method === 'GET') {
      if (!(await estAdminOlivier())) return rep({ ok: false, error: 'Réservé à Olivier : connecte-toi.' }, 401);
      const { results } = await env.DB.prepare('SELECT code, magasin, region, manager, data_json, cree_le, maj_le, nb_maj FROM objectifs_2027 ORDER BY region, magasin').all();
      const lignes = (results || []).map(r => { let d = {}; try { d = JSON.parse(r.data_json || '{}'); } catch (e) { } return { code: r.code, magasin: r.magasin, region: r.region, manager: r.manager, ...d, cree_le: r.cree_le, maj_le: r.maj_le, nb_maj: r.nb_maj }; });
      const repondus = new Set(lignes.map(l => String(l.code)));
      const manquants = (await magasinsTous()).filter(m => !repondus.has(String(m.code))).map(m => ({ code: String(m.code), magasin: m.libelle || '', region: regionDe(m) }));
      return rep({ ok: true, lignes, manquants });
    }
    if (chemin === 'supprimer' && request.method === 'POST') {
      if (!(await estAdminOlivier())) return rep({ ok: false, error: 'Réservé à Olivier : connecte-toi.' }, 401);
      const b = await request.json().catch(() => ({}));
      if (b.tous === true) { await env.DB.prepare('DELETE FROM objectifs_2027').run(); return rep({ ok: true, supprime: 'toutes les réponses' }); }
      if (b.code) { await env.DB.prepare('DELETE FROM objectifs_2027 WHERE code = ?').bind(String(b.code)).run(); return rep({ ok: true, supprime: String(b.code) }); }
      return rep({ ok: false, error: 'code ou tous:true requis' }, 400);
    }

    // ---------- Formulaire : clé de réunion obligatoire ----------
    const cle = request.method === 'GET' ? url.searchParams.get('k') : null;
    let corps = null;
    if (request.method === 'POST') {
      const brut = await request.text();
      if (brut.length > 20000) return rep({ ok: false, error: 'Réponse trop volumineuse' }, 413);
      try { corps = JSON.parse(brut); } catch (e) { return rep({ ok: false, error: 'Format invalide' }, 400); }
    }
    if (!cleOk(env, request.method === 'GET' ? cle : corps && corps.k)) return rep({ ok: false, code: 'CLE', error: 'Lien invalide : scanne à nouveau le QR code de la réunion.' }, 403);

    if (chemin === 'init' && request.method === 'GET') {
      const ms = await magasinsTous();
      const groupes = new Map();
      ms.forEach(m => { const ar = String(m.animateur || '').trim(); if (!ar) return; if (!groupes.has(ar)) groupes.set(ar, []); groupes.get(ar).push({ code: String(m.code), libelle: m.libelle || '' }); });
      const regions = [...groupes.entries()].map(([ar, liste]) => ({ id: ar, prenom: prenomDe(ar), magasins: liste.sort((a, b) => a.libelle.localeCompare(b.libelle, 'fr')) }));
      const nb = {}; regions.forEach(r => { nb[r.prenom] = (nb[r.prenom] || 0) + 1; });
      regions.forEach(r => { if (nb[r.prenom] > 1) { const t = String(r.id).split(/\s+/).filter(x => x === x.toUpperCase())[0] || ''; r.prenom = r.prenom + (t ? ' ' + t.charAt(0) + '.' : ''); } });
      regions.sort((a, b) => a.prenom.localeCompare(b.prenom, 'fr'));
      return rep({ ok: true, regions });
    }

    if (chemin === 'magasin' && request.method === 'GET') {
      const code = String(url.searchParams.get('code') || '').trim();
      const m = (await magasinsTous()).find(x => String(x.code) === code);
      if (!m) return rep({ ok: false, error: 'Magasin inconnu' }, 404);
      const sortie = { ok: true, code, libelle: m.libelle || '', region: regionDe(m), manager: m.manager || '', collaborateurs: [], projection2026: null, caCumul: null, partAudio: null, projectionAudio: null, mois: null };
      try {
        const sv = ctx.suivi && typeof ctx.suivi.statsMagasin === 'function' ? await ctx.suivi.statsMagasin(code) : null;
        const N = sv && sv.magasin && sv.magasin.N;
        const mm = sv && Number(String(sv.mois || '').slice(5));
        if (N && N.P != null && mm) {
          sortie.mois = sv.mois;
          sortie.caCumul = arrondi(N.P / 1000);
          sortie.projection2026 = arrondi(N.P * 12 / mm / 1000);
          if (N.Q != null && N.P > 0) { sortie.partAudio = arrondi(N.Q / N.P * 100, 1); sortie.projectionAudio = arrondi(N.Q * 12 / mm / 1000); }
          // Fiche de synthèse (cumul à fin du dernier mois enregistré) : valeurs brutes, les calculs sont faits dans le formulaire
          const v = x => (x === null || x === undefined || !isFinite(Number(x))) ? null : Number(x);
          sortie.fiche = {
            mois: sv.mois, moisNum: mm,
            caCumul: arrondi(N.P / 1000), objectifAnnuel: v(N.O) !== null ? arrondi(N.O) : null,
            caAudio: v(N.Q) !== null ? arrondi(N.Q / 1000) : null,
            nbVentes: v(N.U), panier: arrondi(v(N.V)), tc: arrondi(v(N.AF), 1), sop: arrondi(v(N.AC), 1), pcPct: arrondi(v(N.AD), 1),
            mdc: arrondi(v(N.AN), 1), pm1: arrondi(v(N.W)),
            nbProtheses: v(N.AX), pmProthese: arrondi(v(N.AZ)), depistage: arrondi(v(N.BE), 1), venteAdd: arrondi(v(N.BC), 1),
          };
        }
      } catch (e) { sortie.avertissement = 'Chiffres du magasin indisponibles : saisie manuelle.'; }
      try {
        const mo = await env.DB.prepare('SELECT MAX(mois) AS mois FROM rh_effectif_site_mensuel WHERE code_site = ? AND site_reconnu = 1').bind(code).first();
        if (mo && mo.mois) {
          const { results } = await env.DB.prepare(
            `SELECT (em.prenom || ' ' || em.nom) AS nom, em.poste FROM rh_effectif_site_mensuel es JOIN rh_effectif_mensuel em ON em.mois = es.mois AND em.matricule = es.matricule WHERE es.code_site = ? AND es.mois = ? AND es.site_reconnu = 1 ORDER BY em.nom`
          ).bind(code, mo.mois).all();
          // ETP du magasin (même règle que le cockpit : poids 1/n sites × coefficient de temps de travail depuis janvier)
          const sqlEtp = coef => `SELECT SUM(es.poids * ${coef}) AS etp FROM rh_effectif_site_mensuel es WHERE es.code_site = ? AND es.mois = ? AND es.site_reconnu = 1`;
          const coefSql = `COALESCE((SELECT AVG(e.coef) FROM rh_etp_mensuel e WHERE e.matricule = ltrim(es.matricule, '0') AND e.mois >= substr(es.mois, 1, 4) || '-01' AND e.mois <= es.mois), 1)`;
          let etp = null;
          try { etp = await env.DB.prepare(sqlEtp(coefSql)).bind(code, mo.mois).first(); }
          catch (e) { try { etp = await env.DB.prepare(sqlEtp('1')).bind(code, mo.mois).first(); } catch (e2) { etp = null; } }
          if (etp && etp.etp > 0) { sortie.etp = Math.round(Number(etp.etp) * 100) / 100; sortie.etpMois = mo.mois; }
          sortie.collaborateurs = (results || []).map(r => ({ nom: String(r.nom || '').trim(), poste: r.poste || '' })).filter(r => r.nom);
        }
      } catch (e) { /* tables RH absentes : liste vide, le manager utilise « Autre » */ }
      return rep(sortie);
    }

    if (chemin === 'reponse' && request.method === 'POST') {
      const b = corps || {};
      const code = String(b.code || '').trim();
      const m = (await magasinsTous()).find(x => String(x.code) === code);
      if (!m) return rep({ ok: false, error: 'Magasin inconnu' }, 400);
      const manager = txt(b.manager).slice(0, 120);
      const proj = num(b.projection2026), obj = num(b.objectif2027), aud = num(b.audio2027);
      const erreurs = [];
      if (manager.length < 3) erreurs.push('Nom et prénom du manager');
      if (!(proj > 0 && proj < 100000)) erreurs.push('Projection 2026');
      if (!(obj > 0 && obj < 100000)) erreurs.push('Objectif CA 2027');
      if (!(aud >= 0 && aud < 100000)) erreurs.push('CA audio');
      const energie = txt(b.energie), evenements = txt(b.evenements), rOpt = txt(b.recrutOptique), rAud = txt(b.recrutAudio);
      if (!energie) erreurs.push('Sur quoi mettras-tu ton énergie');
      if (!evenements) erreurs.push('Événements pouvant perturber le CA');
      if (!rOpt) erreurs.push('Besoins en recrutement optique');
      if (!rAud) erreurs.push('Besoins en recrutement audio');
      const sep = b.separer || {};
      const oui = sep.oui === true;
      const liste = Array.isArray(sep.liste) ? sep.liste.map(x => txt(x).slice(0, 120)).filter(Boolean).slice(0, 30) : [];
      const autre = txt(sep.autre), precisions = txt(sep.precisions);
      if (oui && !liste.length && !autre) erreurs.push('Personnes dont tu veux te séparer');
      if (erreurs.length) return rep({ ok: false, error: 'À compléter : ' + erreurs.join(', '), champs: erreurs }, 400);
      const data = {
        projection2026: arrondi(proj, 1), objectif2027: arrondi(obj, 1), audio2027: arrondi(aud, 1),
        evolution: proj > 0 ? arrondi((obj / proj - 1) * 100, 1) : null,
        partAudio2027: obj > 0 ? arrondi(aud / obj * 100, 1) : null,
        base: txt(b.base), energie, evenements,
        separer_oui: oui, separer_liste: oui ? liste : [], separer_autre: oui ? autre : '', separer_precisions: oui ? precisions : '',
        recrut_optique: rOpt, recrut_audio: rAud,
        projection2026_calculee: num(b.projection2026Calculee),
      };
      const maintenant = new Date().toISOString();
      await env.DB.prepare(
        'INSERT INTO objectifs_2027 (code, magasin, region, manager, data_json, cree_le, maj_le, nb_maj) VALUES (?, ?, ?, ?, ?, ?, ?, 0) ' +
        'ON CONFLICT(code) DO UPDATE SET magasin = excluded.magasin, region = excluded.region, manager = excluded.manager, data_json = excluded.data_json, maj_le = excluded.maj_le, nb_maj = objectifs_2027.nb_maj + 1'
      ).bind(code, m.libelle || '', regionDe(m), manager, JSON.stringify(data), maintenant, maintenant).run();
      return rep({ ok: true });
    }

    if (chemin === 'compteur' && request.method === 'GET') {
      const filtre = sansAccent(url.searchParams.get('ar') || '');
      const jetons = filtre.split(/\s+/).filter(Boolean);
      const ms = (await magasinsTous()).filter(m => { const a = sansAccent(m.animateur); return jetons.every(t => a.includes(t)); });
      const parCode = new Map(ms.map(m => [String(m.code), m]));
      const regions = {};
      ms.forEach(m => { const r = regionDe(m); (regions[r] = regions[r] || { total: 0, repondus: 0 }).total++; });
      const { results } = await env.DB.prepare('SELECT code, magasin, data_json, maj_le FROM objectifs_2027').all();
      let sp = 0, so = 0, sa = 0; const repondus = [];
      (results || []).forEach(r => {
        const m = parCode.get(String(r.code)); if (!m) return;
        let d = {}; try { d = JSON.parse(r.data_json || '{}'); } catch (e) { }
        sp += d.projection2026 || 0; so += d.objectif2027 || 0; sa += d.audio2027 || 0;
        regions[regionDe(m)].repondus++;
        repondus.push({ code: String(r.code), magasin: r.magasin, region: regionDe(m), objectif: d.objectif2027, projection: d.projection2026, evolution: d.evolution, maj: r.maj_le });
      });
      return rep({ ok: true, total: ms.length, repondus: repondus.length, magasins: repondus, regions,
        sommeProjection: arrondi(sp), sommeObjectif: arrondi(so), sommeAudio: arrondi(sa),
        evolutionMoyenne: sp > 0 ? arrondi((so / sp - 1) * 100, 1) : null, maj: new Date().toISOString() });
    }

    return rep({ ok: false, error: 'Route inconnue' }, 404);
  } catch (e) {
    return rep({ ok: false, error: 'Erreur serveur : ' + String(e && e.message || e) }, 500);
  }
}
