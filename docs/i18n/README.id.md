<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Jaga setiap coding agent tetap di rencana yang disetujui" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Jaga setiap coding agent tetap di rencana yang disetujui.</strong><br>
  Ubah rencana sekali saja. Align mengirimkannya ke sesi Claude Code, Codex, Cursor, Gemini CLI, dan Antigravity yang dibagikan tim Anda, dan dapat menghentikan agent sebelum penyuntingan berikutnya.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Status CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Bintang GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <b>Bahasa Indonesia</b></sub>
</p>

<p align="center">
  <a href="#quick-start">Mulai Cepat</a> · <a href="#why-align">Mengapa Align</a> · <a href="#how-it-works">Cara Kerja</a> · <a href="#what-align-does-not-do-yet">Batasan</a> · <a href="../user/getting-started.md">Dokumentasi</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="../assets/align-control-loop.gif" alt="Perubahan rencana disetujui, diluncurkan ke sesi Claude Code yang sedang berjalan, lalu tujuannya ditahan sehingga penyuntingan agent berikutnya diblokir. Setelah itu, suntingan rekan tim masuk ke branch draf." width="100%">
</p>

<p align="center"><sub>Pratinjau interaktif dengan data contoh: setujui perubahan rencana, luncurkan ke sesi yang berjalan, lalu tahan tujuannya. Penyuntingan agent berikutnya ditolak.</sub></p>

<a id="try-it-on-your-own-sessions-first"></a>
## Coba dulu pada sesi Anda sendiri

`align audit` membaca log Claude Code dan Codex yang sudah ada di komputer Anda dan menunjukkan instruksi yang terus Anda ulangi. Perintah ini tidak memerlukan akun, server, atau kunci API. Perintah ini tidak mengirim dan tidak menulis apa pun.

```sh
# macOS dengan Homebrew
brew install liminalworksinc/tap/align

# atau macOS / Linux dengan Node.js 24+
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

Sebagian keluaran, dari lima sesi rekaan:

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

Perintah ini mencocokkan pola pada apa yang Anda ketik, jadi anggap jumlahnya sebagai petunjuk untuk memeriksa, bukan pengukuran. [Cara kerja audit](../../packages/align-agent/README.md#local-audit-align-audit)

<a id="why-align"></a>
## Mengapa Align?

Jika Anda mengulang hal yang sama kepada satu agent, sebuah tim mengulanginya kepada semua agent. Rencana berubah di Slack atau di dokumen, sementara sesi yang sudah berjalan tetap mengerjakan rencana lama.

| Tanpa Align | Dengan Align |
| --- | --- |
| **Agent melenceng.** Sesi yang berjalan tetap bekerja dengan spesifikasi kemarin. | Tujuan memiliki versi, penanggung jawab, dan batasan. Saat penyetuju meluncurkan versi baru, sesi yang dibagikan untuk tujuan itu menerimanya pada prompt berikutnya (di Cursor, setelah panggilan alat berikutnya). |
| **Untuk menghentikan agent, Anda harus menemukan terminalnya.** | Tahan tujuan atau hentikan sesi yang dibagikan dari aplikasi web. Setelah komputer agent tersinkron, hook lokal memblokir panggilan alat berikutnya. |
| **Suntingan agent sulit dilacak dan dibatalkan.** | Suntingan di sandbox memerlukan persetujuan Anda, meninggalkan tanda terima tentang apa persisnya yang dikirim, dan dapat dibatalkan dengan `align undo`. |
| **Rekan tim menempelkan diff di obrolan.** | Kirim permintaan tinjauan atau suntingan ke kotak masuk rekan tim. Suntingan yang masuk dapat ditempatkan di branch draf, terpisah dari berkas kerja mereka. |
| **Pengeluaran token baru terlihat di tagihan.** | Lihat pemakaian per tujuan, dengan perkiraan harga resmi, dan tetapkan anggaran tim bulanan dengan pemberitahuan pada 80% dan 100%. |

<a id="quick-start"></a>
## Mulai Cepat

Memerlukan **Node.js 24 atau lebih baru** dan git. Semuanya berjalan di komputer Anda dan tidak memerlukan akun eksternal. Saat pertama dijalankan, paket diunduh dan perlu beberapa menit. Penginstal mengambil versi rilis terbaru yang diverifikasi dengan id commit-nya; jalankan lagi untuk memperbaruinya.

**1. Pasang CLI dan aplikasi web.**

```sh
# macOS atau Linux: align CLI dan aplikasi web lokal, di ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Atau di macOS: CLI dari Homebrew, lalu aplikasi web saja
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

