<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: हर coding agent को स्वीकृत योजना पर बनाए रखें" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>हर coding agent को स्वीकृत योजना पर बनाए रखें।</strong><br>
  योजना एक बार बदलें। Align उसे आपकी टीम के साझा किए गए Claude Code, Codex, Cursor, Gemini CLI और Antigravity sessions तक पहुंचाता है, और किसी agent को उसके अगले बदलाव से पहले रोक सकता है।
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <b>हिन्दी</b> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">त्वरित शुरुआत</a> · <a href="#why-align">Align क्यों</a> · <a href="#how-it-works">यह कैसे काम करता है</a> · <a href="#what-align-does-not-do-yet">सीमाएं</a> · <a href="../user/getting-started.md">दस्तावेज़</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="../assets/align-control-loop.gif" alt="योजना का एक बदलाव स्वीकृत होता है, चल रहे Claude Code session में लॉन्च होता है, और फिर लक्ष्य को hold पर रखा जाता है, जिससे agent का अगला बदलाव रुक जाता है। इसके बाद एक teammate का बदलाव draft branch पर आता है।" width="100%">
</p>

<p align="center"><sub>नमूना डेटा के साथ इंटरैक्टिव प्रीव्यू: योजना का बदलाव स्वीकृत करें, उसे चल रहे session में लॉन्च करें, फिर लक्ष्य को hold करें। Agent का अगला बदलाव अस्वीकार कर दिया जाता है।</sub></p>

<a id="try-it-on-your-own-sessions-first"></a>
## पहले अपने ही sessions पर आज़माएं

`align audit` आपके कंप्यूटर पर पहले से मौजूद Claude Code और Codex लॉग पढ़ता है और दिखाता है कि आप कौन से निर्देश बार-बार दोहराते हैं। इसके लिए खाता, सर्वर या API key नहीं चाहिए। यह न कुछ भेजता है, न कुछ लिखता है।

```sh
# macOS, Homebrew के साथ
brew install liminalworksinc/tap/align

# या macOS / Linux, Node.js 24+ के साथ
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

पांच काल्पनिक sessions से मिले आउटपुट का एक हिस्सा:

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

यह आपके टाइप किए शब्दों में पैटर्न खोजता है, इसलिए गिनती को माप नहीं, देखने का संकेत मानें। [Audit कैसे काम करता है](../../packages/align-agent/README.md#local-audit-align-audit)

<a id="why-align"></a>
## Align क्यों?

अगर आप एक agent से वही बात दोहराते हैं, तो टीम सभी agents से वही बात दोहराती है। योजनाएं Slack या किसी दस्तावेज़ में बदल जाती हैं, और पहले से चल रहे sessions पुरानी योजना पर ही काम करते रहते हैं।

| Align के बिना | Align के साथ |
| --- | --- |
| **Agents भटक जाते हैं।** चल रहे sessions कल की spec पर ही काम करते रहते हैं। | लक्ष्यों के संस्करण, ज़िम्मेदार व्यक्ति और सीमाएं होती हैं। जब कोई अनुमोदक नया संस्करण लॉन्च करता है, तो उस लक्ष्य के लिए साझा sessions को वह अगले prompt पर मिलता है (Cursor में अगले टूल कॉल के बाद)। |
| **Agent को रोकने के लिए पहले उसका टर्मिनल ढूंढना पड़ता है।** | वेब ऐप से लक्ष्य को hold करें या साझा session को रोकें। Agent का कंप्यूटर sync होने के बाद, लोकल hook उसका अगला टूल कॉल रोक देता है। |
| **Agent के बदलावों को ट्रैक करना और पलटना कठिन है।** | Sandbox में किए बदलावों के लिए आपकी स्वीकृति चाहिए, वे ठीक-ठीक क्या भेजा गया इसकी रसीद छोड़ते हैं, और `align undo` से पलट जाते हैं। |
| **Teammates चैट में diff चिपकाते हैं।** | किसी teammate के इनबॉक्स में समीक्षा या बदलाव का अनुरोध भेजें। आने वाले बदलाव draft branch पर आ सकते हैं, उनकी working files से अलग। |
| **Token का खर्च बिल आने पर ही दिखता है।** | लक्ष्य के अनुसार उपयोग देखें, जिसका अनुमान सूची मूल्य पर होता है, और टीम का मासिक बजट तय करें, जिसमें 80% और 100% पर सूचना मिलती है। |

<a id="quick-start"></a>
## त्वरित शुरुआत

इसके लिए **Node.js 24 या नया संस्करण** और git आवश्यक हैं। सब कुछ आपके कंप्यूटर पर चलता है और किसी बाहरी खाते की ज़रूरत नहीं है। पहली बार चलाने पर पैकेज डाउनलोड होते हैं और कुछ मिनट लगते हैं। इंस्टॉलर नवीनतम जारी संस्करण लेता है और उसे commit id से सत्यापित करता है; दोबारा चलाने पर वह अपडेट हो जाता है।

**1. CLI और वेब ऐप इंस्टॉल करें।**

```sh
# macOS या Linux: align CLI और लोकल वेब ऐप, ~/.align-app में
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# या macOS पर: Homebrew से CLI, फिर केवल वेब ऐप
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

