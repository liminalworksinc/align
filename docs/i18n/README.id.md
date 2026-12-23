<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Jaga setiap coding agent tetap di rencana yang disetujui" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Jaga setiap coding agent tetap di rencana yang disetujui.</strong><br>
  Tujuan tim berversi, tinjauan BYOK multipenyedia, sandbox tanpa Docker dan kontainer tertutup yang dapat dibatalkan dengan persetujuan lintas OS, serta Teammate Inbox multipemain untuk Claude Code, Codex, Antigravity, Cursor, dan Gemini CLI.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Status CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Bintang GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-5%20Coding%20Harnesses-111827?style=flat-square" alt="Berjalan dengan Claude Code, Codex, Antigravity, Cursor, dan Gemini CLI"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protokol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID dan Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <b>Bahasa Indonesia</b></sub>
</p>

<p align="center">
  <a href="#see-it-in-action">Lihat Langsung</a> · <a href="#quick-start">Mulai Cepat</a> · <a href="#how-it-works">Cara Kerja</a> · <a href="#why-align">Mengapa Align</a> · <a href="../../packages/align-agent/README.md">CLI &amp; Perintah</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Operasi &amp; Self-Hosting</a> · <a href="../../SECURITY.md">Keamanan &amp; Kepercayaan</a>
</p>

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

Coding agent bergerak cepat, dan rencana berubah lebih cepat lagi. Tanpa lapisan kendali bersama, sesi mudah melenceng dari spesifikasi kemarin, suntingan masuk tanpa tinjauan, pemakaian token tetap tak terlihat sampai tagihan datang, dan kerja agent antar rekan tim berubah menjadi saling tempel diff di Slack.

| Kendala | Tanpa Align | Dengan Align |
| --- | --- | --- |
| **Agent melenceng** | Perubahan rencana mengendap di Slack atau Notion sementara sesi yang berjalan terus membangun spesifikasi lama. | Tujuan berversi yang tidak dapat diubah, daftar penyetuju yang jelas, tanda terima pengiriman di setiap pembacaan, serta arahan replan, tahan (hold), atau hentikan secara langsung di Claude Code, Codex, Antigravity, Cursor, dan Gemini CLI. |
| **Suntingan & tinjauan tanpa pengaman** | Perintah shell sekali jalan mengubah working tree Anda tanpa jejak audit maupun cara membatalkan. | Tinjauan BYOK multipenyedia (Anthropic, OpenAI, atau endpoint lokal kompatibel OpenAI), suntingan sandbox `patch_worktree` tanpa Docker atau kontainer tertutup dengan persetujuan lokal lintas OS (macOS Touch ID atau Linux/SSH Ed25519 TTY; passkey WebAuthn untuk masuk peramban), tanda terima byte demi byte (`align sent --share-card`), dan `align undo` instan. |
| **Pengeluaran tak terlihat** | Tidak ada visibilitas tujuan mana yang membakar token atau kapan tim melewati anggaran bulanan. | Pengukuran transkrip lokal berdasarkan harga daftar (dengan label belum terukur yang jujur untuk harness tertutup di cloud), porsi target waktu agent per tujuan, serta anggaran tim bulanan dengan pemberitahuan 80% / 100%. |
| **Tinjauan salin-tempel di Slack** | Rekan tim saling kirim patch lewat obrolan dan menimpa berkas kerja satu sama lain. | **Teammate Inbox** multipemain (`/app/inbox`) dan tautan undangan serah terima zero-bytes-at-rest `/app/h/<token>` untuk menyetujui sekali, menyimpan izin, atau mendaratkan suntingan masuk ke cabang draf baru (`align drafts`). |

---

## Yang tersedia di Align hari ini

