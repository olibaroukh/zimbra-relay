// Évaluation équipe : nouvelles tâches 2027 : node --experimental-sqlite test-evaluation-taches-2027.mjs
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { assurerTaches2027, NOUVELLES_TACHES_2027, _reinitialiserPourTest } from './evaluation-taches-2027.js';

const raw = new DatabaseSync(':memory:');
raw.exec('CREATE TABLE criteres_taches (id INTEGER PRIMARY KEY AUTOINCREMENT, tache TEXT NOT NULL, ordre INTEGER NOT NULL, libelle TEXT NOT NULL, active_depuis_annee INTEGER NOT NULL DEFAULT 2026)');
raw.prepare("INSERT INTO criteres_taches (tache, ordre, libelle, active_depuis_annee) VALUES ('Planning', 1, 'Critère existant', 2026)").run();
class Stmt { constructor(sql) { this.sql = sql; this.a = []; } bind(...a) { this.a = a; return this; }
  async run() { raw.prepare(this.sql).run(...this.a); return {}; }
  async first() { const x = raw.prepare(this.sql).get(...this.a); return x ? { ...x } : null; } }
const env = { DB: { prepare: sql => new Stmt(sql), batch: async st => { for (const s of st) await s.run(); return []; } } };

for (const [t, l] of Object.entries(NOUVELLES_TACHES_2027)) assert.equal(l.length, 10, t);
assert.deepEqual(Object.keys(NOUVELLES_TACHES_2027), ['Responsable Manque et Maintenance', 'Responsable Prescripteurs', 'Responsable CSE']);
assert.equal(await assurerTaches2027(env), true);
const nb = t => raw.prepare('SELECT COUNT(*) n FROM criteres_taches WHERE tache = ?').get(t).n;
for (const t of Object.keys(NOUVELLES_TACHES_2027)) assert.equal(nb(t), 10);
assert.equal(raw.prepare("SELECT COUNT(*) n FROM criteres_taches WHERE active_depuis_annee = 2027").get().n, 30);
assert.equal(nb('Planning'), 1);                                    // tâche existante intacte
// Idempotent : une 2e exécution ne crée rien de plus
_reinitialiserPourTest(); await assurerTaches2027(env);
assert.equal(raw.prepare('SELECT COUNT(*) n FROM criteres_taches').get().n, 31);
// Les contrôles de 2026 n'y voient pas les nouvelles tâches
assert.deepEqual(raw.prepare('SELECT DISTINCT tache FROM criteres_taches WHERE active_depuis_annee <= 2026').all().map(x => x.tache), ['Planning']);
assert.equal(raw.prepare('SELECT DISTINCT tache FROM criteres_taches WHERE active_depuis_annee <= 2027').all().length, 4);
// Une base indisponible ne bloque pas l'appel
_reinitialiserPourTest(); assert.equal(await assurerTaches2027({ DB: { prepare() { throw new Error('KO'); } } }), false);
console.log('évaluation équipe : tâches 2027 OK');
