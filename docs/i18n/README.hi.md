<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: हर coding agent को स्वीकृत योजना पर बनाए रखें" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>हर coding agent को स्वीकृत योजना पर बनाए रखें।</strong><br>
  Claude Code, Codex, Antigravity, Cursor और Gemini CLI के लिए versioned टीम लक्ष्य, multi-provider BYOK समीक्षाएं, cross-OS स्वीकृति के साथ zero-Docker व sealed-container undoable sandboxes, और multiplayer Teammate Inbox।
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-5%20Coding%20Harnesses-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor और Gemini CLI के साथ काम करता है"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID और Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <b>हिन्दी</b> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#see-it-in-action">लाइव झलक</a> · <a href="#quick-start">त्वरित शुरुआत</a> · <a href="#how-it-works">यह कैसे काम करता है</a> · <a href="#why-align">Align क्यों</a> · <a href="../../packages/align-agent/README.md">CLI और कमांड</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">संचालन और Self-Hosting</a> · <a href="../../SECURITY.md">सुरक्षा और भरोसा</a>
</p>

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

Coding agents तेजी से काम करते हैं, और योजनाएं उससे भी तेजी से बदलती हैं। बिना साझा कंट्रोल लेयर के, sessions कल के spec से भटक जाते हैं, edits बिना समीक्षा के लागू हो जाते हैं, token खर्च तब तक छिपा रहता है जब तक बिल न आ जाए, और teammates के बीच agent का काम Slack में diffs पेस्ट करने तक सिमट जाता है।

| समस्या | Align के बिना | Align के साथ |
| --- | --- | --- |
| **Agent का भटकना** | योजना में बदलाव Slack या Notion में पड़े रहते हैं जबकि चल रहे sessions पुराने spec पर काम करते रहते हैं। | Immutable versioned लक्ष्य, स्पष्ट approval sets, हर read पर delivery receipts, और Claude Code, Codex, Antigravity, Cursor व Gemini CLI में लाइव replan, hold या stop निर्देश। |
| **बिना नियंत्रण edits और समीक्षाएं** | एक बार के shell runs बिना audit trail या rollback के आपके working tree को बदल देते हैं। | Multi-provider BYOK समीक्षाएं (Anthropic, OpenAI, या लोकल OpenAI-compatible endpoints), cross-OS लोकल स्वीकृति (macOS Touch ID या Linux/SSH Ed25519 TTY; ब्राउज़र साइन-इन के लिए WebAuthn passkeys) के साथ zero-Docker `patch_worktree` या sealed-container sandbox edits, बाइट-दर-बाइट रसीदें (`align sent --share-card`), और तुरंत `align undo`। |
| **अदृश्य खर्च** | यह नहीं पता चलता कि कौन से लक्ष्य tokens खर्च कर रहे हैं या टीम कब अपना मासिक बजट पार कर लेती है। | List price पर लोकल transcript metering (जहां harness क्लाउड-ओपेक है वहां स्पष्ट unmetered लेबल के साथ), लक्ष्य स्तर पर agent-time लक्ष्य हिस्सेदारी, और 80% / 100% सूचनाओं के साथ मासिक टीम बजट। |
| **Slack कॉपी-पेस्ट समीक्षाएं** | Teammates चैट में पैच भेजते हैं और एक-दूसरे की वर्किंग फाइलों को ओवरराइट कर देते हैं। | Multiplayer **Teammate Inbox** (`/app/inbox`) और zero-bytes-at-rest `/app/h/<token>` हैंडऑफ़ आमंत्रण लिंक, जिनसे एक बार मंज़ूरी दें, अनुमतियां सेव करें, या आने वाले edits को नई draft branch (`align drafts`) पर उतारें। |

---

## Align आज क्या उपलब्ध कराता है

