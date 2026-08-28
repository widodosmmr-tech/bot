/**
 * templates.js
 * =========================================================================
 * Template email banding untuk masalah "tidak bisa request kode OTP
 * WhatsApp".
 *
 * FORMAT BARU (Support Info detail):
 *   - Narasi body: "Can't request code for otp"
 *     (tidak perlu sebut nomor user di narasi — nomor hanya muncul di
 *      CCode & pn pada Support Info).
 *   - Body MENYISIPKAN isi file `text.txt` (Support Info device) di bagian
 *     bawah email. Format Support Info adalah dump detail device WhatsApp
 *     Business (com.whatsapp.w4b) versi 2.26.32.79.
 *   - CCode & pn diambil dari nomor WhatsApp user:
 *       * CCode format: "<kode negara> <nomor>" — ADA SPASI setelah kode
 *         negara (contoh: 249 116822354)
 *       * pn format: tanpa spasi (contoh: 249116822354)
 *   - Device ISO8601 diupdate ke waktu sekarang (time now) saat perintah fix.
 *     Format: "YYYY-MM-DD HH:MM:SS.mmm+0700" (timezone Asia/Jakarta WIB).
 *   - Subject email: tetap didefinisikan di struktur template, tapi akan
 *     DIKOSONGKAN saat pengiriman (lihat emailSender.js & index.js).
 *     Field subject pada Resend SDK wajib ada namun boleh string kosong.
 *
 * DETEKSI KODE NEGARA:
 *   Menggunakan library `libphonenumber-js` (basis Google libphonenumber)
 *   untuk mendeteksi kode negara secara akurat dari nomor user. Tidak ada
 *   lagi daftar kode negara hardcode — library menangani ratusan kode
 *   negara ter-update secara otomatis.
 * =========================================================================
 */

const fs = require('fs');
const path = require('path');
const { parsePhoneNumberFromString } = require('libphonenumber-js');

/**
 * Parse nomor WhatsApp (format E.164 tanpa "+") menjadi CCode dengan spasi.
 *
 * Format CCode: "<kode negara> <nomor>" — ada SPASI setelah kode negara.
 * Contoh: 249113022414 -> "249 113022414"
 *
 * Menggunakan library `libphonenumber-js` untuk mendeteksi kode negara
 * (country calling code) secara akurat. Library ini berbasis data Google
 * libphonenumber sehingga mencakup seluruh kode negara dunia & selalu
 * ter-update — tidak perlu maintenance daftar kode negara manual lagi.
 *
 * Algoritma:
 *   1. Parse nomor dengan library (tambah "+" agar dikenali E.164).
 *   2. Jika valid, ambil countryCallingCode + nationalNumber -> gabung spasi.
 *   3. Jika library tidak bisa parse (sangat jarang), fallback: pakai 3
 *      digit pertama sebagai kode negara + sisanya agar tetap ada spasi.
 *
 * @param {string} whatsappNumber - nomor WA user (sudah divalidasi, tanpa "+")
 * @returns {string} contoh: "249 113022414"
 */
function formatCCode(whatsappNumber) {
  // Bersihkan: pastikan hanya digit
  const cleanNum = String(whatsappNumber).replace(/\D/g, '');

  // Coba parse dengan library libphonenumber-js
  try {
    const parsed = parsePhoneNumberFromString('+' + cleanNum);
    if (parsed && parsed.countryCallingCode && parsed.nationalNumber) {
      return `${parsed.countryCallingCode} ${parsed.nationalNumber}`;
    }
  } catch (e) {
    // Library error -> lanjut ke fallback
  }

  // Fallback: ambil 3 digit pertama sebagai kode negara (asumsi default)
  if (cleanNum.length > 3) {
    return `${cleanNum.substring(0, 3)} ${cleanNum.substring(3)}`;
  }
  // Nomor terlalu pendek -> kembalikan apa adanya
  return cleanNum || String(whatsappNumber);
}

/**
 * Generate timestamp ISO8601 dengan timezone offset untuk field
 * "Device ISO8601" pada Support Info.
 *
 * Format target: "YYYY-MM-DD HH:MM:SS.mmm+HHMM"
 * Contoh: "2026-08-24 15:46:04.484+0700"
 *
 * Menggunakan timezone Asia/Jakarta (UTC+7) agar selalu menampilkan
 * waktu WIB meskipun server berada di timezone lain (mis. Railway UTC).
 *
 * @returns {string} timestamp ISO8601 dengan offset +0700
 */
