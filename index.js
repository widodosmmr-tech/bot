/**
 * index.js  —  MAIN ENTRY POINT
 * =========================================================================
 * Telegram bot (grammY) untuk mengirim email banding OTP WhatsApp.
 *
 * DUA METODE PENIRIMAN:
 *   Metode 1 — Resend (lama)  : generate alamat acak @<domain>, kirim via
 *                                Resend SDK. Butuh RESEND_API_KEY.
 *   Metode 2 — SMTP (baru)    : kirim via akun email sungguhana (Gmail,
 *                                Yahoo, Zoho, Outlook OAuth2) yang didaftarkan
 *                                owner. Setiap sender hanya boleh kirim 1x/24 jam
 *                                (cooldown). Jika tidak ada sender free -> bot
 *                                merespon "Sender tidak ada saat ini, tunggu
 *                                hingga cooldown."
 *
 * ALUR UTAMA:
 *   /start  ->  AUTO-DETECT role:
 *     - OWNER       -> menu lengkap
 *     - USER BIASA  -> menu user
 *
 *   User klik "Fix" -> minta nomor WA -> state AWAITING_NUMBER
 *   User kirim nomor -> validasi -> state AWAITING_METHOD
 *     -> Tampilkan 2 tombol: "Metode 1 (Resend)" | "Metode 2 (SMTP)"
 *   User pilih metode:
 *     - Metode 1: generate fromEmail -> sendAppealEmail (Resend)
 *     - Metode 2: getAvailableSender() dari DB -> sendViaSMTP -> markSent
 *
 *   Owner klik "Kelola Sender" -> sub-menu: Tambah | Lihat | Hapus Sender
 *     - Tambah Sender: pilih provider -> email -> credential
 *       *** CREDENTIAL DI-TEST DULU via verifySMTP() sebelum disimpan ***
 *
 * FITUR "MAX UPGRADE":
 *   1. Test credential sebelum simpan (verifySMTP + fallback config)
 *   2. Chat rapi: hapus pesan bot sebelumnya sebelum kirim yang baru
 *   3. Semua notif dibungkus <blockquote> (HTML parse_mode)
 *   4. Tombol menu berwarna (grammY .primary() / .success() / .danger())
 *   5. Icon emoji lebih hidup & ekspresif
 * =========================================================================
 */

const { Bot, Keyboard, GrammyError, HttpError } = require('grammy');
const { config, validateConfig, setSupportEmail } = require('./config');
const {
  STATES,
  getSession,
  setState,
  getState,
  isState,
  resetSession,
  trackBotMessage,
  consumeBotMessages,
} = require('./session');
const { pickRandomTemplate } = require('./templates');
const { generateFromEmail } = require('./emailGenerator');
const { sendAppealEmail } = require('./emailSender');
const { sendViaSMTP, verifySMTP } = require('./smtpSender');
const senderDb = require('./senderDb');
const replyMonitor = require('./replyMonitor');

// =========================================================================
//  Validasi konfigurasi sebelum mulai
// =========================================================================
try {
  validateConfig();
} catch (e) {
  console.error('❌ Konfigurasi tidak valid:\n' + e.message);
  process.exit(1);
}

// Muat database sender SMTP
senderDb.setDbPath(config.senderDbPath);
senderDb.load();

// =========================================================================
//  Inisialisasi bot grammY
// =========================================================================
const bot = new Bot(config.botToken);

// =========================================================================
//  HELPER: HTML escape (untuk parse_mode HTML agar aman dari injeksi)
// =========================================================================
function escHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// =========================================================================
//  HELPER: Bungkus teks dalam blockquote HTML
//  Memakai <blockquote> agar tampil rapi & ter-indent di Telegram.
// =========================================================================
function bq(htmlContent) {
  return `<blockquote>${htmlContent}</blockquote>`;
}

// =========================================================================
//  HELPER: Hapus pesan bot sebelumnya, lalu kirim pesan baru + track ID
//
//  Ini inti fitur "chat rapi": setiap kali bot kirim notif baru,
//  pesan bot sebelumnya dihapus dari chat Telegram.
//
//  Pesan selalu dibungkus <blockquote>.
//  reply_markup (keyboard) opsional.
// =========================================================================
async function sendClean(ctx, htmlContent, options = {}) {
  const chatId = ctx.chat.id;

  // 1. Hapus pesan bot sebelumnya
  const oldIds = consumeBotMessages(chatId);
  for (const msgId of oldIds) {
    try {
      await ctx.api.deleteMessage(chatId, msgId);
    } catch (e) {
      // Pesan mungkin sudah dihapus user / terlalu lama — abaikan
    }
  }

  // 2. Bungkus dalam blockquote
  const text = bq(htmlContent);

  // 3. Kirim pesan baru
  const sendOpts = { parse_mode: 'HTML' };
  if (options.reply_markup) sendOpts.reply_markup = options.reply_markup;
  if (options.disable_notification) sendOpts.disable_notification = true;

  const sent = await ctx.reply(text, sendOpts);

  // 4. Track ID pesan baru untuk dihapus nanti
  trackBotMessage(chatId, sent.message_id);

  return sent;
}

