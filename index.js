/**
 * index.js  —  MAIN ENTRY POINT
 * =========================================================================
 * Telegram bot (grammY) untuk mengirim email banding OTP WhatsApp via Resend.
 *
 * ALUR UTAMA:
 *   /start  ->  AUTO-DETECT role berdasarkan config.ownerIds:
 *     - OWNER       -> menu lengkap: 🛠️ Fix | 💎 Beli Premium | 📨 Set to | ℹ️ Info Email
 *     - USER BIASA  -> menu user:    🛠️ Fix | 💎 Beli Premium
 *     (Tidak ada tombol "Owner Only" — menu owner muncul otomatis bila
 *      yang start adalah owner.)
 *
 *   User klik "🛠️ Fix"
 *     -> state = AWAITING_NUMBER, minta user kirim nomor WhatsApp
 *   User kirim nomor WA
 *     -> validasi nomor
 *     -> pilih template email random (5 pilihan, bahasa Inggris)
 *     -> sisipkan Support Info (text.txt) ke body, CCode & pn = nomor user
 *     -> generate alamat pengirim acak: user.<rand>@<domain>
 *     -> kirim email via Resend SDK (BUKAN SIMULASI) ke config.whatsappSupportEmail
 *     -> state = AWAITING_REPLY, mulai monitoring balasan (timeout 2 menit)
 *   Balasan terdeteksi
 *     -> "Berhasil, silahkan coba login kembali."
 *   Timeout 2 menit tanpa balasan
 *     -> "Silahkan ulangi kembali." + reset state
 *
 *   Owner klik "📨 Set to"
 *     -> state = AWAITING_SET_TO, minta owner kirim alamat email tujuan baru
 *   Owner kirim email baru
 *     -> validasi format -> update config.whatsappSupportEmail (runtime)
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

// =========================================================================
//  Inisialisasi bot grammY
// =========================================================================
const bot = new Bot(config.botToken);

// =========================================================================
//  Daftarkan callback replyMonitor -> fungsi yang mengirim pesan ke user
// =========================================================================
replyMonitor.setCallbacks({
  // Saat balasan WhatsApp support diterima -> notifikasi sukses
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
  // Saat timeout 2 menit tanpa balasan -> minta ulang
  onTimeout: async (chatId) => {
    try {
      await bot.api.sendMessage(
        chatId,
        '⌛ Belum ada balasan. *Silahkan ulangi kembali.*',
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
/**
 * Validasi nomor WhatsApp.
 * Aturan:
 *   - Hanya digit, boleh diawali tanda "+".
 *   - Panjang 8-15 digit (standar E.164 tanpa "+").
 *   - Akan di-normalisasi: buang "+" dan spasi/dash/kurung.
 *
 * @param {string} raw - input user
 * @returns {{ valid: boolean, normalized?: string, error?: string }}
 */
function validateWhatsAppNumber(raw) {
  if (!raw || typeof raw !== 'string') {
    return { valid: false, error: 'Nomor tidak boleh kosong.' };
  }
  // Buang karakter non-digit kecuali "+" di depan
  let cleaned = raw.trim().replace(/[^\d+]/g, '');
  // Buang "+" di awal
  if (cleaned.startsWith('+')) cleaned = cleaned.substring(1);
  // Pastikan hanya digit tersisa
  if (!/^\d+$/.test(cleaned)) {
    return { valid: false, error: 'Nomor hanya boleh berisi angka.' };
  }
  // Panjang valid 8-15 digit
  if (cleaned.length < 8 || cleaned.length > 15) {
    return {
      valid: false,
      error: 'Panjang nomor tidak valid (harus 8-15 digit).',
    };
  }
  return { valid: true, normalized: cleaned };
}

// =========================================================================
//  HELPER: Cek apakah user adalah owner (admin bot)
// =========================================================================
/**
 * Cek apakah chatId user terdaftar di config.ownerIds.
 * Owner adalah satu-satunya yang bisa mengakses menu "Owner Only".
 *
 * @param {number|string} chatId
 * @returns {boolean}
 */
function isOwner(chatId) {
  const id = String(chatId);
  return config.ownerIds.includes(id);
}

// =========================================================================
//  HELPER: Validasi alamat email tujuan
// =========================================================================
/**
 * Validasi format alamat email tujuan (untuk menu "Set to").
 * Aturan: format RFC sederhana (user@domain.tld).
 *
 * @param {string} raw - input email dari owner
 * @returns {{ valid: boolean, email?: string, error?: string }}
 */
