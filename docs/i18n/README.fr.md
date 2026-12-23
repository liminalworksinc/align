<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align : Gardez chaque agent de code aligné sur le plan approuvé" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Gardez chaque agent de code aligné sur le plan approuvé.</strong><br>
  Objectifs d'équipe versionnés, revues BYOK multi-fournisseurs, sandboxes réversibles sans Docker ou en conteneur scellé avec approbation multi-OS et Teammate Inbox collaboratif pour Claude Code, Codex, Antigravity, Cursor et Gemini CLI.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Statut CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Étoiles GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-5%20Coding%20Harnesses-111827?style=flat-square" alt="Compatible avec Claude Code, Codex, Antigravity, Cursor et Gemini CLI"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocole : MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First : SQLite + macOS Touch ID et Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <b>Français</b> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#see-it-in-action">Voir en action</a> · <a href="#quick-start">Démarrage rapide</a> · <a href="#how-it-works">Fonctionnement</a> · <a href="#why-align">Pourquoi Align</a> · <a href="../../packages/align-agent/README.md">CLI et commandes</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Opérations et auto-hébergement</a> · <a href="../../SECURITY.md">Sécurité et confiance</a>
</p>

---

<a id="see-it-in-action"></a>
## Voir en action

**Page publique et aperçu interactif de la boucle de contrôle Northstar (`/`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Page publique Align et aperçu interactif de la boucle de contrôle Northstar" width="100%">
  </picture>
</p>

**Teammate Inbox collaboratif (`/app/inbox`) avec la navigation quotidienne en 4 entrées du workspace :**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Teammate Inbox Align et navigation quotidienne en 4 entrées du workspace" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## Pourquoi Align ?

Les agents de code avancent vite, et les plans changent encore plus vite. Sans couche de contrôle partagée, les sessions dérivent sur la spécification de la veille, les modifications passent sans revue, la consommation de tokens reste invisible jusqu'à la facture et la collaboration entre collègues finit par du copier-coller de diffs sur Slack.

| Point de friction | Sans Align | Avec Align |
| --- | --- | --- |
| **Dérive des agents** | Les changements de plan dorment dans Slack ou Notion pendant que les sessions actives continuent d'implémenter l'ancienne spec. | Objectifs versionnés et immuables, ensembles explicites d'approbateurs, accusés de réception à chaque lecture et directives en direct de replanification, mise en pause ou arrêt sur Claude Code, Codex, Antigravity, Cursor et Gemini CLI. |
| **Modifications et revues non maîtrisées** | Des commandes shell ponctuelles modifient votre répertoire de travail sans trace d'audit ni retour arrière. | Revues BYOK multi-fournisseurs (Anthropic, OpenAI ou endpoints locaux compatibles OpenAI), éditions en sandbox `patch_worktree` sans Docker ou en conteneur scellé avec approbation locale multi-OS (macOS Touch ID ou Linux/SSH Ed25519 TTY ; passkeys WebAuthn pour la connexion navigateur), reçus octet par octet (`align sent --share-card`) et `align undo` instantané. |
| **Dépenses invisibles** | Aucune visibilité sur les objectifs qui consomment des tokens ni sur le dépassement du budget mensuel de l'équipe. | Comptage local des transcriptions au tarif catalogue (avec libellés transparents « non mesuré » lorsqu'un harness est opaque côté cloud), parts cibles de temps d'agent par objectif et budgets mensuels d'équipe avec alertes à 80 % et 100 %. |
| **Revues par copier-coller sur Slack** | Les collègues s'échangent des patchs par messagerie et écrasent mutuellement leurs fichiers de travail. | **Teammate Inbox** collaboratif (`/app/inbox`) et liens d'invitation de transfert `/app/h/<token>` à zéro octet au repos pour approuver une fois, enregistrer des permissions ou déposer les modifications entrantes sur une nouvelle branche brouillon (`align drafts`). |

