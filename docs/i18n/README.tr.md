<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Her kodlama ajanını onaylanan planda tutun" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Her kodlama ajanını onaylanan planda tutun.</strong><br>
  Sürümlenmiş ekip hedefleri, izole Codex incelemeleri, macOS Touch ID ile onaylanan geri alınabilir sandbox düzenlemeleri ve Claude Code ile Codex için çok oyunculu ekip arkadaşı gelen kutusu.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI durumu"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub yıldızları"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-Claude%20Code%20%26%20Codex-111827?style=flat-square" alt="Claude Code ve Codex ile uyumlu"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protokol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20macOS%20Touch%20ID-0F766E?style=flat-square" alt="Yerel Öncelikli: SQLite + macOS Touch ID"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <b>Türkçe</b> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Hızlı Başlangıç</a> · <a href="#how-it-works">Nasıl Çalışır</a> · <a href="#why-align">Neden Align</a> · <a href="../../packages/align-agent/README.md">CLI ve Komutlar</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Operasyonlar ve Self-Hosting</a> · <a href="../../SECURITY.md">Güvenlik ve Güven</a>
</p>

---

<a id="why-align"></a>
## Neden Align?

Kodlama ajanları hızlı hareket eder, planlar ise daha da hızlı değişir. Ortak bir kontrol katmanı olmadan oturumlar dünün spesifikasyonundan sapar, düzenlemeler inceleme olmadan uygulanır, token tüketimi fatura gelene kadar görünmez kalır ve ekip arkadaşları arasındaki ajan çalışmaları Slack'te diff yapıştırmaya dönüşür.

| Sorun | Align olmadan | Align ile |
| --- | --- | --- |
| **Ajan sapması** | Plan değişiklikleri Slack veya Notion'da kalırken çalışan oturumlar eski spesifikasyonu geliştirmeye devam eder. | Değişmez sürümlenmiş hedefler, açık onay grupları, her okumada teslimat makbuzları ve çalışan oturumlara canlı yeniden planlama, duraklatma (hold) veya durdurma yönergeleri. |
| **Kontrolsüz düzenlemeler ve incelemeler** | Tek seferlik kabuk komutları denetim kaydı veya geri alma olmadan çalışma ağacınızı değiştirir. | İzole Codex incelemeleri ve macOS Touch ID ile onaylanan konteyner sandbox düzenlemeleri; `align sent` içinde bayt bayt kaydedilir ve `align undo` ile geri alınabilir. |
| **Görünmeyen harcamalar** | Hangi hedeflerin token harcadığı veya ekibin aylık bütçeyi ne zaman aştığı görünmez. | Liste fiyatı üzerinden yerel transkript ölçümü, hedef bazlı ajan süresi hedef payları ve %80 / %100 bildirimli aylık ekip bütçeleri. |
| **Slack kopyala-yapıştır incelemeleri** | Ekip arkadaşları sohbet üzerinden yamalar paylaşır ve birbirlerinin çalışma dosyalarını ezer. | Tek seferlik onay, izin kaydetme veya gelen düzenlemeleri yeni bir taslak dalına (`align drafts`) aktarma sunan çok oyunculu **Teammate inbox** (`/app/inbox`). |

---

## Align bugün neler sunuyor