// =========================================================================
//  HELPER: Kirim pesan tanpa blockquote (untuk loading/transparan)
//  Tetap track ID & hapus pesan sebelumnya.
// =========================================================================
async function sendCleanPlain(ctx, text, options = {}) {
  const chatId = ctx.chat.id;

  const oldIds = consumeBotMessages(chatId);
  for (const msgId of oldIds) {
    try { await ctx.api.deleteMessage(chatId, msgId); } catch (e) {}
  }

  const sendOpts = { parse_mode: 'HTML' };
  if (options.reply_markup) sendOpts.reply_markup = options.reply_markup;

  const sent = await ctx.reply(text, sendOpts);
  trackBotMessage(chatId, sent.message_id);
  return sent;
}

// =========================================================================
//  HELPER: Validasi nomor WhatsApp
// =========================================================================
function validateWhatsAppNumber(raw) {
  if (!raw || typeof raw !== 'string') {
    return { valid: false, error: 'Nomor tidak boleh kosong.' };
  }
  let cleaned = raw.trim().replace(/[^\d+]/g, '');
  if (cleaned.startsWith('+')) cleaned = cleaned.substring(1);
  if (!/^\d+$/.test(cleaned)) {
    return { valid: false, error: 'Nomor hanya boleh berisi angka.' };
  }
  if (cleaned.length < 8 || cleaned.length > 15) {
    return { valid: false, error: 'Panjang nomor tidak valid (harus 8-15 digit).' };
  }
  return { valid: true, normalized: cleaned };
}

// =========================================================================
//  HELPER: Cek owner
// =========================================================================
function isOwner(chatId) {
  const id = String(chatId);
  return config.ownerIds.includes(id);
}

// =========================================================================
//  HELPER: Validasi email
// =========================================================================
function validateEmail(raw) {
  if (!raw || typeof raw !== 'string') {
    return { valid: false, error: 'Email tidak boleh kosong.' };
  }
  const email = raw.trim().toLowerCase();
  const emailRegex = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
  if (!emailRegex.test(email)) {
    return { valid: false, error: 'Format email tidak valid.' };
  }
  return { valid: true, email };
}

// =========================================================================
//  HELPER: Bangun menu utama DINAMIS berdasarkan role
//  Tombol berwarna: primary (biru) untuk aksi utama, success (hijau) untuk
//  aksi positif, danger (merah) untuk destruktif.
// =========================================================================
function buildMainMenu(chatId) {
  const keyboard = new Keyboard();

  // Baris 1: menu user (selalu tampil) — primary (biru) = aksi utama
  keyboard.text('🛠️ Fix').primary();
  keyboard.text('💎 Beli Premium').success();

  // Baris 2: menu OWNER
  if (isOwner(chatId)) {
    keyboard.row();
    keyboard.text('📨 Set to').primary();
    keyboard.text('📨 Kelola Sender').primary();
    keyboard.row();
    keyboard.text('ℹ️ Info Email');
  }

  return keyboard.resized();
}

// =========================================================================
//  HELPER: Bangun keyboard pilihan metode
//  Metode 1 = primary (biru), Metode 2 = success (hijau), Kembali = default
// =========================================================================
function buildMethodKeyboard() {
  const kb = new Keyboard();
  kb.text('1️⃣ Metode 1 (Resend)').primary();
  kb.text('2️⃣ Metode 2 (SMTP)').success();
  kb.row();
  kb.text('↩️ Kembali').danger();
  return kb.resized();
}

// =========================================================================
//  HELPER: Bangun keyboard pilihan provider SMTP (owner)
// =========================================================================
function buildProviderKeyboard() {
  const kb = new Keyboard();
  kb.text('🔷 Gmail').primary();
  kb.text('🟣 Yahoo').primary();
  kb.row();
  kb.text('🟠 Zoho').primary();
  kb.text('🔵 Outlook').primary();
  kb.row();
  kb.text('↩️ Batal').danger();
  return kb.resized();
}

// =========================================================================
//  HELPER: Bangun keyboard menu Kelola Sender
//  Tambah = success (hijau), Hapus = danger (merah)
// =========================================================================
function buildSenderMenuKeyboard() {
  const kb = new Keyboard();
  kb.text('➕ Tambah Sender').success();
  kb.text('📋 Lihat Sender').primary();
  kb.row();
  kb.text('🗑️ Hapus Sender').danger();
  kb.text('↩️ Menu Utama');
  return kb.resized();
}

// =========================================================================
//  HELPER: Kirim email & mulai monitoring (dipakai kedua metode)
// =========================================================================
async function doSendAndMonitor(ctx, { whatsappNumber, tpl, sendFn, methodLabel }) {
  const chatId = ctx.chat.id;

  // Pesan loading — dibungkus blockquote
  await sendClean(ctx, '⏳ <b>Sedang mengirim email banding</b>\n\nMohon tunggu sebentar…');

  const sendResult = await sendFn();

  if (!sendResult.success) {
    await sendClean(
      ctx,
      '❌ <b>Gagal mengirim email banding</b> (' + escHtml(methodLabel) + ')\n\n' +
      'Error: <code>' + escHtml(sendResult.error) + '</code>\n\n' +
      'Silakan coba lagi dengan menekan <b>🛠️ Fix</b>.',
      { reply_markup: buildMainMenu(chatId) }
    );
    resetSession(chatId);
    setState(chatId, STATES.AWAITING_NUMBER);
    return;
  }

  setState(chatId, STATES.AWAITING_REPLY, {
    whatsappNumber,
    sentAt: Date.now(),
    lastTemplateIndex: tpl.index,
    method: methodLabel,
  });

  await sendClean(
    ctx,
    '✅ <b>Email banding telah dikirim!</b>\n\n' +
    'Metode: ' + escHtml(methodLabel) + '\n' +
    '📬 <i>Menunggu balasan dari WhatsApp Support…</i>\n' +
    '<i>(timeout 2 menit)</i>'
  );

  console.log(
    `[bot] Email terkirim (${methodLabel}): chatId=${chatId}, number=${whatsappNumber}, ` +
      `template=#${tpl.index}, id=${sendResult.id || '-'}`
  );

  replyMonitor
    .startMonitoring({ chatId, fromEmail: null })
    .catch((e) => console.error('[bot] startMonitoring error:', e));
}

