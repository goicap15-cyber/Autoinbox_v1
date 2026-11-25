const express = require('express');
const path = require('path');
const { ping } = require('./db');
const authRoutes = require('./routes/auth');

const app = express();
app.use(express.json({ limit: '1mb' }));

app.get('/healthz', async (req, res) => {
  try {
    await ping();
    res.json({ ok: true, db: true });
  } catch (err) {
    res.status(500).json({ ok: false, db: false, error: err.code || err.message });
  }
});

app.get('/', (req, res) => res.redirect('/m/'));

// PWA mobile (dist build từ mobile/web, base /m/)
const PWA_DIR = path.join(__dirname, '..', 'public', 'm');
app.use('/m', express.static(PWA_DIR, { index: 'index.html' }));
app.get('/m', (req, res) => res.redirect('/m/'));

// Auth routes TRƯỚC compat layer (mobile router có guard chung — nếu mount trước sẽ chặn /api/auth/login)
app.use('/api/auth', authRoutes);
app.use('/api', require('./routes/mobile'));
app.use('/api/threads', require('./routes/threads'));
app.use('/api/quick-templates', require('./routes/templates'));

app.use((err, req, res, next) => {
  const status = err.status || 500;
  const message = status >= 500 ? 'Lỗi hệ thống, thử lại sau.' : err.message;
  if (status >= 500) console.error('[cloud] error:', err);
  res.status(status).json({ success: false, code: err.code || 'INTERNAL', message });
});

module.exports = app;
