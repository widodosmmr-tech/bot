// =========================================================================
// CONFIG.JS - Konfigurasi Utama Dolphin Bot
// =========================================================================
// File ini berisi seluruh konfigurasi yang dipakai oleh:
//   - index.js          (meng-import ./config)
//   - handle/function.js (meng-import ../config)
//   - helpers/logger.js  (meng-import ../config)
//
// Sebelum menjalankan bot, sesuaikan nilai-nilai di bawah ini
// (terutama BOT_TOKEN & LOG_CHANNEL_ID yang masih placeholder).
// =========================================================================

const path = require('path');

// =========================================================================
// 1. TELEGRAM BOT TOKEN
// =========================================================================
// Token bot Telegram dari @BotFather.
// index.js sudah mendefinisikan BOT_TOKEN sendiri, tetapi disimpan di sini
// juga sebagai referensi terpusat agar mudah dikelola.
const BOT_TOKEN = '8420796414:AAE0F3NtB7EsAoxIUipVYdnsLghhI2mNsJs';

// =========================================================================
// 2. TELEGRAM CHANNEL ID (UNTUK LOG / NOTIFIKASI)
// =========================================================================
// ID channel Telegram tempat bot mengirim notifikasi (log aktivitas).
// Didapat dari @userinfobot atau dengan forward pesan channel ke @RawDataBot.
// Jika belum dikonfigurasi, isi dengan "IDCHANNEL" agar logger otomatis skip.
const LOG_CHANNEL_ID = 'IDCHANNEL';

// =========================================================================
// 3. DATABASE FILE PATHS
// =========================================================================
// Semua database disimpan dalam folder "database/" dalam format JSON.
// Path relatif terhadap root proyek (di mana index.js berada).

// Database user (struktur object: { "userId": { ...userData } })
const USER_DB = path.join(__dirname, 'database', 'users.json');

// Database akun SMTP email (struktur array: [{ id, email, app_pass, limit }])
const EMAILS_DB = path.join(__dirname, 'database', 'emails.json');

// Database history aktivitas bot (struktur array: [{ id, timestamp, ... }])
const HISTORY_DB = path.join(__dirname, 'database', 'history.json');

// Database template banding / message template (MT)
// (struktur array: [{ id, email_tujuan, subject, body, active }])
const MT_DB = path.join(__dirname, 'database', 'mt.json');

// Database key premium (struktur array: [{ key, days, used_by, used_at }])
const KEYS_DB = path.join(__dirname, 'database', 'keys.json');

// =========================================================================
// 4. EXPORT SEMUA KONFIGURASI
// =========================================================================
module.exports = {
  BOT_TOKEN,
  LOG_CHANNEL_ID,
  USER_DB,
  EMAILS_DB,
  HISTORY_DB,
  MT_DB,
  KEYS_DB
};
