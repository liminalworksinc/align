<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: हर coding agent को स्वीकृत योजना पर बनाए रखें" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>हर coding agent को स्वीकृत योजना पर बनाए रखें।</strong><br>
  एजेंटों के काम का निरीक्षण करें, उसे स्वीकृत लक्ष्यों से जोड़ें और मानव-अधिकृत नियंत्रण केवल ज़रूरत पर चालू करें।
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID और Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <b>हिन्दी</b> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">अपने मौजूदा workflow से शुरू करें</a> · <a href="#see-it-in-action">लाइव झलक</a> · <a href="#quick-start">त्वरित शुरुआत</a> · <a href="#how-it-works">यह कैसे काम करता है</a> · <a href="#why-align">Align क्यों</a> · <a href="../../packages/align-agent/README.md">CLI और कमांड</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">संचालन और Self-Hosting</a> · <a href="../../SECURITY.md">सुरक्षा और भरोसा</a>
</p>

---

<a id="start-with-your-workflow"></a>
## अपने मौजूदा workflow से शुरू करें

पहले से एजेंट, नियम, मेमोरी या अपना harness है? Align को परखने के लिए उन्हें बदलना ज़रूरी नहीं है। पहले सिंथेटिक डेटा पर देखें कि कौन-से अतिरिक्त प्रमाण मिलते हैं।

