'use strict';
// Pemakaian: node scripts/hash-password.js "password-kamu"
// Hasilnya tempel ke .env sebagai APP_PASSWORD_HASH=...
const crypto = require('crypto');
const password = process.argv[2];
if (!password) {
  console.error('Pemakaian: node scripts/hash-password.js "password-kamu"');
  process.exit(1);
}
const salt = crypto.randomBytes(16);
const hash = crypto.scryptSync(password, salt, 64);
console.log(`scrypt:${salt.toString('hex')}:${hash.toString('hex')}`);
