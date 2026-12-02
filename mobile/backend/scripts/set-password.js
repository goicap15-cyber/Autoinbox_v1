const bcrypt = require('bcryptjs');
const { pool } = require('../models/db');

async function main() {
  const [username, newPassword] = process.argv.slice(2);
  if (!username || !newPassword || String(newPassword).length < 8) {
    console.log('Cach dung: node scripts/set-password.js <username> <mat_khau_moi> (toi thieu 8 ky tu)');
    process.exit(1);
  }
  const hash = await bcrypt.hash(newPassword, 10);
  const [r] = await pool.execute('UPDATE users SET password_hash = ? WHERE username = ?', [hash, username]);
  if (!r.affectedRows) {
    console.log('Khong tim thay user: ' + username);
    process.exit(1);
  }
  console.log('OK: da doi mat khau cho user "' + username + '"');
  await pool.end();
}

main().catch((e) => {
  console.error('LOI:', e.code || e.message);
  process.exit(1);
});
