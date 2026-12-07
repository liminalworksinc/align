<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align : Gardez chaque agent de code aligné sur le plan approuvé" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Gardez chaque agent de code aligné sur le plan approuvé.</strong><br>
  Objectifs d'équipe versionnés, revues Codex isolées, modifications réversibles en sandbox confirmées par macOS Touch ID et boîte de réception collaborative entre collègues pour Claude Code et Codex.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Statut CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Étoiles GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-Claude%20Code%20%26%20Codex-111827?style=flat-square" alt="Compatible avec Claude Code et Codex"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocole : MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20macOS%20Touch%20ID-0F766E?style=flat-square" alt="Local-First : SQLite + macOS Touch ID"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <b>Français</b> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Démarrage rapide</a> · <a href="#how-it-works">Fonctionnement</a> · <a href="#why-align">Pourquoi Align</a> · <a href="../../packages/align-agent/README.md">CLI et commandes</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Opérations et auto-hébergement</a> · <a href="../../SECURITY.md">Sécurité et confiance</a>
</p>

---

<a id="why-align"></a>
## Pourquoi Align ?

Les agents de code avancent vite, et les plans changent encore plus vite. Sans couche de contrôle partagée, les sessions dérivent sur la spécification de la veille, les modifications passent sans revue, la consommation de tokens reste invisible jusqu'à la facture et la collaboration entre collègues finit par du copier-coller de diffs sur Slack.

| Point de friction | Sans Align | Avec Align |
| --- | --- | --- |
| **Dérive des agents** | Les changements de plan dorment dans Slack ou Notion pendant que les sessions actives continuent d'implémenter l'ancienne spec. | Objectifs versionnés et immuables, ensembles explicites d'approbateurs, accusés de réception à chaque lecture et directives en direct de replanification, mise en pause ou arrêt vers les sessions en cours. |
| **Modifications et revues non maîtrisées** | Des commandes shell ponctuelles modifient votre répertoire de travail sans trace d'audit ni retour arrière. | Revues Codex isolées et éditions en sandbox conteneurisée confirmées par macOS Touch ID, journalisées octet par octet dans `align sent` et annulables avec `align undo`. |
| **Dépenses invisibles** | Aucune visibilité sur les objectifs qui consomment des tokens ni sur le dépassement du budget mensuel de l'équipe. | Comptage local des transcriptions au tarif catalogue, parts cibles de temps d'agent par objectif et budgets mensuels d'équipe avec alertes à 80 % et 100 %. |
| **Revues par copier-coller sur Slack** | Les collègues s'échangent des patchs par messagerie et écrasent mutuellement leurs fichiers de travail. | **Teammate inbox** collaboratif (`/app/inbox`) pour approuver une fois, enregistrer des permissions ou déposer les modifications entrantes sur une nouvelle branche brouillon (`align drafts`). |

---

## Ce qu'Align propose aujourd'hui

