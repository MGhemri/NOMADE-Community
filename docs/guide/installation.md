# Installer NOMADE

Ce guide installe une instance **vierge** : aucun projet, aucune donnée, aucun secret prédéfini. Chaque étape correspond à un outil livré. L'enchaînement complet est vérifié par la recette `test/fresh-install-home.test.mjs`.

## Prérequis

| Élément | Version / remarque |
|---|---|
| Système | Linux x64 ou ARM64 (Raspberry Pi 4/5 compris) |
| Node.js | 22 ou 24 (sur Debian / Raspberry Pi OS où `apt` fournit Node 20, installez Node 22 ou 24 via NodeSource ou nodejs.org) |
| MariaDB | 10.11 ou plus, sur la même machine (écoute sur `127.0.0.1`), avec ses outils clients `mariadb` et `mariadb-dump` |
| Git, tar | versions de la distribution |
| Nom de domaine HTTPS | une origine `https://votre-hôte` sur le port 443, avec un certificat valide pour ce nom (par exemple via `tailscale cert`) |

Aucun service payant n'est nécessaire. GitHub est facultatif.

## 1. Code et compte de service

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin nomade
sudo mkdir -p /opt/nomade/current
# Copier la version publiée de NOMADE dans /opt/nomade/current, puis :
cd /opt/nomade/current && sudo npm ci --omit=dev --ignore-scripts
```

## 2. Configuration (prise de possession)

```bash
sudo install -d -m 0700 /etc/nomade
sudo node scripts/nomade-init.mjs --config-dir /etc/nomade --origin https://votre-hôte
```

La console et la mémoire documentaire peuvent démarrer sans agent configuré. Pour activer un client dès l'installation, ajoutez les options qui le concernent, `--chatgpt-callback <URL de rappel>`, `--claude` ou `--antigravity`.

L'outil crée deux fichiers et n'écrase jamais un fichier existant :

- `config.json` : clés générées localement, et seulement l'empreinte des secrets du propriétaire ;
- `owner-bootstrap.json` (0600) : le secret propriétaire, le secret de la console et l'URI TOTP à scanner dans votre application d'authentification. **Lisez-le une fois, enregistrez votre TOTP puis une passkey, et supprimez-le.**

Options :

- `--admin-port` : port privé de la console, 8443 par défaut ;
- `--chatgpt-callback`, `--claude`, `--antigravity` : clients IA à autoriser.

## 3. Base de données

Créez une base `nomade_home_connector` et un compte du même nom, lié à `127.0.0.1`, avec le mot de passe `dbPassword` de `config.json`. Ce compte reçoit seulement `SELECT, INSERT, UPDATE, DELETE`. Appliquez ensuite le schéma avec un compte d'administration TCP sur `127.0.0.1` (sur Debian/Ubuntu où `root@localhost` utilise `unix_socket`, créez un compte administrateur TCP temporaire sur `127.0.0.1` puis supprimez-le après la migration). Son URL de connexion suit la forme `mariadb://<compte>:<mot de passe>@127.0.0.1:3306/nomade_home_connector` ; gardez-la dans la variable `NOMADE_DB_URL` plutôt que dans l'historique du terminal :

```bash
node scripts/nomade-migrate.mjs --db-url "$NOMADE_DB_URL"
```

L'outil est rejouable : il sert aussi pour les mises à jour.

## 4. Coffre vierge et première génération

```bash
sudo node scripts/nomade-init-vault.mjs --vault /var/lib/nomade/vault --config-dir /etc/nomade
sudo install -d -m 0750 /etc/nomade/documentary /var/lib/nomade/generations
sudo node scripts/nomade-publish-initial.mjs --vault /var/lib/nomade/vault \
  --out /var/lib/nomade/generations --profile /etc/nomade/documentary/documentary.json
```

- **Le coffre** est un dépôt Git Markdown, ouvrable dans Obsidian.
- **Autorisation nominative** : `vault-authorization.json` désigne ce coffre comme le seul où NOMADE pourra écrire.
- **Politique initiale** : `policy.json` ne contient encore aucun agent ni projet.
- **Première génération** : c'est ce que les IA liront. Au départ, elle ne contient aucun projet.

## 5. Certificat et droits

