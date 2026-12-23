<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align : Gardez chaque agent de code aligné sur le plan approuvé" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Gardez chaque agent de code aligné sur le plan approuvé.</strong><br>
  Changez le plan une seule fois. Align le transmet aux sessions Claude Code, Codex, Cursor, Gemini CLI et Antigravity que votre équipe partage, et peut arrêter un agent avant sa prochaine modification.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Statut CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Étoiles GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <b>Français</b> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Démarrage rapide</a> · <a href="#why-align">Pourquoi Align</a> · <a href="#how-it-works">Fonctionnement</a> · <a href="#what-align-does-not-do-yet">Limites</a> · <a href="../user/getting-started.md">Documentation</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="../assets/align-control-loop.gif" alt="Un changement de plan est approuvé, lancé vers une session Claude Code active, puis l'objectif est suspendu, ce qui bloque la prochaine modification de l'agent. La modification d'un collègue arrive ensuite sur une branche de brouillon." width="100%">
</p>

<p align="center"><sub>L'aperçu interactif, avec des données d'exemple : approuvez un changement de plan, lancez-le vers une session active, puis suspendez l'objectif. La prochaine modification de l'agent est refusée.</sub></p>

<a id="try-it-on-your-own-sessions-first"></a>
## Essayez d'abord sur vos propres sessions

`align audit` lit les journaux Claude Code et Codex déjà présents sur votre ordinateur et montre les instructions que vous répétez. Aucun compte, serveur ni clé d'API n'est nécessaire. La commande n'envoie rien et n'écrit rien.

```sh
# macOS avec Homebrew
brew install liminalworksinc/tap/align

# ou macOS / Linux avec Node.js 24+
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

Une partie de la sortie, à partir de cinq sessions inventées :

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

La commande repère des motifs dans ce que vous avez tapé : prenez les nombres comme une invitation à regarder, pas comme une mesure. [Fonctionnement de l'audit](../../packages/align-agent/README.md#local-audit-align-audit)

<a id="why-align"></a>
## Pourquoi Align ?

Si vous vous répétez auprès d'un agent, une équipe se répète auprès de tous. Les plans changent dans Slack ou dans un document, et les sessions déjà lancées continuent de construire l'ancien.

| Sans Align | Avec Align |
| --- | --- |
| **Les agents dérivent.** Les sessions actives travaillent encore sur la spécification d'hier. | Les objectifs ont des versions, des responsables et des limites. Quand un approbateur lance une nouvelle version, les sessions partagées vers cet objectif la reçoivent à leur prochain prompt (dans Cursor, après le prochain appel d'outil). |
| **Arrêter un agent oblige à retrouver son terminal.** | Suspendez un objectif ou arrêtez une session partagée depuis l'application web. Une fois l'ordinateur de l'agent synchronisé, le hook local bloque son prochain appel d'outil. |
| **Les modifications des agents sont difficiles à retracer et à annuler.** | Les modifications en bac à sable demandent votre approbation, laissent un reçu de ce qui a été envoyé exactement et s'annulent avec `align undo`. |
| **Les collègues collent des diffs dans la messagerie.** | Envoyez une demande de revue ou de modification dans la boîte de réception d'un collègue. Les modifications reçues peuvent arriver sur une branche de brouillon, à l'écart de ses fichiers de travail. |
| **Les dépenses en tokens se découvrent sur la facture.** | Consultez l'usage par objectif, estimé au prix catalogue, et fixez des budgets mensuels d'équipe avec des alertes à 80 % et 100 %. |

<a id="quick-start"></a>
## Démarrage rapide

Nécessite **Node.js 24 ou ultérieur** et git. Tout s'exécute sur votre machine, sans aucun compte externe. Le premier lancement télécharge des paquets et prend quelques minutes. L'installateur récupère la dernière version publiée, vérifiée par l'identifiant de son commit ; relancez-le pour la mettre à jour.

**1. Installez le CLI et l'application web.**

```sh
# macOS ou Linux : le CLI align et l'app web locale, dans ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Ou sur macOS : le CLI depuis Homebrew, puis l'app web seule
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