<table>
  <tr>
    <td><b>Objectifs et propositions versionnés</b></td>
    <td>Définissez des objectifs d'entreprise et d'équipe avec responsables clairs, indicateurs et limites (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Chacun peut proposer des évolutions dans <b>Goal proposals</b> (<code>/w/&lt;ws&gt;/requests</code>), seul le groupe d'approbateurs tranche (HTTP 403 pour tous les autres), et <b>approuver ne veut pas dire déployer</b> : les sessions connectées restent sur la version en cours jusqu'à ce qu'un approbateur lance la mise à jour.</td>
  </tr>
  <tr>
    <td><b>Hooks temps réel pour Claude Code et Codex</b></td>
    <td>Appairez votre machine avec le CLI <code>align</code> sans dépendance externe, associez les sessions choisies à un objectif, mesurez l'usage de tokens localement et livrez les deltas d'objectifs lancés, les demandes de replanification, point d'étape ou changement d'objectif, les arrêts et les blocages fail-closed dès le prochain prompt ou appel d'outil.</td>
  </tr>
  <tr>
    <td><b>Revues Codex isolées et éditions Touch ID</b></td>
    <td>Exécutez <code>align on</code> sur macOS pour activer les revues de code Codex isolées et les modifications en sandbox conteneurisée depuis votre outil de développement. Chaque transfert exige macOS Touch ID (ou le mot de passe Mac), sauf permission enregistrée, reste tracé dans <code>align sent</code>, plafonné via <code>align limit</code> et réversible avec <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Teammate Inbox collaboratif</b></td>
    <td>Envoyez et recevez des revues de code et des demandes de modification entre membres du workspace via <code>/app/inbox</code> ou <code>align inbox</code>. Approuvez une fois, enregistrez une permission par dépôt ou collègue, refusez ou déposez les modifications entrantes sur une nouvelle branche brouillon sans toucher à votre répertoire de travail.</td>
  </tr>
  <tr>
    <td><b>Allocation du temps d'agent et budgets d'équipe</b></td>
    <td>Attachez des parts cibles versionnées de temps d'agent aux objectifs, suivez le réalisé glissant sur 7 jours et 6 semaines dans Spend et orientez en option les nouvelles sessions hors des objectifs déjà dépassés (<a href="../ALLOCATION_EXPERIMENT.md">détails</a>). Définissez des budgets mensuels d'équipe en UTC, des enveloppes, des exports CSV et des alertes non bloquantes à 80 % et 100 %.</td>
  </tr>
  <tr>
    <td><b>MCP en lecture seule via OAuth</b></td>
    <td>Connectez des applications IA via OAuth à <code>/api/mcp</code> pour lire objectifs, limites, propositions, journaux de décision, directives, demandes d'équipe et synthèses au nom de l'utilisateur connecté. Aucun outil MCP ne peut créer, modifier ou approuver d'objectifs ; le scope optionnel <code>changes:evidence</code> joint des liens de preuve étiquetés (<a href="../MCP.md">configuration</a>).</td>
  </tr>
  <tr>
    <td><b>Local-first et pages de confiance intégrées</b></td>
    <td>Tourne en local sur <code>127.0.0.1:3100</code> avec un unique fichier SQLite et zéro dépendance externe, ou en auto-hébergement (<code>HOSTED=1</code>) avec passkeys, OAuth Google/GitHub, codes par e-mail, rétention automatisée et pages <code>/privacy</code> et <code>/trust</code> générées en direct depuis <code>docs/trust/</code>.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Fonctionnement

```mermaid
flowchart LR
    People["Équipe et approbateurs (/app)"] --> Proposals["Objectifs et propositions versionnés"]
    People --> Inbox["Teammate Inbox (/app/inbox)"]
    Proposals -- "Lancer / suspendre / arrêter" --> CLI["CLI align et hooks (SQLite local)"]
    Proposals -- "OAuth lecture seule" --> MCP["/api/mcp (Serveur MCP)"]
    Inbox <--> CLI
    CLI <--> Agents["Sessions Claude Code et Codex"]
    CLI -- "macOS Touch ID" --> Sandbox["Revue Codex isolée et sandbox réversible"]
    MCP -. "Objectifs, limites, briefs" .-> Agents
```

1. **Les humains décident dans l'application web.** Les objectifs portent des versions immuables, des indicateurs, des limites et des parts cibles. Les approbateurs statuent sur les propositions et décident quand les diffuser aux sessions actives.
2. **Les hooks locaux synchronisent les sessions.** Les hooks ne lisent que des fichiers locaux (jamais le réseau), se terminent en moins de 300 ms et lancent un court `align sync` en une passe en arrière-plan. Les verrous d'arrêt et les mises en pause d'objectif basculent immédiatement en mode fail-closed.
3. **Les actions locales sensibles restent verrouillées.** Les revues Codex isolées, les éditions en sandbox et les demandes de collègues sont confirmées via macOS Touch ID, s'exécutent dans des conteneurs isolés, conservent des reçus locaux complets et s'annulent proprement.

---

<a id="quick-start"></a>
## Démarrage rapide

Nécessite **Node.js 24 ou ultérieur**. Installez le CLI `align` en une ligne, puis démarrez Align en local en 30 secondes sans aucun compte externe :

```sh
# Installation rapide du CLI en une ligne (macOS / Linux, Node.js 24+)
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 1. Démarrer l'application web locale (écoute sur 127.0.0.1:3100, un seul fichier SQLite dans data/)
npm ci
npm run dev        # ou : npm run build && npm start
```

Au premier lancement, Align crée un compte **Local owner** (`owner@align.localhost`) et affiche dans votre terminal un lien de connexion à usage unique (également enregistré dans `data/v2/sign-in.txt`). Ouvrez-le pour créer un workspace ou explorer le workspace d'exemple **Northstar** intégré.

```sh
# 2. Appairer le CLI align avec votre serveur local
align login --server http://127.0.0.1:3100   # approuvez le code sur /app/device
align install                                # installe les hooks Claude Code et Codex

# 3. Optionnel (macOS) : activer l'approbation Touch ID, la sandbox isolée et Teammate Inbox
align on
```

Pour le guide complet (passkeys, invitation de collègues, configuration MCP et usage quotidien), consultez [docs/user/getting-started.md](../user/getting-started.md). Pour les variables d'environnement, la rétention, les budgets d'équipe, les tests et l'auto-hébergement (`HOSTED=1`), consultez [docs/OPERATIONS.md](../OPERATIONS.md).

---

## Aperçu du CLI

Commandes principales pour la coordination locale, la confidentialité, les budgets et les workflows d'équipe (le préfixe `align v3 <subcommand>` reste disponible comme alias de compatibilité) :

| Commande | Rôle |
| --- | --- |
| `align on` | Configure l'approbation macOS Touch ID (`/app/approval-key`), la clé fournisseur, l'image de sandbox isolée et Teammate Inbox |
| `align sent` | Liste chaque payload envoyé hors de votre machine (`align sent --show <sha256>` affiche les octets exacts) |
| `align undo` | Annule la dernière édition en sandbox appliquée dans le dépôt courant |
| `align inbox` | Affiche les revues de code et demandes d'édition entrantes et sortantes entre collègues (miroir de `/app/inbox`) |
| `align approve <id>` | Approuve une demande de collègue (voir aussi `align decline`, `align withdraw`) |
| `align drafts <person> on` | Applique les demandes de modification entrantes d'un collègue sur une nouvelle branche brouillon sans toucher à vos fichiers de travail |
| `align permissions` | Liste ou révoque les permissions enregistrées pour un dépôt ou un collègue |
| `align limit <dollars>` | Fixe votre plafond de dépense quotidien en USD |
| `align budget` | Consulte le budget mensuel UTC d'équipe de votre dossier (`align budget request` soumet une demande d'approbation) |
| `align data-sharing` | Passe en revue et contrôle les métadonnées, `--signals`, constats dérivés ou extraits autorisés à quitter votre machine |

