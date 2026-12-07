<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: हर coding agent को स्वीकृत योजना पर बनाए रखें" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>हर coding agent को स्वीकृत योजना पर बनाए रखें।</strong><br>
  Versioned टीम लक्ष्य, isolated Codex समीक्षाएं, macOS Touch ID से कन्फर्म किए जाने वाले undoable sandbox edits, और Claude Code व Codex के लिए multiplayer teammate inbox।
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-Claude%20Code%20%26%20Codex-111827?style=flat-square" alt="Claude Code और Codex के साथ काम करता है"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20macOS%20Touch%20ID-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <b>हिन्दी</b> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">त्वरित शुरुआत</a> · <a href="#how-it-works">यह कैसे काम करता है</a> · <a href="#why-align">Align क्यों</a> · <a href="../../packages/align-agent/README.md">CLI और कमांड</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">संचालन और Self-Hosting</a> · <a href="../../SECURITY.md">सुरक्षा और भरोसा</a>
</p>

---

<a id="why-align"></a>
## Align क्यों?

Coding agents तेजी से काम करते हैं, और योजनाएं उससे भी तेजी से बदलती हैं। बिना साझा कंट्रोल लेयर के, sessions कल के spec से भटक जाते हैं, edits बिना समीक्षा के लागू हो जाते हैं, token खर्च तब तक छिपा रहता है जब तक बिल न आ जाए, और teammates के बीच agent का काम Slack में diffs पेस्ट करने तक सिमट जाता है।

| समस्या | Align के बिना | Align के साथ |
| --- | --- | --- |
| **Agent का भटकना** | योजना में बदलाव Slack या Notion में पड़े रहते हैं जबकि चल रहे sessions पुराने spec पर काम करते रहते हैं। | Immutable versioned लक्ष्य, स्पष्ट approval sets, हर read पर delivery receipts, और चल रहे sessions में लाइव replan, hold या stop निर्देश। |
| **बिना नियंत्रण edits और समीक्षाएं** | एक बार के shell runs बिना audit trail या rollback के आपके working tree को बदल देते हैं। | Isolated Codex समीक्षाएं और macOS Touch ID से कन्फर्म होने वाले container sandbox edits, जो `align sent` में बाइट-दर-बाइट लॉग होते हैं और `align undo` से वापस किए जा सकते हैं। |
| **अदृश्य खर्च** | यह नहीं पता चलता कि कौन से लक्ष्य tokens खर्च कर रहे हैं या टीम कब अपना मासिक बजट पार कर लेती है। | List price पर लोकल transcript metering, लक्ष्य स्तर पर agent-time लक्ष्य हिस्सेदारी, और 80% / 100% सूचनाओं के साथ मासिक टीम बजट। |
| **Slack कॉपी-पेस्ट समीक्षाएं** | Teammates चैट में पैच भेजते हैं और एक-दूसरे की वर्किंग फाइलों को ओवरराइट कर देते हैं। | Multiplayer **Teammate inbox** (`/app/inbox`), जिससे एक बार मंज़ूरी दें, अनुमतियां सेव करें, या आने वाले edits को नई draft branch (`align drafts`) पर उतारें। |

---

## Align आज क्या उपलब्ध कराता है