Si vous avez déjà installé le CLI [plus haut](#try-it-on-your-own-sessions-first), exécutez seulement la ligne avec `--app-only` : elle ajoute l'application web. Si votre shell ne trouve pas `align` après l'installation avec curl, ajoutez `~/.local/bin` à votre `PATH`.

**2. Démarrez l'application web.**

```sh
cd ~/.align-app
npm run quickstart    # installe les dépendances, démarre Align et ouvre le lien de connexion prérempli
```

Au premier lancement, Align sert l'aperçu public interactif sur `/` (sans connexion requise), crée un compte **Local owner** (`owner@align.localhost`) et affiche dans votre terminal un lien de connexion à usage unique (également enregistré dans `data/v2/sign-in.txt`). Ouvrez-le pour créer un workspace ou explorer le workspace d'exemple **Northstar** intégré. Laissez l'application tourner.

**3. Connectez vos agents de code dans un second terminal.**

```sh
align login --server http://127.0.0.1:3100   # approuvez le code sur /app/device
align install                                # installe les hooks pour les harnesses détectés (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)
```

**4. Partagez les nouvelles sessions d'un dossier vers un objectif.** Seules les sessions partagées reçoivent les mises à jour du plan, les suspensions et les arrêts. Les noms utilisés ici viennent du workspace d'exemple ; remplacez-les par les vôtres.

```sh
cd ~/your-project
align goals                                  # les objectifs possibles
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # affiche ce qui sera envoyé
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # active le partage
```

Démarrez maintenant une nouvelle session Claude Code ou Codex dans ce dossier : elle s'ouvre avec l'objectif, ses mesures et ses limites. Dans Codex, ouvrez d'abord `/hooks` et approuvez les hooks Align. Pour ne partager que la session en cours, tapez-y `::align share`. `align unshare --dir` supprime la règle du dossier.

Pour voir tous les agents de cet ordinateur et ce qu'ils attendent de vous, lancez `align open` (dans les versions postérieures à la 0.5.0) : la commande ouvre **Mission Control** dans votre navigateur et démarre le service d'arrière-plan d'Align s'il ne tourne pas. Si elle l'a démarré, ignorez `align supervise up` à l'étape 5.

**5. Facultatif : activez les revues, les modifications en bac à sable et les demandes de collègues.**

```sh
align on --provider anthropic                # ou openai (par défaut), ou openai-compatible avec --base-url et --model
                                             # sous Linux, ajoutez --allow-software-key
align supervise install
align supervise up                           # le service utilisé par ces revues et l'inbox ; laissez-le tourner
```

Arrêtez le service avec Ctrl+C ou, dans les versions postérieures à la 0.5.0, avec `align supervise stop` depuis n'importe quel terminal.

Pour le guide complet (passkeys, invitation de collègues, configuration MCP et usage quotidien), consultez [docs/user/getting-started.md](../user/getting-started.md). Pour les variables d'environnement, la rétention, les budgets d'équipe, les tests et l'auto-hébergement (`HOSTED=1`), consultez [docs/OPERATIONS.md](../OPERATIONS.md).

<a id="how-it-works"></a>
## Fonctionnement

```mermaid
flowchart LR
    Team["Votre équipe"] -- "proposer et approuver" --> Goals["Objectifs versionnés"]
    Goals -- "lancer, suspendre, arrêter" --> CLI["CLI align et hooks<br/>sur chaque ordinateur"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "MCP en lecture seule" .-> Apps["Autres applications d'IA"]
```

1. **Les humains décident.** Tout le monde peut proposer un changement d'objectif. Seuls ses approbateurs peuvent l'accepter. **Approuver n'est pas lancer :** les sessions partagées restent sur la version actuelle jusqu'à ce qu'un approbateur lance la nouvelle. Le responsable d'un objectif peut aussi enregistrer directement une nouvelle version, sans proposition, et ses sessions la reçoivent au tour suivant.
2. **Les hooks locaux transmettent.** Les hooks ne lisent que des fichiers locaux, jamais le réseau, et ont un délai maximal de 300 ms. Une courte synchronisation en arrière-plan récupère les mises à jour, et un prompt dans une session partagée attend au plus 1,5 seconde le plan le plus récent. Les suspensions et les arrêts bloquent les appels d'outils jusqu'à leur levée. Ils prennent effet une fois qu'une synchronisation les a apportés sur l'ordinateur : un appel d'outil juste avant s'exécute encore.
3. **Vous approuvez ce qui quitte votre ordinateur.** Les revues, les modifications en bac à sable et les demandes aux collègues exigent votre confirmation avec Touch ID sur macOS ou une clé locale sous Linux et SSH. Vous pouvez enregistrer des autorisations pour les personnes et les dépôts de confiance.

**Vos prompts et vos échanges avec les modèles ne passent jamais par Align.** Les sessions restent privées tant que vous ne les partagez pas, et le partage n'envoie que des métadonnées par défaut. Next.js, le framework de l'application web, envoie des rapports d'usage à son éditeur s'ils ne sont pas désactivés : les versions postérieures à la 0.5.0 les désactivent ; dans la 0.5.0 et les versions antérieures, définissez `NEXT_TELEMETRY_DISABLED=1`. Voir la [présentation de la sécurité](../trust/security-overview.md) et la [politique de confidentialité](../trust/privacy-policy.md).

<a id="what-align-does-not-do-yet"></a>
## Ce qu'Align ne fait pas encore

- **Il ne contrôle pas le travail.** Align enregistre quels objectifs ont été transmis et lus, pas si l'agent les a atteints. Les liens de preuve indiquent qui les a ajoutés et ne sont pas vérifiés.
- **Il ne peut mettre à jour ou arrêter que les sessions partagées avec le CLI `align`.** Une application d'IA connectée uniquement par MCP peut lire les objectifs, mais Align ne peut ni l'arrêter ni savoir sur quelle version elle a agi.
- **La prise en charge varie selon l'agent.** Par exemple, le `WebSearch` hébergé de Codex contourne le hook. Cursor n'affiche pas les demandes de collègues et son usage de tokens ne peut pas être mesuré localement. Voir [ce que chaque agent prend en charge](../../packages/align-agent/README.md#coding-apps).
- **Les limites d'objectif et les règles de blocage ne sont pas une barrière de sécurité.** Les limites d'un objectif parviennent à l'agent comme contexte et ne bloquent rien. Les règles de blocage locales que vous pouvez ajouter lisent la commande écrite par l'agent, pas ce que fait ensuite un script, un alias ou un autre programme. Pour une branche sur laquelle il ne faut pas pousser, utilisez la protection de branche de votre hébergeur Git.
- **Les décisions d'objectif ne sont pas signées cryptographiquement.** Elles sont conservées dans la base de données d'Align. Elles sont distinctes des signatures locales qui servent à approuver les transferts.
- **Aucune équipe externe ne l'a encore évalué de façon indépendante.** Voir la [feuille de route](../roadmap/active-work.md).

## Aperçu du CLI

<details>
<summary>Commandes courantes</summary>

| Commande | Rôle |
| --- | --- |
| `align status` | Synthèse unifiée en lecture seule des workspaces appairés, hooks actifs, revues, Teammate Inbox et service local (`--json` pris en charge) |
| `align doctor` | Vérifie les bases d'état locales, les sondes de hooks des harnesses, l'état de la clé d'approbation et la connectivité en ligne optionnelle (`--fix`, `--online`) |
| `align audit` | Lit vos sessions de code récentes sur cette machine et affiche ce que vous répétez et les endroits où vous avez pu corriger l'agent, avec un changement à essayer (`--last <n>`, `--days <n>`, `--show-text`, `--json`). `--since <date>` compare les jours avant et après un changement que vous avez fait. Rien n'est envoyé ni écrit |
| `align on` | Configure l'approbation multi-OS (macOS Touch ID ou Linux/SSH Ed25519 TTY), le fournisseur BYOK (Anthropic / OpenAI / local), la sandbox sans Docker ou en conteneur scellé et Teammate Inbox |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | Crée un lien de transfert pour un collègue : une revue par défaut, ou `--change` ou `--message` (`--files` choisit ce qui est inclus). Vous approuvez d'abord chaque envoi dans la fenêtre Align |
| `align sent` | Liste les revues, modifications et demandes à des collègues envoyées hors de votre machine (`align sent --show <sha256>` affiche les octets exacts ; `align sent --share-card` génère un reçu de sécurité Markdown sans code prêt pour PR). Les données des sessions partagées n'y figurent pas : `align sessions` indique lesquelles sont partagées |
| `align undo` | Annule la dernière édition en sandbox appliquée dans le dépôt courant |
| `align inbox` | Affiche les revues de code et demandes d'édition entrantes et sortantes entre collègues (miroir de `/app/inbox`) |
| `align approve [<id>]` | Répond à une demande de collègue (`ho_...`) ou, dans les versions postérieures à la 0.5.0, signe dans votre propre terminal une approbation qu'une application de code attend sous Linux ou en SSH (`ap_...`) ; sans id, liste celles en attente (voir aussi `align decline`, `align withdraw`) |
| `align drafts <person> on` | Applique les demandes de modification entrantes d'un collègue sur une nouvelle branche brouillon sans toucher à vos fichiers de travail |
| `align permissions` | Liste ou révoque les permissions enregistrées pour un dépôt ou un collègue |
| `align limit <dollars>` | Fixe votre plafond de dépense quotidien en USD |
| `align budget` | Consulte le budget mensuel UTC d'équipe de votre dossier (`align budget request` soumet une demande d'approbation) |
| `align data-sharing` | Passe en revue et contrôle les métadonnées, `--signals`, constats dérivés ou extraits autorisés à quitter votre machine |

</details>

Exécutez `align advanced` pour les commandes de plus bas niveau, ou consultez la [référence complète du CLI](../../packages/align-agent/README.md).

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

## Communauté et contribution

Si Align vous aide à garder vos agents de code sur la bonne trajectoire, mettez une étoile au dépôt, ouvrez une [issue](https://github.com/liminalworksinc/align/issues) pour signaler un bug ou une friction de workflow, ou proposez une [pull request](https://github.com/liminalworksinc/align/pulls). Les contributions au code, à la documentation et aux traductions du README dans `docs/i18n/` sont les bienvenues ; consultez [CONTRIBUTING.md](../../CONTRIBUTING.md) pour démarrer et [SECURITY.md](../../SECURITY.md) pour la divulgation responsable.

<p align="center">
  Publié sous <a href="../../LICENSE">licence MIT</a>.<br>
  Développé par <strong>Sean Nejad</strong> et <strong>Shruti Rajagopal Nejad</strong> chez Liminal.
</p>