function validateEmail(raw) {
  if (!raw || typeof raw !== 'string') {
    return { valid: false, error: 'Email tidak boleh kosong.' };
  }
  const email = raw.trim().toLowerCase();
  // Regex email sederhana: user@domain.tld (domain minimal 2 char TLD)
  const emailRegex = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
  if (!emailRegex.test(email)) {
    return { valid: false, error: 'Format email tidak valid.' };
  }
  return { valid: true, email };
}

// =========================================================================
//  HELPER: Bangun menu utama DINAMIS berdasarkan role (owner / user biasa)
// =========================================================================
/**
 * Bangun Reply Keyboard menu utama sesuai role user.
 *
 *  - OWNER  -> tampilkan SEMUA menu (menu user + menu owner):
 *      [ 🛠️ Fix ] [ 💎 Beli Premium ]
 *      [ 📨 Set to ] [ ℹ️ Info Email ]
 *
 *  - USER BIASA -> hanya menu user:
 *      [ 🛠️ Fix ] [ 💎 Beli Premium ]
 *
 * Auto-detect: tidak perlu tombol "Owner Only" lagi. Owner langsung
 * mendapat menu lengkap saat /start.
 *
 * @param {number|string} chatId
 * @returns {Keyboard} instance Keyboard grammY
 */
function buildMainMenu(chatId) {
  const keyboard = new Keyboard();

  // Baris 1: menu user (selalu tampil untuk semua orang)
  keyboard.text('🛠️ Fix');
  keyboard.text('💎 Beli Premium');

  // Baris 2: menu OWNER (hanya tampil jika yang akses adalah owner)
  if (isOwner(chatId)) {
    keyboard.row();
    keyboard.text('📨 Set to');
    keyboard.text('ℹ️ Info Email');
  }

  return keyboard.resized(); // auto-resize agar rapi di semua device
}

// =========================================================================
//  COMMAND /start  —  menu DINAMIS sesuai role (auto-detect owner)
// =========================================================================
//  - OWNER       -> menu lengkap (Fix, Beli Premium, Set to, Info Email)
//  - USER BIASA  -> menu user saja (Fix, Beli Premium)
//  Tidak ada tombol "Owner Only" — menu owner muncul otomatis bila yang
//  start adalah owner (chatId terdaftar di config.ownerIds).
// =========================================================================
bot.command('start', async (ctx) => {
  const chatId = ctx.chat.id;
  // Reset state user yang sudah ada (mulai baru)
  resetSession(chatId);

  // Bangun keyboard sesuai role
  const keyboard = buildMainMenu(chatId);
  const owner = isOwner(chatId);

  if (owner) {
    // Pesan khusus owner: tampilkan info email tujuan saat ini
    await ctx.reply(
      '👋 Selamat datang kembali, *Owner*! 👑\n\n' +
        'Bot ini akan mengirim email banding ke WhatsApp Support untuk ' +
        'masalah *tidak bisa meminta kode OTP*.\n\n' +
        `📧 Email tujuan saat ini: \`${config.whatsappSupportEmail}\`\n\n` +
        'Menu lengkap tersedia di bawah:\n' +
        '• *🛠️ Fix* — kirim email banding\n' +
        '• *💎 Beli Premium* — info langganan premium\n' +
        '• *📨 Set to* — ganti alamat email tujuan penerima\n' +
        '• *ℹ️ Info Email* — cek email tujuan saat ini',
      {
        parse_mode: 'Markdown',
        reply_markup: keyboard,
      }
    );
  } else {
    // Pesan untuk user biasa: hanya menu user
    await ctx.reply(
      '👋 Selamat datang di *OTP Fix Bot*!\n\n' +
        'Bot ini akan mengirim email banding ke WhatsApp Support untuk ' +
        'masalah *tidak bisa meminta kode OTP*.\n\n' +
        'Klik tombol *🛠️ Fix* di bawah untuk memulai.',
      {
        parse_mode: 'Markdown',
        reply_markup: keyboard,
      }
    );
  }
});

// =========================================================================
//  HANDLER TOMBOL "🛠️ Fix"  ->  state = AWAITING_NUMBER
// =========================================================================
bot.hears('🛠️ Fix', async (ctx) => {
  // Pastikan state bersih
  resetSession(ctx.chat.id);
  setState(ctx.chat.id, STATES.AWAITING_NUMBER);

  await ctx.reply(
    '📱 Silahkan kirim *nomor WhatsApp* Anda (format internasional, contoh: 6281234567890).',
    { parse_mode: 'Markdown' }
  );
});

