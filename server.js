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
const IDLE_MS = (Number(process.env.IDLE_MINUTES) || 30) * 60 * 1000;      // signed out after this long without activity
const ABS_MS = (Number(process.env.SESSION_HOURS) || 12) * 60 * 60 * 1000; // hard limit even if active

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
    // idle limit. Cookies issued before this version have no 'act' and are rejected, so everyone signs in once more.
    if (!data.act || Date.now() - data.act > IDLE_MS) return null;
    return data;
  } catch {
    return null;
  }
}

function setSessionCookie(res, user, prev) {
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  const now = Date.now();
  const iat = prev && prev.iat ? prev.iat : now;   // keep the original sign-in time so the hard limit still counts
  const exp = iat + ABS_MS;
  const token = signSession({
    email: user.email,
    name: user.name,
    role: user.role,
    iat,
    act: now,
    exp
  });
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd,
    path: '/',
    maxAge: Math.max(0, exp - now)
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
  if (!session || !session.email) return { user: null, session: null };

  const email = String(session.email).toLowerCase();
  const adminEmails = getAdminEmails();
  const dbUser = await CoOpUser.findOne({ email }).lean();

  // Owners listed in ADMIN_EMAILS are always admin, whatever the database says
  if (adminEmails.includes(email)) {
    return {
      session,
      user: {
        email,
        name: dbUser?.name || session.name || email,
        picture: dbUser?.picture || '',
        role: 'admin',
        owner: true,
        active: true
      }
    };
  }

  if (!dbUser || !dbUser.active) return { user: null, session: null };
  return {
    session,
    user: {
      email: dbUser.email,
      name: dbUser.name || email,
      picture: dbUser.picture || '',
      role: dbUser.role === 'admin' ? 'admin' : 'treasurer',
      owner: false,
      active: true
    }
  };
}

// Blocks writes that come from another website
function sameOriginOnly(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (origin) {
    let host = '';
    try { host = new URL(origin).host; } catch (e) { /* bad origin */ }
    const mine = req.headers['x-forwarded-host'] || req.headers.host;
    if (host !== mine) return res.status(403).json({ error: 'Cross-site request blocked' });
  }
  next();
}

async function attachUser(req, res, next) {
  try {
    const { user, session } = await resolveCurrentUser(req);
    req.user = user;
    // Saving or pinging counts as activity; background polling (GET) does not keep the session alive
    if (user && session && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      setSessionCookie(res, user, session);
    }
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

async function auditAnonymous(email, action, details = {}) {
  try {
    await AuditLog.create({ actorEmail: email || 'unknown', actorRole: 'none', action, target: email || '', details });
  } catch (e) {
    console.error('audit failed:', e.message);
  }
}

const loginAttempts = new Map();
function loginLimiter(req, res, next) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const recent = (loginAttempts.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (recent.length >= 10) return res.status(429).json({ error: 'Too many sign-in attempts. Wait a few minutes.' });
  recent.push(now);
  loginAttempts.set(ip, recent);
  next();
}

app.use('/api', sameOriginOnly);
app.use('/api', attachUser);

// ---------------------------------------------------------------
// Health & Auth Routes
// ---------------------------------------------------------------
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    dbState: mongoose.connection.readyState,
    googleAuthConfigured: Boolean(process.env.GOOGLE_CLIENT_ID),
    sessionSecretConfigured: Boolean(process.env.SESSION_SECRET),
    adminEmailsConfigured: getAdminEmails().length,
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
  // both shapes: data.user.role (nested) and data.role (flat) work
  res.json({ authenticated: true, user: req.user, ...req.user });
});

