console.log("START");
const { Telegraf } = require('telegraf');
const fs = require('fs');
const {
  USER_DB,
  EMAILS_DB,
  HISTORY_DB
} = require('./config');

const BOT_TOKEN = '8420796414:AAE0F3NtB7EsAoxIUipVYdnsLghhI2mNsJs'; 
const bot = new Telegraf(BOT_TOKEN);

// =========================================================================
// 1. DEKLARASI VARIABEL GLOBAL
// =========================================================================
global.bot = bot;                
global.activeSessions = {};       
global.userState = {};           

// =========================================================================
// 2. IMPORT FUNGSI DARI BACKEND
// =========================================================================
const {
    startWhatsApp,
    handlePair,
    handleCekbio,
    handleCekBioFile,
    checkActiveCekbioSession,
    handleFix,
    handleLogout,
    handleAddKey,
    handleRedeemKey,
    handleDeletePremium,
    handleBlockUser,
    handleUnblockUser,
    handleAddMail,
    handleDelMail,
    handleListMail,
    handleAddMyEmail,
    hasUserSmtp,
    handleAddMt,   
    handleListMt,  
    handleSetMt,   
    handleDelMt,
    handleAddSenderUser,
    handleDelSenderUser,
    handleListPremiumPackages,
    handleSetPremiumPackage,
    handleSetQrisPhoto,
    handleBuyPremiumClick,
    readPremiumPackages,
    getPremiumPackage,
    resumeCekbioProgress,
    cancelCekbioProgress,
    hasCekbioProgress,
    getUser,
    saveUser,
    isOwner,
    isAdmin,
    isPremium,
    isAllowed,
    checkPremiumExpired,
    clearPreviousNotification,
    formatExpiredDate 
} = require('./handle/function.js');

const { logToChannel, logToChannelWithAutoDelete, maskId } = require('./helpers/logger');

// =========================================================================
// 3. HELPER: DASHBOARD MESSAGE BUILDER
// =========================================================================

/**
 * getRoleBadge(role)
 * Mengembalikan emoji badge berdasarkan role user.
 */
function getRoleBadge(role) {
  switch (role) {
    case 'owner':   return '👑';
    case 'admin':   return '🛡️';
    case 'premium': return '💎';
    case 'free':    return '🆓';
    default:        return '🆓';
  }
}

/**
 * getRoleLabel(role)
 * Mengembalikan label role yang rapi untuk ditampilkan.
 */
function getRoleLabel(role) {
  switch (role) {
    case 'owner':   return 'Owner';
    case 'admin':   return 'Admin';
    case 'premium': return 'VIP';
    case 'free':    return 'Free';
    default:        return 'Free';
  }
}

/**
 * buildDashboardMessage(userId, userData, isNewUser)
 * Membangun pesan dashboard utama.
 * - isNewUser = true  → sambutan untuk user baru
 * - isNewUser = false → dashboard kembali untuk user sudah terdaftar
 */
function buildDashboardMessage(userId, userData, isNewUser = false) {
  const username = userData.username || 'User';
  const role = userData.role || 'free';
  const badge = getRoleBadge(role);
  const roleLabel = getRoleLabel(role);

  // Status aktif: VIP atau Free
  const statusDisplay = (role === 'premium') ? 'VIP' : 'Free';

  // Baris pemisah dekoratif
  const divider = '━━━━━━━━━━━━━━━';

  let message = '';

  if (isNewUser) {
    // ═══ Sambutan User Baru ═══
    message += `🌊 <b>DOLPHIN BOT</b> 🌊\n\n`;
    message += `<blockquote>`;
    message += `<b>Selamat Datang!</b> 🎉\n\n`;
    message += `Halo <b>${username}</b>, terima kasih telah bergabung dengan Dolphin Bot.\n\n`;
    message += `Akun kamu telah berhasil didaftarkan.\n`;
    message += `Silakan pilih menu di bawah untuk mulai menggunakan fitur.\n`;
    message += `</blockquote>\n\n`;
    message += `${divider}\n`;
    message += `<blockquote>`;
    message += `👤 <b>Nama</b>\n${username}\n\n`;
    message += `🔖 <b>ID Telegram</b>\n<code>${userId}</code>\n\n`;
    message += `${badge} <b>Role</b>\n${roleLabel}\n\n`;
    message += `🏷️ <b>Status</b>\n${statusDisplay}`;
    message += `</blockquote>`;
  } else {
    // ═══ Dashboard Kembali ═══
    message += `🌊 <b>DOLPHIN BOT</b> 🌊\n\n`;
    message += `${divider}\n`;
    message += `<blockquote>`;
    message += `👤 <b>Nama</b>\n${username}\n\n`;
    message += `🔖 <b>ID Telegram</b>\n<code>${userId}</code>\n\n`;
    message += `${badge} <b>Role</b>\n${roleLabel}\n\n`;
    message += `🏷️ <b>Status</b>\n${statusDisplay}`;

    // Jika premium, tampilkan info expired (tanpa angka limit, cukup tulis "premium")
    if (role === 'premium' && userData.premium_expired && userData.premium_expired > 0) {
      const expiredStr = formatExpiredDate(userData.premium_expired);
      const now = Date.now();
      const remaining = userData.premium_expired - now;
      const remainingDays = Math.max(0, Math.ceil(remaining / 86400000));
      message += `\n\n⏳ <b>Masa Aktif</b>\n${remainingDays} Hari\n\n`;
      message += `📅 <b>Berlaku Hingga</b>\n${expiredStr}`;
      message += `\n\n🛠️ <b>Limit /fix</b>\nPremium ♾️`;
    }

    // Jika free, tampilkan limit fix
    if (role === 'free') {
      message += `\n\n🛠️ <b>Limit /fix</b>\n${userData.fix_limit || 0}x`;
    }

    message += `</blockquote>`;
  }

  return message;
}

