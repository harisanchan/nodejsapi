// Port of DataAccessLayer.Encrypt()/Decrypt() from the legacy ASP.NET app.
// PSSWRDMAIN.PSSWRD stores passwords encrypted with Encrypt(); login encrypts
// the typed password and compares it with the stored value
// (see ndsc_hari/Login.aspx.cs -> CheckCredentials).
//
// .NET original:
//   key/IV = Rfc2898DeriveBytes(EncryptionKey, salt) -> GetBytes(32), GetBytes(16)
//            (PBKDF2, HMAC-SHA1, 1000 iterations: the .NET defaults)
//   Aes.Create() defaults -> AES-256-CBC with PKCS7 padding
//   text <-> bytes via Encoding.Unicode (UTF-16LE), cipher text as Base64
const crypto = require('crypto');

// Same key as the legacy code; can be overridden with LEGACY_ENCRYPTION_KEY.
const ENCRYPTION_KEY = process.env.LEGACY_ENCRYPTION_KEY || 'MAKV2SPBNI99212';
const SALT = Buffer.from([0x49, 0x76, 0x61, 0x6e, 0x20, 0x4d, 0x65, 0x64, 0x76, 0x65, 0x64, 0x65, 0x76]);

// Rfc2898DeriveBytes returns one continuous PBKDF2 stream, so GetBytes(32)
// followed by GetBytes(16) equals the first 48 derived bytes split 32 / 16.
const derived = crypto.pbkdf2Sync(ENCRYPTION_KEY, SALT, 1000, 48, 'sha1');
const KEY = derived.subarray(0, 32);
const IV = derived.subarray(32, 48);

function encrypt(clearText) {
  const cipher = crypto.createCipheriv('aes-256-cbc', KEY, IV);
  return Buffer.concat([cipher.update(Buffer.from(String(clearText), 'utf16le')), cipher.final()]).toString('base64');
}

function decrypt(cipherText) {
  const decipher = crypto.createDecipheriv('aes-256-cbc', KEY, IV);
  return Buffer.concat([decipher.update(Buffer.from(String(cipherText), 'base64')), decipher.final()]).toString('utf16le');
}

module.exports = { encrypt, decrypt };