<table>
  <tr>
    <td><b>Versioned लक्ष्य और प्रस्ताव</b></td>
    <td>स्पष्ट मालिकों, मापदंडों और सीमाओं (<code>must</code>, <code>must not</code>, <code>out of scope</code>) के साथ कंपनी और टीम के लक्ष्य परिभाषित करें। कोई भी <b>Goal proposals</b> (<code>/app/w/&lt;ws&gt;/requests</code>) पर बदलाव का प्रस्ताव दे सकता है, निर्णय केवल approval set लेता है (बाकी सभी के लिए HTTP 403), और <b>स्वीकृति का अर्थ लॉन्च नहीं है</b>: कनेक्टेड sessions मौजूदा संस्करण पर ही रहते हैं जब तक कोई अनुमोदक अपडेट लॉन्च न करे। लक्ष्य का मालिक बिना प्रस्ताव के सीधे नया संस्करण भी सहेज सकता है, और उसके sessions को वह अगले turn पर मिलता है।</td>
  </tr>
  <tr>
    <td><b>5 कोडिंग हार्नेस में लाइव hooks</b></td>
    <td>बिना बाहरी निर्भरता वाले <code>align</code> CLI से अपने कंप्यूटर को पेयर करें और <b>Claude Code</b>, <b>OpenAI Codex</b>, <b>Antigravity</b>, <b>Cursor</b> व <b>Gemini CLI</b> (साथ ही OpenCode) को जोड़ें। ऑफ़लाइन hooks 300 ms की समय-सीमा के भीतर चलकर लोकल token उपयोग मापते हैं, स्पष्ट क्षमता और प्रवर्तन स्थिति रिपोर्ट करते हैं, और अगले प्रॉम्प्ट या टूल कॉल पर लॉन्च किए गए लक्ष्य अंतर (deltas), replan/checkpoint/switch-goal अनुरोध, stops तथा fail-closed goal holds पहुंचाते हैं।</td>
  </tr>
  <tr>
    <td><b>Multi-provider BYOK, zero-Docker sandbox और cross-OS स्वीकृति</b></td>
    <td>डायरेक्ट TLS के ज़रिए <b>Anthropic</b>, <b>OpenAI</b> या <b>लोकल / OpenAI-compatible</b> BYOK endpoints के साथ <code>align on</code> चलाएं (प्रॉम्प्ट कभी Align से प्रॉक्सी नहीं होते)। तुरंत <b>zero-Docker</b> Tier 1 (<code>patch_worktree</code>) मोड में शुरू करें या बिना नेटवर्क वाले Tier 2 sealed container (<code>align sandbox setup</code>) पर अपग्रेड करें। हर संवेदनशील ट्रांसफर की लोकल पुष्टि <b>macOS Touch ID</b> (Secure Enclave P-256) या Linux/SSH <b>Ed25519 TTY सॉफ़्टवेयर कुंजी</b> से होती है (ब्राउज़र साइन-इन के लिए <b>WebAuthn passkeys</b> उपलब्ध हैं), यह <code>align sent</code> में बाइट-दर-बाइट लॉग होता है, <code>align sent --share-card</code> से PR-रेडी Markdown कार्ड एक्सपोर्ट करता है, <code>align limit</code> से खर्च सीमित करता है और <code>align undo</code> से साफ तरीके से वापस हो जाता है।</td>
  </tr>
  <tr>
    <td><b>Multiplayer Teammate Inbox और <code>/app/h/&lt;token&gt;</code> हैंडऑफ़</b></td>
    <td><code>align ask</code>, <code>/app/inbox</code> या <code>align inbox</code> के जरिए teammates के बीच कोड समीक्षाएं और edit अनुरोध भेजें व प्राप्त करें। जो teammates अभी आपके workspace में नहीं हैं, उनके साथ zero-bytes-at-rest <code>/app/h/&lt;token&gt;</code> हैंडऑफ़ आमंत्रण लिंक साझा करें (जब तक दोनों पक्ष पुष्टि न करें, शून्य सोर्स बाइट अपलोड होते हैं), एक बार मंज़ूरी दें, किसी repo/teammate के लिए अनुमति सेव करें, अस्वीकार करें, या अपने working tree को छुए बिना आने वाले edits को नई draft branch (<code>align drafts</code>) पर उतारें।</td>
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
    <td>एक एकल SQLite फ़ाइल और बिना किसी बाहरी खाते या डेटाबेस के <code>127.0.0.1:3100</code> पर लोकली चलता है (Teammate Inbox शुरू से ही सक्षम), या hosted मोड (<code>HOSTED=1</code>) में Turnstile, passkeys, Google/GitHub OAuth, ईमेल कोड, स्वचालित रिटेंशन, और <code>docs/trust/</code> से बने लाइव <code>/privacy</code> व <code>/trust</code> पेजों के साथ self-host किया जा सकता है।</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## यह कैसे काम करता है

```mermaid
flowchart LR
    People["टीम और अनुमोदक (/app)"] --> Proposals["Versioned लक्ष्य और प्रस्ताव"]
    People --> Inbox["Teammate Inbox (/app/inbox & /app/h/token)"]
    Proposals -- "लॉन्च / hold / stop" --> CLI["align CLI और Hooks (Local SQLite)"]
    Proposals -- "Read-only OAuth" --> MCP["/api/mcp (MCP सर्वर)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code, Codex, Antigravity, Cursor, Gemini CLI"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["BYOK समीक्षा और Zero-Docker / Container Sandbox"]
    MCP -. "लक्ष्य, सीमाएं, briefs" .-> Agents
```

