# Runbook de restauration — Expiry

Document opérationnel pour reprendre les données après un incident.
Il décrit **deux méthodes** : PITR Neon (fenêtre courte) et dump SQL Google Drive (hors fenêtre / PITR indisponible).

**Règle absolue :** ne jamais restaurer directement en production sans décision explicite, sans sauvegarde préalable de l’état actuel, et sans procédure de reprise validée.

Ce dépôt **ne contient aucun script ni workflow de restauration**. Les commandes ci-dessous sont limitées à :

- ce que produit réellement le workflow de sauvegarde (`.github/workflows/backup-db.yml`) ;
- le paquet `postgresql-client` installé par ce workflow (qui fournit notamment `pg_dump` et `psql`) — le workflow **utilise effectivement** `pg_dump` et `gzip`, **pas** `psql` ;
- les scripts d’inventaire Drive déjà présents (`npm run backup:inventory:dry-run`).

Aucune URL de connexion ni secret ne doit apparaître dans les tickets, captures d’écran ou journaux.

---

## 1. Choisir la méthode de restauration

| Situation | Méthode | RPO / limite | Quand l’utiliser |
|-----------|---------|--------------|------------------|
| Incident **récent** (< 6 h) et PITR Neon disponible | **PITR Neon** (branche ou restore depuis un timestamp) | Fenêtre **6 heures** (limite opérationnelle **constatée et acceptée** ; pas d’augmentation d’offre prévue) | Corruption récente, suppression accidentelle, bug applicatif encore dans la fenêtre |
| Incident **au-delà de 6 h**, PITR indisponible, ou besoin d’un point connu hors fenêtre | **Dump Google Drive** (`backup_expiry_*.sql.gz`) | Sauvegardes quotidiennes (~03:00 UTC via cron) + déclenchement manuel ; RPO typique ≈ 24 h hors PITR | Perte ancienne, besoin d’un fichier daté, validation hors prod |

### PITR Neon — limites et risques

- Fenêtre d’historique : **6 heures** seulement (limite acceptée).
- Opération réalisée dans la **console Neon** (hors dépôt) : créer une branche / restore depuis un point dans le temps, **jamais** en écrasant la prod sans décision.
- Risques : point de restauration trop tôt ou trop tard ; confusion de projet/branche ; bascule applicative prématurée vers une branche non validée.
- Le test de restauration locale déjà réalisé (dump Drive) **ne constitue pas un test du PITR Neon**.

### Dump Google Drive — limites et risques

- Format produit par le workflow : `pg_dump` → `gzip` → fichier `backup_expiry_YYYY-MM-DD_HH-MM.sql.gz`.
- Rétention automatisée **destructive** uniquement via le workflow séparé et protégé `.github/workflows/apply-backup-retention.yml` (pas dans le backup quotidien, qui reste en dry-run).
- Politique de conservation (moteur `scripts/backupRetention.js`) :
  - ≤ 30 jours : conserver tout ;
  - ≤ 90 jours : 1 / semaine ;
  - ≤ 365 jours : 1 / mois ;
  - au-delà : candidat à la corbeille.
- Risques : RPO ~24 h ; dump non chiffré au-delà de gzip (compression ≠ chiffrement) ; mauvaise sélection de fichier ; restauration sur une base non isolée ou non vide ; fichiers SQL locaux contenant des données sensibles.

### Décision minimale avant d’agir

1. Horodatage approximatif de l’incident.
2. Données acceptables à perdre (RPO).
3. Cible : **base PostgreSQL vide et isolée** (hors production) en premier.
4. Responsable qui autorise toute bascule production.

---

## 2. Restaurer depuis Google Drive

### 2.1 Identifier la bonne sauvegarde

Convention de nom (imposée par `.github/workflows/backup-db.yml` et les scripts de rétention) :

```text
backup_expiry_YYYY-MM-DD_HH-MM.sql.gz
```

Exemple de forme (fictif) : `backup_expiry_2026-03-15_03-00.sql.gz`.

Choisir le fichier :

1. **Le plus récent antérieur à l’incident** (ou le plus proche du point de reprise souhaité).
2. Vérifier dans Google Drive (dossier configuré par `GDRIVE_FOLDER_ID` — ne jamais coller l’ID ni un lien contenant des secrets dans ce runbook ou un ticket public).
3. Optionnel — inventaire **lecture seule** déjà présent dans le dépôt (ne mute pas Drive) :

