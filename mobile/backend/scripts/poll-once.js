const { pool } = require('../models/db');
const { pollAllOnce } = require('../services/poll.service');

// Chay 1 vong poll (chi doc Graph, khong gui gi):
//   node --env-file=.env scripts/poll-once.js
(async () => {
  const results = await pollAllOnce();
  for (const r of results) {
    if (r.ok) {
      console.log(`[poll-once] ${r.page_name || r.page_id}: ${r.conversations} hoi thoai, +${r.threadsNew} thread moi, +${r.msgsInserted} tin moi (${r.msgsIn} den)`);
    } else {
      console.log(`[poll-once] ${r.page_name || r.page_id}: LOI - ${r.error}`);
    }
  }
  await pool.end();
})().catch((err) => {
  console.error('[poll-once] LOI:', err);
  process.exit(1);
});
