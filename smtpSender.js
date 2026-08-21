/**
 * smtpSender.js
 * =========================================================================
 * Modul pengirim email via SMTP untuk Metode 2.
 *
 * Mendukung 4 provider:
 *   - Gmail   : smtp.gmail.com:465 (SSL) — app password
 *   - Yahoo   : smtp.mail.yahoo.com:465 (SSL) — app password
 *   - Zoho    : smtp.zoho.com:465 (SSL) — app password
 *   - Outlook : smtp.office365.com:587 (STARTTLS) — OAuth 2.0 (XOAUTH2)
 *
 * PENTING TENTANG OUTLOOK:
 *   Basic auth (username + password) untuk SMTP Office 365 SUDAH TIDAK
 *   BERFUNGSI (deprecated Microsoft). Wajib pakai OAuth 2.0 dengan
 *   SASL XOAUTH2. nodemailer mendukung ini secara native via:
 *     auth: { type: 'OAuth2', user, refreshToken, ... }
 *   Scope yang diperlukan: https://outlook.office.com/SMTP.Send + offline_access
 *   Refresh token digunakan untuk auto-obtain access token; nodemailer
 *   menangani refresh otomatis.
 *
 * Subject email DIKOSONGKAN (sama seperti metode Resend) sesuai permintaan.
 * =========================================================================
 */
const nodemailer = require('nodemailer');

// =========================================================================
//  Konfigurasi SMTP per provider
// =========================================================================
//  Untuk Gmail/Yahoo/Zoho: autentikasi user + app password (basic, tapi
//  didukung karena ini IMAP/SMTP AUTH app-specific, bukan "less secure apps").
//  Untuk Outlook: OAuth2 (refreshToken) — nodemailer handle token refresh.
// =========================================================================
const SMTP_CONFIGS = {
  gmail: {
    host: 'smtp.gmail.com',
    port: 465,
    secure: true, // SSL
    authType: 'basic', // user + app password
  },
  yahoo: {
    host: 'smtp.mail.yahoo.com',
    port: 465,
    secure: true,
    authType: 'basic',
  },
  zoho: {
    host: 'smtp.zoho.com',
    port: 465,
    secure: true,
    authType: 'basic',
  },
  outlook: {
    host: 'smtp.office365.com',
    port: 587,
    secure: false, // STARTTLS
    authType: 'oauth2', // OAuth 2.0 XOAUTH2
  },
};

/**
 * Bangun object auth nodemailer sesuai tipe provider.
 *
 * @param {string} provider
 * @param {string} email
 * @param {string} credential - app password (gmail/yahoo/zoho) | refresh token (outlook)
 * @returns {object} auth object untuk nodemailer
 */
function buildAuth(provider, email, credential) {
  const cfg = SMTP_CONFIGS[provider];
  if (!cfg) throw new Error(`Provider tidak dikenal: ${provider}`);

  if (cfg.authType === 'oauth2') {
    // Outlook: OAuth2 via refresh token.
    // nodemailer akan auto-refresh access token menggunakan refreshToken.
    // clientId & clientId opsional jika refresh token sudah berisi info,
    // tapi nodemailer memerlukan clientId untuk OAuth2 flow. Untuk Outlook
    // consumer, owner perlu mendaftarkan app di Azure & menyediakan clientId
    // + clientSecret + refreshToken. Di sini kita terima semua via credential
    // yang bisa berformat JSON: {"clientId":"...","clientSecret":"...","refreshToken":"..."}
    // ATAU owner bisa set via env OUTLOOK_CLIENT_ID / OUTLOOK_CLIENT_SECRET.
    return buildOutlookAuth(credential, email);
  }

  // Basic auth: user + app password
  return {
    user: email,
    pass: credential,
  };
}

/**
 * Build auth OAuth2 untuk Outlook.
 *
 * Credential bisa berupa:
 *   1. JSON string: {"clientId":"...","clientSecret":"...","refreshToken":"..."}
 *   2. Hanya refresh token (string) -> clientId/clientSecret diambil dari env.
 *
 * @param {string} credential
 * @param {string} email
 * @returns {object} auth OAuth2 untuk nodemailer
 */
