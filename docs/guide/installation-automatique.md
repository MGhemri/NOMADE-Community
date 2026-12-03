# Automatic first installation / Première installation automatique

## In-place updates / Mise à jour sur place

À partir des versions publiées par la CI, ouvrez **Réglages → Mises à jour** sur la console propriétaire. La carte indique le tag installé, son commit et les notes de la prochaine version stable. Le bouton **Installer** demande confirmation avant de redémarrer NOMADE. Le badge sur Réglages signale une version disponible.

Le démarrage depuis une carte SD vierge utilise le même bootstrap. Le bootstrap choisit par défaut la dernière release stable officielle, et un Pi dont le service est déjà installé suit le parcours de mise à jour. Privilégiez le `get.sh` d'une version officielle récente.

L'adoption d'une ancienne installation modifiée est une opération unique en console avec `--adopt-current=<empreinte SHA256>`. Utilisez d'abord `--check` pour relever l'empreinte, comparez les fichiers locaux avec le candidat et réintégrez les fonctionnalités nécessaires dans la release officielle. L'adoption exige les mêmes migrations SQL et les mêmes unités systemd. Le programme conserve l'ancien code et une sauvegarde root de la configuration, du coffre et de MariaDB dans le dossier de travail affiché après la mise à jour.

For an existing installation, use a Community release that includes `update.sh`.
Pour une installation existante, choisissez une release Community qui fournit `update.sh`.

```bash
curl -fsSL https://github.com/nomade-project/NOMADE-Community/releases/latest/download/get.sh -o nomade-get.sh
sudo bash nomade-get.sh --update --check
sudo bash nomade-get.sh --update
```

Le contrôle préalable exige une installation Community gérée par systemd et compare le code installé à son tag officiel. Une divergence de migrations SQL ou d'unités de service demande une procédure adaptée.

La mise à jour prépare le code et ses dépendances, puis vérifie le démarrage et l'isolation de la console. En cas d'échec, elle remet en service le code précédent. Elle conserve la configuration, la base MariaDB, le coffre, les autorisations OAuth et les sauvegardes existantes. Le retour au code précédent ne restaure pas la base de données.

**Experimental — dedicated fresh Debian 12/13 or Raspberry Pi OS 64-bit (ARM64/AMD64).** Do not run on an existing installation or database host. The examples use the v1.0.0 release tag. Review the script before granting root privileges and record the checkout SHA. `EXPORT-MANIFEST.json` records the historical RC.1 export. Use the v1.0.0 release tag to identify this version.

## English

### Short command

On a dedicated, fresh Debian 12/13 or Raspberry Pi OS 64-bit machine (terminal open on that machine):

```bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/nomade-project/NOMADE-Community/v1.0.0/get.sh)"
```

`get.sh` is short: read it first at the address above. It installs git if needed, downloads one pinned copy of the official repository to `/usr/local/src/NOMADE-Community`, checks it, then starts `install.sh` unchanged (with `--rpi-connect` automatically on a Raspberry Pi running Connect). Add `nomade <tag or 40-character commit>` after the closing quote to install a specific version, or `nomade --check` to test everything except the installation. It cannot be piped into `bash`: the installer needs an interactive terminal.

