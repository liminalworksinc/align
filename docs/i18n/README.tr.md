<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Her kodlama ajanını onaylanan planda tutun" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Her kodlama ajanını onaylanan planda tutun.</strong><br>
  Ajanların işini inceleyin, onaylanmış hedeflerle koordine edin ve insan onaylı kontrolleri yalnızca gerektiğinde etkinleştirin.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI durumu"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub yıldızları"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protokol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Yerel Öncelikli: SQLite + macOS Touch ID ve Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <b>Türkçe</b> · <a href="README.vi.md">Tiếng Việt</a> · <a href="README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">Mevcut iş akışınızla başlayın</a> · <a href="#see-it-in-action">Uygulamada Görün</a> · <a href="#quick-start">Hızlı Başlangıç</a> · <a href="#how-it-works">Nasıl Çalışır</a> · <a href="#why-align">Neden Align</a> · <a href="../../packages/align-agent/README.md">CLI ve Komutlar</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Operasyonlar ve Self-Hosting</a> · <a href="../../SECURITY.md">Güvenlik ve Güven</a>
</p>

---

<a id="start-with-your-workflow"></a>
## Mevcut iş akışınızla başlayın

Zaten ajanlarınız, kurallarınız, belleğiniz veya kendi harness'ınız var mı? Align'ı değerlendirmek için bunları değiştirmeniz gerekmez. Sentetik verilerle başlayın ve ek kanıtları inceleyin.