// =========================================================================
//  Daftarkan callback replyMonitor (dengan blockquote)
// =========================================================================
replyMonitor.setCallbacks({
  onReply: async (chatId) => {
    try {
      // Hapus pesan bot sebelumnya, lalu kirim sukses
      const oldIds = consumeBotMessages(chatId);
      for (const msgId of oldIds) {
        try { await bot.api.deleteMessage(chatId, msgId); } catch (e) {}
      }
      const sent = await bot.api.sendMessage(
        chatId,
        bq('✅ <b>Berhasil!</b>\n\nSilakan coba login kembali.'),
        { parse_mode: 'HTML' }
      );
      trackBotMessage(chatId, sent.message_id);
      console.log(`[bot] onReply: pesan sukses dikirim ke chatId=${chatId}`);
    } catch (e) {
      console.error(`[bot] onReply: gagal kirim ke chatId=${chatId}:`, e.message);
    }
  },
  onTimeout: async (chatId) => {
    try {
      const oldIds = consumeBotMessages(chatId);
      for (const msgId of oldIds) {
        try { await bot.api.deleteMessage(chatId, msgId); } catch (e) {}
      }
      const sent = await bot.api.sendMessage(
        chatId,
        bq('⏳ <b>Belum ada balasan.</b>\n\nSilakan ulangi kembali.'),
        { parse_mode: 'HTML' }
      );
      trackBotMessage(chatId, sent.message_id);
      console.log(`[bot] onTimeout: pesan timeout dikirim ke chatId=${chatId}`);
    } catch (e) {
      console.error(`[bot] onTimeout: gagal kirim ke chatId=${chatId}:`, e.message);
    }
  },
});

// =========================================================================
//  COMMAND /start
// =========================================================================
bot.command('start', async (ctx) => {
  const chatId = ctx.chat.id;
  resetSession(chatId);

  const keyboard = buildMainMenu(chatId);
  const owner = isOwner(chatId);

  if (owner) {
    const smtpCount = senderDb.count();
    await sendClean(
      ctx,
      '👋 <b>Selamat datang kembali, Owner!</b> 👑\n\n' +
      'Bot ini mengirim email banding ke WhatsApp Support untuk masalah ' +
      '<b>tidak bisa meminta kode OTP</b>.\n\n' +
      '📧 Email tujuan: <code>' + escHtml(config.whatsappSupportEmail) + '</code>\n' +
      '📨 Sender SMTP terdaftar: <b>' + smtpCount + '</b> akun\n\n' +
      '<b>Menu lengkap:</b>\n' +
      '• 🛠️ <b>Fix</b> — kirim email banding (pilih metode)\n' +
      '• 💎 <b>Beli Premium</b> — info langganan\n' +
      '• 📨 <b>Set to</b> — ganti email tujuan\n' +
      '• 📨 <b>Kelola Sender</b> — tambah/lihat/hapus SMTP\n' +
      '• ℹ️ <b>Info Email</b> — cek info email & sender',
      { reply_markup: keyboard }
    );
  } else {
    await sendClean(
      ctx,
      '👋 <b>Selamat datang di OTP Fix Bot!</b>\n\n' +
      'Bot ini mengirim email banding ke WhatsApp Support untuk masalah ' +
      '<b>tidak bisa meminta kode OTP</b>.\n\n' +
      'Klik tombol <b>🛠️ Fix</b> di bawah untuk memulai.',
      { reply_markup: keyboard }
    );
  }
});

// =========================================================================
//  HANDLER "🛠️ Fix" -> state AWAITING_NUMBER
// =========================================================================
bot.hears('🛠️ Fix', async (ctx) => {
  resetSession(ctx.chat.id);
  setState(ctx.chat.id, STATES.AWAITING_NUMBER);

  await sendClean(
    ctx,
    '📱 <b>Kirim Nomor WhatsApp</b>\n\n' +
    'Silakan kirim <b>nomor WhatsApp</b> Anda dalam format internasional.\n\n' +
    'Contoh: <code>6281234567890</code>'
  );
});

// =========================================================================
//  HANDLER "💎 Beli Premium"
// =========================================================================
bot.hears('💎 Beli Premium', async (ctx) => {
  const chatId = ctx.chat.id;
  resetSession(chatId);
  await sendClean(
    ctx,
    '💎 <b>Beli Premium</b>\n\n' +
    'Dapatkan akses penuh tanpa batas:\n' +
    '• ✅ Kirim email banding tanpa antrian\n' +
    '• ⚡ Prioritas proses tercepat\n' +
    '• 🛟 Support 24/7\n\n' +
    'Silakan hubungi admin untuk pembelian.\n\n' +
    'Klik <b>🛠️ Fix</b> untuk memakai fitur gratis, atau /start untuk kembali.',
    { reply_markup: buildMainMenu(chatId) }
  );
});

