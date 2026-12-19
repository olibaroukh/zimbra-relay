// Vote « 3 agents IA » des réunions managers : chaque participant choisit N propositions (3 par défaut) depuis son téléphone,
// les résultats s'affichent en direct à l'écran, une idée libre facultative reste cachée (visible seulement dans l'export d'Olivier).
// Module autonome, appelé par worker.js pour les chemins /vote-agents/*.
//
// Accès :
//  - participants (config, voter, resultats) : « clé du vote » = variable Cloudflare VOTE_CLE (à créer : clé dédiée, distincte de celle des
//    objectifs 2027, qui donne accès à la liste des collaborateurs). À défaut de VOTE_CLE, la clé OBJ_CLE est acceptée. Elle est dans le QR code.
//  - administration (admin/export, admin/config, admin/reset) : session AR « ALL » (Olivier).
// Données : tables D1 vote_agents_config (une ligne) et vote_agents_votes (une ligne par téléphone, un nouveau vote remplace le précédent).

const MAX_IDEE = 500;
const MAX_OPTIONS = 12;

const PAR_DEFAUT = {
  titre: 'Votez pour 3 agents IA',
  nbChoix: 3,
  ouvert: true,
  options: [
    { id: 'tiers-payant', label: 'Tiers payant' },
    { id: 'controle-factures', label: 'Contrôle factures fournisseurs' },
    { id: 'objectifs-formations', label: 'Objectifs et formations' },
    { id: 'bilan-stats', label: 'Bilan stats collaborateur' },
    { id: 'reconnaitre-client', label: 'Reconnaître le client' },
    { id: 'vitrine', label: 'Vitrine' },
    { id: 'flux-stock', label: 'Flux de stock' },
  ],
};