Jika Anda sudah memasang CLI [di atas](#try-it-on-your-own-sessions-first), jalankan hanya baris dengan `--app-only`: baris itu menambahkan aplikasi web. Jika shell tidak menemukan `align` setelah pemasangan dengan curl, tambahkan `~/.local/bin` ke `PATH` Anda.

**2. Jalankan aplikasi web.**

```sh
cd ~/.align-app
npm run quickstart    # memasang dependensi, menjalankan Align, dan membuka tautan masuk yang sudah terisi
```

Saat pertama kali dijalankan, Align menyajikan pratinjau publik interaktif di `/` (tanpa perlu login), membuat akun **Local owner** (`owner@align.localhost`), dan mencetak tautan masuk sekali pakai di terminal Anda (juga disimpan ke `data/v2/sign-in.txt`). Buka tautan tersebut untuk membuat workspace atau menjelajahi workspace contoh bawaan **Northstar**. Biarkan aplikasi tetap berjalan.

**3. Hubungkan coding agent Anda di terminal kedua.**

```sh
align login --server http://127.0.0.1:3100   # setujui kode di /app/device
align install                                # pasang hook untuk harness yang terdeteksi (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)
```

**4. Bagikan sesi baru di sebuah folder untuk suatu tujuan.** Hanya sesi yang dibagikan yang menerima pembaruan rencana, penahanan, dan penghentian. Nama di sini berasal dari workspace contoh; gunakan nama Anda sendiri.

```sh
cd ~/your-project
align goals                                  # tujuan yang dapat Anda pilih
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # menampilkan apa yang akan dikirim
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # mengaktifkannya
```

Sekarang mulai sesi Claude Code atau Codex baru di folder itu: sesi dibuka dengan tujuan, ukuran, dan batasannya. Di Codex, buka dahulu `/hooks` dan percayai hook Align. Untuk membagikan sesi yang sedang Anda buka saja, ketik `::align share` di dalamnya. `align unshare --dir` menghapus aturan folder.

Untuk melihat semua agent di komputer ini dan apa yang mereka butuhkan dari Anda, jalankan `align open` (pada versi setelah 0.5.0): perintah ini membuka **Mission Control** di browser Anda dan memulai layanan latar belakang Align jika belum berjalan. Jika perintah ini memulainya, lewati `align supervise up` di langkah 5.

**5. Opsional: aktifkan tinjauan, suntingan sandbox, dan permintaan rekan tim.**

```sh
align on --provider anthropic                # atau openai (bawaan), atau openai-compatible dengan --base-url dan --model
                                             # di Linux, tambahkan --allow-software-key
align supervise install
align supervise up                           # layanan untuk tinjauan dan inbox itu; biarkan berjalan
```

Hentikan layanan dengan Ctrl+C atau, pada versi setelah 0.5.0, dengan `align supervise stop` dari terminal mana pun.

Untuk panduan lengkap (passkey, mengundang rekan tim, pengaturan MCP, dan penggunaan harian), lihat [docs/user/getting-started.md](../user/getting-started.md). Untuk variabel lingkungan, retensi, anggaran tim, pengujian, dan self-hosting (`HOSTED=1`), lihat [docs/OPERATIONS.md](../OPERATIONS.md).

<a id="how-it-works"></a>
## Cara Kerja

```mermaid
flowchart LR
    Team["Tim Anda"] -- "usulkan dan setujui" --> Goals["Tujuan berversi"]
    Goals -- "luncurkan, tahan, hentikan" --> CLI["align CLI dan hook<br/>di setiap komputer"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "MCP hanya-baca" .-> Apps["Aplikasi AI lain"]
```

1. **Manusia yang memutuskan.** Siapa pun dapat mengusulkan perubahan pada tujuan. Hanya penyetujunya yang dapat menerima. **Menyetujui bukan berarti meluncurkan:** sesi yang dibagikan tetap pada versi saat ini sampai penyetuju meluncurkan versi baru. Penanggung jawab tujuan juga dapat langsung menyimpan versi baru tanpa proposal, dan sesinya menerimanya pada giliran berikutnya.
2. **Hook lokal yang mengirimkan.** Hook hanya membaca berkas lokal, tidak pernah mengakses jaringan, dan memiliki batas waktu 300 ms. Sinkronisasi singkat di latar belakang mengambil pembaruan, dan prompt dalam sesi yang dibagikan menunggu rencana terbaru paling lama 1,5 detik. Penahanan dan penghentian memblokir panggilan alat sampai dicabut. Keduanya berlaku setelah sinkronisasi membawanya ke komputer, sehingga panggilan alat tepat sebelum itu masih berjalan.
3. **Anda menyetujui apa yang keluar dari komputer Anda.** Tinjauan, suntingan sandbox, dan permintaan kepada rekan tim memerlukan konfirmasi Anda dengan Touch ID di macOS atau kunci lokal di Linux dan SSH. Anda dapat menyimpan izin untuk orang dan repositori yang Anda percayai.

**Prompt dan lalu lintas model Anda tidak pernah melewati Align.** Sesi tetap privat sampai Anda membagikannya, dan secara bawaan yang dikirim hanya metadata. Next.js, framework aplikasi web, mengirim laporan pemakaian kepada pembuatnya kecuali dimatikan: versi setelah 0.5.0 mematikannya, dan pada 0.5.0 atau sebelumnya Anda perlu mengatur `NEXT_TELEMETRY_DISABLED=1`. Lihat [ikhtisar keamanan](../trust/security-overview.md) dan [kebijakan privasi](../trust/privacy-policy.md).

<a id="what-align-does-not-do-yet"></a>
## Yang belum dilakukan Align

- **Align tidak memeriksa hasil kerja.** Align mencatat tujuan mana yang terkirim dan dibaca, bukan apakah agent mencapainya. Tautan bukti menunjukkan siapa yang menambahkannya dan tidak diverifikasi.
- **Align hanya dapat memperbarui atau menghentikan sesi yang Anda bagikan melalui `align` CLI.** Aplikasi AI yang hanya terhubung lewat MCP dapat membaca tujuan, tetapi Align tidak dapat menghentikannya atau mengetahui versi mana yang dijalankannya.
- **Cakupan berbeda untuk setiap agent.** Misalnya, `WebSearch` hosted milik Codex melewati hook. Cursor tidak menampilkan permintaan dari rekan tim, dan pemakaian tokennya tidak dapat diukur secara lokal. Lihat [apa yang didukung setiap agent](../../packages/align-agent/README.md#coding-apps).
- **Batasan tujuan dan aturan blokir bukan batas keamanan.** Batasan tujuan sampai ke agent sebagai konteks dan tidak memblokir apa pun. Aturan blokir lokal yang dapat Anda tambahkan membaca perintah yang ditulis agent, bukan apa yang kemudian dilakukan skrip, alias, atau program lain. Untuk branch yang tidak boleh di-push, gunakan perlindungan branch di host Git Anda.
- **Catatan keputusan tujuan tidak ditandatangani secara kriptografis.** Catatan itu tersimpan di basis data Align. Ini terpisah dari tanda tangan lokal yang digunakan untuk menyetujui transfer.
- **Belum ada tim eksternal yang mengevaluasinya secara independen.** Lihat [peta jalan](../roadmap/active-work.md).

## Ringkasan CLI

<details>
<summary>Perintah umum</summary>

| Perintah | Fungsinya |
| --- | --- |
| `align status` | Ringkasan hanya-baca terpadu mencakup workspace terpasang, hook aktif, tinjauan, Teammate Inbox, dan layanan lokal (mendukung `--json`) |
| `align doctor` | Memverifikasi penyimpanan status lokal, pemeriksaan hook harness, status kunci persetujuan, dan konektivitas daring opsional (`--fix`, `--online`) |
| `align audit` | Membaca sesi coding terbaru Anda di mesin ini dan menampilkan apa yang terus Anda ulangi serta di mana Anda mungkin mengoreksi agent, beserta satu perubahan untuk dicoba (`--last <n>`, `--days <n>`, `--show-text`, `--json`). `--since <date>` membandingkan hari sebelum dan sesudah perubahan yang Anda buat. Tidak ada yang dikirim atau ditulis |
| `align on` | Mengonfigurasi persetujuan lintas OS (macOS Touch ID atau Linux/SSH Ed25519 TTY), penyedia BYOK (Anthropic / OpenAI / lokal), sandbox tanpa Docker atau kontainer tertutup, dan Teammate Inbox |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | Membuat tautan serah terima untuk rekan tim: tinjauan secara bawaan, atau `--change` atau `--message` (`--files` memilih isinya). Anda menyetujui masing-masing di jendela Align terlebih dahulu |
| `align sent` | Menampilkan tinjauan, suntingan, dan permintaan ke rekan tim yang dikirim keluar dari komputer Anda (`align sent --show <sha256>` mencetak byte persisnya; `align sent --share-card` mencetak tanda terima keamanan PR Markdown tanpa kode). Data sesi yang dibagikan tidak ada dalam daftar ini: `align sessions` menunjukkan sesi mana yang dibagikan |
| `align undo` | Membatalkan suntingan sandbox terakhir yang diterapkan di repositori saat ini |
| `align inbox` | Melihat tinjauan kode dan permintaan suntingan rekan tim yang masuk dan keluar (sama seperti `/app/inbox`) |
| `align approve [<id>]` | Menjawab permintaan rekan tim (`ho_...`) atau, pada versi setelah 0.5.0, menandatangani di terminal Anda sendiri persetujuan yang ditunggu aplikasi coding di Linux atau lewat SSH (`ap_...`); tanpa id, menampilkan daftar yang menunggu (lihat juga `align decline`, `align withdraw`) |
| `align drafts <person> on` | Mendaratkan permintaan suntingan masuk dari rekan tim ke cabang draf baru tanpa menyentuh berkas kerja Anda |
| `align permissions` | Melihat atau mencabut izin tersimpan untuk sebuah repositori atau rekan tim |
| `align limit <dollars>` | Menetapkan batas pengeluaran harian Anda dalam USD |
| `align budget` | Memeriksa anggaran tim bulanan UTC untuk folder Anda (`align budget request` mengajukan permintaan persetujuan) |
| `align data-sharing` | Meninjau dan mengendalikan metadata, `--signals`, temuan turunan, atau kutipan apa yang boleh keluar dari mesin Anda |

</details>

Jalankan `align advanced` untuk perintah tingkat lebih rendah, atau lihat [referensi CLI lengkap](../../packages/align-agent/README.md).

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

## Komunitas & Kontribusi

Jika Align membantu menjaga coding agent Anda tetap pada jalurnya, beri bintang pada repositori ini, buka [issue](https://github.com/liminalworksinc/align/issues) untuk melaporkan bug atau hambatan alur kerja, atau kirim [pull request](https://github.com/liminalworksinc/align/pulls). Kontribusi kode, dokumentasi, dan terjemahan README di `docs/i18n/` sangat diterima; lihat [CONTRIBUTING.md](../../CONTRIBUTING.md) untuk memulai dan [SECURITY.md](../../SECURITY.md) untuk pengungkapan kerentanan secara bertanggung jawab.

<p align="center">
  Dirilis di bawah <a href="../../LICENSE">Lisensi MIT</a>.<br>
  Dibangun oleh <strong>Sean Nejad</strong> dan <strong>Shruti Rajagopal Nejad</strong> di Liminal.
</p>