---

## Ce qu'Align propose aujourd'hui

<table>
  <tr>
    <td><b>Objectifs et propositions versionnés</b></td>
    <td>Définissez des objectifs d'entreprise et d'équipe avec responsables clairs, indicateurs et limites (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Chacun peut proposer des évolutions dans <b>Goal proposals</b> (<code>/app/w/&lt;ws&gt;/requests</code>), seul le groupe d'approbateurs tranche (HTTP 403 pour tous les autres), et <b>approuver ne veut pas dire déployer</b> : les sessions connectées restent sur la version en cours jusqu'à ce qu'un approbateur lance la mise à jour. Le responsable d'un objectif peut aussi enregistrer directement une nouvelle version, sans proposition ; ses sessions la reçoivent au tour suivant.</td>
  </tr>
  <tr>
    <td><b>Hooks en direct sur 5 harnesses de code</b></td>
    <td>Appairez votre machine avec le CLI <code>align</code> sans dépendance externe pour connecter <b>Claude Code</b>, <b>OpenAI Codex</b>, <b>Antigravity</b>, <b>Cursor</b> et <b>Gemini CLI</b> (ainsi qu'OpenCode). Les hooks hors ligne s'exécutent sous un délai de 300 ms pour mesurer l'usage local de tokens, exposer de façon transparente les capacités et le niveau de contrôle, et livrer les deltas d'objectifs lancés, les demandes de replanification, point d'étape ou changement d'objectif, les arrêts et les blocages fail-closed dès le prochain prompt ou appel d'outil.</td>
  </tr>
  <tr>
    <td><b>BYOK multi-fournisseurs, sandbox sans Docker et approbation multi-OS</b></td>
    <td>Exécutez <code>align on</code> avec des endpoints BYOK <b>Anthropic</b>, <b>OpenAI</b> ou <b>locaux / compatibles OpenAI</b> en TLS direct (les prompts ne transitent jamais par Align). Démarrez immédiatement en mode Tier 1 <b>sans Docker</b> (<code>patch_worktree</code>) ou passez à un conteneur scellé Tier 2 sans accès réseau (<code>align sandbox setup</code>). Chaque transfert sensible est confirmé localement via <b>macOS Touch ID</b> (Secure Enclave P-256) ou <b>clé logicielle TTY Ed25519</b> sous Linux/SSH (avec <b>passkeys WebAuthn</b> pour la connexion navigateur), journalisé octet par octet dans <code>align sent</code>, exporté en carte Markdown prête pour PR via <code>align sent --share-card</code>, plafonné via <code>align limit</code> et annulé proprement avec <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Teammate Inbox collaboratif et transferts <code>/app/h/&lt;token&gt;</code></b></td>
    <td>Envoyez et recevez des revues de code et des demandes de modification entre collègues avec <code>align ask</code>, <code>/app/inbox</code> ou <code>align inbox</code>. Partagez des liens d'invitation de transfert <code>/app/h/&lt;token&gt;</code> à zéro octet au repos avec des collègues qui ne sont pas encore dans votre workspace (aucun octet de code source n'est téléversé tant que les deux parties n'ont pas confirmé), approuvez une fois, enregistrez une permission par dépôt ou collègue, refusez ou déposez les modifications entrantes sur une nouvelle branche brouillon (<code>align drafts</code>) sans toucher à votre répertoire de travail.</td>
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
    <td>Tourne en local sur <code>127.0.0.1:3100</code> avec un unique fichier SQLite et sans compte ni base de données externe (Teammate Inbox activé par défaut), ou en auto-hébergement (<code>HOSTED=1</code>) avec Turnstile, passkeys, OAuth Google/GitHub, codes par e-mail, rétention automatisée et pages <code>/privacy</code> et <code>/trust</code> générées en direct depuis <code>docs/trust/</code>.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Fonctionnement

```mermaid
flowchart LR
    People["Équipe et approbateurs (/app)"] --> Proposals["Objectifs et propositions versionnés"]
    People --> Inbox["Teammate Inbox (/app/inbox & /app/h/token)"]
    Proposals -- "Lancer / suspendre / arrêter" --> CLI["CLI align et hooks (SQLite local)"]
    Proposals -- "OAuth lecture seule" --> MCP["/api/mcp (Serveur MCP)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code, Codex, Antigravity, Cursor, Gemini CLI"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["Revues BYOK et sandbox sans Docker / conteneur"]
    MCP -. "Objectifs, limites, briefs" .-> Agents
```

1. **Les humains décident dans l'application web.** Les objectifs portent des versions immuables, des indicateurs, des limites et des parts cibles. Les approbateurs statuent sur les propositions et décident quand les diffuser aux sessions actives.
2. **Les hooks locaux synchronisent les sessions.** Les hooks hors ligne pour Claude Code, Codex, Antigravity, Cursor et Gemini CLI ne lisent que des fichiers locaux (jamais le réseau), se terminent en moins de 300 ms et lancent un court `align sync` en une passe en arrière-plan. Les arrêts et les mises en pause d'objectif bloquent (fail-closed) dès qu'une synchronisation les a apportés sur la machine ; un appel d'outil juste avant s'exécute encore.
3. **Les actions locales sensibles restent verrouillées.** Les revues BYOK directes (Anthropic, OpenAI ou endpoints locaux), les éditions en sandbox sans Docker ou en conteneur scellé et les transferts entre collègues `/app/h/<token>` exigent une approbation humaine (macOS Touch ID ou Linux/SSH Ed25519 TTY ; les passkeys WebAuthn servent à la connexion navigateur), conservent des reçus locaux complets (`align sent --share-card`) et s'annulent proprement.

---

<a id="quick-start"></a>
## Démarrage rapide

Nécessite **Node.js 24 ou ultérieur** et git. Tout s'exécute sur votre machine, sans aucun compte externe. Le premier lancement télécharge des paquets et prend quelques minutes. L'installateur récupère la dernière version publiée, vérifiée par l'identifiant de son commit ; relancez-le pour la mettre à jour.

```sh
# macOS ou Linux : le CLI align et l'app web locale, dans ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Ou sur macOS : le CLI depuis Homebrew, puis l'app web seule
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

```sh
# 1. Démarrer l'application web locale (écoute sur 127.0.0.1:3100, un seul fichier SQLite dans data/)
cd ~/.align-app
npm run quickstart    # installe les dépendances, démarre Align et ouvre le lien de connexion prérempli
# ou manuellement : npm ci && npm run dev
```

Au premier lancement, Align sert l'aperçu public interactif sur `/` (sans connexion requise), crée un compte **Local owner** (`owner@align.localhost`) et affiche dans votre terminal un lien de connexion à usage unique (également enregistré dans `data/v2/sign-in.txt`). Ouvrez-le pour créer un workspace ou explorer le workspace d'exemple **Northstar** intégré.

```sh
# 2. Dans un autre terminal, appairer le CLI align avec votre serveur local
align login --server http://127.0.0.1:3100   # approuvez le code sur /app/device
align install                                # installe les hooks pour les harnesses détectés (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)

# 3. Partager les nouvelles sessions d'un dossier vers un objectif. Avant cela, rien n'atteint votre agent et aucune donnée de session n'est envoyée
cd ~/your-project
align goals                                  # les objectifs possibles
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # affiche ce qui sera envoyé
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # active le partage
```

Démarrez maintenant une nouvelle session Claude Code ou Codex dans ce dossier : elle s'ouvre avec l'objectif, ses mesures et ses limites. Dans Codex, ouvrez d'abord `/hooks` et approuvez les hooks Align.

```sh
# 4. Facultatif : revues par modèle, modifications en sandbox, approbation et Teammate Inbox. Demande la clé API du fournisseur
align on --provider anthropic                # ou openai (par défaut), ou openai-compatible avec --base-url et --model
                                             # sous Linux, ajoutez --allow-software-key
align supervise up                           # le service utilisé par ces revues et l'inbox ; laissez-le tourner
```

Pour le guide complet (passkeys, invitation de collègues, configuration MCP et usage quotidien), consultez [docs/user/getting-started.md](../user/getting-started.md). Pour les variables d'environnement, la rétention, les budgets d'équipe, les tests et l'auto-hébergement (`HOSTED=1`), consultez [docs/OPERATIONS.md](../OPERATIONS.md).

---

## Aperçu du CLI

Commandes principales pour la coordination locale, la confidentialité, les budgets et les workflows d'équipe (exécutez `align advanced` pour les commandes bas niveau ; le préfixe `align v3 <subcommand>` reste disponible comme alias de compatibilité) :

| Commande | Rôle |
| --- | --- |
| `align status` | Synthèse unifiée en lecture seule des workspaces appairés, hooks actifs, revues, Teammate Inbox et service local (`--json` pris en charge) |
| `align doctor` | Vérifie les bases d'état locales, les sondes de hooks des harnesses, l'état de la clé d'approbation et la connectivité en ligne optionnelle (`--fix`, `--online`) |
| `align on` | Configure l'approbation multi-OS (macOS Touch ID ou Linux/SSH Ed25519 TTY), le fournisseur BYOK (Anthropic / OpenAI / local), la sandbox sans Docker ou en conteneur scellé et Teammate Inbox |
| `align ask <email> --files <path> "<summary>"` | Envoie une revue anonymisée ou une demande `--change` à un collègue, ou génère un lien d'invitation de transfert `/app/h/<token>` à zéro octet au repos |
| `align sent` | Liste les revues, modifications et demandes à des collègues envoyées hors de votre machine (`align sent --show <sha256>` affiche les octets exacts ; `align sent --share-card` génère un reçu de sécurité Markdown sans code prêt pour PR). Les données des sessions partagées n'y figurent pas : `align sessions` indique lesquelles sont partagées |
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
- **Les mises à jour et suspensions d'objectifs n'atteignent que les sessions connectées via le CLI `align`, avec des limites transparentes par harness.** Mises à jour, demandes, arrêts et blocages s'appliquent aux sessions Claude Code, Codex, Antigravity, Cursor et Gemini CLI équipées des hooks CLI (avec les limites connues affichées dans l'interface, comme `WebSearch` hébergé de Codex qui contourne `PreToolUse` et l'usage de tokens Cursor marqué localement comme non mesuré). Une application IA connectée uniquement via MCP peut lire les objectifs, pas être arrêtée par Align.
- **Il ignore sur quelle version d'un objectif une application MCP a agi.** Home et Apps indiquent la dernière connexion et la dernière lecture d'objectifs d'une application, pas la manière dont elle les a exploités.
- **Les journaux de décision d'objectifs ne sont pas signés cryptographiquement.** Les décisions du workspace sont stockées dans la base d'Align sans signature externe (à distinguer des signatures locales d'approbation matérielles macOS Touch ID et logicielles Linux/SSH Ed25519 utilisées pour les transferts et les approbations du Teammate Inbox, et des passkeys WebAuthn pour la connexion navigateur, jamais confondues dans l'interface ni dans les reçus).
- **Aucune équipe externe n'a encore mené d'évaluation indépendante.** Align se prépare à accueillir les équipes pilotes externes de la phase A (voir [docs/HOSTING.md](../HOSTING.md) et [docs/roadmap/active-work.md](../roadmap/active-work.md)).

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
  Publié sous <a href="../../LICENSE">licence MIT</a>.<br>
  Développé par <strong>Sean Nejad</strong> et <strong>Shruti Rajagopal Nejad</strong> chez Liminal.
</p>