function buildOutlookAuth(credential, email) {
  let clientId = process.env.OUTLOOK_CLIENT_ID || '';
  let clientSecret = process.env.OUTLOOK_CLIENT_SECRET || '';
  let refreshToken = '';

  // Coba parse sebagai JSON dulu
  try {
    const parsed = JSON.parse(credential);
    if (parsed && typeof parsed === 'object') {
      clientId = parsed.clientId || clientId;
      clientSecret = parsed.clientSecret || clientSecret;
      refreshToken = parsed.refreshToken || '';
    }
  } catch (e) {
    // Bukan JSON -> anggap sebagai refresh token mentah
    refreshToken = String(credential).trim();
  }

  if (!refreshToken) {
    throw new Error('Refresh token Outlook tidak boleh kosong.');
  }

  return {
    type: 'OAuth2',
    user: email,
    clientId,
    clientSecret,
    refreshToken,
    // accessToken akan di-generate otomatis oleh nodemailer
    // scope default nodemailer untuk Outlook sudah mencakup SMTP.Send
  };
}

/**
 * Kirim email via SMTP.
 *
 * @param {object} params
 * @param {string} params.provider  - gmail | yahoo | zoho | outlook
 * @param {string} params.email     - alamat pengirim
 * @param {string} params.credential - app password | refresh token (+ optional JSON)
 * @param {string} params.to        - alamat tujuan
 * @param {string} params.subject   - subject (akan dikosongkan)
 * @param {string} params.body      - isi email (plain text)
 * @param {string} [params.replyTo] - alamat reply-to (default = email pengirim)
 * @returns {Promise<{ success: boolean, id?: string, error?: string }>}
 */
async function sendViaSMTP({ provider, email, credential, to, subject, body, replyTo }) {
  const prov = String(provider || '').toLowerCase();
  const cfg = SMTP_CONFIGS[prov];
  if (!cfg) {
    return { success: false, error: `Provider tidak dikenal: ${provider}` };
  }
  if (!email || !credential) {
    return { success: false, error: 'Email & credential pengirim wajib diisi.' };
  }
  if (!to) {
    return { success: false, error: 'Alamat tujuan wajib diisi.' };
  }

  let auth;
  try {
    auth = buildAuth(prov, email, credential);
  } catch (e) {
    return { success: false, error: e.message };
  }

  const transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth,
  });

  try {
    const info = await transporter.sendMail({
      from: email,
      to,
      // Subject DIKOSONGKAN (sama seperti metode Resend).
      subject: '',
      text: body,
      replyTo: replyTo || email,
    });

    return {
      success: true,
      id: info.messageId || null,
    };
  } catch (err) {
    console.error('[smtpSender] SMTP send error:', err.message);
    return {
      success: false,
      error: err.message || 'Gagal mengirim email via SMTP.',
    };
  } finally {
    try {
      transporter.close();
    } catch (e) {
      // ignore
    }
  }
}

/**
 * Verifikasi koneksi SMTP tanpa mengirim email (test credential).
 * Dipakai saat owner menambah sender untuk memastikan credential valid.
 *
 * @param {object} params - sama dengan sendViaSMTP (tanpa to/subject/body)
 * @returns {Promise<{ success: boolean, error?: string }>}
 */
async function verifySMTP({ provider, email, credential }) {
  const prov = String(provider || '').toLowerCase();
  const cfg = SMTP_CONFIGS[prov];
  if (!cfg) {
    return { success: false, error: `Provider tidak dikenal: ${provider}` };
  }

  let auth;
  try {
    auth = buildAuth(prov, email, credential);
  } catch (e) {
    return { success: false, error: e.message };
  }

  const transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth,
  });

  try {
    await transporter.verify();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message || 'Verifikasi SMTP gagal.' };
  } finally {
    try {
      transporter.close();
    } catch (e) {
      // ignore
    }
  }
}

module.exports = {
  SMTP_CONFIGS,
  sendViaSMTP,
  verifySMTP,
};

