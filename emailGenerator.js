/**
 * emailGenerator.js
 * =========================================================================
 * Generator alamat email pengirim ACAK yang terlihat seperti email orang
 * sungguhan (bukan pola bot) menggunakan kombinasi NAMA ASLI acak.
 *
 * Format hasil (dinamis, salah satu dari beberapa pola natural):
 *   - <firstname>.<lastname>           contoh: john.smith@domain
 *   - <firstname><lastname>            contoh: johnsmith@domain
 *   - <firstname>.<lastname><digits>   contoh: john.smith42@domain
 *   - <firstname>_<lastname>           contoh: john_smith@domain
 *   - <firstname><digits>              contoh: john882@domain
 *   - <firstname>.<middle>.<lastname>  contoh: john.m.smith@domain
 *
 * Nama diambil dari daftar nama depan (first name) & nama belakang (last name)
 * yang umum dipakai orang, lalu dipilih secara acak. Domain tetap menggunakan
 * catch-all Cloudflare Email Routing yang meneruskan SEMUA email ke satu
 * Gmail utama, sehingga nama lokal apa pun akan masuk ke inbox yang sama.
 * =========================================================================
 */

const { config } = require('./config');

// =========================================================================
//  Daftar nama depan (first name) — umum & realistis (campuran gender)
// =========================================================================
const FIRST_NAMES = [
  'james', 'john', 'robert', 'michael', 'david', 'william', 'richard',
  'joseph', 'thomas', 'charles', 'christopher', 'daniel', 'matthew',
  'anthony', 'mark', 'donald', 'steven', 'paul', 'andrew', 'joshua',
  'mary', 'patricia', 'jennifer', 'linda', 'elizabeth', 'barbara',
  'susan', 'jessica', 'sarah', 'karen', 'nancy', 'lisa', 'betty',
  'helen', 'sandra', 'donna', 'carol', 'ruth', 'sharon', 'michelle',
  'brian', 'kevin', 'jason', 'ronald', 'edward', 'jacob', 'gary',
  'timothy', 'nicolas', 'eric', 'stephen', 'larry', 'scott', 'frank',
  'emily', 'olivia', 'emma', 'sophia', 'ava', 'isabella', 'mia',
  'charlotte', 'amelia', 'harper', 'evelyn', 'abigail', 'emily',
  'alex', 'sam', 'chris', 'jordan', 'taylor', 'casey', 'morgan',
  'riley', 'quinn', 'james', 'henry', 'sebastian', 'jack', 'aiden',
  'noah', 'liam', 'ethan', 'lucas', 'mason', 'logan', 'caleb',
  'andrea', 'diana', 'rachel', 'laura', 'maria', 'angela', 'victoria',
  'grace', 'nora', 'lily', 'ella', 'natalie', 'hannah', 'lila',
];

// =========================================================================
//  Daftar nama belakang (last name) — umum & realistis
// =========================================================================
const LAST_NAMES = [
  'smith', 'johnson', 'williams', 'brown', 'jones', 'garcia', 'miller',
  'davis', 'rodriguez', 'martinez', 'hernandez', 'lopez', 'gonzalez',
  'wilson', 'anderson', 'thomas', 'taylor', 'moore', 'jackson', 'martin',
  'lee', 'perez', 'thompson', 'white', 'harris', 'sanchez', 'clark',
  'ramirez', 'lewis', 'robinson', 'walker', 'young', 'allen', 'king',
  'wright', 'scott', 'torres', 'nguyen', 'hill', 'flores', 'green',
  'adams', 'nelson', 'baker', 'hall', 'rivera', 'campbell', 'mitchell',
  'carter', 'roberts', 'gomez', 'phillips', 'evans', 'turner', 'diaz',
  'parker', 'cruz', 'edwards', 'collins', 'reyes', 'stewart', 'morris',
  'morales', 'murphy', 'cook', 'rogers', 'gutierrez', 'ortiz', 'morgan',
  'cooper', 'peterson', 'bailey', 'reed', 'kelly', 'howard', 'ramos',
  'kim', 'cox', 'ward', 'richardson', 'watson', 'brooks', 'chavez',
  'wood', 'james', 'bennett', 'gray', 'mendoza', 'ruiz', 'hughes',
  'price', 'alvarez', 'castillo', 'sanders', 'patel', 'myers', 'long',
  'ross', 'foster', 'jimenez', 'powell', 'jenkins', 'perry', 'russell',
];

// =========================================================================
//  Daftar inisial tengah (middle initial) — untuk pola firstname.m.lastname
// =========================================================================
const MIDDLE_INITIALS = [
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'j', 'k', 'l', 'm',
  'n', 'p', 'r', 's', 't', 'v', 'w', 'y',
];

