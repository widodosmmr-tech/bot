/**
 * replyMonitor.js
 * =========================================================================
 * Modul monitoring balasan email dengan timeout 2 menit.
 *
 * Cara kerja:
 *   1. Saat email banding dikirim, bot memanggil startMonitoring() dengan
 *      chatId user & alamat pengirim acak (fromEmail).
 *   2. Sebuah timer 2 menit (config.replyTimeoutMs) dijalankan.
 *   3. Sistem mendeteksi balasan dari WhatsApp support melalui salah satu
 *      mode: "webhook" (HTTP endpoint), "polling" (Gmail API), atau "mock".
 *   4. Jika balasan terdeteksi SEBELUM timeout -> callback onReply()
 *      -> bot mengirim "Berhasil, silahkan coba login kembali."
 *   5. Jika timeout tercapai tanpa balasan -> callback onTimeout()
 *      -> bot mengirim "Silahkan ulangi kembali." dan reset session.
 *
 * Dalam implementasi nyata, balasan email dari WhatsApp support akan masuk
 * ke catch-all Cloudflare Email Routing -> Gmail utama. Modul ini menyediakan
 * 3 cara untuk mendeteksi balasan tersebut.
 * =========================================================================
 */

const { config } = require('./config');
const { STATES, getSession, setState, resetSession } = require('./session');

/**
 * Registry monitor aktif: Map<fromEmail, monitorInfo>
 *   monitorInfo = { chatId, fromEmail, startedAt, resolve, timer, mode }
 * Dipakai agar webhook/polling bisa mencocokkan balasan yang masuk dengan
 * chatId user yang menunggu.
 */
const activeMonitors = new Map();

/**
 * Callback default (dapat di-override dari index.js via setCallbacks).
 * Bot memanggil ini untuk mengirim pesan ke user Telegram.
 */
let callbacks = {
  // Dipanggil saat balasan terdeteksi (sukses)
  onReply: async (chatId, fromEmail) => {
    console.log(
      `[replyMonitor] onReply default: chatId=${chatId}, fromEmail=${fromEmail}`
    );
  },
  // Dipanggil saat timeout 2 menit tanpa balasan
  onTimeout: async (chatId, fromEmail) => {
    console.log(
      `[replyMonitor] onTimeout default: chatId=${chatId}, fromEmail=${fromEmail}`
    );
  },
};

/**
 * Set callback onReply & onTimeout dari luar (dipanggil oleh index.js).
 * @param {object} cb - { onReply: Function, onTimeout: Function }
 */
function setCallbacks(cb = {}) {
  if (typeof cb.onReply === 'function') callbacks.onReply = cb.onReply;
  if (typeof cb.onTimeout === 'function') callbacks.onTimeout = cb.onTimeout;
}

/**
 * Mulai monitoring balasan untuk sebuah chatId.
 *
 * @param {object} params
 * @param {number|string} params.chatId     - Telegram chat ID user
 * @param {string}        params.fromEmail  - alamat pengirim acak (untuk matching)
 * @returns {Promise<void>} resolve ketika balasan diterima ATAU timeout
 */
function startMonitoring({ chatId, fromEmail }) {
  return new Promise((resolve) => {
    const session = getSession(chatId);
    const startedAt = Date.now();

    // Simpan info monitor ke registry agar webhook/polling bisa match.
    const monitorInfo = {
      chatId: String(chatId),
      fromEmail,
      startedAt,
      resolve,
      timer: null,
      mode: config.emailMonitorMode,
      settled: false, // flag agar onReply & onTimeout tidak double-fire
    };
    activeMonitors.set(fromEmail.toLowerCase(), monitorInfo);

    // Set timer timeout 2 menit (config.replyTimeoutMs).
    monitorInfo.timer = setTimeout(async () => {
      // Cegah double-fire jika balasan sudah datang lebih dulu.
      if (monitorInfo.settled) return;
      monitorInfo.settled = true;

      activeMonitors.delete(fromEmail.toLowerCase());

      console.log(
        `[replyMonitor] TIMEOUT untuk chatId=${chatId}, fromEmail=${fromEmail} ` +
          `(menunggu ${config.replyTimeoutMs}ms tanpa balasan)`
      );

      // Update state -> IDLE (selesai tanpa balasan)
      // Pesan "Silahkan ulangi kembali." dikirim via callback onTimeout.
      try {
        await callbacks.onTimeout(chatId, fromEmail);
      } catch (e) {
        console.error('[replyMonitor] Error di callback onTimeout:', e);
      }
      // Reset session user agar bisa mulai ulang.
      resetSession(chatId);
      resolve('timeout');
    }, config.replyTimeoutMs);

    // Simpan timer handle ke session agar bisa di-clear jika perlu.
    session.replyTimer = monitorInfo.timer;

    console.log(
      `[replyMonitor] Monitoring dimulai: chatId=${chatId}, ` +
        `fromEmail=${fromEmail}, mode=${config.emailMonitorMode}, ` +
        `timeout=${config.replyTimeoutMs}ms`
    );
  });
}