Placez `tls.pem` et `tls.key` (certificat de votre origine) dans `/etc/nomade`. Les fichiers de `/etc/nomade` et `/etc/nomade/documentary` appartiennent à `root`, avec le groupe du service, en mode 0640. Les générations sont lisibles par ce groupe. Créez un répertoire d'index Context Engine qui appartient au service.

## 6. Démarrage

Variables d'environnement du service :

| Variable | Valeur |
|---|---|
| `MEMORY_HUB_MODE` | `home-connector-preview` |
| `NOMADE_HOME_CONNECTOR_DIR` | `/etc/nomade` |
| `NOMADE_HOME_DOCUMENTARY_DIR` | `/etc/nomade/documentary` |
| `NOMADE_HOME_CONTEXT_INDEX_DIR` | répertoire de l'index |

Lancez `node app-home-connector.mjs` sous le compte `nomade`, par exemple avec une unité systemd. Le service écoute sur `127.0.0.1:18445` (MCP et OAuth) et sur `127.0.0.1:<admin-port>` (console).

Les unités fournies correspondent aux chemins de ce guide. Installez `deploy/systemd/nomade-home.service` dans `/etc/systemd/system`. Créez l'index au préalable avec `sudo install -d -m 0700 -o nomade -g nomade /var/lib/nomade/index`. Vérifiez que le service peut traverser `/var/lib/nomade` sans accès au sous-répertoire privé `vault`.

### Publication automatique, sur choix du propriétaire

Sur une installation neuve, avant de démarrer le service, désignez les agents de dépôt déjà configurés à l'étape 2.

```bash
sudo node scripts/nomade-enable-publication.mjs --proposer chatgpt --project-creator chatgpt
sudo install -m 0644 deploy/systemd/nomade-home.service deploy/systemd/nomade-owner-runner.service \
  deploy/systemd/nomade-owner-runner.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now nomade-home.service nomade-owner-runner.timer
```

Omettez `--project-creator` pour limiter le client au dépôt. Le générateur lie le serveur au coffre privé de cette installation et prépare les chemins, la politique et le miroir Git sans contenu de notes. Le runner traite les brouillons toutes les deux minutes. Pour publier des rapports, le propriétaire renseigne aussi les projets et les quotas dans `policy.json`. Le consentement strict demande un nouveau consentement après une nouvelle génération. Le service prend en charge cette génération sans redémarrer.

## 7. Exposition réseau

