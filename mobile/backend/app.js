const fs = require('fs');
const express = require('express');
const path = require('path');
const { ping } = require('./models/db');
const authRoutes = require('./routes/auth.routes');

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

// PWA mobile (ưu tiên bản build release/mobile/web-build trong monorepo, fallback về public/m khi deploy độc lập)
const RELEASE_PWA_DIR = path.resolve(__dirname, '..', '..', 'release', 'mobile', 'web-build');
const STANDALONE_PWA_DIR = path.join(__dirname, 'public', 'm');
const PWA_DIR = fs.existsSync(path.join(RELEASE_PWA_DIR, 'index.html')) ? RELEASE_PWA_DIR : STANDALONE_PWA_DIR;
app.use('/m', express.static(PWA_DIR, { index: 'index.html' }));
app.get('/m', (req, res) => res.redirect('/m/'));

// Auth routes TRƯỚC compat layer (mobile router có guard chung — nếu mount trước sẽ chặn /api/auth/login)
app.use('/api/auth', authRoutes);
app.use('/api', require('./routes/mobile.routes'));
app.use('/api/threads', require('./routes/threads.routes'));
app.use('/api/quick-templates', require('./routes/templates.routes'));

app.use((err, req, res, next) => {
  const status = err.status || 500;
  const message = status >= 500 ? 'Lỗi hệ thống, thử lại sau.' : err.message;
  if (status >= 500) console.error('[cloud] error:', err);
  res.status(status).json({ success: false, code: err.code || 'INTERNAL', message });
});

module.exports = app;