अगर आपने CLI [ऊपर](#try-it-on-your-own-sessions-first) पहले ही इंस्टॉल कर लिया है, तो केवल `--app-only` वाली लाइन चलाएं: यह वेब ऐप जोड़ती है। अगर curl से इंस्टॉल करने के बाद shell को `align` न मिले, तो `~/.local/bin` को अपने `PATH` में जोड़ें।

**2. वेब ऐप शुरू करें।**

```sh
cd ~/.align-app
npm run quickstart    # निर्भरताएँ इंस्टॉल करता है, Align शुरू करता है और प्री-फ़िल्ड साइन-इन लिंक खोलता है
```

पहली बार शुरू होने पर, Align `/` पर इंटरैक्टिव पब्लिक प्रीव्यू दिखाता है (लॉगिन की आवश्यकता नहीं), एक **Local owner** खाता (`owner@align.localhost`) बनाता है, और आपके टर्मिनल में एक वन-टाइम साइन-इन लिंक प्रिंट करता है (यह `data/v2/sign-in.txt` में भी सेव होता है)। नया workspace बनाने या इन-बिल्ट **Northstar** सैंपल workspace देखने के लिए इसे खोलें। ऐप को चलता रहने दें।

**3. दूसरे टर्मिनल में अपने coding agents जोड़ें।**

```sh
align login --server http://127.0.0.1:3100   # /app/device पर कोड स्वीकृत करें
align install                                # पहचाने गए हार्नेस के लिए hooks इंस्टॉल करें (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)
```

**4. किसी फ़ोल्डर के नए sessions को एक लक्ष्य के लिए साझा करें।** योजना के अपडेट, holds और stops केवल साझा sessions को मिलते हैं। यहां के नाम नमूना workspace के हैं; अपने नाम इस्तेमाल करें।

```sh
cd ~/your-project
align goals                                  # वे लक्ष्य जिन्हें आप चुन सकते हैं
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # दिखाता है कि क्या भेजा जाएगा
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # चालू करता है
```

अब उसी फ़ोल्डर में नया Claude Code या Codex session शुरू करें: वह लक्ष्य, उसके माप और उसकी सीमाओं के साथ खुलता है। Codex में पहले `/hooks` खोलकर Align hooks पर भरोसा करें। केवल अपना मौजूदा session साझा करने के लिए उसी में `::align share` टाइप करें। `align unshare --dir` फ़ोल्डर का नियम हटाता है।

इस कंप्यूटर के सभी agent और उन्हें आपसे क्या चाहिए, यह देखने के लिए `align open` चलाएं (0.5.0 के बाद के संस्करणों में): यह आपके ब्राउज़र में **Mission Control** खोलता है और Align की background सेवा न चल रही हो तो उसे शुरू करता है। अगर इसने सेवा शुरू की है, तो चरण 5 में `align supervise up` छोड़ दें।

**5. वैकल्पिक: समीक्षाएं, sandbox बदलाव और teammate अनुरोध चालू करें।**

```sh
align on --provider anthropic                # या openai (डिफ़ॉल्ट), या --base-url और --model के साथ openai-compatible
                                             # Linux पर --allow-software-key जोड़ें
align supervise install
align supervise up                           # इन समीक्षाओं और inbox की सेवा; इसे चलता रहने दें
```

सेवा को Ctrl+C से रोकें या, 0.5.0 के बाद के संस्करणों में, किसी भी टर्मिनल से `align supervise stop` चलाएं।

पूर्ण गाइड (passkeys, teammates को आमंत्रित करना, MCP सेटअप और दैनिक उपयोग) के लिए [docs/user/getting-started.md](../user/getting-started.md) देखें। Environment variables, रिटेंशन, टीम बजट, टेस्ट और self-hosting (`HOSTED=1`) के लिए [docs/OPERATIONS.md](../OPERATIONS.md) देखें।

<a id="how-it-works"></a>
## यह कैसे काम करता है

```mermaid
flowchart LR
    Team["आपकी टीम"] -- "प्रस्ताव और स्वीकृति" --> Goals["Versioned लक्ष्य"]
    Goals -- "लॉन्च, hold, stop" --> CLI["align CLI और hooks<br/>हर कंप्यूटर पर"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "read-only MCP" .-> Apps["अन्य AI ऐप"]
```

1. **निर्णय लोग लेते हैं।** लक्ष्य में बदलाव का प्रस्ताव कोई भी दे सकता है। उसे केवल उस लक्ष्य के अनुमोदक स्वीकार कर सकते हैं। **स्वीकृति देना लॉन्च करना नहीं है:** जब तक कोई अनुमोदक नया संस्करण लॉन्च नहीं करता, साझा sessions मौजूदा संस्करण पर रहते हैं। लक्ष्य का ज़िम्मेदार व्यक्ति बिना प्रस्ताव के सीधे नया संस्करण भी सहेज सकता है, और sessions को वह अगले turn पर मिलता है।
2. **लोकल hooks पहुंचाते हैं।** Hooks केवल लोकल फाइलें पढ़ते हैं, कभी नेटवर्क नहीं, और उनकी समय-सीमा 300 ms है। अपडेट बैकग्राउंड का एक छोटा sync लाता है, और साझा session का prompt सबसे नए प्लान के लिए अधिकतम 1.5 सेकंड रुकता है। Holds और stops हटाए जाने तक टूल कॉल रोकते हैं। वे तब लागू होते हैं जब कोई sync उन्हें कंप्यूटर तक ले आता है, इसलिए उससे ठीक पहले का टूल कॉल फिर भी चल जाता है।
3. **आपके कंप्यूटर से क्या बाहर जाए, यह आप स्वीकृत करते हैं।** समीक्षाओं, sandbox बदलावों और teammate अनुरोधों के लिए macOS पर Touch ID से या Linux और SSH पर लोकल key से आपकी पुष्टि चाहिए। जिन लोगों और repositories पर आप भरोसा करते हैं, उनके लिए अनुमतियां सहेज सकते हैं।

**आपके prompts और मॉडल का ट्रैफ़िक कभी Align से होकर नहीं जाता।** जब तक आप साझा न करें, sessions निजी रहते हैं, और साझा करने पर डिफ़ॉल्ट रूप से केवल metadata भेजा जाता है। वेब ऐप का framework Next.js अपने निर्माता को उपयोग रिपोर्ट भेजता है, जब तक उन्हें बंद न किया जाए: 0.5.0 के बाद के संस्करण उन्हें बंद कर देते हैं, और 0.5.0 या उससे पहले में आप `NEXT_TELEMETRY_DISABLED=1` सेट करें। [सुरक्षा का सारांश](../trust/security-overview.md) और [गोपनीयता नीति](../trust/privacy-policy.md) देखें।

<a id="what-align-does-not-do-yet"></a>
## Align अभी क्या नहीं करता

- **यह काम की जांच नहीं करता।** Align दर्ज करता है कि कौन से लक्ष्य पहुंचे और पढ़े गए, यह नहीं कि agent ने उन्हें पूरा किया या नहीं। साक्ष्य लिंक पर लिखा होता है कि उन्हें किसने जोड़ा, पर उनका सत्यापन नहीं होता।
- **यह केवल उन sessions को अपडेट या बंद कर सकता है जिन्हें आप `align` CLI से साझा करते हैं।** केवल MCP से जुड़ा AI ऐप लक्ष्य पढ़ सकता है, पर Align उसे रोक नहीं सकता और यह नहीं बता सकता कि उसने किस संस्करण पर काम किया।
- **हर agent में समर्थन अलग है।** उदाहरण के लिए, Codex का hosted `WebSearch` hook को बायपास करता है। Cursor में teammates के अनुरोध नहीं दिखते, और उसका token उपयोग लोकली मापा नहीं जा सकता। [हर agent क्या समर्थन करता है](../../packages/align-agent/README.md#coding-apps) देखें।
- **लक्ष्य की सीमाएं और block नियम सुरक्षा की दीवार नहीं हैं।** लक्ष्य की सीमाएं agent तक संदर्भ के रूप में पहुंचती हैं और कुछ नहीं रोकतीं। आप जो लोकल block नियम जोड़ सकते हैं, वे agent की लिखी कमांड पढ़ते हैं, यह नहीं कि उसके बाद कोई script, alias या दूसरा प्रोग्राम क्या करता है। जिस branch पर push नहीं होना चाहिए, उसके लिए अपने Git host की branch protection इस्तेमाल करें।
- **लक्ष्य निर्णय रिकॉर्ड पर क्रिप्टोग्राफ़िक हस्ताक्षर नहीं होते।** वे Align के डेटाबेस में रहते हैं। यह ट्रांसफर स्वीकृत करने वाले लोकल हस्ताक्षरों से अलग है।
- **अभी तक किसी बाहरी टीम ने इसका स्वतंत्र मूल्यांकन नहीं किया है।** [रोडमैप](../roadmap/active-work.md) देखें।

## एक नज़र में CLI

<details>
<summary>आम कमांड</summary>

| कमांड | यह क्या करता है |
| --- | --- |
| `align status` | पेयर किए गए workspaces, सक्रिय hooks, समीक्षाओं, Teammate Inbox और लोकल सेवा का एकीकृत रीड-ओनली सारांश (`--json` समर्थित) |
| `align doctor` | लोकल स्टेट स्टोर्स, हार्नेस hook प्रोब्स, स्वीकृति कुंजी की स्थिति और वैकल्पिक ऑनलाइन कनेक्टिविटी की जांच करें (`--fix`, `--online`) |
| `align audit` | इस मशीन पर अपने हाल के coding sessions पढ़ें और देखें कि आप क्या दोहराते हैं और कहां आपने agent को सुधारा हो सकता है, साथ में आज़माने के लिए एक बदलाव (`--last <n>`, `--days <n>`, `--show-text`, `--json`)। `--since <date>` आपके किसी बदलाव से पहले और बाद के दिनों की तुलना करता है। कुछ भी भेजा या लिखा नहीं जाता |
| `align on` | Cross-OS स्वीकृति (macOS Touch ID या Linux/SSH Ed25519 TTY), BYOK प्रोवाइडर (Anthropic / OpenAI / लोकल), zero-Docker या sealed-container sandbox और Teammate Inbox कॉन्फ़िगर करें |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | किसी teammate के लिए handoff लिंक बनाएं: डिफ़ॉल्ट रूप से समीक्षा, या `--change` या `--message` (`--files` से चुनें कि क्या शामिल हो)। हर एक को पहले आप Align विंडो में स्वीकृत करते हैं |
| `align sent` | आपके कंप्यूटर से बाहर भेजी गई समीक्षाओं, संपादनों और teammate अनुरोधों की सूची (`align sent --show <sha256>` सटीक बाइट्स दिखाता है; `align sent --share-card` बिना कोड वाली Markdown PR सुरक्षा रसीद प्रिंट करता है)। साझा sessions का डेटा इस सूची में नहीं है: कौन से साझा हैं, यह `align sessions` दिखाता है |
| `align undo` | वर्तमान रिपॉजिटरी में लागू सबसे हालिया sandbox edit को वापस लें |
| `align inbox` | आने और जाने वाली teammate कोड समीक्षाएं और edit अनुरोध देखें (`/app/inbox` के समान) |
| `align approve [<id>]` | किसी teammate के अनुरोध (`ho_...`) का जवाब दें या, 0.5.0 के बाद के संस्करणों में, Linux या SSH पर किसी coding ऐप की प्रतीक्षित स्वीकृति (`ap_...`) पर अपने टर्मिनल में हस्ताक्षर करें; id के बिना प्रतीक्षारत अनुरोधों की सूची दिखती है (`align decline`, `align withdraw` भी देखें) |
| `align drafts <person> on` | अपनी वर्किंग फाइलों को छुए बिना किसी teammate के आने वाले edit अनुरोधों को नई draft branch पर उतारें |
| `align permissions` | किसी रिपॉजिटरी या teammate के लिए सेव की गई अनुमतियां देखें या रद्द करें |
| `align limit <dollars>` | USD में अपनी दैनिक खर्च सीमा सेट करें |
| `align budget` | अपने फ़ोल्डर का UTC मासिक टीम बजट जांचें (`align budget request` स्वीकृति के लिए अनुरोध दर्ज करता है) |
| `align data-sharing` | समीक्षा और नियंत्रित करें कि कौन सा मेटाडेटा, `--signals`, निकाले गए निष्कर्ष या अंश आपकी मशीन से बाहर जा सकते हैं |

</details>

निचले स्तर की कमांड के लिए `align advanced` चलाएं, या [पूरा CLI संदर्भ](../../packages/align-agent/README.md) देखें।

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

## समुदाय और योगदान

यदि Align आपके coding agents को सही दिशा में रखने में मदद करता है, तो इस रिपॉजिटरी को स्टार करें, बग या वर्कफ़्लो की दिक्कतों के लिए [issue](https://github.com/liminalworksinc/align/issues) खोलें, या [pull request](https://github.com/liminalworksinc/align/pulls) भेजें। कोड, दस्तावेज़ और `docs/i18n/` में README अनुवादों में योगदान का स्वागत है; शुरुआत करने के लिए [CONTRIBUTING.md](../../CONTRIBUTING.md) और जिम्मेदार प्रकटीकरण के लिए [SECURITY.md](../../SECURITY.md) देखें।

<p align="center">
  <a href="../../LICENSE">MIT लाइसेंस</a> के तहत जारी।<br>
  Liminal में <strong>Sean Nejad</strong> और <strong>Shruti Rajagopal Nejad</strong> द्वारा निर्मित।
</p>
