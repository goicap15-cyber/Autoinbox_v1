const config = require('../models/config');
const { pool, ping } = require('../models/db');

(async () => {
  await ping();
  const [rows] = await pool.query(
    'SELECT COUNT(*) AS tables_count FROM information_schema.tables WHERE table_schema = ?',
    [config.db.name]
  );
  console.log(`[check-db] Ket noi MySQL OK (user ${config.db.user}, DB ${config.db.name})`);
  console.log(`[check-db] So bang: ${rows[0].tables_count} (ky vong 20)`);
  await pool.end();
  process.exit(0);
})().catch((err) => {
  console.error('[check-db] LOI:', err.message);
  process.exit(1);
});