```bash
# Prérequis env (valeurs jamais affichées) :
#   GDRIVE_CLIENT_ID, GDRIVE_CLIENT_SECRET, GDRIVE_REFRESH_TOKEN, GDRIVE_FOLDER_ID
#   CURRENT_BACKUP_NAME=backup_expiry_YYYY-MM-DD_HH-MM.sql.gz
#   RETENTION_DRY_RUN=true   # imposé / attendu par le script
npm run backup:inventory:dry-run
```

Ce script (`scripts/inventoryDriveBackups.js`) exige un `CURRENT_BACKUP_NAME` **exact** déjà connu au format ci-dessus. Il **confirme** la présence de ce nom et calcule le plan de rétention ; ce **n’est pas** un outil de découverte générale des fichiers Drive, ni un moyen de télécharger ou restaurer.

Il n’existe **aucun script de téléchargement** Drive dans ce dépôt : le téléchargement se fait manuellement depuis l’UI Google Drive (ou un outil hors dépôt validé par l’équipe), vers un répertoire local temporaire contrôlé **hors de l’arbre git du dépôt**.

Les dumps compressés locaux correspondent au motif gitignoré `backup_expiry_*.sql.gz` (voir `.gitignore`).

### 2.2 Vérifier l’intégrité (obligatoire)

Même contrôle que le workflow de backup :

```bash
gzip -t backup_expiry_YYYY-MM-DD_HH-MM.sql.gz
```

Échec de `gzip -t` → **arrêter**. Ne pas décompresser ni restaurer un fichier corrompu. Reprendre un autre dump.

### 2.3 Préparer une cible vide et isolée

**Interdit :**

- restaurer « pour voir » sur la base de production ;
- réutiliser `DATABASE_URL` ou `.env.local` de production comme URL de restauration ;
- vider automatiquement une branche ou une base (aucune commande de wipe n’est proposée ni autorisée par ce runbook).

**Obligatoire pour un restore depuis dump SQL :**

- disposer d’une base PostgreSQL **réellement vide** et **isolée** (aucun schéma métier / objet applicatif préexistant susceptible d’entrer en conflit avec le dump) ;
- comprendre qu’une **branche Neon créée depuis une autre base** (clone du parent) **peut déjà contenir des données et des objets** : ce n’est **pas** une cible vide par défaut, donc **pas** une cible dump acceptable telle quelle ;
- utiliser une URL de connexion **distincte** de la production, exposée uniquement via une variable d’environnement locale dédiée (ex. `TARGET_DATABASE_URL`), jamais commitée, jamais affichée en clair.

**Réutilisation d’une cible existante non vide :**

- uniquement après **décision explicite** du responsable incident ;
- **sauvegarde préalable** obligatoire de l’état courant (`pg_dump` + `gzip`) avant tout écrasement ;
- ce runbook **ne décrit aucune** procédure automatique de vidage.

**Avant toute connexion** (console Neon, sans coller d’URL ni de mot de passe) :

1. Vérifier le **projet**, le **hostname** et le **nom de la base** cible.
2. Confirmer qu’ils correspondent à l’environnement isolé prévu (pas la production).
3. Ne jamais journaliser, capturer ni coller le mot de passe ou l’URL complète.

En local, disposer du client `postgresql-client` (le workflow de backup l’installe pour `pg_dump` / `gzip` ; `psql` du même paquet est requis pour la restauration documentée ici).

### 2.4 Décompresser et restaurer le dump SQL

Le backup est un **dump SQL texte compressé** (`pg_dump | gzip`), pas un format custom `-Fc`. La restauration opérationnelle est le flux inverse vers la **cible vide et isolée** uniquement.

Commande **imposée** :

```bash
# BACKUP_FILE = chemin local du dump (ex. backup_expiry_YYYY-MM-DD_HH-MM.sql.gz)
# TARGET_DATABASE_URL = URL de la base VIDE et isolée de TEST uniquement
# Interdit : DATABASE_URL / .env.local de production
# Ne jamais echo / printf / logger ces variables.
set -euo pipefail
gunzip -c "$BACKUP_FILE" | psql -v ON_ERROR_STOP=1 "$TARGET_DATABASE_URL"
```

Règles d’échec :

- toute erreur du pipeline (`gunzip` ou `psql`) doit **interrompre** la procédure (`set -euo pipefail` + `ON_ERROR_STOP=1`) ;
- un code de sortie **non nul** signifie que la restauration a **échoué** — ne pas basculer la production, ne pas « continuer quand même » ;
- ne **jamais** considérer une restauration comme réussie sans les vérifications post-restauration du §3.

Notes :

- Aucun `pg_restore` n’est utilisé par le pipeline de sauvegarde actuel (pas de dump custom) ; ne pas inventer d’options `-Fc` / `-j` absentes du dépôt.
- La cible doit être une base **vide** ; un dump plain SQL n’est pas conçu pour fusionner proprement avec des objets déjà présents.