// =========================================================================
// 4. HELPER: REPLY KEYBOARD BUILDER
// =========================================================================

/**
 * buildReplyKeyboard(rows)
 * Membangun objek reply_markup dengan keyboard (Reply Keyboard).
 */
function buildReplyKeyboard(rows) {
  return {
    reply_markup: {
      keyboard: rows,
      resize_keyboard: true,
      persistent: true
    }
  };
}

/**
 * buildMainMenuKeyboard(userId)
 * Menghasilkan keyboard menu utama sesuai role user (free/admin/owner).
 */
function buildMainMenuKeyboard(userId) {
  const keyboardMenu = [
    [
      { text: '📁 Cek File', style: 'primary' },
      { text: '📱 Cek Nomor', style: 'primary' }
    ],
    [
      { text: '🔗 Hubungkan WA', style: 'primary' },
      { text: '🚪 Logout', style: 'danger' }
    ],
    [
      { text: '🛠️ Banding No (Fix)', style: 'primary' }
    ],
    [
      { text: '🎫 Redeem Key', style: 'success' },
      { text: '💎 Buy Premium', style: 'primary' }
    ],
    [
      { text: '🏠 Menu', style: 'success' }
    ]
  ];

  const checkOwner = isOwner(userId);
  const checkAdmin = isAdmin(userId);

  if (checkOwner || checkAdmin) {
    if (checkOwner) {
      keyboardMenu.push(
        [{ text: '🔑 +Key Premium', style: 'primary' }],
        [{ text: '🗑️ -Hapus Premium', style: 'danger' }],
        [
          { text: '🚫 Blokir User', style: 'danger' },
          { text: '✅ Buka Blokir', style: 'success' }
        ],
        [
          { text: '➕ Add Sender User', style: 'primary' },
          { text: '➖ Del Sender User', style: 'danger' }
        ]
      );
    }
    
    keyboardMenu.push(
      [
        { text: '➕ +SMTP', style: 'primary' },
        { text: '➖ -SMTP', style: 'danger' }
      ],
      [
        { text: '📋 Daftar SMTP' }
      ],
      [
        { text: '➕ +MT (Template)', style: 'primary' },
        { text: '⚙️ Set MT Aktif', style: 'success' }
      ],
      [
        { text: '📋 Daftar MT' },
        { text: '🗑️ Hapus MT', style: 'danger' }
      ],
      [
        { text: '⚙️ Set Premium Paket', style: 'primary' }
      ]
    );
  }

  return keyboardMenu;
}

/**
 * buildMainMenuReplyMarkup(userId)
 * Shortcut: langsung menghasilkan reply_markup lengkap untuk menu utama.
 */
function buildMainMenuReplyMarkup(userId) {
  return buildReplyKeyboard(buildMainMenuKeyboard(userId));
}

/**
 * buildSubmenuKeyboard(buttons)
 * Membangun submenu keyboard dengan tambahan tombol "⬅️ Kembali" di baris terakhir.
 */
function buildSubmenuKeyboard(buttons) {
  return [...buttons, [{ text: '⬅️ Kembali', style: 'danger' }]];
}

// =========================================================================
// 5. INLINE KEYBOARD FOR BUY PREMIUM
// =========================================================================

/**
 * buildBuyPremiumMessage()
 * Membangun pesan info Buy Premium dengan inline keyboard 6 pilihan.
 */
function buildBuyPremiumMessage() {
  const packages = readPremiumPackages();

  // Build price list box dynamically from DB
  let priceLines = '';
  packages.forEach((p, i) => {
    const num = String(i + 1) + '. ';
    const label = p.label.padEnd(9, ' ');
    const price = p.price;
    priceLines += `┃ ${num}${label} → ${price}  ┃\n`;
  });

  const message =
    `${DIAMOND} <b>BUY PREMIUM</b> ${DIAMOND}\n\n` +
    `<blockquote>` +
    `${SPARKLE} <b>Manfaat Premium:</b>\n` +
    `• Limit /fix tidak terbatas (♾️)\n` +
    `• Prioritas layanan lebih cepat\n` +
    `• Akses fitur eksklusif\n` +
    `• Cooldown lebih singkat\n` +
    `</blockquote>\n\n` +
    `┏━━━━━━━━━━━━━━━━━━━━━━━━━┓\n` +
    `${MONEY} <b>Daftar Harga</b>\n` +
    `┣━━━━━━━━━━━━━━━━━━━━━━━━━┫\n` +
    priceLines +
    `┗━━━━━━━━━━━━━━━━━━━━━━━━━┛\n\n` +
    `${ARROW_DOWN} Pilih paket di bawah:`;

  // Build inline keyboard dynamically from DB
  const rows = [];
  for (let i = 0; i < packages.length; i += 2) {
    const row = [];
    const p1 = packages[i];
    if (p1) {
      row.push({
        text: `${p1.label} - ${p1.price}`,
        callback_data: `buy_${p1.key}`,
        style: p1.key === 'permanent' ? 'success' : 'primary'
      });
    }
    const p2 = packages[i + 1];
    if (p2) {
      row.push({
        text: `${p2.label} - ${p2.price}`,
        callback_data: `buy_${p2.key}`,
        style: p2.key === 'permanent' ? 'success' : 'primary'
      });
    }
    rows.push(row);
  }

  const inlineKeyboard = { inline_keyboard: rows };

  return { message, inlineKeyboard };
}