// =========================================================================
//  HANDLER "ℹ️ Info Email"
// =========================================================================
bot.hears('ℹ️ Info Email', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isOwner(chatId)) {
    await sendClean(ctx, '⛔ Menu ini khusus <b>Owner</b>.', {
      reply_markup: buildMainMenu(chatId),
    });
    return;
  }
  resetSession(chatId);

  const senders = senderDb.listSenders();
  let senderInfo;
  if (senders.length === 0) {
    senderInfo = '📭 Belum ada sender SMTP terdaftar.\nGunakan <b>📨 Kelola Sender</b> untuk menambah.';
  } else {
    const lines = senders.map((s, i) => {
      const status = s.free
        ? '✅ Free'
        : '⏳ Cooldown ' + escHtml(senderDb.formatDuration(s.remainingCooldownMs));
      return (i + 1) + '. [' + escHtml(s.provider) + '] ' + escHtml(s.email) +
        ' — ' + status + ' (terkirim ' + s.sentCount + 'x)';
    });
    senderInfo = lines.join('\n');
  }

  await sendClean(
    ctx,
    'ℹ️ <b>Info Email &amp; Sender</b>\n\n' +
    '📧 Email tujuan: <code>' + escHtml(config.whatsappSupportEmail) + '</code>\n\n' +
    '📨 Daftar Sender SMTP (' + senders.length + '):\n' + senderInfo,
    { reply_markup: buildMainMenu(chatId) }
  );
});

// =========================================================================
//  HANDLER "📨 Set to" -> ganti email tujuan
// =========================================================================
bot.hears('📨 Set to', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isOwner(chatId)) {
    await sendClean(ctx, '⛔ Menu ini khusus <b>Owner</b>.');
    return;
  }
  setState(chatId, STATES.AWAITING_SET_TO);
  await sendClean(
    ctx,
    '📨 <b>Set To — Ganti Email Tujuan</b>\n\n' +
    'Email tujuan saat ini: <code>' + escHtml(config.whatsappSupportEmail) + '</code>\n\n' +
    'Silakan kirim <b>alamat email baru</b> tujuan penerima.\n' +
    'Contoh: <code>support@whatsapp.com</code>\n\n' +
    'Kirim /cancel untuk membatalkan.'
  );
});

// =========================================================================
//  HANDLER "📨 Kelola Sender" -> sub-menu owner
// =========================================================================
bot.hears('📨 Kelola Sender', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isOwner(chatId)) {
    await sendClean(ctx, '⛔ Menu ini khusus <b>Owner</b>.');
    return;
  }
  resetSession(chatId);
  await sendClean(
    ctx,
    '📨 <b>Kelola Sender SMTP</b>\n\n' +
    'Pilih aksi:\n' +
    '• ➕ <b>Tambah Sender</b> — daftarkan akun email pengirim baru\n' +
    '• 📋 <b>Lihat Sender</b> — lihat daftar sender &amp; status cooldown\n' +
    '• 🗑️ <b>Hapus Sender</b> — hapus sender dari database',
    { reply_markup: buildSenderMenuKeyboard() }
  );
});

// =========================================================================
//  HANDLER sub-menu Kelola Sender
// =========================================================================
bot.hears('➕ Tambah Sender', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isOwner(chatId)) return;
  setState(chatId, STATES.AWAITING_SMTP_PROVIDER);
  await sendClean(
    ctx,
    '➕ <b>Tambah Sender</b>\n\n' +
    'Pilih provider email:\n' +
    '• 🔷 <b>Gmail</b> — app password (smtp.gmail.com)\n' +
    '• 🟣 <b>Yahoo</b> — app password (smtp.mail.yahoo.com)\n' +
    '• 🟠 <b>Zoho</b> — app password (smtp.zoho.com)\n' +
    '• 🔵 <b>Outlook</b> — OAuth 2.0 refresh token (smtp.office365.com)\n\n' +
    '🔒 <i>Credential akan di-TEST dulu sebelum disimpan untuk memastikan server menerima.</i>',
    { reply_markup: buildProviderKeyboard() }
  );
});

bot.hears('📋 Lihat Sender', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isOwner(chatId)) return;
  resetSession(chatId);
  const senders = senderDb.listSenders();
  if (senders.length === 0) {
    await sendClean(
      ctx,
      '📋 <b>Daftar Sender SMTP</b>\n\n' +
      '📭 Belum ada sender terdaftar.\n\n' +
      'SMTP saat ini <b>belum di-set</b>. User yang memilih Metode 2 akan ' +
      'melihat pesan "SMTP belum di-set".\n\n' +
      'Tambah sender via <b>➕ Tambah Sender</b>.',
      { reply_markup: buildSenderMenuKeyboard() }
    );
    return;
  }
  const lines = senders.map((s, i) => {
    const status = s.free
      ? '✅ Free'
      : '⏳ Cooldown ' + escHtml(senderDb.formatDuration(s.remainingCooldownMs));
    return (i + 1) + '. [' + escHtml(s.provider) + '] ' + escHtml(s.email) +
      '\n   ' + status + ' | terkirim ' + s.sentCount + 'x | cred: <code>' +
      escHtml(s.credentialMasked) + '</code>\n   ID: <code>' + escHtml(s.id) + '</code>';
  });
  await sendClean(
    ctx,
    '📋 <b>Daftar Sender SMTP</b>\n\n' + lines.join('\n\n'),
    { reply_markup: buildSenderMenuKeyboard() }
  );
});