function cleOk(env, k) {
  const a = String((env && (env.VOTE_CLE || env.OBJ_CLE)) || ''), b = String(k || '');
  if (a.length < 4 || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function schema(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS vote_agents_config (id INTEGER PRIMARY KEY CHECK (id = 1), data_json TEXT NOT NULL, maj_le TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS vote_agents_votes (vid TEXT PRIMARY KEY, choix_json TEXT NOT NULL, idee TEXT, cree_le TEXT, maj_le TEXT, nb_maj INTEGER DEFAULT 0)').run();
}
const txt = (v, max) => String(v == null ? '' : v).replace(/\s+\n/g, '\n').trim().slice(0, max);
const slug = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

async function lireConfig(db) {
  const r = await db.prepare('SELECT data_json FROM vote_agents_config WHERE id = 1').first();
  if (r && r.data_json) { try { const c = JSON.parse(r.data_json); if (c && Array.isArray(c.options)) return c; } catch (e) { } }
  return PAR_DEFAUT;
}
// Nettoie une configuration envoyée par l'administration ; les options existantes gardent leur identifiant (donc leurs votes).
function nettoyerConfig(b, ancienne) {
  const options = []; const pris = new Set();
  (Array.isArray(b.options) ? b.options : []).slice(0, MAX_OPTIONS).forEach(o => {
    const label = txt(o && o.label, 80); if (!label) return;
    let id = txt(o && o.id, 40);
    if (!id || pris.has(id)) { const base = slug(label) || 'option'; id = base; let n = 2; while (pris.has(id)) id = base + '-' + n++; }
    pris.add(id); options.push({ id, label });
  });
  const nbChoix = Math.max(1, Math.min(options.length || 1, parseInt(b.nbChoix, 10) || ancienne.nbChoix || 3));
  return { titre: txt(b.titre, 120) || ancienne.titre, nbChoix, ouvert: b.ouvert !== false, options };
}
function publique(c) { return { titre: c.titre, nbChoix: c.nbChoix, ouvert: c.ouvert !== false, options: c.options }; }

async function depouiller(db, config) {
  const ids = new Set(config.options.map(o => o.id));
  const compte = {}; config.options.forEach(o => { compte[o.id] = 0; });
  const { results } = await db.prepare('SELECT choix_json FROM vote_agents_votes').all();
  let votants = 0;
  (results || []).forEach(r => {
    let c = []; try { c = JSON.parse(r.choix_json || '[]'); } catch (e) { }
    const valides = [...new Set(c)].filter(x => ids.has(x));
    if (!valides.length) return;
    votants++; valides.forEach(x => { compte[x]++; });
  });
  return { votants, compte };
}

// ctx : { request, env, url, corsHeaders, verifierAr }
export async function traiterVoteAgents(ctx) {
  const { request, env, url } = ctx;
  const chemin = url.pathname.replace(/^\/vote-agents\//, '');
  // La page de résultats projetée et la page de vote sont servies depuis un autre domaine : lecture ouverte à tous les sites, protégée par la clé.
  const cors = (chemin === 'resultats' || chemin === 'config') ? { ...ctx.corsHeaders, 'Access-Control-Allow-Origin': '*' } : ctx.corsHeaders;
  const rep = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors } });
  if (!env.DB) return rep({ ok: false, error: 'Base D1 non liée au Worker' }, 500);
  const estAdminOlivier = async () => { try { return (await ctx.verifierAr(request.headers.get('X-AR-Session'))) === 'ALL'; } catch (e) { return false; } };

  try {
    await schema(env.DB);

    // ---------- Administration (Olivier) ----------
    if (chemin.startsWith('admin/')) {
      if (!(await estAdminOlivier())) return rep({ ok: false, error: 'Réservé à Olivier : connecte-toi.' }, 401);
      const config = await lireConfig(env.DB);
      if (chemin === 'admin/export' && request.method === 'GET') {
        const { results } = await env.DB.prepare('SELECT vid, choix_json, idee, cree_le, maj_le, nb_maj FROM vote_agents_votes ORDER BY cree_le').all();
        const lib = new Map(config.options.map(o => [o.id, o.label]));
        const votes = (results || []).map(r => { let c = []; try { c = JSON.parse(r.choix_json || '[]'); } catch (e) { } return { choix: c.map(x => lib.get(x) || x), idee: r.idee || '', cree_le: r.cree_le, maj_le: r.maj_le, nb_maj: r.nb_maj }; });
        const { votants, compte } = await depouiller(env.DB, config);
        return rep({ ok: true, config, votants, resultats: config.options.map(o => ({ id: o.id, label: o.label, votes: compte[o.id] })), votes, idees: votes.filter(v => v.idee).map(v => ({ idee: v.idee, quand: v.cree_le })) });
      }
      if (chemin === 'admin/config' && request.method === 'GET') return rep({ ok: true, config });
      if (chemin === 'admin/config' && request.method === 'POST') {
        const b = await request.json().catch(() => ({}));
        const nouvelle = nettoyerConfig(b, config);
        if (nouvelle.options.length < 2) return rep({ ok: false, error: 'Il faut au moins 2 propositions.' }, 400);
        await env.DB.prepare('INSERT INTO vote_agents_config (id, data_json, maj_le) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, maj_le = excluded.maj_le')
          .bind(JSON.stringify(nouvelle), new Date().toISOString()).run();
        return rep({ ok: true, config: nouvelle });
      }
      if (chemin === 'admin/reset' && request.method === 'POST') {
        await env.DB.prepare('DELETE FROM vote_agents_votes').run();
        return rep({ ok: true, supprime: 'tous les votes' });
      }
      return rep({ ok: false, error: 'Route inconnue' }, 404);
    }

    // ---------- Participants : clé de réunion obligatoire ----------
    let corps = null;
    if (request.method === 'POST') {
      const brut = await request.text();
      if (brut.length > 5000) return rep({ ok: false, error: 'Réponse trop volumineuse' }, 413);
      try { corps = JSON.parse(brut); } catch (e) { return rep({ ok: false, error: 'Format invalide' }, 400); }
    }
    const cle = request.method === 'GET' ? url.searchParams.get('k') : corps && corps.k;
    if (!cleOk(env, cle)) return rep({ ok: false, code: 'CLE', error: 'Lien invalide : scanne à nouveau le QR code de la réunion.' }, 403);
    const config = await lireConfig(env.DB);

    if (chemin === 'config' && request.method === 'GET') return rep({ ok: true, ...publique(config) });

    if (chemin === 'voter' && request.method === 'POST') {
      if (config.ouvert === false) return rep({ ok: false, error: 'Le vote est clos.' }, 403);
      const b = corps || {};
      const vid = txt(b.vid, 64);
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(vid)) return rep({ ok: false, error: 'Identifiant de vote invalide' }, 400);
      const ids = new Set(config.options.map(o => o.id));
      const choix = [...new Set(Array.isArray(b.choix) ? b.choix.map(String) : [])];
      if (choix.length !== config.nbChoix || !choix.every(x => ids.has(x))) return rep({ ok: false, error: 'Choisis exactement ' + config.nbChoix + ' propositions.' }, 400);
      const idee = txt(b.idee, MAX_IDEE);
      const t = new Date().toISOString();
      await env.DB.prepare(
        'INSERT INTO vote_agents_votes (vid, choix_json, idee, cree_le, maj_le, nb_maj) VALUES (?, ?, ?, ?, ?, 0) ' +
        'ON CONFLICT(vid) DO UPDATE SET choix_json = excluded.choix_json, idee = excluded.idee, maj_le = excluded.maj_le, nb_maj = vote_agents_votes.nb_maj + 1'
      ).bind(vid, JSON.stringify(choix), idee, t, t).run();
      return rep({ ok: true });
    }

    if (chemin === 'resultats' && request.method === 'GET') {
      const { votants, compte } = await depouiller(env.DB, config);
      return rep({ ok: true, titre: config.titre, nbChoix: config.nbChoix, ouvert: config.ouvert !== false, votants,
        options: config.options.map(o => ({ id: o.id, label: o.label, votes: compte[o.id] })), maj: new Date().toISOString() });
    }

    return rep({ ok: false, error: 'Route inconnue' }, 404);
  } catch (e) {
    return rep({ ok: false, error: 'Erreur serveur : ' + String(e && e.message || e) }, 500);
  }
}