// =========================================================================
//  HANDLER TOMBOL "💎 Beli Premium"  ->  info langganan premium (menu user)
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
//  HANDLER TOMBOL "ℹ️ Info Email"  ->  tampilkan email tujuan saat ini (owner)
// =========================================================================
bot.hears('ℹ️ Info Email', async (ctx) => {
  const chatId = ctx.chat.id;

  // Pengaman: walau tombol hanya muncul untuk owner, tetap validasi
  if (!isOwner(chatId)) {
    await ctx.reply('⛔ Menu ini khusus *Owner*.', {
      parse_mode: 'Markdown',
      reply_markup: buildMainMenu(chatId),
    });
    return;
  }

  resetSession(chatId);

  await ctx.reply(
    'ℹ️ *Info Email Tujuan*\n\n' +
      `📧 Email tujuan saat ini: \`${config.whatsappSupportEmail}\`\n\n` +
      'Semua email banding akan dikirim ke alamat di atas.\n' +
      'Gunakan *📨 Set to* untuk mengganti alamat tujuan.',
    { parse_mode: 'Markdown', reply_markup: buildMainMenu(chatId) }
  );
});

// =========================================================================
//  HANDLER TOMBOL "📨 Set to"  ->  minta input email tujuan baru (owner)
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
      'Silahkan kirim *alamat email baru* yang ingin dijadikan tujuan ' +
      'penerima email banding (contoh: support@whatsapp.com).\n\n' +
      'Kirim /cancel untuk membatalkan.',
    { parse_mode: 'Markdown' }
  );
});

// =========================================================================
//  HANDLER TOMBOL "🔙 Kembali"  ->  kembali ke menu utama (fallback)
// =========================================================================
//  Catatan: tombol ini tidak lagi ditampilkan di menu utama (menu owner
//  sekarang langsung menyatu di menu utama via buildMainMenu). Handler ini
//  dipertahankan untuk user yang keyboard-nya masih menyimpan tombol lama.
// =========================================================================
bot.hears('🔙 Kembali', async (ctx) => {
  const chatId = ctx.chat.id;
  resetSession(chatId);

  await ctx.reply('↩️ Kembali ke menu utama.', {
    reply_markup: buildMainMenu(chatId),
  });
});

// =========================================================================
//  COMMAND /cancel  ->  batalkan aksi & reset ke menu utama
// =========================================================================
bot.command('cancel', async (ctx) => {
  const chatId = ctx.chat.id;
  resetSession(chatId);

  await ctx.reply('❌ Aksi dibatalkan. Klik *🛠️ Fix* untuk memulai.', {
    parse_mode: 'Markdown',
    reply_markup: buildMainMenu(chatId),
  });
});

