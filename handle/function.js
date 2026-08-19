const P = require('pino');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');

// Import dari @whiskeysockets/baileys
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidBroadcast,
  // === NAMED IMPORTS TAMBAHAN ===
  getBinaryNodeChild,
  getBinaryNodeChildString,
  S_WHATSAPP_NET,
  USyncQuery,
  USyncUser
} = require('@whiskeysockets/baileys');

// PERBAIKAN #6: Jangan import USyncBotProfileProtocol dari path internal yang rapuh.
// Gunakan API bawaan Baileys: new USyncQuery().withBotProfileProtocol()
// Jika versi Baileys Anda TIDAK punya withBotProfileProtocol(), baru fallback ke path internal
// dengan nama file yang BENAR: 'UsyncBotProfileProtocol.js' (huruf kecil 's' di 'Usync').
let USyncBotProfileProtocol = null;
try {
  // Coba path internal dengan casing yang benar sesuai source master
  USyncBotProfileProtocol =
    require('@whiskeysockets/baileys/lib/WAUSync/Protocols/UsyncBotProfileProtocol.js').USyncBotProfileProtocol;
} catch (e) {
  // Fallback: coba casing lain jika versi package berbeda
  try {
    USyncBotProfileProtocol =
      require('@whiskeysockets/baileys/lib/WAUSync/Protocols/USyncBotProfileProtocol.js').USyncBotProfileProtocol;
  } catch (e2) {
    console.warn('[WARN] USyncBotProfileProtocol tidak ditemukan via path internal. Akan fallback ke withBotProfileProtocol() bawaan.');
  }
}

const {
  USER_DB,
  EMAILS_DB,
  HISTORY_DB,
  MT_DB,
  KEYS_DB,
  LOG_CHANNEL_ID
} = require('../config');

const {
  logToChannel,
  maskId,
  formatExpiredDate,
  formatCurrency
} = require('../helpers/logger');


// =========================================================================
// CONFIGURATION & GLOBAL STATE
// =========================================================================
const OWNER_ID = "6761165616";
const TARGET_GROUP_ID = "-1003680482274";
const GROUP_LINK = "https://t.me/+E7EhYqah4tZhZjY9";
const userCooldowns = new Map();
const COOLDOWN_TIME = 60 * 1000;

// Konstanta limit cek bio
const FREE_CEK_LIMIT = 300;
const PREMIUM_CEK_LIMIT = 5000;

// Path DB untuk daftar user premium yang diizinkan memakai session admin
const SENDER_USERS_DB = path.join(__dirname, '..', 'database', 'sender_users.json');

// Path DB untuk konfigurasi paket premium (nominal, deskripsi, foto QRIS)
// Struktur: [{ key: 'buy_1', label: '1 Hari', price: 'Rp2.000', days: 1, description: '...', qrisFileId: '...', qrisSetAt: '...' }]
const PREMIUM_PACKAGES_DB = path.join(__dirname, '..', 'database', 'premium_packages.json');

// 6 paket default — dipakai saat DB belum ada / paket belum dikonfigurasi
const DEFAULT_PREMIUM_PACKAGES = [
  { key: '1',        label: '1 Hari',   price: 'Rp2.000',  days: 1,     description: '', qrisFileId: null, qrisSetAt: null },
  { key: '3',        label: '3 Hari',   price: 'Rp5.000',  days: 3,     description: '', qrisFileId: null, qrisSetAt: null },
  { key: '7',        label: '7 Hari',   price: 'Rp8.000',  days: 7,     description: '', qrisFileId: null, qrisSetAt: null },
  { key: '14',       label: '14 Hari',  price: 'Rp10.000', days: 14,    description: '', qrisFileId: null, qrisSetAt: null },
  { key: '30',       label: '30 Hari',  price: 'Rp25.000', days: 30,    description: '', qrisFileId: null, qrisSetAt: null },
  { key: 'permanent',label: 'Permanen', price: 'Rp30.000', days: 99999, description: '', qrisFileId: null, qrisSetAt: null }
];


function toJid(number) {
    let num = String(number).replace(/[^0-9]/g, '');
    if (num.startsWith('0')) num = '62' + num.slice(1); // asumsi Indonesia
    return `${num}@s.whatsapp.net`;
}

/**
 * readPremiumPackages()
 * Membaca daftar paket premium dari DB. Jika DB belum ada, inisialisasi dengan default.
 */
function readPremiumPackages() {
  try {
    if (!fs.existsSync(PREMIUM_PACKAGES_DB)) {
      const dir = path.dirname(PREMIUM_PACKAGES_DB);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(PREMIUM_PACKAGES_DB, JSON.stringify(DEFAULT_PREMIUM_PACKAGES, null, 2), 'utf8');
      return JSON.parse(JSON.stringify(DEFAULT_PREMIUM_PACKAGES));
    }
    const raw = fs.readFileSync(PREMIUM_PACKAGES_DB, 'utf8');
    const data = raw.trim() ? JSON.parse(raw) : [];
    // Pastikan semua 6 key ada (merge dengan default jika ada yang kurang)
    const result = [];
    for (const def of DEFAULT_PREMIUM_PACKAGES) {
      const found = data.find(d => d && d.key === def.key);
      if (found) {
        result.push(Object.assign({}, def, found));
      } else {
        result.push(JSON.parse(JSON.stringify(def)));
      }
    }
    return result;
  } catch (e) {
    console.error('Error readPremiumPackages:', e.message);
    return JSON.parse(JSON.stringify(DEFAULT_PREMIUM_PACKAGES));
  }
}

/**
 * writePremiumPackages(packages)
 * Menyimpan daftar paket premium ke DB.
 */
function writePremiumPackages(packages) {
  try {
    const dir = path.dirname(PREMIUM_PACKAGES_DB);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(PREMIUM_PACKAGES_DB, JSON.stringify(packages, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error('Error writePremiumPackages:', e.message);
    return false;
  }
}

/**
 * getPremiumPackage(key)
 * Mengambil satu paket premium berdasarkan key (mis. '1', 'permanent').
 */
function getPremiumPackage(key) {
  const packages = readPremiumPackages();
  return packages.find(p => p.key === key) || null;
}

/**
 * updatePremiumPackage(key, updates)
 * Update sebagian field pada paket premium (mis. { price, description, qrisFileId }).
 */
function updatePremiumPackage(key, updates) {
  const packages = readPremiumPackages();
  const idx = packages.findIndex(p => p.key === key);
  if (idx < 0) return false;
  packages[idx] = Object.assign({}, packages[idx], updates);
  return writePremiumPackages(packages);
}

// In-memory progress tracking untuk auto-continue (per user premium)
// Struktur: cekbioProgress[userId] = { numbers, results, processedCount, source, sourceType, fileName, chatId, lastUpdate }
const cekbioProgress = {};

// Tracking retry reconnect per user (mencegah reconnect loop tanpa batas)
// Struktur: reconnectAttempts[userId] = { count, lastAttempt, isPairingMode }
const reconnectAttempts = {};
const MAX_RECONNECT_ATTEMPTS = 5;        // maksimal auto-reconnect untuk sesi sudah terdaftar
const RECONNECT_BASE_DELAY = 5000;       // delay dasar 5 detik, akan backoff
const PAIRING_TIMEOUT_MS = 90000;        // 90 detik batas waktu pairing sebelum dianggap gagal

// =========================================================================
// HELPER FUNCTIONS (CORE SYSTEM & DATABASE)
// =========================================================================
function writeDb(file, data) {
  try {
    if (!file) {
      console.error("❌ Error WriteDB: Path file undefined atau kosong!");
      return false;
    }
    
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    
    fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
    return true;
  } catch (e) {
    console.error(`❌ Error WriteDB pada file [${file}]:`, e.message);
    return false;
  }
}


function readDb(file) {
  try {
    if (!file) return [];
    
    if (!fs.existsSync(file)) {
      const dir = path.dirname(file);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      
      const defaultData = file.endsWith('users.json') ? "{}" : "[]";
      fs.writeFileSync(file, defaultData, "utf8");
      return file.endsWith('users.json') ? {} : [];
    }
    
    const data = fs.readFileSync(file, "utf8");
    return data.trim() ? JSON.parse(data) : (file.endsWith('users.json') ? {} : []);
  } catch (e) {
    console.error("❌ Error ReadDB:", e.message);
    return file.endsWith('users.json') ? {} : [];
  }
}


function getUser(userId) {
  const rawData = readDb(USER_DB);
  const users = (Array.isArray(rawData) || !rawData) ? {} : rawData;

  const defaultUser = {
    id: userId.toString(),
    username: 'N/A',
    role: isOwner(userId) ? 'owner' : 'free',
    premium_expired: 0,
    is_banned: 0,
    email: null,
    last_fix: 0,
    fix_limit: 15,
    referral_points: 0,
    referred_by: null,
    referred_users: []
  };

  return users[userId] ? { ...defaultUser, ...users[userId] } : defaultUser;
}

function saveUser(user) {
  const rawData = readDb(USER_DB);
  const users = (Array.isArray(rawData) || !rawData) ? {} : rawData;
  
  users[user.id] = user;
  writeDb(USER_DB, users);
}

function isOwner(userId) {
    return userId.toString() === OWNER_ID;
}

function isAdmin(userId) {
    if (isOwner(userId)) return true;
    const user = getUser(userId);
    return user.role === 'admin';
}

function isPremium(userId) {
    if (isOwner(userId) || isAdmin(userId)) return true;
    const user = getUser(userId);
    return user.role === 'premium';
}

/**
 * checkPremiumExpired(userId)
 * Mengecek apakah premium user sudah expired.
 * Jika sudah lewat, langsung ubah role = free dan premium_expired = 0.
 * Mengembalikan user yang sudah diupdate (atau belum jika belum expired).
 */
function checkPremiumExpired(userId) {
    const user = getUser(userId);
    
    // Hanya cek untuk role premium
    if (user.role !== 'premium') return user;
    
    // Jika premium_expired masih 0 atau belum lewat, kembalikan user apa adanya
    if (!user.premium_expired || user.premium_expired === 0) return user;
    
    const now = Date.now();
    if (now >= user.premium_expired) {
        // Premium sudah expired, ubah ke free
        user.role = 'free';
        user.premium_expired = 0;
        user.fix_limit = 15; // Reset limit ke default free
        saveUser(user);
    }
    
    return user;
}

/**
 * isAllowed(ctx, userId)
 * Pengecekan berlapis untuk akses fitur bot.
 * Mengembalikan boolean true/false.
 */
async function isAllowed(ctx, userId) {
    // Cek premium expired otomatis setiap user menggunakan bot
    checkPremiumExpired(userId);
    
    const user = getUser(userId);
    
    // 1. Cek Blokir (Banned) - Berlaku untuk siapa saja
    if (user.is_banned === 1) {
        try { 
            await ctx.reply('❌ **Akses Ditolak!** Akun Anda telah diblokir/banned dari sistem oleh Owner.'); 
        } catch(e){}
        return false;
    }

    // Owner bypass sistem grup & status premium
    if (isOwner(userId)) return true;

    // 2. Cek Wajib Join Grup / Channel - Berlaku untuk semua user (Free & Premium)
    try {
        const member = await ctx.telegram.getChatMember(TARGET_GROUP_ID, parseInt(userId));
        const allowedStatuses = ['creator', 'administrator', 'member'];
        
        if (!allowedStatuses.includes(member.status)) {
            throw new Error('Not member');
        }
    } catch (error) {
        try {
            await ctx.reply(
                '⚠️ **Wajib Join Grup!**\n\nAnda harus bergabung ke grup/channel resmi kami terlebih dahulu untuk bisa menggunakan layanan bot ini.\n\n' +
                `🔗 Silakan join di sini: [KLIK DI SINI UNTUK JOIN](${GROUP_LINK})`,
                { parse_mode: 'Markdown', disable_web_page_preview: true }
            );
        } catch(e){}
        return false;
    }

    return true;
}


function checkCooldown(userId) {
  if (isAdmin(userId) || isPremium(userId)) return { allowed: true, remaining: 0 };
  
  const now = Date.now();
  const lastUsed = userCooldowns.get(userId);
  
  if (lastUsed) {
    const timePassed = now - lastUsed;
    if (timePassed < COOLDOWN_TIME) {
      const remaining = Math.ceil((COOLDOWN_TIME - timePassed) / 1000);
      return { allowed: false, remaining };
    }
  }
  
  userCooldowns.set(userId, now);
  return { allowed: true, remaining: 0 };
}

/**
 * normalizeNumber(rawNum)
 * Normalisasi nomor telepon agar valid untuk WhatsApp (JID).
 *
 * Aturan:
 *  1. Buang semua karakter non-digit.
 *  2. Jika diawali "0" → ganti dengan "62" (nomor Indonesia lokal, contoh: 08xxx → 628xxx).
 *  3. Jika diawali "8" DAN panjang setelah ditambah "62" menjadi 13-15 digit
 *     DAN prefix "8" diikuti digit bukan "4" (bukan 84 Vietnam) → anggap nomor
 *     Indonesia tanpa kode negara → tambahkan "62".
 *  4. Jika sudah diawali kode negara yang valid (mis. 84 Vietnam, 1 USA, 44 UK,
 *     49 Jerman, 501/502/504 Belize, 996 Kirgistan, dll) → biarkan apa adanya.
 *  5. Jika diawali "62" → biarkan (sudah benar).
 *
 * Perbaikan bug lama: nomor Vietnam "84"/"+84" tidak boleh berubah jadi "6284".
 */
function normalizeNumber(rawNum) {
  if (!rawNum) return '';
  let cleanNum = String(rawNum).replace(/\D/g, '');

  if (cleanNum.length === 0) return '';

  // Sudah pakai kode negara Indonesia
  if (cleanNum.startsWith('62')) {
    return cleanNum;
  }

  // Nomor lokal Indonesia dengan awalan 0 → 62
  if (cleanNum.startsWith('0')) {
    return '62' + cleanNum.substring(1);
  }

  // AWALAN "8": Bisa nomor Indonesia (8xxx tanpa 62) atau kode negara lain (84 Vietnam,
  // 81/82/86/87/88 dll). Kita hanya tambahkan "62" jika sangat jelas nomor Indonesia,
  // yaitu panjang asli 9-12 digit (8 + 8-11 digit) dan BUKAN diawali "84"/"85"/"86"/...
  // yang merupakan kode negara umum.
  if (cleanNum.startsWith('8')) {
    // Daftar prefix "8x" yang merupakan kode negara (bukan nomor Indonesia):
    // 84 Vietnam, 85 belum alokasi, 86 China, 87 Inmarsat, 88 International shared,
    // 89 juga bukan. Untuk amannya, hanya 80-83 + 89 yang aman dianggap Indonesia? Tidak.
    // Strategi lebih aman: hanya tambahkan "62" jika panjang setelah penambahan
    // menghasilkan 11-15 digit (yaitu cleanNum panjang 9-13).
    const candidate = '62' + cleanNum;
    // Nomor Indonesia valid umumnya 11-15 digit (62 + 9-13 digit).
    // Nomor Vietnam 84 + 8-10 digit = 10-12 digit total (kalau ditambah 62 jadi 12-14).
    // Karena overlap, gunakan prefix: jika diawali "84","85","86","87","88" jangan tambah 62.
    const countryCodePrefixes = ['84', '85', '86', '87', '88'];
    const startsWithCountryCode = countryCodePrefixes.some(
      (cc) => cleanNum.startsWith(cc)
    );

    if (!startsWithCountryCode && candidate.length >= 11 && candidate.length <= 15) {
      return candidate;
    }
    // Jika awalan 8x kemungkinan kode negara, biarkan apa adanya (mis. 84 Vietnam)
    return cleanNum;
  }

  // Untuk kode negara lain (1, 7, 20-99 selain kasus di atas) biarkan apa adanya.
  return cleanNum;
}

/**
 * readSenderUsers()
 * Baca daftar ID Telegram user premium yang diizinkan memakai session admin/owner.
 */
function readSenderUsers() {
  try {
    const dir = path.dirname(SENDER_USERS_DB);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(SENDER_USERS_DB)) {
      fs.writeFileSync(SENDER_USERS_DB, '[]', 'utf8');
      return [];
    }
    const raw = fs.readFileSync(SENDER_USERS_DB, 'utf8');
    return raw.trim() ? JSON.parse(raw) : [];
  } catch (e) {
    console.error('Error readSenderUsers:', e.message);
    return [];
  }
}

/**
 * writeSenderUsers(list)
 * Tulis daftar sender users ke database.
 */
function writeSenderUsers(list) {
  try {
    const dir = path.dirname(SENDER_USERS_DB);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SENDER_USERS_DB, JSON.stringify(list, null, 2), 'utf8');
    return true;
  } catch (e) {
    console.error('Error writeSenderUsers:', e.message);
    return false;
  }
}

/**
 * isAllowedSenderUser(userId)
 * Cek apakah userId terdaftar sebagai premium khusus yang boleh memakai session admin.
 */
function isAllowedSenderUser(userId) {
  const list = readSenderUsers();
  return list.some((u) => String(u.id) === String(userId));
}

/**
 * addSenderUser(targetId)
 * Tambahkan user premium khusus ke daftar sender users.
 */
function addSenderUser(targetId, addedBy) {
  const list = readSenderUsers();
  if (list.some((u) => String(u.id) === String(targetId))) {
    return { success: false, reason: 'exist' };
  }
  const user = getUser(targetId);
  list.push({
    id: String(targetId),
    username: user.username || 'N/A',
    added_by: String(addedBy),
    added_at: Date.now()
  });
  writeSenderUsers(list);
  return { success: true };
}

/**
 * removeSenderUser(targetId)
 * Hapus user premium khusus dari daftar sender users.
 */
function removeSenderUser(targetId) {
  const list = readSenderUsers();
  const idx = list.findIndex((u) => String(u.id) === String(targetId));
  if (idx === -1) return { success: false, reason: 'notfound' };
  list.splice(idx, 1);
  writeSenderUsers(list);
  return { success: true };
}

function isRepeNumber(number) {
  const s = number.toString().replace(/\D/g, '');
  if (!s) return false;
  return /^(\d)\1+$/.test(s);
}