1. **लोग वेब ऐप में निर्णय लेते हैं।** लक्ष्यों में immutable संस्करण, मापदंड, सीमाएं और लक्ष्य हिस्सेदारी होती है। अनुमोदक प्रस्तावों पर फैसला लेते हैं और तय करते हैं कि उन्हें चल रहे sessions में कब लॉन्च करना है।
2. **लोकल hooks sessions को सिंक में रखते हैं।** Claude Code, Codex, Antigravity, Cursor और Gemini CLI में ऑफ़लाइन hooks केवल लोकल फाइलें पढ़ते हैं (कभी नेटवर्क नहीं), 300 ms के भीतर बाहर निकलते हैं, और बैकग्राउंड में एक छोटा वन-पास `align sync` चलाते हैं। Stops और goal holds तब fail-closed लागू होते हैं जब कोई sync उन्हें कंप्यूटर तक ले आता है; उससे ठीक पहले का टूल कॉल फिर भी चल जाता है।
3. **संवेदनशील लोकल क्रियाएं सुरक्षित रहती हैं।** डायरेक्ट BYOK समीक्षाएं (Anthropic, OpenAI या लोकल endpoints), zero-Docker या sealed-container sandbox edits, और `/app/h/<token>` teammate हैंडऑफ़ के लिए मानव स्वीकृति (macOS Touch ID या Linux/SSH Ed25519 TTY; ब्राउज़र साइन-इन के लिए WebAuthn passkeys) जरूरी है, ये पूर्ण लोकल रसीदें (`align sent --share-card`) रिकॉर्ड करते हैं और साफ तरीके से undo हो जाते हैं।

---

<a id="quick-start"></a>
## त्वरित शुरुआत

इसके लिए **Node.js 24 या नया संस्करण** और git आवश्यक हैं। सब कुछ आपके कंप्यूटर पर चलता है और किसी बाहरी खाते की ज़रूरत नहीं है। पहली बार चलाने पर पैकेज डाउनलोड होते हैं और कुछ मिनट लगते हैं। इंस्टॉलर नवीनतम जारी संस्करण लेता है और उसे commit id से सत्यापित करता है; दोबारा चलाने पर वह अपडेट हो जाता है।

```sh
# macOS या Linux: align CLI और लोकल वेब ऐप, ~/.align-app में
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# या macOS पर: Homebrew से CLI, फिर केवल वेब ऐप
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

```sh
# 1. लोकल वेब ऐप शुरू करें (127.0.0.1:3100 पर बाइंड होता है, data/ में एकल SQLite फ़ाइल)
cd ~/.align-app
npm run quickstart    # निर्भरताएँ इंस्टॉल करता है, Align शुरू करता है और प्री-फ़िल्ड साइन-इन लिंक खोलता है
# या मैन्युअल रूप से: npm ci && npm run dev
```

पहली बार शुरू होने पर, Align `/` पर इंटरैक्टिव पब्लिक प्रीव्यू दिखाता है (लॉगिन की आवश्यकता नहीं), एक **Local owner** खाता (`owner@align.localhost`) बनाता है, और आपके टर्मिनल में एक वन-टाइम साइन-इन लिंक प्रिंट करता है (यह `data/v2/sign-in.txt` में भी सेव होता है)। नया workspace बनाने या इन-बिल्ट **Northstar** सैंपल workspace देखने के लिए इसे खोलें।

```sh
# 2. दूसरे टर्मिनल में align CLI को अपने लोकल सर्वर से पेयर करें
align login --server http://127.0.0.1:3100   # /app/device पर कोड स्वीकृत करें
align install                                # पहचाने गए हार्नेस के लिए hooks इंस्टॉल करें (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)

# 3. किसी फ़ोल्डर के नए sessions को एक लक्ष्य के साथ साझा करें। इससे पहले agent तक कुछ नहीं पहुंचता और session का कोई डेटा नहीं भेजा जाता
cd ~/your-project
align goals                                  # वे लक्ष्य जिन्हें आप चुन सकते हैं
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # दिखाता है कि क्या भेजा जाएगा
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # चालू करता है
```

अब उसी फ़ोल्डर में नया Claude Code या Codex session शुरू करें: वह लक्ष्य, उसके माप और उसकी सीमाओं के साथ खुलता है। Codex में पहले `/hooks` खोलकर Align hooks पर भरोसा करें।

```sh
# 4. वैकल्पिक: मॉडल समीक्षा, sandbox संपादन, स्वीकृति और Teammate Inbox। प्रदाता की API key मांगता है
align on --provider anthropic                # या openai (डिफ़ॉल्ट), या --base-url और --model के साथ openai-compatible
                                             # Linux पर --allow-software-key जोड़ें
