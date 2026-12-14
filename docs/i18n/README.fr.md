<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align : Gardez chaque agent de code aligné sur le plan approuvé" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Gardez chaque agent de code aligné sur le plan approuvé.</strong><br>
  Examinez le travail des agents, coordonnez-le avec les objectifs approuvés et choisissez quand activer des contrôles autorisés par des personnes.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Statut CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Étoiles GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocole : MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First : SQLite + macOS Touch ID et Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <b>Français</b> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">Commencez par votre propre workflow</a> · <a href="#see-it-in-action">Voir en action</a> · <a href="#quick-start">Démarrage rapide</a> · <a href="#how-it-works">Fonctionnement</a> · <a href="#why-align">Pourquoi Align</a> · <a href="../../packages/align-agent/README.md">CLI et commandes</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Opérations et auto-hébergement</a> · <a href="../../SECURITY.md">Sécurité et confiance</a>
</p>

---

<a id="start-with-your-workflow"></a>
## Commencez par votre propre workflow

Vous utilisez déjà des agents, des règles ou un harness personnalisé ? Il n'est pas nécessaire de les remplacer. Commencez par des données synthétiques et évaluez les preuves supplémentaires.

- Observer : bilans locaux, historique des outils, changements d'instructions, collisions et dépenses estimées selon la couverture de l'adaptateur. [Évaluer un harness existant](../user/evaluate-existing-harness.md).
- Coordonner : objectifs versionnés, décisions, lancement des mises à jour, accusés de réception et partage explicite. [Démarrage rapide](#quick-start).
- Contrôler (facultatif) : mises en attente compatibles, pilotage local, garde-fous, revues autorisées et modifications en sandbox. [CLI](../../packages/align-agent/README.md).

Cette page décrit le code source. Une CLI publiée peut être en retard sur main, même si la version est identique. Vérifiez le commit de la publication. La README anglaise et la documentation de cette révision constituent la référence complète. [Versions CLI publiées](https://github.com/liminalworksinc/align/releases) · [Référence anglaise](../../README.md).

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

Les agents produisent du travail pendant que les plans évoluent. Align relie les décisions humaines, l'exécution observée et les éléments de preuve. Un accusé de réception ne prouve pas le respect du plan.

---

## Fonctionnalités de ce code source

- Adaptateurs pour Claude Code, Codex, Antigravity, Cursor, Gemini CLI et OpenCode ; les événements, la mesure et les contrôles varient. Un hook défaillant ou contourné peut limiter la couverture. [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- Objectifs et propositions : les membres habilités proposent des changements, les approbateurs décident ; approuver n'est pas lancer. OAuth MCP lit les objectifs autorisés et peut joindre des liens de preuve sur opt-in. Il ne peut pas approuver les objectifs ni arrêter les clients connectés uniquement par MCP. [MCP](../MCP.md).
- Supervision locale : bilans, journal d'exécution, provenance des instructions et signaux d'attention. Elle n'est pas strictement en lecture seule ; certains outils modifient l'affectation des projets. Pilotage, garde-fous, wake, proxy et OTLP sont facultatifs. [Évaluer un harness existant](../user/evaluate-existing-harness.md).
- Revues BYOK facultatives, modifications de patch dans un worktree sans Docker ou exécution en conteneur activée explicitement. Les transferts pris en charge exigent une autorisation ou une permission enregistrée applicable. Touch ID utilise Secure Enclave ; une clé logicielle Linux/SSH exige un opt-in explicite dans le code actuel. WebAuthn sert à la connexion au navigateur. [CLI](../../packages/align-agent/README.md).
- Teammate Inbox et liens de transfert : l'invitation seule ne téléverse pas le contenu source ; destinataire, résumé expurgé et métadonnées sont transmis au serveur du workspace. Les dépenses sont estimées, avec des budgets et une couverture variable. [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## Fonctionnement

Les personnes définissent, approuvent et lancent les mises à jour du plan. Les hooks compatibles lisent l'état local et peuvent synchroniser en arrière-plan. Les contrôles actifs sont activés séparément ; les reçus ne prouvent pas les résultats.

[Fonctionnalités et limites complètes](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## Démarrage rapide

Node.js 24 ou ultérieur est requis. Choisissez un parcours ; l'installation des dépendances et la compilation peuvent prendre du temps.

### A. Application web locale et CLI compilée depuis les sources (macOS / Linux)

Examinez le script et ses changements prévus avant exécution. L'installation complète clone le dépôt dans ~/.align-app par défaut et compile la CLI. Utilisez un commit examiné pour une évaluation reproductible.

```sh
curl -fsSLo align-install.sh https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh
less align-install.sh
bash align-install.sh --dry-run
bash align-install.sh
```

```sh
cd ~/.align-app
npm run quickstart
```

L'application écoute par défaut sur 127.0.0.1:3100. Ouvrez le lien de connexion à usage unique et explorez le workspace Northstar avant de connecter de vrais agents. Gardez le code privé.

### B. CLI seule (serveur existant ou supervision locale)

Choisissez une seule de ces méthodes. Homebrew (macOS) :

```sh
brew install liminalworksinc/tap/align
```

Ou utilisez le script examiné de A (macOS / Linux), avec les sommes de contrôle de la publication épinglée :

```sh
curl -fsSLo align-install.sh https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh
less align-install.sh
bash align-install.sh --cli-only --dry-run
bash align-install.sh --cli-only
```

```sh
align --version
align doctor
```

Ces méthodes ne créent pas l'application web ni son checkout. Vérifiez la révision publiée ; doctor peut signaler une configuration facultative manquante.

### Connecter un harness si nécessaire

Pour le serveur local de A, indiquez l'adresse explicitement. Sans adresse, login peut choisir un serveur hébergé ou déjà mémorisé. Examinez les modifications des hooks et sélectionnez l'adaptateur souhaité. Commencez dans un compte isolé.

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

Ni la liaison à un workspace ni align on ne sont nécessaires pour la première observation locale. Suivez le guide d'évaluation sans enregistrer MCP ni activer les contrôles. Activez BYOK et les autres contrôles après examen des flux de données. [Évaluer un harness existant](../user/evaluate-existing-harness.md).

---

## Aperçu du CLI

Commandes choisies ; la référence CLI décrit toutes les options.

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [Évaluer un harness existant](../user/evaluate-existing-harness.md)

---

## Conçu pour la confiance, pas pour le battage médiatique

Le partage vers le workspace envoie les métadonnées par défaut ; les signaux, constats et extraits supplémentaires exigent leurs opt-ins. La supervision peut conserver prompts, arguments d'outils et résultats dans un registre local distinct (~/.align-local). Les événements bruts ont des durées par défaut de 7/14/30 jours ; les agrégats et certains enregistrements sont conservés plus longtemps. La désinstallation ne supprime ni ce registre ni les transcriptions originales.

Les connexions fournisseurs, le proxy local/OTLP facultatif et les modèles de décision ont des flux distincts. Vérifiez les destinations et les réglages ; ne présumez pas l'absence de trafic réseau.

Align ne vérifie pas indépendamment les liens de preuve ou les résultats, ne prouve pas le raisonnement architectural et ne diagnostique pas automatiquement toutes les corrections récurrentes. Les décisions de workspace ne sont pas signées cryptographiquement. Un client uniquement MCP ne peut pas être arrêté. L'audit des historiques et les recommandations générales sont expérimentaux. Aucune équipe externe n'a achevé une évaluation indépendante.

[Données et nettoyage](../user/evaluate-existing-harness.md#data-and-cleanup) · [Sécurité et conservation](../trust/security-overview.md) · [Retention](../RETENTION.md)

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
