<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Her kodlama ajanını onaylanan planda tutun" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Her kodlama ajanını onaylanan planda tutun.</strong><br>
  Planı bir kez değiştirin. Align onu ekibinizin paylaştığı Claude Code, Codex, Cursor, Gemini CLI ve Antigravity oturumlarına ulaştırır ve bir ajanı sonraki düzenlemesinden önce durdurabilir.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI durumu"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub yıldızları"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <b>Türkçe</b> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Hızlı Başlangıç</a> · <a href="#why-align">Neden Align</a> · <a href="#how-it-works">Nasıl Çalışır</a> · <a href="#what-align-does-not-do-yet">Sınırlar</a> · <a href="../user/getting-started.md">Belgeler</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="../assets/align-control-loop.gif" alt="Bir plan değişikliği onaylanır, çalışan bir Claude Code oturumuna yayınlanır ve ardından hedef duraklatılır; böylece ajanın sonraki düzenlemesi engellenir. Sonra bir ekip arkadaşının düzenlemesi taslak dala iner." width="100%">
</p>

<p align="center"><sub>Örnek verilerle etkileşimli önizleme: bir plan değişikliğini onaylayın, çalışan bir oturuma yayınlayın, ardından hedefi duraklatın. Ajanın sonraki düzenlemesi reddedilir.</sub></p>

<a id="try-it-on-your-own-sessions-first"></a>
## Önce kendi oturumlarınızda deneyin

`align audit`, bilgisayarınızda zaten bulunan Claude Code ve Codex günlüklerini okur ve hangi talimatları tekrarladığınızı gösterir. Hesap, sunucu veya API anahtarı gerekmez. Hiçbir şey göndermez ve hiçbir şey yazmaz.

```sh
# Homebrew ile macOS
brew install liminalworksinc/tap/align

# veya Node.js 24+ ile macOS / Linux
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

Beş uydurma oturumdan alınan çıktının bir bölümü:

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

Yazdıklarınızda örüntü arar; bu yüzden sayıları ölçüm olarak değil, bakmanız için bir ipucu olarak görün. [Denetim nasıl çalışır](../../packages/align-agent/README.md#local-audit-align-audit)

<a id="why-align"></a>
## Neden Align?

Siz bir ajana aynı şeyi tekrarlıyorsanız, ekip bunu bütün ajanlara tekrarlıyordur. Planlar Slack'te veya bir belgede değişir, zaten çalışan oturumlar ise eski planı uygulamaya devam eder.

| Align olmadan | Align ile |
| --- | --- |
| **Ajanlar plandan sapar.** Çalışan oturumlar dünkü tanıma göre çalışmayı sürdürür. | Hedeflerin sürümleri, sorumluları ve sınırları vardır. Bir onaylayıcı yeni sürümü yayınladığında, o hedef için paylaşılan oturumlar bunu bir sonraki istemde alır (Cursor'da bir sonraki araç çağrısından sonra). |
| **Bir ajanı durdurmak için önce terminalini bulmanız gerekir.** | Web uygulamasından bir hedefi duraklatın veya paylaşılan bir oturumu durdurun. Ajanın bilgisayarı eşitlendikten sonra yerel hook bir sonraki araç çağrısını engeller. |
| **Ajan düzenlemelerini izlemek ve geri almak zordur.** | Sandbox düzenlemeleri onayınızı gerektirir, tam olarak neyin gönderildiğini gösteren bir makbuz bırakır ve `align undo` ile geri alınır. |
| **Ekip arkadaşları sohbete diff yapıştırır.** | Bir ekip arkadaşının gelen kutusuna inceleme veya düzenleme isteği gönderin. Gelen düzenlemeler, çalışma dosyalarından ayrı bir taslak dala inebilir. |
| **Token harcaması ancak faturada görünür.** | Hedef bazında kullanımı liste fiyatıyla tahmini olarak görün ve %80 ile %100'de bildirim veren aylık ekip bütçeleri belirleyin. |

<a id="quick-start"></a>
## Hızlı Başlangıç

**Node.js 24 veya üzeri** ve git gerektirir. Her şey bilgisayarınızda çalışır ve harici hesap gerekmez. İlk çalıştırma paketleri indirir ve birkaç dakika sürer. Kurulum betiği yayımlanan son sürümü alır ve commit kimliğiyle doğrular; yeniden çalıştırmak onu günceller.

**1. CLI'ı ve web uygulamasını kurun.**

```sh
# macOS veya Linux: align CLI ve yerel web uygulaması, ~/.align-app içinde
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Ya da macOS'te: Homebrew'dan CLI, ardından yalnızca web uygulaması
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