const OWNER_ID = "6761165616";

// =========================================================================
// 6. CALLBACK QUERY HANDLER (Buy Premium)
// =========================================================================
bot.on('callback_query', async (ctx) => {
  const data = ctx.callbackQuery.data;
  const userId = ctx.from.id;
  const username = ctx.from.username || ctx.from.first_name || 'User';

  // Handle Buy Premium callbacks -> tampilkan QRIS + instruksi pembayaran
  if (data && data.startsWith('buy_')) {
    // Extract package key from callback_data (format: buy_<key>)
    const packageKey = data.substring(4); // remove 'buy_' prefix
    await handleBuyPremiumClick(ctx, packageKey);
    return;
  }

  // Default: answer callback tanpa aksi
  try { await ctx.answerCbQuery(); } catch (e) {}
});

// =========================================================================
// 7. COMMAND: /start
// =========================================================================
bot.command('start', async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username || ctx.from.first_name || 'User';

  // Cek premium expired otomatis saat user memulai bot
  checkPremiumExpired(userId);

  let userData = getUser(userId);

  // Deteksi apakah user baru (belum terdaftar di database)
  let allUsers = {};
  try {
    const rawData = fs.readFileSync(USER_DB, 'utf8');
    allUsers = rawData.trim() ? JSON.parse(rawData) : {};
  } catch (e) {
    allUsers = {};
  }
  const isNewUser = !allUsers[userId];

  userData.username = username; 
  
  await clearPreviousNotification(ctx, userData);
  
  userData.current_state = null;
  saveUser(userData);

  // Bangun pesan dashboard sesuai status user (baru / kembali)
  const dashboardMessage = buildDashboardMessage(userId, userData, isNewUser);

  const replyMarkup = buildMainMenuReplyMarkup(userId);

  await ctx.reply(dashboardMessage, {
    parse_mode: 'HTML',
    ...replyMarkup
  });

  // Notifikasi channel: hanya saat user BARU klik start (delete setelah 1 menit)
  if (isNewUser) {
    try {
      await logToChannelWithAutoDelete(
        bot,
        `🌊 <b>User Baru Bergabung</b>\n\n` +
        `👤 User: <b>${username}</b>\n` +
        `🆔 <code>${maskId(userId)}</code>\n` +
        `🎉 Selamat datang di Dolphin Bot!`,
        60000
      );
    } catch (e) {
      console.error('Gagal kirim notif channel user baru:', e.message);
    }
  }
});


// =========================================================================
// 7b. PHOTO HANDLER (Menangkap Foto QRIS untuk Premium Paket)
// =========================================================================

bot.on('photo', async (ctx, next) => {
  const userId = ctx.from.id.toString();
  const caption = (ctx.message?.caption || '').trim();

  // Hanya proses jika caption diawali dengan 'qris|'
  if (caption.toLowerCase().startsWith('qris|')) {
    // Cek akses: hanya owner/admin yang boleh set QRIS
    if (!isOwner(userId) && !isAdmin(userId)) {
      return ctx.reply('❌ Akses Ditolak! Fitur ini hanya untuk Owner.');
    }
    await handleSetQrisPhoto(ctx);
    return;
  }

  // Jika bukan caption qris, lewati ke handler berikutnya
  return next();
});

// =========================================================================
// 8. DOCUMENT HANDLER (Menangkap File untuk Cek Bio)
// =========================================================================

bot.on('document', async (ctx, next) => {
  const userId = ctx.from.id;
  if (!(await isAllowed(ctx, userId))) return; // Cek izin grup & role & block

  let userData = getUser(userId);
  const state = userState[userId] || { step: userData.current_state };

  if (state && state.step === 'awaiting_bio_file') {
    await clearPreviousNotification(ctx, userData);
    delete userState[userId]; 
    userData.current_state = null;
    saveUser(userData);
    
    if (!ctx.message.reply_to_message) {
      ctx.message.reply_to_message = ctx.message;
    }
    return await handleCekBioFile(ctx);
  }
  return next();
});

// =========================================================================
// 9. TEXT HANDLER (Navigasi Reply Keyboard + Input State)
// =========================================================================

/**
 * Teks tombol → state mapping
 */
const BUTTON_STATE_MAP = {
  '📱 Cek Nomor':       'awaiting_bio_numbers',
  '🛡️ Sender Admin':    'awaiting_fix_number_admin',
  '🔗 Hubungkan WA':    'awaiting_pair_number',
  '🎫 Redeem Key':      'awaiting_redeem_key',
  '🔑 +Key Premium':    'awaiting_add_key',
  '🗑️ -Hapus Premium':  'awaiting_delete_premium',
  '🚫 Blokir User':     'awaiting_block_id',
  '✅ Buka Blokir':     'awaiting_unblock_id',
  '➕ Add Sender User':  'awaiting_add_sender_user',
  '➖ Del Sender User':  'awaiting_del_sender_user',
  '➕ +SMTP':           'awaiting_add_mail',
  '➖ -SMTP':           'awaiting_del_mail',
  '➕ +MT (Template)':  'awaiting_add_mt',
  '⚙️ Set MT Aktif':    'awaiting_set_mt',
  '🗑️ Hapus MT':       'awaiting_del_mt'
};