#### Variante inspection (fichier `.sql` en clair)

Uniquement si une inspection du SQL est nécessaire, **hors production**, hors arbre du dépôt :

```bash
# Stocker hors du dépôt git (répertoire temporaire dédié).
# Le fichier .sql en clair contient des données sensibles.
# .gitignore couvre backup_expiry_*.sql.gz, pas nécessairement le .sql décompressé :
# ne jamais décompresser directement dans l’arbre du dépôt.
set -euo pipefail
# -c écrit sur stdout et conserve le .sql.gz source (équivalent sûr à une décompression « keep »)
gunzip -c "$BACKUP_FILE" > /chemin/hors-depot/backup_expiry_YYYY-MM-DD_HH-MM.sql
# puis, cible vide et isolée uniquement :
psql -v ON_ERROR_STOP=1 "$TARGET_DATABASE_URL" -f /chemin/hors-depot/backup_expiry_YYYY-MM-DD_HH-MM.sql
```

Après validation : **suppression contrôlée** du `.sql` en clair (et du `.sql.gz` de travail si plus nécessaire), confirmation à deux si possible. Ne pas laisser ces fichiers dans le dépôt ni sur un volume partagé non protégé.

### 2.5 PITR Neon (rappel opérationnel)

Procédure console Neon (hors dépôt) — **distincte** du test de restauration locale par dump :

1. Confirmer que l’incident est dans la fenêtre de **6 heures** (limite acceptée).
2. Créer une branche / restore vers un timestamp **avant** l’incident, sur un **environnement de validation**.
3. Exécuter les vérifications §3 sur cette branche.
4. Seulement ensuite : décision humaine de bascule / cutover production.

---

## 3. Vérifications après restauration

Exécuter ces contrôles SQL sur la **cible isolée** (rôle propriétaire / connexion capable de lire les tables concernées).
Les volumes dépendent de la date du dump : **ne pas** attendre un nombre de lignes fixe.

Une restauration n’est considérée comme **réussie** qu’après ces contrôles (et la validation métier), même si la commande §2.4 a renvoyé le code 0.

Tables / objets concernés (schéma réel du dépôt) :

- `pharmacies`, `users`, `zones_stockage`, `scans`, `security_audit_logs`
- référentiels partagés : `medicaments_ref`, `parapharma_ref`
- rôle cluster : `expiry_app` (voir §3.4)

### 3.1 Présence des entités métier

```sql
SELECT COUNT(*) AS pharmacies_count FROM pharmacies;
SELECT COUNT(*) AS users_count FROM users;
SELECT COUNT(*) AS zones_count FROM zones_stockage;
SELECT COUNT(*) AS scans_count FROM scans;
SELECT COUNT(*) AS security_audit_logs_count FROM security_audit_logs;
```

Interprétation : les compteurs doivent être **non nuls** si la sauvegarde choisie est censée contenir déjà de l’activité ; un zéro inattendu sur une table métier doit être investigué avant toute bascule. Une base toute récente ou un dump de début de vie peut légitimement avoir peu de lignes.

### 3.2 Présence des référentiels partagés

```sql
SELECT COUNT(*) AS medicaments_ref_count FROM medicaments_ref;
SELECT COUNT(*) AS parapharma_ref_count FROM parapharma_ref;
```

Ces tables sont des référentiels globaux utilisés par l’application (`sql/001_multi_tenant.sql` leur accorde des droits à `expiry_app`). Un zéro inattendu (surtout sur `medicaments_ref` pour une base déjà en production depuis longtemps) doit être investigué ; ne pas inventer de seuil numérique.

### 3.3 Cohérence des relations

```sql
-- Utilisateurs orphelins (ne doit pas retourner de lignes)
SELECT u.id, u.email
FROM users u
LEFT JOIN pharmacies p ON p.id = u.pharmacy_id
WHERE p.id IS NULL;

-- Zones sans pharmacie
SELECT z.id, z.nom_zone
FROM zones_stockage z
LEFT JOIN pharmacies p ON p.id = z.pharmacy_id
WHERE p.id IS NULL;

-- Scans sans pharmacie
SELECT s.id
FROM scans s
LEFT JOIN pharmacies p ON p.id = s.pharmacy_id
WHERE p.id IS NULL;

-- Scans dont la zone est absente (zone_id renseigné)
SELECT s.id, s.zone_id
FROM scans s
LEFT JOIN zones_stockage z ON z.id = s.zone_id
WHERE s.zone_id IS NOT NULL AND z.id IS NULL;

-- pharmacy_id NULL encore présents (contrainte métier multi-tenant)
SELECT COUNT(*) AS zones_null_pharmacy FROM zones_stockage WHERE pharmacy_id IS NULL;
SELECT COUNT(*) AS scans_null_pharmacy FROM scans WHERE pharmacy_id IS NULL;
```