Before you start, prepare (once): a free Tailscale account ([sign up](https://login.tailscale.com/start)) and *HTTPS Certificates* turned on ([DNS page](https://login.tailscale.com/admin/dns)). The installer will show the link to allow *Funnel* when needed.

**Public access (default choice, optional).** At the end the installer offers to open NOMADE through Tailscale Funnel: `https://<your-host>` then opens the owner console in any browser, and Claude, ChatGPT and Antigravity can reach the MCP endpoint, with no Tailscale app on the browsing device. Funnel must be allowed once on your Tailscale account (the installer shows the link and continues by itself). The first activation can take up to 10 minutes to reach public DNS. The opening is transactional (previous network state restored and verified on any failure) and reports whether public access is *verified*, or *published but still propagating*; check from any outside machine with `node scripts/nomade-public-check.mjs <your-host>`. Decline, or add `--private` to the command, to keep NOMADE private on your tailnet; close it later with `sudo node /opt/nomade/current/scripts/nomade-public.mjs off`. Claude and Antigravity are enabled as readers; ChatGPT needs its exact callback (see `docs/guide/connecter-une-ia.md`).

### Raspberry Pi Connect (recommended for Raspberry Pi)

In Raspberry Pi Imager select Raspberry Pi OS Lite (64-bit), configure your user and network, enable Raspberry Pi Connect and link your own Raspberry Pi ID. After boot, visit https://connect.raspberrypi.com/, select your device and open Remote shell. Connect Lite supports this without a desktop. Keep the web terminal open and do not update Connect during the session. See the [official Connect instructions](https://www.raspberrypi.com/documentation/services/connect.html).

Read the [experimental installer](../../install.sh) before authorizing root execution. Copy the entire single line below (no prompt or line-continuation characters). Click inside the Remote shell, paste with **Shift+Insert** or the right-click menu, verify the command, and press Enter if it has not already started. Use Ctrl+Insert or the right-click menu to copy terminal output; Ctrl+C interrupts a running command.

```bash
(command -v git >/dev/null || (sudo apt-get update && sudo apt-get install -y git)) && git clone --branch v1.0.0 https://github.com/nomade-project/NOMADE-Community.git && cd NOMADE-Community && bash -n install.sh && sudo bash install.sh --rpi-connect
```

No local SSH client or server IP is needed. The installer checks package transactions to avoid changing Connect itself, prints normal browser-copyable URLs, and waits for Tailscale DNS/HTTPS readiness. Prepare your browser device with Tailscale on the same tailnet, test the permanent private NOMADE URL printed by the installer, then confirm to generate the single-use link. Connect supplies a remote terminal, not a proxy for the NOMADE HTTPS service. If the page is unreachable, answer n in the installer for private network diagnostics; answer y only after opening it. Use your own Tailscale account, confirm the intended network if the server is already enrolled, and connect your browser device to that same tailnet with permission for TCP 8443. Signing into the Tailscale website alone does not connect the device. On a fresh tailnet the initial policy usually permits device-to-device traffic; on existing networks review the [access controls](https://login.tailscale.com/admin/acls) with the administrator. NOMADE does not alter these rules. Do not switch the tailnet of an initialized NOMADE instance without a planned hostname and identity migration. If the session disconnects before database creation, reconnect and run `cd ~/NOMADE-Community && sudo bash install.sh --rpi-connect` from the same unchanged checkout; after partial provisioning, inspect the diagnostic instead of deleting anything.

### Universal SSH installation

Connect to your own server using any SSH client. Your server address and Linux username depend on your network and are not NOMADE settings. Run the following **on the Linux server** (use an exact published installer commit for qualification):

```bash
sudo apt-get update && sudo apt-get install -y git
git clone --branch v1.0.0 https://github.com/nomade-project/NOMADE-Community.git
cd NOMADE-Community
bash -n install.sh
less install.sh
sudo bash install.sh
```

Quit the script viewer with q before running the last command. The installer provisions Node.js/npm, MariaDB, Tailscale, HTTPS, local configuration, a fresh Markdown vault and systemd service. It never enables public Funnel by default.

Follow Tailscale's browser or QR instructions. New and existing accounts are supported; use the same account throughout, preferably a private browser window if account sessions conflict. Enable MagicDNS and HTTPS Certificates when prompted. These external account and certificate consents cannot be automated by NOMADE.

After server health checks, prepare the device you will use to browse NOMADE: join the same Tailscale network on your computer or phone ([official downloads](https://tailscale.com/download)). Then answer y in SSH to create your short-lived private setup link. Open it on the connected device to set your owner password, TOTP and passkey. Never share that link.

An ordinary SSH session on a headless server cannot open a browser on the remote computer by itself. If you do not want Tailscale on your browser device, use the optional SSH launcher in the [manual guide](installation.md); it needs Node.js and OpenSSH on that device and preserves HTTPS hostname validation. An experimental Windows-driven installation client is also available at `scripts/nomade-install-windows.ps1`, but is not required for the universal SSH route.

## Français

### Commande courte

Sur une machine dédiée et neuve, Debian 12/13 ou Raspberry Pi OS 64 bits (terminal ouvert sur cette machine) :

```bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/nomade-project/NOMADE-Community/v1.0.0/get.sh)"
```

`get.sh` est court : lisez-le d'abord à l'adresse ci-dessus. Il installe git si besoin, télécharge une copie épinglée du dépôt officiel dans `/usr/local/src/NOMADE-Community`, la vérifie, puis lance `install.sh` sans le modifier (avec `--rpi-connect` automatiquement sur un Raspberry Pi qui utilise Connect). Ajoutez `nomade <tag ou commit de 40 caractères>` après le guillemet fermant pour installer une version précise, ou `nomade --check` pour tout tester sauf l'installation. Il ne peut pas être envoyé dans un tube vers `bash` : l'installateur a besoin d'un terminal interactif.

Préparez d'abord (une seule fois) : un compte Tailscale gratuit ([inscription](https://login.tailscale.com/start)) et l'option *HTTPS Certificates* activée ([page DNS](https://login.tailscale.com/admin/dns)). L'installateur affichera le lien pour autoriser *Funnel* au moment voulu.

**Accès public (choix proposé par défaut, facultatif).** À la fin, l'installateur propose d'ouvrir NOMADE par Tailscale Funnel : `https://<votre-hôte>` ouvre alors la console dans n'importe quel navigateur, et Claude, ChatGPT et Antigravity peuvent joindre le MCP, sans application Tailscale sur l'appareil qui navigue. Funnel doit être autorisé une fois dans votre compte Tailscale (l'installateur affiche le lien et continue seul). La première activation peut mettre jusqu'à 10 minutes à atteindre le DNS public. L'ouverture est transactionnelle (état réseau précédent restauré et vérifié en cas d'échec) et indique si l'accès public est *vérifié* ou *publié mais encore en propagation* ; vérifiez depuis n'importe quelle machine extérieure avec `node scripts/nomade-public-check.mjs <votre-hôte>`. Refusez, ou ajoutez `--private` à la commande, pour garder NOMADE privé sur votre tailnet ; fermez ensuite avec `sudo node /opt/nomade/current/scripts/nomade-public.mjs off`. Claude et Antigravity sont activés comme lecteurs ; ChatGPT demande son URL de retour exacte (voir `docs/guide/connecter-une-ia.md`).

**Version 1.0.0.** Les exemples utilisent le tag de cette version. Consultez le script avant de l’exécuter en root et conservez le SHA du checkout. `EXPORT-MANIFEST.json` reste le manifeste de l’export historique RC.1.

### Raspberry Pi Connect (recommandé sur Raspberry Pi)

Dans Raspberry Pi Imager, choisissez Raspberry Pi OS Lite (64 bits), configurez le réseau et votre utilisateur, activez Raspberry Pi Connect et associez votre propre Raspberry Pi ID. Après démarrage, ouvrez https://connect.raspberrypi.com/, sélectionnez votre appareil puis Remote shell. Connect Lite permet ce parcours sans bureau graphique. Gardez l'onglet du terminal ouvert et ne mettez pas Connect à jour pendant la session. Voir la [documentation officielle](https://www.raspberrypi.com/documentation/services/connect.html).

Consultez [le script expérimental](../../install.sh) avant d'autoriser son exécution administrateur. Copiez la ligne entière ci-dessous, cliquez dans Remote shell, collez avec **Maj+Inser (Shift+Insert)** ou le menu du clic droit, vérifiez la commande, puis appuyez sur Entrée si elle n'a pas déjà démarré. Pour copier un diagnostic depuis le terminal, utilisez Ctrl+Inser ou le menu du clic droit. Ctrl+C interrompt la commande.

```bash
(command -v git >/dev/null || (sudo apt-get update && sudo apt-get install -y git)) && git clone --branch v1.0.0 https://github.com/nomade-project/NOMADE-Community.git && cd NOMADE-Community && bash -n install.sh && sudo bash install.sh --rpi-connect
```

Aucun client SSH local ni adresse IP à connaître. L'installateur vérifie que les transactions APT ne modifient pas Connect lui-même, affiche les URL en texte simple et attend la disponibilité de Tailscale DNS/HTTPS. Connectez l'appareil navigateur au même tailnet, ouvrez l'adresse permanente privée affichée par NOMADE, puis confirmez pour générer le lien à usage unique. Connect fournit un terminal distant, pas un proxy HTTPS pour NOMADE. Si la page est inaccessible, répondez n dans l'installateur pour obtenir les diagnostics réseau; répondez y uniquement lorsque la page est ouverte. Utilisez votre propre compte Tailscale, confirmez le réseau voulu si le serveur est déjà associé, et connectez l'appareil navigateur à ce même tailnet avec permission TCP 8443. Une connexion au site web Tailscale ne connecte pas l'appareil au réseau privé. Un nouveau tailnet autorise normalement les communications entre appareils par sa politique initiale; sur un réseau existant, consultez les [règles d'accès](https://login.tailscale.com/admin/acls) avec son administrateur. NOMADE ne les modifie pas. Ne changez pas le tailnet d'une instance NOMADE déjà initialisée sans migration planifiée du nom d'hôte et de l'identité. Si la session est coupée avant la création de la base, reconnectez-vous et exécutez `cd ~/NOMADE-Community && sudo bash install.sh --rpi-connect` depuis le même checkout inchangé; après initialisation partielle, conservez le diagnostic sans rien effacer.

### Installation SSH universelle

Connectez-vous à votre propre serveur avec le client SSH de votre choix. L'adresse locale et l'identifiant Linux sont propres à votre installation. Exécutez ces commandes **sur le serveur Linux** (en recette, utilisez le commit exact du candidat publié) :

```bash
sudo apt-get update && sudo apt-get install -y git
git clone --branch v1.0.0 https://github.com/nomade-project/NOMADE-Community.git
cd NOMADE-Community
bash -n install.sh
less install.sh
sudo bash install.sh
```

Quittez la consultation du script avec q avant la dernière commande. L'installateur prépare Node.js/npm, MariaDB, Tailscale, HTTPS, les clés locales, le coffre Markdown vierge et le service systemd. Aucun Funnel public n'est activé automatiquement.

Suivez les instructions Tailscale dans le navigateur ou via le QR code. Vous pouvez créer un nouveau compte ou utiliser un compte existant. En cas de conflit de session, utilisez une fenêtre privée. Activez MagicDNS et les certificats HTTPS si demandé. NOMADE ne peut pas accepter ces autorisations externes à votre place.

Après les contrôles du serveur, préparez votre ordinateur ou téléphone : connectez Tailscale au même réseau privé ([téléchargements officiels](https://tailscale.com/download)). Répondez ensuite y dans SSH pour générer le lien propriétaire privé temporaire. Ouvrez ce lien depuis l'appareil connecté pour choisir votre mot de passe et configurer TOTP et passkey. Ne partagez jamais ce lien.

Une session SSH ordinaire ne peut pas lancer à elle seule le navigateur du poste distant. Si vous ne souhaitez pas Tailscale sur votre poste client, le lanceur SSH facultatif du [guide manuel](installation.md) utilise Node.js et OpenSSH côté client, en préservant la validation HTTPS. Le client Windows expérimental `scripts/nomade-install-windows.ps1` reste une alternative, jamais un prérequis.

## Limits / Limites

No automatic recovery after partial database or product initialization, no automated certificate renewal, no automatic public MCP exposure, assistant enrollment or backups. If a step fails, retain the redacted diagnostic; never erase data to bypass a refusal. The first-run dashboard must still be qualified on real client devices. / Pas de reprise automatique après création partielle de la base ou du produit, ni de renouvellement automatique du certificat. L'accès au dashboard reste à qualifier sur de vrais postes clients.
