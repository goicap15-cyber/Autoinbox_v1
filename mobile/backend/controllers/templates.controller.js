const express = require('express');
const { pool } = require('../models/db');
const auth = require('../services/auth.service');
const { AuthError } = require('../services/auth.service');

const ah = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const router = express.Router();

router.use(auth.middleware());

router.get('/', ah(async (req, res) => {
  const [rows] = await pool.execute(
    'SELECT id, title, content, position FROM quick_templates WHERE company_id = ? ORDER BY position ASC, id ASC',
    [req.user.company_id]
  );
  res.json({ success: true, templates: rows });
}));

router.post('/', ah(async (req, res) => {
  const title = typeof (req.body || {}).title === 'string' ? req.body.title.trim() : '';
  const content = typeof (req.body || {}).content === 'string' ? req.body.content.trim() : '';
  if (!title || !content) throw new AuthError('BAD_REQUEST', 'Nhập đủ tiêu đề và nội dung mẫu.', 400);
  const [maxRow] = await pool.execute(
    'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM quick_templates WHERE company_id = ?',
    [req.user.company_id]
  );
  const [ins] = await pool.execute(
    'INSERT INTO quick_templates (company_id, title, content, position) VALUES (?, ?, ?, ?)',
    [req.user.company_id, title.slice(0, 191), content, maxRow[0].next_pos]
  );
  res.json({ success: true, id: ins.insertId });
}));

router.delete('/:id', ah(async (req, res) => {
  const [del] = await pool.execute(
    'DELETE FROM quick_templates WHERE company_id = ? AND id = ?',
    [req.user.company_id, req.params.id]
  );
  if (!del.affectedRows) throw new AuthError('NOT_FOUND', 'Không tìm thấy mẫu nhanh.', 404);
  res.json({ success: true });
}));

module.exports = router;
