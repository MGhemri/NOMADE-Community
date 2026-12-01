# Sécurité

## Signaler une vulnérabilité

Ne publiez pas de détail exploitable dans une issue publique. Utilisez la fonction **« Report a vulnerability »** (avis de sécurité privé) du dépôt GitHub du projet. Indiquez :

- la version (`package.json`) ou le commit ;
- l'impact et les conditions (configuration, profil d'identité, exposition publique ou privée) ;
- les étapes de reproduction, avec des données fictives uniquement.

Vous recevrez un accusé de réception. Les correctifs sont publiés avec un avis de sécurité et une note de version.

## Périmètre

Sont concernés : le connecteur Home (OAuth, MCP, console privée), la chaîne de dépôt et de publication documentaire, les outils d'installation, de sauvegarde et de restauration.

Les déploiements de tiers, leurs configurations et les services externes (fournisseurs d'IA, hébergeurs) sont hors périmètre.

## Principes de conception

Les garanties attendues sont détaillées dans `docs/guide/securite.md` :

- lecture seule par défaut ;
- consentement explicite du propriétaire pour chaque droit d'écriture ;
- console d'administration non exposée publiquement ;
- secrets chiffrés au repos ;
- révocation immédiate et durable.

Tout écart à ces garanties est traité comme une vulnérabilité.