function getVerificationPercentage(number) {
  const numStr = number.toString();
  if (isRepeNumber(number)) return 99;
  if (/(\d)\1{3,}/.test(numStr)) return 95;
  if (/(\d)\1{2,}/.test(numStr)) return 90;
  
  const digits = numStr.split('').map(Number);
  let sequentialUp = true;
  let sequentialDown = true;
  
  for (let i = 1; i < digits.length; i++) {
    if (digits[i] !== digits[i-1] + 1) sequentialUp = false;
    if (digits[i] !== digits[i-1] - 1) sequentialDown = false;
  }
  
  if (sequentialUp || sequentialDown) return 85;
  
  if (numStr.length >= 6) {
    if (numStr.length % 2 === 0) {
      const half = numStr.length / 2;
      if (numStr.slice(0, half) === numStr.slice(half)) return 80;
    }
    if (/(\d)\1(\d)\2(\d)\3/.test(numStr)) return 75;
  }
  
  if (numStr.length >= 12) return 70;
  if (numStr.length >= 10) return 60;
  if (numStr.length >= 8) return 50;
  
  return 40;
}

function getJamPercentage(bio, setAt, metaBusiness, hasPhoto = false) {
  let basePercentage = 50;

  if (bio && bio.length > 0 && bio !== 'Tidak ada bio' && bio !== 'Private / Tidak Terbaca') {
    if (bio.length > 100) basePercentage -= 20;
    else if (bio.length > 50) basePercentage -= 15;
    else if (bio.length > 20) basePercentage -= 10;
    else basePercentage -= 5;
  } else {
    basePercentage += 15;
  }

  if (setAt) {
    const now = new Date();
    const bioDate = new Date(setAt);
    const diffTime = Math.abs(now - bioDate);
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

    if (diffDays < 30) basePercentage -= 20;
    else if (diffDays < 90) basePercentage -= 10;
    else if (diffDays > 365 && diffDays <= 730) basePercentage += 15;
    else if (diffDays > 730) basePercentage += 25;
  } else {
    basePercentage += 10;
  }

  if (metaBusiness) basePercentage -= 25;

  // Faktor baru: foto profil
  if (hasPhoto) {
    basePercentage += 5; // ada foto -> akun lebih lengkap, naikkan
  } else {
    basePercentage -= 5; // tidak ada foto -> turunkan
  }

  basePercentage = Math.max(10, Math.min(90, basePercentage));
  return Math.round(basePercentage / 10) * 10;
}


function createProgressBar(current, total, length = 20) {
  const percentage = current / total;
  const filledLength = Math.round(length * percentage);
  const emptyLength = length - filledLength;
  return `[${'█'.repeat(filledLength)}${'░'.repeat(emptyLength)}]`;
}
/**
 * withTimeout(promise, ms, label)
 * Membungkus sebuah promise dengan batas waktu.
 * Jika promise tidak selesai dalam 'ms' milidetik, reject dengan TimeoutError.
 * Mencegah proses hang saat akun WhatsApp di-banned / koneksi terputus
 * dan query tidak pernah merespons.
 *
 * @param {Promise} promise - Promise yang akan dibungkus
 * @param {number} ms - Batas waktu dalam milidetik
 * @param {string} label - Label untuk debugging
 * @returns {Promise} - Promise dengan timeout
 */
function withTimeout(promise, ms, label = 'operation') {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timeout: ${label} melebihi ${ms}ms`));
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

async function getBusinessProfileAdvanced(sock, jid) {
    const result = await sock.query({
        tag: 'iq',
        attrs: {
            to: S_WHATSAPP_NET,
            type: 'get',
            xmlns: 'w:biz'
        },
        content: [
            {
                tag: 'business_profile',
                attrs: { v: '244' }, // PERBAIKAN: pakai versi yang sama dengan Baileys resmi
                content: [
                    {
                        tag: 'profile',
                        attrs: { jid }
                    }
                ]
            }
        ]
    });

    const profileNode = getBinaryNodeChild(result, 'business_profile');
    if (!profileNode) {
        return { isBusiness: false };
    }

    // PERBAIKAN: getBinaryNodeChild (tunggal) untuk profile, bukan Array.isArray manual
    const profile = getBinaryNodeChild(profileNode, 'profile');
    if (!profile) {
        // WA mengembalikan business_profile kosong -> bukan akun business
        return { isBusiness: false };
    }

    // Atribut level profile (verified_level, member_since, verified_name, tag, etc.)
    const attrs = profile.attrs || {};

    const description = getBinaryNodeChildString(profile, 'description') || null;
    const address = getBinaryNodeChildString(profile, 'address') || null;
    const email = getBinaryNodeChildString(profile, 'email') || null;

    // category WA diletakkan di <categories><category>
    const categoriesNode = getBinaryNodeChild(profile, 'categories');
    const categoryNode = categoriesNode ? getBinaryNodeChild(categoriesNode, 'category') : null;
    const category = (categoryNode && categoryNode.content && categoryNode.content.toString()) || null;

    const websites = [];
    // website bisa multiple <website> langsung di bawah profile
    if (Array.isArray(profile.content)) {
        for (const w of profile.content) {
            if (w && w.tag === 'website' && w.content) {
                websites.push(w.content.toString());
            }
        }
    }

    return {
        isBusiness: true,
        jid,
        verifiedLevel: attrs.verified_level !== undefined ? attrs.verified_level : null,
        verifiedName: attrs.verified_name || null,
        memberSince: attrs.member_since || null,
        memberSinceText: attrs.member_since_text || null,
        tag: attrs.tag || null,
        description,
        address,
        email,
        category,
        websites
    };
}



// ============================================================
// DETEKSI AI / BOT (USync <bot>) — AGENT AI
// ============================================================

/**
 * Mendeteksi apakah nomor adalah AGENT AI / bot (Meta AI, AI agent pihak
 * ketiga, dsb) memakai USync protocol <bot>.
 */
async function getBotProfile(sock, jid) {
  try {
    // Bangun query usync untuk protocol 'bot'
    let query;
    if (USyncBotProfileProtocol) {
      // Gunakan class internal yang sudah di-resolve
      query = new USyncQuery()
        .withMode('query')
        .withContext('interactive')
        .withUser(new USyncUser().withId(jid))
        .withProtocol(new USyncBotProfileProtocol());
    } else {
      // Fallback: API bawaan Baileys
      query = new USyncQuery()
        .withMode('query')
        .withContext('interactive')
        .withUser(new USyncUser().withId(jid))
        .withBotProfileProtocol();
    }

    const result = await sock.executeUSyncQuery(query);

    const entry = result?.list?.[0];
    if (!entry) {
      return { isBot: false, profileType: 'regular', jid };
    }

    // PERBAIKAN #1: protocol name adalah 'bot', BUKAN 'biz_bot'.
    // Ambil objek bot hasil parsing.
    const bot = entry.bot;

    // Jika server tidak mengembalikan node bot sama sekali -> bukan bot
    if (!bot || typeof bot !== 'object') {
      return { isBot: false, profileType: 'regular', jid };
    }

    // PERBAIKAN #2: validasi kuat berdasarkan field yang BENAR-BENAR ada
    // di BotProfileInfo: name, personaId, isDefault, description, category.
    const hasName = !!(bot.name && String(bot.name).trim().length > 0);
    const hasPersonaId = !!(bot.personaId && String(bot.personaId).trim().length > 0);
    const hasDescription = !!(bot.description && String(bot.description).trim().length > 0);
    const hasCategory = !!(bot.category && String(bot.category).trim().length > 0);
    const isDefault = bot.isDefault === true;

    const hasBotMetadata = hasName || hasPersonaId || hasDescription || hasCategory;

    // Tidak ada metadata bot apapun -> nomor biasa (bukan AI agent, bukan Meta AI)
    if (!hasBotMetadata && !isDefault) {
      return { isBot: false, profileType: 'regular', jid };
    }

    // PERBAIKAN: bedakan Meta AI default vs AI Agent custom
    // - isDefault === true  -> Meta AI bawaan WhatsApp (profileType: 'meta_ai')
    // - selain itu          -> AI Agent custom (profileType: 'ai_agent')
    const profileType = isDefault ? 'meta_ai' : 'ai_agent';

    return {
      isBot: true,
      profileType: profileType,
      jid,
      name: bot.name || (isDefault ? 'Meta AI' : 'AI Agent'),
      personaId: bot.personaId || null,
      description: bot.description || null,
      category: bot.category || null
    };
  } catch (error) {
    // Query gagal -> fallback aman: bukan bot
    return { isBot: false, profileType: 'regular', jid };
  }
}

/**
 * isBannedOrFatalError(error)
 * Mendeteksi apakah error berasal dari banned session (401/loggedOut) atau
 * error fatal lain yang menandakan akun tidak bisa dipakai lagi.
 * Dipakai untuk menentukan apakah batch cek bio harus di-abort total.
 *
 * @param {Error} error - Error dari query WhatsApp
 * @returns {boolean} - true jika error menandakan banned/fatal
 */
function isBannedOrFatalError(error) {
  if (!error) return false;
  const msg = (error.message || '').toLowerCase();
  const statusCode = error.output?.statusCode || error.attrs?.code;
  // 401 = loggedOut/banned, 515 = restart required, 500/503 = server error
  if (statusCode === 401 || statusCode === DisconnectReason.loggedOut) return true;
  if (msg.includes('logged out') || msg.includes('banned')) return true;
  if (msg.includes('unauthorized') || msg.includes('not-authorized')) return true;
  return false;
}

// Batas waktu per-query cek bio (15 detik per panggilan API WhatsApp).
// Mencegah hang total saat akun di-banned di tengah proses massal.
const CEKBIO_QUERY_TIMEOUT_MS = 15000;
async function checkNumberProfile(sock, num) {
  const result = {
    number: num,
    registered: false,
    bio: null,
    setAt: null,
    metaBusiness: false,
    hasPhoto: false,
    jamPercentage: null,
    error: false,
    banned: false,
    category: 'not_registered',
    since: null,
    verifiedName: null,
    verifiedLevel: null,
    botName: null,
    botType: null, // null = bukan bot. HANYA di-set jika isBot true.
  };

  try {
    const jid = num + '@s.whatsapp.net';

    // --- 1. Cek terdaftar (onWhatsApp) ---
    const waCheck = await withTimeout(sock.onWhatsApp(jid), CEKBIO_QUERY_TIMEOUT_MS, 'onWhatsApp');
    if (!waCheck || waCheck.length === 0 || !waCheck[0].exists) {
      return result;
    }

    const correctJid = waCheck[0].jid;
    result.registered = true;

    // --- 2. Cek bio (fetchStatus) ---
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const statusResult = await withTimeout(sock.fetchStatus(correctJid), CEKBIO_QUERY_TIMEOUT_MS, 'fetchStatus');

      if (statusResult && Array.isArray(statusResult) && statusResult.length > 0) {
        const statusObj = statusResult[0].status;
        if (statusObj && typeof statusObj === 'object') {
          const bioText = statusObj.status;
          const setAtVal = statusObj.setAt;
          result.bio = (bioText && typeof bioText === 'string' && bioText.trim().length > 0) ? bioText : 'Tidak ada bio';
          if (setAtVal) result.setAt = new Date(setAtVal);
        } else if (typeof statusObj === 'string' && statusObj.trim().length > 0) {
          result.bio = statusObj;
        } else {
          result.bio = 'Tidak ada bio';
        }
      } else {
        result.bio = 'Tidak ada bio';
      }
    } catch (bioError) {
      result.bio = 'Private / Tidak Terbaca';
      result.setAt = null;
    }

    // --- 3. Cek Bot / Agent AI (hanya set botType jika isBot === true) ---
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const botProfile = await withTimeout(
        getBotProfile(sock, correctJid),
        CEKBIO_QUERY_TIMEOUT_MS,
        'getBotProfile'
      );

      // PERBAIKAN UTAMA: cek isBot === true, BUKAN truthiness profileType
      if (botProfile && botProfile.isBot === true) {
        result.botName = botProfile.name || 'AI Agent';
        result.botType = botProfile.profileType || 'ai_agent'; // 'meta_ai' | 'ai_agent'
      }
      // Jika isBot false -> biarkan result.botType = null (default)
    } catch (botError) {
      // Abaikan error AI check, biarkan botType tetap null
    }

    // --- 4. Cek Business (pakai getBusinessProfile bawaan Baileys) ---
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const businessCheck = await withTimeout(sock.getBusinessProfile(correctJid), CEKBIO_QUERY_TIMEOUT_MS, 'getBusinessProfile');

      // PERBAIKAN: getBusinessProfile bawaan Baileys return undefined/void
      // untuk akun non-business. Jangan pakai Object.keys check karena
      // untuk akun business pun return objek dgn field. Cek truthiness objeknya.
      if (businessCheck && typeof businessCheck === 'object' && businessCheck.description !== undefined) {
        result.metaBusiness = true;
      }
    } catch (businessError) {
      result.metaBusiness = false;
    }

    // --- 4b. Business Advanced untuk verified & since ---
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const bizAdv = await withTimeout(
        getBusinessProfileAdvanced(sock, correctJid),
        CEKBIO_QUERY_TIMEOUT_MS,
        'getBusinessProfileAdvanced'
      );

      if (bizAdv && bizAdv.isBusiness) {
        result.metaBusiness = true;
        result.since = bizAdv.memberSinceText || bizAdv.memberSince || null;
        result.verifiedLevel = bizAdv.verifiedLevel ?? null;
        result.verifiedName = bizAdv.verifiedName || null;
      }
    } catch (bizAdvError) {}

    // --- 5. Cek Foto Profil ---
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const picUrl = await withTimeout(sock.profilePictureUrl(correctJid, 'image'), CEKBIO_QUERY_TIMEOUT_MS, 'profilePictureUrl');
      result.hasPhoto = !!(picUrl && typeof picUrl === 'string' && picUrl.length > 0);
    } catch (picError) {
      result.hasPhoto = false;
    }

    // --- 6. Hitung Jam Percentage ---
    result.jamPercentage = getJamPercentage(
      result.bio,
      result.setAt,
      result.metaBusiness,
      result.hasPhoto
    );

    // --- 7. Penentuan Kategori Akhir ---
    const hasRealBio = result.bio &&
      result.bio !== 'Tidak ada bio' &&
      result.bio !== 'Private / Tidak Terbaca';

    // PERBAIKAN: verifiedLevel valid = ada DAN bukan '0'/'NONE'/0
    const isVerified =
      result.verifiedLevel !== null &&
      result.verifiedLevel !== undefined &&
      String(result.verifiedLevel) !== '0' &&
      String(result.verifiedLevel).toUpperCase() !== 'NONE';

    // URUTAN PRIORITAS: AI bot > Verified > Business+bio > Business > Personal
    if (result.botType) {
      // botType hanya non-null jika isBot === true (lihat perbaikan #3)
      result.category = 'ai_bot';
    } else if (result.metaBusiness && isVerified) {
      result.category = 'verified';
    } else if (result.metaBusiness && hasRealBio) {
      result.category = 'business';
    } else if (result.metaBusiness) {
      result.category = 'business_no_bio';
    } else {
      result.category = 'personal';
    }

    return result;
  } catch (error) {
    result.error = true;
    result.category = 'error';
    if (isBannedOrFatalError(error)) {
      result.banned = true;
      console.error(`[checkNumberProfile] Banned/fatal error untuk ${num}:`, error.message);
    }
    return result;
  }
}

function createBioResultFile(results, totalNumbers, sourceType = 'Input Manual') {
  const timestamp = Date.now();
  const filename = `hasil_cekbio_${timestamp}.txt`;
  let fileContent = '';

  const hasRealBio = (r) =>
    r.registered &&
    r.bio &&
    r.bio !== 'Tidak ada bio' &&
    r.bio !== 'Private / Tidak Terbaca';

  const hasNoBio = (r) =>
    r.registered &&
    (!r.bio || r.bio === 'Tidak ada bio' || r.bio === 'Private / Tidak Terbaca');

  const formatNumber = (num) => (num.startsWith('+') ? num : `+${num}`);

  // Helper label "since" (member-since date)
  const sinceLabel = (r) => (r.since ? ` since ${formatSince(r.since)}` : '');

  // Helper ikon foto profil (hanya tampil jika foto ada)
  const photoLabel = (r) => (r.hasPhoto ? ' 🖼️' : '');

  // Helper tanggal & jam update bio (setAt) - FIX TIMESTAMP 1970
  const bioDateLabel = (r) => {
    if (!r.setAt) return '';
    
    let ts = Number(r.setAt);
    if (isNaN(ts) || ts <= 0) return '';

    // Konversi detik (10 digit) ke milidetik (13 digit)
    if (ts < 1e12) ts = ts * 1000;

    try {
      const d = new Date(ts);
      // Abaikan jika tanggal tidak valid atau bernilai Epoch (1970)
      if (isNaN(d.getTime()) || d.getFullYear() < 2000) return '';

      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
      const dateStr = `${d.getDate().toString().padStart(2, '0')} ${months[d.getMonth()]} ${d.getFullYear()}`;
      const timeStr = `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
      return ` [Bio updated: ${dateStr} ${timeStr}]`;
    } catch (e) {
      return '';
    }
  };

  // =========================================================
  // FILTER EKSKLUSIF
  // =========================================================

  // 1. Agent AI
  const aiBots = results.filter(
    (r) => r.registered && r.category === 'ai_bot' && r.botType && r.botType !== 'regular'
  );

  // 2. Meta Verified
  const metaVerified = results.filter(
    (r) => r.registered && r.category === 'verified'
  );

  const isRegularUser = (r) => r.category !== 'ai_bot' && r.category !== 'verified';

  // 3. WhatsApp Business dengan Bio
  const bizWithBio = results.filter(
    (r) => hasRealBio(r) && r.metaBusiness && isRegularUser(r)
  );

  // 4. WhatsApp Business tanpa Bio
  const bizNoBio = results.filter(
    (r) => hasNoBio(r) && r.metaBusiness && isRegularUser(r)
  );

  // 5. WhatsApp Personal
  const personalList = results.filter(
    (r) => r.registered && !r.metaBusiness && isRegularUser(r)
  );

  // 6. Tidak Terdaftar
  const notRegistered = results.filter((r) => !r.registered);


  // =========================================================
  // GENERATE ISI FILE
  // =========================================================

  fileContent += `Agent ai: ${aiBots.length}\n`;
  if (aiBots.length > 0) {
    aiBots.forEach((result) => {
      fileContent += `${formatNumber(result.number)}${sinceLabel(result)}${photoLabel(result)}\n`;
    });
  }
  fileContent += `\n`;

  fileContent += `Meta verif: ${metaVerified.length}\n`;
  if (metaVerified.length > 0) {
    metaVerified.forEach((result) => {
      fileContent += `${formatNumber(result.number)}${photoLabel(result)}\n`;
    });
  }
  fileContent += `\n`;

  fileContent += `Whatsapp business dengan bio:\n`;
  if (bizWithBio.length > 0) {
    bizWithBio.forEach((result) => {
      fileContent += `${formatNumber(result.number)}${sinceLabel(result)}${bioDateLabel(result)}${photoLabel(result)}\n`;
    });
  } else {
    fileContent += `-\n`;
  }
  fileContent += `\n`;

  fileContent += `Whatsapp business tanpa bio:\n`;
  if (bizNoBio.length > 0) {
    bizNoBio.forEach((result) => {
      fileContent += `${formatNumber(result.number)}${sinceLabel(result)}${photoLabel(result)}\n`;
    });
  } else {
    fileContent += `-\n`;
  }
  fileContent += `\n`;

  fileContent += `Whatsapp personal:\n`;
  if (personalList.length > 0) {
    personalList.forEach((result) => {
      fileContent += `${formatNumber(result.number)}${bioDateLabel(result)}${photoLabel(result)}\n`;
    });
  } else {
    fileContent += `-\n`;
  }
  fileContent += `\n`;

  fileContent += `Tidak terdaftar:\n`;
  if (notRegistered.length > 0) {
    notRegistered.forEach((result) => {
      fileContent += `${formatNumber(result.number)}\n`;
    });
  } else {
    fileContent += `-\n`;
  }

  fs.writeFileSync(filename, fileContent.trim(), 'utf8');
  return filename;
}



