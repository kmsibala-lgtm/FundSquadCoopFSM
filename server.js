const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const path = require('path');
const { OAuth2Client } = require('google-auth-library');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const SESSION_COOKIE_NAME = 'fs_session';
const googleClient = new OAuth2Client();

// ---------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------
app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------
// MongoDB Atlas connection (cached for Vercel serverless)
// ---------------------------------------------------------------
let cached = global._mongoose;
if (!cached) cached = global._mongoose = { conn: null, promise: null };

async function connectDB() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');

  if (mongoose.connection.readyState === 1) return mongoose.connection;

  const rs = mongoose.connection.readyState;
  if (!cached.promise || rs === 0 || rs === 3) {
    cached.promise = mongoose
      .connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 8000, maxPoolSize: 5 })
      .then((m) => {
        console.log('Connected to MongoDB Atlas');
        return m;
      });
  }
  try {
    await cached.promise;
  } catch (err) {
    cached.promise = null;
    throw err;
  }
  return mongoose.connection;
}

const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// Never cache API responses
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// Make sure the DB is connected for every API request
app.use('/api', async (req, res, next) => {
  try {
    await connectDB();
    next();
  } catch (err) {
    console.error('Database connection error:', err);
    res.status(500).json({ error: 'Database unavailable', detail: err.message });
  }
});

// ---------------------------------------------------------------
// Auth & Role Helpers (HMAC-SHA256 signed cookie + MongoDB roles)
// ---------------------------------------------------------------
const CoOpUserSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, default: '' },
    picture: { type: String, default: '' },
    role: { type: String, enum: ['admin', 'treasurer'], default: 'treasurer' },
    active: { type: Boolean, default: true },
    lastLoginAt: { type: Date }
  },
  { timestamps: true }
);

const CoOpUser =
  mongoose.models.CoOpUser || mongoose.model('CoOpUser', CoOpUserSchema);

const AuditLogSchema = new mongoose.Schema(
  {
    actorEmail: { type: String, required: true },
    actorRole: { type: String, required: true },
    action: { type: String, required: true },
    target: { type: String, default: '' },
    details: { type: mongoose.Schema.Types.Mixed, default: {} }
  },
  { timestamps: true }
);

const AuditLog =
  mongoose.models.AuditLog || mongoose.model('AuditLog', AuditLogSchema);

function getSessionSecret() {
  if (!process.env.SESSION_SECRET) {
    throw new Error('SESSION_SECRET is not set');
  }
  return process.env.SESSION_SECRET;
}

function getAdminEmails() {
  return (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  return header.split(';').reduce((acc, part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return acc;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    acc[key] = val;
    return acc;
  }, {});
}

function signSession(payloadObj) {
  const secret = getSessionSecret();
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;

  const secret = getSessionSecret();
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('base64url');

  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function setSessionCookie(res, user) {
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  const token = signSession({
    email: user.email,
    name: user.name,
    role: user.role,
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000 // 7 days
  });
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd,
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
}

function clearSessionCookie(res) {
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd,
    path: '/'
  });
}

async function resolveCurrentUser(req) {
  const cookies = parseCookies(req);
  const session = verifySession(cookies[SESSION_COOKIE_NAME]);
  if (!session || !session.email) return null;

  const email = String(session.email).toLowerCase();
  const adminEmails = getAdminEmails();
  const dbUser = await CoOpUser.findOne({ email }).lean();

  if (adminEmails.includes(email)) {
    return {
      email,
      name: dbUser?.name || session.name || email,
      picture: dbUser?.picture || '',
      role: 'admin',
      active: true
    };
  }

  if (!dbUser || !dbUser.active) return null;
  return {
    email: dbUser.email,
    name: dbUser.name || email,
    picture: dbUser.picture || '',
    role: dbUser.role === 'admin' ? 'admin' : 'treasurer',
    active: true
  };
}

async function attachUser(req, res, next) {
  try {
    req.user = await resolveCurrentUser(req);
    next();
  } catch (err) {
    next(err);
  }
}

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  next();
}

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }
    next();
  };
}

async function recordAudit(req, action, target = '', details = {}) {
  if (!req.user) return;
  await AuditLog.create({
    actorEmail: req.user.email,
    actorRole: req.user.role,
    action,
    target,
    details
  });
}

app.use('/api', attachUser);

// ---------------------------------------------------------------
// Health & Auth Routes
// ---------------------------------------------------------------
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    dbState: mongoose.connection.readyState,
    googleAuthConfigured: Boolean(process.env.GOOGLE_CLIENT_ID),
    authenticated: Boolean(req.user),
    time: new Date().toISOString()
  });
});

app.get('/api/auth/config', (req, res) => {
  res.json({
    clientId: process.env.GOOGLE_CLIENT_ID || ''
  });
});