<table>
  <tr>
    <td><b>Sürümlenmiş hedefler ve teklifler</b></td>
    <td>Açık sahipleri, ölçütleri ve sınırları (<code>must</code>, <code>must not</code>, <code>out of scope</code>) olan şirket ve ekip hedefleri tanımlayın. Herkes <b>Goal proposals</b> (<code>/w/&lt;ws&gt;/requests</code>) üzerinden değişiklik önerebilir, kararı yalnızca onay grubu verir (diğer herkes için HTTP 403) ve <b>onaylamak yayınlamak değildir</b>: bir onaylayıcı güncellemeyi yayınlayana kadar bağlı oturumlar mevcut sürümde kalır.</td>
  </tr>
  <tr>
    <td><b>Canlı Claude Code ve Codex hook'ları</b></td>
    <td>Sıfır bağımlılıklı <code>align</code> CLI ile bilgisayarınızı eşleştirin, seçtiğiniz oturumları bir hedefle paylaşın, token kullanımını yerel olarak ölçün ve bir sonraki istemde veya araç çağrısında yayınlanan hedef farklarını, replan/checkpoint/switch-goal isteklerini, durdurmaları ve fail-closed hedef duraklatmalarını (hold) iletin.</td>
  </tr>
  <tr>
    <td><b>İzole Codex incelemeleri ve Touch ID düzenlemeleri</b></td>
    <td>Doğrudan kodlama uygulamanızdan izole Codex kod incelemelerini ve konteyner sandbox düzenlemelerini etkinleştirmek için macOS üzerinde <code>align on</code> çalıştırın. Kayıtlı bir izin kapsamı dışında her aktarım için macOS Touch ID (veya Mac parolası) gerekir; aktarımlar <code>align sent</code> ile kaydedilir, <code>align limit</code> ile sınırlandırılır ve <code>align undo</code> ile geri alınır.</td>
  </tr>
  <tr>
    <td><b>Çok Oyunculu Teammate Inbox</b></td>
    <td><code>/app/inbox</code> üzerinden veya <code>align inbox</code> ile çalışma alanındaki ekip arkadaşlarıyla kod incelemeleri ve düzenleme istekleri gönderip alın. Tek seferlik onaylayın, repo/ekip arkadaşı izni kaydedin, reddedin veya gelen düzenlemeleri çalışma ağacınıza dokunmadan yeni bir taslak dalına kaydedin.</td>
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
    <td>Tek bir SQLite dosyası ve sıfır harici bağımlılıkla yerel olarak <code>127.0.0.1:3100</code> üzerinde çalışır veya barındırılan modda (<code>HOSTED=1</code>) passkey'ler, Google/GitHub OAuth, e-posta kodları, otomatik veri saklama ve <code>docs/trust/</code> kaynağından oluşturulan canlı <code>/privacy</code> ile <code>/trust</code> sayfalarıyla self-host edilebilir.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Nasıl Çalışır

```mermaid
flowchart LR
    People["Ekip ve Onaylayıcılar (/app)"] --> Proposals["Sürümlenmiş Hedefler ve Teklifler"]
    People --> Inbox["Teammate Inbox (/app/inbox)"]
    Proposals -- "Yayınla / duraklat / durdur" --> CLI["align CLI ve Hook'lar (Yerel SQLite)"]
    Proposals -- "Salt okunur OAuth" --> MCP["/api/mcp (MCP Sunucusu)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code ve Codex Oturumları"]
    CLI -- "macOS Touch ID" --> Sandbox["İzole Codex İncelemesi ve Geri Alınabilir Sandbox"]
    MCP -. "Hedefler, sınırlar, özetler" .-> Agents
```

1. **Kararları web uygulamasında insanlar verir.** Hedefler değişmez sürümler, ölçütler, sınırlar ve hedef payları taşır. Onaylayıcılar tekliflere karar verir ve bunların çalışan oturumlara ne zaman yayınlanacağını seçer.
2. **Yerel hook'lar oturumları senkronize tutar.** Hook'lar yalnızca yerel dosyaları okur (asla ağa çıkmaz), 300 ms içinde sonlanır ve arka planda tek geçişli kısa bir `align sync` tetikler. Durdurma kilitleri ve hedef duraklatmaları anında fail-closed olarak devreye girer.
3. **Hassas yerel işlemler kapı arkasında kalır.** İzole Codex incelemeleri, sandbox düzenlemeleri ve ekip arkadaşı istekleri macOS Touch ID ile onaylanır, izole konteynerlerde çalışır, eksiksiz yerel makbuzlar tutar ve temiz biçimde geri alınır.

---

<a id="quick-start"></a>
## Hızlı Başlangıç

