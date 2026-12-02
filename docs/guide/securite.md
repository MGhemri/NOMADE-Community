# Sécurité et sauvegardes

## Ce qui protège votre installation

- **Accès des IA** : OAuth 2.1 avec PKCE, un client et un consentement par assistant, révocation immédiate et durable.
- **Propriétaire** : passkey, ou secret et code TOTP, avec un limiteur de tentatives. Aucun secret prédéfini à l'installation.
- **Console** : servie sur son propre port (8443), séparée du MCP et de l'OAuth, et protégée par votre passkey et votre code TOTP avec un limiteur de tentatives. Par défaut, vous choisissez à la fin de l'installation de l'ouvrir sur Internet (Tailscale Funnel) ou de la garder **privée** sur votre réseau Tailscale (`--private`). L'ouverture se ferme à tout moment avec `sudo node /opt/nomade/current/scripts/nomade-public.mjs off`. Ouverte, la console expose une page de connexion à Internet : gardez une passkey, un TOTP et un système à jour.
- **Limiteur de requêtes** : sur le MCP public, une limite globale s'applique avant toute vérification de jeton, puis une limite par assistant.
- **Écriture** : uniquement dans le coffre que vous avez autorisé nominativement, en création seule.

## Récupération du compte propriétaire

NOMADE V1.0 ne délivre **pas** de codes de récupération. La récupération se fait uniquement **sur le serveur**, par une personne disposant des droits administrateur. Aucune procédure ne passe par l'accès public.

**Mot de passe oublié ou passkey perdue** (le téléphone TOTP est toujours disponible) :

```bash
sudo node scripts/nomade-setup-link.mjs --recovery
```

La commande émet un nouveau lien d'amorçage, à usage unique et limité dans le temps. Ouvrez-le depuis votre réseau privé, puis définissez un nouveau mot de passe à l'étape 2. Revenez ensuite à l'étape 3 et validez un code TOTP. Finalisez à l'étape 6. Une fois connecté, révoquez la passkey perdue dans la console, puis enregistrez-en une nouvelle.

**Téléphone TOTP perdu ou clé TOTP exposée** : la commande `--recovery` seule **ne change pas** la clé TOTP. Elle réaffiche le même QR code. Renouvelez donc la clé avant d'émettre le lien.

1. Remplacez la clé `ownerTotpKey` dans la configuration. La commande conserve les droits du fichier et n'affiche pas la clé :

   ```bash
   sudo node -e "const f='/etc/nomade/config.json',fs=require('fs'),c=JSON.parse(fs.readFileSync(f,'utf8'));c.ownerTotpKey=require('crypto').randomBytes(32).toString('base64url');fs.writeFileSync(f,JSON.stringify(c,null,1)+'\\n')"
   ```

2. Redémarrez le service pour charger la nouvelle clé :

   ```bash
   sudo systemctl restart nomade-home.service
   ```

3. Émettez un lien de récupération :

   ```bash
   sudo node scripts/nomade-setup-link.mjs --recovery
   ```

4. Ouvrez le lien. À l'étape 3, scannez le **nouveau** QR code, puis validez un code. Finalisez à l'étape 6.
5. Supprimez l'ancienne entrée NOMADE de votre application d'authentification. Si `/etc/nomade/owner-bootstrap.json` existe encore, l'entrée TOTP qu'il contient est désormais caduque.

Ces étapes ne touchent ni les accès OAuth des assistants, ni le coffre, ni les autres clés du serveur. Après une suspicion de compromission, révoquez aussi les assistants concernés depuis la console.

## Sauvegarde

`scripts/nomade-backup.mjs` produit une archive chiffrée et authentifiée (AES-256-GCM). Elle contient :

- la base de données ;
- l'historique Git complet du coffre ;
- la configuration.

Gardez la clé de sauvegarde **aussi hors de la machine**. Une copie de chaque archive peut partir vers un disque ou un partage externe, avec une durée de conservation bornée. L'unité systemd fournie lance une sauvegarde chaque jour.

## Restauration

`scripts/nomade-restore.mjs` restaure **toujours à part** : dans un nouveau répertoire et, si vous le demandez, dans une nouvelle base vide. Il vérifie la clé, l'intégrité de chaque fichier et l'historique du coffre. L'installation en service n'est jamais modifiée.