<table>
  <tr>
    <td><b>Versioned लक्ष्य और प्रस्ताव</b></td>
    <td>स्पष्ट मालिकों, मापदंडों और सीमाओं (<code>must</code>, <code>must not</code>, <code>out of scope</code>) के साथ कंपनी और टीम के लक्ष्य परिभाषित करें। कोई भी <b>Goal proposals</b> (<code>/w/&lt;ws&gt;/requests</code>) पर बदलाव का प्रस्ताव दे सकता है, निर्णय केवल approval set लेता है (बाकी सभी के लिए HTTP 403), और <b>स्वीकृति का अर्थ लॉन्च नहीं है</b>: कनेक्टेड sessions मौजूदा संस्करण पर ही रहते हैं जब तक कोई अनुमोदक अपडेट लॉन्च न करे।</td>
  </tr>
  <tr>
    <td><b>लाइव Claude Code और Codex hooks</b></td>
    <td>बिना बाहरी निर्भरता वाले <code>align</code> CLI से अपने कंप्यूटर को पेयर करें, चुने हुए sessions को किसी लक्ष्य के साथ साझा करें, लोकल स्तर पर token उपयोग मापें, और अगले प्रॉम्प्ट या टूल कॉल पर लॉन्च किए गए लक्ष्य अंतर (deltas), replan/checkpoint/switch-goal अनुरोध, stops और fail-closed goal holds पहुंचाएं।</td>
  </tr>
  <tr>
    <td><b>Isolated Codex समीक्षाएं और Touch ID edits</b></td>
    <td>अपने कोडिंग ऐप से ही isolated Codex कोड समीक्षाएं और container sandbox edits सक्षम करने के लिए macOS पर <code>align on</code> चलाएं। जब तक सेव की गई अनुमति न हो, हर ट्रांसफर के लिए macOS Touch ID (या Mac पासवर्ड) जरूरी है; यह <code>align sent</code> में लॉग होता है, <code>align limit</code> से सीमित किया जाता है और <code>align undo</code> से वापस किया जा सकता है।</td>
  </tr>
  <tr>
    <td><b>Multiplayer Teammate Inbox</b></td>
    <td><code>/app/inbox</code> पर या <code>align inbox</code> के जरिए workspace के teammates के बीच कोड समीक्षाएं और edit अनुरोध भेजें व प्राप्त करें। एक बार मंज़ूरी दें, किसी repo या teammate के लिए अनुमति सेव करें, अस्वीकार करें, या अपने working tree को छुए बिना आने वाले edits को नई draft branch पर सेव करें।</td>
  </tr>
  <tr>
    <td><b>Agent-time आवंटन और टीम बजट</b></td>
    <td>लक्ष्यों के साथ agent time की versioned लक्ष्य हिस्सेदारी जोड़ें, Spend पेज पर पिछले 7 दिनों और 6 हफ्तों के वास्तविक आंकड़े ट्रैक करें, और चाहें तो नए sessions को लक्ष्य से अधिक समय ले रहे लक्ष्यों से हटाकर दूसरी ओर मोड़ें (<a href="../ALLOCATION_EXPERIMENT.md">विवरण</a>)। मासिक UTC टीम बजट, भत्ते, CSV एक्सपोर्ट और नॉन-ब्लॉकिंग 80% / 100% सूचनाएं सेट करें।</td>
  </tr>
  <tr>
    <td><b>Read-only OAuth MCP</b></td>
    <td>कनेक्टेड यूज़र के रूप में लक्ष्य, सीमाएं, प्रस्ताव, निर्णय रिकॉर्ड, निर्देश, टीम अनुरोध और briefs पढ़ने के लिए AI ऐप्स को OAuth के जरिए <code>/api/mcp</code> से जोड़ें। कोई भी MCP टूल लक्ष्य बना, संपादित या स्वीकृत नहीं कर सकता; वैकल्पिक <code>changes:evidence</code> लेबल किए गए साक्ष्य लिंक जोड़ता है (<a href="../MCP.md">सेटअप</a>)।</td>
  </tr>
  <tr>
    <td><b>Local-first और इन-बिल्ट ट्रस्ट पेज</b></td>
    <td>एक एकल SQLite फ़ाइल और शून्य बाहरी निर्भरताओं के साथ <code>127.0.0.1:3100</code> पर लोकली चलता है, या hosted मोड (<code>HOSTED=1</code>) में passkeys, Google/GitHub OAuth, ईमेल कोड, स्वचालित रिटेंशन, और <code>docs/trust/</code> से बने लाइव <code>/privacy</code> व <code>/trust</code> पेजों के साथ self-host किया जा सकता है।</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## यह कैसे काम करता है

```mermaid
flowchart LR
    People["टीम और अनुमोदक (/app)"] --> Proposals["Versioned लक्ष्य और प्रस्ताव"]
    People --> Inbox["Teammate Inbox (/app/inbox)"]
    Proposals -- "लॉन्च / hold / stop" --> CLI["align CLI और Hooks (Local SQLite)"]
    Proposals -- "Read-only OAuth" --> MCP["/api/mcp (MCP सर्वर)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code और Codex Sessions"]
    CLI -- "macOS Touch ID" --> Sandbox["Isolated Codex समीक्षा और Undoable Sandbox"]
    MCP -. "लक्ष्य, सीमाएं, briefs" .-> Agents
```

