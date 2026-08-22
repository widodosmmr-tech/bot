/**
 * smtpSender.js
 * =========================================================================
 * Modul pengirim email via SMTP untuk Metode 2.
 *
 * Mendukung 4 provider:
 *   - Gmail   : smtp.gmail.com:465 (SSL) — app password
 *   - Yahoo   : smtp.mail.yahoo.com:465 (SSL) / 587 (STARTTLS) — app password
 *   - Zoho    : smtp.zoho.com:465 (SSL) — app password
 *   - Outlook : smtp.office365.com:587 (STARTTLS) — OAuth 2.0 (XOAUTH2)
 *
 * PENTING TENTANG YAHOO:
 *   Yahoo punya aturan ketat: alamat "From" WAJIB = alamat Yahoo Mail
 *   pengirim. Jika beda → error "550 Request failed; Mailbox unavailable".
 *   Juga firewall Yahoo ketat; kadang port 465 SSL ditolak, perlu fallback
 *   ke port 587 STARTTLS. Modul ini otomatis mencoba fallback.
 *
 * PENTING TENTANG OUTLOOK:
 *   Basic auth (username + password) untuk SMTP Office 365 SUDAH TIDAK
 *   BERFUNGSI (deprecated Microsoft). Wajib pakai OAuth 2.0 dengan
 *   SASL XOAUTH2. nodemailer mendukung ini secara native via:
 *     auth: { type: 'OAuth2', user, refreshToken, ... }
 *   Scope: https://outlook.office.com/SMTP.Send + offline_access
 *
 * Subject email DIKOSONGKAN sesuai permintaan.
 * =========================================================================
 */
const nodemailer = require('nodemailer');

// =========================================================================
//  Konfigurasi SMTP per provider
// =========================================================================
const SMTP_CONFIGS = {
  gmail: {
    host: 'smtp.gmail.com',
    port: 465,
    secure: true, // SSL
    authType: 'basic', // user + app password
    // Fallback config jika port utama gagal
    fallback: { host: 'smtp.gmail.com', port: 587, secure: false },
  },
  yahoo: {
    host: 'smtp.mail.yahoo.com',
    port: 465,
    secure: true, // SSL
    authType: 'basic',
    // Yahoo sering bermasalah dengan 465; fallback ke 587 STARTTLS
    fallback: { host: 'smtp.mail.yahoo.com', port: 587, secure: false },
  },
  zoho: {
    host: 'smtp.zoho.com',
    port: 465,
    secure: true,
    authType: 'basic',
    fallback: { host: 'smtp.zoho.com', port: 587, secure: false },
  },
  outlook: {
    host: 'smtp.office365.com',
    port: 587,
    secure: false, // STARTTLS
    authType: 'oauth2',
    fallback: null, // Outlook hanya 587 STARTTLS
  },
};

// Timeout untuk verify (tidak hang lama)
const VERIFY_TIMEOUT_MS = 20000; // 20 detik
const SEND_TIMEOUT_MS = 30000; // 30 detik

/**
 * Bangun object auth nodemailer sesuai tipe provider.
 */
function buildAuth(provider, email, credential) {
  const cfg = SMTP_CONFIGS[provider];
  if (!cfg) throw new Error(`Provider tidak dikenal: ${provider}`);

  if (cfg.authType === 'oauth2') {
    return buildOutlookAuth(credential, email);
  }

  return { user: email, pass: credential };
}

/**
 * Build auth OAuth2 untuk Outlook.
 */
function buildOutlookAuth(credential, email) {
  let clientId = process.env.OUTLOOK_CLIENT_ID || '';
  let clientSecret = process.env.OUTLOOK_CLIENT_SECRET || '';
  let refreshToken = '';

  try {
    const parsed = JSON.parse(credential);
    if (parsed && typeof parsed === 'object') {
      clientId = parsed.clientId || clientId;
      clientSecret = parsed.clientSecret || clientSecret;
      refreshToken = parsed.refreshToken || '';
    }
  } catch (e) {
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
  };
}

/**
 * Bangun transporter nodemailer dari config + auth.
 * @param {object} cfg - SMTP_CONFIGS entry atau fallback
 * @param {object} auth - auth object
 * @param {number} timeoutMs - connection timeout
 */
function buildTransporter(cfg, auth, timeoutMs) {
  const options = {
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
  };
  // Untuk port non-secure (587), aktifkan STARTTLS upgrade
  if (!cfg.secure) {
    options.requireTLS = true;
  }
  return nodemailer.createTransport(options);
}

/**
 * Kirim email via SMTP.
 * Otomatis coba fallback config jika config utama gagal (khusus Yahoo dll).
 *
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

  // Coba config utama, lalu fallback jika ada
  const configs = [cfg];
  if (cfg.fallback) configs.push({ ...cfg.fallback, authType: cfg.authType });

  let lastError = '';

  for (const c of configs) {
    const transporter = buildTransporter(c, auth, SEND_TIMEOUT_MS);
    try {
      // PENTING: from WAJIB = email pengirim (terutama Yahoo)
      const info = await transporter.sendMail({
        from: email,
        to,
        subject: '', // dikosongkan sesuai permintaan
        text: body,
        replyTo: replyTo || email,
      });
      transporter.close();
      return { success: true, id: info.messageId || null };
    } catch (err) {
      lastError = err.message || 'Gagal mengirim email via SMTP.';
      console.error(`[smtpSender] SMTP send error (${c.host}:${c.port}):`, lastError);
      try { transporter.close(); } catch (e) {}
      // Jika masih ada config fallback, lanjut loop
    }
  }

  return { success: false, error: lastError };
}

/**
 * Verifikasi koneksi SMTP tanpa mengirim email (test credential).
 * Dipakai saat owner menambah sender untuk memastikan credential valid
 * SEBELUM disimpan ke database.
 *
 * Otomatis coba fallback config.
 *
 * @returns {Promise<{ success: boolean, error?: string }>}
 */
async function verifySMTP({ provider, email, credential }) {
  const prov = String(provider || '').toLowerCase();
  const cfg = SMTP_CONFIGS[prov];
  if (!cfg) {
    return { success: false, error: `Provider tidak dikenal: ${provider}` };
  }
  if (!email || !credential) {
    return { success: false, error: 'Email & credential wajib diisi.' };
  }

  let auth;
  try {
    auth = buildAuth(prov, email, credential);
  } catch (e) {
    return { success: false, error: e.message };
  }

  const configs = [cfg];
  if (cfg.fallback) configs.push({ ...cfg.fallback, authType: cfg.authType });

  let lastError = '';

  for (const c of configs) {
    const transporter = buildTransporter(c, auth, VERIFY_TIMEOUT_MS);
    try {
      await transporter.verify();
      transporter.close();
      return { success: true };
    } catch (err) {
      lastError = err.message || 'Verifikasi SMTP gagal.';
      console.error(`[smtpSender] verify error (${c.host}:${c.port}):`, lastError);
      try { transporter.close(); } catch (e) {}
    }
  }

  return { success: false, error: lastError };
}

module.exports = {
  SMTP_CONFIGS,
  sendViaSMTP,
  verifySMTP,
};