bot.hears('🗑️ Hapus Sender', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isOwner(chatId)) return;
  const senders = senderDb.listSenders();
  if (senders.length === 0) {
    resetSession(chatId);
    await sendClean(
      ctx,
      '🗑️ Tidak ada sender untuk dihapus.',
      { reply_markup: buildSenderMenuKeyboard() }
    );
    return;
  }
  setState(chatId, STATES.AWAITING_SMTP_REMOVE);
  const lines = senders.map((s, i) =>
    (i + 1) + '. [' + escHtml(s.provider) + '] ' + escHtml(s.email) +
    ' (ID: <code>' + escHtml(s.id) + '</code>)'
  );
  await sendClean(
    ctx,
    '🗑️ <b>Hapus Sender</b>\n\n' +
    'Salin &amp; kirim <b>ID</b> sender yang ingin dihapus:\n\n' +
    lines.join('\n') + '\n\n' +
    'Kirim /cancel untuk batal.'
  );
});

// =========================================================================
//  HANDLER pilihan provider saat Tambah Sender
// =========================================================================
const PROVIDER_MAP = {
  '🔷 Gmail': senderDb.PROVIDERS.GMAIL,
  '🟣 Yahoo': senderDb.PROVIDERS.YAHOO,
  '🟠 Zoho': senderDb.PROVIDERS.ZOHO,
  '🔵 Outlook': senderDb.PROVIDERS.OUTLOOK,
};

for (const [label, prov] of Object.entries(PROVIDER_MAP)) {
  bot.hears(label, async (ctx) => {
    const chatId = ctx.chat.id;
    if (!isState(chatId, STATES.AWAITING_SMTP_PROVIDER)) return;
    setState(chatId, STATES.AWAITING_SMTP_EMAIL, { smtpProvider: prov });

    // Panduan credential spesifik per provider (ditampilkan setelah email diinput)
    let credGuide;
    if (prov === 'gmail') {
      credGuide =
        '🔑 <b>Format credential Gmail — App Password</b>\n\n' +
        'Kirim <b>App Password</b> 16 karakter (tanpa spasi) dari Google.\n\n' +
        '<b>Cara dapatkan:</b>\n' +
        '1. Aktifkan 2-Step Verification di akun Google\n' +
        '2. Buka https://myaccount.google.com/apppasswords\n' +
        '3. Buat app password (pilih "Mail")\n' +
        '4. Salin 16 huruf yang muncul\n\n' +
        'Contoh input: <code>abcd efgh ijkl mnop</code>\n' +
        '<i>(boleh dengan atau tanpa spasi)</i>';
    } else if (prov === 'yahoo') {
      credGuide =
        '🔑 <b>Format credential Yahoo — App Password</b>\n\n' +
        'Kirim <b>App Password</b> dari Yahoo Account Security.\n\n' +
        '<b>Cara dapatkan:</b>\n' +
        '1. Login ke https://login.yahoo.com/account/security\n' +
        '2. Aktifkan Two-Step Verification\n' +
        '3. Klik "Generate app password" → pilih "Other app"\n' +
        '4. Salin password yang muncul\n\n' +
        'Contoh input: <code>abcdefghijklmnop</code>';
    } else if (prov === 'zoho') {
      credGuide =
        '🔑 <b>Format credential Zoho — App Password</b>\n\n' +
        'Kirim <b>App Password</b> dari Zoho Mail.\n\n' +
        '<b>Cara dapatkan:</b>\n' +
        '1. Login ke https://accounts.zoho.com → Security\n' +
        '2. Aktifkan MFA / Two-Factor Authentication\n' +
        '3. Buka "App-specific Passwords" → Generate New\n' +
        '4. Salin password yang muncul\n\n' +
        'Contoh input: <code>abcdefghijklmnop</code>';
    } else {
      // Outlook — OAuth 2.0
      credGuide =
        '🔑 <b>Format credential Outlook — OAuth 2.0</b>\n\n' +
        '⚠️ Outlook TIDAK menerima password biasa (basic auth sudah deprecated).\n' +
        'Wajib OAuth 2.0 dengan refresh token.\n\n' +
        '<b>Dua cara input:</b>\n\n' +
        '<b>CARA A — Kirim JSON lengkap (disarankan):</b>\n' +
        '<code>{"clientId":"ID-APP","clientSecret":"SECRET","refreshToken":"RT-XXXXX"}</code>\n\n' +
        '<b>CARA B — Kirim hanya refresh token (string):</b>\n' +
        '<code>RT-XXXXXXXXXXXXXXXXXX</code>\n' +
        '<i>(clientId &amp; clientSecret diambil dari env OUTLOOK_CLIENT_ID/SECRET)</i>\n\n' +
        '<b>Cara dapatkan (ringkas):</b>\n' +
        '1. Daftarkan app di https://portal.azure.com (App Registrations)\n' +
        '2. Tambah API permission: Office 365 Exchange Online → SMTP.Send (delegated) + offline_access\n' +
        '3. Dapatkan authorization code via browser, lalu tukar dengan refresh token\n' +
        '4. Refresh token inilah yang diinput ke bot';
    }
    getSession(chatId).credGuide = credGuide;

    const emailExample =
      prov === 'gmail' ? '<code>myaccount@gmail.com</code>' :
      prov === 'yahoo' ? '<code>myaccount@yahoo.com</code>' :
      prov === 'zoho' ? '<code>myaccount@zoho.com</code>' :
      '<code>myaccount@outlook.com</code>';

    await sendClean(
      ctx,
      '✏️ Provider terpilih: <b>' + escHtml(label) + '</b>\n\n' +
      'Sekarang kirim <b>alamat email</b> pengirim.\n\n' +
      'Contoh:\n' + emailExample
    );
  });
}