app.get('/api/auth/me', (req, res) => {
  if (!req.user) {
    return res.status(401).json({ authenticated: false, user: null });
  }
  res.json({ authenticated: true, user: req.user });
});
app.post('/api/auth/ping', (req, res) => {
  res.json({
    ok: true,
    authenticated: Boolean(req.user),
    user: req.user || null
  });
});
app.post('/api/auth/google', wrap(async (req, res) => {
  const { credential, idToken } = req.body || {};
  const token = credential || idToken;
  if (!token) {
    return res.status(400).json({ error: 'Missing Google ID token' });
  }
  if (!process.env.GOOGLE_CLIENT_ID) {
    return res.status(500).json({ error: 'GOOGLE_CLIENT_ID is not configured' });
  }

  const ticket = await googleClient.verifyIdToken({
    idToken: token,
    audience: process.env.GOOGLE_CLIENT_ID
  });
  const payload = ticket.getPayload();
  const email = (payload?.email || '').toLowerCase();

  if (!email || !payload?.email_verified) {
    return res.status(401).json({ error: 'Verified Google email required' });
  }

  const adminEmails = getAdminEmails();
  const isEnvAdmin = adminEmails.includes(email);
  let dbUser = await CoOpUser.findOne({ email });

  if (!isEnvAdmin && (!dbUser || !dbUser.active)) {
    return res.status(403).json({
      error: 'Access is by invitation only. Ask the admin to add your Google email.'
    });
  }

  const resolvedRole = isEnvAdmin ? 'admin' : dbUser.role;
  const updatedUser = await CoOpUser.findOneAndUpdate(
    { email },
    {
      $set: {
        email,
        name: payload.name || dbUser?.name || email,
        picture: payload.picture || dbUser?.picture || '',
        role: resolvedRole,
        active: true,
        lastLoginAt: new Date()
      }
    },
    { upsert: true, new: true }
  );

  const sessionUser = {
    email: updatedUser.email,
    name: updatedUser.name,
    picture: updatedUser.picture,
    role: updatedUser.role,
    active: true
  };

  req.user = sessionUser;
  setSessionCookie(res, sessionUser);
  await recordAudit(req, 'AUTH_LOGIN', email, { role: sessionUser.role });

  res.json({ ok: true, user: sessionUser });
}));

app.post('/api/auth/logout', wrap(async (req, res) => {
  if (req.user) {
    await recordAudit(req, 'AUTH_LOGOUT', req.user.email);
  }
  clearSessionCookie(res);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------
// User Management & Audit Log Routes (Admin for user writes)
// ---------------------------------------------------------------
app.get('/api/users', requireRole('admin', 'treasurer'), wrap(async (req, res) => {
  const users = await CoOpUser.find({}, { __v: 0 }).sort({ createdAt: -1 }).lean();
  res.json({ users });
}));

app.post('/api/users', requireRole('admin'), wrap(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const name = String(req.body?.name || '').trim();
  const role = req.body?.role === 'admin' ? 'admin' : 'treasurer';

  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Valid email is required' });
  }

  const user = await CoOpUser.findOneAndUpdate(
    { email },
    { $set: { email, name, role, active: true } },
    { upsert: true, new: true }
  );

  await recordAudit(req, 'USER_UPSERT', email, { role });
  res.status(201).json({ ok: true, user });
}));

app.patch('/api/users/:email', requireRole('admin'), wrap(async (req, res) => {
  const email = decodeURIComponent(req.params.email || '').trim().toLowerCase();
  const update = {};
  if (req.body?.role === 'admin' || req.body?.role === 'treasurer') {
    update.role = req.body.role;
  }
  if (typeof req.body?.active === 'boolean') {
    update.active = req.body.active;
  }

  const user = await CoOpUser.findOneAndUpdate(
    { email },
    { $set: update },
    { new: true }
  );
  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  await recordAudit(req, 'USER_UPDATE', email, update);
  res.json({ ok: true, user });
}));

app.get('/api/audit-logs', requireRole('admin', 'treasurer'), wrap(async (req, res) => {
  const logs = await AuditLog.find({}).sort({ createdAt: -1 }).limit(100).lean();
  res.json({ logs });
}));

// ---------------------------------------------------------------
// Co-op state: one document holding all accounts + transactions
// ---------------------------------------------------------------
const CoOpStateSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'main' },
    accounts: { type: [mongoose.Schema.Types.Mixed], default: [] },
    transactions: { type: [mongoose.Schema.Types.Mixed], default: [] },
    version: { type: Number, default: 0 }
  },
  { timestamps: true, minimize: false }
);

const CoOpState =
  mongoose.models.CoOpState || mongoose.model('CoOpState', CoOpStateSchema);

const toEntries = (obj) => Object.entries(obj).map(([k, v]) => ({ k, v }));
const fromEntries = (arr) =>
  (arr || []).reduce((o, e) => {
    if (e && e.k !== undefined) o[e.k] = e.v;
    return o;
  }, {});

// Load everything
app.get('/api/state', requireRole('admin', 'treasurer'), wrap(async (req, res) => {
  const doc = await CoOpState.findOne({ key: 'main' }).lean();
  if (!doc) return res.json({ accounts: {}, transactions: [], version: 0 });
  res.json({
    accounts: fromEntries(doc.accounts),
    transactions: doc.transactions || [],
    version: doc.version || 0
  });
}));