/**
 * Helper untuk memformat tanggal since menjadi teks simpel
 */
function formatSince(since) {
  if (!since) return '';
  if (typeof since === 'string' && isNaN(Number(since))) return since;
  let ts = Number(since);
  if (isNaN(ts)) return String(since);
  if (ts < 1e12) ts = ts * 1000;
  try {
    const d = new Date(ts);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    return `${d.getDate().toString().padStart(2, '0')} ${months[d.getMonth()]} ${d.getFullYear()}`;
  } catch (e) {
    return String(since);
  }
}



function getActiveMt() {
  const templates = readDb(MT_DB);
  if (!Array.isArray(templates) || templates.length === 0) return null;
  const active = templates.find(t => t && t.active === true);
  if (active) return active;
  return templates[templates.length - 1] || null;
}

function setupTransporter() {
  const emails = readDb(EMAILS_DB);
  if (!Array.isArray(emails) || emails.length === 0) {
    throw new Error('Belum ada akun SMTP terdaftar. Tambahkan via menu +SMTP (addmail).');
  }
  const usable = emails.filter(e => e && e.email && e.app_pass && Number(e.limit) > 0);
  if (usable.length === 0) {
    throw new Error('Semua akun SMTP sudah habis limitnya. Silakan tambah/segarkan email lewat menu SMTP.');
  }

  // Pilih email secara acak (random) dari database
  const randomIndex = Math.floor(Math.random() * usable.length);
  const account = usable[randomIndex];

  const idx = emails.findIndex(e => e.id === account.id);
  if (idx !== -1) {
    emails[idx].limit = Number(emails[idx].limit) - 1;
    writeDb(EMAILS_DB, emails);
  }

  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user: account.email, pass: account.app_pass }
  });

  if (!transporter.options) transporter.options = {};
  if (!transporter.options.auth) {
    transporter.options.auth = { user: account.email, pass: account.app_pass };
  }
  return transporter;
}

function saveHistory(historyData) {
  try {
    const history = readDb(HISTORY_DB);
    const list = Array.isArray(history) ? history : [];
    const record = {
      id: list.length > 0 ? Math.max(...list.map(h => h.id || 0)) + 1 : 1,
      timestamp: new Date().toLocaleString('id-ID'),
      created_at: Date.now(),
      ...historyData
    };
    list.push(record);
    writeDb(HISTORY_DB, list);
    return record;
  } catch (e) {
    console.error('❌ Error saveHistory:', e.message);
    return null;
  }
}

// =========================================================================
// BAILEYS WHATSAPP ENGINE CONNECTION
// =========================================================================
async function startWhatsApp(ctx, phoneNumber) {
    const userId = (ctx && typeof ctx === 'object' && ctx.from) 
        ? ctx.from.id.toString() 
        : ctx.toString();
        
    const sessionPath = path.join('sessions', userId);

    if (!fs.existsSync('sessions')) fs.mkdirSync('sessions');
    if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        logger: P({ level: 'fatal' }), 
        browser: ["Ubuntu", "Chrome", "110.0.5563.128"],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 0,
        keepAliveIntervalMs: 10000,
        shouldIgnoreJid: (jid) => isJidBroadcast(jid),
    });

    activeSessions[userId] = sock;
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;

        if (connection === 'open') {
            console.log(`[${userId}] Connected!`);
            if (!sock.isAlreadyNotified) {
                try {
                    const textNotif = '✅ *WhatsApp Terhubung!*\nMode Multi-User Aktif.';
                    if (ctx && typeof ctx === 'object' && ctx.reply) {
                        await ctx.reply(textNotif, { parse_mode: 'Markdown' }).catch(() => {});
                    } else {
                        await bot.telegram.sendMessage(userId, textNotif, { parse_mode: 'Markdown' }).catch(() => {});
                    }
                    sock.isAlreadyNotified = true;

                    // Pairing berhasil -> clear flag pairing agar handler close
                    // berikutnya (disconnect sungguhan) diperlakukan normal (Bug #3).
                    sock.isPairing = false;

                    // Catatan: Notifikasi channel saat connect WhatsApp DIHAPUS
                    // (sesuai permintaan: channel hanya untuk start, premium, cek bio, fix).
                } catch (e) {
                    console.log("Gagal kirim notif telegram:", e.message);
                }

                // === AUTO-CONTINUE PROMPT ===
                // Jika user ini punya progress cek bio yang tersimpan (terputus sebelumnya),
                // tanyakan apakah mau melanjutkan.
                // Juga cek jika yang connect adalah admin/owner, beri tahu sender users.
                try {
                    if (hasCekbioProgress(userId)) {
                        const progress = cekbioProgress[userId];
                        const resumeMsg =
                            `▶️ *Berhasil konek! Apakah kamu mau lanjutkan progress?*\n\n` +
                            `📊 Progress tersimpan: ${progress.results.length}/${progress.numbers.length} nomor\n` +
                            (progress.fileName ? `📁 File: ${progress.fileName}\n` : '') +
                            `📂 Sumber: ${progress.sourceType}\n\n` +
                            `Ketik *Lanjut* untuk melanjutkan progress\n` +
                            `Ketik *Batal* untuk kembali ke menu utama`;
                        if (ctx && typeof ctx === 'object' && ctx.reply) {
                            await ctx.reply(resumeMsg, { parse_mode: 'Markdown' }).catch(() => {});
                        } else {
                            await bot.telegram.sendMessage(userId, resumeMsg, { parse_mode: 'Markdown' }).catch(() => {});
                        }
                    }

                    // Jika yang connect adalah admin/owner, cek sender users yang punya progress
                    if (userId === OWNER_ID || getUser(userId).role === 'admin') {
                        for (const senderUserId of Object.keys(cekbioProgress)) {
                            if (senderUserId !== userId && isAllowedSenderUser(senderUserId)) {
                                const progress = cekbioProgress[senderUserId];
                                const resumeMsg =
                                    `▶️ *Session Admin sudah aktif! Apakah kamu mau lanjutkan progress?*\n\n` +
                                    `📊 Progress tersimpan: ${progress.results.length}/${progress.numbers.length} nomor\n` +
                                    (progress.fileName ? `📁 File: ${progress.fileName}\n` : '') +
                                    `📂 Sumber: ${progress.sourceType}\n\n` +
                                    `Ketik *Lanjut* untuk melanjutkan progress\n` +
                                    `Ketik *Batal* untuk kembali ke menu utama`;
                                await bot.telegram.sendMessage(senderUserId, resumeMsg, { parse_mode: 'Markdown' }).catch(() => {});
                            }
                        }
                    }
                } catch (e) {
                    console.log("Gagal cek auto-continue prompt:", e.message);
                }
            }
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.attrs?.code;
            sock.isAlreadyNotified = false;

            // Cek apakah sesi ini sudah pernah berhasil register (paired) sebelumnya
            const wasRegistered = sock.authState?.creds?.registered === true;

            // === KASUS 0: CLOSE SAAT PAIRING MASIH BERLANGSUNG (reconnectable) ===
            // (Fix Bug #3: saat pairing berlangsung, WhatsApp kadang menutup koneksi
            //  sementara lalu reconnect. Jangan kirim notifikasi "Sesi terputus/
            //  reconnect" yang menyesatkan — reconnect diam-diam saja.)
            // Hanya berlaku jika BUKAN loggedOut/banned (401) — karena jika banned,
            //  pairing memang gagal dan harus masuk KASUS 1/2.
            if (sock.isPairing === true &&
                statusCode !== DisconnectReason.loggedOut && statusCode !== 401) {
                console.log(`[${userId}] Close selama pairing (statusCode=${statusCode}), reconnect diam-diam (tidak kirim notif terputus).`);
                // Hapus socket lama, tapi reconnect TANPA notif "terputus".
                if (activeSessions[userId] === sock) {
                    delete activeSessions[userId];
                }
                // Tentukan apakah perlu minta kode pairing lagi:
                //  - Jika creds.registered sudah true (pairing sukses) -> reconnect
                //    tanpa phoneNumber (langsung connect, handler open kirim "Terhubung").
                //  - Jika belum registered -> reconnect DENGAN phoneNumber agar kode
                //    pairing bisa diminta lagi (mencegah stuck tanpa kode).
                const reconnectPhone = wasRegistered ? null : (sock._pendingPhoneNumber || null);
                setTimeout(() => {
                    if (!activeSessions[userId]) {
                        startWhatsApp(ctx, reconnectPhone);
                    }
                }, 3000);  // delay singkat, reconnect cepat
                return;  // skip KASUS 1/2/3 — tidak kirim notif negatif
            }

            // === KASUS 1: LOGGED OUT / BANNED (401) ===
            // Sesi dihapus server, hapus file & suruh user pair ulang
            if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                delete activeSessions[userId];
                delete reconnectAttempts[userId];
                const logoutMsg = '❌ Sesi Terputus (Logout/Banned). Silakan /pair ulang.';
                if (ctx && typeof ctx === 'object' && ctx.reply) {
                    await ctx.reply(logoutMsg).catch(() => {});
                } else {
                    await bot.telegram.sendMessage(userId, logoutMsg).catch(() => {});
                }
                setTimeout(() => {
                    if (fs.existsSync(sessionPath)) {
                        try { fs.rmSync(sessionPath, { recursive: true, force: true }); } catch (e) {}
                    }
                }, 2000);
            }
            // === KASUS 2: PAIRING GAGAL (sesi belum pernah register) ===
            // User sudah masukkan kode tapi WhatsApp "something wrong" / kode expired / koneksi ditolak.
            // JANGAN auto-reconnect dengan phoneNumber lagi (akan bikin loop kode salah).
            // Bersihkan socket rusak & beri tahu user untuk request kode baru.
            else if (!wasRegistered) {
                delete activeSessions[userId];
                delete reconnectAttempts[userId];

                // Tentukan pesan berdasarkan statusCode
                let failMsg;
                if (statusCode === DisconnectReason.badSession || statusCode === 400) {
                    failMsg = '❌ *Pairing Gagal!*\n\nSesi WhatsApp ditolak server (bad session).\nKode yang dimasukkan mungkin sudah kedaluwarsa atau salah.\n\nSilakan request kode pairing baru via tombol 🔗 Hubungkan WA.';
                } else if (statusCode === DisconnectReason.connectionReplaced || statusCode === 440) {
                    failMsg = '❌ *Pairing Gagal!*\n\nKoneksi diganti oleh sesi lain.\nAkun WhatsApp Anda mungkin sedang aktif di perangkat lain.\n\nSilakan request kode pairing baru via tombol 🔗 Hubungkan WA.';
                } else if (statusCode === DisconnectReason.timedOut || statusCode === 408) {
                    failMsg = '❌ *Pairing Gagal!*\n\nKoneksi timeout — kode pairing tidak diterima server dalam batas waktu.\n\nSilakan request kode pairing baru via tombol 🔗 Hubungkan WA dan masukkan kode dengan cepat.';
                } else if (statusCode === DisconnectReason.unableToConnect || statusCode === 500) {
                    failMsg = '❌ *Pairing Gagal!*\n\nTidak dapat terhubung ke server WhatsApp.\nPeriksa koneksi internet bot, lalu request kode pairing baru via tombol 🔗 Hubungkan WA.';
                } else {
                    failMsg = '❌ *Pairing Gagal!*\n\nWhatsApp menolak koneksi (kode error: ' + statusCode + ').\nKode pairing mungkin sudah kedaluwarsa atau terjadi kesalahan di sisi WhatsApp.\n\nSilakan request kode pairing baru via tombol 🔗 Hubungkan WA.';
                }

                if (ctx && typeof ctx === 'object' && ctx.reply) {
                    await ctx.reply(failMsg, { parse_mode: 'Markdown' }).catch(() => {});
                } else {
                    await bot.telegram.sendMessage(userId, failMsg, { parse_mode: 'Markdown' }).catch(() => {});
                }

                // Hapus file sesi yang rusak agar pairing berikutnya bersih
                setTimeout(() => {
                    if (fs.existsSync(sessionPath)) {
                        try { fs.rmSync(sessionPath, { recursive: true, force: true }); } catch (e) {}
                    }
                }, 2000);
            }
            // === KASUS 3: SESI SUDAH TERDAFTAR, KONEKSI TERPUTUS (reconnectable) ===
            // Sesi pernah paired (creds.registered = true), koneksi drop karena network/restart.
            // Auto-reconnect dengan backoff, tapi batasi jumlah retry.
            else {
                // Inisialisasi tracking retry
                if (!reconnectAttempts[userId]) {
                    reconnectAttempts[userId] = { count: 0, lastAttempt: 0 };
                }
                reconnectAttempts[userId].count++;
                const attempt = reconnectAttempts[userId].count;

                if (attempt > MAX_RECONNECT_ATTEMPTS) {
                    // Sudah melebihi batas retry — beri tahu user & cleanup
                    delete activeSessions[userId];
                    delete reconnectAttempts[userId];
                    const maxRetryMsg = '❌ *Sesi WhatsApp Terputus*\n\nBot sudah mencoba reconnect ' + MAX_RECONNECT_ATTEMPTS + ' kali tetapi gagal.\nKoneksi internet mungkin tidak stabil.\n\nSilakan hubungkan ulang via tombol 🔗 Hubungkan WA.';
                    if (ctx && typeof ctx === 'object' && ctx.reply) {
                        await ctx.reply(maxRetryMsg, { parse_mode: 'Markdown' }).catch(() => {});
                    } else {
                        await bot.telegram.sendMessage(userId, maxRetryMsg, { parse_mode: 'Markdown' }).catch(() => {});
                    }
                } else {
                    // Auto-reconnect dengan backoff eksponensial
                    const delay = RECONNECT_BASE_DELAY * Math.pow(2, attempt - 1);
                    // Notifikasi user pada retry pertama saja (jangan spam)
                    if (attempt === 1) {
                        const reconnectMsg = '⚠️ Sesi WhatsApp terputus. Bot mencoba menyambungkan ulang otomatis...';
                        if (ctx && typeof ctx === 'object' && ctx.reply) {
                            await ctx.reply(reconnectMsg).catch(() => {});
                        } else {
                            await bot.telegram.sendMessage(userId, reconnectMsg).catch(() => {});
                        }
                    }
                    // Hapus socket lama dari activeSessions agar tidak dipakai saat reconnect
                    if (activeSessions[userId] === sock) {
                        delete activeSessions[userId];
                    }
                    setTimeout(() => {
                        // Hanya reconnect jika tidak ada session baru yang sudah dibuat (mis. user manual pair ulang)
                        if (!activeSessions[userId]) {
                            startWhatsApp(ctx, null);  // null = jangan request pairing code lagi
                        }
                    }, delay);
                }
            }
        }
    });

    if (phoneNumber && !sock.authState.creds.registered) {
        // Tandai sesi sedang dalam mode pairing agar handler connection.update
        // tidak mengirim notifikasi "Sesi terputus/reconnect" yang menyesatkan
        // selama proses pairing berlangsung (Bug #3).
        // Flag ini akan di-clear ketika koneksi 'open' (pairing berhasil).
        sock.isPairing = true;
        // Simpan phoneNumber untuk reconnect diam-dien jika close selama pairing.
        sock._pendingPhoneNumber = phoneNumber;

        // Delay diperpendek dari 15 detik ke 3 detik agar kode pairing lebih
        // cepat muncul (Bug #3: waktu tunggu kode pairing terlalu lama).
        const PAIRING_CODE_DELAY_MS = 3000;
        setTimeout(async () => {
            try {
                // Cek ulang: socket mungkin sudah di-close & dihapus oleh connection.update handler
                if (!activeSessions[userId] || activeSessions[userId] !== sock) {
                    console.log(`[${userId}] Socket sudah tidak aktif, skip request pairing code.`);
                    return;
                }
                if (sock.authState.creds.registered) {
                    console.log(`[${userId}] Sudah registered, skip request pairing code.`);
                    return;
                }
                const code = await sock.requestPairingCode(phoneNumber);
                    const pairMsg = `🔓 KODE PAIRING: \`${code}\`\n\n⏱️ *Penting:* Masukkan kode ini ke WhatsApp Anda dalam 60 detik.\nJika gagal, request kode baru via tombol 🔗 Hubungkan WA.`;
                if (ctx && typeof ctx === 'object' && ctx.reply) {
                    await ctx.reply(pairMsg, { parse_mode: 'Markdown' }).catch(() => {});
                } else {
                    await bot.telegram.sendMessage(userId, pairMsg, { parse_mode: 'Markdown' }).catch(() => {});
                }

                // Set timeout: jika dalam PAIRING_TIMEOUT_MS belum connected, beri tahu user
                setTimeout(async () => {
                    // Jika socket masih ada, belum registered, dan belum connected -> pairing timeout
                    if (activeSessions[userId] === sock && !sock.authState?.creds?.registered && !sock.user) {
                        delete activeSessions[userId];
                        try { sock.end(undefined); } catch(e) {}
                        const timeoutMsg = '⏱️ *Waktu Pairing Habis*\n\nAnda tidak memasukkan kode pairing dalam batas waktu.\nSilakan request kode baru via tombol 🔗 Hubungkan WA.';
                        if (ctx && typeof ctx === 'object' && ctx.reply) {
                            await ctx.reply(timeoutMsg, { parse_mode: 'Markdown' }).catch(() => {});
                        } else {
                            await bot.telegram.sendMessage(userId, timeoutMsg, { parse_mode: 'Markdown' }).catch(() => {});
                        }
                    }
                }, PAIRING_TIMEOUT_MS);
            } catch (e) { 
                console.log("Pairing Error:", e.message);
                // Jika request pairing code gagal, beri tahu user
                if (activeSessions[userId] === sock) {
                    delete activeSessions[userId];
                    try { sock.end(undefined); } catch(e2) {}
                    const errMsg = '❌ Gagal meminta kode pairing. Silakan coba lagi via tombol 🔗 Hubungkan WA.';
                    if (ctx && typeof ctx === 'object' && ctx.reply) {
                        await ctx.reply(errMsg, { parse_mode: 'Markdown' }).catch(() => {});
                    } else {
                        await bot.telegram.sendMessage(userId, errMsg, { parse_mode: 'Markdown' }).catch(() => {});
                    }
                }
            }
        }, PAIRING_CODE_DELAY_MS);
    }
}

