/**
 * senderDb.js
 * =========================================================================
 * Database sender email untuk metode pengiriman SMTP (Metode 2).
 *
 * Menyimpan daftar akun email pengirim dari berbagai provider:
 *   - Gmail   (app password)
 *   - Yahoo   (app password)
 *   - Zoho    (app password)
 *   - Outlook (OAuth 2.0 — refresh token)
 *
 * COOLDOWN 24 JAM:
 *   Setiap sender hanya boleh melakukan 1x pengiriman dalam 24 jam.
 *   Setelah kirim sukses, lastSentAt dicatat. Sender dianggap "free"
 *   kembali setelah 24 jam berlalu sejak lastSentAt.
 *
 *   Jika tidak ada sender yang free saat user klik Fix (Metode 2),
 *   bot akan merespon: "Sender tidak ada saat ini, tunggu hingga cooldown."
 *
 * PERSISTENCE:
 *   Data disimpan ke file JSON (config.senderDbPath) agar tetap ada saat
 *   bot restart. In-memory Map dipakai untuk akses cepat, sinkron dengan
 *   file saat add/remove/markSent.
 * =========================================================================
 */
const fs = require('fs');
const path = require('path');

// =========================================================================
//  Konstanta
// =========================================================================
const COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 jam dalam milidetik

const PROVIDERS = Object.freeze({
  GMAIL: 'gmail',
  YAHOO: 'yahoo',
  ZOHO: 'zoho',
  OUTLOOK: 'outlook',
});

// =========================================================================
//  In-memory store: Map<senderId, senderObject>
// =========================================================================
const senders = new Map();

let dbFilePath = path.join(__dirname, 'senders.json');

/**
 * Set path file database (untuk testing/kustomisasi).
 * @param {string} p
 */
function setDbPath(p) {
  dbFilePath = p;
}

// =========================================================================
//  Persistence: load & save ke file JSON
// =========================================================================
/**
 * Muat data sender dari file JSON ke in-memory Map.
 * Dipanggil sekali saat init.
 */
function load() {
  try {
    if (fs.existsSync(dbFilePath)) {
      const raw = fs.readFileSync(dbFilePath, 'utf8');
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        senders.clear();
        for (const s of arr) {
          senders.set(s.id, s);
        }
        console.log(`[senderDb] Loaded ${senders.size} sender(s) from ${dbFilePath}`);
      }
    } else {
      console.log(`[senderDb] No DB file at ${dbFilePath}, starting empty.`);
    }
  } catch (e) {
    console.error('[senderDb] Error loading DB:', e.message);
  }
}

/**
 * Simpan in-memory Map ke file JSON.
 * Dipanggil setiap kali data berubah (add/remove/markSent).
 */
function save() {
  try {
    const arr = Array.from(senders.values());
    fs.writeFileSync(dbFilePath, JSON.stringify(arr, null, 2), 'utf8');
  } catch (e) {
    console.error('[senderDb] Error saving DB:', e.message);
  }
}

// =========================================================================
//  ID generator sederhana
// =========================================================================
let idCounter = 0;
function genId() {
  idCounter += 1;
  return `s_${Date.now()}_${idCounter}`;
}

// =========================================================================
//  CRUD & cooldown logic
// =========================================================================
/**
 * Tambah sender baru ke database.
 *
 * @param {object} params
 * @param {string} params.provider  - salah satu PROVIDERS
 * @param {string} params.email     - alamat email pengirim
 * @param {string} params.credential - app password (gmail/yahoo/zoho) atau refresh token (outlook)
 * @returns {{ success: boolean, id?: string, error?: string }}
 */
function addSender({ provider, email, credential }) {
  const prov = String(provider || '').toLowerCase();
  if (!Object.values(PROVIDERS).includes(prov)) {
    return { success: false, error: `Provider tidak dikenal: ${provider}` };
  }
  if (!email || typeof email !== 'string') {
    return { success: false, error: 'Email tidak boleh kosong.' };
  }
  const cleanEmail = email.trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(cleanEmail)) {
    return { success: false, error: 'Format email tidak valid.' };
  }
  if (!credential || typeof credential !== 'string') {
    return { success: false, error: 'Credential (app password / refresh token) tidak boleh kosong.' };
  }

  // Cek duplikat (email + provider)
  for (const s of senders.values()) {
    if (s.email === cleanEmail && s.provider === prov) {
      return { success: false, error: 'Sender dengan email & provider ini sudah ada.' };
    }
  }

  const id = genId();
  const sender = {
    id,
    provider: prov,
    email: cleanEmail,
    credential, // app password atau refresh token
    lastSentAt: null, // belum pernah kirim
    sentCount: 0,
    createdAt: Date.now(),
  };
  senders.set(id, sender);
  save();
  return { success: true, id };
}

/**
 * Hapus sender berdasarkan ID.
 * @param {string} id
 * @returns {boolean} true jika berhasil dihapus
 */
