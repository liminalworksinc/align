<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="../assets/align-banner-light.png">
    <img src="../assets/align-banner-dark.png" alt="Align: Jaga setiap coding agent tetap di rencana yang disetujui" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Jaga setiap coding agent tetap di rencana yang disetujui.</strong><br>
  Tujuan tim berversi, tinjauan Codex terisolasi, suntingan sandbox yang dapat dibatalkan dengan konfirmasi macOS Touch ID, dan kotak masuk rekan tim multipemain untuk Claude Code dan Codex.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="Status CI"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="Bintang GitHub"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="../../packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-Claude%20Code%20%26%20Codex-111827?style=flat-square" alt="Berjalan dengan Claude Code dan Codex"></a>
  <a href="../MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protokol: MCP + OAuth"></a>
  <a href="../OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20macOS%20Touch%20ID-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID"></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.ru.md">Русский</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.tr.md">Türkçe</a> · <a href="README.vi.md">Tiếng Việt</a> · <b>Bahasa Indonesia</b></sub>
</p>

<p align="center">
  <a href="#quick-start">Mulai Cepat</a> · <a href="#how-it-works">Cara Kerja</a> · <a href="#why-align">Mengapa Align</a> · <a href="../../packages/align-agent/README.md">CLI &amp; Perintah</a> · <a href="../MCP.md">MCP</a> · <a href="../OPERATIONS.md">Operasi &amp; Self-Hosting</a> · <a href="../../SECURITY.md">Keamanan &amp; Kepercayaan</a>
</p>

---

<a id="why-align"></a>
## Mengapa Align?

Coding agent bergerak cepat, dan rencana berubah lebih cepat lagi. Tanpa lapisan kendali bersama, sesi mudah melenceng dari spesifikasi kemarin, suntingan masuk tanpa tinjauan, pemakaian token tetap tak terlihat sampai tagihan datang, dan kerja agent antar rekan tim berubah menjadi saling tempel diff di Slack.

| Kendala | Tanpa Align | Dengan Align |
| --- | --- | --- |
| **Agent melenceng** | Perubahan rencana mengendap di Slack atau Notion sementara sesi yang berjalan terus membangun spesifikasi lama. | Tujuan berversi yang tidak dapat diubah, daftar penyetuju yang jelas, tanda terima pengiriman di setiap pembacaan, serta arahan replan, tahan (hold), atau hentikan secara langsung ke sesi yang sedang berjalan. |
| **Suntingan & tinjauan tanpa pengaman** | Perintah shell sekali jalan mengubah working tree Anda tanpa jejak audit maupun cara membatalkan. | Tinjauan Codex terisolasi dan suntingan sandbox kontainer yang dikonfirmasi dengan macOS Touch ID, dicatat byte demi byte di `align sent`, dan dapat dibatalkan dengan `align undo`. |
| **Pengeluaran tak terlihat** | Tidak ada visibilitas tujuan mana yang membakar token atau kapan tim melewati anggaran bulanan. | Pengukuran transkrip lokal berdasarkan harga daftar, porsi target waktu agent per tujuan, serta anggaran tim bulanan dengan pemberitahuan 80% / 100%. |
| **Tinjauan salin-tempel di Slack** | Rekan tim saling kirim patch lewat obrolan dan menimpa berkas kerja satu sama lain. | **Teammate inbox** multipemain (`/app/inbox`) untuk menyetujui sekali, menyimpan izin, atau mendaratkan suntingan masuk ke cabang draf baru (`align drafts`). |

---

## Yang tersedia di Align hari ini