1. **लोग वेब ऐप में निर्णय लेते हैं।** लक्ष्यों में immutable संस्करण, मापदंड, सीमाएं और लक्ष्य हिस्सेदारी होती है। अनुमोदक प्रस्तावों पर फैसला लेते हैं और तय करते हैं कि उन्हें चल रहे sessions में कब लॉन्च करना है।
2. **लोकल hooks sessions को सिंक में रखते हैं।** Hooks केवल लोकल फाइलें पढ़ते हैं (कभी नेटवर्क नहीं), 300 ms के भीतर बाहर निकलते हैं, और बैकग्राउंड में एक छोटा वन-पास `align sync` चलाते हैं। Stop latches और goal holds तुरंत fail-closed लागू होते हैं।
3. **संवेदनशील लोकल क्रियाएं सुरक्षित रहती हैं।** Isolated Codex समीक्षाएं, sandbox edits और teammate अनुरोध macOS Touch ID से कन्फर्म होते हैं, isolated containers में चलते हैं, पूर्ण लोकल रसीदें रखते हैं और साफ तरीके से undo हो जाते हैं।

---

<a id="quick-start"></a>
## त्वरित शुरुआत

इसके लिए **Node.js 24 या नया संस्करण** आवश्यक है। बिना किसी बाहरी खाते के 30 सेकंड में Align को लोकली शुरू करें:

```sh
# एक-लाइन CLI इंस्टॉल (macOS / Linux, Node.js 24+)
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 1. लोकल वेब ऐप शुरू करें (127.0.0.1:3100 पर बाइंड होता है, data/ में एकल SQLite फ़ाइल)
npm ci
npm run dev        # या: npm run build && npm start
```

पहली बार शुरू होने पर, Align एक **Local owner** खाता (`owner@align.localhost`) बनाता है और आपके टर्मिनल में एक वन-टाइम साइन-इन लिंक प्रिंट करता है (यह `data/v2/sign-in.txt` में भी सेव होता है)। नया workspace बनाने या इन-बिल्ट **Northstar** सैंपल workspace देखने के लिए इसे खोलें।

```sh
# 2. align CLI बिल्ड करें और अपने लोकल सर्वर से पेयर करें
cd packages/align-agent && npm ci && npm run build
node dist/cli.js login --server http://127.0.0.1:3100   # /app/device पर कोड स्वीकृत करें
node dist/cli.js install                                # Claude Code और Codex hooks इंस्टॉल करें

# 3. वैकल्पिक (macOS): Touch ID स्वीकृति, isolated sandbox और Teammate Inbox चालू करें
node dist/cli.js on
```

पूर्ण गाइड (passkeys, teammates को आमंत्रित करना, MCP सेटअप और दैनिक उपयोग) के लिए [docs/user/getting-started.md](../user/getting-started.md) देखें। Environment variables, रिटेंशन, टीम बजट, टेस्ट और self-hosting (`HOSTED=1`) के लिए [docs/OPERATIONS.md](../OPERATIONS.md) देखें।

---

## एक नज़र में CLI

लोकल समन्वय, गोपनीयता, बजट और teammate वर्कफ़्लो के लिए प्रमुख कमांड (संगतता के लिए `align v3 <subcommand>` प्रीफ़िक्स अभी भी उपलब्ध है):

| कमांड | यह क्या करता है |
| --- | --- |
| `align on` | macOS Touch ID स्वीकृति (`/app/approval-key`), प्रोवाइडर कुंजी, isolated sandbox इमेज और Teammate Inbox कॉन्फ़िगर करें |
| `align sent` | आपके कंप्यूटर से बाहर भेजे गए हर पेलोड की सूची देखें (`align sent --show <sha256>` सटीक बाइट्स दिखाता है) |
| `align undo` | वर्तमान रिपॉजिटरी में लागू सबसे हालिया sandbox edit को वापस लें |
| `align inbox` | आने और जाने वाली teammate कोड समीक्षाएं और edit अनुरोध देखें (`/app/inbox` के समान) |
| `align approve <id>` | किसी teammate अनुरोध को स्वीकृत करें (`align decline`, `align withdraw` भी देखें) |
| `align drafts <person> on` | अपनी वर्किंग फाइलों को छुए बिना किसी teammate के आने वाले edit अनुरोधों को नई draft branch पर उतारें |
| `align permissions` | किसी रिपॉजिटरी या teammate के लिए सेव की गई अनुमतियां देखें या रद्द करें |
| `align limit <dollars>` | USD में अपनी दैनिक खर्च सीमा सेट करें |
| `align budget` | अपने फ़ोल्डर का UTC मासिक टीम बजट जांचें (`align budget request` स्वीकृति के लिए अनुरोध दर्ज करता है) |
| `align data-sharing` | समीक्षा और नियंत्रित करें कि कौन सा मेटाडेटा, `--signals`, निकाले गए निष्कर्ष या अंश आपकी मशीन से बाहर जा सकते हैं |

