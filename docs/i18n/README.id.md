<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Jaga setiap coding agent tetap di rencana yang disetujui" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Jaga setiap coding agent tetap di rencana yang disetujui.</strong><br>
  Periksa pekerjaan agen, koordinasikan dengan tujuan yang disetujui, dan aktifkan kontrol berotorisasi manusia hanya saat diperlukan.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Status CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Bintang GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Claude Code, Codex, Antigravity, Cursor, Gemini CLI, OpenCode"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protokol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID dan Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <b>Bahasa Indonesia</b></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">Mulai dengan alur kerja Anda</a> · <a href="#see-it-in-action">Lihat Langsung</a> · <a href="#quick-start">Mulai Cepat</a> · <a href="#how-it-works">Cara Kerja</a> · <a href="#why-align">Mengapa Align</a> · <a href="../../packages/align-agent/README.md">CLI &amp; Perintah</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Operasi &amp; Self-Hosting</a> · <a href="../../SECURITY.md">Keamanan &amp; Kepercayaan</a>
</p>

---

<a id="start-with-your-workflow"></a>
## Mulai dengan alur kerja Anda

Sudah memiliki agen, aturan, memori, atau harness sendiri? Anda tidak perlu menggantinya. Mulai dengan data sintetis dan periksa bukti tambahan yang diberikan Align.

