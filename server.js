const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const Database = require('better-sqlite3');

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = process.env.DATA_DIR || __dirname;
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'batam_map.db');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ================= KONFIGURASI DATABASE SQLITE =================
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    created_at TEXT
  );

  CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'pulau',
    color TEXT NOT NULL DEFAULT '#0d9488',
    description TEXT NOT NULL DEFAULT '',
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    zoom REAL NOT NULL DEFAULT 12.5,
    min_zoom REAL NOT NULL DEFAULT 0,
    marker_style TEXT NOT NULL DEFAULT 'pin',
    created_at TEXT
  );

  CREATE TABLE IF NOT EXISTS tag_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tag_id INTEGER NOT NULL,
    image_url TEXT NOT NULL,
    caption TEXT NOT NULL DEFAULT '',
    created_at TEXT,
    FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
  );
`);

function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some(col => col.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

// Migrasi aman untuk database lama yang belum punya kolom baru
ensureColumn('tags', 'marker_style', "TEXT NOT NULL DEFAULT 'pin'");
ensureColumn('tags', 'created_at', 'TEXT');
ensureColumn('tag_photos', 'created_at', 'TEXT');
ensureColumn('users', 'created_at', 'TEXT');

// ================= HELPER PASSWORD & TOKEN ADMIN =================
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function upsertDefaultUser(username, password, role, syncPassword = false) {
  const cleanUser = String(username).trim();
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(cleanUser);
  const nowIso = new Date().toISOString();

  if (!existing) {
    const { salt, hash } = hashPassword(String(password));
    db.prepare(
      'INSERT INTO users (username, password_hash, salt, role, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(cleanUser, hash, salt, role, nowIso);
    return;
  }

  if (syncPassword) {
    const { salt, hash } = hashPassword(String(password));
    db.prepare(
      'UPDATE users SET password_hash = ?, salt = ?, role = ? WHERE id = ?'
    ).run(hash, salt, role, existing.id);
  }
}

function ensureDefaultUsers() {
  // Akun Admin
  upsertDefaultUser(
    process.env.DEFAULT_ADMIN_USER || 'admin',
    process.env.DEFAULT_ADMIN_PASS || 'admin123',
    'admin',
    false
  );

  // Akun User 1 (pemko) - syncPassword: true agar hash lama di DB langsung diperbarui
  upsertDefaultUser(
    process.env.DEFAULT_USER_USER || 'pemko',
    process.env.DEFAULT_USER_PASS || 'pemko123',
    'user',
    true
  );

  // Akun User 2 (tambahan)
  upsertDefaultUser(
    process.env.DEFAULT_USER2_USER || 'user2',
    process.env.DEFAULT_USER2_PASS || 'user2123',
    'user',
    true
  );
}

ensureDefaultUsers();

const adminSessions = new Map();
const SESSION_TTL_MS = 1000 * 60 * 60 * 12;

function createAdminSession(userId, username) {
  const token = crypto.randomBytes(32).toString('hex');
  adminSessions.set(token, {
    userId,
    username,
    expiresAt: Date.now() + SESSION_TTL_MS
  });
  return token;
}

function getValidAdminSession(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  const session = adminSessions.get(token);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    adminSessions.delete(token);
    return null;
  }
  return { token, ...session };
}

function requireAdmin(req, res, next) {
  const session = getValidAdminSession(req);
  if (!session) {
    return res.status(401).json({ error: 'Sesi admin tidak valid atau sudah kedaluwarsa.' });
  }
  req.adminSession = session;
  next();
}

// ================= MULTER UPLOAD FOTO =================
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeName = `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
    cb(null, safeName);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowed.includes(ext)) {
      return cb(new Error('Format file harus JPG, JPEG, PNG, WEBP, atau GIF.'));
    }
    cb(null, true);
  }
});

// ================= MIDDLEWARE =================
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOAD_DIR));

// ================= ENDPOINT AUTENTIKASI =================
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Username dan password wajib diisi.' });
  }

  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username).trim());
  if (!user || !verifyPassword(String(password), user.salt, user.password_hash)) {
    return res.status(401).json({ error: 'Username atau password salah.' });
  }

  if (user.role === 'admin') {
    const token = createAdminSession(user.id, user.username);
    return res.json({ role: 'admin', username: user.username, token });
  }

  return res.json({ role: 'user', username: user.username });
});

app.post('/api/logout', (req, res) => {
  const session = getValidAdminSession(req);
  if (session) {
    adminSessions.delete(session.token);
  }
  res.json({ message: 'Logout berhasil.' });
});

app.put('/api/admin/credentials', requireAdmin, (req, res) => {
  const { currentPassword, newUsername, newPassword } = req.body || {};
  if (!currentPassword) {
    return res.status(400).json({ error: 'Password admin saat ini wajib diisi.' });
  }

  const adminUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.adminSession.userId);
  if (!adminUser || !verifyPassword(String(currentPassword), adminUser.salt, adminUser.password_hash)) {
    return res.status(401).json({ error: 'Password admin saat ini salah.' });
  }

  const finalUsername = (newUsername && String(newUsername).trim()) || adminUser.username;
  if (finalUsername.length < 3) {
    return res.status(400).json({ error: 'Username minimal 3 karakter.' });
  }

  let finalSalt = adminUser.salt;
  let finalHash = adminUser.password_hash;

  if (newPassword && String(newPassword).length > 0) {
    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'Password baru minimal 6 karakter.' });
    }
    const hashed = hashPassword(String(newPassword));
    finalSalt = hashed.salt;
    finalHash = hashed.hash;
  }

  try {
    db.prepare('UPDATE users SET username = ?, password_hash = ?, salt = ? WHERE id = ?').run(
      finalUsername,
      finalHash,
      finalSalt,
      adminUser.id
    );
    req.adminSession.username = finalUsername;
    res.json({ username: finalUsername, message: 'Kredensial admin berhasil diperbarui.' });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'Username tersebut sudah digunakan.' });
    }
    res.status(500).json({ error: 'Gagal memperbarui kredensial admin.' });
  }
});