// =========================================================================
//  HELPER: Pilih elemen acak dari array
// =========================================================================
/**
 * Pilih satu elemen acak dari array.
 * @param {Array} arr
 * @returns {*} elemen terpilih
 */
function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

// =========================================================================
//  HELPER: Generate digit acak
// =========================================================================
/**
 * Generate string digit acak dengan panjang tertentu.
 * @param {number} length - jumlah digit
 * @returns {string} contoh: "42", "882"
 */
function randomDigits(length = 2) {
  let s = '';
  for (let i = 0; i < length; i++) {
    s += Math.floor(Math.random() * 10);
  }
  return s;
}

// =========================================================================
//  HELPER: Pilih separator acak antar bagian nama
// =========================================================================
/**
 * Pilih separator acak antara nama depan & belakang.
 * @returns {string} salah satu dari: ".", "_", atau "" (tanpa separator)
 */
function randomSeparator() {
  const separators = ['.', '.', '.', '', '', '_']; // "." paling sering
  return pick(separators);
}

// =========================================================================
//  HELPER: Bangun local-part email dengan pola natural acak
// =========================================================================
/**
 * Bangun local-part (bagian sebelum "@") email dengan salah satu pola
 * natural berikut, dipilih secara acak:
 *
 *   1. firstname<sep>lastname              ->  john.smith
 *   2. firstname<sep>lastname<digits>      ->  john.smith42
 *   3. firstname<digits>                   ->  john882
 *   4. firstname.m.lastname                ->  john.m.smith
 *   5. firstname<sep>lastname<digits>      ->  john_smith7
 *
 * @returns {string} local-part email
 */
function buildLocalPart() {
  const first = pick(FIRST_NAMES);
  const last = pick(LAST_NAMES);
  const sep = randomSeparator();

  // Pilih salah satu pola natural secara acak
  const pattern = Math.floor(Math.random() * 5);

  switch (pattern) {
    case 0:
      // Pola 1: firstname<sep>lastname
      return `${first}${sep}${last}`;

    case 1:
      // Pola 2: firstname<sep>lastname + 2-3 digit
      return `${first}${sep}${last}${randomDigits(2 + Math.floor(Math.random() * 2))}`;

    case 2:
      // Pola 3: firstname + 2-3 digit (tanpa last name)
      return `${first}${randomDigits(2 + Math.floor(Math.random() * 2))}`;

    case 3:
      // Pola 4: firstname.m.lastname (middle initial)
      return `${first}.${pick(MIDDLE_INITIALS)}.${last}`;

    case 4:
    default:
      // Pola 5: firstname<sep>lastname + 1 digit (angka kecil)
      return `${first}${sep}${last}${randomDigits(1)}`;
  }
}

// =========================================================================
//  HELPER: Pastikan local-part tidak melebihi batas wajar (max 30 char)
// =========================================================================
/**
 * Potong local-part jika kebetulan terlalu panjang (jarang terjadi).
 * @param {string} local
 * @returns {string}
 */
function clampLocalPart(local) {
  return local.length > 30 ? local.substring(0, 30) : local;
}

// =========================================================================
//  FUNGSI UTAMA: Generate alamat email pengirim acak (nama asli)
// =========================================================================
/**
 * Generate alamat email pengirim acak dengan nama yang realistis.
 *
 * Format (dinamis, salah satu pola natural):
 *   john.smith@domain
 *   johnsmith@domain
 *   john.smith42@domain
 *   john882@domain
 *   john.m.smith@domain
 *
 * Signature tetap tanpa argumen agar kompatibel dengan pemanggil di index.js.
 *
 * @returns {string} contoh: "john.smith@moramails.my.id"
 */
function generateFromEmail() {
  const localPart = clampLocalPart(buildLocalPart());
  return `${localPart}@${config.senderDomain}`;
}

// =========================================================================
//  FUNGSI LAMA (dipertahankan untuk kompatibilitas):
//  randomString — masih di-export agar tidak merusak dependensi lain.
// =========================================================================
/**
 * Generate random string pendek (default 5 karakter alfanumerik).
 * @param {number} length - panjang random string
 * @returns {string}
 */
function randomString(length = 5) {
  let s = '';
  while (s.length < length) {
    s += Math.random().toString(36).substring(2, 2 + length);
  }
  return s.substring(0, length);
}

module.exports = {
  generateFromEmail,
  randomString,
  // Export tambahan untuk testing/debugging
  buildLocalPart,
  FIRST_NAMES,
  LAST_NAMES,
};