function loadExistingSessions() {
    if (!fs.existsSync('sessions')) return;
    const sessionFolders = fs.readdirSync('sessions');
    sessionFolders.forEach(userId => {
        console.log(`🔄 Auto-loading session: ${userId}`);
        startWhatsApp(userId, null); 
    });
}
loadExistingSessions();

// ==========================================
// FILE DOWNLOAD & PARSING (TXT/CSV/XLSX)
// ==========================================
const AdmZip = (() => {
  try { return require('adm-zip'); } catch (e) { return null; }
})();
const XLSX = (() => {
  try { return require('xlsx'); } catch (e) { return null; }
})();

/**
 * downloadTelegramFile(fileId, fileName)
 * Mengunduh file dari Telegram dan mengembalikan Buffer.
 * Menggunakan global.bot (instance Telegraf).
 */
async function downloadTelegramFile(fileId, fileName) {
  try {
    // Telegraf's getFileLink() returns a Promise<URL> (Node.js URL object),
    // NOT a plain string. We must extract the href string before using
    // string methods like .startsWith() and passing it to http.get().
    const fileLinkObj = await global.bot.telegram.getFileLink(fileId);
    const fileLink = (fileLinkObj && typeof fileLinkObj === 'object' && fileLinkObj.href)
      ? fileLinkObj.href
      : String(fileLinkObj);
    const https = require('https');
    const http = require('http');
    const client = fileLink.startsWith('https') ? https : http;

    return await new Promise((resolve, reject) => {
      const chunks = [];
      const req = client.get(fileLink, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          // Follow redirect
          const redirectClient = res.headers.location.startsWith('https') ? https : http;
          redirectClient.get(res.headers.location, (res2) => {
            const chunks2 = [];
            res2.on('data', (c) => chunks2.push(c));
            res2.on('end', () => resolve(Buffer.concat(chunks2)));
            res2.on('error', reject);
          }).on('error', reject);
        } else {
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve(Buffer.concat(chunks)));
          res.on('error', reject);
        }
      });
      req.on('error', reject);
    });
  } catch (e) {
    console.error('Error downloadTelegramFile:', e.message);
    return Buffer.alloc(0);
  }
}

/**
 * processFile(buffer, fileName)
 * Parsing isi file TXT/CSV/XLSX menjadi array string nomor mentah.
 * Mendukung:
 *  - Baris per nomor (dengan/awalan +)
 *  - Dipisah spasi/koma/tab/titik koma
 *  - XLSX multi-sheet & multi-kolom
 */
function processFile(buffer, fileName) {
  try {
    const ext = (fileName || '').toLowerCase().split('.').pop();
    let rawText = '';

    if (ext === 'xlsx') {
      if (!XLSX) {
        console.error('Modul xlsx belum terinstall untuk parsing XLSX');
        return [];
      }
      const wb = XLSX.read(buffer, { type: 'buffer' });
      wb.SheetNames.forEach((sheetName) => {
        const sheet = wb.Sheets[sheetName];
        const csv = XLSX.utils.sheet_to_csv(sheet, { FS: ',', RS: '\n' });
        rawText += csv + '\n';
      });
    } else {
      // TXT / CSV → langsung decode string
      rawText = buffer.toString('utf8');
    }

    // Pisah per baris, lalu per baris pecah berdasarkan spasi/koma/tab/titik koma/baris
    // PENTING: jangan strip '+' dulu di sini — normalizeNumber() yang akan handle.
    // Kita ambil token berbentuk nomor: boleh diawali '+' dan diikuti digit.
    const lines = rawText.split(/\r?\n/);
    const numbers = [];
    const tokenRegex = /\+?[0-9][0-9\-\s().]{6,}/g;

    lines.forEach((line) => {
      // Pecah berdasarkan separator umum dulu untuk dapat token yang bersih
      const parts = line.split(/[\s,;\t|]+/).map((s) => s.trim()).filter(Boolean);
      parts.forEach((part) => {
        // Ambil hanya bagian nomor dari token (buang karakter aneh selain + di depan)
        const cleaned = part.replace(/[^0-9+]/g, '');
        // Jika ada '+' hanya boleh di awal
        let normalizedToken = cleaned;
        if (normalizedToken.indexOf('+') > 0) {
          // '+' di tengah → buang semua '+' lalu tambah di awal jika aslinya ada
          const onlyDigits = normalizedToken.replace(/\+/g, '');
          if (part.trim().startsWith('+')) {
            normalizedToken = '+' + onlyDigits;
          } else {
            normalizedToken = onlyDigits;
          }
        }
        if (/[0-9]/.test(normalizedToken) && normalizedToken.replace(/\D/g, '').length >= 7) {
          numbers.push(normalizedToken);
        }
      });

      // Fallback: jika line tidak terpecah dengan baik (mis. satu baris berisi "+628xxx"),
      // gunakan regex untuk ambil nomor
      if (parts.length === 0) {
        const matches = line.match(tokenRegex);
        if (matches) {
          matches.forEach((m) => {
            const cleaned = m.trim().replace(/[^0-9+]/g, '');
            if (cleaned.replace(/\D/g, '').length >= 7) numbers.push(cleaned);
          });
        }
      }
    });

    return numbers;
  } catch (e) {
    console.error('Error processFile:', e.message);
    return [];
  }
}

function getFileSourceType(fileName) {
  const ext = (fileName || '').toLowerCase().split('.').pop();
  if (ext === 'xlsx') return 'XLSX';
  if (ext === 'csv') return 'CSV';
  return 'TXT';
}

async function checkMetaBusiness(jid, sock) {
  try {
    const profile = await sock.getBusinessProfile(jid);
    return { isBusiness: !!(profile && Object.keys(profile).length > 0) };
  } catch (e) {
    return { isBusiness: false };
  }
}

// ==========================================
// HELPER: RESOLVE SOCKET CEKBIO (SESSION SENDIRI vs SESSION ADMIN)
// ==========================================
/**
 * resolveCekbioSocket(ctx, userId)
 * Menentukan socket WhatsApp mana yang dipakai untuk cek bio:
 *  1. Prioritas 1: session sendiri (activeSessions[userId]) jika aktif.
 *  2. Prioritas 2: jika user adalah premium khusus (sender user) DAN session
 *     admin/owner aktif -> pakai session admin/owner.
 *
 * Mengembalikan: { sock, source } di mana source = 'self' | 'admin' | null
 * Jika tidak ada session aktif sama sekali, sock = null & source = null.
 */
function resolveCekbioSocket(userId) {
  // 1. Session sendiri
  const selfSock = activeSessions[userId];
  if (selfSock) {
    // Validasi socket benar-benar sehat (terhubung & registered)
    // Jika socket rusak (pairing gagal, koneksi putus), hapus dari activeSessions
    if (detectSessionBroken(selfSock) || !selfSock.user) {
      // Socket ada tapi tidak sehat — cleanup agar tidak dipakai untuk cek nomor
      try { selfSock.end(undefined); } catch(e) {}
      delete activeSessions[userId];
    } else {
      return { sock: selfSock, source: 'self' };
    }
  }

  // 2. Jika user premium khusus (sender user), coba pakai session admin/owner
  if (isAllowedSenderUser(userId)) {
    const adminSock = activeSessions[OWNER_ID];
    if (adminSock && !detectSessionBroken(adminSock) && adminSock.user) {
      return { sock: adminSock, source: 'admin' };
    }
    // Cari session admin lain (role admin) yang aktif sebagai fallback
    const usersRaw = readDb(USER_DB);
    const users = (Array.isArray(usersRaw) || !usersRaw) ? {} : usersRaw;
    for (const uid of Object.keys(users)) {
      const u = users[uid];
      if ((u.role === 'admin' || u.role === 'owner') && uid !== userId) {
        const s = activeSessions[uid];
        if (s && !detectSessionBroken(s) && s.user) {
          return { sock: s, source: 'admin' };
        }
      }
    }
  }

  return { sock: null, source: null };
}

/**
 * finalizeCekbio(ctx, results, validNumbers, sourceType, fileName, userId, source, progressMessage)
 * Menyusun file hasil & mengirim dokumen + notifikasi channel (hanya saat cek bio berhasil).
 */
async function finalizeCekbio(ctx, results, validNumbers, sourceType, fileName, userId, source, progressMessage) {
  const chatId = ctx.chat.id;
  try {
    await ctx.telegram.editMessageText(
      chatId,
      progressMessage.message_id,
      null,
      '📊 Menyusun hasil...'
    );
  } catch (e) {}

  const filename = createBioResultFile(results, validNumbers.length, sourceType);
  const withPhoto = results.filter((r) => r.registered && r.hasPhoto).length;
  const noPhoto = results.filter((r) => r.registered && !r.hasPhoto).length;
  const registeredCount = results.filter((r) => r.registered).length;
  const notRegisteredCount = results.filter((r) => !r.registered).length;
  const businessCount = results.filter((r) => r.metaBusiness).length;
  // PERBAIKAN: personal = registered, bukan business, dan TIDAK punya botType
  const personalCount = results.filter((r) => r.registered && !r.metaBusiness && !r.botType).length;
  const withBioCount = results.filter(
    (r) => r.registered && r.bio && r.bio !== 'Tidak ada bio' && r.bio !== 'Private / Tidak Terbaca'
  ).length;

  const verifiedCount = results.filter((r) => r.registered && r.category === 'verified').length;
  // PERBAIKAN: aiBotCount dihitung dari botType yang ASLI (non-null, non-regular)
  const aiBotCount = results.filter((r) => r.registered && r.botType && r.botType !== 'regular').length;

  const sourceLabel = source === 'admin' ? ' (Session Admin)' : '';
  const captionHeader = fileName
    ? `📋 *HASIL CEK BIO WHATSAPP DARI ${sourceType.toUpperCase()}*${sourceLabel}\n\n`
    : `📋 *HASIL CEK BIO WHATSAPP*${sourceLabel}\n\n`;

  let caption =
    captionHeader +
    `📊 Total: ${validNumbers.length} nomor\n` +
    `✅ Terdaftar: ${registeredCount}\n` +
    `❌ Tidak terdaftar: ${notRegisteredCount}\n` +
    `🏢 Business: ${businessCount}\n` +
    `👤 Personal: ${personalCount}\n` +
    `☑️ Meta verif: ${verifiedCount}\n` +
    `🤖 Agent AI: ${aiBotCount}\n` +
    `📝 Dengan bio: ${withBioCount}\n` +
    `🖼️ Ada foto: ${withPhoto} | Tidak ada foto: ${noPhoto}`;

  if (fileName) {
    caption += `\n\n📁 File: ${fileName}\n` + `🕔 ${new Date().toLocaleString('id-ID')}`;
  }

  await ctx.replyWithDocument(
    { source: filename },
    { caption, parse_mode: 'Markdown' }
  );

  const user = getUser(userId);
  const channelTitle = fileName ? '🗂️ Cek Bio Via File' : '📱 Cek Nomor WhatsApp';
  await logToChannel(
    global.bot,
    `${channelTitle}\n\n` +
      `👤 User: <b>${user.username || 'N/A'}</b>\n` +
      `🆔 <code>${maskId(userId)}</code>\n` +
      (fileName ? `📁 File: ${fileName}\n` : '') +
      `📊 Total: ${validNumbers.length} nomor\n` +
      `✅ Terdaftar: ${registeredCount}\n` +
      `☑️ Meta verif: ${verifiedCount} | 🤖 Agent AI: ${aiBotCount}` +
      (source === 'admin' ? `\n🔗 Sumber: Session Admin` : '')
  );

  setTimeout(() => {
    try { fs.unlinkSync(filename); } catch (e) {}
  }, 5000);
  try {
    await ctx.telegram.deleteMessage(chatId, progressMessage.message_id);
  } catch (e) {}
}

function detectSessionBroken(sock) {
  if (!sock) return true;
  if (!sock.user) return true;
  // Cek websocket state jika tersedia
  try {
    if (sock.ws && sock.ws.socket && sock.ws.socket.readyState !== 1) return true;
  } catch (e) {}
  return false;
}

/**
 * checkActiveCekbioSession(ctx, userId)
 * Melakukan pengecekan apakah ada sender (session WhatsApp) aktif untuk user,
 * SEBELUM user diminta mengirim nomor
 * Dipakai oleh entry-point menu Cekbio & CekbioFile di index.js agar bot tidak
 * langsung meminta nomor/file saat menu diklik, melainkan memastikan dulu ada
 * session aktif (session sendiri, atau session admin untuk sender user).
 *
 * Mengembalikan:
 *  - { active: true,  sock, source }  -> ada session aktif, lanjut minta nomor/file.
 *  - { active: false, sock: null }    -> tidak ada session aktif; pesan sudah dikirim ke user.
 *
 * Pesan yang dikirim saat tidak aktif disesuaikan tipe user:
 *  - Sender user (premium khusus) -> pesan session admin tidak aktif.
 *  - User biasa                   -> pesan WA belum terhubung.
 */
async function checkActiveCekbioSession(ctx, userId) {
  // Resolve socket: session sendiri atau session admin (untuk sender user)
  const { sock, source } = resolveCekbioSocket(userId);

  if (sock) {
    return { active: true, sock, source };
  }

  // Tidak ada session sama sekali -> kirim pesan sesuai tipe user
  if (isAllowedSenderUser(userId)) {
    try {
      await ctx.reply(
        '🔗 *Session Admin Tidak Aktif*\n\n' +
        'Anda adalah user premium khusus yang seharusnya memakai session admin, ' +
        'namun session admin sedang tidak terhubung.\n\n' +
        'Silakan hubungkan session Anda sendiri via tombol *🔗 Hubungkan WA*, ' +
        'atau tunggu admin menghubungkan session admin.',
        { parse_mode: 'Markdown' }
      );
    } catch (e) {}
  } else {
    try {
      await ctx.reply(
        '❌ WhatsApp belum terhubung. Gunakan tombol 🔗 Hubungkan WA untuk menghubungkan akun Anda.'
      );
    } catch (e) {}
  }

  return { active: false, sock: null, source: null };
}

// ==========================================
// 1. CEK BIO NOMOR (MANUAL)
// ==========================================
async function handleCekbio(ctx, inputText) {
  const chatId = ctx.chat.id;
  const userId = ctx.from.id.toString();

  if (!(await isAllowed(ctx, userId))) return;

  // === PENGECEKAN SESSION AKTIF TERLEBIH DAHULU ===
  // Safety net: meskipun entry-point menu sudah mengecek session sebelum meminta
  // nomor, pengecekan ini tetap dijalankan di awal agar handler tetap aman saat
  // dipanggil langsung dengan input.
  const sessionCheck = await checkActiveCekbioSession(ctx, userId);
  if (!sessionCheck.active) return;
  const { sock, source } = sessionCheck;

  // Cooldown tetap dipertahankan untuk user free
  const cooldown = checkCooldown(userId);
  if (!cooldown.allowed) {
    return ctx.reply(
      `⏰ Kamu harus menunggu ${cooldown.remaining} detik sebelum bisa menggunakan fitur ini lagi.`
    );
  }

  // Tentukan limit berdasarkan role
  const userIsPremium = isPremium(userId);
  const cekLimit = userIsPremium ? PREMIUM_CEK_LIMIT : FREE_CEK_LIMIT;

  const numbers = inputText.trim().split(/[\s,\n]+/).filter((num) => num.length > 0);
  if (numbers.length === 0)
    return ctx.reply('❌ Format salah! Kirim nomor tujuan.', { parse_mode: 'Markdown' });

  // Normalisasi nomor dengan helper baru (fix bug Vietnam 84/+84)
  const validNumbers = numbers
    .slice(0, cekLimit)
    .map((num) => normalizeNumber(num))
    .filter((num) => num.length >= 7 && num.length <= 15);

  if (validNumbers.length === 0) return ctx.reply('❌ Tidak ada nomor yang valid.');

  // Jika user free melebihi limit, beri tahu
  if (!userIsPremium && numbers.length > FREE_CEK_LIMIT) {
    await ctx.reply(
      `ℹ️ *Limit Free User*\n\n` +
      `Anda mengirim ${numbers.length} nomor, namun user free hanya bisa cek maksimal ${FREE_CEK_LIMIT} nomor per sesi.\n` +
      `Hanya ${FREE_CEK_LIMIT} nomor pertama yang akan diproses.\n\n` +
      `💎 Upgrade ke Premium untuk cek sampai ${PREMIUM_CEK_LIMIT} nomor.`,
      { parse_mode: 'Markdown' }
    );
  }

  const sourceLabel = source === 'admin' ? ' (Session Admin)' : '';

  try {
    await ctx.telegram.sendChatAction(chatId, 'typing');
    let progressMessage = await ctx.reply(`⏳ Memulai pengecekan 0/${validNumbers.length} nomor${sourceLabel}...`);
    let results = [];

    const updateProgress = async (current, total, currentNumber = '') => {
      const progressBar = createProgressBar(current, total);
      try {
        await ctx.telegram.editMessageText(
          chatId,
          progressMessage.message_id,
          null,
          `⏳ ${progressBar} ${current}/${total}${sourceLabel}\n📱 Proses: ${currentNumber}`
        );
      } catch (e) {}
    };

    const batchSize = 100;
    let aborted = false;
    let bannedDetected = false;

    for (let i = 0; i < validNumbers.length; i += batchSize) {
      // Cek kesehatan koneksi sebelum memproses batch
      if (detectSessionBroken(sock)) {
        aborted = true;
        break;
      }

      const batch = validNumbers.slice(i, i + batchSize);
      try {
        const batchPromises = batch.map((num) => checkNumberProfile(sock, num));
        // Bungkus Promise.all dengan timeout total batch (batch * query timeout + margin)
        // agar jika akun di-banned di tengah, proses tidak hang selamanya.
        const batchTimeoutMs = (batchSize * CEKBIO_QUERY_TIMEOUT_MS) + 30000;
        const batchResults = await withTimeout(Promise.all(batchPromises), batchTimeoutMs, 'batch cek bio');
        results.push(...batchResults);
        // Deteksi banned dari hasil batch -> abort segera
        if (batchResults.some(r => r && r.banned)) {
          bannedDetected = true;
          aborted = true;
          break;
        }
        await updateProgress(results.length, validNumbers.length, batch[0]);
        if (i + batchSize < validNumbers.length)
          await new Promise((resolve) => setTimeout(resolve, 1000));
      } catch (err) {
        // Jika timeout batch (akun banned/hang), abort dan simpan progress
        if (isBannedOrFatalError(err)) bannedDetected = true;
        aborted = true;
        break;
      }
    }

    // Jika proses terputus di tengah jalan (auto-continue untuk premium)
    if (aborted && results.length < validNumbers.length) {
      // Simpan progress untuk auto-continue
      cekbioProgress[userId] = {
        numbers: validNumbers,
        results: results,
        processedCount: results.length,
        source: source,
        sourceType: 'Input Manual',
        fileName: null,
        chatId: chatId,
        lastUpdate: Date.now()
      };

      await ctx.telegram.editMessageText(
        chatId,
        progressMessage.message_id,
        null,
        `⚠️ *Session Terputus/Banned*\n\n` +
        `Proses terhenti di nomor ke-${results.length} dari ${validNumbers.length}.\n` +
        `Silakan connect ulang session Anda${source === 'admin' ? ' (atau minta admin connect session admin)' : ''}.\n\n` +
        `Setelah berhasil connect, ketik *Lanjut* untuk melanjutkan progress, ` +
        `atau ketik *Batal* untuk kembali ke menu utama.`,
        { parse_mode: 'Markdown' }
      );
      return;
    }

    // Proses selesai -> finalize
    await finalizeCekbio(ctx, results, validNumbers, 'Input Manual', null, userId, source, progressMessage);

    // Bersihkan progress tracking
    delete cekbioProgress[userId];
  } catch (error) {
    ctx.reply('❌ Terjadi kesalahan sistem.');
    console.error('Error handleCekbio:', error.message);
  }
}
/**
 * resumeCekbioProgress(ctx, userId)
 * Melanjutkan progress cek bio yang terputus (auto-continue).
 * Dipanggil ketika user mengetik "Lanjut" setelah reconnect.
 */