// ================= ENDPOINT TAG & FOTO =================
app.get('/api/tags', (_req, res, next) => {
  try {
    const tags = db.prepare(`
      SELECT
        id,
        name,
        category,
        color,
        description,
        lat,
        lon,
        zoom,
        min_zoom,
        marker_style,
        COALESCE(created_at, '') AS created_at
      FROM tags
      ORDER BY id DESC
    `).all();

    // ORDER BY id ASC agar foto pertama yang di-upload selalu berada di indeks 0
    const photosStmt = db.prepare(`
      SELECT
        id,
        tag_id,
        image_url,
        caption,
        COALESCE(created_at, '') AS created_at
      FROM tag_photos
      WHERE tag_id = ?
      ORDER BY id ASC
    `);

    const result = tags.map(tag => ({
      ...tag,
      marker_style: tag.marker_style === 'photo' ? 'photo' : 'pin',
      photos: photosStmt.all(tag.id)
    }));

    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/tags', requireAdmin, upload.array('photos', 15), (req, res, next) => {
  try {
    const { name, category, color, description, lat, lon, zoom, min_zoom, marker_style } = req.body;
    if (!name || lat === undefined || lon === undefined) {
      return res.status(400).json({ error: 'Nama lokasi dan koordinat wajib diisi.' });
    }

    const latNum = parseFloat(lat);
    const lonNum = parseFloat(lon);
    if (!Number.isFinite(latNum) || !Number.isFinite(lonNum)) {
      return res.status(400).json({ error: 'Koordinat tidak valid.' });
    }

    const styleValue = marker_style === 'photo' ? 'photo' : 'pin';
    const nowIso = new Date().toISOString();

    const insertTag = db.prepare(`
      INSERT INTO tags (name, category, color, description, lat, lon, zoom, min_zoom, marker_style, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const info = insertTag.run(
      String(name).trim(),
      category || 'pulau',
      color || '#0d9488',
      description || '',
      latNum,
      lonNum,
      parseFloat(zoom) || 12.5,
      parseFloat(min_zoom) || 0,
      styleValue,
      nowIso
    );

    const tagId = info.lastInsertRowid;
    const insertPhoto = db.prepare(
      'INSERT INTO tag_photos (tag_id, image_url, caption, created_at) VALUES (?, ?, ?, ?)'
    );

    let captions = [];
    if (req.body.captions) {
      try {
        const parsed = JSON.parse(req.body.captions);
        if (Array.isArray(parsed)) captions = parsed;
      } catch (_) {
        captions = [];
      }
    }

    (req.files || []).forEach((file, idx) => {
      insertPhoto.run(tagId, `/uploads/${file.filename}`, captions[idx] || '', nowIso);
    });

    res.json({ id: tagId, marker_style: styleValue, message: 'Tag berhasil disimpan ke database.' });
  } catch (err) {
    next(err);
  }
});

app.patch('/api/tags/:id/style', requireAdmin, (req, res, next) => {
  try {
    const tagId = Number(req.params.id);
    const styleValue = req.body?.marker_style === 'photo' ? 'photo' : 'pin';

    const existing = db.prepare('SELECT id FROM tags WHERE id = ?').get(tagId);
    if (!existing) {
      return res.status(404).json({ error: 'Tag tidak ditemukan.' });
    }

    db.prepare('UPDATE tags SET marker_style = ? WHERE id = ?').run(styleValue, tagId);
    res.json({ id: tagId, marker_style: styleValue, message: 'Gaya marker berhasil diperbarui.' });
  } catch (err) {
    next(err);
  }
});

app.post('/api/tags/:id/photos', requireAdmin, upload.array('photos', 15), (req, res, next) => {
  try {
    const tagId = Number(req.params.id);
    const existing = db.prepare('SELECT id FROM tags WHERE id = ?').get(tagId);
    if (!existing) {
      return res.status(404).json({ error: 'Tag tidak ditemukan.' });
    }

    const caption = (req.body.caption || '').trim();
    const nowIso = new Date().toISOString();
    const insertPhoto = db.prepare(
      'INSERT INTO tag_photos (tag_id, image_url, caption, created_at) VALUES (?, ?, ?, ?)'
    );

    (req.files || []).forEach(file => {
      insertPhoto.run(tagId, `/uploads/${file.filename}`, caption, nowIso);
    });

    res.json({ message: 'Foto tambahan berhasil diunggah.' });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/tags/:id', requireAdmin, (req, res, next) => {
  try {
    const tagId = Number(req.params.id);
    const photos = db.prepare('SELECT image_url FROM tag_photos WHERE tag_id = ?').all(tagId);

    photos.forEach(p => {
      const filePath = path.join(UPLOAD_DIR, path.basename(p.image_url));
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    });

    db.prepare('DELETE FROM tags WHERE id = ?').run(tagId);
    res.json({ message: 'Tag dan seluruh foto berhasil dihapus.' });
  } catch (err) {
    next(err);
  }
});

// ================= ERROR HANDLER =================
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.message });
  }
  if (err && err.code && String(err.code).startsWith('SQLITE')) {
    console.error(err);
    return res.status(500).json({ error: 'Terjadi kesalahan pada database.' });
  }
  if (err && err.message && !err.code) {
    return res.status(400).json({ error: err.message });
  }
  console.error(err);
  res.status(500).json({ error: 'Terjadi kesalahan pada server.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server berjalan di http://0.0.0.0:${PORT}`);
});