// =========================================================================
//  HANDLER "↩️ Kembali" / "↩️ Menu Utama" / "↩️ Batal"
// =========================================================================
bot.hears(['↩️ Kembali', '↩️ Menu Utama', '↩️ Batal'], async (ctx) => {
  const chatId = ctx.chat.id;
  resetSession(chatId);
  await sendClean(ctx, '↩️ <b>Kembali ke menu utama.</b>', {
    reply_markup: buildMainMenu(chatId),
  });
});

// =========================================================================
//  HANDLER pilihan metode (saat state AWAITING_METHOD)
// =========================================================================
bot.hears('1️⃣ Metode 1 (Resend)', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isState(chatId, STATES.AWAITING_METHOD)) return;
  const session = getSession(chatId);
  const whatsappNumber = session.whatsappNumber;
  if (!whatsappNumber) {
    resetSession(chatId);
    await sendClean(ctx, '⚠️ Sesi kedaluwarsa. Silakan mulai lagi dengan <b>🛠️ Fix</b>.', {
      reply_markup: buildMainMenu(chatId),
    });
    return;
  }

  if (!config.resendApiKey) {
    await sendClean(
      ctx,
      '⚠️ <b>Metode 1 (Resend) tidak aktif.</b>\n' +
      'RESEND_API_KEY belum di-set oleh owner.\n\n' +
      'Silakan pilih <b>2️⃣ Metode 2 (SMTP)</b> atau hubungi owner.',
      { reply_markup: buildMethodKeyboard() }
    );
    return;
  }

  const tpl = pickRandomTemplate(whatsappNumber);
  const fromEmail = generateFromEmail();

  await doSendAndMonitor(ctx, {
    whatsappNumber,
    tpl,
    methodLabel: 'Resend',
    sendFn: () => sendAppealEmail({ from: fromEmail, subject: tpl.subject, body: tpl.body }),
  });
});

bot.hears('2️⃣ Metode 2 (SMTP)', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isState(chatId, STATES.AWAITING_METHOD)) return;
  const session = getSession(chatId);
  const whatsappNumber = session.whatsappNumber;
  if (!whatsappNumber) {
    resetSession(chatId);
    await sendClean(ctx, '⚠️ Sesi kedaluwarsa. Silakan mulai lagi dengan <b>🛠️ Fix</b>.', {
      reply_markup: buildMainMenu(chatId),
    });
    return;
  }

  // Cek sender free dari database
  const { sender, reason, soonest, soonestRemaining } = senderDb.getAvailableSender();

  if (!sender) {
    if (reason === 'empty') {
      // Belum ada sender sama sekali
      await sendClean(
        ctx,
        '📭 <b>SMTP belum di-set.</b>\n\n' +
        'Belum ada akun email pengirim terdaftar di database.\n' +
        'Owner perlu menambah sender via menu <b>📨 Kelola Sender</b> → <b>➕ Tambah Sender</b>.\n\n' +
        'Atau sementara pakai <b>1️⃣ Metode 1 (Resend)</b>.',
        { reply_markup: buildMethodKeyboard() }
      );
    } else if (reason === 'cooldown' && soonest) {
      // Semua sender sedang cooldown
      const wait = escHtml(senderDb.formatDuration(soonestRemaining));
      await sendClean(
        ctx,
        '⏳ <b>Sender tidak ada saat ini, tunggu hingga cooldown.</b>\n\n' +
        'Semua sender sedang cooldown (1x kirim per 24 jam).\n' +
        'Sender paling cepat free: [' + escHtml(soonest.provider) + '] ' +
        escHtml(soonest.email) + ' dalam ~' + wait + '.\n\n' +
        'Silakan coba lagi nanti atau pilih <b>1️⃣ Metode 1 (Resend)</b>.',
        { reply_markup: buildMethodKeyboard() }
      );
    } else {
      // Fallback (jarang terjadi)
      await sendClean(
        ctx,
        '📭 <b>SMTP belum di-set atau tidak ada sender tersedia.</b>\n\n' +
        'Owner dapat menambah sender via <b>📨 Kelola Sender</b>.',
        { reply_markup: buildMethodKeyboard() }
      );
    }
    return; // tetap di AWAITING_METHOD, user bisa pilih metode lain
  }

  const tpl = pickRandomTemplate(whatsappNumber);

  await doSendAndMonitor(ctx, {
    whatsappNumber,
    tpl,
    methodLabel: 'SMTP ' + sender.provider + ' (' + sender.email + ')',
    sendFn: async () => {
      const result = await sendViaSMTP({
        provider: sender.provider,
        email: sender.email,
        credential: sender.credential,
        to: config.whatsappSupportEmail,
        subject: tpl.subject,
        body: tpl.body,
        replyTo: sender.email,
      });
      // Jika sukses, tandai sender sudah kirim (cooldown 24 jam mulai)
      if (result.success) {
        senderDb.markSent(sender.id);
      }
      return result;
    },
  });
});

// =========================================================================
//  COMMAND /cancel
// =========================================================================
bot.command('cancel', async (ctx) => {
  const chatId = ctx.chat.id;
  resetSession(chatId);
  await sendClean(ctx, '❌ <b>Aksi dibatalkan.</b>\nKlik <b>🛠️ Fix</b> untuk memulai.', {
    reply_markup: buildMainMenu(chatId),
  });
});