async function resumeCekbioProgress(ctx, userId) {
  const progress = cekbioProgress[userId];
  if (!progress) {
    return ctx.reply('ℹ️ Tidak ada progress cek bio yang tersimpan untuk dilanjutkan.');
  }

  const { sock, source } = resolveCekbioSocket(userId);
  if (!sock) {
    if (isAllowedSenderUser(userId)) {
      return ctx.reply(
        '🔗 *Session Admin Tidak Aktif*\n\n' +
        'Session admin masih belum terhubung. Tunggu admin connect, lalu ketik *Lanjut* lagi.',
        { parse_mode: 'Markdown' }
      );
    }
    return ctx.reply(
      '❌ WhatsApp belum terhubung. Silakan connect ulang via tombol 🔗 Hubungkan WA, lalu ketik *Lanjut*.',
      { parse_mode: 'Markdown' }
    );
  }

  const chatId = ctx.chat.id;
  const { numbers: validNumbers, results: existingResults, sourceType, fileName } = progress;
  const sourceLabel = source === 'admin' ? ' (Session Admin)' : '';

  try {
    await ctx.telegram.sendChatAction(chatId, 'typing');
    let progressMessage = await ctx.reply(
      `▶️ *Melanjutkan progress...*\n⏳ Sudah dicek: ${existingResults.length}/${validNumbers.length} nomor${sourceLabel}`,
      { parse_mode: 'Markdown' }
    );

    let results = [...existingResults];
    const startIndex = existingResults.length;

    const updateProgress = async (current, total, currentNumber = '') => {
      const progressBar = createProgressBar(current, total);
      try {
        await ctx.telegram.editMessageText(
          chatId,
          progressMessage.message_id,
          null,
          `⏳ ${progressBar} ${current}/${total}${sourceLabel}\n📱 Proses: ${currentNumber}\n▶️ Melanjutkan dari ${startIndex}`
        );
      } catch (e) {}
    };

    const batchSize = 100;
    let aborted = false;
    let bannedDetected = false;

    for (let i = startIndex; i < validNumbers.length; i += batchSize) {
      if (detectSessionBroken(sock)) {
        aborted = true;
        break;
      }

      const batch = validNumbers.slice(i, i + batchSize);
      try {
        const batchPromises = batch.map((num) => checkNumberProfile(sock, num));
        // Bungkus Promise.all dengan timeout total batch agar tidak hang saat banned
        const batchTimeoutMs = (batchSize * CEKBIO_QUERY_TIMEOUT_MS) + 30000;
        const batchResults = await withTimeout(Promise.all(batchPromises), batchTimeoutMs, 'resume batch cek bio');
        results.push(...batchResults);
        // Deteksi banned dari hasil batch -> abort segera
        if (batchResults.some(r => r && r.banned)) {
          bannedDetected = true;
          aborted = true;
          break;
        }
        await updateProgress(results.length, validNumbers.length, batch[0]);
        if (i + batchSize < validNumbers.length)
          await new Promise((resolve) => setTimeout(resolve, 1000));
      } catch (err) {
        if (isBannedOrFatalError(err)) bannedDetected = true;
        aborted = true;
        break;
      }
    }

    if (aborted && results.length < validNumbers.length) {
      // Update progress tersimpan
      cekbioProgress[userId] = {
        ...progress,
        results: results,
        processedCount: results.length,
        lastUpdate: Date.now()
      };

      await ctx.telegram.editMessageText(
        chatId,
        progressMessage.message_id,
        null,
        `⚠️ *Session Terputus/Banned Lagi*\n\n` +
        `Proses terhenti di nomor ke-${results.length} dari ${validNumbers.length}.\n` +
        `Silakan connect ulang, lalu ketik *Lanjut* untuk melanjutkan, atau *Batal* untuk kembali ke menu.`,
        { parse_mode: 'Markdown' }
      );
      return;
    }

    // Selesai -> finalize
    await finalizeCekbio(ctx, results, validNumbers, sourceType, fileName, userId, source, progressMessage);
    delete cekbioProgress[userId];
  } catch (error) {
    ctx.reply('❌ Terjadi kesalahan saat melanjutkan progress.');
    console.error('Error resumeCekbioProgress:', error.message);
  }
}

/**
 * cancelCekbioProgress(ctx, userId)
 * Membatalkan progress cek bio yang tersimpan dan kembali ke menu utama.
 */
async function cancelCekbioProgress(ctx, userId) {
  if (cekbioProgress[userId]) {
    delete cekbioProgress[userId];
    await ctx.reply('✅ Progress cek bio dibatalkan. Kembali ke menu utama.');
  } else {
    await ctx.reply('ℹ️ Tidak ada progress yang dibatalkan.');
  }
}

/**
 * hasCekbioProgress(userId)
 * Cek apakah user punya progress cek bio yang tersimpan.
 */
function hasCekbioProgress(userId) {
  return !!cekbioProgress[userId];
}


// ==========================================
// 2. CEK BIO VIA FILE
// ==========================================

async function handleCekBioFile(ctx) {
  const chatId = ctx.chat?.id;
  const userId = ctx.from?.id.toString();

  if (!userId || !chatId) return;

  // FIX: isAllowed menerima (ctx, userId), bukan (userId) saja
  if (!(await isAllowed(ctx, userId))) {
    return ctx.reply(
      '❌ Kamu belum verifikasi! Join grup via tombol di /start untuk menggunakan bot.'
    );
  }

  // === PENGECEKAN SESSION AKTIF TERLEBIH DAHULU ===
  // Safety net: meskipun entry-point menu sudah mengecek session sebelum meminta
  // file, pengecekan ini tetap dijalankan di awal agar handler tetap aman saat
  // dipanggil langsung dengan file (mis. user reply file lama lalu klik tombol).
  const sessionCheck = await checkActiveCekbioSession(ctx, userId);
  if (!sessionCheck.active) return;
  const { sock, source } = sessionCheck;

  // Cooldown tetap dipertahankan
  const cooldown = checkCooldown(userId);
  if (!cooldown.allowed) {
    return ctx.reply(
      `⏰ Kamu harus menunggu ${cooldown.remaining} detik sebelum bisa menggunakan fitur ini lagi.`
    );
  }

  // Tentukan limit berdasarkan role
  const userIsPremium = isPremium(userId);
  const cekLimit = userIsPremium ? PREMIUM_CEK_LIMIT : FREE_CEK_LIMIT;

  // Bersihkan progress cek bio lama agar tidak ada kontaminasi data file sebelumnya.
  // (Fix Bug #2: user ganti file baru tidak boleh memproses data file lama.)
  if (cekbioProgress[userId]) {
    delete cekbioProgress[userId];
  }

  const messageObj = ctx.message || (ctx.callbackQuery ? ctx.callbackQuery.message : null);

  // --- Resolusi file yang akan diproses ---
  // PRIORITAS: file baru yang baru saja dikirim (messageObj.document) JIKA ada.
  // Ini memastikan ketika user mengirim/mengganti file baru, file baru yang
  // diproses — bukan file lama yang ada di reply_to_message.
  // (Fix Bug #2: bot selalu memproses file pertama yang dikirim.)
  //
  // Kasus penggunaan:
  //  a) User kirim file baru (messageObj.document ada)        -> pakai file baru.
  //  b) User reply file lama lalu klik tombol "Cek File"
  //     (ctx.message.document tidak ada, tapi reply_to_message.document ada) -> pakai file lama.
  //  c) User reply pesan teks biasa                            -> tidak ada file -> error.
  let fileSourceMessage = null;

  if (messageObj && messageObj.document) {
    // Kasus (a): file baru yang baru dikirim
    fileSourceMessage = messageObj;
  } else if (messageObj && messageObj.reply_to_message && messageObj.reply_to_message.document) {
    // Kasus (b): reply ke file lama
    fileSourceMessage = messageObj.reply_to_message;
  }

  if (!fileSourceMessage) {
    return ctx.reply(
      '❌ Format salah!\n\n' +
        '✅ Gunakan: Kirim file TXT/CSV/XLSX baru, ATAU reply file lama lalu klik tombol / command\n' +
        '📝 Contoh: Kirim file berisi nomor, lalu reply file tersebut\n\n' +
        '💡 *Note:* Mendukung format TXT, CSV, dan XLSX\n' +
        '💡 *Limit:* Free ' + FREE_CEK_LIMIT + ' nomor | Premium ' + PREMIUM_CEK_LIMIT + ' nomor',
      { parse_mode: 'Markdown' }
    );
  }

  const fileDocument = fileSourceMessage.document;

  const fileName = fileDocument.file_name || '';
  const supportedFormats = ['txt', 'csv', 'xlsx'];
  const fileExtension = fileName.toLowerCase().split('.').pop();

  if (!supportedFormats.includes(fileExtension)) {
    return ctx.reply('❌ Format file tidak didukung. Gunakan file TXT, CSV, atau XLSX.');
  }

  try {
    await ctx.telegram.sendChatAction(chatId, 'typing');

    // Selalu unduh file dari file_id yang BENAR (file baru atau file yang di-reply).
    // Jangan cache buffer lama — setiap pemanggilan unduh ulang agar isi selalu segar.
    const fileBuffer = await downloadTelegramFile(fileDocument.file_id, fileName);
    if (!fileBuffer || fileBuffer.length === 0) {
      return ctx.reply('❌ Gagal mengunduh file dari Telegram. Coba kirim ulang file tersebut.');
    }

    // Parsing file (mendukung nomor dengan awalan +)
    const numbers = processFile(fileBuffer, fileName);

    if (numbers.length === 0) {
      return ctx.reply('❌ File tidak berisi nomor yang valid. Pastikan file berisi daftar nomor (boleh dengan awalan +).');
    }

    // Normalisasi nomor dengan helper baru (fix bug Vietnam 84/+84 & awalan +)
    const validNumbers = numbers
      .slice(0, cekLimit)
      .map((num) => normalizeNumber(num))
      .filter((num) => num.length >= 7 && num.length <= 15);

    if (validNumbers.length === 0) {
      return ctx.reply('❌ Tidak ada nomor yang valid dalam file.');
    }

    // Jika user free melebihi limit, beri tahu
    if (!userIsPremium && numbers.length > FREE_CEK_LIMIT) {
      await ctx.reply(
        `ℹ️ *Limit Free User*\n\n` +
        `File berisi ${numbers.length} nomor, namun user free hanya bisa cek maksimal ${FREE_CEK_LIMIT} nomor.\n` +
        `Hanya ${FREE_CEK_LIMIT} nomor pertama yang akan diproses.\n\n` +
        `💎 Upgrade ke Premium untuk cek sampai ${PREMIUM_CEK_LIMIT} nomor.`,
        { parse_mode: 'Markdown' }
      );
    }

    if (validNumbers.length > 1000) {
      await ctx.reply(
        `⚠️ Peringatan: Anda akan memproses ${validNumbers.length} nomor. Proses mungkin memakan waktu lama.`
      );
    }

    const fileSourceType = getFileSourceType(fileName);
    const sourceLabel = source === 'admin' ? ' (Session Admin)' : '';

    let progressMessage = await ctx.reply(
      `⏳ Memulai pengecekan 0/${validNumbers.length} nomor${sourceLabel}...`
    );
    let results = [];

    const updateProgress = async (current, total, currentNumber = '') => {
      const progressBar = createProgressBar(current, total);
      const msgText =
        `⏳ ${progressBar} ${current.toString().padStart(5)}/${total}${sourceLabel}\n` +
        `📱 Sedang memproses: ${currentNumber || '...'}\n` +
        `📁 Sumber: ${fileSourceType}`;

      try {
        await ctx.telegram.editMessageText(chatId, progressMessage.message_id, null, msgText);
      } catch (error) {}
    };

    const batchSize = 100;
    let aborted = false;
    let bannedDetected = false;

    for (let i = 0; i < validNumbers.length; i += batchSize) {
      // Cek kesehatan koneksi sebelum memproses batch
      if (detectSessionBroken(sock)) {
        aborted = true;
        break;
      }

      const batch = validNumbers.slice(i, i + batchSize);
      try {
        const batchPromises = batch.map((num) => checkNumberProfile(sock, num));
        // Bungkus Promise.all dengan timeout total batch agar tidak hang saat banned
        const batchTimeoutMs = (batchSize * CEKBIO_QUERY_TIMEOUT_MS) + 30000;
        const batchResults = await withTimeout(Promise.all(batchPromises), batchTimeoutMs, 'file batch cek bio');
        results.push(...batchResults);
        // Deteksi banned dari hasil batch -> abort segera
        if (batchResults.some(r => r && r.banned)) {
          bannedDetected = true;
          aborted = true;
          break;
        }
        await updateProgress(results.length, validNumbers.length, batch[0]);
        if (i + batchSize < validNumbers.length) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      } catch (err) {
        if (isBannedOrFatalError(err)) bannedDetected = true;

        aborted = true;
        break;
      }
    }

    // Jika proses terputus di tengah jalan (auto-continue)
    if (aborted && results.length < validNumbers.length) {
      cekbioProgress[userId] = {
        numbers: validNumbers,
        results: results,
        processedCount: results.length,
        source: source,
        sourceType: fileSourceType,
        fileName: fileName,
        chatId: chatId,
        lastUpdate: Date.now()
      };

      await ctx.telegram.editMessageText(
        chatId,
        progressMessage.message_id,
        null,
        `⚠️ *Session Terputus/Banned*\n\n` +
        `Proses terhenti di nomor ke-${results.length} dari ${validNumbers.length}.\n` +
        `Silakan connect ulang session Anda${source === 'admin' ? ' (atau minta admin connect session admin)' : ''}.\n\n` +
        `Setelah berhasil connect, ketik *Lanjut* untuk melanjutkan progress, ` +
        `atau ketik *Batal* untuk kembali ke menu utama.`,
        { parse_mode: 'Markdown' }
      );
      return;
    }

    // Selesai -> finalize
    await finalizeCekbio(ctx, results, validNumbers, fileSourceType, fileName, userId, source, progressMessage);
    delete cekbioProgress[userId];

    if (ctx.callbackQuery) {
      try {
        await ctx.answerCbQuery();
      } catch (e) {}
    }
  } catch (error) {
    console.error('Error dalam command cekbiofile:', error);
    ctx.reply(
      `❌ Terjadi kesalahan sistem: ${error.message}. Pastikan file berisi nomor yang valid dan coba lagi.`
    );
  }
}
// ==========================================
// 3. PAIR WA SESSION
// ==========================================
async function handlePair(ctx, phoneNumber) {
    const userId = ctx.from?.id.toString();
    if (!userId) return;

    if (!phoneNumber) return ctx.reply('❌ Format salah! Contoh: 628xxx');

    // Cek apakah sudah ada session aktif yang sehat
    if (activeSessions[userId]) {
        const existingSock = activeSessions[userId];
        if (existingSock?.user || existingSock?.authState?.creds?.registered) {
            return ctx.reply('⚠️ Kamu sudah terhubung ke WhatsApp. Gunakan logout jika ingin mengganti nomor.');
        }
        // Socket ada tapi tidak sehat (pairing gagal sebelumnya) — cleanup dulu
        try { existingSock.end(undefined); } catch(e) {}
        delete activeSessions[userId];
        delete reconnectAttempts[userId];
        // Hapus file sesi yang rusak agar pairing berikutnya bersih
        const oldSessionPath = path.join('sessions', userId);
        if (fs.existsSync(oldSessionPath)) {
            try { fs.rmSync(oldSessionPath, { recursive: true, force: true }); } catch(e) {}
        }
    }

    try {
        await ctx.reply('⏳ *Sedang menginisialisasi sesi dan meminta kode pairing...*\nMohon tunggu sekitar 15 detik.', { parse_mode: 'Markdown' });
        await startWhatsApp(ctx, phoneNumber.replace(/[^0-9]/g, ''));
    } catch (error) {
        await ctx.reply('❌ Terjadi kesalahan saat memulai sesi.');

    }
}

