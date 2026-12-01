# Contribuer à NOMADE

Merci de votre intérêt. NOMADE est distribué sous licence Apache-2.0 (voir `LICENSE` et `NOTICE`).

## Avant de proposer une modification

- **Aucune donnée personnelle** dans le code, les tests, les exemples ou la documentation : uniquement des données fictives et des domaines `example.org`, `example.invalid` ou `localhost`.
- **Aucun secret**, même factice et réaliste : le détecteur de secrets refuse ces motifs dans les notes, et l'outil d'export refuse les valeurs qui ressemblent à des secrets.
- Le périmètre fonctionnel de la V1.0 est figé. Une nouvelle fonctionnalité commence par une issue de discussion.

## Développer et tester

Prérequis : Node.js 22 ou 24, MariaDB 10.11 (jetable), `git`, `openssl`.

```bash
npm ci
```

```bash
MARIADB_TEST_URL='mariadb://<compte de test>:<mot de passe>@127.0.0.1:3306/aimh_test' node --test --test-concurrency=1 test/*.test.mjs
```

La CI exécute la même suite sur Node 22 et 24 et refuse tout test ignoré. Une modification de la sécurité (OAuth, consentement, révocation, coffre, publication) doit être accompagnée d'un test qui échoue sans elle.

## Style

- Modules ES, sans dépendance supplémentaire sauf justification.
- Messages d'erreur courts, sans donnée sensible.
- Documentation utilisateur en français, dans `docs/guide/` ; elle est livrée avec chaque installation (projet système « NOMADE — Guide & Documentation »).

## Nom et logo

Le nom « NOMADE » et le logo identifient le projet officiel. Une version modifiée et redistribuée doit porter un autre nom, et peut indiquer qu'elle est « basée sur NOMADE ».

## Licence des contributions

En proposant une contribution, vous acceptez qu'elle soit distribuée sous licence Apache-2.0 (section 5 de la licence).
