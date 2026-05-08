import express from 'express';
import multer from 'multer';
import sharp from 'sharp';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const COOKIE_SECRET = process.env.COOKIE_SECRET || 'dev-secret-change-me';

const DATA_DIR = path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const WATERMARKED_DIR = path.join(DATA_DIR, 'watermarked');
const DB_FILE = path.join(DATA_DIR, 'db.json');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(WATERMARKED_DIR, { recursive: true });

const app = express();
app.set('trust proxy', true);
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.text({ type: 'text/plain' }));
app.use('/public', express.static(path.join(__dirname, 'public')));

function uid(bytes = 12) {
  return crypto.randomBytes(bytes).toString('hex');
}

function hmac(value) {
  return crypto.createHmac('sha256', COOKIE_SECRET).update(value).digest('hex');
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  return Object.fromEntries(
    raw.split(';').filter(Boolean).map((item) => {
      const [key, ...parts] = item.trim().split('=');
      return [decodeURIComponent(key), decodeURIComponent(parts.join('='))];
    })
  );
}

function isAuthed(req) {
  const cookies = parseCookies(req);
  return cookies.gallery_admin === hmac(ADMIN_PASSWORD);
}

function requireAuth(req, res, next) {
  if (!isAuthed(req)) return res.redirect('/admin/login');
  next();
}

function escapeHtml(str = '') {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}


function wantsJson(req) {
  return req.get('accept')?.includes('application/json') || req.get('x-requested-with') === 'fetch';
}

