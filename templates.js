/**
 * templates.js
 * =========================================================================
 * 5 TEMPLATE EMAIL BAHASA INGGRIS untuk banding "Tidak bisa meminta/request
 * kode OTP WhatsApp" (Cannot request OTP code).
 *
 * Setiap template adalah function yang menerima nomor WhatsApp user dan
 * mengembalikan object { subject, body }. Nomor WhatsApp otomatis disisipkan
 * ke dalam template.
 *
 * Selain narasi banding, setiap body juga MENYISIPKAN ISI file `text.txt`
 * (Support Info device) di bagian bawah email. Nilai `CCode` dan `pn` pada
 * Support Info otomatis diganti dengan nomor WhatsApp user yang sedang
 * diproses (sesuai catatan di text.txt).
 *
 * >>> EDIT NARASI DI SINI <<<
 * Anda bisa mengubah teks subject/body sesuai kebutuhan. Pastikan tetap
 * menyisipkan ${whatsappNumber} di tempat yang relevan.
 * =========================================================================
 */

const fs = require('fs');
const path = require('path');

/**
 * Baca & siapkan isi file `text.txt` sebagai Support Info yang akan
 * disisipkan ke setiap body email.
 *
 * Catatan dari text.txt:
 *   - CCode dan pn diambil dari nomor user saat perintah fix
 *     -> diganti dengan ${whatsappNumber}
 *   - Model device dan id device di-random tapi wajib real (bukan dummy)
 *
 * Proses:
 *   1. Baca file text.txt (lokasi: sejajar dengan templates.js)
 *   2. Buang baris catatan di bawah (mulai dari "catatan:" sampai akhir)
 *   3. Ganti placeholder CCode & pn dengan nomor WhatsApp user
 *
 * @param {string} whatsappNumber - nomor WA user (sudah divalidasi)
 * @returns {string} Support Info yang sudah dipersonalisasi
 */
function getSupportInfo(whatsappNumber) {
  let content = '';
  try {
    const filePath = path.join(__dirname, 'text.txt');
    content = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    console.error('[templates] Gagal membaca text.txt:', e.message);
    // Fallback: Support Info kosong agar email tetap terkirim
    return '';
  }

  // Buang bagian catatan di bawah (mulai dari baris "catatan:" sampai akhir).
  // Catatan dipisahkan oleh baris kosong + kata "catatan:".
  const catatanIdx = content.search(/\n\s*\n\s*catatan\s*:/i);
  if (catatanIdx !== -1) {
    content = content.substring(0, catatanIdx);
  }

  // Ganti nilai CCode & pn dengan nomor WhatsApp user.
  // Pola asli di text.txt:
  //   CCode: 249 113314209      ->  CCode: <whatsappNumber>
  //   pn: 249113314209          ->  pn: <whatsappNumber>
  content = content.replace(/CCode:\s*[^\n]*/i, `CCode: ${whatsappNumber}`);
  content = content.replace(/pn:\s*[^\n]*/i, `pn: ${whatsappNumber}`);

  // Trim trailing whitespace/baris kosong
  return content.trim();
}

const templates = [
  // --- Template 1 ---
  {
    subject: 'Unable to request OTP code for my WhatsApp account',
    body: (whatsappNumber) =>
      `Dear WhatsApp Support Team,

I am writing to report an issue with my WhatsApp account. I am currently unable to request the OTP (verification code) for my phone number.

My registered WhatsApp number is: ${whatsappNumber}

When I attempt to log in or request the verification code, I do not receive any OTP via SMS or call. I have tried multiple times over the past few hours, but the code never arrives.

I kindly request your assistance to look into this matter and help me regain access to my account. I have been a loyal WhatsApp user and rely on it for important communication.

Thank you for your prompt attention to this issue.

Best regards,
Account Holder

${getSupportInfo(whatsappNumber)}`,
  },

  // --- Template 2 ---
  {
    subject: 'Cannot receive WhatsApp verification code (OTP)',
    body: (whatsappNumber) =>
      `Hello WhatsApp Team,

I hope this message finds you well. I am experiencing a problem where I cannot request or receive the OTP verification code for my WhatsApp account.

Phone number affected: ${whatsappNumber}

I have attempted to request the code several times, but no SMS or phone call with the code has been received. This has prevented me from accessing my account.

Could you please investigate why the verification code is not being delivered and assist me in resolving this issue?

I would greatly appreciate your help.

Sincerely,
User

${getSupportInfo(whatsappNumber)}`,
  },

  // --- Template 3 ---
  {
    subject: 'OTP code request not working - WhatsApp account issue',
    body: (whatsappNumber) =>
      `Hi WhatsApp Support,

I am unable to request the OTP code for my WhatsApp account and I need your help.

My phone number is: ${whatsappNumber}

Every time I try to get the verification code, the request seems to fail or the code simply never arrives. I have checked my network connection and restarted my device, but the problem persists.

Please help me fix this issue so I can access my WhatsApp account again.

Thank you for your time and support.

Kind regards,
WhatsApp User

${getSupportInfo(whatsappNumber)}`,
  },

  // --- Template 4 ---
  {
    subject: 'Verification code (OTP) cannot be requested - need assistance',
    body: (whatsappNumber) =>
      `Dear WhatsApp Support Team,

I am contacting you because I cannot request the OTP verification code for my WhatsApp number.

Number in question: ${whatsappNumber}

For the past several hours, I have been trying to receive the verification code to log into my account, but the OTP is never sent to my phone. This is very frustrating as I need access to my account urgently.

I would be grateful if you could check the status of my number and help me receive the verification code.

Thank you very much.

Best,
Account Owner

${getSupportInfo(whatsappNumber)}`,
  },

  // --- Template 5 ---
  {
    subject: 'Problem: Cannot request OTP code for WhatsApp login',
    body: (whatsappNumber) =>
      `Hello WhatsApp Support,

I am facing a serious issue: I cannot request the OTP code required to log in to my WhatsApp account.

My WhatsApp number: ${whatsappNumber}

Despite multiple attempts, the verification code is not being delivered to my device. I have confirmed that my phone number is correct and my SIM card is active, yet the OTP never arrives.

Please assist me in resolving this issue as soon as possible, as I am unable to use WhatsApp for my daily communication.

Thank you for your help and understanding.

Regards,
User

${getSupportInfo(whatsappNumber)}`,
  },
];

/**
 * Pilih template secara ACAK dari 5 template yang tersedia.
 * @param {string} whatsappNumber - nomor WA user (sudah divalidasi)
 * @returns {{ index: number, subject: string, body: string }}
 */
function pickRandomTemplate(whatsappNumber) {
  const index = Math.floor(Math.random() * templates.length);
  const tpl = templates[index];
  return {
    index,
    subject: tpl.subject,
    body: tpl.body(whatsappNumber),
  };
}

module.exports = { templates, pickRandomTemplate, getSupportInfo };