align supervise up                           # इन समीक्षाओं और inbox की सेवा; इसे चलता रहने दें
```

पूर्ण गाइड (passkeys, teammates को आमंत्रित करना, MCP सेटअप और दैनिक उपयोग) के लिए [docs/user/getting-started.md](../user/getting-started.md) देखें। Environment variables, रिटेंशन, टीम बजट, टेस्ट और self-hosting (`HOSTED=1`) के लिए [docs/OPERATIONS.md](../OPERATIONS.md) देखें।

---

## एक नज़र में CLI

लोकल समन्वय, गोपनीयता, बजट और teammate वर्कफ़्लो के लिए प्रमुख कमांड (निम्न-स्तरीय कमांड के लिए `align advanced` चलाएं; संगतता के लिए `align v3 <subcommand>` प्रीफ़िक्स अभी भी उपलब्ध है):

| कमांड | यह क्या करता है |
| --- | --- |
| `align status` | पेयर किए गए workspaces, सक्रिय hooks, समीक्षाओं, Teammate Inbox और लोकल सेवा का एकीकृत रीड-ओनली सारांश (`--json` समर्थित) |
| `align doctor` | लोकल स्टेट स्टोर्स, हार्नेस hook प्रोब्स, स्वीकृति कुंजी की स्थिति और वैकल्पिक ऑनलाइन कनेक्टिविटी की जांच करें (`--fix`, `--online`) |
| `align on` | Cross-OS स्वीकृति (macOS Touch ID या Linux/SSH Ed25519 TTY), BYOK प्रोवाइडर (Anthropic / OpenAI / लोकल), zero-Docker या sealed-container sandbox और Teammate Inbox कॉन्फ़िगर करें |
| `align ask <email> --files <path> "<summary>"` | किसी teammate को redacted समीक्षा या `--change` अनुरोध भेजें या zero-bytes-at-rest `/app/h/<token>` हैंडऑफ़ आमंत्रण लिंक बनाएं |
| `align sent` | आपके कंप्यूटर से बाहर भेजी गई समीक्षाओं, संपादनों और teammate अनुरोधों की सूची (`align sent --show <sha256>` सटीक बाइट्स दिखाता है; `align sent --share-card` बिना कोड वाली Markdown PR सुरक्षा रसीद प्रिंट करता है)। साझा sessions का डेटा इस सूची में नहीं है: कौन से साझा हैं, यह `align sessions` दिखाता है |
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
- **लक्ष्य अपडेट और holds केवल `align` CLI से जुड़े sessions तक पहुंचते हैं, और हर हार्नेस की सीमाएं स्पष्ट रूप से बताई जाती हैं।** अपडेट, अनुरोध, stops और holds केवल CLI hooks चलाने वाले Claude Code, Codex, Antigravity, Cursor और Gemini CLI sessions तक पहुंचते हैं (ज्ञात सीमाएं UI में स्पष्ट रूप से दिखाई जाती हैं, जैसे Codex hosted `WebSearch` का `PreToolUse` को बायपास करना और Cursor token उपयोग का लोकली unmetered चिह्नित होना)। केवल MCP के माध्यम से जुड़ा कोई AI ऐप लक्ष्य पढ़ सकता है, लेकिन Align उसे रोक नहीं सकता।
- **इसे नहीं पता होता कि किसी MCP ऐप ने लक्ष्य के किस संस्करण पर काम किया।** Home और Apps दिखाते हैं कि कोई ऐप आखिरी बार कब कनेक्ट हुआ और उसने आखिरी बार लक्ष्य कब पढ़े, यह नहीं कि उसने उनका उपयोग कैसे किया।
- **लक्ष्य निर्णय रिकॉर्ड क्रिप्टोग्राफ़िक रूप से हस्ताक्षरित नहीं हैं।** Workspace निर्णय रिकॉर्ड बिना बाहरी हस्ताक्षर के Align के डेटाबेस में रहते हैं (यह लोकल ट्रांसफर और Teammate Inbox स्वीकृतियों के लिए उपयोग होने वाले macOS Touch ID हार्डवेयर और Linux/SSH Ed25519 सॉफ़्टवेयर-कुंजी स्वीकृति हस्ताक्षरों तथा ब्राउज़र साइन-इन के लिए WebAuthn passkeys से अलग है, और UI या रसीदों में कभी भी इन्हें आपस में मिलाया नहीं जाता)।
- **अभी तक किसी बाहरी टीम ने स्वतंत्र मूल्यांकन पूरा नहीं किया है।** Align Phase A बाहरी पायलट टीमों के लिए तैयारी कर रहा है ([docs/HOSTING.md](../HOSTING.md) और [docs/roadmap/active-work.md](../roadmap/active-work.md) देखें)।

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