function escapeXml(str = '') {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function makeDefaultDB() {
  const defaultGroupId = uid(6);
  return {
    settings: {
      globalWatermark: '© 我的图库',
      shareId: uid(8),
      publicMaxSize: 800,
      jpegQuality: 58,
      watermarkStyle: 'emboss',
      watermarkTileSize: 220,
      watermarkOpacity: 32,
      publicBackgroundEnabled: true,
      publicBackgroundMaxSize: 1400,
      publicBackgroundDim: 70
    },
    groups: [
      { id: defaultGroupId, name: '默认分组', createdAt: new Date().toISOString() }
    ],
    clients: [],
    accessLogs: [],
    images: []
  };
}

function loadDB() {
  if (!fs.existsSync(DB_FILE)) {
    const initial = makeDefaultDB();
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
    return normalizeDB(initial);
  }
  return normalizeDB(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
}

function saveDB(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

function normalizeDB(db) {
  db.settings ||= {};
  db.settings.globalWatermark ||= '© 我的图库';
  db.settings.shareId ||= uid(8);
  db.settings.publicMaxSize = Number(db.settings.publicMaxSize || 800);
  db.settings.jpegQuality = Number(db.settings.jpegQuality || 58);
  db.settings.watermarkStyle ||= 'emboss';
  db.settings.watermarkTileSize = Number(db.settings.watermarkTileSize || 220);
  db.settings.watermarkOpacity = Number(db.settings.watermarkOpacity || 32);
  db.settings.publicBackgroundEnabled = db.settings.publicBackgroundEnabled !== false;
  db.settings.publicBackgroundMaxSize = Number(db.settings.publicBackgroundMaxSize || 1400);
  db.settings.publicBackgroundDim = Number(db.settings.publicBackgroundDim || 70);
  db.images ||= [];
  db.groups ||= [];
  db.clients ||= [];
  db.accessLogs ||= [];

  if (!db.groups.length) {
    db.groups.push({ id: uid(6), name: '默认分组', createdAt: new Date().toISOString() });
  }

  const existingIds = new Set(db.groups.map((g) => g.id));
  const fallbackGroupId = db.groups[0].id;
  for (const img of db.images) {
    if (!img.groupId || !existingIds.has(img.groupId)) img.groupId = fallbackGroupId;
  }

  const withoutSeq = db.images.filter((img) => !Number(img.uploadSeq));
  if (withoutSeq.length) {
    const maxSeq = db.images.reduce((max, img) => Math.max(max, Number(img.uploadSeq || 0)), 0);
    sortImagesByUpload(withoutSeq).forEach((img, index) => {
      img.uploadSeq = maxSeq + index + 1;
    });
  }
  return db;
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function getOrCreateGroup(db, rawName) {
  const name = String(rawName || '').trim();
  if (!name) return db.groups[0].id;
  const existed = db.groups.find((g) => g.name === name);
  if (existed) return existed.id;
  const group = { id: uid(6), name, createdAt: new Date().toISOString() };
  db.groups.push(group);
  return group.id;
}

function groupName(db, groupId) {
  return db.groups.find((g) => g.id === groupId)?.name || '未分组';
}

function validGroupId(db, groupId) {
  return db.groups.some((g) => g.id === groupId) ? groupId : db.groups[0].id;
}

function imageTimeValue(img) {
  const value = Date.parse(img.createdAt || '');
  return Number.isFinite(value) ? value : 0;
}

function sortImagesByUpload(images) {
  return [...images].sort((a, b) => {
    const seqA = Number(a.uploadSeq || 0);
    const seqB = Number(b.uploadSeq || 0);
    if (seqA && seqB && seqA !== seqB) return seqA - seqB;
    if (seqA && !seqB) return -1;
    if (!seqA && seqB) return 1;
    const timeA = imageTimeValue(a);
    const timeB = imageTimeValue(b);
    if (timeA !== timeB) return timeA - timeB;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

function nextUploadSeq(db) {
  return db.images.reduce((max, img) => Math.max(max, Number(img.uploadSeq || 0)), 0) + 1;
}

function publicImageNameByGroup(db, img) {
  const groupImages = sortImagesByUpload(db.images.filter((item) => item.groupId === img.groupId));
  const index = groupImages.findIndex((item) => item.id === img.id);
  return String(index >= 0 ? index + 1 : 1);
}

function safeFileName(name) {
  return String(name || 'image').replace(/[^0-9A-Za-z._-]+/g, '_') || 'image';
}


function clientByToken(db, token) {
  return db.clients.find((client) => client.token === token);
}

function clientById(db, id) {
  return db.clients.find((client) => client.id === id);
}

function actionLabel(action) {
  const labels = {
    download: '下载图片'
  };
  return labels[action] || action || '下载记录';
}

function detectClientInfo(req) {
  const ua = String(req.get('user-agent') || '');
  const lower = ua.toLowerCase();
  const isWeChat = lower.includes('micromessenger');
  const device = lower.includes('iphone') || lower.includes('ipad')
    ? 'iPhone/iPad'
    : lower.includes('android')
      ? 'Android'
      : lower.includes('windows')
        ? 'Windows'
        : lower.includes('mac os')
          ? 'Mac'
          : '未知设备';
  const browser = isWeChat
    ? '微信内置浏览器'
    : lower.includes('edg/')
      ? 'Edge'
      : lower.includes('chrome/')
        ? 'Chrome'
        : lower.includes('safari/')
          ? 'Safari'
          : '未知浏览器';
  return { ua, isWeChat, device, browser };
}

function logClientEvent(db, req, { client, action, imageId = '', groupId = '', note = '' }) {
  if (!client) return;
  const info = detectClientInfo(req);
  db.accessLogs ||= [];
  db.accessLogs.unshift({
    id: uid(8),
    clientId: client.id,
    clientNameSnapshot: client.name,
    action,
    imageId,
    groupId,
    note,
    ip: req.ip || req.socket?.remoteAddress || '',
    userAgent: info.ua,
    isWeChat: info.isWeChat,
    device: info.device,
    browser: info.browser,
    referer: String(req.get('referer') || ''),
    createdAt: new Date().toISOString()
  });
  db.accessLogs = db.accessLogs.slice(0, 3000);
}

function parseBeaconBody(body) {
  if (!body) return {};
  if (typeof body === 'object') return body;
  try { return JSON.parse(String(body)); } catch (_err) { return {}; }
}

function clientTrackingScript(_client) {
  return '';
}

function isDocumentRequest(req) {
  const dest = String(req.get('sec-fetch-dest') || '').toLowerCase();
  if (dest === 'document') return true;
  const mode = String(req.get('sec-fetch-mode') || '').toLowerCase();
  if (mode === 'navigate') return true;
  const accept = String(req.get('accept') || '').toLowerCase();
  return accept.includes('text/html') && !accept.includes('image/');
}


function safeFolderName(name) {
  return String(name || '未分组')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || '未分组';
}

function ensureEmptyDir(dir) {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function localWatermarkedPath(db, img) {
  const folder = safeFolderName(groupName(db, img.groupId));
  const publicName = publicImageNameByGroup(db, img);
  const groupDir = path.join(WATERMARKED_DIR, folder);
  return {
    groupDir,
    filePath: path.join(groupDir, `${safeFileName(publicName)}.jpg`)
  };
}

async function buildWatermarkedImageBuffer(db, img) {
  const inputPath = path.join(UPLOAD_DIR, img.filename);
  const text = img.watermark || db.settings.globalWatermark || '© 我的图库';
  const maxSize = clampInt(db.settings.publicMaxSize, 300, 1600, 800);
  const quality = clampInt(db.settings.jpegQuality, 25, 90, 58);

  const { data: previewBuffer, info } = await sharp(inputPath)
    .rotate()
    .resize({ width: maxSize, height: maxSize, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });

  const width = info.width || maxSize;
  const height = info.height || maxSize;

  const svg = db.settings.watermarkStyle === 'text'
    ? makeTextWatermarkSvg({ width, height, text, opacity: db.settings.watermarkOpacity })
    : makeEmbossWatermarkSvg({
        width,
        height,
        text,
        tileSize: db.settings.watermarkTileSize,
        opacity: db.settings.watermarkOpacity
      });

  return sharp(previewBuffer)
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .jpeg({ quality, mozjpeg: true })
    .toBuffer();
}

async function buildPublicBackgroundBuffer(db, img) {
  const inputPath = path.join(UPLOAD_DIR, img.filename);
  const maxSize = clampInt(db.settings.publicBackgroundMaxSize, 500, 2200, 1400);
  return sharp(inputPath)
    .rotate()
    .resize({ width: maxSize, height: maxSize, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 64, mozjpeg: true })
    .toBuffer();
}

function pickRandomBackgroundImage(db, selectedGroupId = '') {
  let pool = [];
  if (selectedGroupId) {
    pool = db.images.filter((img) => img.groupId === selectedGroupId);
  }
  if (!pool.length) pool = db.images;
  pool = pool.filter((img) => fs.existsSync(path.join(UPLOAD_DIR, img.filename)));
  if (!pool.length) return null;
  return pool[Math.floor(Math.random() * pool.length)];
}

async function saveLocalWatermarkedImage(db, img) {
  const inputPath = path.join(UPLOAD_DIR, img.filename);
  if (!fs.existsSync(inputPath)) return null;
  const { groupDir, filePath } = localWatermarkedPath(db, img);
  fs.mkdirSync(groupDir, { recursive: true });
  const output = await buildWatermarkedImageBuffer(db, img);
  await sharp(output).toFile(filePath);
  return filePath;
}

async function regenerateAllLocalWatermarked(db) {
  ensureEmptyDir(WATERMARKED_DIR);
  let count = 0;
  for (const group of db.groups) {
    const images = sortImagesByUpload(db.images.filter((img) => img.groupId === group.id));
    for (const img of images) {
      const saved = await saveLocalWatermarkedImage(db, img);
      if (saved) count += 1;
    }
  }
  return count;
}

function layout(title, body, extra = '') {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="/public/styles.css" />
  ${extra}
</head>
<body>
  ${body}
</body>
</html>`;
}

function makeTextWatermarkSvg({ width, height, text, opacity = 42 }) {
  const fontSize = Math.max(20, Math.round(width / 14));
  const stepX = Math.max(180, Math.round(width / 2.4));
  const stepY = Math.max(120, Math.round(height / 3.4));
  const a = Math.max(8, Math.min(80, opacity)) / 100;
  const escaped = escapeXml(text);
  const texts = [];
  for (let y = -stepY; y < height + stepY; y += stepY) {
    for (let x = -stepX; x < width + stepX; x += stepX) {
      texts.push(`<text x="${x}" y="${y}" transform="rotate(-28 ${x} ${y})">${escaped}</text>`);
    }
  }
  return `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <style>
        text { font-family: Arial, 'Microsoft YaHei', sans-serif; font-size: ${fontSize}px; font-weight: 800; fill: rgba(255,255,255,${a}); stroke: rgba(0,0,0,${Math.min(0.55, a)}); stroke-width: 1.2px; }
      </style>
      ${texts.join('\n')}
      <text x="${Math.round(width - 18)}" y="${Math.round(height - 18)}" text-anchor="end" style="font-size:${Math.round(fontSize * 0.72)}px;fill:rgba(255,255,255,${Math.min(0.8, a + 0.25)});stroke:rgba(0,0,0,0.45);stroke-width:1px">${escaped}</text>
    </svg>`;
}

function makeEmbossWatermarkSvg({ width, height, text, tileSize = 220, opacity = 32 }) {
  const escaped = escapeXml(text || '水');
  const shortText = escapeXml(String(text || '水').slice(0, 2));
  const tile = Math.max(120, Math.min(420, Number(tileSize) || 220));
  const stepX = Math.round(tile * 0.95);
  const stepY = Math.round(tile * 0.78);
  const base = Math.max(8, Math.min(75, Number(opacity) || 32)) / 100;
  const pathA = 'M-84,-32 C-38,-92 58,-92 88,-24 C110,28 62,74 8,62 C-48,50 -76,20 -52,-18 C-34,-48 16,-42 16,-10 C16,18 -20,18 -20,-4 C-20,-40 42,-46 54,-10';
  const pathB = 'M-96,50 C-34,12 20,28 58,76 C88,114 156,76 122,12';
  const marks = [];
  let row = 0;
  for (let y = -stepY; y < height + stepY; y += stepY) {
    const offset = row % 2 ? stepX / 2 : 0;
    for (let x = -stepX; x < width + stepX; x += stepX) {
      const cx = Math.round(x + offset);
      const cy = Math.round(y);
      marks.push(`
        <g transform="translate(${cx},${cy}) rotate(-18) scale(${(tile / 220).toFixed(3)})" opacity="${base.toFixed(2)}">
          <path d="${pathA}" fill="none" stroke="rgba(255,255,255,0.72)" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" transform="translate(-2,-2)"/>
          <path d="${pathA}" fill="none" stroke="rgba(0,0,0,0.34)" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" transform="translate(2,2)"/>
          <path d="${pathA}" fill="none" stroke="rgba(130,130,130,0.62)" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="${pathB}" fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" transform="translate(-1.6,-1.6)"/>
          <path d="${pathB}" fill="none" stroke="rgba(0,0,0,0.24)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" transform="translate(1.6,1.6)"/>
          <path d="${pathB}" fill="none" stroke="rgba(145,145,145,0.54)" stroke-width="1" stroke-linecap="round" stroke-linejoin="round"/>
          <rect x="-18" y="-18" width="36" height="36" rx="7" fill="rgba(255,255,255,0.18)" stroke="rgba(255,255,255,0.58)" stroke-width="1.4" transform="translate(-1.2,-1.2)"/>
          <rect x="-18" y="-18" width="36" height="36" rx="7" fill="none" stroke="rgba(0,0,0,0.28)" stroke-width="1.4" transform="translate(1.4,1.4)"/>
          <text x="0" y="8" text-anchor="middle" font-family="Arial, 'Microsoft YaHei', sans-serif" font-size="24" font-weight="900" fill="rgba(255,255,255,0.42)" stroke="rgba(0,0,0,0.28)" stroke-width="0.7">${shortText}</text>
        </g>`);
    }
    row += 1;
  }
  return `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <rect width="100%" height="100%" fill="none"/>
      ${marks.join('\n')}
      <g opacity="${Math.min(0.72, base + 0.18).toFixed(2)}">
        <text x="${Math.round(width - 22)}" y="${Math.round(height - 24)}" text-anchor="end" font-family="Arial, 'Microsoft YaHei', sans-serif" font-size="${Math.max(18, Math.round(width / 28))}" font-weight="900" fill="rgba(255,255,255,0.45)" stroke="rgba(0,0,0,0.36)" stroke-width="1.2">${escaped}</text>
        <text x="${Math.round(width - 24)}" y="${Math.round(height - 26)}" text-anchor="end" font-family="Arial, 'Microsoft YaHei', sans-serif" font-size="${Math.max(18, Math.round(width / 28))}" font-weight="900" fill="rgba(255,255,255,0.26)">${escaped}</text>
      </g>
    </svg>`;
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
    cb(null, `${Date.now()}-${uid(6)}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype);
    cb(ok ? null : new Error('只允许上传 JPG、PNG、WEBP 图片'), ok);
  }
});

app.get('/', (_req, res) => res.redirect('/admin'));

app.get('/admin/login', (_req, res) => {
  res.send(layout('登录', `
    <main class="login-card">
      <h1>图库后台登录</h1>
      <form method="post" action="/admin/login" class="stack">
        <input type="password" name="password" placeholder="管理员密码" required />
        <button type="submit">登录</button>
      </form>
      <p class="muted">默认密码是 <code>admin123</code>，上线前请设置 <code>ADMIN_PASSWORD</code>。</p>
    </main>
  `));
});

app.post('/admin/login', (req, res) => {
  if (req.body.password !== ADMIN_PASSWORD) {
    return res.status(401).send(layout('登录失败', `<main class="login-card"><h1>密码错误</h1><a href="/admin/login">重新登录</a></main>`));
  }
  res.setHeader('Set-Cookie', `gallery_admin=${encodeURIComponent(hmac(ADMIN_PASSWORD))}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 7}`);
  res.redirect('/admin');
});

app.post('/admin/logout', (_req, res) => {
  res.setHeader('Set-Cookie', 'gallery_admin=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
  res.redirect('/admin/login');
});

app.get('/admin', requireAuth, (req, res) => {
  const db = loadDB();
  saveDB(db);
  const origin = `${req.protocol}://${req.get('host')}`;
  const shareUrl = `${origin}/g/${db.settings.shareId}`;
  const groupOptions = db.groups.map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`).join('');
  const groupCards = db.groups.map((g) => {
    const count = db.images.filter((img) => img.groupId === g.id).length;
    return `
      <div class="group-row group-drop-target" data-drop-group-id="${escapeHtml(g.id)}" data-drop-group-name="${escapeHtml(g.name)}" title="把选中的图片拖到这里即可换组">
        <div>
          <strong>${escapeHtml(g.name)}</strong>
          <span class="badge">${count} 张</span>
          <span class="drop-hint">拖到这里换组</span>
          <a class="small-link" href="/g/${db.settings.shareId}/group/${g.id}" target="_blank">预览这个分组</a>
        </div>
        <form method="post" action="/admin/group/${g.id}/rename" class="inline-form tight preserve-scroll-form">
          <input name="name" value="${escapeHtml(g.name)}" placeholder="分组名称" />
          <button>改名</button>
        </form>
        <form method="post" action="/admin/group/${g.id}/delete" class="preserve-scroll-form" data-confirm="删除分组不会删除图片，会把图片移到默认分组，继续吗？">
          <button class="danger small-button">删除分组</button>
        </form>
      </div>`;
  }).join('');

  const clientRows = (db.clients || []).map((client) => {
    const link = `${origin}/c/${client.token}`;
    const total = (db.accessLogs || []).filter((log) => log.clientId === client.id && log.action === 'download').length;
    const last = (db.accessLogs || []).find((log) => log.clientId === client.id && log.action === 'download');
    return `
      <div class="client-row" data-client-id="${escapeHtml(client.id)}">
        <div class="client-main">
          <strong>${escapeHtml(client.name)}</strong>
          <span class="badge">${total} 条记录</span>
          <div class="tracking-link"><a class="client-link" data-client-link href="${link}" target="_blank">${link}</a></div>
          <div class="muted small-note">发给微信好友时，把 localhost 换成当前 ngrok 域名；如果你在 ngrok 地址打开后台，这里会自动显示 ngrok 域名。</div>
          ${last ? `<div class="muted small-note">最近下载：${escapeHtml(new Date(last.createdAt).toLocaleString('zh-CN'))} · ${escapeHtml(actionLabel(last.action))}</div>` : ''}
        </div>
        <div class="client-actions">
          <form method="post" action="/admin/client/${client.id}/rename" class="inline-form tight preserve-scroll-form">
            <input name="name" value="${escapeHtml(client.name)}" />
            <button>改名</button>
          </form>
          <form method="post" action="/admin/client/${client.id}/reset" class="client-reset-form" data-client-id="${escapeHtml(client.id)}" data-confirm="重置后这个客户旧链接会失效，继续吗？">
            <button class="secondary small-button">重置客户链接</button>
          </form>
          <form method="post" action="/admin/client/${client.id}/delete" class="preserve-scroll-form" data-confirm="删除客户会保留历史记录，但客户链接会失效，继续吗？">
            <button class="danger small-button">删除客户</button>
          </form>
        </div>
      </div>`;
  }).join('') || '<p class="muted">暂无客户链接。先创建一个客户名称。</p>';

  const recentLogs = (db.accessLogs || []).filter((log) => log.action === 'download').slice(0, 200).map((log) => {
    const client = clientById(db, log.clientId);
    const img = db.images.find((item) => item.id === log.imageId);
    const group = db.groups.find((item) => item.id === log.groupId) || (img ? db.groups.find((item) => item.id === img.groupId) : null);
    const imgName = img ? publicImageNameByGroup(db, img) : '-';
    return `<tr>
      <td>${escapeHtml(new Date(log.createdAt).toLocaleString('zh-CN'))}</td>
      <td>${escapeHtml(client?.name || log.clientNameSnapshot || '已删除客户')}</td>
      <td>${escapeHtml(actionLabel(log.action))}</td>
      <td>${escapeHtml(group?.name || '-')}</td>
      <td>${escapeHtml(imgName)}</td>
      <td>${escapeHtml(log.browser || '')}</td>
      <td>${escapeHtml(log.device || '')}</td>
      <td>${log.isWeChat ? '是' : '否'}</td>
      <td title="${escapeHtml(log.userAgent || '')}">${escapeHtml(log.ip || '')}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="9" class="muted">暂无下载记录。</td></tr>';


  let imageIndex = 0;
  const imageSections = db.groups.map((group) => {
    const images = sortImagesByUpload(db.images.filter((img) => img.groupId === group.id));
    if (!images.length) return '';
    const cards = images.map((img, publicIndex) => {
      const displayName = img.title || img.originalName;
      const currentIndex = imageIndex++;
      return `
        <article class="explorer-card draggable-image" draggable="true" data-image-id="${escapeHtml(img.id)}" data-group-id="${escapeHtml(group.id)}" data-index="${currentIndex}" data-name="${escapeHtml(displayName)} ${escapeHtml(img.originalName)} ${escapeHtml(group.name)}">
          <label class="select-image-label" title="点击图片也可以选择">
            <input type="checkbox" class="select-image" value="${escapeHtml(img.id)}" />
            <span>选择</span>
          </label>
          <div class="thumb-wrap" title="单击选择，Ctrl/Shift 可多选，拖到分组可换组">
            <img src="/g/${db.settings.shareId}/image/${img.id}" alt="${escapeHtml(displayName)}" loading="lazy" />
          </div>
          <div class="file-name" title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</div>
          <div class="file-meta">${escapeHtml(group.name)} · 访客显示名称：${publicIndex + 1}</div>
          <details class="card-edit">
            <summary>编辑信息</summary>
            <form method="post" action="/admin/image/${img.id}/update" class="stack image-edit-form preserve-scroll-form">
              <input name="title" value="${escapeHtml(img.title || '')}" placeholder="图片标题，留空显示原文件名" />
              <select name="groupId">${db.groups.map((g) => `<option value="${escapeHtml(g.id)}" ${g.id === img.groupId ? 'selected' : ''}>${escapeHtml(g.name)}</option>`).join('')}</select>
              <input name="watermark" value="${escapeHtml(img.watermark || '')}" placeholder="为空则使用全局水印" />
              <button>保存</button>
            </form>
            <form method="post" action="/admin/image/${img.id}/delete" class="delete-image-form">
              <button class="danger small-button">删除图片</button>
            </form>
          </details>
        </article>`;
    }).join('');
    return `<section class="explorer-group group-drop-target" data-drop-group-id="${escapeHtml(group.id)}" data-drop-group-name="${escapeHtml(group.name)}">
      <div class="explorer-group-head">
        <h3>${escapeHtml(group.name)} <span class="badge">${images.length} 张</span></h3>
        <span class="drop-hint">可拖到本分组区域</span>
      </div>
      <div class="explorer-grid">${cards}</div>
    </section>`;
  }).join('');

  res.send(layout('图库后台', `
    <header class="topbar">
      <div>
        <h1>水印图库后台</h1>
        <p>公开浏览链接：<a id="shareUrlLink" href="${shareUrl}" target="_blank">${shareUrl}</a></p>
      </div>
      <form method="post" action="/admin/logout"><button>退出</button></form>
    </header>

    <main class="admin-grid">
      <section class="panel">
        <h2>批量上传图片</h2>
        <form method="post" action="/admin/upload" enctype="multipart/form-data" class="stack">
          <input type="file" name="images" accept="image/jpeg,image/png,image/webp" multiple required />
          <label>上传到已有分组</label>
          <select name="groupId">${groupOptions}</select>
          <input type="text" name="newGroupName" placeholder="或新建分组名称，例如：客户A、山水系列、马图合集" />
          <input type="text" name="title" placeholder="批量标题前缀（可选，例如：客户A-作品）" />
          <input type="text" name="watermark" placeholder="这批图片的自定义水印（可选）" />
          <button type="submit">批量上传到分组</button>
          <p class="muted small-note">选择已有分组，或填写新分组名称。访客公开页面会按分组展示，仍然只能看低像素带水印图。</p>
        </form>
      </section>

      <section class="panel">
        <h2>分组命名管理</h2>
        <form method="post" action="/admin/group/create" class="inline-form">
          <input name="name" placeholder="新分组名称" required />
          <button>新建分组</button>
        </form>
        <div class="group-list">${groupCards}</div>
      </section>

      <section class="panel wide-panel">
        <h2>客户专属链接与下载记录</h2>
        <form method="post" action="/admin/client/create" class="inline-form">
          <input name="name" placeholder="客户/微信好友备注名，例如：张三、客户A" required />
          <button>生成客户专属链接</button>
        </form>
        <p class="muted small-note">普通网页无法自动识别真实微信好友身份；这里通过“每个客户一个专属链接”来追踪。新版只记录客户点击“下载预览图”按钮的图片，不记录打开页面和普通浏览。</p>
        <div class="client-list">${clientRows}</div>
        <div class="log-head">
          <h3>最近下载记录</h3>
          <form method="post" action="/admin/logs/clear" onsubmit="return confirm('确定清空所有下载记录吗？')">
            <button class="danger small-button">清空下载记录</button>
          </form>
        </div>
        <div class="log-table-wrap">
          <table class="log-table">
            <thead>
              <tr><th>时间</th><th>客户</th><th>动作</th><th>分组</th><th>图片编号</th><th>浏览器</th><th>设备</th><th>微信</th><th>IP</th></tr>
            </thead>
            <tbody>${recentLogs}</tbody>
          </table>
        </div>
        <p class="muted small-note">这里只记录客户点击“下载预览图”按钮产生的下载请求；微信长按保存、截图、录屏不能被网页 100% 准确识别。</p>
      </section>

      <section class="panel">
        <h2>全局水印</h2>
        <form method="post" action="/admin/settings" class="stack">
          <label>全局水印文字</label>
          <input type="text" name="globalWatermark" value="${escapeHtml(db.settings.globalWatermark)}" />
          <label>公开预览最大边长 px，越小越模糊，建议 600-900</label>
          <input type="number" name="publicMaxSize" min="300" max="1600" value="${escapeHtml(db.settings.publicMaxSize)}" />
          <label>公开预览 JPEG 质量，越小压缩越明显，建议 45-65</label>
          <input type="number" name="jpegQuality" min="25" max="90" value="${escapeHtml(db.settings.jpegQuality)}" />
          <label>水印样式</label>
          <select name="watermarkStyle">
            <option value="emboss" ${db.settings.watermarkStyle === 'emboss' ? 'selected' : ''}>浮雕纹理水印，推荐</option>
            <option value="text" ${db.settings.watermarkStyle === 'text' ? 'selected' : ''}>普通文字水印</option>
          </select>
          <label>浮雕水印密度/间距 px，越小越密，建议 170-260</label>
          <input type="number" name="watermarkTileSize" min="120" max="420" value="${escapeHtml(db.settings.watermarkTileSize)}" />
          <label>水印强度 8-75，建议 24-38</label>
          <input type="number" name="watermarkOpacity" min="8" max="75" value="${escapeHtml(db.settings.watermarkOpacity)}" />
          <label class="checkbox-line">
            <input type="checkbox" name="publicBackgroundEnabled" value="1" ${db.settings.publicBackgroundEnabled ? 'checked' : ''} />
            访客页面启用随机无水印背景图
          </label>
          <label>背景图最大边长 px，建议 1000-1600</label>
          <input type="number" name="publicBackgroundMaxSize" min="500" max="2200" value="${escapeHtml(db.settings.publicBackgroundMaxSize)}" />
          <label>背景遮罩强度 0-90，越大越暗，建议 60-78</label>
          <input type="number" name="publicBackgroundDim" min="0" max="90" value="${escapeHtml(db.settings.publicBackgroundDim)}" />
          <button type="submit">保存设置</button>
        </form>
        <form method="post" action="/admin/share/reset" class="share-reset-form" data-confirm="重置后旧分享链接会失效，继续吗？">
          <button class="secondary">重置分享链接</button>
        </form>
      </section>

      <section class="panel">
        <h2>本地带水印预览文件</h2>
        <p class="muted small-note">点击下面按钮后，会把当前公开页看到的低像素带水印图片保存到本地文件夹，按分组自动建文件夹，文件名为 1.jpg、2.jpg、3.jpg……</p>
        <p class="muted small-note">保存位置：<code>D:\\图库网页\\data\\watermarked</code></p>
        <form method="post" action="/admin/watermarked/generate" class="local-watermark-form" data-confirm="将重新生成本地带水印预览文件，继续吗？">
          <button type="submit">生成/刷新本地带水印图片</button>
        </form>
      </section>
    </main>

    <section class="image-list">
      <div class="list-head explorer-head">
        <div>
          <h2>已上传图片</h2>
          <p class="muted small-note">像电脑文件夹一样浏览：拖动滑块调缩略图大小，单击图片选择，Shift 连选，Ctrl 多选，拖到分组即可换组。</p>
        </div>
        <div class="batch-toolbar explorer-toolbar">
          <input id="imageSearch" class="search-input" type="search" placeholder="搜索图片名 / 分组" />
          <label class="size-control">缩略图大小
            <input id="thumbSizeRange" type="range" min="92" max="240" step="8" value="148" />
          </label>
          <span id="selectedCount" class="selected-count">已选 0 张</span>
          <button type="button" class="secondary small-button" id="selectAllImages">全选</button>
          <button type="button" class="secondary small-button" id="clearSelectedImages">取消选择</button>
          <select id="batchTargetGroup">${groupOptions}</select>
          <button type="button" id="moveSelectedImages">移动选中图片</button>
        </div>
      </div>
      <div class="explorer-shell">
        ${imageSections || '<p class="muted">暂无图片。</p>'}
      </div>
    </section>
    <script src="/public/admin.js"></script>
  `));
});

app.post('/admin/settings', requireAuth, (req, res) => {
  const db = loadDB();
  db.settings.globalWatermark = String(req.body.globalWatermark || '').trim() || '© 我的图库';
  db.settings.publicMaxSize = clampInt(req.body.publicMaxSize, 300, 1600, 800);
  db.settings.jpegQuality = clampInt(req.body.jpegQuality, 25, 90, 58);
  db.settings.watermarkStyle = req.body.watermarkStyle === 'text' ? 'text' : 'emboss';
  db.settings.watermarkTileSize = clampInt(req.body.watermarkTileSize, 120, 420, 220);
  db.settings.watermarkOpacity = clampInt(req.body.watermarkOpacity, 8, 75, 32);
  db.settings.publicBackgroundEnabled = req.body.publicBackgroundEnabled === '1';
  db.settings.publicBackgroundMaxSize = clampInt(req.body.publicBackgroundMaxSize, 500, 2200, 1400);
  db.settings.publicBackgroundDim = clampInt(req.body.publicBackgroundDim, 0, 90, 70);
  saveDB(db);
  res.redirect('/admin');
});

app.post('/admin/share/reset', requireAuth, (req, res) => {
  const db = loadDB();
  db.settings.shareId = uid(8);
  saveDB(db);
  if (wantsJson(req)) {
    const origin = `${req.protocol}://${req.get('host')}`;
    return res.json({ ok: true, shareId: db.settings.shareId, shareUrl: `${origin}/g/${db.settings.shareId}` });
  }
  res.redirect('/admin');
});



app.post('/admin/client/create', requireAuth, (req, res) => {
  const db = loadDB();
  const name = String(req.body.name || '').trim();
  if (name) {
    db.clients ||= [];
    db.clients.push({ id: uid(6), name, token: uid(10), createdAt: new Date().toISOString() });
    saveDB(db);
  }
  res.redirect('/admin');
});

app.post('/admin/client/:id/rename', requireAuth, (req, res) => {
  const db = loadDB();
  const client = clientById(db, req.params.id);
  const name = String(req.body.name || '').trim();
  if (client && name) {
    client.name = name;
    saveDB(db);
  }
  res.redirect('/admin');
});

app.post('/admin/client/:id/reset', requireAuth, (req, res) => {
  const db = loadDB();
  const client = clientById(db, req.params.id);
  if (client) {
    client.token = uid(10);
    client.updatedAt = new Date().toISOString();
    saveDB(db);
  }
  if (wantsJson(req)) {
    const origin = `${req.protocol}://${req.get('host')}`;
    return res.json({ ok: Boolean(client), clientId: req.params.id, token: client?.token || '', link: client ? `${origin}/c/${client.token}` : '' });
  }
  res.redirect('/admin');
});

app.post('/admin/client/:id/delete', requireAuth, (req, res) => {
  const db = loadDB();
  db.clients = (db.clients || []).filter((client) => client.id !== req.params.id);
  saveDB(db);
  res.redirect('/admin');
});

app.post('/admin/logs/clear', requireAuth, (req, res) => {
  const db = loadDB();
  db.accessLogs = [];
  saveDB(db);
  if (wantsJson(req)) return res.json({ ok: true });
  res.redirect('/admin');
});

app.post('/admin/watermarked/generate', requireAuth, async (req, res, next) => {
  try {
    const db = loadDB();
    const count = await regenerateAllLocalWatermarked(db);
    if (wantsJson(req)) return res.json({ ok: true, count });
    res.send(layout('本地水印文件已生成', `
      <main class="login-card">
        <h1>本地带水印图片已生成</h1>
        <p>已生成 ${count} 张低像素带水印图片。</p>
        <p>请在电脑文件夹打开：<code>D:\\图库网页\\data\\watermarked</code></p>
        <a href="/admin">返回后台</a>
      </main>
    `));
  } catch (err) {
    next(err);
  }
});

app.post('/admin/group/create', requireAuth, (req, res) => {
  const db = loadDB();
  getOrCreateGroup(db, req.body.name);
  saveDB(db);
  res.redirect('/admin');
});

app.post('/admin/group/:id/rename', requireAuth, (req, res) => {
  const db = loadDB();
  const group = db.groups.find((g) => g.id === req.params.id);
  const name = String(req.body.name || '').trim();
  if (group && name) {
    group.name = name;
    saveDB(db);
  }
  res.redirect('/admin');
});

app.post('/admin/group/:id/delete', requireAuth, (req, res) => {
  const db = loadDB();
  if (db.groups.length <= 1) return res.redirect('/admin');
  const target = db.groups.find((g) => g.id === req.params.id);
  if (!target) return res.redirect('/admin');
  const fallback = db.groups.find((g) => g.id !== req.params.id)?.id || db.groups[0].id;
  db.images.forEach((img) => {
    if (img.groupId === req.params.id) img.groupId = fallback;
  });
  db.groups = db.groups.filter((g) => g.id !== req.params.id);
  saveDB(db);
  res.redirect('/admin');
});

app.post('/admin/upload', requireAuth, upload.array('images', 100), (req, res) => {
  const db = loadDB();
  const files = req.files || [];
  const titlePrefix = String(req.body.title || '').trim();
  const watermark = String(req.body.watermark || '').trim();
  const newGroupName = String(req.body.newGroupName || '').trim();
  const groupId = newGroupName ? getOrCreateGroup(db, newGroupName) : validGroupId(db, req.body.groupId);

  const startSeq = nextUploadSeq(db);
  const createdAt = new Date().toISOString();
  const newImages = files.map((file, index) => {
    const id = uid(10);
    return {
      id,
      filename: file.filename,
      originalName: file.originalname,
      title: titlePrefix ? `${titlePrefix}-${index + 1}` : '',
      watermark,
      groupId,
      uploadSeq: startSeq + index,
      createdAt
    };
  });
  db.images.unshift(...newImages.slice().reverse());
  saveDB(db);
  res.redirect('/admin');
});

app.post('/admin/images/move', requireAuth, (req, res) => {
  const db = loadDB();
  const rawIds = Array.isArray(req.body.imageIds)
    ? req.body.imageIds
    : String(req.body.imageIds || '').split(',');
  const ids = rawIds.map((id) => String(id || '').trim()).filter(Boolean);
  const targetGroupId = validGroupId(db, req.body.groupId);
  let moved = 0;
  for (const img of db.images) {
    if (ids.includes(img.id)) {
      img.groupId = targetGroupId;
      moved += 1;
    }
  }
  saveDB(db);
  if (req.headers.accept && req.headers.accept.includes('application/json')) {
    return res.json({ ok: true, moved, groupId: targetGroupId });
  }
  res.redirect('/admin');
});

app.post('/admin/image/:id/update', requireAuth, (req, res) => {
  const db = loadDB();
  const img = db.images.find((x) => x.id === req.params.id);
  if (img) {
    img.title = String(req.body.title || '').trim();
    img.watermark = String(req.body.watermark || '').trim();
    img.groupId = validGroupId(db, req.body.groupId);
    saveDB(db);
  }
  res.redirect('/admin');
});

app.post('/admin/image/:id/watermark', requireAuth, (req, res) => {
  const db = loadDB();
  const img = db.images.find((x) => x.id === req.params.id);
  if (img) {
    img.watermark = String(req.body.watermark || '').trim();
    saveDB(db);
  }
  res.redirect('/admin');
});

app.post('/admin/image/:id/delete', requireAuth, (req, res) => {
  const db = loadDB();
  const img = db.images.find((x) => x.id === req.params.id);
  let deleted = false;
  if (img) {
    const filePath = path.join(UPLOAD_DIR, img.filename);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    try {
      const local = localWatermarkedPath(db, img);
      if (fs.existsSync(local.filePath)) fs.unlinkSync(local.filePath);
    } catch (_err) {}
    db.images = db.images.filter((x) => x.id !== req.params.id);
    saveDB(db);
    deleted = true;
  }

  const wantsJson = req.get('accept')?.includes('application/json') || req.get('x-requested-with') === 'fetch';
  if (wantsJson) {
    return res.json({ ok: true, deleted, imageId: req.params.id });
  }

  res.redirect('/admin');
});

function renderPublicGallery(db, req, selectedGroupId = '', client = null) {
  const visibleGroups = selectedGroupId
    ? db.groups.filter((g) => g.id === selectedGroupId)
    : db.groups;

  const basePath = client ? `/c/${client.token}` : `/g/${db.settings.shareId}`;
  const backgroundImage = db.settings.publicBackgroundEnabled ? pickRandomBackgroundImage(db, selectedGroupId) : null;
  const backgroundUrl = backgroundImage
    ? `${basePath}/background?${selectedGroupId ? `groupId=${encodeURIComponent(selectedGroupId)}&` : ''}v=${uid(4)}`
    : '';
  const dim = Math.max(0, Math.min(90, Number(db.settings.publicBackgroundDim || 70))) / 100;

  const nav = db.groups.map((g) => {
    const count = db.images.filter((img) => img.groupId === g.id).length;
    return `<a class="group-tab ${g.id === selectedGroupId ? 'active' : ''}" href="${basePath}/group/${g.id}">${escapeHtml(g.name)} <span>${count}</span></a>`;
  }).join('');

  const sections = visibleGroups.map((group) => {
    const images = sortImagesByUpload(db.images.filter((img) => img.groupId === group.id));
    if (!images.length) return '';
    const items = images.map((img, index) => {
      const publicName = String(index + 1);
      const downloadButton = client
        ? `<a class="download-button" href="${basePath}/download/${img.id}" download="${escapeHtml(publicName)}.jpg" draggable="false">下载预览图</a>`
        : '';
      const previewUrl = `${basePath}/image/${img.id}?mode=thumb`;
      return `
      <div class="gallery-card no-save-card" draggable="false" data-image-id="${escapeHtml(img.id)}" data-group-id="${escapeHtml(group.id)}">
        <div class="protected-preview" role="img" aria-label="${escapeHtml(publicName)}" draggable="false" style="background-image:url('${escapeHtml(previewUrl)}')"></div>
        <span>${escapeHtml(publicName)}</span>
        ${downloadButton}
      </div>`;
    }).join('');
    return `<section class="public-group"><h2>${escapeHtml(group.name)}</h2><div class="gallery">${items}</div></section>`;
  }).join('');

  return layout('公开图库', `
    ${backgroundUrl ? `<div class="public-background-layer" style="background-image:url('${escapeHtml(backgroundUrl)}'); --bg-dim:${dim};"></div>` : ''}
    <header class="public-header public-glass compact-public-header">
      <h1>公开图库</h1>
      <nav class="group-tabs">
        <a class="group-tab ${selectedGroupId ? '' : 'active'}" href="${basePath}">全部分组</a>
        ${nav}
      </nav>
    </header>
    <main class="public-main">
      ${sections || '<p class="muted empty-public">暂无图片。</p>'}
    </main>
    <script>
      (() => {
        document.addEventListener('contextmenu', (event) => event.preventDefault());
        document.addEventListener('dragstart', (event) => event.preventDefault());
        document.addEventListener('keydown', (event) => {
          const key = String(event.key || '').toLowerCase();
          if ((event.ctrlKey || event.metaKey) && ['s', 'u', 'p'].includes(key)) event.preventDefault();
        });
        document.querySelectorAll('.protected-preview, .no-save-card').forEach((el) => {
          el.addEventListener('contextmenu', (event) => event.preventDefault());
          el.addEventListener('dragstart', (event) => event.preventDefault());
          el.addEventListener('selectstart', (event) => event.preventDefault());
        });
        document.querySelectorAll('.download-button').forEach((button) => {
          button.addEventListener('click', async (event) => {
            event.preventDefault();
            const scrollY = window.scrollY;
            const oldText = button.textContent;
            button.textContent = '下载中...';
            button.classList.add('is-loading');
            try {
              const res = await fetch(button.href, { credentials: 'same-origin' });
              if (!res.ok) throw new Error('下载失败');
              const blob = await res.blob();
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = button.getAttribute('download') || 'preview.jpg';
              document.body.appendChild(a);
              a.click();
              a.remove();
              setTimeout(() => URL.revokeObjectURL(url), 1500);
              requestAnimationFrame(() => window.scrollTo({ top: scrollY }));
            } catch (err) {
              window.location.href = button.href;
            } finally {
              button.textContent = oldText;
              button.classList.remove('is-loading');
            }
          });
        });
      })();
    </script>
    ${clientTrackingScript(client)}
  `);
}


app.get('/c/:token', (req, res) => {
  const db = loadDB();
  const client = clientByToken(db, req.params.token);
  if (!client) return res.status(404).send('客户链接不存在或已失效');
  res.send(renderPublicGallery(db, req, '', client));
});

app.get('/c/:token/group/:groupId', (req, res) => {
  const db = loadDB();
  const client = clientByToken(db, req.params.token);
  if (!client) return res.status(404).send('客户链接不存在或已失效');
  const exists = db.groups.some((g) => g.id === req.params.groupId);
  if (!exists) return res.status(404).send('分组不存在');
  res.send(renderPublicGallery(db, req, req.params.groupId, client));
});

app.post('/c/:token/track', (req, res) => {
  // 当前版本只记录客户点击“下载预览图”的行为；普通浏览、打开页面、加载缩略图不记录。
  const db = loadDB();
  const client = clientByToken(db, req.params.token);
  if (!client) return res.status(404).json({ ok: false });
  res.json({ ok: true, ignored: true });
});

app.get('/c/:token/background', async (req, res, next) => {
  try {
    const db = loadDB();
    const client = clientByToken(db, req.params.token);
    if (!client) return res.status(404).send('Not found');
    if (!db.settings.publicBackgroundEnabled) return res.status(404).send('Not found');
    if (isDocumentRequest(req)) {
      return res.status(404).send('Not found');
    }
    const requestedGroupId = String(req.query.groupId || '');
    const groupId = db.groups.some((g) => g.id === requestedGroupId) ? requestedGroupId : '';
    const img = pickRandomBackgroundImage(db, groupId);
    if (!img) return res.status(404).send('Not found');
    const output = await buildPublicBackgroundBuffer(db, img);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Robots-Tag', 'noindex, noarchive, noimageindex');
    res.setHeader('Content-Disposition', 'inline; filename="background.jpg"');
    res.send(output);
  } catch (err) {
    next(err);
  }
});

app.get('/c/:token/image/:id', async (req, res, next) => {
  try {
    const db = loadDB();
    const client = clientByToken(db, req.params.token);
    if (!client) return res.status(404).send('Not found');
    if (isDocumentRequest(req)) return res.status(404).send('Not found');
    const img = db.images.find((x) => x.id === req.params.id);
    if (!img) return res.status(404).send('Not found');
    const inputPath = path.join(UPLOAD_DIR, img.filename);
    if (!fs.existsSync(inputPath)) return res.status(404).send('Not found');

    const output = await buildWatermarkedImageBuffer(db, img);
    try { await saveLocalWatermarkedImage(db, img); } catch (saveErr) { console.warn('保存本地水印预览失败:', saveErr.message); }
    const publicName = publicImageNameByGroup(db, img);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `inline; filename="${safeFileName(publicName)}.jpg"`);
    res.send(output);
  } catch (err) {
    next(err);
  }
});


app.get('/c/:token/download/:id', async (req, res, next) => {
  try {
    const db = loadDB();
    const client = clientByToken(db, req.params.token);
    if (!client) return res.status(404).send('Not found');
    const img = db.images.find((x) => x.id === req.params.id);
    if (!img) return res.status(404).send('Not found');
    const inputPath = path.join(UPLOAD_DIR, img.filename);
    if (!fs.existsSync(inputPath)) return res.status(404).send('Not found');

    logClientEvent(db, req, {
      client,
      action: 'download',
      imageId: img.id,
      groupId: img.groupId,
      note: '客户点击下载预览图按钮'
    });
    saveDB(db);

    const output = await buildWatermarkedImageBuffer(db, img);
    try { await saveLocalWatermarkedImage(db, img); } catch (saveErr) { console.warn('保存本地水印预览失败:', saveErr.message); }
    const publicName = publicImageNameByGroup(db, img);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName(publicName)}.jpg"`);
    res.send(output);
  } catch (err) {
    next(err);
  }
});

app.get('/g/:shareId', (req, res) => {
  const db = loadDB();
  if (req.params.shareId !== db.settings.shareId) return res.status(404).send('图库不存在或链接已失效');
  res.send(renderPublicGallery(db, req));
});

app.get('/g/:shareId/group/:groupId', (req, res) => {
  const db = loadDB();
  if (req.params.shareId !== db.settings.shareId) return res.status(404).send('图库不存在或链接已失效');
  const exists = db.groups.some((g) => g.id === req.params.groupId);
  if (!exists) return res.status(404).send('分组不存在');
  res.send(renderPublicGallery(db, req, req.params.groupId));
});


app.get('/g/:shareId/background', async (req, res, next) => {
  try {
    const db = loadDB();
    if (req.params.shareId !== db.settings.shareId) return res.status(404).send('Not found');
    if (!db.settings.publicBackgroundEnabled) return res.status(404).send('Not found');
    // 如果用户把背景图接口直接当网页打开，拒绝展示，减少直接下载入口。
    if (isDocumentRequest(req)) {
      return res.status(404).send('Not found');
    }

    const requestedGroupId = String(req.query.groupId || '');
    const groupId = db.groups.some((g) => g.id === requestedGroupId) ? requestedGroupId : '';
    const img = pickRandomBackgroundImage(db, groupId);
    if (!img) return res.status(404).send('Not found');
    const output = await buildPublicBackgroundBuffer(db, img);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Robots-Tag', 'noindex, noarchive, noimageindex');
    res.setHeader('Content-Disposition', 'inline; filename="background.jpg"');
    res.send(output);
  } catch (err) {
    next(err);
  }
});

app.get('/g/:shareId/image/:id', async (req, res, next) => {
  try {
    const db = loadDB();
    if (req.params.shareId !== db.settings.shareId) return res.status(404).send('Not found');
    if (isDocumentRequest(req)) return res.status(404).send('Not found');
    const img = db.images.find((x) => x.id === req.params.id);
    if (!img) return res.status(404).send('Not found');

    const inputPath = path.join(UPLOAD_DIR, img.filename);
    if (!fs.existsSync(inputPath)) return res.status(404).send('Not found');

    const output = await buildWatermarkedImageBuffer(db, img);
    try {
      await saveLocalWatermarkedImage(db, img);
    } catch (saveErr) {
      console.warn('保存本地水印预览失败:', saveErr.message);
    }

    const publicName = publicImageNameByGroup(db, img);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `inline; filename="${safeFileName(publicName)}.jpg"`);
    res.send(output);
  } catch (err) {
    next(err);
  }
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).send(layout('出错了', `<main class="login-card"><h1>出错了</h1><p>${escapeHtml(err.message || '服务器错误')}</p><a href="/admin">返回后台</a></main>`));
});

app.listen(PORT, () => {
  console.log(`Watermark gallery running: http://localhost:${PORT}`);
});