function removeSender(id) {
  const existed = senders.delete(String(id));
  if (existed) save();
  return existed;
}

/**
 * Cek apakah sebuah sender sudah "free" (boleh kirim lagi).
 * Free = belum pernah kirim (lastSentAt null) ATAU sudah > 24 jam sejak lastSentAt.
 *
 * @param {object} sender
 * @returns {boolean}
 */
function isSenderFree(sender) {
  if (!sender.lastSentAt) return true; // belum pernah kirim -> free
  return Date.now() - sender.lastSentAt >= COOLDOWN_MS;
}

/**
 * Hitung sisa cooldown sebuah sender dalam milidetik.
 * @param {object} sender
 * @returns {number} 0 jika free, atau ms tersisa
 */
function remainingCooldown(sender) {
  if (!sender.lastSentAt) return 0;
  const elapsed = Date.now() - sender.lastSentAt;
  const remaining = COOLDOWN_MS - elapsed;
  return remaining > 0 ? remaining : 0;
}

/**
 * Ambil sender yang free untuk dipakai kirim sekarang.
 * Strategi: pilih sender free yang paling LAMA tidak dipakai
 * (lastSentAt terkecil, atau null = belum pernah → prioritas tertinggi).
 *
 * @returns {{ sender: object|null, reason?: string }}
 *   - Jika ada free: { sender: <senderObject> }
 *   - Jika tidak ada: { sender: null, reason: 'cooldown' } + info cooldown terdekat
 */
function getAvailableSender() {
  // Kasus khusus: database kosong sama sekali -> tidak ada sender.
  if (senders.size === 0) {
    return { sender: null, reason: 'empty', soonest: null, soonestRemaining: null };
  }

  const freeList = [];
  for (const s of senders.values()) {
    if (isSenderFree(s)) freeList.push(s);
  }

  if (freeList.length > 0) {
    // Urutkan: lastSentAt null (belum pernah kirim) diutamakan,
    // lalu yang lastSentAt paling lama (terkecil).
    freeList.sort((a, b) => {
      if (a.lastSentAt === null && b.lastSentAt !== null) return -1;
      if (a.lastSentAt !== null && b.lastSentAt === null) return 1;
      return (a.lastSentAt || 0) - (b.lastSentAt || 0);
    });
    return { sender: freeList[0], reason: 'free', soonest: null, soonestRemaining: null };
  }

  // Tidak ada free -> semua cooldown. Cari cooldown terdekat untuk info.
  let soonest = null;
  let soonestRemaining = Infinity;
  for (const s of senders.values()) {
    const rem = remainingCooldown(s);
    if (rem < soonestRemaining) {
      soonestRemaining = rem;
      soonest = s;
    }
  }
  return { sender: null, reason: 'cooldown', soonest, soonestRemaining };
}

/**
 * Tandai sender sudah kirim sukses -> update lastSentAt & sentCount.
 * @param {string} id
 * @returns {boolean}
 */
function markSent(id) {
  const s = senders.get(String(id));
  if (!s) return false;
  s.lastSentAt = Date.now();
  s.sentCount = (s.sentCount || 0) + 1;
  save();
  return true;
}

/**
 * Daftar semua sender (untuk ditampilkan ke owner).
 * Credential DISEMBUNYIKAN (dipotong) agar tidak bocor di chat Telegram.
 * @returns {Array<object>}
 */
function listSenders() {
  return Array.from(senders.values()).map((s) => ({
    id: s.id,
    provider: s.provider,
    email: s.email,
    free: isSenderFree(s),
    lastSentAt: s.lastSentAt,
    sentCount: s.sentCount,
    remainingCooldownMs: remainingCooldown(s),
    credentialMasked: maskCredential(s.credential),
  }));
}

/**
 * Mask credential untuk tampilan (ambil 4 karakter pertama & terakhir).
 */
function maskCredential(cred) {
  if (!cred || typeof cred !== 'string') return '***';
  if (cred.length <= 8) return '***';
  return cred.substring(0, 4) + '...' + cred.substring(cred.length - 4);
}

/**
 * Ambil sender by ID (credential penuh, untuk internal smtpSender).
 * @param {string} id
 * @returns {object|null}
 */
function getSender(id) {
  return senders.get(String(id)) || null;
}

/**
 * Jumlah total sender.
 */
function count() {
  return senders.size;
}

/**
 * Format durasi ms ke string manusiawi (jam:menit).
 */
function formatDuration(ms) {
  if (ms <= 0) return 'sekarang';
  const totalMin = Math.ceil(ms / 60000);
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours > 0) return `${hours}j ${mins}m`;
  return `${mins}m`;
}

module.exports = {
  PROVIDERS,
  COOLDOWN_MS,
  setDbPath,
  load,
  addSender,
  removeSender,
  getSender,
  listSenders,
  getAvailableSender,
  isSenderFree,
  remainingCooldown,
  markSent,
  count,
  formatDuration,
};

