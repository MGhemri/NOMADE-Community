# Contributing to NOMADE / Contribuer à NOMADE

[English](#english) · [Français](#français)

## English

Thank you for your interest. NOMADE is distributed under the Apache-2.0 license (see `LICENSE` and `NOTICE`).

### Before proposing a change

- **No personal data** in code, tests, examples or documentation: use fictional data and `example.org`, `example.invalid` or `localhost` only.
- **No secrets**, even realistic-looking dummy values: the secret detector rejects such patterns in notes, and the export tool rejects secret-like values.
- The V1.0 functional scope is frozen. New features start with a discussion issue.

### Development and testing

Prerequisites: Node.js 22 or 24, disposable MariaDB 10.11, `git`, `openssl`.

```bash
npm ci
```

```bash
MARIADB_TEST_URL='mariadb://<test user>:<password>@127.0.0.1:3306/aimh_test' node --test --test-concurrency=1 test/*.test.mjs
```

CI runs the same suite on Node 22 and 24 and rejects skipped tests. Security changes (OAuth, consent, revocation, vault, publication) must include a test that fails without the change.

### Style

- ES modules, no additional dependency without justification.
- Short error messages, no sensitive data.
- User documentation in `docs/guide/` must be maintained in English and French, with equivalent content and instructions; it ships with each installation (system project "NOMADE — Guide & Documentation"). Existing French-only guides must be translated as part of documentation work.

### Name and logo

Independent non-commercial projects may incorporate NOMADE into their identity with clear attribution and a visible link to the official project. Commercial branding requires prior written permission. See the [brand policy](TRADEMARK.md); Apache-2.0 software rights remain unchanged.

### Contribution license

By submitting a contribution, you agree that it is distributed under Apache-2.0 (section 5).

---

## Français

Merci de votre intérêt. NOMADE est distribué sous licence Apache-2.0 (voir `LICENSE` et `NOTICE`).

### Avant de proposer une modification

- **Aucune donnée personnelle** dans le code, les tests, les exemples ou la documentation : uniquement des données fictives et des domaines `example.org`, `example.invalid` ou `localhost`.
- **Aucun secret**, même factice et réaliste : le détecteur de secrets refuse ces motifs dans les notes, et l'outil d'export refuse les valeurs qui ressemblent à des secrets.
- Le périmètre fonctionnel de la V1.0 est figé. Une nouvelle fonctionnalité commence par une issue de discussion.

### Développer et tester

Prérequis : Node.js 22 ou 24, MariaDB 10.11 (jetable), `git`, `openssl`.

```bash
npm ci
```

```bash
MARIADB_TEST_URL='mariadb://<compte de test>:<mot de passe>@127.0.0.1:3306/aimh_test' node --test --test-concurrency=1 test/*.test.mjs
```

La CI exécute la même suite sur Node 22 et 24 et refuse tout test ignoré. Une modification de la sécurité (OAuth, consentement, révocation, coffre, publication) doit être accompagnée d'un test qui échoue sans elle.

### Style

- Modules ES, sans dépendance supplémentaire sauf justification.
- Messages d'erreur courts, sans donnée sensible.
- La documentation utilisateur dans `docs/guide/` doit être maintenue en anglais et en français, avec un contenu et des instructions équivalents ; elle est livrée avec chaque installation (projet système « NOMADE — Guide & Documentation »). Les guides existants uniquement en français doivent être traduits dans le cadre des travaux documentaires.

### Nom et logo

Les projets indépendants non commerciaux peuvent intégrer NOMADE dans leur identité avec une attribution claire et un lien visible vers le projet officiel. L'utilisation commerciale de la marque nécessite une autorisation écrite préalable. Voir la [politique de marque](TRADEMARK.md) ; les droits sur le logiciel accordés par Apache-2.0 restent inchangés.

### Licence des contributions

En proposant une contribution, vous acceptez qu'elle soit distribuée sous licence Apache-2.0 (section 5 de la licence).