// Tiny check so other devices can see if anything changed without downloading everything
app.get('/api/state/version', requireRole('admin', 'treasurer'), wrap(async (req, res) => {
  const doc = await CoOpState.findOne({ key: 'main' }, { version: 1 }).lean();
  res.json({ version: doc ? doc.version : 0 });
}));

// Save everything (with a version check so devices can't silently overwrite each other)
app.put('/api/state', requireRole('admin', 'treasurer'), wrap(async (req, res) => {
  const { accounts, transactions, baseVersion } = req.body || {};
  const current = await CoOpState.findOne({ key: 'main' });
  const currentVersion = current ? (current.version || 0) : 0;

  if (typeof baseVersion === 'number' && baseVersion !== currentVersion) {
    return res.status(409).json({
      error: 'Version conflict',
      currentVersion
    });
  }

  const updated = await CoOpState.findOneAndUpdate(
    { key: 'main' },
    {
      $set: {
        accounts: toEntries(accounts || {}),
        transactions: Array.isArray(transactions) ? transactions : [],
        version: currentVersion + 1,
        updatedAt: new Date()
      }
    },
    { upsert: true, new: true }
  );

  await recordAudit(req, 'STATE_SAVE', 'main', { version: updated.version });
  res.json({ ok: true, version: updated.version });
}));

// Load data in the format expected by /api/data
app.get('/api/data', requireRole('admin', 'treasurer'), wrap(async (req, res) => {
  const doc = await CoOpState.findOne({ key: 'main' }).lean();
  if (!doc) {
    return res.json({ accounts: [], transactions: [], version: 0 });
  }
  const accountsObj = fromEntries(doc.accounts);
  const accountsList = Object.entries(accountsObj).map(([accountId, v]) => ({
    accountId: v?.accountId || accountId,
    memberName: v?.memberName || accountId,
    monthlyShare: Number(v?.monthlyShare) || 0,
    ...(typeof v === 'object' && v !== null ? v : {})
  }));
  res.json({
    accounts: accountsList,
    transactions: doc.transactions || [],
    version: doc.version || 0
  });
}));

// Save a new member account into CoOpState
app.post('/api/accounts', requireRole('admin', 'treasurer'), wrap(async (req, res) => {
  const { accountId, memberName, monthlyShare } = req.body || {};
  if (!accountId || !memberName) {
    return res.status(400).json({ error: 'accountId and memberName are required' });
  }

  let doc = await CoOpState.findOne({ key: 'main' });
  if (!doc) {
    doc = await CoOpState.create({
      key: 'main',
      accounts: [{ k: accountId, v: { accountId, memberName, monthlyShare: Number(monthlyShare) || 0 } }],
      transactions: [],
      version: 1
    });
    await recordAudit(req, 'ACCOUNT_CREATE', accountId, { memberName });
    return res.status(201).json({ ok: true, version: doc.version });
  }

  const accountsMap = fromEntries(doc.accounts);
  accountsMap[accountId] = {
    ...(accountsMap[accountId] || {}),
    accountId,
    memberName,
    monthlyShare: Number(monthlyShare) || 0
  };

  doc.accounts = toEntries(accountsMap);
  doc.version = (Number(doc.version) || 0) + 1;
  await doc.save();

  await recordAudit(req, 'ACCOUNT_UPSERT', accountId, { memberName, version: doc.version });
  res.status(201).json({ ok: true, version: doc.version });
}));

// Save a new transaction into CoOpState
app.post('/api/transactions', requireRole('admin', 'treasurer'), wrap(async (req, res) => {
  const tx = req.body || {};
  if (!tx.type || tx.amount === undefined) {
    return res.status(400).json({ error: 'type and amount are required' });
  }

  let doc = await CoOpState.findOne({ key: 'main' });
  if (!doc) {
    doc = await CoOpState.create({
      key: 'main',
      accounts: [],
      transactions: [tx],
      version: 1
    });
    await recordAudit(req, 'TRANSACTION_CREATE', tx.type, { amount: tx.amount });
    return res.status(201).json({ ok: true, version: doc.version });
  }

  doc.transactions.unshift(tx);
  doc.version = (Number(doc.version) || 0) + 1;
  await doc.save();

  await recordAudit(req, 'TRANSACTION_CREATE', tx.type, { amount: tx.amount, version: doc.version });
  res.status(201).json({ ok: true, version: doc.version });
}));

// ---------------------------------------------------------------
// Serve Frontend
// ---------------------------------------------------------------
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ---------------------------------------------------------------
// Error handler
// ---------------------------------------------------------------
app.use((err, req, res, next) => {
  console.error(`${req.method} ${req.originalUrl} failed:`, err);
  if (err.name === 'ValidationError' || err.name === 'CastError') {
    return res.status(400).json({ error: err.message });
  }
  res.status(500).json({ error: 'Server error', detail: err.message });
});

// Start locally (Vercel uses the exported app instead)
if (process.env.NODE_ENV !== 'production') {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

module.exports = app;