/**
 * Tandai bahwa balasan telah diterima untuk fromEmail tertentu.
 * Dipanggil oleh webhook handler / polling Gmail / mock trigger.
 *
 * @param {string} fromEmail - alamat pengirim yang dibalas (cocokkan header To/Reply-To)
 * @param {string} [replySnippet] - cuplikan balasan (untuk log)
 */
async function notifyReplyReceived(fromEmail, replySnippet = '') {
  if (!fromEmail) return;
  const key = fromEmail.toLowerCase();
  const monitorInfo = activeMonitors.get(key);
  if (!monitorInfo) {
    // Tidak ada monitor aktif untuk email ini (mungkin sudah timeout atau unknown)
    console.log(
      `[replyMonitor] Balasan diterima untuk ${fromEmail} tapi tidak ada monitor aktif.`
    );
    return;
  }
  // Cegah double-fire
  if (monitorInfo.settled) return;
  monitorInfo.settled = true;

  // Clear timer timeout karena balasan sudah datang
  if (monitorInfo.timer) {
    clearTimeout(monitorInfo.timer);
    monitorInfo.timer = null;
  }
  activeMonitors.delete(key);

  console.log(
    `[replyMonitor] Balasan diterima untuk chatId=${monitorInfo.chatId}, ` +
      `fromEmail=${fromEmail}. Snippet: "${replySnippet.substring(0, 60)}..."`
  );

  // Kirim pesan sukses via callback onReply
  try {
    await callbacks.onReply(monitorInfo.chatId, fromEmail);
  } catch (e) {
    console.error('[replyMonitor] Error di callback onReply:', e);
  }
  // Reset session user (alur selesai).
  resetSession(monitorInfo.chatId);
  monitorInfo.resolve('reply');
}

/* =========================================================================
 *  MODE 1: WEBHOOK (HTTP endpoint untuk menerima notifikasi balasan)
 * =========================================================================
 * Saat mode = "webhook", jalankan HTTP server kecil yang menerima POST
 * dari Cloudflare Email Workers / layanan forwarding ketika balasan masuk.
 * Payload yang diharapkan: { to: "<fromEmail>", from: "...", snippet: "..." }
 *
 * Endpoint: POST /webhook/email-reply  (header: X-Webhook-Secret)
 * =========================================================================
 */
let webhookServer = null;

async function startWebhookServer() {
  if (config.emailMonitorMode !== 'webhook') return;
  if (webhookServer) return; // sudah jalan

  const http = require('http');

  webhookServer = http.createServer((req, res) => {
    // Hanya terima POST ke /webhook/email-reply
    if (req.method !== 'POST' || req.url !== '/webhook/email-reply') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    // Validasi secret header (jika dikonfigurasi)
    if (config.webhookSecret) {
      const secret = req.headers['x-webhook-secret'];
      if (secret !== config.webhookSecret) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
    }

    // Baca body
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      // Proteksi payload terlalu besar (max 256KB)
      if (raw.length > 256 * 1024) {
        req.destroy();
      }
    });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(raw);
        // Field "to" = alamat pengirim kita yang dibalas (fromEmail)
        const toEmail = payload.to || payload.toAddress || '';
        const snippet = payload.snippet || payload.body || '';
        await notifyReplyReceived(toEmail, snippet);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        console.error('[replyMonitor] Webhook parse error:', e.message);
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Bad Request');
      }
    });
  });

  webhookServer.listen(config.webhookPort, () => {
    console.log(
      `[replyMonitor] Webhook server listening on port ${config.webhookPort} ` +
        `(POST /webhook/email-reply)`
    );
  });
}

/* =========================================================================
 *  MODE 2: POLLING (Gmail API)
 * =========================================================================
 * Saat mode = "polling", bot memeriksa Gmail utama secara periodik untuk
 * email balasan baru. Implementasi penuh memerlukan googleapis + OAuth.
 * Di sini disediakan kerangka + integrasi opsional jika googleapis terinstall.
 * =========================================================================
 */
let pollingTimer = null;
let gmailClient = null;