- निरीक्षण: स्थानीय execution briefs, टूल इतिहास, निर्देशों में बदलाव, टकराव और adapter की कवरेज के अनुसार खर्च के अनुमान। [मौजूदा harness का मूल्यांकन](../user/evaluate-existing-harness.md).
- समन्वय: versioned लक्ष्य, निर्णय, बदलाव लॉन्च करना, delivery receipts और स्पष्ट sharing। [त्वरित शुरुआत](#quick-start).
- नियंत्रण (वैकल्पिक): समर्थित लक्ष्य रोक, steering, guardrails, अधिकृत reviews और sandbox edits। [CLI](../../packages/align-agent/README.md).

यह पृष्ठ मौजूदा स्रोत कोड का वर्णन करता है। प्रकाशित CLI समान version होने पर भी main से पीछे हो सकती है। Release commit जाँचें। पूर्ण संदर्भ के लिए अंग्रेज़ी README और उसी revision के दस्तावेज़ देखें। [प्रकाशित CLI releases](https://github.com/liminalworksinc/align/releases) · [अंग्रेज़ी संदर्भ](../../README.md).

---

<a id="see-it-in-action"></a>
## लाइव झलक

**पब्लिक लैंडिंग पेज और इंटरैक्टिव Northstar कंट्रोल-लूप प्रीव्यू (`/`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Align पब्लिक लैंडिंग पेज और इंटरैक्टिव Northstar कंट्रोल-लूप प्रीव्यू" width="100%">
  </picture>
</p>

**4-आइटम डेली-लूप वर्कस्पेस नेविगेशन के साथ मल्टीप्लेयर Teammate Inbox (`/app/inbox`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Align Teammate Inbox और 4-आइटम डेली-लूप वर्कस्पेस नेविगेशन" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## Align क्यों?

योजनाएँ बदलती रहती हैं जबकि एजेंट काम करते हैं। Align मानव निर्णय, देखे गए execution और प्रमाण का संबंध दिखाता है। Delivery receipt से योजना का पालन सिद्ध नहीं होता।

---

## इस स्रोत कोड में क्षमताएँ

- Claude Code, Codex, Antigravity, Cursor, Gemini CLI और OpenCode के adapters हैं। घटनाओं, खर्च मापन और नियंत्रण की क्षमता अलग-अलग है। Hook के विफल या bypass होने से कवरेज घट सकती है। [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- योग्य सदस्य लक्ष्य में बदलाव प्रस्तावित करते हैं; अधिकृत लोग निर्णय करते हैं। स्वीकृति और लॉन्च अलग हैं। OAuth MCP अधिकृत लक्ष्य पढ़ता है और opt-in पर evidence links जोड़ सकता है; लक्ष्य स्वीकृत या केवल MCP से जुड़े clients को रोक नहीं सकता। [MCP](../MCP.md).
- स्थानीय supervision में briefs, execution log, निर्देशों का स्रोत और attention signals मिलते हैं। यह सख्त read-only नहीं है; कुछ tools प्रोजेक्ट असाइनमेंट बदलते हैं। Steering, guardrails, wake, proxy और OTLP वैकल्पिक हैं। [मौजूदा harness का मूल्यांकन](../user/evaluate-existing-harness.md).
- वैकल्पिक BYOK reviews, Docker के बिना patch worktree edits या स्पष्ट रूप से चालू किया गया container execution। समर्थित transfers के लिए स्वीकृति या उपयुक्त saved permission चाहिए। Touch ID Secure Enclave का उपयोग करता है; मौजूदा स्रोत में Linux/SSH software key के लिए स्पष्ट opt-in चाहिए। WebAuthn ब्राउज़र sign-in के लिए है। [CLI](../../packages/align-agent/README.md).
- Teammate Inbox और handoff links: केवल निमंत्रण से स्रोत सामग्री upload नहीं होती, लेकिन प्राप्तकर्ता, संपादित सारांश और metadata workspace server को जाते हैं। खर्च के आंकड़े अनुमान हैं और कवरेज अलग हो सकती है। [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## यह कैसे काम करता है

लोग योजना तय करते हैं, स्वीकृत करते हैं और बदलाव लॉन्च करते हैं। समर्थित hooks स्थानीय state पढ़ते हैं और background sync चला सकते हैं। सक्रिय नियंत्रण अलग से चालू होते हैं; receipts परिणाम का प्रमाण नहीं हैं।

[पूरी क्षमताएँ और सीमाएँ](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## त्वरित शुरुआत

Node.js 24 या नया चाहिए। एक रास्ता चुनें; dependencies और build में समय लग सकता है।

### A. स्थानीय web app और स्रोत से बनी CLI (macOS / Linux)

चलाने से पहले script और बदलावों का preview देखें। पूर्ण इंस्टॉलेशन सामान्यतः ~/.align-app में repo clone और CLI build करता है। दोहराने योग्य मूल्यांकन के लिए जाँचा हुआ commit चुनें।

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

App सामान्यतः 127.0.0.1:3100 पर चलता है। वास्तविक एजेंट जोड़ने से पहले एक बार इस्तेमाल वाला sign-in link और Northstar sample workspace खोलें। कोड निजी रखें।

### B. सिर्फ CLI (मौजूदा server या स्थानीय supervision)

इन दोनों में से एक तरीका चुनें। Homebrew (macOS):

```sh
brew install liminalworksinc/tap/align
```

या A की जाँची हुई script (macOS / Linux) और pinned release checksums का उपयोग करें:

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

इन तरीकों से web app या उसका checkout नहीं बनता। Release revision जाँचें; doctor वैकल्पिक setup की कमी बता सकता है।

### ज़रूरत होने पर harness जोड़ें

A के स्थानीय server का पता स्पष्ट दें। बिना पते login hosted या पहले से saved server चुन सकता है। बदलावों का preview लें और केवल चुना adapter इंस्टॉल करें। पहले अलग test account इस्तेमाल करें।

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

प्रारंभिक स्थानीय निरीक्षण के लिए workspace pairing या align on नहीं चाहिए। मूल्यांकन गाइड के अनुसार MCP registration और सक्रिय नियंत्रण बंद रखें। डेटा प्रवाह जाँचने के बाद ही BYOK या अन्य नियंत्रण चालू करें। [मौजूदा harness का मूल्यांकन](../user/evaluate-existing-harness.md).

---

## एक नज़र में CLI

चुने हुए commands; पूरे विकल्प CLI reference में हैं।

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [मौजूदा harness का मूल्यांकन](../user/evaluate-existing-harness.md)

---

## हाइप नहीं, भरोसे के लिए निर्मित

Workspace sharing डिफ़ॉल्ट रूप से metadata भेजती है; अतिरिक्त signals, findings और excerpts के लिए संबंधित opt-in चाहिए। स्थानीय supervision prompts, tool arguments और results अलग स्थानीय ledger (~/.align-local) में रख सकती है। Raw events के डिफ़ॉल्ट retention समय 7/14/30 दिन हैं; rollups और चुने रिकॉर्ड लंबे समय तक रहते हैं। Uninstall से ledger या मूल transcripts नहीं मिटते।

Provider connections, वैकल्पिक स्थानीय proxy/OTLP और decision models के डेटा मार्ग अलग हैं। Destinations और settings जाँचें; नेटवर्क ट्रैफ़िक न होने की धारणा न बनाएँ।

Align evidence links और परिणामों की स्वतंत्र पुष्टि नहीं करता, architectural reasoning साबित नहीं करता और हर दोहराए गए correction का स्वतः निदान नहीं करता। Workspace निर्णय रिकॉर्ड cryptographically signed नहीं हैं। केवल MCP से जुड़े clients को रोक नहीं सकता। पुराने runs का audit और सामान्य recommendations प्रयोगात्मक हैं। अभी कोई स्वतंत्र बाहरी मूल्यांकन पूरा नहीं हुआ है।

[डेटा और cleanup](../user/evaluate-existing-harness.md#data-and-cleanup) · [सुरक्षा और retention](../trust/security-overview.md) · [Retention](../RETENTION.md)

---

## दस्तावेज़ीकरण और आर्किटेक्चर

| विषय | संदर्भ |
| --- | --- |
| शुरुआत और दैनिक वर्कफ़्लो | [Getting Started](../user/getting-started.md) · [Project Guide](../README.md) |
| CLI, hooks, sandbox और सुपरविज़न | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [Wire Contract](../v2/WIRE.md) |
| कॉन्फ़िगरेशन, बजट, एडमिन और टेस्ट | [Operations & Configuration](../OPERATIONS.md) |
| Self-hosting और Docker / Fly.io डिप्लॉय | [Hosting Guide](../HOSTING.md) · [Retention Schedule](../RETENTION.md) |
| OAuth MCP से AI ऐप्स जोड़ना | [MCP Setup](../MCP.md) |
| व्यवहार विनिर्देश (Specs) | [`specs/align/spec.md`](../../specs/align/spec.md) · [Allocation Experiment](../ALLOCATION_EXPERIMENT.md) |
| सुरक्षा, गोपनीयता और वल्नरेबिलिटी रिपोर्ट | [Security Overview](../trust/security-overview.md) · [Privacy Policy](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| योगदान और अनुवाद | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [Code of Conduct](../../CODE_OF_CONDUCT.md) |

---

## समुदाय और योगदान

यदि Align आपके coding agents को सही दिशा में रखने में मदद करता है, तो इस रिपॉजिटरी को स्टार करें, बग या वर्कफ़्लो की दिक्कतों के लिए [issue](https://github.com/liminalworksinc/align/issues) खोलें, या [pull request](https://github.com/liminalworksinc/align/pulls) भेजें। कोड, दस्तावेज़ और `docs/i18n/` में README अनुवादों में योगदान का स्वागत है; शुरुआत करने के लिए [CONTRIBUTING.md](../../CONTRIBUTING.md) और जिम्मेदार प्रकटीकरण के लिए [SECURITY.md](../../SECURITY.md) देखें।

<p align="center">
  <a href="../../LICENSE">MIT लाइसेंस</a> के तहत जारी।<br>
  Liminal में <strong>Sean Nejad</strong> और <strong>Shruti Rajagopal Nejad</strong> द्वारा निर्मित।
</p>