Attendu après une restauration saine d’un dump post multi-tenant : **0** orphelin / **0** `pharmacy_id` NULL sur `zones_stockage` et `scans`.

### 3.4 Rôle PostgreSQL `expiry_app`

Les rôles PostgreSQL sont des objets au **niveau du cluster** (instance), pas uniquement des objets « table » dans le dump. Leur présence **ne doit pas être supposée** à partir du seul fichier SQL restauré : selon la façon dont le dump a été produit et la cible Neon, le rôle peut déjà exister, être recréé, ou manquer.

```sql
SELECT rolname, rolcanlogin, rolbypassrls
FROM pg_roles
WHERE rolname = 'expiry_app';
```

- Aucune ligne → l’API (`SET LOCAL ROLE expiry_app` dans `server/db.js`) échouera : **bloquant** avant cutover ; correction hors de ce runbook (création / grants selon les migrations du dépôt), sous décision explicite.
- Présence du rôle ≠ preuve que tous les `GRANT` / policies RLS sont complets : croiser avec un smoke test applicatif (§3.7) sur la cible isolée.

### 3.5 Journal d’audit

```sql
SELECT COUNT(*) AS audit_rows FROM security_audit_logs;

SELECT action, result, COUNT(*) AS n
FROM security_audit_logs
GROUP BY action, result
ORDER BY action, result
LIMIT 50;

-- Références pharmacie encore résolubles (ON DELETE SET NULL autorise des NULL)
SELECT COUNT(*) AS audit_with_pharmacy
FROM security_audit_logs
WHERE pharmacy_id IS NOT NULL;

SELECT COUNT(*) AS audit_orphaned_pharmacy_ref
FROM security_audit_logs a
LEFT JOIN pharmacies p ON p.id = a.pharmacy_id
WHERE a.pharmacy_id IS NOT NULL AND p.id IS NULL;
```

`security_audit_logs` est append-only côté applicatif ; l’absence totale de lignes peut être normale selon l’âge du dump, mais une référence `pharmacy_id` non nulle sans pharmacie correspondante est un signal d’incohérence.

### 3.6 Cohérence temporelle (indicateur à interpréter)

Comparer l’horodatage encodé dans le **nom du dump** (`backup_expiry_YYYY-MM-DD_HH-MM.sql.gz`, interprété en UTC par `scripts/backupRetention.js`) avec quelques maxima observés dans les données :

```sql
SELECT MAX(created_at) AS max_pharmacy_created_at FROM pharmacies;
SELECT MAX(created_at) AS max_user_created_at FROM users;
SELECT MAX(date_scan) AS max_scan_date_scan FROM scans;
SELECT MAX(created_at) AS max_audit_created_at FROM security_audit_logs;
```

Interprétation **prudente** :

- ne **pas** exiger que `MAX(created_at)` (ou `MAX(date_scan)`) soit **égal** à l’heure du dump ;
- l’absence de données très récentes n’est **pas** une preuve d’échec (activité faible, purge, ou dump pris hors pic) ;
- un maximum **largement postérieur** à l’horodatage du dump choisi est en revanche un signal d’alarme (mauvaise cible, mauvais fichier, ou base non vide avant restore) ;
- un maximum **très antérieur** au dump peut être normal ; le croiser avec le contexte métier.

Traiter ces résultats comme un **indicateur**, pas comme un verdict binaire.

### 3.7 Contrôles applicatifs légers (hors SQL)

Sur la base / branche de test uniquement : démarrer l’API contre la cible isolée (URL jamais loguée) et vérifier authentification + listage zones / scans pour une pharmacie connue. Ne pas pointer la production.

---

## 4. Sécurité et précautions

### Interdits

- Restaurer **directement** en production sans décision écrite et procédure de cutover.
- Écraser une base existante **sans** sauvegarde préalable de son état courant.
- Vider automatiquement une branche ou une base.
- Réutiliser `DATABASE_URL` ou `.env.local` de production pour `TARGET_DATABASE_URL`.
- Coller une URL `postgresql://…`, un token OAuth, un secret GitHub Actions ou un contenu de `.env*` dans un ticket, un chat ou ce document.
- Afficher le mot de passe ou l’URL complète dans les logs, captures ou rapports.
- Laisser des dumps `.sql` / `.sql.gz` sur un poste partagé, dans l’arbre git, ou sur un volume non chiffré après l’incident.

