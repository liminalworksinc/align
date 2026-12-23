<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Her kodlama ajanını onaylanan planda tutun" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Her kodlama ajanını onaylanan planda tutun.</strong><br>
  Sürümlenmiş ekip hedefleri, çok sağlayıcılı BYOK incelemeleri, çapraz işletim sistemi onaylı Docker'sız ve mühürlü konteyner geri alınabilir sandbox'ları ve Claude Code, Codex, Antigravity, Cursor ile Gemini CLI için çok oyunculu Teammate Inbox.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI durumu"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub yıldızları"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-5%20Coding%20Harnesses-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor ve Gemini CLI ile uyumlu"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protokol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Yerel Öncelikli: SQLite + macOS Touch ID ve Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <b>Türkçe</b> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#see-it-in-action">Uygulamada Görün</a> · <a href="#quick-start">Hızlı Başlangıç</a> · <a href="#how-it-works">Nasıl Çalışır</a> · <a href="#why-align">Neden Align</a> · <a href="../../packages/align-agent/README.md">CLI ve Komutlar</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Operasyonlar ve Self-Hosting</a> · <a href="../../SECURITY.md">Güvenlik ve Güven</a>
</p>

---

<a id="see-it-in-action"></a>
## Uygulamada görün

**Herkese açık açılış sayfası ve etkileşimli Northstar kontrol döngüsü önizlemesi (`/`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Align herkese açık açılış sayfası ve etkileşimli Northstar kontrol döngüsü önizlemesi" width="100%">
  </picture>
</p>

**4 öğeli günlük döngü çalışma alanı gezinmesine sahip çok oyunculu Teammate Inbox (`/app/inbox`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Align Teammate Inbox ve 4 öğeli günlük döngü çalışma alanı gezinmesi" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## Neden Align?

Kodlama ajanları hızlı hareket eder, planlar ise daha da hızlı değişir. Ortak bir kontrol katmanı olmadan oturumlar dünün spesifikasyonundan sapar, düzenlemeler inceleme olmadan uygulanır, token tüketimi fatura gelene kadar görünmez kalır ve ekip arkadaşları arasındaki ajan çalışmaları Slack'te diff yapıştırmaya dönüşür.

| Sorun | Align olmadan | Align ile |
| --- | --- | --- |
| **Ajan sapması** | Plan değişiklikleri Slack veya Notion'da kalırken çalışan oturumlar eski spesifikasyonu geliştirmeye devam eder. | Değişmez sürümlenmiş hedefler, açık onay grupları, her okumada teslimat makbuzları ve Claude Code, Codex, Antigravity, Cursor ile Gemini CLI genelinde canlı yeniden planlama, duraklatma (hold) veya durdurma yönergeleri. |
| **Kontrolsüz düzenlemeler ve incelemeler** | Tek seferlik kabuk komutları denetim kaydı veya geri alma olmadan çalışma ağacınızı değiştirir. | Çok sağlayıcılı BYOK incelemeleri (Anthropic, OpenAI veya yerel OpenAI uyumlu uç noktalar), çapraz işletim sistemi yerel onaylı (macOS Touch ID veya Linux/SSH Ed25519 TTY; tarayıcı oturumu için WebAuthn passkey'ler) Docker'sız `patch_worktree` veya mühürlü konteyner sandbox düzenlemeleri, bayt bayt makbuzlar (`align sent --share-card`) ve anında `align undo`. |
| **Görünmeyen harcamalar** | Hangi hedeflerin token harcadığı veya ekibin aylık bütçeyi ne zaman aştığı görünmez. | Liste fiyatı üzerinden yerel transkript ölçümü (bulut tarafı kapalı olan harness'lar için dürüst "ölçülmedi" etiketleriyle), hedef bazlı ajan süresi hedef payları ve %80 / %100 bildirimli aylık ekip bütçeleri. |
| **Slack kopyala-yapıştır incelemeleri** | Ekip arkadaşları sohbet üzerinden yamalar paylaşır ve birbirlerinin çalışma dosyalarını ezer. | Tek seferlik onay, izin kaydetme veya gelen düzenlemeleri yeni bir taslak dalına (`align drafts`) aktarma için çok oyunculu **Teammate Inbox** (`/app/inbox`) ve durgun veride sıfır baytlı `/app/h/<token>` devir davet bağlantıları. |

---

## Align bugün neler sunuyor

<table>
  <tr>
    <td><b>Sürümlenmiş hedefler ve teklifler</b></td>
    <td>Açık sahipleri, ölçütleri ve sınırları (<code>must</code>, <code>must not</code>, <code>out of scope</code>) olan şirket ve ekip hedefleri tanımlayın. Herkes <b>Goal proposals</b> (<code>/app/w/&lt;ws&gt;/requests</code>) üzerinden değişiklik önerebilir, kararı yalnızca onay grubu verir (diğer herkes için HTTP 403) ve <b>onaylamak yayınlamak değildir</b>: bir onaylayıcı güncellemeyi yayınlayana kadar bağlı oturumlar mevcut sürümde kalır. Hedefin sahibi, öneri olmadan doğrudan yeni bir sürüm de kaydedebilir; hedefin oturumları bunu bir sonraki turda alır.</td>
  </tr>
  <tr>
    <td><b>5 kodlama harness'ında canlı hook'lar</b></td>
    <td><b>Claude Code</b>, <b>OpenAI Codex</b>, <b>Antigravity</b>, <b>Cursor</b> ve <b>Gemini CLI</b> (ayrıca OpenCode) bağlantısı için bilgisayarınızı sıfır bağımlılıklı <code>align</code> CLI ile eşleştirin. Çevrimdışı hook'lar 300 ms sürenin altında çalışarak yerel token kullanımını ölçer, yetenek ve yaptırım durumunu dürüstçe raporlar ve bir sonraki istemde veya araç çağrısında yayınlanan hedef farklarını, replan/checkpoint/switch-goal isteklerini, durdurmaları ve fail-closed hedef duraklatmalarını (hold) iletir.</td>
  </tr>
  <tr>
    <td><b>Çok sağlayıcılı BYOK, Docker'sız sandbox ve çapraz OS onayı</b></td>
    <td>Doğrudan TLS üzerinden <b>Anthropic</b>, <b>OpenAI</b> veya <b>yerel / OpenAI uyumlu</b> BYOK uç noktalarıyla <code>align on</code> çalıştırın (istemler asla Align üzerinden vekil olarak geçmez). <b>Docker'sız</b> Tier 1 (<code>patch_worktree</code>) modunda anında başlayın veya ağsız Tier 2 mühürlü konteynere (<code>align sandbox setup</code>) yükseltin. Her hassas aktarım yerel olarak <b>macOS Touch ID</b> (Secure Enclave P-256) veya Linux/SSH <b>Ed25519 TTY yazılım anahtarı</b> ile onaylanır (tarayıcı oturumu <b>WebAuthn passkey</b> destekler), <code>align sent</code> içinde bayt bayt kaydedilir, <code>align sent --share-card</code> ile PR'a hazır Markdown kartları dışa aktarır, <code>align limit</code> ile harcamayı sınırlar ve <code>align undo</code> ile temizce geri alınır.</td>
  </tr>
  <tr>
    <td><b>Çok oyunculu Teammate Inbox ve <code>/app/h/&lt;token&gt;</code> devirleri</b></td>
    <td><code>align ask</code>, <code>/app/inbox</code> veya <code>align inbox</code> ile ekip arkadaşları arasında kod incelemeleri ve düzenleme istekleri gönderip alın. Çalışma alanınızda henüz bulunmayan ekip arkadaşlarınızla durgun veride sıfır baytlı <code>/app/h/&lt;token&gt;</code> devir davet bağlantıları paylaşın (iki taraf da onaylayana kadar tek bir kaynak baytı yüklenmez), tek seferlik onaylayın, repo/ekip arkadaşı izni kaydedin, reddedin veya gelen düzenlemeleri çalışma ağacınıza dokunmadan yeni bir taslak dalına (<code>align drafts</code>) aktarın.</td>
  </tr>
  <tr>
    <td><b>Ajan süresi dağılımı ve ekip bütçeleri</b></td>
    <td>Hedeflere sürümlenmiş ajan süresi hedef payları ekleyin, Spend ekranında son 7 günlük ve 6 haftalık gerçekleşenleri takip edin ve isteğe bağlı olarak yeni oturumları hedefini aşan hedeflerden uzaklaştırın (<a href="../ALLOCATION_EXPERIMENT.md">ayrıntılar</a>). Aylık UTC ekip bütçeleri, ek ödenekler, CSV dışa aktarımları ve engelleyici olmayan %80 / %100 bildirimleri ayarlayın.</td>
  </tr>
  <tr>
    <td><b>Salt okunur OAuth MCP</b></td>
    <td>Bağlı kullanıcı adına hedefleri, sınırları, teklifleri, karar kayıtlarını, yönergeleri, ekip isteklerini ve özetleri okumak için yapay zeka uygulamalarını OAuth üzerinden <code>/api/mcp</code> uç noktasına bağlayın. Hiçbir MCP aracı hedef oluşturamaz, düzenleyemez veya onaylayamaz; isteğe bağlı <code>changes:evidence</code> etiketli kanıt bağlantıları ekler (<a href="../MCP.md">kurulum</a>).</td>
  </tr>
  <tr>
    <td><b>Yerel öncelikli yapı ve yerleşik güven sayfaları</b></td>
    <td>Tek bir SQLite dosyası ile, harici hesap veya veritabanı olmadan yerel olarak <code>127.0.0.1:3100</code> üzerinde çalışır (Teammate Inbox varsayılan olarak etkindir) veya barındırılan modda (<code>HOSTED=1</code>) Turnstile, passkey'ler, Google/GitHub OAuth, e-posta kodları, otomatik veri saklama ve <code>docs/trust/</code> kaynağından oluşturulan canlı <code>/privacy</code> ile <code>/trust</code> sayfalarıyla self-host edilebilir.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Nasıl Çalışır

```mermaid
flowchart LR
    People["Ekip ve Onaylayıcılar (/app)"] --> Proposals["Sürümlenmiş Hedefler ve Teklifler"]
    People --> Inbox["Teammate Inbox (/app/inbox & /app/h/token)"]
    Proposals -- "Yayınla / duraklat / durdur" --> CLI["align CLI ve Hook'lar (Yerel SQLite)"]
    Proposals -- "Salt okunur OAuth" --> MCP["/api/mcp (MCP Sunucusu)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code, Codex, Antigravity, Cursor, Gemini CLI"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["BYOK İncelemeleri ve Docker'sız / Konteyner Sandbox"]
    MCP -. "Hedefler, sınırlar, özetler" .-> Agents
```

1. **Kararları web uygulamasında insanlar verir.** Hedefler değişmez sürümler, ölçütler, sınırlar ve hedef payları taşır. Onaylayıcılar tekliflere karar verir ve bunların çalışan oturumlara ne zaman yayınlanacağını seçer.
2. **Yerel hook'lar oturumları senkronize tutar.** Claude Code, Codex, Antigravity, Cursor ve Gemini CLI genelindeki çevrimdışı hook'lar yalnızca yerel dosyaları okur (asla ağa çıkmaz), 300 ms içinde sonlanır ve arka planda tek geçişli kısa bir `align sync` tetikler. Durdurmalar ve hedef duraklatmaları, bir eşitleme onları bilgisayara getirdiği andan itibaren engeller (fail-closed); hemen öncesindeki araç çağrısı yine çalışır.
3. **Hassas yerel işlemler kapı arkasında kalır.** Doğrudan BYOK incelemeleri (Anthropic, OpenAI veya yerel uç noktalar), Docker'sız veya mühürlü konteyner sandbox düzenlemeleri ve `/app/h/<token>` ekip arkadaşı devirleri insan onayı (macOS Touch ID veya Linux/SSH Ed25519 TTY; tarayıcı oturumu için WebAuthn passkey'ler) gerektirir, eksiksiz yerel makbuzlar kaydeder (`align sent --share-card`) ve temiz biçimde geri alınır.

---

<a id="quick-start"></a>
## Hızlı Başlangıç

**Node.js 24 veya üzeri** ve git gerektirir. Her şey bilgisayarınızda çalışır ve harici hesap gerekmez. İlk çalıştırma paketleri indirir ve birkaç dakika sürer. Kurulum betiği yayımlanan son sürümü alır ve commit kimliğiyle doğrular; yeniden çalıştırmak onu günceller.

```sh
# macOS veya Linux: align CLI ve yerel web uygulaması, ~/.align-app içinde
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Ya da macOS'te: Homebrew'dan CLI, ardından yalnızca web uygulaması
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

```sh
# 1. Yerel web uygulamasını başlatın (127.0.0.1:3100 adresine bağlanır, data/ altında tek SQLite dosyası)
cd ~/.align-app
npm run quickstart    # bağımlılıkları kurar, Align'ı başlatır ve ön doldurulmuş giriş bağlantısını açar
# veya manuel olarak: npm ci && npm run dev
```

İlk başlatmada Align `/` adresinde etkileşimli herkese açık önizlemeyi sunar (giriş gerekmez), bir **Local owner** hesabı (`owner@align.localhost`) oluşturur ve terminalinize tek kullanımlık bir giriş bağlantısı yazdırır (aynı zamanda `data/v2/sign-in.txt` dosyasına kaydedilir). Bir çalışma alanı oluşturmak veya yerleşik **Northstar** örnek çalışma alanını incelemek için bu bağlantıyı açın.

```sh
# 2. Başka bir terminalde align CLI'yi yerel sunucunuzla eşleştirin
align login --server http://127.0.0.1:3100   # kodu /app/device adresinde onaylayın
align install                                # algılanan harness'lar için hook'ları kurun (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)

# 3. Bir klasörün yeni oturumlarını bir hedefle paylaşın. O zamana kadar ajanınıza hiçbir şey ulaşmaz ve hiçbir oturum verisi gönderilmez
cd ~/your-project
align goals                                  # seçebileceğiniz hedefler
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # ne gönderileceğini gösterir
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # etkinleştirir
```

Şimdi o klasörde yeni bir Claude Code veya Codex oturumu başlatın: hedef, ölçütleri ve sınırlarıyla açılır. Codex'te önce `/hooks` ekranını açıp Align hook'larına güvenin.

```sh
# 4. İsteğe bağlı: model incelemeleri, sandbox düzenlemeleri, onay ve Teammate Inbox. Sağlayıcının API anahtarını sorar
align on --provider anthropic                # ya da openai (varsayılan), ya da --base-url ve --model ile openai-compatible
                                             # Linux'ta --allow-software-key ekleyin
align supervise up                           # bu incelemelerin ve gelen kutusunun kullandığı servis; açık bırakın
```

Tam adım adım kılavuz (passkey'ler, ekip arkadaşlarını davet etme, MCP kurulumu ve günlük kullanım) için [docs/user/getting-started.md](../user/getting-started.md) belgesine bakın. Ortam değişkenleri, veri saklama, ekip bütçeleri, testler ve self-hosting (`HOSTED=1`) için [docs/OPERATIONS.md](../OPERATIONS.md) belgesine bakın.

---

## Bir bakışta CLI

Yerel koordinasyon, gizlilik, bütçeler ve ekip arkadaşı iş akışları için üst düzey komutlar (daha alt düzey komutlar için `align advanced` çalıştırın; `align v3 <subcommand>` ön eki uyumluluk takma adı olarak kullanılabilir kalmaya devam eder):

| Komut | Ne yapar |
| --- | --- |
| `align status` | Eşleştirilmiş çalışma alanları, etkin hook'lar, incelemeler, Teammate Inbox ve yerel servis genelinde birleşik salt okunur özet (`--json` destekli) |
| `align doctor` | Yerel durum depolarını, harness hook yoklamalarını, onay anahtarı durumunu ve isteğe bağlı çevrimiçi bağlantıyı doğrular (`--fix`, `--online`) |
| `align on` | Çapraz OS onayını (macOS Touch ID veya Linux/SSH Ed25519 TTY), BYOK sağlayıcısını (Anthropic / OpenAI / yerel), Docker'sız veya mühürlü konteyner sandbox'ı ve Teammate Inbox'ı yapılandırır |
| `align ask <email> --files <path> "<summary>"` | Bir ekip arkadaşına maskelenmiş inceleme veya `--change` isteği gönderir ya da durgun veride sıfır baytlı `/app/h/<token>` devir davet bağlantısı üretir |
| `align sent` | Bilgisayarınızdan dışarı gönderilen incelemeleri, düzenlemeleri ve ekip arkadaşı isteklerini listeler (`align sent --show <sha256>` tam baytları yazdırır; `align sent --share-card` kod içermeyen PR güvenlik makbuzu Markdown kartı üretir). Paylaşılan oturumların verileri bu listede yoktur: hangilerinin paylaşıldığını `align sessions` gösterir |
| `align undo` | Mevcut depoda uygulanan en son sandbox düzenlemesini geri alır |
| `align inbox` | Gelen ve giden ekip arkadaşı kod incelemelerini ve düzenleme isteklerini görüntüler (`/app/inbox` ile aynıdır) |
| `align approve <id>` | Bir ekip arkadaşı isteğini onaylar (ayrıca bkz. `align decline`, `align withdraw`) |
| `align drafts <person> on` | Bir ekip arkadaşının gelen düzenleme isteklerini çalışma dosyalarınıza dokunmadan yeni bir taslak dalına indirir |
| `align permissions` | Bir depo veya ekip arkadaşı için kayıtlı izinleri listeler veya iptal eder |
| `align limit <dollars>` | Günlük harcama limitinizi USD cinsinden ayarlar |
| `align budget` | Klasörünüzün UTC aylık ekip bütçesini inceler (`align budget request` onay için istek oluşturur) |
| `align data-sharing` | Makinenizden hangi meta verilerin, `--signals` verilerinin, türetilmiş bulguların veya alıntıların çıkabileceğini inceleyip kontrol eder |

Eksiksiz CLI referansı, satır içi `::align` oturum komutları ve isteğe bağlı yerel denetim (`align supervise`) için [packages/align-agent/README.md](../../packages/align-agent/README.md) dosyasına bakın.

---

## Abartı değil, güven için tasarlandı

**Varsayılan olarak oturum gizliliği.** Sağlayıcı trafiği asla Align üzerinden geçmez. Oturumlar, siz açıkça paylaşana kadar (`align share` veya `::align share`) makinenizde gizli kalır. Paylaşım varsayılan olarak yalnızca meta verileri gönderir; depoya göreli yollar ve etiketler için `--signals` gerekir, türetilmiş sınır bulguları varsayılan olarak kapalıdır (ve barındırılan modda yalnızca yerel kalır), bilinçli alıntılar ise ayrı bir katılım (opt-in) ile pasaj, hedef kitle, amaç ve son kullanma süresinin açık onayını gerektirir. Transkript içeriği özgün dosyalarında kalır.

**Align henüz neleri yapmaz:**

- **Kanıtları veya sonuçları doğrulamaz.** Kanıt bağlantıları bunları kimin eklediğine göre etiketlenir (`self-reported` veya `agent-reported`) ve hiçbir zaman kontrol edilmez. Align hedef okumalarını ve teslimat makbuzlarını kaydeder; ajanın çalışmasının hedefi karşılayıp karşılamadığını ölçmez.
- **Hedef güncellemeleri ve duraklatmalar yalnızca `align` CLI üzerinden bağlı oturumlara ulaşır ve her harness için dürüst sınırlar taşır.** Güncellemeler, istekler, durdurmalar ve duraklatmalar CLI hook'ları çalıştıran Claude Code, Codex, Antigravity, Cursor ve Gemini CLI oturumlarına ulaşır (Codex barındırılan `WebSearch` aracının `PreToolUse` kancasını atlaması ve Cursor token kullanımının yerel olarak ölçülmemiş işaretlenmesi gibi bilinen sınırlamalar arayüzde açıkça gösterilir). Yalnızca MCP üzerinden bağlı bir yapay zeka uygulaması hedefleri okuyabilir, ancak Align tarafından durdurulamaz.
- **Bir MCP uygulamasının hangi hedef sürümüne göre hareket ettiğini bilmez.** Home ve Apps ekranları bir uygulamanın en son ne zaman bağlandığını ve hedefleri en son ne zaman okuduğunu gösterir, bunları nasıl kullandığını değil.
- **Hedef karar kayıtları kriptografik olarak imzalanmaz.** Çalışma alanı karar kayıtları harici imza olmadan Align veritabanında tutulur (aktarımlar ve Teammate Inbox onayları için kullanılan yerel macOS Touch ID donanım ve Linux/SSH Ed25519 yazılım anahtarı onay imzalarından ve tarayıcı oturumu için kullanılan WebAuthn passkey'lerden ayrıdır; arayüzde veya makbuzlarda asla karıştırılmaz).
- **Henüz hiçbir dış ekip bağımsız bir değerlendirme tamamlamamıştır.** Align, Aşama A dış pilot ekipleri için hazırlanmaktadır (bkz. [docs/HOSTING.md](../HOSTING.md) ve [docs/roadmap/active-work.md](../roadmap/active-work.md)).

---

## Belgeler ve Mimari

| Konu | Kaynak |
| --- | --- |
| Başlangıç rehberi ve günlük iş akışı | [Getting Started](../user/getting-started.md) · [Project Guide](../README.md) |
| CLI, hook'lar, sandbox ve denetim | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [Wire Contract](../v2/WIRE.md) |
| Yapılandırma, bütçeler, yönetim ve testler | [Operations & Configuration](../OPERATIONS.md) |
| Self-hosting ve Docker / Fly.io dağıtımı | [Hosting Guide](../HOSTING.md) · [Retention Schedule](../RETENTION.md) |
| OAuth MCP üzerinden yapay zeka uygulamaları bağlama | [MCP Setup](../MCP.md) |
| Davranışsal spesifikasyonlar | [`specs/align/spec.md`](../../specs/align/spec.md) · [Allocation Experiment](../ALLOCATION_EXPERIMENT.md) |
| Güvenlik, gizlilik ve güvenlik açığı bildirimleri | [Security Overview](../trust/security-overview.md) · [Privacy Policy](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| Katkıda bulunma ve çeviriler | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [Code of Conduct](../../CODE_OF_CONDUCT.md) |

---

## Topluluk ve Katkı

Align kodlama ajanlarınızı yolda tutmanıza yardımcı oluyorsa depoya yıldız verin, hata veya iş akışı pürüzleri için bir [issue](https://github.com/liminalworksinc/align/issues) açın ya da bir [pull request](https://github.com/liminalworksinc/align/pulls) gönderin. Kod, belge ve `docs/i18n/` içindeki README çevirilerine katkılarınız memnuniyetle karşılanır; başlamak için [CONTRIBUTING.md](../../CONTRIBUTING.md) ve sorumlu güvenlik bildirimi için [SECURITY.md](../../SECURITY.md) belgelerine göz atın.

<p align="center">
  <a href="../../LICENSE">MIT Lisansı</a> altında yayımlanmıştır.<br>
  Liminal ekibinden <strong>Sean Nejad</strong> ve <strong>Shruti Rajagopal Nejad</strong> tarafından geliştirildi.
</p>
