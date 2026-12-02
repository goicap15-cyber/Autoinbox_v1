const bcrypt = require('bcryptjs');
const { pool } = require('../models/db');

(async () => {
  const [slug, name, username, password] = process.argv.slice(2);
  if (!slug || !name || !username || !password) {
    console.error('Cach dung: node --env-file=.env scripts/create-company.js <slug> <ten-cong-ty> <username> <password>');
    process.exit(1);
  }
  if (!/^[a-z0-9-]{2,64}$/.test(slug)) {
    console.error('LOI: slug chi gom chu thuong, so, dau gach ngang (2-64 ky tu)');
    process.exit(1);
  }
  if (password.length < 8) {
    console.error('LOI: password toi thieu 8 ky tu');
    process.exit(1);
  }
  const hash = await bcrypt.hash(password, 10);
  try {
    const [c] = await pool.execute('INSERT INTO companies (name, slug) VALUES (?, ?)', [name, slug]);
    await pool.execute(
      "INSERT INTO users (company_id, username, password_hash, role) VALUES (?, ?, ?, 'ADMIN')",
      [c.insertId, username, hash]
    );
    console.log(`[create-company] DA TAO cong ty "${name}" (id=${c.insertId}, slug=${slug}) + admin "${username}"`);
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      console.error('LOI: slug cong ty hoac username da ton tai. Username la unique toan he thong.');
    } else {
      throw err;
    }
    process.exit(1);
  }
  await pool.end();
  process.exit(0);
})().catch((err) => {
  console.error('LOI:', err.message);
  process.exit(1);
});