<table>
  <tr>
    <td><b>Tujuan berversi &amp; proposal</b></td>
    <td>Tetapkan tujuan perusahaan dan tim dengan pemilik, ukuran, dan batasan yang jelas (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Siapa pun dapat mengusulkan perubahan di <b>Goal proposals</b> (<code>/app/w/&lt;ws&gt;/requests</code>), hanya kelompok penyetuju yang memutuskan (HTTP 403 bagi lainnya), dan <b>menyetujui bukan berarti meluncurkan</b>: sesi yang terhubung tetap di versi saat ini sampai seorang penyetuju meluncurkan pembaruan. Pemilik tujuan juga dapat menyimpan versi baru secara langsung tanpa usulan, dan sesi tujuan itu menerimanya pada giliran berikutnya.</td>
  </tr>
  <tr>
    <td><b>Hook langsung di 5 coding harness</b></td>
    <td>Pasangkan komputer Anda dengan <code>align</code> CLI tanpa dependensi eksternal untuk menghubungkan <b>Claude Code</b>, <b>OpenAI Codex</b>, <b>Antigravity</b>, <b>Cursor</b>, dan <b>Gemini CLI</b> (serta OpenCode). Hook luring berjalan dalam batas waktu 300 ms untuk mengukur pemakaian token secara lokal, melaporkan status kemampuan dan penegakan secara jujur, serta mengirim selisih tujuan yang diluncurkan, permintaan replan/checkpoint/switch-goal, penghentian, dan penahanan tujuan fail-closed pada prompt atau pemanggilan alat berikutnya.</td>
  </tr>
  <tr>
    <td><b>BYOK multipenyedia, sandbox tanpa Docker &amp; persetujuan lintas OS</b></td>
    <td>Jalankan <code>align on</code> dengan endpoint BYOK <b>Anthropic</b>, <b>OpenAI</b>, atau <b>lokal / kompatibel OpenAI</b> melalui TLS langsung (prompt tidak pernah melalui proxy Align). Mulai seketika dalam mode Tier 1 <b>tanpa Docker</b> (<code>patch_worktree</code>) atau tingkatkan ke kontainer tertutup tanpa jaringan Tier 2 (<code>align sandbox setup</code>). Setiap transfer sensitif dikonfirmasi secara lokal melalui <b>macOS Touch ID</b> (Secure Enclave P-256) atau <b>kunci perangkat lunak Ed25519 TTY</b> Linux/SSH (dengan <b>WebAuthn passkey</b> untuk masuk peramban), dicatat byte demi byte di <code>align sent</code>, mengekspor kartu Markdown siap PR melalui <code>align sent --share-card</code>, membatasi pengeluaran dengan <code>align limit</code>, dan dibatalkan dengan bersih melalui <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Teammate Inbox multipemain &amp; serah terima <code>/app/h/&lt;token&gt;</code></b></td>
    <td>Kirim dan terima tinjauan kode serta permintaan suntingan antar rekan tim lewat <code>align ask</code>, <code>/app/inbox</code>, atau <code>align inbox</code>. Bagikan tautan undangan serah terima zero-bytes-at-rest <code>/app/h/&lt;token&gt;</code> dengan rekan tim yang belum bergabung ke workspace Anda (nol byte kode sumber diunggah sampai kedua pihak mengonfirmasi), setujui sekali, simpan izin repo/rekan tim, tolak, atau daratkan suntingan masuk ke cabang draf baru (<code>align drafts</code>) tanpa menyentuh working tree Anda.</td>
  </tr>
  <tr>
    <td><b>Alokasi waktu agent &amp; anggaran tim</b></td>
    <td>Lampirkan porsi target waktu agent berversi pada tujuan, pantau realisasi 7 hari dan 6 minggu terakhir di Spend, serta secara opsional arahkan sesi baru menjauh dari tujuan yang melebihi target (<a href="../ALLOCATION_EXPERIMENT.md">detail</a>). Atur anggaran tim bulanan UTC, kuota tambahan, ekspor CSV, dan pemberitahuan 80% / 100% tanpa memblokir.</td>
  </tr>
  <tr>
    <td><b>OAuth MCP hanya-baca</b></td>
    <td>Hubungkan aplikasi AI melalui OAuth ke <code>/api/mcp</code> untuk membaca tujuan, batasan, proposal, catatan keputusan, arahan, permintaan tim, dan ringkasan atas nama pengguna yang terhubung. Tidak ada alat MCP yang dapat membuat, mengubah, atau menyetujui tujuan; opsi <code>changes:evidence</code> melampirkan tautan bukti berlabel (<a href="../MCP.md">pengaturan</a>).</td>
  </tr>
  <tr>
    <td><b>Local-first &amp; halaman kepercayaan bawaan</b></td>
    <td>Berjalan secara lokal di <code>127.0.0.1:3100</code> dengan satu berkas SQLite dan tanpa akun atau basis data eksternal (Teammate Inbox aktif sejak awal), atau di-self-host dalam mode terkelola (<code>HOSTED=1</code>) dengan Turnstile, passkey, Google/GitHub OAuth, kode email, retensi otomatis, serta halaman langsung <code>/privacy</code> dan <code>/trust</code> yang dibangun dari <code>docs/trust/</code>.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Cara Kerja

```mermaid
flowchart LR
    People["Tim dan Penyetuju (/app)"] --> Proposals["Tujuan Berversi dan Proposal"]
    People --> Inbox["Teammate Inbox (/app/inbox & /app/h/token)"]
    Proposals -- "Luncurkan / tahan / hentikan" --> CLI["align CLI dan Hook (SQLite Lokal)"]
    Proposals -- "OAuth Hanya-Baca" --> MCP["/api/mcp (Server MCP)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code, Codex, Antigravity, Cursor, Gemini CLI"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["Tinjauan BYOK & Sandbox Tanpa Docker / Kontainer"]
    MCP -. "Tujuan, batasan, ringkasan" .-> Agents
```

1. **Manusia memutuskan di aplikasi web.** Tujuan menyimpan versi yang tidak dapat diubah, ukuran, batasan, dan porsi target. Penyetuju memutuskan proposal dan memilih kapan meluncurkannya ke sesi yang sedang berjalan.
2. **Hook lokal menjaga sesi tetap sinkron.** Hook luring di Claude Code, Codex, Antigravity, Cursor, dan Gemini CLI hanya membaca berkas lokal (tidak pernah mengakses jaringan), selesai dalam 300 ms, dan memicu satu putaran singkat `align sync` di latar belakang. Penghentian dan penahanan tujuan memblokir (fail-closed) setelah sinkronisasi membawanya ke komputer; panggilan alat tepat sebelum itu masih berjalan.
3. **Tindakan lokal yang sensitif tetap terjaga.** Tinjauan BYOK langsung (Anthropic, OpenAI, atau endpoint lokal), suntingan sandbox tanpa Docker atau dalam kontainer tertutup, serta serah terima rekan tim `/app/h/<token>` memerlukan persetujuan manusia (macOS Touch ID atau Linux/SSH Ed25519 TTY; passkey WebAuthn digunakan untuk masuk peramban), mencatat tanda terima lokal lengkap (`align sent --share-card`), dan dapat dibatalkan dengan bersih.

---

<a id="quick-start"></a>
## Mulai Cepat

Memerlukan **Node.js 24 atau lebih baru** dan git. Semuanya berjalan di komputer Anda dan tidak memerlukan akun eksternal. Saat pertama dijalankan, paket diunduh dan perlu beberapa menit. Penginstal mengambil versi rilis terbaru yang diverifikasi dengan id commit-nya; jalankan lagi untuk memperbaruinya.

```sh
# macOS atau Linux: align CLI dan aplikasi web lokal, di ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Atau di macOS: CLI dari Homebrew, lalu aplikasi web saja
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

```sh
# 1. Jalankan aplikasi web lokal (terikat ke 127.0.0.1:3100, satu berkas SQLite di data/)
cd ~/.align-app
npm run quickstart    # memasang dependensi, menjalankan Align, dan membuka tautan masuk yang sudah terisi
# atau secara manual: npm ci && npm run dev
```

Saat pertama kali dijalankan, Align menyajikan pratinjau publik interaktif di `/` (tanpa perlu login), membuat akun **Local owner** (`owner@align.localhost`), dan mencetak tautan masuk sekali pakai di terminal Anda (juga disimpan ke `data/v2/sign-in.txt`). Buka tautan tersebut untuk membuat workspace atau menjelajahi workspace contoh bawaan **Northstar**.

```sh
# 2. Di terminal lain, pasangkan align CLI dengan server lokal Anda
align login --server http://127.0.0.1:3100   # setujui kode di /app/device
align install                                # pasang hook untuk harness yang terdeteksi (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)

# 3. Bagikan sesi baru sebuah folder ke satu tujuan. Sebelum itu, tidak ada yang sampai ke agen dan tidak ada data sesi yang dikirim
cd ~/your-project
align goals                                  # tujuan yang dapat Anda pilih
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # menampilkan apa yang akan dikirim
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # mengaktifkannya
```

Sekarang mulai sesi Claude Code atau Codex baru di folder itu: sesi dibuka dengan tujuan, ukuran, dan batasannya. Di Codex, buka dahulu `/hooks` dan percayai hook Align.

```sh
# 4. Opsional: tinjauan model, suntingan sandbox, persetujuan, dan Teammate Inbox. Meminta kunci API penyedia
align on --provider anthropic                # atau openai (bawaan), atau openai-compatible dengan --base-url dan --model
                                             # di Linux, tambahkan --allow-software-key
align supervise up                           # layanan untuk tinjauan dan inbox itu; biarkan berjalan
```

Untuk panduan lengkap (passkey, mengundang rekan tim, pengaturan MCP, dan penggunaan harian), lihat [docs/user/getting-started.md](../user/getting-started.md). Untuk variabel lingkungan, retensi, anggaran tim, pengujian, dan self-hosting (`HOSTED=1`), lihat [docs/OPERATIONS.md](../OPERATIONS.md).

---

## Ringkasan CLI

Perintah tingkat atas untuk koordinasi lokal, privasi, anggaran, dan alur kerja rekan tim (jalankan `align advanced` untuk perintah tingkat lanjut; awalan `align v3 <subcommand>` tetap tersedia sebagai alias kompatibilitas):

| Perintah | Fungsinya |
| --- | --- |
| `align status` | Ringkasan hanya-baca terpadu mencakup workspace terpasang, hook aktif, tinjauan, Teammate Inbox, dan layanan lokal (mendukung `--json`) |
| `align doctor` | Memverifikasi penyimpanan status lokal, pemeriksaan hook harness, status kunci persetujuan, dan konektivitas daring opsional (`--fix`, `--online`) |
| `align on` | Mengonfigurasi persetujuan lintas OS (macOS Touch ID atau Linux/SSH Ed25519 TTY), penyedia BYOK (Anthropic / OpenAI / lokal), sandbox tanpa Docker atau kontainer tertutup, dan Teammate Inbox |
| `align ask <email> --files <path> "<summary>"` | Mengirim permintaan tinjauan teredaksi atau `--change` ke rekan tim, atau membuat tautan undangan serah terima zero-bytes-at-rest `/app/h/<token>` |
| `align sent` | Menampilkan tinjauan, suntingan, dan permintaan ke rekan tim yang dikirim keluar dari komputer Anda (`align sent --show <sha256>` mencetak byte persisnya; `align sent --share-card` mencetak tanda terima keamanan PR Markdown tanpa kode). Data sesi yang dibagikan tidak ada dalam daftar ini: `align sessions` menunjukkan sesi mana yang dibagikan |
| `align undo` | Membatalkan suntingan sandbox terakhir yang diterapkan di repositori saat ini |
| `align inbox` | Melihat tinjauan kode dan permintaan suntingan rekan tim yang masuk dan keluar (sama seperti `/app/inbox`) |
| `align approve <id>` | Menyetujui permintaan rekan tim (lihat juga `align decline`, `align withdraw`) |
| `align drafts <person> on` | Mendaratkan permintaan suntingan masuk dari rekan tim ke cabang draf baru tanpa menyentuh berkas kerja Anda |
| `align permissions` | Melihat atau mencabut izin tersimpan untuk sebuah repositori atau rekan tim |
| `align limit <dollars>` | Menetapkan batas pengeluaran harian Anda dalam USD |
| `align budget` | Memeriksa anggaran tim bulanan UTC untuk folder Anda (`align budget request` mengajukan permintaan persetujuan) |
| `align data-sharing` | Meninjau dan mengendalikan metadata, `--signals`, temuan turunan, atau kutipan apa yang boleh keluar dari mesin Anda |

Lihat [packages/align-agent/README.md](../../packages/align-agent/README.md) untuk referensi CLI lengkap, perintah sesi sebaris `::align`, dan pengawasan lokal opsional (`align supervise`).

---

## Dibangun untuk kepercayaan, bukan sensasi

**Privasi sesi secara bawaan.** Lalu lintas penyedia model tidak pernah melewati Align. Sesi tetap bersifat privat di mesin Anda sampai Anda secara eksplisit membagikannya (`align share` atau `::align share`). Berbagi hanya mengirim metadata secara bawaan; jalur relatif repo dan label memerlukan `--signals`, temuan batasan turunan tetap nonaktif secara bawaan (dan khusus lokal dalam mode hosted), sedangkan kutipan yang disengaja memerlukan keikutsertaan terpisah serta konfirmasi eksplisit atas bagian teks, audiens, tujuan, dan masa berlaku. Isi transkrip tetap berada di berkas aslinya.

**Yang belum dilakukan Align:**

- **Tidak memverifikasi bukti atau hasil.** Tautan bukti diberi label berdasarkan siapa yang menambahkannya (`self-reported` atau `agent-reported`) dan tidak pernah diperiksa. Align mencatat pembacaan tujuan dan tanda terima pengiriman, bukan apakah pekerjaan agent memenuhi tujuan.
- **Pembaruan dan penahanan tujuan hanya menjangkau sesi yang terhubung melalui `align` CLI, dengan batasan tiap harness yang transparan.** Pembaruan, permintaan, penghentian, dan penahanan menjangkau sesi Claude Code, Codex, Antigravity, Cursor, dan Gemini CLI yang menjalankan hook CLI (dengan catatan yang diketahui diungkapkan secara jujur di UI, seperti `WebSearch` hosted Codex yang melewati `PreToolUse` dan pemakaian token Cursor yang ditandai belum terukur secara lokal). Aplikasi AI yang hanya terhubung lewat MCP dapat membaca tujuan, tetapi tidak dapat dihentikan oleh Align.
- **Tidak mengetahui versi tujuan mana yang dijalankan oleh aplikasi MCP.** Halaman Home dan Apps menampilkan kapan aplikasi terakhir terhubung dan terakhir membaca tujuan, bukan bagaimana aplikasi menggunakannya.
- **Catatan keputusan tujuan tidak ditandatangani secara kriptografis.** Catatan keputusan workspace tersimpan di basis data Align tanpa tanda tangan eksternal (terpisah dari tanda tangan persetujuan perangkat keras macOS Touch ID dan kunci perangkat lunak Linux/SSH Ed25519 lokal yang digunakan untuk transfer dan persetujuan Teammate Inbox, serta passkey WebAuthn untuk masuk peramban, yang tidak pernah dicampuradukkan di UI maupun tanda terima).
- **Belum ada tim eksternal yang menyelesaikan evaluasi independen.** Align sedang bersiap untuk tim uji coba eksternal Tahap A (lihat [docs/HOSTING.md](../HOSTING.md) dan [docs/roadmap/active-work.md](../roadmap/active-work.md)).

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
