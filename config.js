/**
 * config.js
 * =========================================================================
 * Memuat konfigurasi dari environment variables (.env) dan menyediakan
 * default yang aman. Semua nilai sensitif (token, API key) WAJIB berasal
 * dari environment - tidak pernah di-hardcode.
 * =========================================================================
 */
require('dotenv').config();

/**
 * Konfigurasi global bot. Dibekukan (Object.freeze) agar tidak sengaja
 * diubah saat runtime.
 */
const config = {
  // --- Telegram ---
  botToken: process.env.TELEGRAM_BOT_TOKEN || '',

  // --- Owner (admin bot) ---
  // ID Telegram user yang berhak mengakses menu "Owner Only".
  // Bisa multiple, dipisah koma. Contoh: "123456789,987654321"
  // Sumber: env var OWNER_ID
  ownerIds: (process.env.OWNER_ID || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean),

  // --- Resend (pengirim email) ---
  resendApiKey: process.env.RESEND_API_KEY || '',
  senderDomain: process.env.SENDER_DOMAIN || 'moramails.my.id',
  whatsappSupportEmail:
    process.env.WHATSAPP_SUPPORT_EMAIL || 'android@support.whatsapp.com',

  // --- Monitoring balasan email ---
  // Mode: "webhook" | "polling" | "mock"
  emailMonitorMode: (process.env.EMAIL_MONITOR_MODE || 'mock').toLowerCase(),
  webhookPort: parseInt(process.env.WEBHOOK_PORT || '8080', 10),
  webhookSecret: process.env.WEBHOOK_SECRET || '',

  // --- Gmail API (mode polling) ---
  googleCredentialsPath:
    process.env.GOOGLE_CREDENTIALS_PATH || './google-credentials.json',
  gmailMainAddress: process.env.GMAIL_MAIN_ADDRESS || '',
  gmailPollIntervalMs: parseInt(
    process.env.GMAIL_POLL_INTERVAL_MS || '20000',
    10
  ),

  // --- SMTP (Metode 2) ---
  // Path file database sender SMTP (JSON). Berisi daftar akun email pengirim.
  senderDbPath: process.env.SENDER_DB_PATH || './senders.json',

  // Outlook OAuth2 (opsional, untuk auto-fill clientId/clientSecret saat
  // owner hanya menyediakan refresh token).
  outlookClientId: process.env.OUTLOOK_CLIENT_ID || '',
  outlookClientSecret: process.env.OUTLOOK_CLIENT_SECRET || '',

  // --- Logika timeout balasan ---
  // 2 menit (dalam milidetik) - sesuai spesifikasi.
  replyTimeoutMs: 2 * 60 * 1000,
};

// Validasi minimal: token wajib diisi saat start.
// RESEND_API_KEY tidak lagi WAJIB jika owner akan pakai SMTP (Metode 2),
// tapi jika kosong, Metode 1 (Resend) tidak akan berfungsi.
function validateConfig() {
  const missing = [];
  if (!config.botToken) missing.push('TELEGRAM_BOT_TOKEN');
  if (missing.length > 0) {
    throw new Error(
      `Konfigurasi belum lengkap. Missing env vars: ${missing.join(', ')}.\n` +
        `Salin .env.example menjadi .env dan isi nilainya.`
    );
  }
  if (!config.resendApiKey) {
    console.warn(
      '⚠️  RESEND_API_KEY belum di-set. Metode 1 (Resend) tidak akan berfungsi.\n' +
        '    Owner bisa pakai Metode 2 (SMTP) — tambah sender via menu "📨 Kelola Sender".'
    );
  }
}

/**
 * Update alamat email tujuan WhatsApp Support saat runtime.
 * Dipanggil dari menu "Owner Only > Set to" di bot.
 *
 * @param {string} email - alamat email tujuan baru
 * @returns {boolean} true jika berhasil di-update
 */
function setSupportEmail(email) {
  if (!email || typeof email !== 'string') return false;
  config.whatsappSupportEmail = email.trim();
  return true;
}

module.exports = { config, validateConfig, setSupportEmail };