संपूर्ण CLI संदर्भ, इनलाइन `::align` सेशन कमांड और वैकल्पिक लोकल सुपरविज़न (`align supervise`) के लिए [packages/align-agent/README.md](../../packages/align-agent/README.md) देखें।

---

## हाइप नहीं, भरोसे के लिए निर्मित

**डिफ़ॉल्ट रूप से सेशन गोपनीयता।** प्रोवाइडर ट्रैफ़िक कभी Align से होकर नहीं गुजरता। जब तक आप स्पष्ट रूप से कोई सेशन साझा न करें (`align share` या `::align share`), sessions आपकी मशीन पर निजी रहते हैं। साझा करने पर डिफ़ॉल्ट रूप से केवल मेटाडेटा भेजा जाता है; repo-relative पाथ और लेबल के लिए `--signals` जरूरी है, निकाले गए सीमा निष्कर्ष डिफ़ॉल्ट रूप से बंद रहते हैं (और hosted मोड में केवल लोकल), तथा जानबूझकर भेजे जाने वाले अंशों (excerpts) के लिए अलग opt-in और अंश, दर्शक, उद्देश्य व समाप्ति अवधि की स्पष्ट पुष्टि आवश्यक होती है। ट्रांसक्रिप्ट सामग्री अपनी मूल फाइलों में ही रहती है।

**Align अभी क्या नहीं करता:**

- **यह साक्ष्य या परिणामों का सत्यापन नहीं करता।** साक्ष्य लिंक इस आधार पर लेबल किए जाते हैं कि उन्हें किसने जोड़ा (`self-reported` या `agent-reported`) और उनकी जांच नहीं की जाती। Align लक्ष्य के पठन और डिलीवरी रसीदें रिकॉर्ड करता है, यह नहीं कि agent का काम लक्ष्य पर खरा उतरा या नहीं।
- **लक्ष्य अपडेट और holds केवल `align` CLI से जुड़े sessions तक पहुंचते हैं।** अपडेट, अनुरोध, stops और holds केवल CLI hooks चलाने वाले Claude Code और Codex sessions तक पहुंचते हैं। केवल MCP के माध्यम से जुड़ा कोई AI ऐप लक्ष्य पढ़ सकता है, लेकिन Align उसे रोक नहीं सकता।
- **इसे नहीं पता होता कि किसी MCP ऐप ने लक्ष्य के किस संस्करण पर काम किया।** Home और Apps दिखाते हैं कि कोई ऐप आखिरी बार कब कनेक्ट हुआ और उसने आखिरी बार लक्ष्य कब पढ़े, यह नहीं कि उसने उनका उपयोग कैसे किया।
- **लक्ष्य निर्णय रिकॉर्ड क्रिप्टोग्राफ़िक रूप से हस्ताक्षरित नहीं हैं।** Workspace निर्णय रिकॉर्ड बिना बाहरी हस्ताक्षर के Align के डेटाबेस में रहते हैं (यह लोकल ट्रांसफर और teammate inbox स्वीकृतियों के लिए उपयोग होने वाले macOS Touch ID पुष्टिकरण हस्ताक्षरों से अलग है)।
- **अभी तक किसी बाहरी टीम ने स्वतंत्र मूल्यांकन पूरा नहीं किया है।** Align एक सक्रिय प्रोटोटाइप है जिसे अभी बाहरी टीमों के लिए डिप्लॉय नहीं किया गया है।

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
  <a href="https://star-history.com/#liminalworksinc/align&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date&theme=dark">
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date">
      <img alt="Align Star History चार्ट" src="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date" width="600">
    </picture>
  </a>
</p>

<p align="center">
  <a href="../../LICENSE">MIT लाइसेंस</a> के तहत जारी।<br>
  Liminal में <strong>Sean Nejad</strong> और <strong>Shruti Rajagopal Nejad</strong> द्वारा निर्मित।
</p>