// ==========================================
// 4. LOGOUT WA SESSION
// ==========================================
async function handleLogout(ctx) {
    const userId = ctx.from.id.toString();
    const sessionPath = path.join('sessions', userId);
    let userData = getUser(userId);

    try {
        const sock = activeSessions[userId];

        if (!sock && !fs.existsSync(sessionPath)) {
            const sentMsg = await ctx.reply('❌ Kamu tidak memiliki sesi aktif atau data login yang tersimpan.');
            userData.last_menu_message_id = sentMsg.message_id;
            saveUser(userData);
            return;
        }

        const processMsg = await ctx.reply('⏳ Sedang menghapus sesi dan memutus koneksi...');

        if (sock) {
            try { await sock.logout(); sock.end(); } catch (err) {}
        }

        if (activeSessions[userId]) delete activeSessions[userId];

        if (fs.existsSync(sessionPath)) {
            await new Promise(resolve => setTimeout(resolve, 2000));
            try { fs.rmSync(sessionPath, { recursive: true, force: true }); } catch (fsErr) {}
        }

        try { await ctx.telegram.deleteMessage(ctx.chat.id, processMsg.message_id); } catch (e) {}

        const successMsg = await ctx.reply('✅ *Sesi WhatsApp Berhasil Dihapus!*\n\nData login kamu telah dibersihkan.', { parse_mode: 'Markdown' });
        userData.last_menu_message_id = successMsg.message_id;
        saveUser(userData);
        

    } catch (error) {
        const errorMsg = await ctx.reply('❌ Gagal menghapus sesi secara bersih.');
        userData.last_menu_message_id = errorMsg.message_id;
        saveUser(userData);
        

    }
}

// ==========================================
// 5. BANDING NOMOR (FIX) - REFACTORED
// ==========================================
// Konstanta jumlah maksimal nomor yang bisa dibanding sekaligus per sesi.
// - User premium/admin: sampai FIX_PREMIUM_BATCH nomor (10).
// - User free: hanya 1 nomor per sesi.
const FIX_FREE_BATCH = 1;
const FIX_PREMIUM_BATCH = 10;

/**
 * setupAdminTransporter()
 * Membuat transporter SMTP yang menggunakan akun email sender admin/owner.
 * Berbeda dari setupTransporter() biasa (yang memilih email random dari pool
 * dan mengurangi limit-nya), transporter admin ini dipakai untuk mode
 * "Sender Admin" — fitur premium khusus di mana user premium meminjam
 * email admin untuk mengirim banding.
 *
 * Strategi pemilihan email admin:
 *  1. Prioritas: email yang ditandai is_admin === true di EMAILS_DB (pool admin).
 *  2. Jika tidak ada tanda is_admin, fallback ke email pertama yang masih punya limit.
 *  3. Jika tidak ada email sama sekali / semua habis, lempar Error.
 *
 * Catatan: limit pool admin TIDAK dikurangi di sini (mode sender admin
 * menggunakan kuota premium, bukan kuota pool SMTP biasa).
 */
function setupAdminTransporter() {
  const emails = readDb(EMAILS_DB);
  if (!Array.isArray(emails) || emails.length === 0) {
    throw new Error('Belum ada akun SMTP terdaftar. Tambahkan via menu +SMTP (addmail).');
  }

  // 1. Cari email yang ditandai sebagai sender admin (is_admin === true) & masih ada limit
  const adminPool = emails.filter(e => e && e.email && e.app_pass && e.is_admin === true && Number(e.limit) > 0);

  let account;
  if (adminPool.length > 0) {
    // Pilih random dari pool admin
    const randomIndex = Math.floor(Math.random() * adminPool.length);
    account = adminPool[randomIndex];
  } else {
    // 2. Fallback: email pertama yang masih punya limit (umumnya milik owner/admin)
    const usable = emails.filter(e => e && e.email && e.app_pass && Number(e.limit) > 0);
    if (usable.length === 0) {
      throw new Error('Semua akun SMTP sudah habis limitnya. Silakan tambah/segarkan email lewat menu SMTP.');
    }
    const randomIndex = Math.floor(Math.random() * usable.length);
    account = usable[randomIndex];
  }

  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user: account.email, pass: account.app_pass }
  });

  if (!transporter.options) transporter.options = {};
  if (!transporter.options.auth) {
    transporter.options.auth = { user: account.email, pass: account.app_pass };
  }
  return transporter;
}

/**
 * isFixAdminSenderAllowed(userId)
 * Menentukan apakah user diperbolehkan memakai mode "Sender Admin" untuk fitur /fix.
 * Syarat: user premium (isPremium). Owner/admin selalu diizinkan.
 */
function isFixAdminSenderAllowed(userId) {
  if (isOwner(userId) || isAdmin(userId)) return true;
  return isPremium(userId);
}

/**
 * hasUserSmtp(userId)
 * Cek apakah user sudah memiliki email pribadi (sender pribadi) tersimpan.
 * Email pribadi disimpan di field user.my_smtp = { email, app_pass }.
 * Mengembalikan true jika ada & valid (email & app_pass tidak kosong).
 */
function hasUserSmtp(userId) {
  const user = getUser(userId);
  return !!(user && user.my_smtp && user.my_smtp.email && user.my_smtp.app_pass);
}

/**
 * setupUserTransporter(userId)
 * Membuat nodemailer transporter menggunakan email pribadi user (my_smtp).
 * - Jika user punya my_smtp (email + app_pass), pakai email tersebut.
 *   Limit TIDAK dikurangi (ini email pribadi user, bukan pool admin).
 * - Jika user TIDAK punya my_smtp, fallback ke setupTransporter() (pool global).
 *   Pada fallback, limit pool akan di-decrement seperti biasa.
 * Mengembalikan { transporter, source } dimana source = 'pribadi' | 'pool'.
 */
function setupUserTransporter(userId) {
  const user = getUser(userId);

  // 1. Coba pakai email pribadi user
  if (user && user.my_smtp && user.my_smtp.email && user.my_smtp.app_pass) {
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: user.my_smtp.email, pass: user.my_smtp.app_pass }
    });
    if (!transporter.options) transporter.options = {};
    if (!transporter.options.auth) {
      transporter.options.auth = { user: user.my_smtp.email, pass: user.my_smtp.app_pass };
    }
    return { transporter, source: 'pribadi' };
  }

  // 2. Fallback: pool global (limit di-decrement di dalam setupTransporter)
  const transporter = setupTransporter();
  return { transporter, source: 'pool' };
}

/**
 * handleAddMyEmail(ctx, inputText)
 * Handler untuk user menambahkan email pribadi (sender pribadi).
 * Format input: email|app_password  (sama seperti handleAddMail admin).
 * Email disimpan ke user.my_smtp = { email, app_pass, added_at }.
 * Setelah berhasil disimpan, user otomatis diarahkan ke input nomor banding
 * (state awaiting_fix_number_pribadi) supaya langsung bisa kirim.
 */
async function handleAddMyEmail(ctx, inputText) {
  const userId = ctx.from.id;
  const username = ctx.from.username || ctx.from.first_name || 'User';

  if (!(await isAllowed(ctx, userId))) return;

  const args = (inputText || '').trim();
  if (!args.includes('|')) {
    return ctx.reply(
      '📝 *Format salah!*\n\n' +
      'Silakan kirim email & app password dengan format:\n' +
      '`email|app_password`\n\n' +
      'Contoh: `mypribadi@gmail.com|abcd efgh ijkl mnop`',
      { parse_mode: 'Markdown' }
    );
  }

  const parts = args.split('|').map(s => s.trim());
  const email = parts[0];
  const appPass = parts.slice(1).join('|').trim(); // app_pass bisa mengandung spasi

  if (!email || !appPass) {
    return ctx.reply(
      '❌ *Email atau app password kosong.*\n\n' +
      'Format: `email|app_password`',
      { parse_mode: 'Markdown' }
    );
  }

  try {
    const user = getUser(userId);
    user.my_smtp = {
      email: email,
      app_pass: appPass,
      added_at: new Date().toLocaleString('id-ID')
    };
    saveUser(user);

    await ctx.reply(
      '✅ *Email pribadi berhasil disimpan!*\n\n' +
      '📧 Email: `' + email + '`\n\n' +
      'Sekarang kamu bisa kirim banding via *Sender Pribadi* menggunakan emailmu sendiri.\n' +
      'Silakan masukkan nomor HP yang ingin diajukan banding.\n\n' +
      '📝 *Contoh:* `628123456789`\n' +
      (isPremium(userId)
        ? '💎 *Premium:* bisa kirim sampai 10 nomor sekaligus (pisahkan dengan spasi/koma/baris baru).'
        : '🆓 *Free:* hanya 1 nomor per sesi.'),
      { parse_mode: 'Markdown' }
    );

    // Set state agar input berikutnya langsung diproses sebagai nomor banding pribadi
    if (typeof global !== 'undefined' && global.userState) {
      global.userState[userId] = { step: 'awaiting_fix_number_pribadi' };
    }
    // Sinkronkan current_state di user object juga
    const syncUser = getUser(userId);
    syncUser.current_state = 'awaiting_fix_number_pribadi';
    saveUser(syncUser);
    return;
  } catch (e) {
    return ctx.reply('❌ Gagal menyimpan email pribadi. Silakan coba lagi.');
  }
}

/**
 * normalizeFixNumber(rawNum)
 * Normalisasi satu nomor untuk keperluan banding (fix).
 * Aturan serupa normalizeNumber() tapi disederhanakan untuk input banding:
 *  - buang semua karakter non-digit (kecuali tetap hilangkan '+').
 *  - awalan '0' -> '62'.
 *  - awalan '8' (tanpa 62) -> tambah '62'.
 *  - sudah '62' -> biarkan.
 * Mengembalikan string nomor yang sudah bersih, atau '' jika tidak valid.
 */
function normalizeFixNumber(rawNum) {
  if (!rawNum) return '';
  let num = String(rawNum).replace(/[^0-9+]/g, '');
  if (!num) return '';
  if (num.startsWith('+')) num = num.substring(1);

  if (num.startsWith('62')) {
    // sudah kode negara Indonesia
  } else if (num.startsWith('0')) {
    num = '62' + num.substring(1);
  } else if (num.startsWith('8')) {
    num = '62' + num;
  }

  if (num.length < 10 || num.length > 15) return '';
  return num;
}

/**
 * handleFix(ctx, input, senderType)
 * Mengirim banding nomor (email ke pihak WhatsApp support) sesuai template MT aktif.
 *
 * Parameter:
 *  - ctx        : context Telegram.
 *  - input      : input dari user. Bisa 1 nomor (lama) atau list nomor
 *                 (dipisah spasi / koma / baris baru) untuk user premium.
 *  - senderType : 'pribadi' (default) | 'admin'.
 *      * 'pribadi' -> pakai email pribadi user (setupUserTransporter) jika sudah
 *        diset (field user.my_smtp). Jika belum ada, fallback ke pool SMTP global
 *        (setupTransporter). Tersedia untuk semua user.
 *        Free: 1 nomor/sesi. Premium: sampai 10 nomor/sesi.
 *      * 'admin'   -> pakai email sender admin (setupAdminTransporter). Hanya
 *        untuk premium/admin yang diizinkan (isFixAdminSenderAllowed). Premium:
 *        sampai 10 nomor/sesi.
 *
 * Kompatibilitas: jika dipanggil tanpa senderType (mis. dari handler lama),
 * otomatis dianggap mode 'pribadi' agar tidak break.
 */
async function handleFix(ctx, input, senderType = 'pribadi') {
  const userId = ctx.from.id;
  const username = ctx.from.username || ctx.from.first_name || 'User';

  if (!(await isAllowed(ctx, userId))) return;

  const cooldown = checkCooldown(userId);
  if (!cooldown.allowed) return ctx.reply(`⏰ Kamu harus menunggu ${cooldown.remaining} detik.`);

  if (!input) return ctx.reply('❌ Format salah! Contoh: 628123456789');

  const user = getUser(userId);
  const userIsPremium = isPremium(userId);
  const userIsAdmin = isAdmin(userId);

  // ----- Validasi mode Sender Admin (premium khusus) -----
  if (senderType === 'admin') {
    if (!isFixAdminSenderAllowed(userId)) {
      return ctx.reply(
        '🔒 *Fitur Sender Admin hanya untuk user premium.*\n\n' +
        'Silahkan berlangganan premium terlebih dahulu untuk menggunakan fitur ini.',
        { parse_mode: 'Markdown' }
      );
    }
  }

  // ----- Tentukan kuota batch sesuai role & mode -----
  // Premium/admin bisa kirim sampai FIX_PREMIUM_BATCH nomor sekaligus.
  // Free hanya 1 nomor per sesi (mode pribadi).
  const maxBatch = (userIsAdmin || userIsPremium) ? FIX_PREMIUM_BATCH : FIX_FREE_BATCH;

  // ----- Parse list nomor dari input -----
  const rawNumbers = String(input).trim().split(/[\s,\n]+/).filter(n => n && n.length > 0);

  if (rawNumbers.length === 0) {
    return ctx.reply('❌ Format salah! Contoh: 628123456789');
  }

  // Normalisasi tiap nomor & buang yang tidak valid
  let numbers = rawNumbers.map(n => normalizeFixNumber(n)).filter(n => n.length > 0);

  if (numbers.length === 0) {
    return ctx.reply('❌ Tidak ada nomor yang valid. Pastikan format nomor benar (contoh: 628123456789).');
  }

  // Potong sesuai kuota batch
  if (numbers.length > maxBatch) {
    const trimmedCount = numbers.length - maxBatch;
    numbers = numbers.slice(0, maxBatch);
    if (!userIsPremium && !userIsAdmin) {
      await ctx.reply(
        `ℹ️ *Limit Free User*\n\n` +
        `Anda mengirim ${rawNumbers.length} nomor, namun user free hanya bisa banding 1 nomor per sesi.\n` +
        `Hanya 1 nomor pertama yang akan diproses.\n\n` +
        `💎 Upgrade ke Premium untuk banding sampai ${FIX_PREMIUM_BATCH} nomor sekaligus.`,
        { parse_mode: 'Markdown' }
      );
    } else {
      await ctx.reply(
        `ℹ️ *Limit Batch Tercapai*\n\n` +
        `Anda mengirim ${rawNumbers.length} nomor, namun maksimal ${FIX_PREMIUM_BATCH} nomor per sesi.\n` +
        `Hanya ${maxBatch} nomor pertama yang akan diproses${trimmedCount > 0 ? ` (${trimmedCount} nomor diabaikan)` : ''}.`,
        { parse_mode: 'Markdown' }
      );
    }
  }

  // ----- Cek limit fix untuk user free -----
  // Hitung berapa nomor yang akan benar-benar dikirim
  const totalToSend = numbers.length;
  if (!userIsAdmin && !userIsPremium && user.fix_limit < totalToSend) {
    return ctx.reply(
      `❌ **Limit /fix** Anda tidak cukup.\n\n` +
      `Sisa limit: ${user.fix_limit}x | Nomor dikirim: ${totalToSend}x\n\n` +
      `💎 Upgrade ke **Premium** untuk mendapat limit tidak terbatas & kirim sampai ${FIX_PREMIUM_BATCH} nomor sekaligus!`,
      { parse_mode: 'Markdown' }
    );
  }

  const activeTemplate = getActiveMt();
  if (!activeTemplate) return ctx.reply('❌ Tidak ada template banding yang aktif.');

  // ----- Pilih transporter sesuai mode sender -----
  // - 'admin'  -> setupAdminTransporter() (email admin pool)
  // - 'pribadi' -> setupUserTransporter() (email pribadi user jika ada, fallback pool global)
  let transporter;
  let pribadiSource = 'pool'; // 'pribadi' jika pakai email user, 'pool' jika fallback
  try {
    if (senderType === 'admin') {
      transporter = setupAdminTransporter();
    } else {
      const result = setupUserTransporter(userId);
      transporter = result.transporter;
      pribadiSource = result.source; // 'pribadi' atau 'pool'
    }
  } catch (setupErr) {
    return ctx.reply(`❌ ${setupErr.message}`);
  }

  const senderLabel = (senderType === 'admin') ? ' (Sender Admin)' : ' (Sender Pribadi)';
  const senderEmail = transporter.options.auth.user;

  // ----- Proses pengiriman per nomor -----
  const successList = [];
  const failList = [];
  let progressMessage = null;

  try {
    await ctx.telegram.sendChatAction(ctx.chat.id, 'typing');
    progressMessage = await ctx.reply(
      `⏳ Mengirim banding 0/${totalToSend} nomor${senderLabel}...`
    );
  } catch (e) {}

  const updateProgress = async (current, total, currentNumber) => {
    if (!progressMessage) return;
    try {
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        progressMessage.message_id,
        null,
        `⏳ Mengirim banding ${current}/${total} nomor${senderLabel}\n📱 Proses: ${currentNumber}`
      );
    } catch (e) {}
  };

  for (let i = 0; i < numbers.length; i++) {
    const number = numbers[i];
    try {
      const body = activeTemplate.body.replace(/{nomor}/g, number);
      await transporter.sendMail({
        from: senderEmail,
        to: activeTemplate.to_email,
        subject: activeTemplate.subject,
        text: body
      });
      successList.push(number);

      saveHistory({
        user_id: userId,
        username: username,
        command: `/fix ${number}`,
        number_fixed: number.replace('+', ''),
        email_used: senderEmail,
        details: `Berhasil mengirim banding MT ID ${activeTemplate.id} [${senderType === 'admin' ? 'Sender Admin' : 'Sender Pribadi'}]`
      });
    } catch (err) {
      failList.push({ number, error: err.message });
      saveHistory({
        user_id: userId,
        username: username,
        command: `/fix ${number}`,
        number_fixed: number.replace('+', ''),
        email_used: 'Gagal',
        details: `Gagal: ${err.message} [${senderType === 'admin' ? 'Sender Admin' : 'Sender Pribadi'}]`
      });
    }
    await updateProgress(i + 1, totalToSend, number);
    // Jeda kecil antar pengiriman agar tidak dianggap spam oleh SMTP
    if (i < numbers.length - 1) await new Promise(r => setTimeout(r, 800));
  }

  // ----- Kurangi limit hanya untuk user free (mode pribadi), sesuai jumlah sukses -----
  // Mode sender admin menggunakan kuota premium (tidak mengurangi fix_limit free).
  if (senderType !== 'admin' && !userIsAdmin && !userIsPremium) {
    const decrement = successList.length; // hanya nomor yang berhasil yang mengurangi limit
    if (decrement > 0) {
      const freshUser = getUser(userId);
      freshUser.fix_limit = Math.max(0, (freshUser.fix_limit || 0) - decrement);
      freshUser.last_fix = Date.now();
      saveUser(freshUser);
      user.fix_limit = freshUser.fix_limit;
    }
  }

  // ----- Susun ringkasan hasil -----
  const limitInfo = (userIsAdmin || userIsPremium) ? 'Premium ♾️' : `${user.fix_limit}x`;
  let summary = `📋 *Hasil Banding Nomor*${senderLabel}\n\n`;
  summary += `✅ Berhasil: ${successList.length}/${totalToSend}\n`;
  if (failList.length > 0) summary += `❌ Gagal: ${failList.length}/${totalToSend}\n`;
  summary += `📧 Sender: \`${senderEmail}\`\n`;
  // Tampilkan badge sumber email untuk mode pribadi
  if (senderType !== 'admin') {
    summary += (pribadiSource === 'pribadi')
      ? `🔑 Sender: Email pribadi Anda\n`
      : `🔄 Sender: Pool SMTP (belum set email pribadi)\n`;
  }
  summary += `📊 Limit tersisa: ${limitInfo}`;

  if (successList.length > 0) {
    summary += `\n\n✅ *Nomor berhasil:*`;
    successList.forEach(n => { summary += `\n• ${n}`; });
  }
  if (failList.length > 0) {
    summary += `\n\n❌ *Nomor gagal:*`;
    failList.forEach(f => { summary += `\n• ${f.number} — ${f.error}`; });
  }

  // Hapus pesan progress & kirim ringkasan
  if (progressMessage) {
    try { await ctx.telegram.deleteMessage(ctx.chat.id, progressMessage.message_id); } catch (e) {}
  }
  try {
    await ctx.reply(summary, { parse_mode: 'Markdown' });
  } catch (e) {
    // Fallback tanpa parse_mode jika ada karakter markdown bermasalah
    await ctx.reply(summary);
  }

  // ----- Notifikasi channel (ringkasan) -----
  try {
    await logToChannel(global.bot,
      `✅ <b>Banding Berhasil</b>\n\n` +
      `👤 User: <code>${maskId(userId)}</code>\n` +
      `🛠️ Mode: ${senderType === 'admin' ? 'Sender Admin' : 'Sender Pribadi'}\n` +
      `📊 Hasil: ${successList.length} berhasil / ${failList.length} gagal dari ${totalToSend} nomor\n` +
      `📱 Nomor: ${successList.join(', ') || '-'}\n` +
      `📧 Email: ${senderEmail}\n` +
      `📈 Limit: ${limitInfo}`
    );
  } catch (e) {}
}