### Fichiers locaux

- Stocker les dumps (`.sql.gz` et tout `.sql` décompressé) dans un répertoire temporaire **hors du dépôt**, permissions restrictives.
- Le motif `.gitignore` `backup_expiry_*.sql.gz` ne couvre **pas** nécessairement un fichier `.sql` obtenu via `gunzip -k` / décompression : ne jamais le placer sous le dépôt.
- Après validation de la restauration et clôture de l’incident : suppression **contrôlée** des copies locales, confirmation à deux si possible.

### Responsabilités en incident

| Rôle | Décisions |
|------|-----------|
| Responsable incident | Méthode (PITR vs dump), timestamp / fichier choisi, autorisation de bascule prod, éventuelle réutilisation d’une cible non vide |
| Opérateur technique | Vérification projet/hostname/base Neon, `gzip -t`, restauration durcie §2.4 sur cible vide isolée, SQL §3, purge des copies locales |
| Validation métier | Confirmation que pharmacies / zones / scans critiques sont présents et cohérents avant cutover |

Conserver une trace (sans secrets) : horodatage incident, méthode, nom du fichier dump ou timestamp PITR, projet/hostname/base confirmés (sans URL), résultat des contrôles, décision de bascule (oui/non).

### Rétention Drive

Ne pas lancer `.github/workflows/apply-backup-retention.yml` pendant un incident de restauration : ce workflow est **destructeur** (mise à la corbeille) et protégé par environment d’approbation. L’inventaire dry-run (confirmation d’un nom déjà connu) reste autorisé.

---

## 5. Historique et maintenance

- Un **test de restauration locale a déjà réussi** (données vérifiées via dump). La date exacte et la procédure détaillée de ce test ne sont **pas** reconstituables depuis le dépôt ; ne pas inventer ces détails.
- Ce test **ne constitue pas** un test du **PITR Neon**.
- **Fenêtre PITR Neon actuelle : 6 heures** — limite opérationnelle **constatée et acceptée** ; aucune montée d’offre n’est prévue pour l’allonger.
- Prévoir un **test périodique contrôlé** (par ex. trimestriel) :
  1. prendre un dump Drive récent (ou une copie déjà validée) ;
  2. restaurer uniquement sur base **vide** et isolée, avec la commande durcie §2.4 ;
  3. rejouer les SQL §3 ;
  4. documenter succès/échec (sans secrets) et supprimer les copies locales.
- Mettre à jour ce runbook si le format de backup, la fenêtre PITR ou les noms de tables changent.

---

## Annexes

### A. Références dépôt

| Élément | Emplacement |
|---------|-------------|
| Backup quotidien | `.github/workflows/backup-db.yml` |
| Upload Drive | `scripts/uploadBackupToDrive.sh` |
| Pipeline post-dump (gzip → upload → rétention dry-run) | `scripts/runBackupPipeline.js` |
| Inventaire Drive lecture seule (nom déjà connu) | `scripts/inventoryDriveBackups.js` — `npm run backup:inventory:dry-run` |
| Rétention (calcul) | `scripts/backupRetention.js` |
| Application destructive rétention | `.github/workflows/apply-backup-retention.yml` |
| Schéma tenants / zones / scans / refs | `sql/001_multi_tenant.sql` (+ migrations zones) |
| Journal d’audit | `sql/013_security_audit_logs.sql` |
| Rôle app / RLS | `sql/001_multi_tenant.sql`, usage `server/db.js` |

### B. Checklist rapide incident

1. [ ] Estimer l’heure de l’incident → PITR (< 6 h) ou dump Drive.
2. [ ] Décision responsable : cible **vide** et isolée uniquement pour le premier restore dump.
3. [ ] Console Neon : confirmer projet / hostname / nom de base (pas la prod) ; ne pas logger l’URL.
4. [ ] Interdiction confirmée : pas de `DATABASE_URL` / `.env.local` de production.
5. [ ] Identifier `backup_expiry_…sql.gz` ou timestamp PITR.
6. [ ] Télécharger (Drive) hors dépôt → `gzip -t` → restore durcie §2.4.
7. [ ] Code de sortie 0 **et** SQL §3 (métier, refs, relations, `expiry_app`, indicateur temporel) ; valider métier.
8. [ ] Décision explicite de cutover production (ou abandon / autre stratégie).
9. [ ] Purger les copies locales (`.sql.gz` et tout `.sql` en clair) ; journaliser l’incident sans secrets.
