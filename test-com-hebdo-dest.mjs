// node --import ./test-stub-cloudflare.mjs test-com-hebdo-dest.mjs — com hebdo d'un destinataire sur son périmètre
import assert from 'node:assert/strict';
import fs from 'node:fs';
const src = fs.readFileSync('./worker.js', 'utf8');
const get = n => { const i = src.indexOf('function ' + n + '('); return src.slice(i, src.indexOf('\nasync function sendComHebdo', i)); };
const f = new Function('buildArStoreCoverage', 'generateComHebdoForAR', 'return async ' + get('comHebdoPourPerimetre'));
const appels = [];
const cov = (stores, map) => { const o = { '*': { withData: [], withoutData: [] } }; stores.forEach(s => (map[s.libelle] ? o['*'].withData : o['*'].withoutData).push(s.libelle)); return o; };
const fn = f(cov, async (qui, bilans, c, env, kz, obs) => { appels.push({ qui, bilans, c, kz, obs }); return { ok: true }; });
const stores = [{ code: '1', libelle: 'A', animateur: 'X' }, { code: '2', libelle: 'B', animateur: 'Y' }, { code: '3', libelle: 'C', animateur: 'Y' }];
const ctx = { stores, storeStatsMap: { A: 1 }, kaizenNotStartedByAR: { X: ['A'], Y: ['B', 'C'] },
  bilans: [{ magasin: { code: '1' } }, { magasin_code: '2' }, { magasin: { code: '3' } }],
  obsByAR: { Y: [{ storeCode: '2', texte: 't' }, { storeCode: '3', texte: 'u' }] }, manuel: false };
// franchisée avec 2 magasins (2 et 3) : ne voit que ses magasins
let r = await fn({}, { nom: 'Vanessa', codes: ['2', '3'] }, ctx);
assert.ok(r); const a = appels.at(-1);
assert.equal(a.bilans.length, 2); assert.deepEqual(a.kz.sort(), ['B', 'C']); assert.equal(a.obs.length, 2); assert.deepEqual(a.c.withoutData.sort(), ['B', 'C']);
assert.equal(a.qui, 'Vanessa');
// direction : le périmètre est cité dans la consigne
await fn({}, { nom: 'Sacha', codes: ['1'], perimetreLibelle: 'franchises' }, ctx);
assert.match(appels.at(-1).qui, /Sacha, qui suit ce périmètre : franchises,/); assert.equal(appels.at(-1).bilans.length, 1);
// rien dans le périmètre → pas de com ; semaine sans aucune donnée → pas de com en automatique, mais en manuel oui
assert.equal(await fn({}, { nom: 'Z', codes: ['99'] }, ctx), null);
const vide = { ...ctx, bilans: [], obsByAR: {}, kaizenNotStartedByAR: {}, storeStatsMap: {} };
assert.equal(await fn({}, { nom: 'V', codes: ['2'] }, vide), null);
assert.ok(await fn({}, { nom: 'V', codes: ['2'] }, { ...vide, manuel: true }));
console.log('com-hebdo-dest : OK');
