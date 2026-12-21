const express = require('express');
const Database = require('better-sqlite3');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// Pastikan folder uploads tesedia
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

// Inisialisasi SQLite Database
const db = new Database(path.join(__dirname, 'batam_map.db'));
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS admins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    color TEXT NOT NULL,
    description TEXT NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    zoom REAL DEFAULT 12.5,
    min_zoom REAL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS tag_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tag_id INTEGER NOT NULL,
    image_url TEXT NOT NULL,
    caption TEXT DEFAULT '',
    FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
  );
`);

// Akun Admin Default (Username: admin | Password: admin123)
const adminExists = db.prepare('SELECT id FROM admins WHERE username = ?').get('admin');
if (!adminExists) {
  db.prepare('INSERT INTO admins (username, password) VALUES (?, ?)').run('admin', 'admin123');
}

// Konfigurasi Upload Foto (Multer)
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
  }
});
const upload = multer({ storage });

// Token Sesi Admin Sederhana di Memori
const activeTokens = new Set();

function requireAdmin(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.replace('Bearer ', '');
  if (!token || !activeTokens.has(token)) {
    return res.status(401).json({ error: 'Akses ditolak. Silakan login sebagai Admin.' });
  }
  next();
}

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(uploadDir));

// 1. Endpoint Login Terpadu (Admin & User)
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Username dan password wajib diisi.' });
  }

  const cleanUser = String(username).trim();

  // Cek akun Admin di database SQLite
  const admin = db
    .prepare('SELECT id, username FROM admins WHERE username = ? AND password = ?')
    .get(cleanUser, password);

  if (admin) {
    const token = crypto.randomBytes(24).toString('hex');
    activeTokens.add(token);
    return res.json({
      ok: true,
      role: 'admin',
      username: admin.username,
      token
    });
  }

  // Cek akun User
  const USER_ACCOUNTS = [
    { username: 'user', password: 'user123' },
    { username: 'pemko', password: 'pemko123' }
  ];

  const matchedUser = USER_ACCOUNTS.find(
    u => u.username === cleanUser && u.password === password
  );

  if (matchedUser) {
    return res.json({
      ok: true,
      role: 'user',
      username: matchedUser.username
    });
  }

  return res.status(401).json({ error: 'Akun atau password salah!' });
});

// 2. Endpoint Logout Admin
app.post('/api/logout', (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  activeTokens.delete(token);
  res.json({ ok: true });
});

// 2b. Ganti Username & Password Admin
app.put('/api/admin/credentials', requireAdmin, (req, res) => {
  const { currentPassword, newUsername, newPassword } = req.body;
  if (!currentPassword || !newPassword || String(newPassword).length < 4) {
    return res.status(400).json({ error: 'Password saat ini dan password baru (min. 4 karakter) wajib diisi.' });
  }

  const admin = db.prepare('SELECT id, username, password FROM admins LIMIT 1').get();
  if (!admin || admin.password !== currentPassword) {
    return res.status(401).json({ error: 'Password saat ini salah!' });
  }

  const finalUsername = newUsername && String(newUsername).trim()
    ? String(newUsername).trim()
    : admin.username;

  db.prepare('UPDATE admins SET username = ?, password = ? WHERE id = ?')
    .run(finalUsername, newPassword, admin.id);

  res.json({ ok: true, username: finalUsername });
});

// 3. Ambil Semua Tag & Foto dari Database (Publik: User & Admin)
app.get('/api/tags', (req, res) => {
  const tags = db.prepare('SELECT * FROM tags ORDER BY id DESC').all();
  const getPhotos = db.prepare('SELECT id, image_url, caption FROM tag_photos WHERE tag_id = ? ORDER BY id ASC');
  const result = tags.map(t => ({
    ...t,
    photos: getPhotos.all(t.id)
  }));
  res.json(result);
});

// 4. Tambah Tag Baru + Upload Banyak Foto (Khusus Admin)
app.post('/api/tags', requireAdmin, upload.array('photos', 15), (req, res) => {
  const { name, category, color, description, lat, lon, zoom, min_zoom } = req.body;
  if (!name || !lat || !lon) {
    return res.status(400).json({ error: 'Nama lokasi dan koordinat wajib diisi.' });
  }

  const insertTag = db.prepare(`
    INSERT INTO tags (name, category, color, description, lat, lon, zoom, min_zoom)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const info = insertTag.run(
    name,
    category || 'pulau',
    color || '#0d9488',
    description || '',
    parseFloat(lat),
    parseFloat(lon),
    parseFloat(zoom) || 12.5,
    parseFloat(min_zoom) || 0
  );

  const tagId = info.lastInsertRowid;
  const insertPhoto = db.prepare('INSERT INTO tag_photos (tag_id, image_url, caption) VALUES (?, ?, ?)');
  const captions = req.body.captions ? JSON.parse(req.body.captions) : [];

  (req.files || []).forEach((file, idx) => {
    insertPhoto.run(tagId, `/uploads/${file.filename}`, captions[idx] || '');
  });

  res.json({ id: tagId, message: 'Tag berhasil disimpan ke database.' });
});

// 5. Upload Tambahan Foto ke Tag yang Sudah Ada (Khusus Admin)
app.post('/api/tags', requireAdmin, upload.array('photos', 15), (req, res) => {
  const { name, category, color, description, lat, lon, zoom, min_zoom, marker_style } = req.body;
  if (!name || !lat || !lon) {
    return res.status(400).json({ error: 'Nama lokasi dan koordinat wajib diisi.' });
  }

  const styleValue = marker_style === 'photo' ? 'photo' : 'pin';

  const insertTag = db.prepare(`
    INSERT INTO tags (name, category, color, description, lat, lon, zoom, min_zoom, marker_style)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const info = insertTag.run(
    name,
    category || 'pulau',
    color || '#0d9488',
    description || '',
    parseFloat(lat),
    parseFloat(lon),
    parseFloat(zoom) || 12.5,
    parseFloat(min_zoom) || 0,
    styleValue
  );

  const tagId = info.lastInsertRowid;
  const insertPhoto = db.prepare('INSERT INTO tag_photos (tag_id, image_url, caption) VALUES (?, ?, ?)');
  const captions = req.body.captions ? JSON.parse(req.body.captions) : [];

  (req.files || []).forEach((file, idx) => {
    insertPhoto.run(tagId, `/uploads/${file.filename}`, captions[idx] || '');
  });

  res.json({ id: tagId, message: 'Tag berhasil disimpan ke database.' });
});

// 6. Hapus Tag dari Database (Khusus Admin)
app.delete('/api/tags/:id', requireAdmin, (req, res) => {
  const tagId = req.params.id;
  const photos = db.prepare('SELECT image_url FROM tag_photos WHERE tag_id = ?').all(tagId);

  // Hapus file fisik foto di folder uploads
  photos.forEach(p => {
    const filePath = path.join(__dirname, p.image_url);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  });

  db.prepare('DELETE FROM tags WHERE id = ?').run(tagId);
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`Server berjalan di http://localhost:${PORT}`);
});

// Tambah kolom marker_style jika belum ada (aman untuk DB lama)
try {
  db.exec(`ALTER TABLE tags ADD COLUMN marker_style TEXT DEFAULT 'pin';`);
} catch (_) {
  // Kolom sudah ada, abaikan
}