- Amati: ringkasan eksekusi lokal, riwayat alat, perubahan instruksi, konflik, dan estimasi pengeluaran sesuai cakupan adaptor. [Evaluasi harness yang ada](../user/evaluate-existing-harness.md).
- Koordinasikan: tujuan berversi, keputusan, peluncuran perubahan, tanda terima pengiriman, dan berbagi secara eksplisit. [Mulai Cepat](#quick-start).
- Kontrol (opsional): penahanan tujuan yang didukung, steering, guardrail, tinjauan berotorisasi, dan edit sandbox. [CLI](../../packages/align-agent/README.md).

Halaman ini menjelaskan kode sumber. CLI yang diterbitkan dapat tertinggal dari main walaupun nomor versinya sama. Periksa commit rilis. README bahasa Inggris dan dokumentasi revisi tersebut adalah referensi lengkap. [Rilis CLI](https://github.com/liminalworksinc/align/releases) · [Referensi bahasa Inggris](../../README.md).

---

<a id="see-it-in-action"></a>
## Lihat langsung

**Halaman publik dan pratinjau interaktif lingkaran kendali Northstar (`/`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-landing-light.png">
    <img src="../assets/preview-landing-dark.png" alt="Halaman publik Align dan pratinjau interaktif lingkaran kendali Northstar" width="100%">
  </picture>
</p>

**Teammate Inbox multipemain (`/app/inbox`) dengan navigasi workspace 4 item untuk siklus harian:**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/preview-inbox-light.png">
    <img src="../assets/preview-inbox-dark.png" alt="Align Teammate Inbox dan navigasi workspace 4 item untuk siklus harian" width="100%">
  </picture>
</p>

---

<a id="why-align"></a>
## Mengapa Align?

Agen menghasilkan pekerjaan saat rencana berubah. Align menghubungkan keputusan manusia, eksekusi yang teramati, dan bukti. Tanda terima pengiriman bukan bukti kepatuhan terhadap rencana.

---

## Kemampuan dalam kode sumber ini

- Adaptor Claude Code, Codex, Antigravity, Cursor, Gemini CLI, dan OpenCode; peristiwa, metering, dan kontrol yang didukung berbeda. Hook yang gagal atau dilewati dapat membatasi cakupan. [Harness facts](../../packages/align-agent/HARNESS_FACTS.md).
- Tujuan dan proposal: anggota yang berwenang mengusulkan perubahan, pemberi persetujuan memutuskan; menyetujui tidak sama dengan meluncurkan. OAuth MCP membaca tujuan yang diizinkan dan dapat menambahkan tautan bukti dengan opt-in. Tidak dapat menyetujui tujuan atau menghentikan klien yang hanya terhubung melalui MCP. [MCP](../MCP.md).
- Supervisi lokal: ringkasan, log eksekusi, asal instruksi, dan sinyal perhatian dari ledger lokal. Tidak benar-benar hanya-baca; beberapa alat mengubah penugasan proyek. Steering, guardrail, wake, proxy, dan OTLP bersifat opsional. [Evaluasi harness yang ada](../user/evaluate-existing-harness.md).
- Tinjauan BYOK opsional, edit patch worktree tanpa Docker, atau eksekusi kontainer yang diaktifkan secara eksplisit. Transfer yang didukung membutuhkan persetujuan atau izin tersimpan yang berlaku. Touch ID memakai Secure Enclave; kunci perangkat lunak Linux/SSH memerlukan opt-in eksplisit pada kode saat ini. WebAuthn untuk masuk ke browser. [CLI](../../packages/align-agent/README.md).
- Teammate Inbox dan tautan handoff: undangan saja tidak mengunggah konten sumber; penerima, ringkasan yang disunting, dan metadata dikirim ke server workspace. Tampilan pengeluaran memberi estimasi dan anggaran dengan cakupan yang bervariasi. [Operations](../OPERATIONS.md).

---

<a id="how-it-works"></a>
## Cara Kerja

Manusia menetapkan, menyetujui, dan meluncurkan perubahan rencana. Hook yang didukung membaca keadaan lokal dan dapat melakukan sinkronisasi di latar belakang. Kontrol aktif diaktifkan terpisah; tanda terima tidak membuktikan hasil.

[Kemampuan dan batasan lengkap](../../README.md#how-it-works)

---

<a id="quick-start"></a>
## Mulai Cepat

Memerlukan Node.js 24 atau lebih baru. Pilih satu jalur; instalasi dependensi dan build memerlukan waktu.

### A. Aplikasi web lokal dan CLI dari kode sumber (macOS / Linux)

Tinjau skrip dan pratinjau perubahan sebelum menjalankannya. Instalasi lengkap secara bawaan mengkloning repo ke ~/.align-app dan membangun CLI. Pilih commit yang telah ditinjau agar evaluasi dapat diulang.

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

Aplikasi secara bawaan berjalan di 127.0.0.1:3100. Buka tautan masuk sekali pakai dan coba workspace contoh Northstar sebelum menghubungkan agen nyata. Jaga kerahasiaan kode.

### B. CLI saja (server yang ada atau supervisi lokal)

Pilih salah satu dari dua metode. Homebrew (macOS):

```sh
brew install liminalworksinc/tap/align
```

Atau gunakan skrip A yang telah ditinjau (macOS / Linux) dengan checksum rilis yang dipatok:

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

Metode ini tidak membuat aplikasi web atau checkout-nya. Periksa revisi rilis; doctor mungkin melaporkan pengaturan opsional yang belum ada.

### Hubungkan harness jika diperlukan

Untuk server lokal A, tentukan alamatnya secara eksplisit. Tanpa alamat, login dapat memilih server hosted atau yang tersimpan. Tinjau perubahan hook sebelum memasang adaptor yang dipilih. Mulai pada akun terisolasi.

```sh
align login --server http://127.0.0.1:3100
align install --claude --dry-run
align install --claude
```

Observasi lokal pertama tidak memerlukan pairing workspace atau align on. Ikuti panduan evaluasi tanpa registrasi MCP dan kontrol aktif. Aktifkan BYOK dan kontrol lainnya setelah meninjau aliran data. [Evaluasi harness yang ada](../user/evaluate-existing-harness.md).

---

## Ringkasan CLI

Perintah pilihan; referensi CLI memuat semua opsi.

```sh
align status
align doctor
align supervise brief --window 7d
align supervise retention status
align data-sharing
align sent
align install --claude --no-mcp --dry-run
```

[CLI](../../packages/align-agent/README.md) · [Evaluasi harness yang ada](../user/evaluate-existing-harness.md)

---

## Dibangun untuk kepercayaan, bukan sensasi

Berbagi ke workspace secara bawaan mengirim metadata; sinyal, temuan, dan kutipan tambahan membutuhkan opt-in terkait. Supervisi lokal dapat menyimpan prompt, argumen alat, dan hasil dalam ledger lokal terpisah (~/.align-local). Peristiwa mentah memiliki retensi bawaan 7/14/30 hari; rollup dan catatan tertentu disimpan lebih lama. Uninstall tidak menghapus ledger atau transkrip asli.

Koneksi penyedia, proxy lokal/OTLP opsional, dan model keputusan memiliki aliran terpisah. Tinjau tujuan dan pengaturan; jangan asumsikan tidak ada trafik jaringan.

Align tidak memverifikasi tautan bukti atau hasil secara independen, membuktikan penalaran arsitektur, atau otomatis mendiagnosis semua koreksi berulang. Catatan keputusan workspace tidak ditandatangani secara kriptografis. Klien MCP saja tidak dapat dihentikan. Audit riwayat dan rekomendasi umum masih eksperimental. Belum ada evaluasi eksternal independen yang selesai.

[Data dan pembersihan](../user/evaluate-existing-harness.md#data-and-cleanup) · [Keamanan dan retensi](../trust/security-overview.md) · [Retention](../RETENTION.md)

---

## Dokumentasi & Arsitektur

| Topik | Referensi |
| --- | --- |
| Panduan awal & alur kerja harian | [Getting Started](../user/getting-started.md) · [Project Guide](../README.md) |
| CLI, hook, sandbox & pengawasan | [`packages/align-agent/README.md`](../../packages/align-agent/README.md) · [Wire Contract](../v2/WIRE.md) |
| Konfigurasi, anggaran, admin & pengujian | [Operations & Configuration](../OPERATIONS.md) |
| Self-hosting & deploy Docker / Fly.io | [Hosting Guide](../HOSTING.md) · [Retention Schedule](../RETENTION.md) |
| Menghubungkan aplikasi AI via OAuth MCP | [MCP Setup](../MCP.md) |
| Spesifikasi perilaku | [`specs/align/spec.md`](../../specs/align/spec.md) · [Allocation Experiment](../ALLOCATION_EXPERIMENT.md) |
| Keamanan, privasi & laporan kerentanan | [Security Overview](../trust/security-overview.md) · [Privacy Policy](../trust/privacy-policy.md) · [SECURITY.md](../../SECURITY.md) |
| Kontribusi & terjemahan | [CONTRIBUTING.md](../../CONTRIBUTING.md) · [Code of Conduct](../../CODE_OF_CONDUCT.md) |

---

## Komunitas & Kontribusi

Jika Align membantu menjaga coding agent Anda tetap pada jalurnya, beri bintang pada repositori ini, buka [issue](https://github.com/liminalworksinc/align/issues) untuk melaporkan bug atau hambatan alur kerja, atau kirim [pull request](https://github.com/liminalworksinc/align/pulls). Kontribusi kode, dokumentasi, dan terjemahan README di `docs/i18n/` sangat diterima; lihat [CONTRIBUTING.md](../../CONTRIBUTING.md) untuk memulai dan [SECURITY.md](../../SECURITY.md) untuk pengungkapan kerentanan secara bertanggung jawab.

<p align="center">
  Dirilis di bawah <a href="../../LICENSE">Lisensi MIT</a>.<br>
  Dibangun oleh <strong>Sean Nejad</strong> dan <strong>Shruti Rajagopal Nejad</strong> di Liminal.
</p>
