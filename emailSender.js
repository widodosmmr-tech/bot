/**
 * emailSender.js
 * =========================================================================
 * Modul pengirim email menggunakan Resend Node.js SDK RESMI.
 *
 * INI BUKAN SIMULASI - menggunakan `new Resend(apiKey)` dan
 * `resend.emails.send(...)` sesuai dokumentasi Resend:
 *   https://resend.com/docs/send-with-nodejs
 *
 * Error handling:
 *   - Jika inisialisasi gagal (API key kosong) -> lempar error jelas.
 *   - Jika resend.emails.send() melempar error -> ditangkap & diteruskan
 *     ke caller agar bot bisa memberi feedback ke user.
 *   - Resend SDK dapat melempar error dengan field `error` atau melempar
 *     instance error biasa; keduanya ditangani.
 * =========================================================================
 */
const { Resend } = require('resend');
const { config } = require('./config');

// Inisialisasi client Resend sekali saat modul dimuat.
// API key dibaca dari environment (RESEND_API_KEY).
if (!config.resendApiKey) {
  throw new Error(
    'RESEND_API_KEY belum di-set. Isi di file .env (lihat .env.example).'
  );
}
const resend = new Resend(config.resendApiKey);

/**
 * Kirim email banding OTP ke WhatsApp support via Resend.
 *
 * @param {object} params
 * @param {string} params.from      - alamat pengirim acak (user.xxx@domain)
 * @param {string} params.subject   - subject email
 * @param {string} params.body      - isi email (plain text)
 * @returns {Promise<{ success: boolean, id?: string, error?: string }>}
 */
async function sendAppealEmail({ from, subject, body }) {
  try {
    const { data, error } = await resend.emails.send({
      from: from,
      to: [config.whatsappSupportEmail],
      subject: subject,
      text: body,
      // 'reply_to' di-set ke alamat acak yang sama, sehingga balasan
      // dari WhatsApp akan ditujukan ke alamat acak -> masuk catch-all -> Gmail.
      reply_to: from,
    });

    // Resend SDK mengembalikan { data, error }. Jika error ada, kirim gagal.
    if (error) {
      console.error('[emailSender] Resend error:', error);
      return {
        success: false,
        error:
          (error && (error.message || error.name)) ||
          'Unknown Resend error',
      };
    }

    // Sukses: data.id berisi ID email dari Resend
    return {
      success: true,
      id: data && data.id ? data.id : null,
    };
  } catch (err) {
    // Tangani exception (network error, API key invalid, rate limit, dll)
    console.error('[emailSender] Exception saat mengirim email:', err);
    return {
      success: false,
      error: err.message || 'Exception saat mengirim email via Resend',
    };
  }
}

module.exports = { sendAppealEmail };