CLI'ı [yukarıda](#try-it-on-your-own-sessions-first) zaten kurduysanız yalnızca `--app-only` içeren satırı çalıştırın: web uygulamasını ekler. curl ile kurulumdan sonra kabuğunuz `align` komutunu bulamazsa `~/.local/bin` dizinini `PATH` değişkeninize ekleyin.

**2. Web uygulamasını başlatın.**

```sh
cd ~/.align-app
npm run quickstart    # bağımlılıkları kurar, Align'ı başlatır ve ön doldurulmuş giriş bağlantısını açar
```

İlk başlatmada Align `/` adresinde etkileşimli herkese açık önizlemeyi sunar (giriş gerekmez), bir **Local owner** hesabı (`owner@align.localhost`) oluşturur ve terminalinize tek kullanımlık bir giriş bağlantısı yazdırır (aynı zamanda `data/v2/sign-in.txt` dosyasına kaydedilir). Bir çalışma alanı oluşturmak veya yerleşik **Northstar** örnek çalışma alanını incelemek için bu bağlantıyı açın. Uygulamayı çalışır durumda bırakın.

**3. İkinci bir terminalde kodlama ajanlarınızı bağlayın.**

```sh
align login --server http://127.0.0.1:3100   # kodu /app/device adresinde onaylayın
align install                                # algılanan harness'lar için hook'ları kurun (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)
```

**4. Bir klasörün yeni oturumlarını bir hedef için paylaşın.** Plan güncellemelerini, duraklatmaları ve durdurmaları yalnızca paylaşılan oturumlar alır. Buradaki adlar örnek çalışma alanındandır; kendi adlarınızı kullanın.

```sh
cd ~/your-project
align goals                                  # seçebileceğiniz hedefler
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # ne gönderileceğini gösterir
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # etkinleştirir
```

Şimdi o klasörde yeni bir Claude Code veya Codex oturumu başlatın: hedef, ölçütleri ve sınırlarıyla açılır. Codex'te önce `/hooks` ekranını açıp Align hook'larına güvenin. Yalnızca içinde bulunduğunuz oturumu paylaşmak için oturuma `::align share` yazın. `align unshare --dir` klasör kuralını kaldırır.