function formatDeviceISO8601() {
  // Ambil waktu sekarang
  const now = new Date();

  // Konversi ke timezone Asia/Jakarta (UTC+7) menggunakan Intl
  // Format: 2026-08-24T15:46:04.484+07:00
  const jakartaParts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const getPart = (type) => jakartaParts.find((p) => p.type === type).value;

  const year = getPart('year');
  const month = getPart('month');
  const day = getPart('day');
  const hour = getPart('hour');
  const minute = getPart('minute');
  const second = getPart('second');

  // Milidetik dari objek Date asli (timezone-independent)
  const ms = String(now.getMilliseconds()).padStart(3, '0');

  // Offset timezone +0700 (WIB) — fixed untuk Asia/Jakarta
  return `${year}-${month}-${day} ${hour}:${minute}:${second}.${ms}+0700`;
}

/**
 * Baca & siapkan isi file `text.txt` sebagai Support Info yang akan
 * disisipkan ke setiap body email.
 *
 * Catatan dari text.txt:
 *   - CCode format: "<kode negara> <nomor>" ADA SPASI setelah kode negara
 *   - pn format: tanpa spasi
 *   - CCode & pn diambil dari nomor user saat perintah fix
 *   - Device ISO8601 diupdate ke waktu sekarang (time now) saat perintah fix
 *
 * Proses:
 *   1. Baca file text.txt (lokasi: sejajar dengan templates.js)
 *   2. Buang baris catatan di bawah (mulai dari "catatan:" sampai akhir)
 *   3. Ganti CCode dengan format "<kode negara> <nomor>" (ada spasi)
 *   4. Ganti pn dengan nomor WhatsApp user (tanpa spasi)
 *   5. Ganti Device ISO8601 dengan timestamp sekarang (time now)
 *
 * @param {string} whatsappNumber - nomor WA user (sudah divalidasi)
 * @returns {string} Support Info yang sudah dipersonalisasi
 */
function getSupportInfo(whatsappNumber) {
  let content = '';
  try {
    const filePath = path.join(__dirname, 'text.txt');
    content = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    console.error('[templates] Gagal membaca text.txt:', e.message);
    // Fallback: Support Info kosong agar email tetap terkirim
    return '';
  }

  // Buang bagian catatan di bawah (mulai dari baris "catatan:" sampai akhir).
  const catatanIdx = content.search(/\n\s*\n\s*catatan\s*:/i);
  if (catatanIdx !== -1) {
    content = content.substring(0, catatanIdx);
  }

  // Ganti CCode dengan format "<kode negara> <nomor>" (ADA SPASI).
  // Contoh: "CCode: 249 116822354"
  const ccodeFormatted = formatCCode(whatsappNumber);
  content = content.replace(/CCode:\s*[^\n]*/i, `CCode: ${ccodeFormatted}`);

  // Ganti pn dengan nomor WhatsApp user (TANPA SPASI).
  // Contoh: "pn: 249116822354"
  content = content.replace(/pn:\s*[^\n]*/i, `pn: ${whatsappNumber}`);

  // Ganti Device ISO8601 dengan timestamp sekarang (time now).
  // Contoh: "Device ISO8601: 2026-08-24 15:46:04.484+0700"
  const iso8601 = formatDeviceISO8601();
  content = content.replace(
    /Device ISO8601:\s*[^\n]*/i,
    `Device ISO8601: ${iso8601}`,
  );

  // Trim trailing whitespace/baris kosong
  return content.trim();
}

// =========================================================================
//  TEMPLATE: narasi pendek "Can't request code for otp"
// =========================================================================
//  Narasi TIDAK menyebut nomor user — nomor hanya muncul di CCode & pn
//  pada Support Info di bawah.
//
//  Catatan tentang subject:
//    Field subject tetap ada di struktur untuk kompatibilitas, tapi saat
//    pengiriman email subject DIKOSONGKAN (lihat emailSender.js & index.js).
//    Resend SDK wajib ada field subject, namun boleh string kosong ("").
// =========================================================================
const templates = [
  {
    // Subject tetap didefinisikan, tapi akan dikosongkan saat kirim.
    subject: "Can't request code for otp",
    body: (whatsappNumber) =>
      `Can't request code for otp\n\n${getSupportInfo(whatsappNumber)}`,
  },
];

/**
 * Pilih template secara ACAK dari template yang tersedia.
 * @param {string} whatsappNumber - nomor WA user (sudah divalidasi)
 * @returns {{ index: number, subject: string, body: string }}
 */
function pickRandomTemplate(whatsappNumber) {
  const index = Math.floor(Math.random() * templates.length);
  const tpl = templates[index];
  return {
    index,
    subject: tpl.subject,
    body: tpl.body(whatsappNumber),
  };
}

module.exports = {
  templates,
  pickRandomTemplate,
  getSupportInfo,
  formatCCode,
  formatDeviceISO8601,
};