// =========================================================================
// FITUR PANEL OWNER: MANAGEMENT KEY PREMIUM & BLOKIR USER (BAN)
// =========================================================================

/**
 * generateKey()
 * Menghasilkan kode key premium acak (format: XXXX-XXXX-XXXX).
 */
function generateKey() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let key = '';
  for (let i = 0; i < 12; i++) {
    if (i > 0 && i % 4 === 0) key += '-';
    key += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return key;
}

/**
 * handleAddKey(ctx, inputText)
 * Admin membuat key premium yang bisa di-redeem oleh user.
 * Format input: JUMLAH_HARI (contoh: 1 untuk 1 hari, 30 untuk 30 hari)
 * Bot akan generate kode key secara otomatis dan menyimpannya ke database.
 * Admin tidak perlu memasukkan ID user secara manual.
 */
async function handleAddKey(ctx, inputText) {
  const userId = ctx.from.id;
  if (!isAdmin(userId)) {
    const msg = await ctx.reply('❌ Hanya admin/owner yang bisa membuat key premium.');
    setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
    return;
  }
  
  if (!inputText) {
    const msg = await ctx.reply(
      '❌ Format salah!\n\n' +
      '📝 Format: `JUMLAH_HARI`\n' +
      '📌 Contoh: `1` (1 hari), `30` (30 hari)\n\n' +
      '💡 Key akan digenerate otomatis oleh bot.\n' +
      '💡 Berikan kode key ke user untuk di-redeem.',
      { parse_mode: 'Markdown' }
    );
    setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 5000);
    return;
  }

  let days = parseInt(inputText.trim());

  if (isNaN(days) || days <= 0) {
    const msg = await ctx.reply('❌ Jumlah hari tidak valid. Masukkan angka positif (contoh: 1, 30).');
    setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
    return;
  }

  try {
    const keys = readDb(KEYS_DB);
    const list = Array.isArray(keys) ? keys : [];
    
    const keyCode = generateKey();
    
    const newKey = {
      id: list.length > 0 ? Math.max(...list.map(k => k.id || 0)) + 1 : 1,
      key: keyCode,
      days: days,
      used: false,
      used_by: null,
      used_at: null,
      created_by: userId.toString(),
      created_at: Date.now()
    };

    list.push(newKey);
    writeDb(KEYS_DB, list);

    const msg = await ctx.reply(
      `🔑 **Key Premium Berhasil Dibuat!**\n\n` +
      `🗝️ Kode: \`${keyCode}\`\n` +
      `⏳ Durasi: ${days} Hari\n` +
      `📊 Status: Belum Digunakan\n\n` +
      `💡 Berikan kode ini ke user untuk di-redeem via menu 🎫 Redeem Key.`,
      { parse_mode: 'Markdown' }
    );
    
    // 🔑 Notifikasi channel: Key premium baru dibuat
    
    // Catatan: Pesan key TIDAK di-auto-clear agar admin bisa menyalin &
    // memberikan kode key ke user. Auto-clear hanya untuk pesan error.
  } catch (e) {
    console.error('Error handleAddKey:', e.message);
    const msg = await ctx.reply(`❌ Gagal membuat key premium: ${e.message}`);
    setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
  }
}

/**
 * handleRedeemKey(ctx, inputText)
 * User menukarkan kode key premium untuk menjadi premium.
 * Key yang sudah digunakan tidak bisa dipakai lagi.
 */
async function handleRedeemKey(ctx, inputText) {
  const userId = ctx.from.id;
  const username = ctx.from.username || ctx.from.first_name || 'User';
  
  if (!(await isAllowed(ctx, userId))) return;

  if (!inputText) {
    return ctx.reply('❌ Format salah! Masukkan kode key premium Anda.\n\n📝 Contoh: `XXXX-XXXX-XXXX`', { parse_mode: 'Markdown' });
  }

  const keyCode = inputText.trim().toUpperCase();
  
  try {
    const keys = readDb(KEYS_DB);
    const list = Array.isArray(keys) ? keys : [];
    
    const keyData = list.find(k => k.key === keyCode);
    
    if (!keyData) {
      return ctx.reply('❌ Kode key tidak valid. Pastikan kode yang Anda masukkan benar.');
    }
    
    if (keyData.used) {
      return ctx.reply('❌ Kode key ini sudah digunakan sebelumnya. Setiap kode hanya bisa digunakan sekali.');
    }
    
    // Aktifkan premium untuk user
    const now = Date.now();
    const user = getUser(userId);
    const days = keyData.days;
    
    // Hitung premium_expired
    // Jika user masih premium dan punya sisa waktu, perpanjang dari tanggal expired sebelumnya
    let newExpired;
    if (user.role === 'premium' && user.premium_expired && user.premium_expired > now) {
      newExpired = user.premium_expired + (days * 86400000);
    } else {
      newExpired = now + (days * 86400000);
    }

    user.role = 'premium';
    user.premium_expired = newExpired;
    saveUser(user);
    
    // Tandai key sebagai sudah digunakan
    const keyIdx = list.findIndex(k => k.key === keyCode);
    list[keyIdx].used = true;
    list[keyIdx].used_by = userId.toString();
    list[keyIdx].used_at = Date.now();
    writeDb(KEYS_DB, list);

    const expiredDateStr = formatExpiredDate(newExpired);

    await ctx.reply(
      `💎 **Premium Berhasil Diaktifkan!**\n\n` +
      `⏳ Durasi: ${days} Hari\n` +
      `📅 Expired: ${expiredDateStr}\n\n` +
      `✨ Selamat! Anda sekarang adalah user Premium dengan limit /fix tidak terbatas.`,
      { parse_mode: 'Markdown' }
    );
    
    // 💎 Notifikasi channel: User berhasil redeem key
    await logToChannel(global.bot, 
        `💎 <b>Key Premium Diredeem</b>\n\n` +
        `👤 User: <b>${username}</b>\n` +
        `🔖 <code>${maskId(userId)}</code>\n` +
        `🗝️ Key: <code>${keyCode}</code>\n` +
        `⏳ Durasi: ${days} Hari\n` +
        `📅 Expired: ${expiredDateStr}`
    );
    
  } catch (e) {
    console.error('Error handleRedeemKey:', e.message);
    await ctx.reply('❌ Terjadi kesalahan saat menukarkan key. Silakan coba lagi.');
  }
}

/**
 * handleDeletePremium(ctx, targetId)
 * Owner menghapus premium user, mengembalikan ke role free.
 */
async function handleDeletePremium(ctx, targetId) {
  const userId = ctx.from.id;
  if (!isOwner(userId)) {
    const msg = await ctx.reply('❌ Hanya owner yang bisa menghapus premium user.');
    setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
    return;
  }
  
  if (!targetId) {
    const msg = await ctx.reply('❌ Masukkan ID Telegram user yang ingin dihapus premiumnya.');
    setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
    return;
  }

  targetId = targetId.trim();
  const user = getUser(targetId);

  if (user.role !== 'premium') {
    const msg = await ctx.reply(`ℹ️ User dengan ID \`${targetId}\` bukan premium.`, { parse_mode: 'Markdown' });
    setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
    return;
  }

  user.role = 'free';
  user.premium_expired = 0;
  user.fix_limit = 15;
  saveUser(user);

  const maskedId = maskId(targetId);
  const msg = await ctx.reply(
    `✅ **Premium Dihapus!**\n\n` +
    `👤 User: ${user.username || 'N/A'}\n` +
    `🔖 \`${maskedId}\`\n\n` +
    `Role sekarang: **free**`,
    { parse_mode: 'Markdown' }
  );
  
  // Notifikasi channel: Premium dihapus

  
  // ⏳ AUTO CLEAR: 3 Detik hapus respons + perintah pemicu
  setTimeout(() => {
    ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
    ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
  }, 3000);
}

