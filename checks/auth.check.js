// Offline checks for passwords, session cookies, role gate and rate limit. No DB, no network.
process.env.SESSION_SECRET = 'offline-check-secret';
const assert = require('assert/strict');
const { app, reader } = require('../server/db');
const { hashPassword, verifyPassword, setSession, loadUser, requireRole, rateLimit } = require('../server/auth');

const user = { id: 7, username: 'ada', display_name: 'Ada', role: 'admin' };
const queries = [];
app.query = async (sql, params) => {
  queries.push({ sql, params });
  return { rows: params[0] === user.id ? [user] : [] };
};

function cookieJar() {
  return { header: '', setHeader(_name, value) { this.header = value; } };
}
function sidFrom(res) {
  const m = /^sid=([^;]+)/.exec(res.header);
  assert.ok(m, 'setSession did not write a sid cookie');
  return m[1];
}
async function runLoad(cookie) {
  const req = { headers: {} };
  if (cookie != null) req.headers.cookie = cookie;
  let err = 'not-called';
  await loadUser(req, {}, e => { err = e; });
  return { req, err };
}
function call(mw, req) {
  let err = 'not-called';
  let calls = 0;
  mw(req, {}, e => { err = e; calls += 1; });
  return { err, calls };
}

(async () => {
  // hashPassword / verifyPassword
  const stored = hashPassword('right-password');
  assert.equal(verifyPassword('right-password', stored), true);
  assert.equal(verifyPassword('wrong-password', stored), false);
  assert.equal(verifyPassword('right-password', 'bcrypt$salt$hash'), false);
  assert.equal(verifyPassword('right-password', 'scrypt'), false);
  assert.equal(verifyPassword('right-password', 'scrypt$onlysalt'), false);

  // setSession + loadUser
  const res = cookieJar();
  setSession(res, user.id);
  const sid = sidFrom(res);
  {
    const { req, err } = await runLoad(`sid=${sid}`);
    assert.equal(err, undefined);
    assert.deepEqual(req.user, user);
    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /FROM app_users/);
    assert.deepEqual(queries[0].params, [user.id]);
  }
  {
    const [body, sig] = sid.split('.');
    const tamperedBody = `${body[0] === 'A' ? 'B' : 'A'}${body.slice(1)}`;
    const { req, err } = await runLoad(`sid=${tamperedBody}.${sig}`);
    assert.equal(err, undefined);
    assert.equal(req.user, undefined);
  }
  {
    const [body, sig] = sid.split('.');
    const tamperedSig = `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
    const { req, err } = await runLoad(`sid=${body}.${tamperedSig}`);
    assert.equal(err, undefined);
    assert.equal(req.user, undefined);
  }
  {
    const { req, err } = await runLoad('theme=dark');
    assert.equal(err, undefined);
    assert.equal(req.user, undefined);
  }
  {
    const realNow = Date.now;
    const expired = cookieJar();
    Date.now = () => realNow() - 8 * 24 * 3600 * 1000;
    try { setSession(expired, user.id); }
    finally { Date.now = realNow; }
    const before = queries.length;
    const { req, err } = await runLoad(`sid=${sidFrom(expired)}`);
    assert.equal(err, undefined);
    assert.equal(req.user, undefined);
    assert.equal(queries.length, before);
  }

  // requireRole
  const gate = requireRole(['admin', 'manager']);
  assert.equal(call(gate, {}).err.status, 401);
  assert.equal(call(gate, { user: { role: 'staff' } }).err.status, 403);
  {
    const { err, calls } = call(gate, { user: { role: 'manager' } });
    assert.equal(calls, 1);
    assert.equal(err, undefined);
  }

  // rateLimit: keyed by user id, falling back to req.ip
  const limit = rateLimit({ perMinute: 2 });
  const hit = (id, ip) => call(limit, id == null ? { ip } : { user: { id }, ip }).err;
  assert.equal(hit(1, '10.0.0.1'), undefined);
  assert.equal(hit(1, '10.0.0.1'), undefined);
  assert.equal(hit(1, '10.0.0.2').status, 429);
  assert.equal(hit(2, '10.0.0.1'), undefined);
  assert.equal(hit(null, '10.0.0.9'), undefined);
  assert.equal(hit(null, '10.0.0.9'), undefined);
  assert.equal(hit(null, '10.0.0.9').status, 429);
  assert.equal(hit(null, '10.0.0.8'), undefined);

  await app.end();
  await reader.end();
  console.log('auth.check.js ok');
})().catch(e => { console.error(e); process.exit(1); });