// =========================================================================
//  HANDLER pesan teks (state machine)
// =========================================================================
bot.on('message:text', async (ctx) => {
  const chatId = ctx.chat.id;
  const text = ctx.message.text || '';

  // --- AWAITING_SET_TO: owner ganti email tujuan ---
  if (isState(chatId, STATES.AWAITING_SET_TO)) {
    const emailCheck = validateEmail(text);
    if (!emailCheck.valid) {
      await sendClean(
        ctx,
        '⚠️ Email tidak valid: ' + escHtml(emailCheck.error) + '\n\n' +
        'Silakan kirim alamat email yang benar, atau /cancel untuk batal.'
      );
      return;
    }
    const newEmail = emailCheck.email;
    const updated = setSupportEmail(newEmail);
    if (!updated) {
      await sendClean(ctx, '❌ Gagal mengupdate email tujuan. Silakan coba lagi atau /cancel.');
      return;
    }
    resetSession(chatId);
    await sendClean(
      ctx,
      '✅ <b>Email tujuan berhasil diubah!</b>\n\n' +
      '📧 Email tujuan baru: <code>' + escHtml(config.whatsappSupportEmail) + '</code>',
      { reply_markup: buildMainMenu(chatId) }
    );
    console.log(`[bot] Owner (chatId=${chatId}) mengubah email tujuan -> ${config.whatsappSupportEmail}`);
    return;
  }

  // --- AWAITING_SMTP_EMAIL: owner input email sender ---
  if (isState(chatId, STATES.AWAITING_SMTP_EMAIL)) {
    const emailCheck = validateEmail(text);
    if (!emailCheck.valid) {
      await sendClean(
        ctx,
        '⚠️ ' + escHtml(emailCheck.error) + '\n\n' +
        'Silakan kirim alamat email yang benar, atau /cancel untuk batal.'
      );
      return;
    }
    setState(chatId, STATES.AWAITING_SMTP_CRED, { smtpEmail: emailCheck.email });
    const session = getSession(chatId);
    await sendClean(
      ctx,
      session.credGuide || '🔑 Kirim <b>credential</b> (app password / refresh token) untuk email ini.'
    );
    return;
  }

  // --- AWAITING_SMTP_CRED: owner input credential ---
  // *** INTI FITUR "MAX UPGRADE": TEST CREDENTIAL SEBELUM DISIMPAN ***
  if (isState(chatId, STATES.AWAITING_SMTP_CRED)) {
    const session = getSession(chatId);
    const provider = session.smtpProvider;
    const email = session.smtpEmail;
    const credential = text.trim();
    if (!credential) {
      await sendClean(
        ctx,
        '⚠️ Credential tidak boleh kosong.\nKirim app password / refresh token, atau /cancel.'
      );
      return;
    }

    // ================================================================
    //  STEP 1: Kirim pesan "sedang testing credential"
    // ================================================================
    await sendClean(
      ctx,
      '🔬 <b>Testing credential…</b>\n\n' +
      'Sedang menghubungi server SMTP ' + escHtml(provider.toUpperCase()) +
      ' untuk memverifikasi email &amp; app password.\n' +
      '<i>Mohon tunggu, ini bisa memakan beberapa detik.</i>'
    );

    // ================================================================
    //  STEP 2: Panggil verifySMTP — test koneksi + auth ke server
    //  verifySMTP otomatis coba fallback (465 SSL → 587 STARTTLS)
    // ================================================================
    let verifyResult;
    try {
      verifyResult = await verifySMTP({ provider, email, credential });
    } catch (e) {
      verifyResult = { success: false, error: e.message || 'Error tak terduga saat verifikasi.' };
    }

    // ================================================================
    //  STEP 3: Jika test GAGAL → tampilkan error, JANGAN simpan
    //  Owner bisa input ulang credential
    // ================================================================
    if (!verifyResult.success) {
      console.error(`[bot] verifySMTP gagal untuk [${provider}] ${email}: ${verifyResult.error}`);
      await sendClean(
        ctx,
        '❌ <b>Verifikasi credential GAGAL!</b>\n\n' +
        'Email &amp; app password <b>tidak diterima</b> oleh server ' +
        escHtml(provider.toUpperCase()) + '.\n\n' +
        'Detail error:\n<code>' + escHtml(verifyResult.error) + '</code>\n\n' +
        '<b>Possible causes:</b>\n' +
        '• App password salah / sudah expired\n' +
        '• Email belum aktifkan 2FA / App Password\n' +
        '• Provider memblokir koneksi (firewall)\n' +
        '• Koneksi timeout (coba lagi)\n\n' +
        'Silakan kirim <b>credential yang benar</b>, atau /cancel untuk batal.',
        { reply_markup: buildProviderKeyboard() }
      );
      // Tetap di AWAITING_SMTP_CRED agar owner bisa input ulang credential
      // tanpa harus ulang dari pilih provider + email
      return;
    }

    // ================================================================
    //  STEP 4: Jika test SUKSES → simpan ke database
    // ================================================================
    const result = senderDb.addSender({ provider, email, credential });
    if (!result.success) {
      await sendClean(
        ctx,
        '✅ Credential valid, tetapi gagal menyimpan ke database: ' +
        escHtml(result.error) + '\n\nSilakan coba lagi atau /cancel.',
        { reply_markup: buildSenderMenuKeyboard() }
      );
      return;
    }

    resetSession(chatId);
    await sendClean(
      ctx,
      '✅ <b>Sender terverifikasi &amp; disimpan!</b>\n\n' +
      '🔬 Credential berhasil di-test dan diterima server.\n\n' +
      '• Provider: <b>' + escHtml(provider) + '</b>\n' +
      '• Email: <code>' + escHtml(email) + '</code>\n' +
      '• Status: 🟢 Free (siap kirim)\n\n' +
      'Sender ini bisa kirim 1x per 24 jam.',
      { reply_markup: buildSenderMenuKeyboard() }
    );
    console.log(`[bot] Owner menambah sender (TERVERIFIKASI): [${provider}] ${email}`);
    return;
  }

  // --- AWAITING_SMTP_REMOVE: owner input ID sender untuk dihapus ---
  if (isState(chatId, STATES.AWAITING_SMTP_REMOVE)) {
    const id = text.trim();
    const removed = senderDb.removeSender(id);
    if (!removed) {
      await sendClean(
        ctx,
        '❌ Sender dengan ID <code>' + escHtml(id) + '</code> tidak ditemukan.\n\n' +
        'Kirim ID yang benar, atau /cancel untuk batal.'
      );
      return;
    }
    resetSession(chatId);
    await sendClean(
      ctx,
      '🗑️ Sender <code>' + escHtml(id) + '</code> berhasil dihapus.',
      { reply_markup: buildSenderMenuKeyboard() }
    );
    console.log(`[bot] Owner menghapus sender: ${id}`);
    return;
  }

  // --- AWAITING_NUMBER: user kirim nomor WA ---
  if (isState(chatId, STATES.AWAITING_NUMBER)) {
    const validation = validateWhatsAppNumber(text);
    if (!validation.valid) {
      await sendClean(
        ctx,
        '⚠️ Nomor tidak valid: ' + escHtml(validation.error) + '\n\n' +
        'Silakan kirim nomor WhatsApp yang benar.'
      );
      return;
    }
    const whatsappNumber = validation.normalized;
    setState(chatId, STATES.AWAITING_METHOD, { whatsappNumber });

    await sendClean(
      ctx,
      '✅ <b>Nomor diterima!</b>\n\n' +
      '📱 <code>' + escHtml(whatsappNumber) + '</code>\n\n' +
      'Pilih <b>metode pengiriman</b>:\n' +
      '• 1️⃣ <b>Metode 1 (Resend)</b> — alamat acak, lama\n' +
      '• 2️⃣ <b>Metode 2 (SMTP)</b> — akun sungguhan, 1x/24 jam per sender',
      { reply_markup: buildMethodKeyboard() }
    );
    return;
  }

  // --- Default: user kirim teks acak ---
  if (!isState(chatId, STATES.AWAITING_REPLY) && !isState(chatId, STATES.AWAITING_METHOD)) {
    await sendClean(ctx, 'Klik <b>🛠️ Fix</b> untuk memulai, atau kirim /start.', {
      reply_markup: buildMainMenu(chatId),
    });
  } else if (isState(chatId, STATES.AWAITING_REPLY)) {
    await sendClean(
      ctx,
      '⏳ Email banding sudah dikirim.\n\n' +
      'Sedang menunggu balasan dari WhatsApp Support (maks 2 menit). Mohon tunggu…'
    );
  }
  // Jika AWAITING_METHOD dan teks bukan tombol metode -> beri panduan
  if (isState(chatId, STATES.AWAITING_METHOD)) {
    await sendClean(
      ctx,
      'Silakan pilih <b>1️⃣ Metode 1 (Resend)</b> atau <b>2️⃣ Metode 2 (SMTP)</b> di bawah.',
      { reply_markup: buildMethodKeyboard() }
    );
  }
});

