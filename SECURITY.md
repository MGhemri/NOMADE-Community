# Security / Sécurité

[English](#english) · [Français](#français)

## English

### Reporting a vulnerability

Do not publish exploitable details in a public issue. Use the project's GitHub **Report a vulnerability** feature (private security advisory). Include:

- the version (`package.json`) or commit;
- impact and conditions (configuration, identity profile, public or private exposure);
- reproduction steps, using fictional data only.

You will receive an acknowledgment. Fixes are published with a security advisory and release note.

### Scope

The Home connector (OAuth, MCP, authenticated administration console), document submission and publication chain, installation, backup and restore tools are in scope.

Third-party deployments, their configurations and external services (AI providers, hosting providers) are out of scope.

### Design principles

Expected guarantees are detailed in `docs/guide/securite.md`:

- read-only by default;
- explicit owner consent for every write permission;
- administration console on a separate listener, optionally exposed with explicit owner consent and protected by HTTPS, owner authentication and CSRF checks;
- secrets encrypted at rest;
- immediate and persistent revocation.

Any deviation from these guarantees is treated as a vulnerability.

---

## Français

### Signaler une vulnérabilité

Ne publiez pas de détail exploitable dans une issue publique. Utilisez la fonction **« Report a vulnerability »** (avis de sécurité privé) du dépôt GitHub du projet. Indiquez :

- la version (`package.json`) ou le commit ;
- l'impact et les conditions (configuration, profil d'identité, exposition publique ou privée) ;
- les étapes de reproduction, avec des données fictives uniquement.

Vous recevrez un accusé de réception. Les correctifs sont publiés avec un avis de sécurité et une note de version.

### Périmètre

Sont concernés : le connecteur Home (OAuth, MCP, console d'administration authentifiée), la chaîne de dépôt et de publication documentaire, les outils d'installation, de sauvegarde et de restauration.

Les déploiements de tiers, leurs configurations et les services externes (fournisseurs d'IA, hébergeurs) sont hors périmètre.

### Principes de conception

Les garanties attendues sont détaillées dans `docs/guide/securite.md` :

- lecture seule par défaut ;
- consentement explicite du propriétaire pour chaque droit d'écriture ;
- console d'administration sur un listener séparé, exposée facultativement avec le consentement explicite du propriétaire, protégée par HTTPS, l'authentification propriétaire et les contrôles CSRF ;
- secrets chiffrés au repos ;
- révocation immédiate et durable.

Tout écart à ces garanties est traité comme une vulnérabilité.
