const { LOG_CHANNEL_ID } = require('../config');

/**
 * logToChannel(bot, message)
 * Mengirim notifikasi ke Telegram Channel yang telah dikonfigurasi.
 * Seluruh notifikasi channel WAJIB menggunakan helper ini.
 * Jangan memanggil bot.telegram.sendMessage() secara langsung di banyak file.
 *
 * @param {object} bot - Instance Telegraf bot (global.bot)
 * @param {string} message - Pesan yang akan dikirim ke channel
 * @param {object} options - Opsi tambahan (parse_mode, dll)
 * @returns {Promise<object|null>} - Hasil sendMessage atau null jika gagal
 */
async function logToChannel(bot, message, options = {}) {
    // Jika LOG_CHANNEL_ID belum dikonfigurasi, abaikan secara diam-diam
    if (!LOG_CHANNEL_ID || LOG_CHANNEL_ID === "IDCHANNEL") {
        console.log('[LOGGER] LOG_CHANNEL_ID belum dikonfigurasi. Pesan tidak dikirim.');
        return null;
    }

    try {
        const defaultOptions = {
            parse_mode: 'HTML',
            disable_web_page_preview: true
        };

        const sendOptions = { ...defaultOptions, ...options };

        const result = await bot.telegram.sendMessage(
            LOG_CHANNEL_ID,
            message,
            sendOptions
        );

        return result;
    } catch (error) {
        console.error('[LOGGER] Gagal mengirim ke channel:', error.message);
        return null;
    }
}

/**
 * maskId(id)
 * Menyensor ID Telegram untuk notifikasi channel.
 * Contoh: 658812345678 → 6588****5678
 *
 * @param {string|number} id - ID Telegram
 * @returns {string} - ID yang sudah disensor
 */
function maskId(id) {
    const str = id.toString();
    if (str.length <= 4) return '****';
    const firstPart = str.substring(0, 4);
    const lastPart = str.substring(str.length - 4);
    return `${firstPart}****${lastPart}`;
}

/**
 * formatExpiredDate(timestamp)
 * Memformat timestamp menjadi tanggal dalam format Indonesia.
 * Contoh: 07 Juli 2026
 *
 * @param {number} timestamp - Unix timestamp dalam milidetik
 * @returns {string} - Tanggal terformat
 */
function formatExpiredDate(timestamp) {
    if (!timestamp || timestamp === 0) return '-';
    const months = [
        'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
        'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
    ];
    const date = new Date(timestamp);
    const day = String(date.getDate()).padStart(2, '0');
    const month = months[date.getMonth()];
    const year = date.getFullYear();
    return `${day} ${month} ${year}`;
}

/**
 * formatCurrency(amount)
 * Memformat angka menjadi format Rupiah.
 * Contoh: 2000 → Rp2.000
 *
 * @param {number} amount - Jumlah uang
 * @returns {string} - Format Rupiah
 */
function formatCurrency(amount) {
    if (!amount && amount !== 0) return '-';
    return 'Rp' + Number(amount).toLocaleString('id-ID');
}

/**
 * logToChannelWithAutoDelete(bot, message, deleteAfterMs, options)
 * Mengirim notifikasi ke Telegram Channel dan otomatis menghapusnya setelah
 * durasi tertentu (default 60 detik / 1 menit).
 * Digunakan untuk pesan sambutan user baru agar channel tidak penuh.
 *
 * @param {object} bot - Instance Telegraf bot (global.bot)
 * @param {string} message - Pesan yang akan dikirim ke channel
 * @param {number} deleteAfterMs - Durasi sebelum dihapus (ms). Default 60000 (1 menit)
 * @param {object} options - Opsi tambahan (parse_mode, dll)
 * @returns {Promise<object|null>} - Hasil sendMessage atau null jika gagal
 */
async function logToChannelWithAutoDelete(bot, message, deleteAfterMs = 60000, options = {}) {
    const result = await logToChannel(bot, message, options);
    if (result && result.message_id) {
        setTimeout(async () => {
            try {
                await bot.telegram.deleteMessage(LOG_CHANNEL_ID, result.message_id);
            } catch (error) {
                console.error('[LOGGER] Gagal menghapus pesan channel (auto-delete):', error.message);
            }
        }, deleteAfterMs);
    }
    return result;
}

module.exports = {
    logToChannel,
    logToChannelWithAutoDelete,
    maskId,
    formatExpiredDate,
    formatCurrency
};