async function initGmailPolling() {
  if (config.emailMonitorMode !== 'polling') return;
  if (pollingTimer) return; // sudah jalan

  // Coba load googleapis (opsional - install terpisah jika ingin polling)
  let google;
  try {
    google = require('googleapis').google;
  } catch (e) {
    console.warn(
      '[replyMonitor] Mode "polling" butuh package "googleapis". ' +
        'Install dengan: npm install googleapis. Falling back: polling nonaktif.'
    );
    return;
  }

  // Baca service-account credentials
  const fs = require('fs');
  let credentials;
  try {
    credentials = JSON.parse(
      fs.readFileSync(config.googleCredentialsPath, 'utf8')
    );
  } catch (e) {
    console.error(
      `[replyMonitor] Tidak bisa baca ${config.googleCredentialsPath}: ${e.message}`
    );
    return;
  }

  // Autentikasi JWT (service account dengan domain-wide delegation)
  const jwtClient = new google.auth.JWT(
    credentials.client_email,
    null,
    credentials.private_key,
    ['https://www.googleapis.com/auth/gmail.readonly'],
    config.gmailMainAddress
  );

  try {
    await jwtClient.authorize();
    gmailClient = google.gmail({ version: 'v1', auth: jwtClient });
    console.log('[replyMonitor] Gmail API polling siap.');
  } catch (e) {
    console.error('[replyMonitor] Gmail auth gagal:', e.message);
    return;
  }

  // Polling loop
  pollingTimer = setInterval(async () => {
    await pollGmailOnce();
  }, config.gmailPollIntervalMs);
  console.log(
    `[replyMonitor] Polling Gmail setiap ${config.gmailPollIntervalMs}ms.`
  );
}

/**
 * Satu siklus polling Gmail: ambil email baru, cek apakah ada yang match
 * dengan fromEmail yang sedang dimonitor.
 */
async function pollGmailOnce() {
  if (!gmailClient) return;
  try {
    const listRes = await gmailClient.users.messages.list({
      userId: 'me',
      q: 'newer_than:1h is:inbox',
      maxResults: 10,
    });
    const messages = listRes.data.messages || [];
    for (const msg of messages) {
      const detail = await gmailClient.users.messages.get({
        userId: 'me',
        id: msg.id,
        format: 'metadata',
        metadataHeaders: ['To', 'From', 'Subject'],
      });
      const headers = detail.data.payload.headers || [];
      const toHeader =
        headers.find((h) => h.name === 'To')?.value || '';
      const fromHeader =
        headers.find((h) => h.name === 'From')?.value || '';
      const subject =
        headers.find((h) => h.name === 'Subject')?.value || '';

      // Cek apakah To = salah satu fromEmail yang dimonitor
      const matchKey = Object.keys(
        // activeMonitors keys sudah lowercase
        Object.fromEntries(activeMonitors)
      ).find((k) => toHeader.toLowerCase().includes(k));
      if (matchKey) {
        const snippet = subject || '(no subject)';
        await notifyReplyReceived(toHeader, snippet);
      }
    }
  } catch (e) {
    console.error('[replyMonitor] Gmail poll error:', e.message);
  }
}

/* =========================================================================
 *  MODE 3: MOCK (untuk testing tanpa email sungguhan)
 * =========================================================================
 * Saat mode = "mock", tidak ada deteksi balasan nyata. Timeout 2 menit
 * tetap berjalan, sehingga untuk testing cepat bisa set
 * config.replyTimeoutMs ke nilai kecil di .env.
 *
 * Tambahan: expose fungsi simulateReply() untuk memicu balasan manual
 * saat testing (mis. dari konsol atau endpoint debug).
 * =========================================================================
 */

/**
 * Simulasikan balasan masuk untuk sebuah fromEmail (mode mock/debug).
 * Berguna untuk testing alur sukses tanpa menunggu email nyata.
 * @param {string} fromEmail
 */
async function simulateReply(fromEmail) {
  console.log(
    `[replyMonitor] [MOCK] Simulasi balasan untuk ${fromEmail}`
  );
  await notifyReplyReceived(fromEmail, '[MOCK] simulated reply');
}

/* =========================================================================
 *  INIT: Jalankan mode monitoring yang dipilih saat startup
 * =========================================================================
 */
async function initMonitoring() {
  const mode = config.emailMonitorMode;
  console.log(`[replyMonitor] Menggunakan mode monitoring: ${mode}`);
  if (mode === 'webhook') {
    await startWebhookServer();
  } else if (mode === 'polling') {
    await initGmailPolling();
  } else {
    // mock: tidak ada inisialisasi khusus
    console.log(
      '[replyMonitor] Mode mock aktif. Gunakan simulateReply(fromEmail) ' +
        'untuk testing, atau tunggu timeout otomatis.'
    );
  }
}

/**
 * Hentikan semua monitoring (webhook server, polling timer). Dipanggil
 * saat bot dimatikan dengan graceful shutdown.
 */
function stopAllMonitoring() {
  if (webhookServer) {
    webhookServer.close();
    webhookServer = null;
  }
  if (pollingTimer) {
    clearInterval(pollingTimer);
    pollingTimer = null;
  }
  // Clear semua timer monitor aktif
  for (const [, info] of activeMonitors) {
    if (info.timer) clearTimeout(info.timer);
  }
  activeMonitors.clear();
}

module.exports = {
  setCallbacks,
  startMonitoring,
  notifyReplyReceived,
  simulateReply,
  initMonitoring,
  stopAllMonitoring,
  activeMonitors,
};

