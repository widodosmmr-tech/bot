/**
 * session.js
 * =========================================================================
 * Sistem temporary session/state IN-MEMORY untuk melacak data per user
 * (berdasarkan chat ID Telegram).
 *
 * Struktur session per chatId:
 *   {
 *     state:            'IDLE' | 'AWAITING_NUMBER' | 'AWAITING_REPLY' | 'AWAITING_SET_TO',
 *     whatsappNumber:   string  - nomor WA user (setelah divalidasi),
 *     fromEmail:         string  - alamat pengirim acak yang dipakai,
 *     sentAt:            number  - timestamp email dikirim (Date.now()),
 *     replyTimer:        NodeJS.Timeout - handle timer timeout 2 menit,
 *     lastTemplateIndex: number  - index template yang terakhir dipakai (debug),
 *   }
 *
 * Catatan: Karena in-memory, state akan hilang saat proses bot restart.
 * Untuk persistensi permanen, ganti dengan Redis/DB (lihat catatan di bawah).
 * =========================================================================
 */

// Map<chatId, sessionObject>
const sessions = new Map();

// State yang mungkin
const STATES = Object.freeze({
  IDLE: 'IDLE', // user belum melakukan apa-apa / sudah direset
  AWAITING_NUMBER: 'AWAITING_NUMBER', // menunggu user kirim nomor WA
  AWAITING_METHOD: 'AWAITING_METHOD', // user sudah input nomor, pilih metode 1/2
  AWAITING_REPLY: 'AWAITING_REPLY', // email sudah dikirim, menunggu balasan
  AWAITING_SET_TO: 'AWAITING_SET_TO', // owner: menunggu input alamat email tujuan baru

  // --- Owner: Kelola Sender SMTP ---
  AWAITING_SMTP_PROVIDER: 'AWAITING_SMTP_PROVIDER', // owner: pilih provider saat add sender
  AWAITING_SMTP_EMAIL: 'AWAITING_SMTP_EMAIL', // owner: input email sender
  AWAITING_SMTP_CRED: 'AWAITING_SMTP_CRED', // owner: input app password / refresh token
  AWAITING_SMTP_REMOVE: 'AWAITING_SMTP_REMOVE', // owner: pilih ID sender yang akan dihapus
});

/**
 * Buat / ambil session untuk sebuah chatId.
 * @param {number|string} chatId
 * @returns {object} session object
 */
function getSession(chatId) {
  const key = String(chatId);
  if (!sessions.has(key)) {
    sessions.set(key, {
      state: STATES.IDLE,
      whatsappNumber: null,
      fromEmail: null,
      sentAt: null,
      replyTimer: null,
      lastTemplateIndex: null,
      // Track ID pesan bot terakhir agar bisa dihapus saat kirim pesan baru (chat rapi)
      lastBotMessageIds: [],
      // Track ID pesan instruksi keyboard sebelumnya agar bisa dihapus
      lastKeyboardMessageIds: [],
    });
  }
  return sessions.get(key);
}

/**
 * Update state session.
 * @param {number|string} chatId
 * @param {string} newState - salah satu nilai STATES
 * @param {object} extra - field tambahan untuk di-merge (whatsappNumber, fromEmail, dll)
 */
function setState(chatId, newState, extra = {}) {
  const session = getSession(chatId);
  session.state = newState;
  Object.assign(session, extra);
  return session;
}

/**
 * Ambil state saat ini.
 * @param {number|string} chatId
 * @returns {object|null} session object atau null
 */
function getState(chatId) {
  return getSession(String(chatId));
}

/**
 * Cek apakah user berada pada state tertentu.
 * @param {number|string} chatId
 * @param {string} state
 * @returns {boolean}
 */
function isState(chatId, state) {
  const session = getState(chatId);
  return session && session.state === state;
}

/**
 * Reset session user ke IDLE dan BERSIHKAN timer timeout yang masih aktif
 * (mencegah memory leak & double-fire).
 * @param {number|string} chatId
 */
function resetSession(chatId) {
  const key = String(chatId);
  const session = sessions.get(key);
  if (session) {
    // Penting: clear timer yang masih berjalan agar tidak trigger ganda
    if (session.replyTimer) {
      clearTimeout(session.replyTimer);
      session.replyTimer = null;
    }
    // Bersihkan tracking pesan (tidak dihapus dari Telegram di sini —
    // pemanggil bertanggung jawab menghapus pesan via consumeBotMessages)
    session.lastBotMessageIds = [];
    session.lastKeyboardMessageIds = [];
    sessions.delete(key);
  }
}

/**
 * Catat ID pesan bot yang baru dikirim agar bisa dihapus nanti (chat rapi).
 * Maksimal simpan 10 ID terakhir agar tidak memory bengkak.
 * @param {number|string} chatId
 * @param {number} messageId - ID pesan Telegram yang akan dilacak
 */
function trackBotMessage(chatId, messageId) {
  if (!messageId) return;
  const session = getSession(chatId);
  if (!Array.isArray(session.lastBotMessageIds)) {
    session.lastBotMessageIds = [];
  }
  session.lastBotMessageIds.push(messageId);
  // Batasi hanya 10 ID terakhir
  if (session.lastBotMessageIds.length > 10) {
    session.lastBotMessageIds = session.lastBotMessageIds.slice(-10);
  }
}

/**
 * Ambil & hapus daftar ID pesan bot terakhir untuk chat ini.
 * Dipanggil saat akan menghapus pesan lama sebelum kirim pesan baru.
 * @param {number|string} chatId
 * @returns {number[]} array message ID yang harus dihapus
 */
function consumeBotMessages(chatId) {
  const session = getSession(chatId);
  const ids = Array.isArray(session.lastBotMessageIds) ? session.lastBotMessageIds : [];
  session.lastBotMessageIds = [];
  return ids;
}

module.exports = {
  sessions,
  STATES,
  getSession,
  setState,
  getState,
  isState,
  resetSession,
  trackBotMessage,
  consumeBotMessages,
};