/**
 * Teks tombol → pesan instruksi mapping
 */
const BUTTON_MESSAGE_MAP = {
  "📌 Cek File": "📌 *Fitur Cek Bio Via File*\n\nSilakan **kirim file** (TXT/CSV/XLSX) berisi daftar nomor Anda, lalu **reply/balas file tersebut**.",
  "📱 Cek Nomor": "📱 *Fitur Cek Bio Nomor (Manual)*\n\nSilakan ketik atau tempel (*paste*) nomor-nomor yang ingin dicek langsung di sini.\n\n📝 *Contoh:* `628123456789 628987654321`",
  "🛡️ Sender Admin": "🛡️ *Banding Nomor — Sender Admin (Premium)*\n\nSilakan masukkan nomor HP yang ingin diajukan banding menggunakan sender admin.\n\n📝 *Contoh:* `628123456789` atau sampai 10 nomor sekaligus.\n\n🔒 Fitur ini hanya untuk user premium.",
  "🔗 Hubungkan WA": "🔗 *Fitur Pairing WhatsApp*\n\nSilakan masukkan nomor WhatsApp yang ingin Anda hubungkan.\n\n📝 *Contoh:* `628123456789`",
  "🎫 Redeem Key": "🎫 *Fitur Redeem Key Premium*\n\nSilakan masukkan kode key premium yang Anda miliki.\n\n📝 *Contoh:* `XXXX-XXXX-XXXX`\n\n💡 Key premium bisa didapatkan dari admin atau melalui menu 💎 Buy Premium.",
  "🔑 +Key Premium": "🔑 *Fitur Buat Key Premium*\n\nFormat: `JUMLAH_HARI`\n\n📌 Contoh: `1` (1 hari), `30` (30 hari)\n\n💡 Key akan digenerate otomatis oleh bot.\n💡 Berikan kode key ke user untuk di-redeem.",
  "🗑️ -Hapus Premium": "🗑️ *Fitur Hapus Premium User*\n\nSilakan masukkan ID Telegram user yang premiumnya ingin dihapus.\n\n📝 *Contoh:* `628123456789`",
  "🚫 Blokir User": "🚫 *Fitur Blokir / Ban User*\n\nSilakan masukkan ID Telegram pengguna yang ingin di-blokir dari sistem bot.",
  "✅ Buka Blokir": "✅ *Fitur Buka Blokir / Unban User*\n\nSilakan masukkan ID Telegram pengguna yang ingin dilepas status blokirnya.",
  "➕ Add Sender User": "➕ *Fitur Add Sender User (Premium Khusus)*\n\nSilakan masukkan ID Telegram user premium yang ingin diberi akses session admin untuk cek bio.\n\n📝 *Contoh:* `628123456789`\n\n💡 User harus sudah premium. Setelah ditambah, user bisa memakai session admin untuk cek bio.",
  "➖ Del Sender User": "➖ *Fitur Del Sender User*\n\nSilakan masukkan ID Telegram user yang ingin dihapus akses session admin-nya.\n\n📝 *Contoh:* `628123456789`",
  "➕ +SMTP": "➕ *Fitur Tambah Email SMTP*\n\nFormat: `email|password`",
  "➖ -SMTP": "➖ *Fitur Hapus Email SMTP*\n\nKetik `limit` atau ketik `ID_Email`.",
  "➕ +MT (Template)": "➕ *Fitur Tambah Template Banding (MT)*\n\nFormat: `email_tujuan|Subjek Pesan|Isi pesan`",
  "⚙️ Set MT Aktif": "⚙️ *Fitur Set Aktif Template MT*\n\nKetikkan **ID Template**.",
  "🗑️ Hapus MT": "🗑️ *Fitur Hapus Template MT*\n\nKetikkan **ID Template**."
};

// Daftar state yang hanya boleh diakses admin/owner
const ADMIN_ONLY_STATES = [
  'awaiting_add_key', 
  'awaiting_delete_premium',
  'awaiting_block_id', 
  'awaiting_unblock_id', 
  'awaiting_add_mail', 
  'awaiting_del_mail', 
  'awaiting_add_mt', 
  'awaiting_set_mt', 
  'awaiting_del_mt',
  'awaiting_add_sender_user',
  'awaiting_del_sender_user'
];

