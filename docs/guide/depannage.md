# Dépannage

| Symptôme | Cause probable | Que faire |
|---|---|---|
| L'IA dit qu'aucun projet n'existe | Installation neuve | Demandez-lui de créer le premier projet |
| `401 Authentication required` | Session de l'IA expirée ou révoquée | Reconnectez l'assistant (nouveau consentement si révoqué) |
| ChatGPT indique que le renouvellement du jeton est indisponible | La session du connecteur doit être renouvelée par le propriétaire | Dans les paramètres du plugin existant, ouvrez le menu du compte connecté et choisissez **Reconnecter**. Terminez le consentement sur NOMADE, puis vérifiez que la carte des projets répond. |
| `429 Too many requests` | Limite de requêtes atteinte | Patientez le délai indiqué (`Retry-After`) |
| La console ne s'ouvre pas | Accès depuis Internet, ou port privé non publié | Ouvrez `https://votre-hôte:<port privé>/admin` depuis votre réseau privé |
| Le consentement annonce « publication manuelle » | Service de publication absent ou inactif | Vérifiez le minuteur du runner et son battement de cœur |
| Le dépôt réussit et le reçu indique `draft` | Le journal a accepté le brouillon | Relisez le même identifiant de proposition, puis recherchez le rapport dans la mémoire approuvée. Si le statut reste inchangé, vérifiez le journal du runner et la génération servie avant tout nouvel envoi. |
| Un rapport reste « en attente » | Hors du périmètre approuvé (`held`) | Examinez-le, puis ajustez la politique si vous l'acceptez |
| Démarrage refusé | Configuration incomplète ou fichiers mal protégés | Relisez le guide d'installation : propriétaire `root`, mode 0640, chemins absolus |

Vérifications utiles :

- `/.well-known/oauth-protected-resource/vault/mcp` doit répondre `200` ;
- un appel MCP anonyme doit répondre `401` ;
- `/admin` doit répondre `404` sur l'adresse publique.
