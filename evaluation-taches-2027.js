// Évaluation équipe : trois tâches supplémentaires à partir de 2027 (demande d'Olivier, 30/12/2026).
// Les critères d'une tâche sont les lignes de la table D1 criteres_taches (tache, ordre, libelle, active_depuis_annee) : 10 par tâche.
// Elles sont créées automatiquement (une seule fois) ; actives à partir de 2027, donc sans effet sur les contrôles de 2026.

export const ANNEE_NOUVELLES_TACHES = 2027;

export const NOUVELLES_TACHES_2027 = {
  'Responsable Manque et Maintenance': [
    'Passer les commandes avant le 15 et le 31 du mois précédent',
    'Ne pas être en sur-stock ni en sous-stock',
    'Retourner au siège les anciennes signalétiques',
    'Jeter le matériel cassé',
    'Faire un retour systématique de chaque intervention',
    'Suivre les demandes d\'intervention (rappel et relance)',
    'Tout le matériel fonctionne',
    'Respecter les budgets de frais généraux',
    'Désigner un référent lors de chaque intervention',
    'Bon entretien du matériel et du mobilier au quotidien',
  ],
  'Responsable Prescripteurs': [
    'Faire 10 ORL / médecins généralistes',
    'Faire 10 ophtalmologistes / orthoptistes',
    'Prendre des RDV directement par téléphone au cas où le client en aurait besoin',
    'Maintenir le lien en gardant le contact 2 ou 3 fois par an',
    'Mettre à jour les nouveaux prescripteurs du secteur',
    'Envoyer le compte rendu ORL',
    'Envoyer les modifications de correction aux ophtalmologistes',
    'Remplir le tableau sur Intranet',
    'Présenter les nouveaux produits lors des visites',
    'Être accompagné de son audio et de son opto',
  ],
  'Responsable CSE': [
    'Réaliser les visites prévues avant le 31 décembre de l\'année en cours',
    '200 CE pour les magasins parisiens en dessous de 1 000 000 € ; 50 CE pour les magasins au-dessus de 1 000 000 €',
    'Être connu et reconnu dans son secteur proche',
    'Prendre les adresses mail des entreprises',
    'Avoir un contact préférentiel',
    'Relancer au cours de l\'année pour maintenir le lien',
    'Demander aux clients présents dans le magasin et aux acheteurs où ils travaillent, et leur donner des offres pour leurs CE',
    'Visiter les assureurs / pharmacies',
    'Remplir le tableau sur Intranet',
    '« Chaque collaborateur est ambassadeur OC lors de ses courses dans les commerces voisins et peut proposer les offres OC »',
  ],
};

let _fait = false;
// Crée les critères des nouvelles tâches s'ils n'existent pas encore (une tâche déjà présente n'est jamais modifiée). Sans effet en cas d'erreur.
export async function assurerTaches2027(env, tables = NOUVELLES_TACHES_2027) {
  if (_fait || !env || !env.DB) return false;
  try {
    for (const [tache, criteres] of Object.entries(tables)) {
      const x = await env.DB.prepare('SELECT COUNT(*) AS n FROM criteres_taches WHERE tache = ?').bind(tache).first();
      if (x && Number(x.n) > 0) continue;
      const stmts = criteres.map((libelle, i) => env.DB.prepare('INSERT INTO criteres_taches (tache, ordre, libelle, active_depuis_annee) VALUES (?, ?, ?, ?)').bind(tache, i + 1, libelle, ANNEE_NOUVELLES_TACHES));
      await env.DB.batch(stmts);
    }
    _fait = true; return true;
  } catch (e) { console.error('Nouvelles tâches 2027 (évaluation équipe) non créées :', e); return false; }
}
export const _reinitialiserPourTest = () => { _fait = false; };