<table>
  <tr>
    <td><b>Tujuan berversi &amp; proposal</b></td>
    <td>Tetapkan tujuan perusahaan dan tim dengan pemilik, ukuran, dan batasan yang jelas (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Siapa pun dapat mengusulkan perubahan di <b>Goal proposals</b> (<code>/w/&lt;ws&gt;/requests</code>), hanya kelompok penyetuju yang memutuskan (HTTP 403 bagi lainnya), dan <b>menyetujui bukan berarti meluncurkan</b>: sesi yang terhubung tetap di versi saat ini sampai seorang penyetuju meluncurkan pembaruan.</td>
  </tr>
  <tr>
    <td><b>Hook langsung Claude Code &amp; Codex</b></td>
    <td>Pasangkan komputer Anda dengan <code>align</code> CLI tanpa dependensi eksternal, bagikan sesi pilihan ke sebuah tujuan, ukur pemakaian token secara lokal, serta kirim selisih tujuan yang diluncurkan, permintaan replan/checkpoint/switch-goal, penghentian, dan penahanan tujuan fail-closed pada prompt atau pemanggilan alat berikutnya.</td>
  </tr>
  <tr>
    <td><b>Tinjauan Codex terisolasi &amp; suntingan Touch ID</b></td>
    <td>Jalankan <code>align on</code> di macOS untuk mengaktifkan tinjauan kode Codex terisolasi dan suntingan sandbox kontainer langsung dari aplikasi pemrograman Anda. Setiap transfer memerlukan macOS Touch ID (atau kata sandi Mac) kecuali tercakup oleh izin tersimpan, dicatat di <code>align sent</code>, dibatasi dengan <code>align limit</code>, dan dibatalkan dengan <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Teammate Inbox Multipemain</b></td>
    <td>Kirim dan terima tinjauan kode serta permintaan suntingan antar rekan tim di workspace lewat <code>/app/inbox</code> atau <code>align inbox</code>. Setujui sekali, simpan izin repo/rekan tim, tolak, atau simpan suntingan masuk ke cabang draf baru tanpa menyentuh working tree Anda.</td>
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
    <td>Berjalan secara lokal di <code>127.0.0.1:3100</code> dengan satu berkas SQLite dan nol dependensi eksternal, atau di-self-host dalam mode terkelola (<code>HOSTED=1</code>) dengan passkey, Google/GitHub OAuth, kode email, retensi otomatis, serta halaman langsung <code>/privacy</code> dan <code>/trust</code> yang dibangun dari <code>docs/trust/</code>.</td>
  </tr>
</table>

---

<a id="how-it-works"></a>
## Cara Kerja

```mermaid
flowchart LR
    People["Tim dan Penyetuju (/app)"] --> Proposals["Tujuan Berversi dan Proposal"]
    People --> Inbox["Teammate Inbox (/app/inbox)"]
    Proposals -- "Luncurkan / tahan / hentikan" --> CLI["align CLI dan Hook (SQLite Lokal)"]
    Proposals -- "OAuth Hanya-Baca" --> MCP["/api/mcp (Server MCP)"]
    Inbox <--> CLI
    CLI <--> Agents["Sesi Claude Code dan Codex"]
    CLI -- "macOS Touch ID" --> Sandbox["Tinjauan Codex Terisolasi dan Sandbox Dapat Dibatalkan"]
    MCP -. "Tujuan, batasan, ringkasan" .-> Agents
```

1. **Manusia memutuskan di aplikasi web.** Tujuan menyimpan versi yang tidak dapat diubah, ukuran, batasan, dan porsi target. Penyetuju memutuskan proposal dan memilih kapan meluncurkannya ke sesi yang sedang berjalan.
2. **Hook lokal menjaga sesi tetap sinkron.** Hook hanya membaca berkas lokal (tidak pernah mengakses jaringan), selesai dalam 300 ms, dan memicu satu putaran singkat `align sync` di latar belakang. Kunci penghentian dan penahanan tujuan langsung berlaku secara fail-closed.
3. **Tindakan lokal yang sensitif tetap terjaga.** Tinjauan Codex terisolasi, suntingan sandbox, dan permintaan rekan tim dikonfirmasi dengan macOS Touch ID, berjalan di kontainer terisolasi, menyimpan tanda terima lokal lengkap, dan dapat dibatalkan dengan bersih.

---

<a id="quick-start"></a>
## Mulai Cepat

Memerlukan **Node.js 24 atau lebih baru**. Jalankan Align secara lokal dalam 30 detik tanpa akun eksternal:

```sh
# Pemasangan cepat align CLI satu baris (macOS / Linux, Node.js 24+)
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 1. Jalankan aplikasi web lokal (terikat ke 127.0.0.1:3100, satu berkas SQLite di data/)
npm ci
npm run dev        # atau: npm run build && npm start
```

Saat pertama kali dijalankan, Align membuat akun **Local owner** (`owner@align.localhost`) dan mencetak tautan masuk sekali pakai di terminal Anda (juga disimpan ke `data/v2/sign-in.txt`). Buka tautan tersebut untuk membuat workspace atau menjelajahi workspace contoh bawaan **Northstar**.

```sh
# 2. Bangun dan pasangkan align CLI dengan server lokal Anda
cd packages/align-agent && npm ci && npm run build
node dist/cli.js login --server http://127.0.0.1:3100   # setujui kode di /app/device
node dist/cli.js install                                # pasang hook Claude Code dan Codex

# 3. Opsional (macOS): aktifkan persetujuan Touch ID, sandbox terisolasi, dan Teammate Inbox
node dist/cli.js on
```

Untuk panduan lengkap (passkey, mengundang rekan tim, pengaturan MCP, dan penggunaan harian), lihat [docs/user/getting-started.md](../user/getting-started.md). Untuk variabel lingkungan, retensi, anggaran tim, pengujian, dan self-hosting (`HOSTED=1`), lihat [docs/OPERATIONS.md](../OPERATIONS.md).

---

## Ringkasan CLI

Perintah tingkat atas untuk koordinasi lokal, privasi, anggaran, dan alur kerja rekan tim (awalan `align v3 <subcommand>` tetap tersedia sebagai alias kompatibilitas):

| Perintah | Fungsinya |
| --- | --- |
| `align on` | Mengonfigurasi persetujuan macOS Touch ID (`/app/approval-key`), kunci penyedia, image sandbox terisolasi, dan Teammate Inbox |
| `align sent` | Menampilkan setiap payload yang dikirim keluar dari komputer Anda (`align sent --show <sha256>` mencetak byte persisnya) |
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
- **Pembaruan dan penahanan tujuan hanya menjangkau sesi yang terhubung melalui `align` CLI.** Pembaruan, permintaan, penghentian, dan penahanan menjangkau sesi Claude Code dan Codex yang menjalankan hook CLI. Aplikasi AI yang hanya terhubung lewat MCP dapat membaca tujuan, tetapi tidak dapat dihentikan oleh Align.
- **Tidak mengetahui versi tujuan mana yang dijalankan oleh aplikasi MCP.** Halaman Home dan Apps menampilkan kapan aplikasi terakhir terhubung dan terakhir membaca tujuan, bukan bagaimana aplikasi menggunakannya.
- **Catatan keputusan tujuan tidak ditandatangani secara kriptografis.** Catatan keputusan workspace tersimpan di basis data Align tanpa tanda tangan eksternal (terpisah dari tanda tangan konfirmasi macOS Touch ID yang digunakan untuk transfer lokal dan persetujuan teammate inbox).
- **Belum ada tim eksternal yang menyelesaikan evaluasi independen.** Align adalah prototipe aktif yang belum diterapkan untuk tim eksternal.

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
  <a href="https://star-history.com/#liminalworksinc/align&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date&theme=dark">
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date">
      <img alt="Grafik Riwayat Bintang Align" src="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date" width="600">
    </picture>
  </a>
</p>

<p align="center">
  Dirilis di bawah <a href="../../LICENSE">Lisensi MIT</a>.<br>
  Dibangun oleh <strong>Sean Nejad</strong> dan <strong>Shruti Rajagopal Nejad</strong> di Liminal.
</p>