- Gözlem: adaptör kapsamına göre yerel yürütme özetleri, araç geçmişi, talimat değişiklikleri, çakışmalar ve harcama tahminleri. [Mevcut harness'ı değerlendirin](../user/evaluate-existing-harness.md).
- Koordinasyon: sürümlenmiş hedefler, kararlar, değişiklikleri başlatma, teslim kayıtları ve açık paylaşım. [Hızlı Başlangıç](#quick-start).
- Kontrol (isteğe bağlı): desteklenen hedef bekletmeleri, steering, guardrail, yetkilendirilmiş incelemeler ve sandbox düzenlemeleri. [CLI](../../packages/align-agent/README.md).

Bu sayfa kaynak kodu anlatır. Yayımlanmış CLI aynı sürüm numarasına rağmen main'in gerisinde olabilir. Sürümün commit'ini kontrol edin. İngilizce README ve ilgili revizyonun belgeleri tam başvuru kaynağıdır. [CLI sürümleri](https://github.com/liminalworksinc/align/releases) · [İngilizce başvuru kaynağı](../../README.md).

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

Planlar değişirken ajanlar çalışmaya devam eder. Align insan kararları, gözlenen yürütme ve kanıtlar arasındaki ilişkiyi gösterir. Teslim kaydı, plana uyulduğunu kanıtlamaz.

---

## Bu kaynak kodundaki yetenekler

- Claude Code, Codex, Antigravity, Cursor, Gemini CLI ve OpenCode adaptörleri bulunur. Olay, ölçüm ve kontrol kapsamı değişir. Hook hataları veya atlamaları kapsamı sınırlayabilir. [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- Hedefler ve öneriler: yetkili üyeler değişiklik önerir, onaylayıcılar karar verir; onay ve başlatma farklıdır. OAuth MCP yetkili hedefleri okur, opt-in ile kanıt bağlantıları ekleyebilir; hedef onaylayamaz veya yalnızca MCP ile bağlı istemcileri durduramaz. [MCP](../MCP.md).
- Yerel gözetim: özetler, yürütme kaydı, talimat kökeni ve dikkat sinyalleri. Kesinlikle salt okunur değildir; bazı araçlar proje atamalarını değiştirir. Steering, guardrail, wake, proxy ve OTLP isteğe bağlıdır. [Mevcut harness'ı değerlendirin](../user/evaluate-existing-harness.md).
- İsteğe bağlı BYOK incelemeleri, Docker'sız patch worktree düzenlemeleri veya açıkça etkinleştirilen konteyner çalıştırma. Desteklenen aktarımlar onay veya geçerli kayıtlı izin gerektirir. Touch ID Secure Enclave kullanır; güncel kaynakta Linux/SSH yazılım anahtarı açık opt-in gerektirir. WebAuthn tarayıcı oturumu içindir. [CLI](../../packages/align-agent/README.md).
- Teammate Inbox ve devir bağlantıları: davet tek başına kaynak içeriği yüklemez; alıcı, ayıklanmış özet ve metadata workspace sunucusuna gönderilir. Harcama tahminleri ve bütçelerde kapsam değişir. [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## Nasıl Çalışır

İnsanlar planı belirler, onaylar ve değişiklikleri başlatır. Desteklenen hook'lar yerel durumu okur, arka planda eşitleme yapabilir. Aktif kontroller ayrı etkinleştirilir; teslim kaydı sonuç kanıtı değildir.

[Tüm yetenekler ve sınırlar](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## Hızlı Başlangıç

Node.js 24 veya üzeri gerekir. Bir kurulum yolu seçin; bağımlılık kurulumu ve derleme zaman alabilir.

### A. Yerel web uygulaması ve kaynaktan derlenen CLI (macOS / Linux)

Çalıştırmadan önce betiği ve planlanan değişiklikleri inceleyin. Tam kurulum varsayılan olarak depoyu ~/.align-app dizinine klonlar ve CLI'ı derler. Tekrarlanabilir değerlendirme için incelenmiş commit kullanın.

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

Uygulama varsayılan olarak 127.0.0.1:3100 adresini dinler. Gerçek ajanları bağlamadan önce tek kullanımlık giriş bağlantısını açın ve Northstar örnek workspace'ini deneyin. Kodu gizli tutun.

### B. Yalnızca CLI (mevcut sunucu veya yerel gözetim)

İki yöntemden yalnızca birini seçin. Homebrew (macOS):

```sh
brew install liminalworksinc/tap/align
```

Veya A'daki incelenmiş betiği (macOS / Linux) sabitlenmiş sürüm sağlama toplamlarıyla kullanın:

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

Bu kurulumlar web uygulamasını veya checkout'unu oluşturmaz. Sürüm revizyonunu doğrulayın; doctor eksik isteğe bağlı ayarları gösterebilir.

### Gerektiğinde bir harness bağlayın

A'daki yerel sunucu adresini açıkça verin. Adres verilmezse login barındırılan veya kayıtlı sunucu seçebilir. Hook değişikliklerini önizleyin ve sadece seçilen adaptörü kurun. İzole test hesabıyla başlayın.

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

İlk yerel gözlem için workspace eşleştirme veya align on gerekmez. MCP kaydı ve aktif kontroller kapalıyken değerlendirme kılavuzunu izleyin. Veri akışlarını inceledikten sonra BYOK ve diğer kontrolleri etkinleştirin. [Mevcut harness'ı değerlendirin](../user/evaluate-existing-harness.md).

---

## Bir bakışta CLI

Seçilmiş komutlar; tüm seçenekler CLI başvuru belgesindedir.

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [Mevcut harness'ı değerlendirin](../user/evaluate-existing-harness.md)

---

## Abartı değil, güven için tasarlandı

Workspace paylaşımı varsayılan olarak metadata gönderir; ek sinyaller, bulgular ve alıntılar ilgili opt-in gerektirir. Yerel gözetim prompt'ları, araç argümanlarını ve sonuçları ayrı yerel defterde (~/.align-local) tutabilir. Ham olaylar varsayılan 7/14/30 gün saklanır; özetler ve seçili kayıtlar daha uzun tutulur. Kaldırma defteri veya orijinal transkriptleri silmez.

Sağlayıcı bağlantıları, isteğe bağlı yerel proxy/OTLP ve karar modelleri farklı veri yollarına sahiptir. Hedefleri ve ayarları inceleyin; ağ trafiği olmayacağını varsaymayın.

Align kanıt bağlantılarını veya sonuçları bağımsız olarak doğrulamaz, mimari muhakemeyi kanıtlamaz ve her tekrarlanan düzeltmeyi otomatik teşhis etmez. Workspace karar kayıtları kriptografik olarak imzalanmaz. Yalnızca MCP istemcileri durdurulamaz. Geçmiş çalıştırma denetimi ve genel öneriler deneyseldir. Bağımsız dış değerlendirme henüz tamamlanmadı.

[Veriler ve temizleme](../user/evaluate-existing-harness.md#data-and-cleanup) · [Güvenlik ve saklama](../trust/security-overview.md) · [Retention](../RETENTION.md)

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