async function handleBlockUser(ctx, targetId) {
    const userId = ctx.from.id;
    if (!isOwner(userId)) {
        const msg = await ctx.reply('❌ Hanya Owner utama yang dapat memblokir pengguna.');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }
    if (!targetId) {
        const msg = await ctx.reply('📝 Masukkan ID Telegram user yang ingin diblokir.');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    targetId = targetId.trim();
    if (targetId === OWNER_ID) {
        const msg = await ctx.reply('❌ Anda tidak bisa memblokir diri Anda sendiri.');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    let user = getUser(targetId);
    user.is_banned = 1;
    saveUser(user);

    const maskedId = maskId(targetId);
    const msg = await ctx.reply(`🚫 **Berhasil Memblokir User!**\n\nID: \`${maskedId}\`\nUsername: @${user.username || 'N/A'}\n\nUser tersebut sekarang dibekukan dan tidak dapat menggunakan bot.`, { parse_mode: 'Markdown' });
    

    
    setTimeout(() => {
        ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
        ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
    }, 3000);
}

async function handleUnblockUser(ctx, targetId) {
    const userId = ctx.from.id;
    if (!isOwner(userId)) {
        const msg = await ctx.reply('❌ Hanya Owner utama yang dapat membuka blokir.');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }
    if (!targetId) {
        const msg = await ctx.reply('📝 Masukkan ID Telegram user.');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    targetId = targetId.trim();
    let user = getUser(targetId);
    
    if (user.is_banned === 0) {
        const msg = await ctx.reply(`ℹ️ User dengan ID ${targetId} tidak sedang diblokir.`);
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    user.is_banned = 0;
    saveUser(user);

    const maskedId = maskId(targetId);
    const msg = await ctx.reply(`✅ **Blokir Dibuka!**\n\nID: \`${maskedId}\` sekarang sudah bebas dan dapat kembali menggunakan bot.`, { parse_mode: 'Markdown' });
    

    
    setTimeout(() => {
        ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
        ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
    }, 3000);
}

// =========================================================================
// FITUR PANEL OWNER: ADD / DEL SENDER USER (PREMIUM KHUSUS PK SESSION ADMIN)
// =========================================================================

/**
 * handleAddSenderUser(ctx, targetId)
 * Owner menambahkan user premium khusus yang diizinkan memakai session admin/owner
 * untuk fitur cek bio. Hanya owner yang bisa menambah.
 *
 * Input: ID Telegram user (bisa dengan @username juga tidak, fokus ID).
 */
async function handleAddSenderUser(ctx, inputText) {
  const userId = ctx.from.id;
  if (!isOwner(userId)) {
    const msg = await ctx.reply('❌ Hanya owner yang bisa menambah sender user.');
    setTimeout(() => {
      ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
      ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
    }, 3000);
    return;
  }

  if (!inputText) {
    const msg = await ctx.reply(
      '❌ Format salah!\n\n' +
      '📝 Masukkan ID Telegram user premium yang ingin diberi akses session admin.\n' +
      '📌 Contoh: `628123456789`\n\n' +
      '💡 User tersebut harus sudah premium. Setelah ditambahkan, user bisa memakai ' +
      'session WhatsApp admin untuk cek bio tanpa harus connect session sendiri.',
      { parse_mode: 'Markdown' }
    );
    setTimeout(() => {
      ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
      ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
    }, 6000);
    return;
  }

  const targetId = inputText.trim().replace(/[^0-9]/g, '');
  if (!targetId) {
    const msg = await ctx.reply('❌ ID tidak valid. Masukkan angka ID Telegram.');
    setTimeout(() => {
      ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
      ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
    }, 3000);
    return;
  }

  // Cek apakah target sudah premium
  const targetUser = getUser(targetId);
  if (targetUser.role !== 'premium') {
    const msg = await ctx.reply(
      `❌ User dengan ID \`${targetId}\` bukan premium.\n` +
      `Hanya user premium yang bisa dijadikan sender user (akses session admin).`,
      { parse_mode: 'Markdown' }
    );
    setTimeout(() => {
      ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
      ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
    }, 4000);
    return;
  }

  const result = addSenderUser(targetId, userId);
  if (!result.success) {
    const msg = await ctx.reply(`ℹ️ User \`${maskId(targetId)}\` sudah ada di daftar sender user.`, { parse_mode: 'Markdown' });
    setTimeout(() => {
      ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
      ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
    }, 3000);
    return;
  }

  const msg = await ctx.reply(
    `✅ **Sender User Ditambahkan!**\n\n` +
    `👤 User: ${targetUser.username || 'N/A'}\n` +
    `🆔 \`${maskId(targetId)}\`\n\n` +
    `User ini sekarang bisa memakai session WhatsApp admin untuk cek bio.`,
    { parse_mode: 'Markdown' }
  );
  setTimeout(() => {
    ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
    ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
  }, 4000);
}

/**
 * handleDelSenderUser(ctx, targetId)
 * Owner menghapus user premium khusus dari daftar sender user.
 */
async function handleDelSenderUser(ctx, inputText) {
  const userId = ctx.from.id;
  if (!isOwner(userId)) {
    const msg = await ctx.reply('❌ Hanya owner yang bisa menghapus sender user.');
    setTimeout(() => {
      ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
      ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
    }, 3000);
    return;
  }

  if (!inputText) {
    const msg = await ctx.reply(
      '❌ Format salah!\n\n' +
      '📝 Masukkan ID Telegram user yang ingin dihapus dari daftar sender user.\n' +
      '📌 Contoh: `628123456789`',
      { parse_mode: 'Markdown' }
    );
    setTimeout(() => {
      ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
      ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
    }, 4000);
    return;
  }

  const targetId = inputText.trim().replace(/[^0-9]/g, '');
  if (!targetId) {
    const msg = await ctx.reply('❌ ID tidak valid. Masukkan angka ID Telegram.');
    setTimeout(() => {
      ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
      ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
    }, 3000);
    return;
  }

  const result = removeSenderUser(targetId);
  if (!result.success) {
    const msg = await ctx.reply(`ℹ️ User \`${maskId(targetId)}\` tidak ada di daftar sender user.`, { parse_mode: 'Markdown' });
    setTimeout(() => {
      ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
      ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
    }, 3000);
    return;
  }

  const msg = await ctx.reply(
    `✅ **Sender User Dihapus!**\n\n` +
    `🆔 \`${maskId(targetId)}\`\n\n` +
    `User ini tidak lagi bisa memakai session admin untuk cek bio.`,
    { parse_mode: 'Markdown' }
  );
  setTimeout(() => {
    ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
    ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
  }, 4000);
}

// =========================================================================
// FITUR PANEL ADMIN/OWNER: MANAGEMENT SMTP MAIL
// =========================================================================
async function handleAddMail(ctx, inputText) {
    const userId = ctx.from.id;
    if (!isAdmin(userId)) {
        const msg = await ctx.reply('❌ Akses Ditolak!');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    const args = (inputText || '').trim();
    if (!args.includes('|')) {
        const msg = await ctx.reply('📝 Format:\nemail|password');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    const [email, appPass] = args.split('|').map(s => s.trim());

    try {
        const emails = readDb(EMAILS_DB);
        if (emails.find(e => e.email === email)) {
            const msg = await ctx.reply('⚠️ Email ini sudah terdaftar.');
            setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
            return;
        }

        const newEmail = {
            id: emails.length > 0 ? Math.max(...emails.map(e => e.id)) + 1 : 1,
            email: email,
            app_pass: appPass,
            limit: 30,
            added_at: new Date().toLocaleString('id-ID')
        };

        emails.push(newEmail);
        writeDb(EMAILS_DB, emails);
        
        const msg = await ctx.reply(`✅ Berhasil Menambahkan!\n\n📧 Email: \`${email}\`\n🔢 ID: ${newEmail.id}\n📊 Limit: 30x`, { parse_mode: 'Markdown' });
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);


    } catch (e) {
        const msg = await ctx.reply('❌ Gagal menyimpan database email.');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
    }
}

async function handleDelMail(ctx, inputText) {
    const userId = ctx.from.id;
    if (!isAdmin(userId)) {
        const msg = await ctx.reply('❌ Akses Ditolak!');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    const args = (inputText || '').trim();
    let emails = readDb(EMAILS_DB);
    const totalAwal = emails.length;

    if (args === 'limit') {
        emails = emails.filter(e => e.limit > 0);
        writeDb(EMAILS_DB, emails);
        const deleted = totalAwal - emails.length;
        const msg = await ctx.reply(`✅ Berhasil menghapus ${deleted} email yang sudah habis limitnya.`);
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);


    } 
    else if (args && !isNaN(args)) {
        const targetId = parseInt(args);
        if (!emails.find(e => e.id === targetId)) {
            const msg = await ctx.reply(`❌ ID ${targetId} tidak ditemukan.`);
            setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
            return;
        }
        emails = emails.filter(e => e.id !== targetId);
        writeDb(EMAILS_DB, emails);
        const msg = await ctx.reply(`✅ Berhasil menghapus email ID: ${targetId}`);
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);


    } 
    else {
        const msg = await ctx.reply('📝 Cara pakai:\nlimit → hapus limit 0\n<ID> → hapus ID tertentu');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
    }
}

async function handleListMail(ctx) {
    const userId = ctx.from.id;
    if (!isAdmin(userId)) {
        const msg = await ctx.reply('❌ Akses Ditolak!');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    try {
        const emails = readDb(EMAILS_DB);
        if (emails.length === 0) {
            const msg = await ctx.reply('📭 Database email kosong.');
            setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
            return;
        }

        let teks = '📋 *DAFTAR EMAIL SMTP*\n\n';
        emails.forEach(e => {
            teks += `${e.limit > 0 ? '🟢' : '🔴'} *ID:* ${e.id} | Limit: *${e.limit}x*\n📧 \`${e.email}\`\n\n`;
        });
        
        const msg = await ctx.reply(teks, { parse_mode: 'Markdown' });
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
    } catch (e) {
        const msg = await ctx.reply('❌ Gagal membaca database email.');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
    }
}

// =========================================================================
// FITUR PANEL ADMIN/OWNER: MANAGEMENT MAIL TEMPLATE (MT)
// =========================================================================
async function handleAddMt(ctx, inputText) {
    const userId = ctx.from.id;
    if (!isAdmin(userId)) {
        const msg = await ctx.reply('❌ Akses Ditolak! Perintah ini hanya untuk Admin/Owner.');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    const args = (inputText || '').trim();
    const parts = args.split('|').map(s => s.trim());

    if (parts.length < 3 || !parts[0] || !parts[1] || !parts[2]) {
        const msg = await ctx.reply(
            '📝 Format:\nto_email|subject|body\n\n' +
            '💡 Gunakan {nomor} di dalam body untuk menyisipkan nomor target.\n\n' +
            '📌 Contoh:\nandroid@support.whatsapp.com|Login|Login not available +{nomor}'
        );
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    const [toEmail, subject, ...bodyParts] = parts;
    const body = bodyParts.join('|'); 

    try {
        const templates = readDb(MT_DB);
        const list = Array.isArray(templates) ? templates : [];
        
        list.forEach(t => { 
            if (t) t.active = false; 
        });

        const newMt = {
            id: list.length > 0 ? Math.max(...list.map(t => (t && t.id) ? t.id : 0)) + 1 : 1,
            subject: subject,
            body: body,
            to_email: toEmail,
            active: true,
            added_at: new Date().toLocaleString('id-ID')
        };

        list.push(newMt);
        
        const isSaved = writeDb(MT_DB, list);
        if (!isSaved) {
            throw new Error('Gagal menulis data ke file JSON database.');
        }

        const msg = await ctx.reply(
            `✅ *Template Banding Ditambahkan & Diaktifkan!*\n\n` +
            `🔢 *ID:* ${newMt.id}\n` +
            `📧 *Tujuan:* \`${toEmail}\`\n` +
            `📝 *Subjek:* ${subject}`, 
            { parse_mode: 'Markdown' }
        );
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);


    } catch (e) {
        console.error('Error handleAddMt:', e.message);
        const msg = await ctx.reply(`❌ Gagal menyimpan template banding: ${e.message}`);
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
    }
}

async function handleListMt(ctx) {
    const userId = ctx.from.id;
    if (!isAdmin(userId)) {
        const msg = await ctx.reply('❌ Akses Ditolak!');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    const templates = readDb(MT_DB);
    if (!Array.isArray(templates) || templates.length === 0) {
        const msg = await ctx.reply('📭 Belum ada template banding.');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    let teks = '📋 *DAFTAR TEMPLATE BANDING (MT)*\n\n';
    templates.forEach(t => {
        teks += `${t.active ? '🟢 AKTIF' : '⚪ nonaktif'} | *ID:* ${t.id}\n📧 \`${t.to_email}\`\n📝 ${t.subject}\n\n`;
    });
    
    const msg = await ctx.reply(teks, { parse_mode: 'Markdown' });
    setTimeout(() => { 
        if (msg?.message_id) {
            ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {}); 
        }
        if (ctx.message?.message_id) {
            ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {}); 
        }
    }, 3000);
}

async function handleSetMt(ctx, inputId) {
    const userId = ctx.from.id;
    if (!isAdmin(userId)) {
        const msg = await ctx.reply('❌ Akses Ditolak!');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    const targetId = parseInt((inputId || '').trim());
    if (isNaN(targetId)) {
        const msg = await ctx.reply('📝 Masukkan ID template.');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    const templates = readDb(MT_DB);
    if (!Array.isArray(templates) || !templates.find(t => t.id === targetId)) {
        const msg = await ctx.reply(`❌ ID ${targetId} tidak ada.`);
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    templates.forEach(t => { t.active = (t.id === targetId); });
    writeDb(MT_DB, templates);
    
    const msg = await ctx.reply(`✅ Template ID ${targetId} sekarang AKTIF.`);
    setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);


}

async function handleDelMt(ctx, inputId) {
    const userId = ctx.from.id;
    if (!isAdmin(userId)) {
        const msg = await ctx.reply('❌ Akses Ditolak!');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    const targetId = parseInt((inputId || '').trim());
    if (isNaN(targetId)) {
        const msg = await ctx.reply('📝 Masukkan ID template.');
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    let templates = readDb(MT_DB);
    if (!Array.isArray(templates) || !templates.find(t => t.id === targetId)) {
        const msg = await ctx.reply(`❌ ID ${targetId} tidak ada.`);
        setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);
        return;
    }

    templates = templates.filter(t => t.id !== targetId);
    writeDb(MT_DB, templates);
    
    const msg = await ctx.reply(`✅ Template ID ${targetId} berhasil dihapus.`);
    setTimeout(() => { ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(()=>{}); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(()=>{}); }, 3000);


}

// ==========================================
// AUTOMATIC DELETE NOTIFICATION SISA MENU
// ==========================================
async function clearPreviousNotification(ctx, userData) {
  if (userData && userData.last_menu_message_id) {
    const chatId = ctx.chat?.id || ctx.message?.chat?.id || ctx.callbackQuery?.message?.chat?.id;
    
    if (chatId) {
      try {
        await ctx.telegram.deleteMessage(chatId, parseInt(userData.last_menu_message_id));
      } catch (err) {
        // Abaikan jika pesan sudah dihapus manual atau kadaluarsa (>48 jam)
      }
    }
    
    userData.last_menu_message_id = null;
    saveUser(userData); 
  }
}

// ==========================================
// PREMIUM PACKAGE SETTINGS (OWNER ONLY)
// ==========================================

/**
 * handleListPremiumPackages(ctx)
 * Owner: menampilkan daftar semua paket premium dengan status konfigurasi.
 */
async function handleListPremiumPackages(ctx) {
    const userId = ctx.from.id.toString();
    if (!isOwner(userId) && !isAdmin(userId)) {
        return ctx.reply('❌ Akses Ditolak! Perintah ini hanya untuk Owner.');
    }

    const packages = readPremiumPackages();
    let msg = '📜 *Daftar Paket Premium*\n\n';

    packages.forEach((p, i) => {
        const qrisStatus = p.qrisFileId
            ? '✅ QRIS sudah diatur'
            : '❌ QRIS belum diatur';
        const descStatus = p.description
            ? '✅ Deskripsi sudah diatur'
            : '❌ Deskripsi belum diatur';
        msg +=
            `*${i + 1}. ${p.label}*\n` +
            `   💰 Harga: ${p.price}\n` +
            `   📋 Key: \`${p.key}\`\n` +
            `   ${qrisStatus}\n` +
            `   ${descStatus}\n\n`;
    });

    msg +=
        '---\n' +
        'ℹ️ *Cara setting paket:*\n' +
        'Ketik: `set_paket|NOMOR|harga|deskripsi`\n\n' +
        '📝 *Contoh:*\n' +
        '`set_paket|1|Rp5.000|Premium 1 hari akses full fitur`\n\n' +
        'NOMOR = 1-6 (1=1Hari, 2=3Hari, 3=7Hari, 4=14Hari, 5=30Hari, 6=Permanen)\n\n' +
        '📷 *Set QRIS:* Setelah set harga+deskripsi,\n' +
        'kirim/balas foto QRIS dengan caption `qris|NOMOR`\n' +
        '(mis. `qris|1` untuk paket 1 Hari)';

    return ctx.reply(msg, { parse_mode: 'Markdown' });
}

/**
 * handleSetPremiumPackage(ctx, inputText)
 * Owner: set harga (nominal) dan deskripsi untuk satu paket premium.
 * Format: set_paket|NOMOR|harga|deskripsi
 * NOMOR: 1-6
 */
async function handleSetPremiumPackage(ctx, inputText) {
    const userId = ctx.from.id.toString();
    if (!isOwner(userId) && !isAdmin(userId)) {
        const msg = await ctx.reply('❌ Akses Ditolak! Perintah ini hanya untuk Owner.');
        setTimeout(() => {
            ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
            ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
        }, 3000);
        return;
    }

    const args = (inputText || '').trim();
    const parts = args.split('|').map(s => s.trim());

    if (parts.length < 4 || !parts[0] || !parts[1] || !parts[2] || !parts[3]) {
        const msg = await ctx.reply(
            '📝 *Format:*\n`set_paket|NOMOR|harga|deskripsi`\n\n' +
            'ℹ️ NOMOR: 1=1Hari, 2=3Hari, 3=7Hari, 4=14Hari, 5=30Hari, 6=Permanen\n\n' +
            '📋 *Contoh:*\n`set_paket|1|Rp5.000|Premium 1 hari akses full fitur`',
            { parse_mode: 'Markdown' }
        );
        setTimeout(() => {
            ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
            ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
        }, 5000);
        return;
    }

    const [cmd, nomorStr, price, ...descParts] = parts;
    const description = descParts.join('|').trim();
    const nomor = parseInt(nomorStr, 10);

    if (isNaN(nomor) || nomor < 1 || nomor > 6) {
        const msg = await ctx.reply('❌ NOMOR tidak valid! Gunakan 1-6.\n1=1Hari, 2=3Hari, 3=7Hari, 4=14Hari, 5=30Hari, 6=Permanen');
        setTimeout(() => {
            ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
            ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
        }, 4000);
        return;
    }

    const packages = readPremiumPackages();
    const targetPkg = packages[nomor - 1];

    if (!targetPkg) {
        const msg = await ctx.reply('❌ Paket tidak ditemukan!');
        setTimeout(() => {
            ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
            ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
        }, 3000);
        return;
    }

    // Update paket
    const updated = updatePremiumPackage(targetPkg.key, {
        price: price,
        description: description
    });

    if (!updated) {
        const msg = await ctx.reply('❌ Gagal menyimpan pengaturan paket.');
        setTimeout(() => {
            ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
            ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
        }, 3000);
        return;
    }

    const qrisStatus = targetPkg.qrisFileId ? '✅ Sudah ada' : '❌ Belum ada';
    const msg = await ctx.reply(
        '✅ *Paket berhasil diupdate!*\n\n' +
        '📦 Paket: *' + targetPkg.label + '*\n' +
        '💰 Harga: `' + price + '`\n' +
        '📝 Deskripsi: ' + description + '\n' +
        '📷 QRIS: ' + qrisStatus + '\n\n' +
        (targetPkg.qrisFileId ? '' : 'Kirim foto QRIS dengan caption `qris|' + nomor + '` untuk menambahkan QRIS.'),
        { parse_mode: 'Markdown' }
    );
    setTimeout(() => {
        ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {});
        ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
    }, 5000);
}

/**
 * handleSetQrisPhoto(ctx)
 * Owner: set foto QRIS untuk paket premium.
 * Dipanggil ketika owner mengirim foto dengan caption "qris|NOMOR".
 */
async function handleSetQrisPhoto(ctx) {
    const userId = ctx.from.id.toString();
    if (!isOwner(userId) && !isAdmin(userId)) {
        return ctx.reply('❌ Akses Ditolak! Fitur ini hanya untuk Owner.');
    }

    const caption = (ctx.message?.caption || '').trim();
    const parts = caption.split('|').map(s => s.trim());

    if (parts.length < 2 || parts[0].toLowerCase() !== 'qris') {
        return ctx.reply(
            '📝 Format caption: `qris|NOMOR`\n\n' +
            'ℹ️ NOMOR: 1=1Hari, 2=3Hari, 3=7Hari, 4=14Hari, 5=30Hari, 6=Permanen\n\n' +
            '📋 *Contoh:* kirim foto QRIS dengan caption `qris|1`',
            { parse_mode: 'Markdown' }
        );
    }

    const nomor = parseInt(parts[1], 10);
    if (isNaN(nomor) || nomor < 1 || nomor > 6) {
        return ctx.reply('❌ NOMOR tidak valid! Gunakan 1-6.');
    }

    // Ambil file_id dari foto (ambil ukuran terbesar)
    const photo = ctx.message?.photo;
    if (!photo || !Array.isArray(photo) || photo.length === 0) {
        return ctx.reply('❌ Foto tidak ditemukan. Kirim foto QRIS yang valid.');
    }
    const largestPhoto = photo[photo.length - 1];
    const fileId = largestPhoto.file_id;

    const packages = readPremiumPackages();
    const targetPkg = packages[nomor - 1];
    if (!targetPkg) {
        return ctx.reply('❌ Paket tidak ditemukan!');
    }

    const updated = updatePremiumPackage(targetPkg.key, {
        qrisFileId: fileId,
        qrisSetAt: new Date().toLocaleString('id-ID')
    });

    if (!updated) {
        return ctx.reply('❌ Gagal menyimpan foto QRIS.');
    }

    return ctx.reply(
        '✅ *QRIS berhasil diatur!*\n\n' +
        '📦 Paket: *' + targetPkg.label + '*\n' +
        '💰 Harga: `' + targetPkg.price + '`\n' +
        '📷 QRIS: ✅ Tersimpan\n\n' +
        'User yang membeli paket ini akan menerima foto QRIS tersebut.',
        { parse_mode: 'Markdown' }
    );
}

/**
 * handleBuyPremiumClick(ctx, packageKey)
 * User: ketika klik paket premium di inline keyboard.
 * Tampilkan QRIS (jika ada) + instruksi pembayaran, atau pesan "belum dibuat" jika QRIS belum diatur.
 */
async function handleBuyPremiumClick(ctx, packageKey) {
    const pkg = getPremiumPackage(packageKey);
    if (!pkg) {
        try { await ctx.answerCbQuery('❌ Paket tidak valid.'); } catch (e) {}
        return;
    }

    const userId = ctx.from.id;
    const username = ctx.from.username || ctx.from.first_name || 'User';

    // Kasus A: QRIS belum diatur
    if (!pkg.qrisFileId) {
        try {
            await ctx.answerCbQuery('QRIS belum diatur');
        } catch (e) {}
        try {
            await ctx.editMessageText(
                '⚠️ *QRIS Belum Tersedia*\n\n' +
                '📦 Paket: *' + pkg.label + '*\n' +
                '💰 Harga: `' + pkg.price + '`\n\n' +
                'Maaf, QRIS pembayaran untuk paket ini belum disiapkan oleh admin.\n\n' +
                'Silakan hubungi admin ' + '@MoraALPH' + ' untuk pembayaran manual.',
                { parse_mode: 'Markdown' }
            );
        } catch (e) {}
        return;
    }

    // Kasus B: QRIS sudah diatur — kirim foto + instruksi
    try {
        await ctx.answerCbQuery('✅ Detail pembayaran dikirim!');
    } catch (e) {}

    // Edit pesan inline keyboard menjadi konfirmasi
    try {
        await ctx.editMessageText(
            '✅ *Pesanan Diterima!*\n\n' +
            '📦 Paket: *' + pkg.label + '*\n' +
            '💰 Harga: `' + pkg.price + '`\n\n' +
            (pkg.description ? 'ℹ️ ' + pkg.description + '\n\n' : '') +
            'QRIS pembayaran sedang dikirim...',
            { parse_mode: 'Markdown' }
        );
    } catch (e) {}

    // Kirim foto QRIS
    const caption =
        '💰 *Pembayaran Premium*\n\n' +
        '📦 Paket: *' + pkg.label + '*\n' +
        '💰 Harga: `' + pkg.price + '`\n' +
        (pkg.description ? '\nℹ️ ' + pkg.description + '\n' : '') +
        '\n-------------------------------\n' +
        '📷 *Lakukan pembayaran ke QRIS di atas.*\n' +
        'Jika sudah, hubungi admin ' + '@MoraALPH' + '\n' +
        '-------------------------------';

    try {
        await global.bot.telegram.sendPhoto(
            userId,
            pkg.qrisFileId,
            { caption: caption, parse_mode: 'Markdown' }
        );
    } catch (e) {
        // Fallback: jika sendPhoto gagal (mis. file_id expired), kirim teks
        try {
            await global.bot.telegram.sendMessage(
                userId,
                '⚠️ QRIS pembayaran tidak dapat ditampilkan.\n\n' +
                '📦 Paket: *' + pkg.label + '*\n' +
                '💰 Harga: `' + pkg.price + '`\n\n' +
                'Silakan hubungi admin ' + '@MoraALPH' + ' untuk pembayaran.',
                { parse_mode: 'Markdown' }
            );
        } catch (e2) {}
    }

    // Kirim notifikasi ke owner
    try {
        const ownerMsg =
            '💰 *Pesanan Premium Baru*\n\n' +
            '🔑 User: *' + username + '*\n' +
            '📋 ID: `' + userId + '`\n' +
            '📦 Paket: *' + pkg.label + '*\n' +
            '💰 Harga: `' + pkg.price + '`\n\n' +
            'ℹ️ User telah menerima QRIS pembayaran.\n' +
            'Hubungi user setelah pembayaran diterima untuk aktivasi premium.';
        await global.bot.telegram.sendMessage(OWNER_ID, ownerMsg, { parse_mode: 'Markdown' });
    } catch (e) {}

    // Kirim notifikasi ke channel
    try {
        const channelMsg =
            '💰 *User Buy Premium*\n\n' +
            '🔑 User: *' + username + '*\n' +
            '📋 Id: `' + maskId(userId) + '`\n' +
            '📦 Durasi: ' + pkg.label + '\n' +
            '💰 Price: ' + pkg.price;
        await logToChannel(global.bot, channelMsg);
    } catch (e) {}
}



// ==========================================
// EXPORTS
// ==========================================
module.exports = {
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
    logToChannel,
    maskId,
    formatExpiredDate,
    formatCurrency
};


