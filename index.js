/**
 * index.js  —  MAIN ENTRY POINT
 * =========================================================================
 * Telegram bot (grammY) untuk mengirim email banding OTP WhatsApp.
 *
 * DUA METODE PENIRIMAN:
 *   Metode 1 — Resend (lama)  : generate alamat acak @<domain>, kirim via
 *                                Resend SDK. Butuh RESEND_API_KEY.
 *   Metode 2 — SMTP (baru)    : kirim via akun email sungguhan (Gmail,
 *                                Yahoo, Zoho, Outlook OAuth2) yang didaftarkan
 *                                owner. Setiap sender hanya boleh kirim 1x/24 jam
 *                                (cooldown). Jika tidak ada sender free -> bot
 *                                merespon "Sender tidak ada saat ini, tunggu
 *                                hingga cooldown."
 *
 * ALUR UTAMA:
 *   /start  ->  AUTO-DETECT role:
 *     - OWNER       -> menu lengkap: 🛠️ Fix | 💎 Beli Premium | 📨 Set to | 📨 Kelola Sender | ℹ️ Info Email
 *     - USER BIASA  -> menu user:    🛠️ Fix | 💎 Beli Premium
 *
 *   User klik "🛠️ Fix" -> minta nomor WA -> state AWAITING_NUMBER
 *   User kirim nomor -> validasi -> state AWAITING_METHOD
 *     -> Tampilkan 2 tombol: "Metode 1 (Resend)" | "Metode 2 (SMTP)"
 *   User pilih metode:
 *     - Metode 1: generate fromEmail -> sendAppealEmail (Resend)
 *     - Metode 2: getAvailableSender() dari DB -> sendViaSMTP -> markSent
 *                 Jika tidak ada free -> "Sender tidak ada saat ini, tunggu cooldown"
 *
 *   Owner klik "📨 Kelola Sender" -> sub-menu: Tambah Sender | Lihat Sender | Hapus Sender
 *     - Tambah Sender: pilih provider (Gmail/Yahoo/Zoho/Outlook) -> email -> credential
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
//  Daftarkan callback replyMonitor
// =========================================================================
replyMonitor.setCallbacks({
  onReply: async (chatId) => {
    try {
      await bot.api.sendMessage(
        chatId,
        '✅ *Berhasil*, silahkan coba login kembali.',
        { parse_mode: 'Markdown' }
      );
      console.log(`[bot] onReply: pesan sukses dikirim ke chatId=${chatId}`);
    } catch (e) {
      console.error(`[bot] onReply: gagal kirim ke chatId=${chatId}:`, e.message);
    }
  },
  onTimeout: async (chatId) => {
    try {
      await bot.api.sendMessage(
        chatId,
        '⏳ Belum ada balasan. *Silahkan ulangi kembali.*',
        { parse_mode: 'Markdown' }
      );
      console.log(`[bot] onTimeout: pesan timeout dikirim ke chatId=${chatId}`);
    } catch (e) {
      console.error(`[bot] onTimeout: gagal kirim ke chatId=${chatId}:`, e.message);
    }
  },
});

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
// =========================================================================
function buildMainMenu(chatId) {
  const keyboard = new Keyboard();

  // Baris 1: menu user (selalu tampil)
  keyboard.text('🛠️ Fix');
  keyboard.text('💎 Beli Premium');

  // Baris 2: menu OWNER
  if (isOwner(chatId)) {
    keyboard.row();
    keyboard.text('📨 Set to');
    keyboard.text('📨 Kelola Sender');
    keyboard.row();
    keyboard.text('ℹ️ Info Email');
  }

  return keyboard.resized();
}

// =========================================================================
//  HELPER: Bangun keyboard pilihan metode (inline)
// =========================================================================
function buildMethodKeyboard() {
  const kb = new Keyboard();
  kb.text('1️⃣ Metode 1 (Resend)');
  kb.text('2️⃣ Metode 2 (SMTP)');
  kb.row();
  kb.text('🔙 Kembali');
  return kb.resized();
}

// =========================================================================
//  HELPER: Bangun keyboard pilihan provider SMTP (owner)
// =========================================================================
function buildProviderKeyboard() {
  const kb = new Keyboard();
  kb.text('🟦 Gmail');
  kb.text('🟪 Yahoo');
  kb.row();
  kb.text('🟧 Zoho');
  kb.text('🔵 Outlook');
  kb.row();
  kb.text('🔙 Batal');
  return kb.resized();
}

// =========================================================================
//  HELPER: Bangun keyboard menu Kelola Sender
// =========================================================================
function buildSenderMenuKeyboard() {
  const kb = new Keyboard();
  kb.text('➕ Tambah Sender');
  kb.text('📋 Lihat Sender');
  kb.row();
  kb.text('🗑️ Hapus Sender');
  kb.text('🔙 Menu Utama');
  return kb.resized();
}

// =========================================================================
//  HELPER: Kirim email & mulai monitoring (dipakai kedua metode)
// =========================================================================
async function doSendAndMonitor(ctx, { whatsappNumber, tpl, sendFn, methodLabel }) {
  const chatId = ctx.chat.id;
  await ctx.reply('⏳ Sedang mengirim email banding, mohon tunggu...');

  const sendResult = await sendFn();

  if (!sendResult.success) {
    await ctx.reply(
      `❌ Gagal mengirim email banding (${methodLabel}).\nError: ${sendResult.error}\n\n` +
        `Silahkan coba lagi dengan menekan *🛠️ Fix*.`,
      { parse_mode: 'Markdown' }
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

  await ctx.reply(
    `✅ Email banding telah dikirim ke WhatsApp Support via ${methodLabel}.\n\n` +
      `📬 Menunggu balasan... (timeout 2 menit)`,
    { parse_mode: 'Markdown' }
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
//  COMMAND /start
// =========================================================================
bot.command('start', async (ctx) => {
  const chatId = ctx.chat.id;
  resetSession(chatId);

  const keyboard = buildMainMenu(chatId);
  const owner = isOwner(chatId);

  if (owner) {
    const smtpCount = senderDb.count();
    await ctx.reply(
      '👋 Selamat datang kembali, *Owner*! 👑\n\n' +
        'Bot ini mengirim email banding ke WhatsApp Support untuk masalah *tidak bisa meminta kode OTP*.\n\n' +
        `📧 Email tujuan saat ini: \`${config.whatsappSupportEmail}\`\n` +
        `📨 Sender SMTP terdaftar: ${smtpCount} akun\n\n` +
        'Menu lengkap:\n' +
        '• *🛠️ Fix* — kirim email banding (pilih metode)\n' +
        '• *💎 Beli Premium* — info langganan\n' +
        '• *📨 Set to* — ganti email tujuan penerima\n' +
        '• *📨 Kelola Sender* — tambah/lihat/hapus akun SMTP\n' +
        '• *ℹ️ Info Email* — cek info email tujuan & sender',
      { parse_mode: 'Markdown', reply_markup: keyboard }
    );
  } else {
    await ctx.reply(
      '👋 Selamat datang di *OTP Fix Bot*!\n\n' +
        'Bot ini mengirim email banding ke WhatsApp Support untuk masalah *tidak bisa meminta kode OTP*.\n\n' +
        'Klik tombol *🛠️ Fix* di bawah untuk memulai.',
      { parse_mode: 'Markdown', reply_markup: keyboard }
    );
  }
});

// =========================================================================
//  HANDLER "🛠️ Fix" -> state AWAITING_NUMBER
// =========================================================================
bot.hears('🛠️ Fix', async (ctx) => {
  resetSession(ctx.chat.id);
  setState(ctx.chat.id, STATES.AWAITING_NUMBER);

  await ctx.reply(
    '📱 Silahkan kirim *nomor WhatsApp* Anda (format internasional, contoh: 6281234567890).',
    { parse_mode: 'Markdown' }
  );
});

// =========================================================================
//  HANDLER "💎 Beli Premium"
// =========================================================================
bot.hears('💎 Beli Premium', async (ctx) => {
  const chatId = ctx.chat.id;
  resetSession(chatId);
  await ctx.reply(
    '💎 *Beli Premium*\n\n' +
      'Dapatkan akses penuh tanpa batas:\n' +
      '• ✓ Kirim email banding tanpa antrian\n' +
      '• ✓ Prioritas proses tercepat\n' +
      '• ✓ Support 24/7\n\n' +
      'Silahkan hubungi admin untuk pembelian.\n\n' +
      'Klik *🛠️ Fix* untuk memakai fitur gratis, atau /start untuk kembali.',
    { parse_mode: 'Markdown', reply_markup: buildMainMenu(chatId) }
  );
});

// =========================================================================
//  HANDLER "ℹ️ Info Email"
// =========================================================================
bot.hears('ℹ️ Info Email', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isOwner(chatId)) {
    await ctx.reply('⛔ Menu ini khusus *Owner*.', {
      parse_mode: 'Markdown', reply_markup: buildMainMenu(chatId),
    });
    return;
  }
  resetSession(chatId);

  const senders = senderDb.listSenders();
  let senderInfo;
  if (senders.length === 0) {
    senderInfo = 'Belum ada sender SMTP terdaftar.\nGunakan *📨 Kelola Sender* untuk menambah.';
  } else {
    const lines = senders.map((s, i) => {
      const status = s.free ? '✅ Free' : `⏳ Cooldown ${senderDb.formatDuration(s.remainingCooldownMs)}`;
      return `${i + 1}. [${s.provider}] ${s.email} — ${status} (terkirim ${s.sentCount}x)`;
    });
    senderInfo = lines.join('\n');
  }

  await ctx.reply(
    'ℹ️ *Info Email & Sender*\n\n' +
      `📧 Email tujuan: \`${config.whatsappSupportEmail}\`\n\n` +
      `📨 Daftar Sender SMTP (${senders.length}):\n${senderInfo}`,
    { parse_mode: 'Markdown', reply_markup: buildMainMenu(chatId) }
  );
});

// =========================================================================
//  HANDLER "📨 Set to" -> ganti email tujuan
// =========================================================================
bot.hears('📨 Set to', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isOwner(chatId)) {
    await ctx.reply('⛔ Menu ini khusus *Owner*.', { parse_mode: 'Markdown' });
    return;
  }
  setState(chatId, STATES.AWAITING_SET_TO);
  await ctx.reply(
    '📨 *Set To — Ganti Email Tujuan*\n\n' +
      `Email tujuan saat ini: \`${config.whatsappSupportEmail}\`\n\n` +
      'Silahkan kirim *alamat email baru* tujuan penerima (contoh: support@whatsapp.com).\n\n' +
      'Kirim /cancel untuk membatalkan.',
    { parse_mode: 'Markdown' }
  );
});

// =========================================================================
//  HANDLER "📨 Kelola Sender" -> sub-menu owner
// =========================================================================
bot.hears('📨 Kelola Sender', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isOwner(chatId)) {
    await ctx.reply('⛔ Menu ini khusus *Owner*.', { parse_mode: 'Markdown' });
    return;
  }
  resetSession(chatId);
  await ctx.reply(
    '📨 *Kelola Sender SMTP*\n\n' +
      'Pilih aksi:\n' +
      '• *➕ Tambah Sender* — daftarkan akun email pengirim baru\n' +
      '• *📋 Lihat Sender* — lihat daftar sender & status cooldown\n' +
      '• *🗑️ Hapus Sender* — hapus sender dari database',
    { parse_mode: 'Markdown', reply_markup: buildSenderMenuKeyboard() }
  );
});

// =========================================================================
//  HANDLER sub-menu Kelola Sender
// =========================================================================
bot.hears('➕ Tambah Sender', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isOwner(chatId)) return;
  setState(chatId, STATES.AWAITING_SMTP_PROVIDER);
  await ctx.reply(
    '➕ *Tambah Sender*\n\n' +
      'Pilih provider email:\n' +
      '• *🟦 Gmail* — app password (smtp.gmail.com)\n' +
      '• *🟪 Yahoo* — app password (smtp.mail.yahoo.com)\n' +
      '• *🟧 Zoho* — app password (smtp.zoho.com)\n' +
      '• *🔵 Outlook* — OAuth 2.0 refresh token (smtp.office365.com)',
    { parse_mode: 'Markdown', reply_markup: buildProviderKeyboard() }
  );
});

bot.hears('📋 Lihat Sender', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isOwner(chatId)) return;
  resetSession(chatId);
  const senders = senderDb.listSenders();
  if (senders.length === 0) {
    await ctx.reply(
      '📋 *Daftar Sender SMTP*\n\n' +
        '📭 Belum ada sender terdaftar.\n\n' +
        'SMTP saat ini *belum di-set*. User yang memilih Metode 2 akan ' +
        'melihat pesan "SMTP belum di-set".\n\n' +
        'Tambah sender via *➕ Tambah Sender*.',
      { parse_mode: 'Markdown', reply_markup: buildSenderMenuKeyboard() }
    );
    return;
  }
  const lines = senders.map((s, i) => {
    const status = s.free ? '✅ Free' : `⏳ Cooldown ${senderDb.formatDuration(s.remainingCooldownMs)}`;
    return `${i + 1}. [${s.provider}] ${s.email}\n   ${status} | terkirim ${s.sentCount}x | cred: ${s.credentialMasked}\n   ID: \`${s.id}\``;
  });
  await ctx.reply(
    '📋 *Daftar Sender SMTP*\n\n' + lines.join('\n\n'),
    { parse_mode: 'Markdown', reply_markup: buildSenderMenuKeyboard() }
  );
});

bot.hears('🗑️ Hapus Sender', async (ctx) => {
  const chatId = ctx.chat.id;
  if (!isOwner(chatId)) return;
  const senders = senderDb.listSenders();
  if (senders.length === 0) {
    resetSession(chatId);
    await ctx.reply(
      '🗑️ Tidak ada sender untuk dihapus.',
      { parse_mode: 'Markdown', reply_markup: buildSenderMenuKeyboard() }
    );
    return;
  }
  setState(chatId, STATES.AWAITING_SMTP_REMOVE);
  const lines = senders.map((s, i) =>
    `${i + 1}. [${s.provider}] ${s.email} (ID: \`${s.id}\`)`
  );
  await ctx.reply(
    '🗑️ *Hapus Sender*\n\n' +
      'Salin & kirim *ID* sender yang ingin dihapus:\n\n' +
      lines.join('\n') +
      '\n\nKirim /cancel untuk batal.',
    { parse_mode: 'Markdown' }
  );
});

// =========================================================================
//  HANDLER pilihan provider saat Tambah Sender
// =========================================================================
const PROVIDER_MAP = {
  '🟦 Gmail': senderDb.PROVIDERS.GMAIL,
  '🟪 Yahoo': senderDb.PROVIDERS.YAHOO,
  '🟧 Zoho': senderDb.PROVIDERS.ZOHO,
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
        '🔑 *Format credential Gmail — App Password*\n\n' +
        'Kirim *App Password* 16 karakter (tanpa spasi) dari Google.\n\n' +
        'Cara dapatkan:\n' +
        '1. Aktifkan 2-Step Verification di akun Google\n' +
        '2. Buka https://myaccount.google.com/apppasswords\n' +
        '3. Buat app password (pilih "Mail")\n' +
        '4. Salin 16 huruf yang muncul\n\n' +
        'Contoh input: `abcd efgh ijkl mnop`\n' +
        '(boleh dengan atau tanpa spasi)';
    } else if (prov === 'yahoo') {
      credGuide =
        '🔑 *Format credential Yahoo — App Password*\n\n' +
        'Kirim *App Password* dari Yahoo Account Security.\n\n' +
        'Cara dapatkan:\n' +
        '1. Login ke https://login.yahoo.com/account/security\n' +
        '2. Aktifkan Two-Step Verification\n' +
        '3. Klik "Generate app password" → pilih "Other app"\n' +
        '4. Salin password yang muncul\n\n' +
        'Contoh input: `abcdefghijklmnop`';
    } else if (prov === 'zoho') {
      credGuide =
        '🔑 *Format credential Zoho — App Password*\n\n' +
        'Kirim *App Password* dari Zoho Mail.\n\n' +
        'Cara dapatkan:\n' +
        '1. Login ke https://accounts.zoho.com → Security\n' +
        '2. Aktifkan MFA / Two-Factor Authentication\n' +
        '3. Buka "App-specific Passwords" → Generate New\n' +
        '4. Salin password yang muncul\n\n' +
        'Contoh input: `abcdefghijklmnop`';
    } else {
      // Outlook — OAuth 2.0
      credGuide =
        '🔑 *Format credential Outlook — OAuth 2.0*\n\n' +
        '⚠️ Outlook TIDAK menerima password biasa (basic auth sudah deprecated).\n' +
        'Wajib OAuth 2.0 dengan refresh token.\n\n' +
        'Dua cara input:\n\n' +
        'CARA A — Kirim JSON lengkap (disarankan):\n' +
        '```\n' +
        '{"clientId":"ID-APP-AZURE","clientSecret":"SECRET-APP","refreshToken":"RT-XXXXX"}\n' +
        '```\n\n' +
        'CARA B — Kirim hanya refresh token (string):\n' +
        '```\nRT-XXXXXXXXXXXXXXXXXX\n```\n' +
        '(clientId & clientSecret diambil dari env OUTLOOK_CLIENT_ID/SECRET)\n\n' +
        'Cara dapatkan (ringkas):\n' +
        '1. Daftarkan app di https://portal.azure.com (App Registrations)\n' +
        '2. Tambah API permission: Office 365 Exchange Online → ' +
        'SMTP.Send (delegated) + offline_access\n' +
        '3. Dapatkan authorization code via browser, lalu tukar dengan\n' +
        '   refresh token (flow authorization code)\n' +
        '4. Refresh token inilah yang diinput ke bot';
    }
    getSession(chatId).credGuide = credGuide;

    await ctx.reply(
      `✏️ Provider terpilih: *${label}*\n\n` +
        'Sekarang kirim *alamat email* pengirim.\n\n' +
        'Contoh:\n' +
        (prov === 'gmail' ? '`myaccount@gmail.com`' :
         prov === 'yahoo' ? '`myaccount@yahoo.com`' :
         prov === 'zoho' ? '`myaccount@zoho.com`' :
         '`myaccount@outlook.com`'),
      { parse_mode: 'Markdown' }
    );
  });
}

// =========================================================================
//  HANDLER "🔙 Kembali" / "🔙 Menu Utama" / "🔙 Batal"
// =========================================================================
bot.hears(['🔙 Kembali', '🔙 Menu Utama', '🔙 Batal'], async (ctx) => {
  const chatId = ctx.chat.id;
  resetSession(chatId);
  await ctx.reply('↩️ Kembali ke menu utama.', {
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
    await ctx.reply('⚠️ Sesi kedaluwarsa. Silahkan mulai lagi dengan *🛠️ Fix*.', {
      parse_mode: 'Markdown', reply_markup: buildMainMenu(chatId),
    });
    return;
  }

  if (!config.resendApiKey) {
    await ctx.reply(
      '⚠️ *Metode 1 (Resend) tidak aktif.*\nRESEND_API_KEY belum di-set oleh owner.\n\n' +
        'Silahkan pilih *Metode 2 (SMTP)* atau hubungi owner.',
      { parse_mode: 'Markdown', reply_markup: buildMethodKeyboard() }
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
    await ctx.reply('⚠️ Sesi kedaluwarsa. Silahkan mulai lagi dengan *🛠️ Fix*.', {
      parse_mode: 'Markdown', reply_markup: buildMainMenu(chatId),
    });
    return;
  }

  // Cek sender free dari database
  const { sender, reason, soonest, soonestRemaining } = senderDb.getAvailableSender();

  if (!sender) {
    if (reason === 'empty') {
      // Belum ada sender sama sekali
      await ctx.reply(
        '📭 *SMTP belum di-set.*\n\n' +
          'Belum ada akun email pengirim terdaftar di database.\n' +
          'Owner perlu menambah sender via menu *📨 Kelola Sender* → *➕ Tambah Sender*.\n\n' +
          'Atau sementara pakai *1️⃣ Metode 1 (Resend)*.',
        { parse_mode: 'Markdown', reply_markup: buildMethodKeyboard() }
      );
    } else if (reason === 'cooldown' && soonest) {
      // Semua sender sedang cooldown
      const wait = senderDb.formatDuration(soonestRemaining);
      await ctx.reply(
        `⏳ *Sender tidak ada saat ini, tunggu hingga cooldown.*\n\n` +
          `Semua sender sedang cooldown (1x kirim per 24 jam).\n` +
          `Sender paling cepat free: [${soonest.provider}] ${soonest.email} dalam ~${wait}.\n\n` +
          `Silahkan coba lagi nanti atau pilih *1️⃣ Metode 1 (Resend)*.`,
        { parse_mode: 'Markdown', reply_markup: buildMethodKeyboard() }
      );
    } else {
      // Fallback (jarang terjadi)
      await ctx.reply(
        '📭 *SMTP belum di-set atau tidak ada sender tersedia.*\n\n' +
          'Owner dapat menambah sender via *📨 Kelola Sender*.',
        { parse_mode: 'Markdown', reply_markup: buildMethodKeyboard() }
      );
    }
    return; // tetap di AWAITING_METHOD, user bisa pilih metode lain
  }

  const tpl = pickRandomTemplate(whatsappNumber);

  await doSendAndMonitor(ctx, {
    whatsappNumber,
    tpl,
    methodLabel: `SMTP ${sender.provider} (${sender.email})`,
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
  await ctx.reply('❌ Aksi dibatalkan. Klik *🛠️ Fix* untuk memulai.', {
    parse_mode: 'Markdown', reply_markup: buildMainMenu(chatId),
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
      await ctx.reply(
        `⚠️ Email tidak valid: ${emailCheck.error}\n\nSilahkan kirim alamat email yang benar, atau /cancel untuk batal.`,
        { parse_mode: 'Markdown' }
      );
      return;
    }
    const newEmail = emailCheck.email;
    const updated = setSupportEmail(newEmail);
    if (!updated) {
      await ctx.reply('❌ Gagal mengupdate email tujuan. Silahkan coba lagi atau /cancel.', {
        parse_mode: 'Markdown' });
      return;
    }
    resetSession(chatId);
    await ctx.reply(
      `✅ Email tujuan berhasil diubah!\n\n📧 Email tujuan baru: \`${config.whatsappSupportEmail}\``,
      { parse_mode: 'Markdown', reply_markup: buildMainMenu(chatId) }
    );
    console.log(`[bot] Owner (chatId=${chatId}) mengubah email tujuan -> ${config.whatsappSupportEmail}`);
    return;
  }

  // --- AWAITING_SMTP_EMAIL: owner input email sender ---
  if (isState(chatId, STATES.AWAITING_SMTP_EMAIL)) {
    const emailCheck = validateEmail(text);
    if (!emailCheck.valid) {
      await ctx.reply(
        `⚠️ ${emailCheck.error}\n\nSilahkan kirim alamat email yang benar, atau /cancel untuk batal.`,
        { parse_mode: 'Markdown' }
      );
      return;
    }
    setState(chatId, STATES.AWAITING_SMTP_CRED, { smtpEmail: emailCheck.email });
    const session = getSession(chatId);
    await ctx.reply(
      session.credGuide || '🔑 Kirim *credential* (app password atau refresh token) untuk email ini.',
      { parse_mode: 'Markdown' }
    );
    return;
  }

  // --- AWAITING_SMTP_CRED: owner input credential ---
  if (isState(chatId, STATES.AWAITING_SMTP_CRED)) {
    const session = getSession(chatId);
    const provider = session.smtpProvider;
    const email = session.smtpEmail;
    const credential = text.trim();
    if (!credential) {
      await ctx.reply('⚠️ Credential tidak boleh kosong. Kirim app password / refresh token, atau /cancel.', {
        parse_mode: 'Markdown' });
      return;
    }

    // Tambah ke database
    const result = senderDb.addSender({ provider, email, credential });
    if (!result.success) {
      await ctx.reply(
        `❌ Gagal menambah sender: ${result.error}\n\nSilahkan coba lagi atau /cancel.`,
        { parse_mode: 'Markdown' }
      );
      return;
    }

    resetSession(chatId);
    await ctx.reply(
      `✅ Sender berhasil ditambahkan!\n\n` +
        `• Provider: *${provider}*\n` +
        `• Email: \`${email}\`\n` +
        `• Status: Free (siap kirim)\n\n` +
        `Sender ini bisa kirim 1x per 24 jam.`,
      { parse_mode: 'Markdown', reply_markup: buildSenderMenuKeyboard() }
    );
    console.log(`[bot] Owner menambah sender: [${provider}] ${email}`);
    return;
  }

  // --- AWAITING_SMTP_REMOVE: owner input ID sender untuk dihapus ---
  if (isState(chatId, STATES.AWAITING_SMTP_REMOVE)) {
    const id = text.trim();
    const removed = senderDb.removeSender(id);
    if (!removed) {
      await ctx.reply(
        `❌ Sender dengan ID \`${id}\` tidak ditemukan.\n\nKirim ID yang benar, atau /cancel untuk batal.`,
        { parse_mode: 'Markdown' }
      );
      return;
    }
    resetSession(chatId);
    await ctx.reply(
      `🗑️ Sender \`${id}\` berhasil dihapus.`,
      { parse_mode: 'Markdown', reply_markup: buildSenderMenuKeyboard() }
    );
    console.log(`[bot] Owner menghapus sender: ${id}`);
    return;
  }

  // --- AWAITING_NUMBER: user kirim nomor WA ---
  if (isState(chatId, STATES.AWAITING_NUMBER)) {
    const validation = validateWhatsAppNumber(text);
    if (!validation.valid) {
      await ctx.reply(
        `⚠️ Nomor tidak valid: ${validation.error}\n\nSilahkan kirim nomor WhatsApp yang benar.`,
        { parse_mode: 'Markdown' }
      );
      return;
    }
    const whatsappNumber = validation.normalized;
    setState(chatId, STATES.AWAITING_METHOD, { whatsappNumber });

    await ctx.reply(
      `✅ Nomor diterima: \`${whatsappNumber}\`\n\n` +
        'Pilih *metode pengiriman*:\n' +
        '• *1️⃣ Metode 1 (Resend)* — alamat acak, lama\n' +
        '• *2️⃣ Metode 2 (SMTP)* — akun sungguhan, 1x/24 jam per sender',
      { parse_mode: 'Markdown', reply_markup: buildMethodKeyboard() }
    );
    return;
  }

  // --- Default: user kirim teks acak ---
  if (!isState(chatId, STATES.AWAITING_REPLY) && !isState(chatId, STATES.AWAITING_METHOD)) {
    await ctx.reply('Klik *🛠️ Fix* untuk memulai, atau kirim /start.', {
      parse_mode: 'Markdown' });
  } else if (isState(chatId, STATES.AWAITING_REPLY)) {
    await ctx.reply(
      '⏳ Email banding sudah dikirim. Sedang menunggu balasan dari WhatsApp Support (maks 2 menit). Mohon tunggu...'
    );
  }
  // Jika AWAITING_METHOD dan teks bukan tombol metode -> beri panduan
  if (isState(chatId, STATES.AWAITING_METHOD)) {
    await ctx.reply(
      'Silahkan pilih *1️⃣ Metode 1 (Resend)* atau *2️⃣ Metode 2 (SMTP)* di bawah.',
      { parse_mode: 'Markdown', reply_markup: buildMethodKeyboard() }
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
      },
    });
  } catch (e) {
    console.error('❌ Gagal start bot:', e);
    process.exit(1);
  }
})();