app.post('/api/auth/ping', (req, res) => {
  if (!req.user) return res.status(401).json({ ok: false, authenticated: false, user: null });
  res.json({ ok: true, authenticated: true, user: req.user, ...req.user });
});
app.post('/api/auth/google', loginLimiter, wrap(async (req, res) => {
  const { credential, idToken } = req.body || {};
  const token = credential || idToken;
  if (!token) {
    return res.status(400).json({ error: 'Missing Google ID token' });
  }
  if (!process.env.GOOGLE_CLIENT_ID) {
    return res.status(500).json({ error: 'GOOGLE_CLIENT_ID is not configured' });
  }

  let ticket;
  try {
    ticket = await googleClient.verifyIdToken({
      idToken: token,
      audience: process.env.GOOGLE_CLIENT_ID
    });
  } catch (e) {
    await auditAnonymous('', 'login_failed', { detail: 'Google token could not be verified' });
    return res.status(401).json({ error: 'Google sign-in could not be verified. Please try again.' });
  }
  const payload = ticket.getPayload();
  const email = (payload?.email || '').toLowerCase();

  if (!email || !payload?.email_verified) {
    return res.status(401).json({ error: 'Verified Google email required' });
  }

  const adminEmails = getAdminEmails();
  const isEnvAdmin = adminEmails.includes(email);
  let dbUser = await CoOpUser.findOne({ email });

  if (!isEnvAdmin && (!dbUser || !dbUser.active)) {
    await auditAnonymous(email, 'login_denied', { detail: 'Email is not on the approved list' });
    return res.status(403).json({
      error: 'Access is by invitation only. Ask the admin to add your Google email.',
      email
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
    owner: isEnvAdmin,
    active: true
  };

  req.user = sessionUser;
  setSessionCookie(res, sessionUser);
  await recordAudit(req, 'AUTH_LOGIN', email, { role: sessionUser.role, detail: 'Signed in' });

  res.json({ ok: true, user: sessionUser, ...sessionUser });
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
app.get('/api/users', requireRole('admin'), wrap(async (req, res) => {
  const owners = getAdminEmails();
  const docs = await CoOpUser.find({}, { __v: 0 }).sort({ email: 1 }).lean();
  const byEmail = new Map(docs.map((d) => [d.email, d]));
  const list = owners.map((email) => {
    const d = byEmail.get(email) || {};
    return { email, name: d.name || '', role: 'admin', owner: true, active: true, lastLoginAt: d.lastLoginAt || null };
  });
  docs.filter((d) => !owners.includes(d.email)).forEach((d) => {
    list.push({
      email: d.email, name: d.name || '', role: d.role === 'admin' ? 'admin' : 'treasurer', owner: false,
      active: d.active !== false, lastLoginAt: d.lastLoginAt || null, addedAt: d.createdAt || null
    });
  });
  res.json({ users: list });
}));

app.post('/api/users', requireRole('admin'), wrap(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const name = String(req.body?.name || '').trim();
  const role = req.body?.role === 'admin' ? 'admin' : 'treasurer';

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Valid email is required' });
  }
  if (getAdminEmails().includes(email)) {
    return res.status(409).json({ error: 'That person is already an owner (ADMIN_EMAILS)' });
  }

  const set = { email, role, active: true };
  if (name) set.name = name;
  const user = await CoOpUser.findOneAndUpdate({ email }, { $set: set }, { upsert: true, new: true });

  await recordAudit(req, 'user_added', email, { role, detail: `Added ${email} as ${role}` });
  res.status(201).json({ ok: true, user });
}));

app.patch('/api/users/:email', requireRole('admin'), wrap(async (req, res) => {
  const email = decodeURIComponent(req.params.email || '').trim().toLowerCase();
  if (getAdminEmails().includes(email)) {
    return res.status(409).json({ error: 'Owners listed in ADMIN_EMAILS can only be changed in Vercel' });
  }
  if (email === req.user.email) {
    return res.status(409).json({ error: 'You cannot change your own access' });
  }
  const update = {};
  if (req.body?.role === 'admin' || req.body?.role === 'treasurer') {
    update.role = req.body.role;
  }
  if (typeof req.body?.active === 'boolean') {
    update.active = req.body.active;
  }
  if (Object.keys(update).length === 0) {
    return res.status(400).json({ error: 'Nothing to change' });
  }

  const user = await CoOpUser.findOneAndUpdate({ email }, { $set: update }, { new: true });
  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  await recordAudit(req, 'user_updated', email, { ...update, detail: `Changed ${email}: ${JSON.stringify(update)}` });
  res.json({ ok: true, user });
}));

// Remove = switch off (kept in the list so it can be restored and the history stays)
app.delete('/api/users/:email', requireRole('admin'), wrap(async (req, res) => {
  const email = decodeURIComponent(req.params.email || '').trim().toLowerCase();
  if (getAdminEmails().includes(email)) {
    return res.status(409).json({ error: 'Owners listed in ADMIN_EMAILS can only be changed in Vercel' });
  }
  if (email === req.user.email) {
    return res.status(409).json({ error: 'You cannot change your own access' });
  }
  const user = await CoOpUser.findOneAndUpdate({ email }, { $set: { active: false } }, { new: true });
  if (!user) return res.status(404).json({ error: 'User not found' });
  await recordAudit(req, 'user_removed', email, { detail: `Removed ${email}` });
  res.json({ ok: true });
}));

const CLIENT_AUDIT_ACTIONS = ['added', 'edited', 'deleted', 'recalculated', 'reset'];

// The app describes what changed; the server stamps who did it and when
app.post('/api/audit', requireAuth, wrap(async (req, res) => {
  const list = Array.isArray(req.body?.events) ? req.body.events.slice(0, 50) : [];
  let stored = 0;
  for (const ev of list) {
    const action = CLIENT_AUDIT_ACTIONS.includes(ev?.action) ? ev.action : 'edited';
    const detail = String(ev?.detail || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 400);
    if (!detail) continue;
    await recordAudit(req, action, '', { detail, source: 'app' });
    stored++;
  }
  res.json({ ok: true, stored });
}));

const AUDIT_LABELS = {
  AUTH_LOGIN: 'login', AUTH_LOGOUT: 'logout', USER_UPSERT: 'user_added', USER_UPDATE: 'user_updated',
  STATE_SAVE: 'saved', ACCOUNT_CREATE: 'added', ACCOUNT_UPSERT: 'edited', TRANSACTION_CREATE: 'added'
};

app.get('/api/audit', requireRole('admin'), wrap(async (req, res) => {
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 200));
  const filter = { action: { $ne: 'STATE_SAVE' } };   // every save is already described by the app's own entries
  const before = req.query.before ? new Date(req.query.before) : null;
  if (before && !isNaN(before)) filter.createdAt = { $lt: before };
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ actorEmail: rx }, { action: rx }, { target: rx }, { 'details.detail': rx }];
  }
  const logs = await AuditLog.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
  res.json({
    events: logs.map((l) => ({
      at: l.createdAt,
      email: l.actorEmail,
      role: l.actorRole === 'none' ? '' : l.actorRole,
      action: AUDIT_LABELS[l.action] || String(l.action).toLowerCase(),
      detail: (l.details && l.details.detail) || (l.target ? `${l.target}` : ''),
      source: (l.details && l.details.source) || 'server'
    }))
  });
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