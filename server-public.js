const express = require('express');
const path = require('path');

const app = express();
const PORT = 3005;

// Phục vụ thư mục portal/public tĩnh
app.use(express.static(path.join(__dirname, 'portal', 'public')));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'portal', 'public', 'index.html'));
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Public site is listening at http://localhost:${PORT}`);
});