**Node.js 24 veya üzeri** gerektirir. `align` CLI'yi tek satırda kurun, ardından hiçbir harici hesap olmadan Align'ı 30 saniyede yerel olarak başlatın:

```sh
# Tek satırda hızlı CLI kurulumu (macOS / Linux, Node.js 24+)
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 1. Yerel web uygulamasını başlatın (127.0.0.1:3100 adresine bağlanır, data/ altında tek SQLite dosyası)
npm ci
npm run dev        # veya: npm run build && npm start
```

İlk başlatmada Align bir **Local owner** hesabı (`owner@align.localhost`) oluşturur ve terminalinize tek kullanımlık bir giriş bağlantısı yazdırır (aynı zamanda `data/v2/sign-in.txt` dosyasına kaydedilir). Bir çalışma alanı oluşturmak veya yerleşik **Northstar** örnek çalışma alanını incelemek için bu bağlantıyı açın.

```sh
# 2. align CLI'yi yerel sunucunuzla eşleştirin
align login --server http://127.0.0.1:3100   # kodu /app/device adresinde onaylayın
align install                                # Claude Code ve Codex hook'larını kurun

# 3. İsteğe bağlı (macOS): Touch ID onayını, izole sandbox'ı ve Teammate Inbox'ı açın
align on
```

Tam adım adım kılavuz (passkey'ler, ekip arkadaşlarını davet etme, MCP kurulumu ve günlük kullanım) için [docs/user/getting-started.md](../user/getting-started.md) belgesine bakın. Ortam değişkenleri, veri saklama, ekip bütçeleri, testler ve self-hosting (`HOSTED=1`) için [docs/OPERATIONS.md](../OPERATIONS.md) belgesine bakın.

---

## Bir bakışta CLI

Yerel koordinasyon, gizlilik, bütçeler ve ekip arkadaşı iş akışları için üst düzey komutlar (`align v3 <subcommand>` ön eki uyumluluk takma adı olarak kullanılabilir kalmaya devam eder):

| Komut | Ne yapar |
| --- | --- |
| `align on` | macOS Touch ID onayını (`/app/approval-key`), sağlayıcı anahtarını, izole sandbox imajını ve Teammate Inbox'ı yapılandırır |
| `align sent` | Bilgisayarınızdan dışarı gönderilen her yükü listeler (`align sent --show <sha256>` tam baytları yazdırır) |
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
- **Hedef güncellemeleri ve duraklatmalar yalnızca `align` CLI üzerinden bağlı oturumlara ulaşır.** Güncellemeler, istekler, durdurmalar ve duraklatmalar CLI hook'ları çalıştıran Claude Code ve Codex oturumlarına ulaşır. Yalnızca MCP üzerinden bağlı bir yapay zeka uygulaması hedefleri okuyabilir, ancak Align tarafından durdurulamaz.
- **Bir MCP uygulamasının hangi hedef sürümüne göre hareket ettiğini bilmez.** Home ve Apps ekranları bir uygulamanın en son ne zaman bağlandığını ve hedefleri en son ne zaman okuduğunu gösterir, bunları nasıl kullandığını değil.
- **Hedef karar kayıtları kriptografik olarak imzalanmaz.** Çalışma alanı karar kayıtları harici imza olmadan Align veritabanında tutulur (yerel aktarımlar ve teammate inbox onayları için kullanılan macOS Touch ID onay imzalarından ayrıdır).
- **Henüz hiçbir dış ekip bağımsız bir değerlendirme tamamlamamıştır.** Align, henüz dış ekipler için devreye alınmamış aktif bir prototiptir.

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
  <a href="https://star-history.com/#liminalworksinc/align&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date&theme=dark">
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date">
      <img alt="Align Yıldız Geçmişi Grafiği" src="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date" width="600">
    </picture>
  </a>
</p>

<p align="center">
  <a href="../../LICENSE">MIT Lisansı</a> altında yayımlanmıştır.<br>
  Liminal ekibinden <strong>Sean Nejad</strong> ve <strong>Shruti Rajagopal Nejad</strong> tarafından geliştirildi.
</p>