bot.on('text', async (ctx, next) => {
  const userId = ctx.from.id;
  let userData = getUser(userId);
  const inputText = ctx.message.text;

  // ─────────────────────────────────────────────────────────────────────
  // A. Jika user mengirim command (diawali /), lempar ke next
  // ─────────────────────────────────────────────────────────────────────
  if (inputText.startsWith('/')) {
    delete userState[userId]; 
    userData.current_state = null;
    saveUser(userData);
    return next();
  }

  // ─────────────────────────────────────────────────────────────────────
  // B. Tombol "⬅️ Kembali" → kembali ke menu utama
  // ─────────────────────────────────────────────────────────────────────
  if (inputText === '⬅️ Kembali') {
    delete userState[userId];
    userData.current_state = null;
    saveUser(userData);

    await clearPreviousNotification(ctx, userData);

    // Cek premium expired otomatis
    checkPremiumExpired(userId);
    userData = getUser(userId);

    const dashboardMessage = buildDashboardMessage(userId, userData, false);
    const replyMarkup = buildMainMenuReplyMarkup(userId);

    await ctx.reply(dashboardMessage, {
      parse_mode: 'HTML',
      ...replyMarkup
    });
    return;
  }

  // ─────────────────────────────────────────────────────────────────────
  // C. Tombol "🏠 Menu" → kembali ke menu utama dengan pesan welcome
  // ─────────────────────────────────────────────────────────────────────
  if (inputText === '🏠 Menu') {
    delete userState[userId];
    userData.current_state = null;
    saveUser(userData);

    await clearPreviousNotification(ctx, userData);

    // Cek premium expired otomatis
    checkPremiumExpired(userId);
    userData = getUser(userId);

    const dashboardMessage = buildDashboardMessage(userId, userData, false);
    const replyMarkup = buildMainMenuReplyMarkup(userId);

    await ctx.reply(dashboardMessage, {
      parse_mode: 'HTML',
      ...replyMarkup
    });
    return;
  }

  // ─────────────────────────────────────────────────────────────────────
  // D. Tombol "🚪 Logout" → langsung eksekusi logout
  // ─────────────────────────────────────────────────────────────────────
  if (inputText === '🚪 Logout') {
    if (!(await isAllowed(ctx, userId))) return;
    
    delete userState[userId]; 
    userData.current_state = null;
    saveUser(userData);
    await clearPreviousNotification(ctx, userData);
    await handleLogout(ctx);
    return;
  }

  // ─────────────────────────────────────────────────────────────────────
  // ──────────────────────────────────────────────────────────────────────
  // D.2. Tombol "Lanjut" → lanjutkan progress cek bio yang terputus
  // ──────────────────────────────────────────────────────────────────────
  if (inputText === 'Lanjut' || inputText === 'lanjut' || inputText === 'LANJUT') {
    if (!(await isAllowed(ctx, userId))) return;
    
    delete userState[userId]; 
    userData.current_state = null;
    saveUser(userData);
    await clearPreviousNotification(ctx, userData);
    await resumeCekbioProgress(ctx, userId);
    return;
  }

  // ──────────────────────────────────────────────────────────────────────
  // D.3. Tombol "Batal" → batalkan progress cek bio yang tersimpan
  // ──────────────────────────────────────────────────────────────────────
  if (inputText === 'Batal' || inputText === 'batal' || inputText === 'BATAL') {
    delete userState[userId]; 
    userData.current_state = null;
    saveUser(userData);
    await clearPreviousNotification(ctx, userData);
    await cancelCekbioProgress(ctx, userId);
    return;
  }

  // E. Tombol "💎 Buy Premium" → tampilkan inline keyboard paket
  // ─────────────────────────────────────────────────────────────────────
  if (inputText === '💎 Buy Premium') {
    if (!(await isAllowed(ctx, userId))) return;
    
    delete userState[userId];
    userData.current_state = null;
    saveUser(userData);

    await clearPreviousNotification(ctx, userData);

    const { message, inlineKeyboard } = buildBuyPremiumMessage();

    const sentMsg = await ctx.reply(message, {
      parse_mode: 'HTML',
      reply_markup: inlineKeyboard
    });

    userData.last_menu_message_id = sentMsg.message_id;
    saveUser(userData);
    return;
  }

  // ─────────────────────────────────────────────────────────────────────
  // F. Tombol "📋 Daftar SMTP" → langsung tampilkan daftar
  // ─────────────────────────────────────────────────────────────────────
  if (inputText === '📋 Daftar SMTP') {
    let userData = getUser(userId);
    await clearPreviousNotification(ctx, userData);
    userState[userId] = null;
    userData.current_state = null;
    saveUser(userData);
    await handleListMail(ctx);
    return;
  }

  // ─────────────────────────────────────────────────────────────────────
  // G. Tombol "📋 Daftar MT" → langsung tampilkan daftar
  // ─────────────────────────────────────────────────────────────────────
  if (inputText === '📋 Daftar MT') {
    let userData = getUser(userId);
    await clearPreviousNotification(ctx, userData);
    userData.current_state = null;
    saveUser(userData);
    await handleListMt(ctx);
    return;
  }

  // ────────────────────────────────────────────────────────────────
  // H2. Tombol "⚙️ Set Premium Paket" -> tampilkan daftar paket + cara setting
  // ────────────────────────────────────────────────────────────────
  if (inputText === '⚙️ Set Premium Paket') {
    let userData = getUser(userId);
    await clearPreviousNotification(ctx, userData);
    userState[userId] = null;
    userData.current_state = null;
    saveUser(userData);
    await handleListPremiumPackages(ctx);
    return;
  }

  // ────────────────────────────────────────────────────────────────
  // H3. Input "set_paket|NOMOR|harga|deskripsi" -> owner set harga+deskripsi paket
  // ────────────────────────────────────────────────────────────────
  if (inputText.toLowerCase().startsWith('set_paket|')) {
    await handleSetPremiumPackage(ctx, inputText);
    return;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // H-pre. Tombol "📱 Cek Nomor" (Cekbio) → CEK SESSION AKTIF DULU sebelum minta nomor
  //   Bot harus memastikan ada sender (session WhatsApp) aktif sebelum meminta user
  //   mengirim nomor. Jika tidak ada session aktif, bot langsung memberi tahu user
  //   untuk menghubungkan WA — tanpa meminta nomor terlebih dahulu.
  // ─────────────────────────────────────────────────────────────────────────────
  if (inputText === '📱 Cek Nomor') {
    if (!(await isAllowed(ctx, userId))) return;

    await clearPreviousNotification(ctx, userData);

    // Cek premium expired otomatis
    checkPremiumExpired(userId);
    userData = getUser(userId);

    // === PENGECEKAN SESSION AKTIF TERLEBIH DAHULU ===
    const sessionCheck = await checkActiveCekbioSession(ctx, userId);
    if (!sessionCheck.active) {
      // Tidak ada session aktif → pesan sudah dikirim oleh checkActiveCekbioSession.
      // Reset state agar tidak menunggu input nomor.
      delete userState[userId];
      userData.current_state = null;
      saveUser(userData);
      return;
    }

    // Session aktif → baru minta user kirim nomor & set state
    const instructionMsg = BUTTON_MESSAGE_MAP['📱 Cek Nomor'];
    const sentMsg = await ctx.reply(instructionMsg, { parse_mode: 'Markdown' });

    userState[userId] = { step: 'awaiting_bio_numbers' };
    userData.current_state = 'awaiting_bio_numbers';
    userData.last_menu_message_id = sentMsg.message_id;
    saveUser(userData);
    return;
  }

  // ─────────────────────────────────────────────────────────────────────
  // H. Navigasi tombol menu → set state & tampilkan instruksi
  // ─────────────────────────────────────────────────────────────────────
  const targetState = BUTTON_STATE_MAP[inputText];
  const instructionMsg = BUTTON_MESSAGE_MAP[inputText];

  if (targetState && instructionMsg) {
    // Cek akses: fitur admin tidak perlu isAllowed, fitur user biasa perlu
    const isAdminFeature = ADMIN_ONLY_STATES.includes(targetState);
    
    if (!isAdminFeature) {
      if (!(await isAllowed(ctx, userId))) return;
    }

    await clearPreviousNotification(ctx, userData);

    const sentMsg = await ctx.reply(instructionMsg, { parse_mode: 'Markdown' });

    userState[userId] = { step: targetState };
    userData.current_state = targetState;
    userData.last_menu_message_id = sentMsg.message_id;
    saveUser(userData);
    return;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // I0. Tombol "🛠️ Banding No (Fix)" → tampilkan submenu pilihan sender
  // ─────────────────────────────────────────────────────────────────────────
  if (inputText === '🛠️ Banding No (Fix)') {
    if (!(await isAllowed(ctx, userId))) return;

    await clearPreviousNotification(ctx, userData);

    // Bangun submenu: 2 pilihan sender + 1 tombol Batal
    const fixSubmenuRows = [
      [{ text: '👤 Sender Pribadi', style: 'primary' }],
      [{ text: '🛡️ Sender Admin', style: 'primary' }],
      [{ text: '\u274c Batal', style: 'danger' }]
    ];
    const fixSubmenuMarkup = buildReplyKeyboard(fixSubmenuRows);

    // Cek status premium untuk menampilkan label yang sesuai
    checkPremiumExpired(userId);
    userData = getUser(userId);
    const userPremiumNow = isPremium(userId);
    const adminLabel = userPremiumNow ? '✅ (Premium)' : '🔒 (Premium)';

    const sentMsg = await ctx.reply(
      '🛠️ *Fitur Banding Nomor (Fix)*\n\n' +
      'Pilih jenis sender untuk mengirim banding:\n\n' +
      '👤 *Sender Pribadi* — gunakan sender standar (semua user).\n' +
      '🛡️ *Sender Admin* — pinjam sender admin ' + adminLabel + '.\n\n' +
      (userPremiumNow
        ? '💎 *Premium:* bisa kirim sampai 10 nomor sekaligus.\n'
        : '🆓 *Free:* hanya 1 nomor per sesi (Sender Pribadi).\n') +
      '\nKlik salah satu opsi di bawah, atau *Batal* untuk kembali.',
      { parse_mode: 'Markdown', ...fixSubmenuMarkup }
    );

    // Reset state dulu (user harus pilih sender sebelum input nomor)
    userState[userId] = null;
    userData.current_state = null;
    userData.last_menu_message_id = sentMsg.message_id;
    saveUser(userData);
    return;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // I0b. Tombol "🛡️ Sender Admin" → premium gate (popup notice untuk free)
  // ─────────────────────────────────────────────────────────────────────────
  if (inputText === '🛡️ Sender Admin') {
    if (!(await isAllowed(ctx, userId))) return;

    await clearPreviousNotification(ctx, userData);

    // Cek premium expired lalu periksa status premium
    checkPremiumExpired(userId);
    userData = getUser(userId);

    if (!isPremium(userId)) {
      // User FREE → pop up notice & kembali ke submenu Banding (Fix)
      const fixSubmenuRows = [
        [{ text: '👤 Sender Pribadi', style: 'primary' }],
        [{ text: '🛡️ Sender Admin', style: 'primary' }],
        [{ text: '\u274c Batal', style: 'danger' }]
      ];
      const fixSubmenuMarkup = buildReplyKeyboard(fixSubmenuRows);

      const noticeMsg = await ctx.reply(
        '🔒 *Fitur ini hanya untuk user premium.*\n\n' +
        'Silahkan berlangganan premium terlebih dahulu untuk menggunakan fitur Sender Admin.\n\n' +
        '💎 Tekan tombol *Buy Premium* untuk berlangganan, atau pilih *Sender Pribadi* / *Batal* di bawah.',
        { parse_mode: 'Markdown', ...fixSubmenuMarkup }
      );

      userState[userId] = null;
      userData.current_state = null;
      userData.last_menu_message_id = noticeMsg.message_id;
      saveUser(userData);
      return;
    }

    // User PREMIUM → tampilkan instruksi input nomor & set state admin
    const instructionMsg = BUTTON_MESSAGE_MAP['🛡️ Sender Admin'];
    const sentMsg = await ctx.reply(instructionMsg, { parse_mode: 'Markdown' });

    userState[userId] = { step: 'awaiting_fix_number_admin' };
    userData.current_state = 'awaiting_fix_number_admin';
    userData.last_menu_message_id = sentMsg.message_id;
    saveUser(userData);
    return;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // I0c. Tombol "❌ Batal" (dari submenu Banding) → kembali ke menu utama
  // ─────────────────────────────────────────────────────────────────────────
  if (inputText === '\u274c Batal') {
    delete userState[userId];
    userData.current_state = null;
    saveUser(userData);

    await clearPreviousNotification(ctx, userData);

    checkPremiumExpired(userId);
    userData = getUser(userId);

    const dashboardMessage = buildDashboardMessage(userId, userData, false);
    const replyMarkup = buildMainMenuReplyMarkup(userId);

    await ctx.reply(dashboardMessage, {
      parse_mode: 'HTML',
      ...replyMarkup
    });
    return;
  }

  // ─────────────────────────────────────────────────────────────────────
  // ────────────────────────────────────────────────────────────────────────────
  // I0d. Tombol "👤 Sender Pribadi" → cek email pribadi user
  //   1. Jika sudah ada email pribadi (my_smtp) → lanjut ke input nomor banding
  //   2. Jika belum ada → instruksikan tambah email, await user kirim email|app_pass
  // ────────────────────────────────────────────────────────────────────────────
  if (inputText === '👤 Sender Pribadi') {
    if (!(await isAllowed(ctx, userId))) return;

    await clearPreviousNotification(ctx, userData);

    checkPremiumExpired(userId);
    userData = getUser(userId);
    const userPremiumNow = isPremium(userId);

    if (hasUserSmtp(userId)) {
      // ── Kondisi 1: User sudah punya email pribadi → lanjut ke input nomor ──
      const userObj = getUser(userId);
      const myEmail = userObj.my_smtp ? userObj.my_smtp.email : '-';

      const sentMsg = await ctx.reply(
        '👤 *Banding Nomor — Sender Pribadi*\n\n' +
        'Email pribadi Anda: `' + myEmail + '`\n\n' +
        'Silakan masukkan nomor HP yang ingin diajukan banding.\n\n' +
        '📝 *Contoh:* `628123456789`\n\n' +
        (userPremiumNow
          ? '💎 *Premium:* bisa kirim sampai 10 nomor sekaligus (pisahkan dengan spasi/koma/baris baru).'
          : '🆓 *Free:* hanya 1 nomor per sesi.'),
        { parse_mode: 'Markdown' }
      );

      userState[userId] = { step: 'awaiting_fix_number_pribadi' };
      userData.current_state = 'awaiting_fix_number_pribadi';
      userData.last_menu_message_id = sentMsg.message_id;
      saveUser(userData);
      return;
    }

    // ── Kondisi 2: User belum punya email pribadi → instruksikan tambah ──
    const sentMsg2 = await ctx.reply(
      '👤 *Banding Nomor — Sender Pribadi*\n\n' +
      '⚠️ Anda belum menambahkan email pribadi untuk Sender Pribadi.\n\n' +
      'Silakan kirim email & app password Gmail Anda dengan format:\n' +
      '`email|app_password`\n\n' +
      '📝 *Contoh:* `emailpribadi@gmail.com|abcd efgh ijkl mnop`\n\n' +
      '💡 *Cara mendapatkan app password:*\n' +
      '1. Aktifkan 2FA di akun Google Anda\n' +
      '2. Buka https://myaccount.google.com/apppasswords\n' +
      '3. Buat app password (16 karakter)\n\n' +
      (userPremiumNow
        ? '💎 *Premium:* setelah email tersimpan, bisa kirim sampai 10 nomor sekaligus.'
        : '🆓 *Free:* setelah email tersimpan, hanya 1 nomor per sesi.'),
      { parse_mode: 'Markdown' }
    );

    userState[userId] = { step: 'awaiting_add_my_email' };
    userData.current_state = 'awaiting_add_my_email';
    userData.last_menu_message_id = sentMsg2.message_id;
    saveUser(userData);
    return;
  }

  // ────────────────────────────────────────────────────────────────────────────
  // I. "📁 Cek File" → khusus karena butuh state awaiting_bio_file
  // ─────────────────────────────────────────────────────────────────────
  if (inputText === '📁 Cek File') {
    if (!(await isAllowed(ctx, userId))) return;

    await clearPreviousNotification(ctx, userData);

    // Cek premium expired otomatis
    checkPremiumExpired(userId);
    userData = getUser(userId);

    // === PENGECEKAN SESSION AKTIF TERLEBIH DAHULU ===
    // Bot harus memastikan ada sender (session WhatsApp) aktif sebelum meminta user
    // mengirim file. Jika tidak ada session aktif, bot langsung memberi tahu user
    // untuk menghubungkan WA — tanpa meminta file terlebih dahulu.
    const sessionCheck = await checkActiveCekbioSession(ctx, userId);
    if (!sessionCheck.active) {
      // Tidak ada session aktif → pesan sudah dikirim oleh checkActiveCekbioSession.
      delete userState[userId];
      userData.current_state = null;
      saveUser(userData);
      return;
    }

    const messageObj = ctx.message;

    // Jika user mereply ke pesan yang berisi file document
    if (messageObj && messageObj.reply_to_message && messageObj.reply_to_message.document) {
      userData.current_state = null;
      saveUser(userData);
      return await handleCekBioFile(ctx);
    } else {
      // Tampilkan submenu Cek File dengan tombol Kembali
      const submenuButtons = buildSubmenuKeyboard([]);
      const submenuMarkup = buildReplyKeyboard(submenuButtons);

      const sentMsg = await ctx.reply(
        '📁 *Fitur Cek Bio Via File*\n\nSilakan **kirim file** (TXT/CSV/XLSX) berisi daftar nomor Anda, lalu **reply/balas file tersebut**.',
        { parse_mode: 'Markdown', ...submenuMarkup }
      );

      userState[userId] = { step: 'awaiting_bio_file' };
      userData.current_state = 'awaiting_bio_file';
      userData.last_menu_message_id = sentMsg.message_id;
      saveUser(userData);
      return;
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // J. Input teks dari user berdasarkan state aktif
  // ─────────────────────────────────────────────────────────────────────
  const state = userState[userId] || { step: userData.current_state };

  if (!state || !state.step) return next();

  // Jika fiturnya adalah fitur user biasa, wajib cek isAllowed dulu sebelum memproses input text
  if (!ADMIN_ONLY_STATES.includes(state.step)) {
      if (!(await isAllowed(ctx, userId))) {
          delete userState[userId];
          userData.current_state = null;
          saveUser(userData);
          return; 
      }
  }

  await clearPreviousNotification(ctx, userData);

  try {
    delete userState[userId];
    userData.current_state = null;
    saveUser(userData);

    switch (state.step) {
      case 'awaiting_bio_numbers':
        return await handleCekbio(ctx, inputText);

      case 'awaiting_bio_file':
        return await ctx.reply('❌ Silakan kirim *file* (TXT/CSV/XLSX), bukan teks.\n\nReply/balas file tersebut dengan menekan tombol 📁 Cek File.', { parse_mode: 'Markdown' });

      case 'awaiting_pair_number':
        return await handlePair(ctx, inputText);

      case 'awaiting_fix_number':
        // Backward-compatible: mode default = Sender Pribadi.
        return await handleFix(ctx, inputText, 'pribadi');

      case 'awaiting_fix_number_pribadi':
        return await handleFix(ctx, inputText, 'pribadi');

      case 'awaiting_fix_number_admin':
        return await handleFix(ctx, inputText, 'admin');

      case 'awaiting_add_my_email':
        return await handleAddMyEmail(ctx, inputText);

      case 'awaiting_redeem_key':
        return await handleRedeemKey(ctx, inputText);

      case 'awaiting_add_key':
        return await handleAddKey(ctx, inputText);

      case 'awaiting_delete_premium':
        return await handleDeletePremium(ctx, inputText);

      case 'awaiting_block_id':
        return await handleBlockUser(ctx, inputText);

      case 'awaiting_unblock_id':
        return await handleUnblockUser(ctx, inputText);

      case 'awaiting_add_mail':
        return await handleAddMail(ctx, inputText);

      case 'awaiting_del_mail':
        return await handleDelMail(ctx, inputText);

      case 'awaiting_add_mt':
        return await handleAddMt(ctx, inputText);

      case 'awaiting_set_mt':
        return await handleSetMt(ctx, inputText);

      case 'awaiting_del_mt':
        return await handleDelMt(ctx, inputText);

      case 'awaiting_add_sender_user':
        return await handleAddSenderUser(ctx, inputText);

      case 'awaiting_del_sender_user':
        return await handleDelSenderUser(ctx, inputText);
        
      default:
        return next();
    }
  } catch (err) {
    console.error('Error in state runner:', err);
    delete userState[userId];
    userData.current_state = null;
    saveUser(userData);
    ctx.reply('❌ Terjadi kesalahan saat memproses aksi Anda. Silakan coba lagi lewat /start.');
  }
});

// =========================================================================
// 10. INISIALISASI & JALANKAN BOT
// =========================================================================

async function startBot() {
  try {
    // 1. Daftarkan menu command TERLEBIH DAHULU ke server Telegram
    await bot.telegram.setMyCommands([
      { command: 'start', description: 'Menu Utama Dolphin Bot' }
    ]);
    console.log('✅ Menu command /start berhasil didaftarkan.');

    // 2. Jalankan bot setelah command sukses terdaftar
    await bot.launch();
    console.log('Bot Telegram berjalan...');
  } catch (err) {
    console.error('❌ Gagal menjalankan bot atau mendaftarkan command:', err.message);
  }
}

// Jalankan fungsi integrasi di atas
startBot();

// Enable graceful stop (Bagus untuk menjaga performa bot)
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));