Bu bilgisayardaki tüm ajanları ve sizden ne beklediklerini görmek için `align open` çalıştırın (0.5.0'dan sonraki sürümlerde): komut tarayıcınızda **Mission Control** sayfasını açar ve çalışmıyorsa Align'ın arka plan hizmetini başlatır. Başlattıysa 5. adımdaki `align supervise up` komutunu atlayın.

**5. İsteğe bağlı: incelemeleri, sandbox düzenlemelerini ve ekip arkadaşı isteklerini açın.**

```sh
align on --provider anthropic                # ya da openai (varsayılan), ya da --base-url ve --model ile openai-compatible
                                             # Linux'ta --allow-software-key ekleyin
align supervise install
align supervise up                           # bu incelemelerin ve gelen kutusunun kullandığı servis; açık bırakın
```

Hizmeti Ctrl+C ile veya 0.5.0'dan sonraki sürümlerde herhangi bir terminalden `align supervise stop` ile durdurun.

Tam adım adım kılavuz (passkey'ler, ekip arkadaşlarını davet etme, MCP kurulumu ve günlük kullanım) için [docs/user/getting-started.md](../user/getting-started.md) belgesine bakın. Ortam değişkenleri, veri saklama, ekip bütçeleri, testler ve self-hosting (`HOSTED=1`) için [docs/OPERATIONS.md](../OPERATIONS.md) belgesine bakın.

<a id="how-it-works"></a>
## Nasıl Çalışır

```mermaid
flowchart LR
    Team["Ekibiniz"] -- "öner ve onayla" --> Goals["Sürümlenmiş hedefler"]
    Goals -- "yayınla, duraklat, durdur" --> CLI["align CLI ve hook'lar<br/>her bilgisayarda"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "salt okunur MCP" .-> Apps["Diğer yapay zeka uygulamaları"]
```

1. **Kararı insanlar verir.** Bir hedefte değişikliği herkes önerebilir. Yalnızca o hedefin onaylayıcıları kabul edebilir. **Onaylamak yayınlamak değildir:** bir onaylayıcı yeni sürümü yayınlayana kadar paylaşılan oturumlar mevcut sürümde kalır. Hedefin sorumlusu, teklif olmadan yeni bir sürümü doğrudan da kaydedebilir; oturumlar bunu bir sonraki turda alır.
2. **Teslimatı yerel hook'lar yapar.** Hook'lar yalnızca yerel dosyaları okur, ağa asla çıkmaz ve 300 ms süre sınırına sahiptir. Güncellemeleri arka planda kısa bir eşitleme getirir; paylaşılan bir oturumdaki istem en yeni planı en fazla 1,5 saniye bekler. Duraklatmalar ve durdurmalar kaldırılana kadar araç çağrılarını engeller. Bir eşitleme onları bilgisayara getirdikten sonra geçerli olurlar; bu yüzden hemen öncesindeki araç çağrısı yine çalışır.
3. **Bilgisayarınızdan çıkanı siz onaylarsınız.** İncelemeler, sandbox düzenlemeleri ve ekip arkadaşlarına giden istekler, macOS'ta Touch ID ile, Linux ve SSH'de yerel bir anahtarla onayınızı gerektirir. Güvendiğiniz kişiler ve depolar için izin kaydedebilirsiniz.

**İstemleriniz ve model trafiğiniz asla Align üzerinden geçmez.** Oturumlar siz paylaşana kadar gizli kalır ve paylaşım varsayılan olarak yalnızca meta veri gönderir. Web uygulamasının çatısı olan Next.js, kapatılmadıkça üreticisine kullanım raporları gönderir: 0.5.0'dan sonraki sürümler bunları kapatır, 0.5.0 ve öncesinde `NEXT_TELEMETRY_DISABLED=1` ayarlamanız gerekir. [Güvenlik özetine](../trust/security-overview.md) ve [gizlilik politikasına](../trust/privacy-policy.md) bakın.

<a id="what-align-does-not-do-yet"></a>
## Align'ın henüz yapmadıkları

- **Yapılan işi denetlemez.** Align hangi hedeflerin teslim edilip okunduğunu kaydeder, ajanın onları karşılayıp karşılamadığını kaydetmez. Kanıt bağlantılarında kimin eklediği yazar, ancak doğrulanmazlar.
- **Yalnızca `align` CLI ile paylaştığınız oturumları güncelleyebilir veya durdurabilir.** Sadece MCP ile bağlanan bir yapay zeka uygulaması hedefleri okuyabilir, ancak Align onu durduramaz ve hangi sürüme göre hareket ettiğini bilemez.
- **Kapsam ajana göre değişir.** Örneğin Codex'in barındırılan `WebSearch` aracı hook'u atlar. Cursor ekip arkadaşlarının isteklerini göstermez ve token kullanımı yerel olarak ölçülemez. [Her ajanın neyi desteklediğine](../../packages/align-agent/README.md#coding-apps) bakın.
- **Hedef sınırları ve engelleme kuralları bir güvenlik sınırı değildir.** Bir hedefin sınırları ajana bağlam olarak ulaşır ve hiçbir şeyi engellemez. Ekleyebileceğiniz yerel engelleme kuralları ajanın yazdığı komutu okur; sonrasında bir betiğin, takma adın veya başka bir programın ne yaptığını görmez. Push yapılmaması gereken bir dal için Git barındırıcınızın dal korumasını kullanın.
- **Hedef karar kayıtları kriptografik olarak imzalanmaz.** Align'ın veritabanında tutulurlar. Bu, aktarımları onaylamak için kullanılan yerel imzalardan ayrıdır.
- **Henüz hiçbir dış ekip bağımsız bir değerlendirme yapmadı.** [Yol haritasına](../roadmap/active-work.md) bakın.

## Bir bakışta CLI

<details>
<summary>Sık kullanılan komutlar</summary>

| Komut | Ne yapar |
| --- | --- |
| `align status` | Eşleştirilmiş çalışma alanları, etkin hook'lar, incelemeler, Teammate Inbox ve yerel servis genelinde birleşik salt okunur özet (`--json` destekli) |
| `align doctor` | Yerel durum depolarını, harness hook yoklamalarını, onay anahtarı durumunu ve isteğe bağlı çevrimiçi bağlantıyı doğrular (`--fix`, `--online`) |
| `align audit` | Bu makinedeki son kodlama oturumlarınızı okur; neleri tekrarladığınızı ve ajanı nerede düzeltmiş olabileceğinizi, denenecek bir değişiklikle birlikte yazdırır (`--last <n>`, `--days <n>`, `--show-text`, `--json`). `--since <date>`, yaptığınız bir değişikliğin öncesindeki ve sonrasındaki günleri karşılaştırır. Hiçbir şey gönderilmez veya yazılmaz |
| `align on` | Çapraz OS onayını (macOS Touch ID veya Linux/SSH Ed25519 TTY), BYOK sağlayıcısını (Anthropic / OpenAI / yerel), Docker'sız veya mühürlü konteyner sandbox'ı ve Teammate Inbox'ı yapılandırır |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | Bir ekip arkadaşı için devir bağlantısı oluşturur: varsayılan olarak inceleme, ya da `--change` veya `--message` (`--files` nelerin ekleneceğini seçer). Her birini önce Align penceresinde siz onaylarsınız |
| `align sent` | Bilgisayarınızdan dışarı gönderilen incelemeleri, düzenlemeleri ve ekip arkadaşı isteklerini listeler (`align sent --show <sha256>` tam baytları yazdırır; `align sent --share-card` kod içermeyen PR güvenlik makbuzu Markdown kartı üretir). Paylaşılan oturumların verileri bu listede yoktur: hangilerinin paylaşıldığını `align sessions` gösterir |
| `align undo` | Mevcut depoda uygulanan en son sandbox düzenlemesini geri alır |
| `align inbox` | Gelen ve giden ekip arkadaşı kod incelemelerini ve düzenleme isteklerini görüntüler (`/app/inbox` ile aynıdır) |
| `align approve [<id>]` | Bir ekip arkadaşı isteğini (`ho_...`) yanıtlar veya 0.5.0'dan sonraki sürümlerde, Linux'ta ya da SSH üzerinden bir kodlama uygulamasının beklediği onayı (`ap_...`) kendi terminalinizde imzalar; id verilmezse bekleyenleri listeler (ayrıca bkz. `align decline`, `align withdraw`) |
| `align drafts <person> on` | Bir ekip arkadaşının gelen düzenleme isteklerini çalışma dosyalarınıza dokunmadan yeni bir taslak dalına indirir |
| `align permissions` | Bir depo veya ekip arkadaşı için kayıtlı izinleri listeler veya iptal eder |
| `align limit <dollars>` | Günlük harcama limitinizi USD cinsinden ayarlar |
| `align budget` | Klasörünüzün UTC aylık ekip bütçesini inceler (`align budget request` onay için istek oluşturur) |
| `align data-sharing` | Makinenizden hangi meta verilerin, `--signals` verilerinin, türetilmiş bulguların veya alıntıların çıkabileceğini inceleyip kontrol eder |

</details>

Daha alt düzey komutlar için `align advanced` çalıştırın veya [tam CLI başvurusuna](../../packages/align-agent/README.md) bakın.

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

## Topluluk ve Katkı

Align kodlama ajanlarınızı yolda tutmanıza yardımcı oluyorsa depoya yıldız verin, hata veya iş akışı pürüzleri için bir [issue](https://github.com/liminalworksinc/align/issues) açın ya da bir [pull request](https://github.com/liminalworksinc/align/pulls) gönderin. Kod, belge ve `docs/i18n/` içindeki README çevirilerine katkılarınız memnuniyetle karşılanır; başlamak için [CONTRIBUTING.md](../../CONTRIBUTING.md) ve sorumlu güvenlik bildirimi için [SECURITY.md](../../SECURITY.md) belgelerine göz atın.

<p align="center">
  <a href="../../LICENSE">MIT Lisansı</a> altında yayımlanmıştır.<br>
  Liminal ekibinden <strong>Sean Nejad</strong> ve <strong>Shruti Rajagopal Nejad</strong> tarafından geliştirildi.
</p>