Consultez [packages/align-agent/README.md](../../packages/align-agent/README.md) pour la référence complète du CLI, les commandes en ligne `::align` en session et la supervision locale optionnelle (`align supervise`).

---

## Conçu pour la confiance, pas pour le battage médiatique

**Confidentialité des sessions par défaut.** Le trafic vers les fournisseurs ne passe jamais par Align. Les sessions restent privées sur votre machine tant que vous n'en partagez pas explicitement une (`align share` ou `::align share`). Le partage n'envoie par défaut que des métadonnées ; les chemins relatifs au dépôt et les étiquettes nécessitent `--signals`, les constats dérivés sur les limites restent désactivés par défaut (et uniquement locaux en mode hébergé), et les extraits explicites exigent une activation distincte ainsi qu'une confirmation du passage, du destinataire, de la finalité et de l'expiration. Le contenu des transcriptions reste dans ses fichiers d'origine.

**Ce qu'Align ne fait pas encore :**

- **Il ne vérifie ni les preuves ni les résultats.** Les liens de preuve portent l'étiquette de leur auteur (`self-reported` ou `agent-reported`) et ne sont jamais vérifiés. Align consigne les lectures d'objectifs et les accusés de livraison, pas le fait que le travail de l'agent atteigne réellement l'objectif.
- **Les mises à jour et suspensions d'objectifs n'atteignent que les sessions connectées via le CLI `align`.** Mises à jour, demandes, arrêts et blocages s'appliquent aux sessions Claude Code et Codex équipées des hooks CLI. Une application IA connectée uniquement via MCP peut lire les objectifs, pas être arrêtée par Align.
- **Il ignore sur quelle version d'un objectif une application MCP a agi.** Home et Apps indiquent la dernière connexion et la dernière lecture d'objectifs d'une application, pas la manière dont elle les a exploités.
- **Les journaux de décision d'objectifs ne sont pas signés cryptographiquement.** Les décisions du workspace sont stockées dans la base d'Align sans signature externe (à distinguer des signatures de confirmation macOS Touch ID utilisées pour les transferts locaux et les approbations du Teammate Inbox).
- **Aucune équipe externe n'a encore mené d'évaluation indépendante.** Align est un prototype actif qui n'a pas encore été déployé auprès d'équipes externes.

---

## Documentation et architecture

| Sujet | Référence |
| --- | --- |
| Prise en main et flux quotidien | [Premiers pas](../user/getting-started.md) · [Guide du projet](../README.md) |
| CLI, hooks, sandbox et supervision | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [Contrat réseau (Wire)](../v2/WIRE.md) |
| Configuration, budgets, administration et tests | [Opérations et configuration](../OPERATIONS.md) |
| Auto-hébergement et déploiement Docker / Fly.io | [Guide d'hébergement](../HOSTING.md) · [Politique de rétention](../RETENTION.md) |
| Connexion d'applications IA via OAuth MCP | [Configuration MCP](../MCP.md) |
| Spécifications comportementales | [`specs/align/spec.md`](../../specs/align/spec.md) · [Expérimentation d'allocation](../ALLOCATION_EXPERIMENT.md) |
| Sécurité, confidentialité et signalement de failles | [Aperçu sécurité](../trust/security-overview.md) · [Politique de confidentialité](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| Contribution et traductions | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [Code de conduite](../../CODE_OF_CONDUCT.md) |

---

## Communauté et contribution

Si Align vous aide à garder vos agents de code sur la bonne trajectoire, mettez une étoile au dépôt, ouvrez une [issue](https://github.com/liminalworksinc/align/issues) pour signaler un bug ou une friction de workflow, ou proposez une [pull request](https://github.com/liminalworksinc/align/pulls). Les contributions au code, à la documentation et aux traductions du README dans `docs/i18n/` sont les bienvenues ; consultez [CONTRIBUTING.md](../../CONTRIBUTING.md) pour démarrer et [SECURITY.md](../../SECURITY.md) pour la divulgation responsable.

<p align="center">
  <a href="https://star-history.com/#liminalworksinc/align&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date&theme=dark">
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date">
      <img alt="Historique des étoiles GitHub d'Align" src="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date" width="600">
    </picture>
  </a>
</p>

<p align="center">
  Publié sous <a href="../../LICENSE">licence MIT</a>.<br>
  Développé par <strong>Sean Nejad</strong> et <strong>Shruti Rajagopal Nejad</strong> chez Liminal.
</p>