// =========================================================================
//  Graceful shutdown
// =========================================================================
async function shutdown(signal) {
  console.log(`\n[bot] Menerima sinyal ${signal}. Menutup bot...`);
  try {
    replyMonitor.stopAllMonitoring();
    await bot.stop();
  } catch (e) {
    console.error('[bot] Error saat shutdown:', e);
  }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// =========================================================================
//  Error handler global
// =========================================================================
bot.catch((err) => {
  const e = err.error;
  if (e instanceof GrammyError) {
    console.error('[bot] GrammyError:', e.message);
  } else if (e instanceof HttpError) {
    console.error('[bot] HttpError:', e.message);
  } else {
    console.error('[bot] Unknown error:', e);
  }
});

// =========================================================================
//  START BOT
// =========================================================================
(async () => {
  try {
    await replyMonitor.initMonitoring();
    await bot.start({
      onStart: (botInfo) => {
        console.log(`✅ Bot berjalan: @${botInfo.username} (id: ${botInfo.id})`);
        console.log(`   Mode monitoring email: ${config.emailMonitorMode}`);
        console.log(`   Domain pengirim: ${config.senderDomain}`);
        console.log(`   Email tujuan: ${config.whatsappSupportEmail}`);
        console.log(`   Sender SMTP terdaftar: ${senderDb.count()}`);
        console.log(`   Resend (Metode 1): ${config.resendApiKey ? 'AKTIF' : 'NONAKTIF (tidak ada API key)'}`);
        console.log(
          `   Owner terdaftar: ${config.ownerIds.length > 0 ? config.ownerIds.join(', ') : '(belum di-set)'}`
        );
        console.log(`   ✨ Max Upgrade: credential testing + blockquote + colored buttons + chat cleanup`);
      },
    });
  } catch (e) {
    console.error('❌ Gagal start bot:', e);
    process.exit(1);
  }
})();