- **Public** : uniquement l'origine MCP et OAuth, `https://votre-hôte` → `127.0.0.1:18445`. Avec Tailscale : `sudo tailscale funnel --bg --tcp 443 tcp://127.0.0.1:18445`. Tout relais TCP vers ce port, qui laisse le TLS de bout en bout, convient aussi.
- **Public, sans application sur le poste client (choix de l'installateur automatique)** : `sudo node scripts/nomade-public.mjs on` publie le MCP sur `https://votre-hôte` (qui redirige vers la console) et la console sur `https://votre-hôte:8443/admin`, par Tailscale Funnel. `off` referme, `status` affiche l'état. L'ouverture est **transactionnelle** : l'état Tailscale précédent est enregistré, restauré et vérifié si une étape échoue, et la commande ne dit « reste privé » que si c'est vérifié. Elle distingue trois états : *publication demandée*, *propagation DNS en cours* (l'adresse ne répond pas encore) et *accès public vérifié* (chaque point répond exactement comme attendu : redirection de la racine, métadonnées OAuth, MCP refusant l'anonyme, console). Depuis n'importe quelle machine extérieure, sans Tailscale : `node scripts/nomade-public-check.mjs votre-hôte`. Funnel doit être autorisé une fois dans votre compte Tailscale (un lien est affiché). La console reste protégée par passkey et TOTP, mais une page de connexion devient visible sur Internet.
- **Privé (Tailscale sur le poste client)** : la console n'est alors pas publiée sur Internet. Avec Tailscale : `sudo tailscale serve --bg --tcp 8443 tcp://127.0.0.1:8443`. Installez Tailscale sur votre PC ou téléphone, puis ouvrez directement `https://votre-hôte:8443` (favori permanent, zéro tunnel, fonctionne en LAN et à distance).
- **Privé (sans Tailscale sur le poste client — Windows, macOS, Linux)** : copiez `scripts/nomade-open.mjs` sur votre poste client et lancez :
  ```bash
  node nomade-open.mjs --host votre-hôte --ssh <utilisateur>@<ip-lan> --create-shortcut
  ```
  Le lanceur vérifie la connexion HTTPS réelle (certificat, nom d'hôte et réponse NOMADE), ouvre automatiquement un tunnel local `127.0.0.1:8443` avec reconnexion automatique, installe une copie autonome dans `~/.nomade/nomade-open.mjs` et crée un raccourci permanent **NOMADE** sur votre Bureau. Le chiffrement TLS de bout en bout, la vérification de l'identité SSH, WebAuthn (`rpID`) et l'isolation de la console restent intégralement préservés.

### Première configuration guidée (prise de possession)

Vérifiez l'installation et générez votre lien privé d'amorçage à usage unique (aucun identifiant technique à copier manuellement) :

```bash
node scripts/nomade-check.mjs
sudo node scripts/nomade-setup-link.mjs
```

Ouvrez le lien affiché dans votre navigateur pour définir votre mot de passe propriétaire, scanner le QR code TOTP, et enregistrer votre passkey WebAuthn. Une fois validé, l'assistant est définitivement verrouillé. Vos prochaines visites sur `https://votre-hôte:8443` ouvrent directement la connexion propriétaire. NOMADE V1.0 ne délivre pas de codes de récupération : en cas de perte d'accès, la récupération se fait sur le serveur avec `sudo node scripts/nomade-setup-link.mjs --recovery`. Si le téléphone TOTP est perdu, renouvelez d'abord la clé TOTP. La procédure complète figure dans [Sécurité et sauvegardes](securite.md#récupération-du-compte-propriétaire).

## 8. Sauvegardes

Créez les répertoires d'état avant d'activer les sauvegardes complètes. Cette étape fonctionne aussi sur une installation où le runner et le rafraîchissement ne sont pas encore activés.

```bash
sudo install -d -m 0700 /var/lib/nomade/runner /var/lib/nomade/applicator
sudo install -d -m 0750 -o nomade -g nomade /var/lib/nomade/refresh
```

Créez une clé de 32 octets, et conservez-en **aussi une copie hors de la machine** :

```bash
head -c 32 /dev/urandom | sudo tee /etc/nomade/backup.key >/dev/null && sudo chmod 600 /etc/nomade/backup.key
```

Créez ensuite `/etc/nomade/backup.json` :

```json
{"db_url": "<URL d'administration de la base, comme NOMADE_DB_URL>",
 "vault": "/var/lib/nomade/vault",
 "config_files": ["/etc/nomade/config.json", "/etc/nomade/policy.json", "/etc/nomade/vault-authorization.json"],
 "key_file": "/etc/nomade/backup.key", "out_dir": "/var/backups/nomade",
 "copy_to": "/mnt/sauvegarde-externe/nomade", "retain": 14,
 "runtime": {
   "runner": "/var/lib/nomade/runner", "applicator": "/var/lib/nomade/applicator",
   "refresh": "/var/lib/nomade/refresh", "generations": "/var/lib/nomade/generations",
   "profile": "/etc/nomade/documentary/documentary.json"
 }}
```

Indiquez dans `config_files` les fichiers propres à votre installation (TLS, politique, configurations de service et du runner). La sauvegarde complète prend le verrou du runner, vérifie les empreintes de la projection active et refuse un coffre ayant des changements non commités. Le bundle Git exclut les fichiers ignorés. Le répertoire de copie externe doit déjà être monté et accessible avant l'exécution. Le fichier chiffré y est relu et vérifié avant de purger les anciennes sauvegardes.

Activez enfin `deploy/systemd/nomade-backup.timer` (sauvegarde quotidienne, rattrapée au redémarrage).

**Restauration** : elle se fait toujours à part, sans toucher à l'installation en service.

```bash
node scripts/nomade-restore.mjs --file <archive.nbk> --key /etc/nomade/backup.key --into /tmp/restauration \
  [--db-url "<URL d'administration d'une nouvelle base vide>"]
```

L'archive est chiffrée et authentifiée (AES-256-GCM). La restauration vérifie les fichiers, reconstruit le coffre depuis son historique Git, et ouvre la projection à partir de ses empreintes archivées. Les journaux et l'état de publication se retrouvent dans `runtime/`. Pour reconstruire une instance, rétablissez les chemins d'origine et leurs droits avant le démarrage. L'index Context Engine est reconstruit à la première ouverture.