// =========================================================================
//  HANDLER NOMOR WHATSAPP  (saat state = AWAITING_NUMBER)
//  validasi -> pilih template random -> generate from email -> kirim email
// =========================================================================
bot.on('message:text', async (ctx) => {
  const chatId = ctx.chat.id;
  const text = ctx.message.text || '';

  // ---------------------------------------------------------------------
  //  STATE AWAITING_SET_TO: owner mengirim alamat email tujuan baru
  // ---------------------------------------------------------------------
  if (isState(chatId, STATES.AWAITING_SET_TO)) {
    // Validasi format email
    const emailCheck = validateEmail(text);
    if (!emailCheck.valid) {
      await ctx.reply(
        `⚠️ Email tidak valid: ${emailCheck.error}\n\n` +
          'Silahkan kirim alamat email yang benar, atau /cancel untuk batal.',
        { parse_mode: 'Markdown' }
      );
      return; // tetap di AWAITING_SET_TO, owner bisa kirim ulang
    }

    // Update alamat email tujuan di config (runtime)
    const newEmail = emailCheck.email;
    const updated = setSupportEmail(newEmail);

    if (!updated) {
      await ctx.reply(
        '❌ Gagal mengupdate email tujuan. Silahkan coba lagi atau /cancel.',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    // Reset state & kembali ke menu utama (dengan menu owner)
    resetSession(chatId);

    await ctx.reply(
      `✅ Email tujuan berhasil diubah!\n\n` +
        `📧 Email tujuan baru: \`${config.whatsappSupportEmail}\`\n\n` +
        'Semua email banding selanjutnya akan dikirim ke alamat ini.',
      { parse_mode: 'Markdown', reply_markup: buildMainMenu(chatId) }
    );

    console.log(
      `[bot] Owner (chatId=${chatId}) mengubah email tujuan -> ${config.whatsappSupportEmail}`
    );
    return;
  }

  // Hanya proses jika user sedang menunggu nomor
  if (!isState(chatId, STATES.AWAITING_NUMBER)) {
    // Jika user mengirim teks acak saat tidak dalam flow, beri panduan.
    if (!isState(chatId, STATES.AWAITING_REPLY)) {
      await ctx.reply(
        'Klik *🛠️ Fix* untuk memulai, atau kirim /start.',
        { parse_mode: 'Markdown' }
      );
    } else {
      await ctx.reply(
        '⏳ Email banding sudah dikirim. Sedang menunggu balasan dari WhatsApp Support (maks 2 menit). ' +
          'Mohon tunggu...',
      );
    }
    return;
  }

  // --- Validasi nomor ---
  const validation = validateWhatsAppNumber(text);
  if (!validation.valid) {
    await ctx.reply(
      `⚠️ Nomor tidak valid: ${validation.error}\n\nSilahkan kirim nomor WhatsApp yang benar.`,
      { parse_mode: 'Markdown' }
    );
    return; // tetap di state AWAITING_NUMBER, user bisa kirim ulang
  }

  const whatsappNumber = validation.normalized;

  // --- Pilih template email random ---
  const tpl = pickRandomTemplate(whatsappNumber);

  // --- Generate alamat pengirim acak ---
  // Format: user.<random5>@<SENDER_DOMAIN>  (mis. user.k7f3a@moramails.my.id)
  const fromEmail = generateFromEmail();

  // --- Kirim email via Resend SDK (NYATA, bukan simulasi) ---
  await ctx.reply('⏳ Sedang mengirim email banding, mohon tunggu...');

  const sendResult = await sendAppealEmail({
    from: fromEmail,
    subject: tpl.subject,
    body: tpl.body,
  });

  if (!sendResult.success) {
    // Gagal kirim -> beri tahu user, tetap di AWAITING_NUMBER agar bisa retry
    await ctx.reply(
      `❌ Gagal mengirim email banding.\nError: ${sendResult.error}\n\nSilahkan coba lagi dengan menekan *🛠️ Fix*.`,
      { parse_mode: 'Markdown' }
    );
    // Reset ke IDLE lalu kembali set AWAITING_NUMBER agar bisa langsung retry
    resetSession(chatId);
    setState(chatId, STATES.AWAITING_NUMBER);
    return;
  }

  // --- Sukses kirim -> pindah ke state AWAITING_REPLY ---
  setState(chatId, STATES.AWAITING_REPLY, {
    whatsappNumber,
    fromEmail,
    sentAt: Date.now(),
    lastTemplateIndex: tpl.index,
  });

  await ctx.reply(
    '✅ Email banding telah dikirim ke WhatsApp Support.\n\n' +
      '📬 Menunggu balasan... (timeout 2 menit)',
    { parse_mode: 'Markdown' }
  );

  console.log(
    `[bot] Email terkirim: chatId=${chatId}, number=${whatsappNumber}, ` +
      `from=${fromEmail}, template=#${tpl.index}, resendId=${sendResult.id || '-'}`
  );

  // --- Mulai monitoring balasan (timeout 2 menit) ---
  // replyMonitor akan memanggil callback onReply / onTimeout sesuai hasil.
  replyMonitor
    .startMonitoring({ chatId, fromEmail })
    .catch((e) => {
      console.error('[bot] startMonitoring error:', e);
    });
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
//  Error handler global grammY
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
//  START BOT + init monitoring
// =========================================================================
(async () => {
  try {
    // Inisialisasi mode monitoring balasan (webhook/polling/mock)
    await replyMonitor.initMonitoring();

    // Start polling Telegram (long polling)
    await bot.start({
      onStart: (botInfo) => {
        console.log(`✅ Bot berjalan: @${botInfo.username} (id: ${botInfo.id})`);
        console.log(`   Mode monitoring email: ${config.emailMonitorMode}`);
        console.log(`   Timeout balasan: ${config.replyTimeoutMs}ms (2 menit)`);
        console.log(`   Domain pengirim: ${config.senderDomain}`);
        console.log(`   Email tujuan: ${config.whatsappSupportEmail}`);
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

