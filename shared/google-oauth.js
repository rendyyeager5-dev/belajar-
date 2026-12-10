'use strict';
// Login Google (OAuth 2.0 authorization code + PKCE), tanpa dependensi npm. Dipakai member-area dan web jualan.
// Memakai req/res bawaan Node (juga cocok dengan express).
//
//   const g = require('../shared/google-oauth')({ clientId, clientSecret, redirectUri, cookiePath: '/auth/google' });
//   g.enabled                          true bila clientId, clientSecret, redirectUri terisi
//   g.begin(req, https)  -> { location, cookie }     arahkan browser ke location, set cookie
//   g.finish(req, query) -> Promise<{ email, name }> melempar Error dengan .code: denied | state | gagal
//   g.clearCookie                       header Set-Cookie untuk menghapus cookie sementara
const crypto = require('crypto');

module.exports = function createGoogle(o) {
  const clientId = o.clientId || '', clientSecret = o.clientSecret || '', redirectUri = o.redirectUri || '';
  const cookiePath = o.cookiePath || '/auth/google';
  const AUTH = o.authUrl || process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
  const TOKEN = o.tokenUrl || process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
  const same = (a, b) => { const h = (x) => crypto.createHash('sha256').update(String(x)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
  const fail = (code, msg) => Object.assign(new Error(msg || code), { code });

  const clearCookie = `pag=; HttpOnly; SameSite=Lax; Path=${cookiePath}; Max-Age=0`;

  function begin(req, https) {
    const state = crypto.randomBytes(16).toString('hex'), ver = crypto.randomBytes(32).toString('base64url');
    const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email profile', state,
      code_challenge: crypto.createHash('sha256').update(ver).digest('base64url'), code_challenge_method: 'S256', prompt: 'select_account' });
    // SameSite=Lax: cookie harus ikut saat Google mengarahkan balik ke callback
    return { location: AUTH + '?' + q, cookie: `pag=${state}.${ver}; HttpOnly; SameSite=Lax; Path=${cookiePath}; Max-Age=600${https ? '; Secure' : ''}` };
  }

  async function finish(req, query) {
    if (query.get('error')) throw fail('denied');
    const ck = /(?:^|;\s*)pag=([a-f0-9]{32})\.([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie || '');
    const st = query.get('state') || '', code = query.get('code') || '';
    if (!ck || !code || !st || !same(st, ck[1])) throw fail('state');
    let c;
    try {
      const r = await fetch(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(10000),
        body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: ck[2] }) });
      const d = await r.json();
      if (!r.ok || !d.id_token) throw new Error('token ' + r.status);
      c = JSON.parse(Buffer.from(String(d.id_token).split('.')[1], 'base64url').toString()); // diterima langsung dari Google lewat HTTPS
    } catch (e) { throw fail('gagal', e.message); }
    if (c.aud !== clientId || !['https://accounts.google.com', 'accounts.google.com'].includes(c.iss) || !(c.exp * 1000 > Date.now())) throw fail('gagal', 'id_token tidak valid');
    if (c.email_verified !== true || !/^\S+@\S+\.\S+$/.test(String(c.email || ''))) throw fail('gagal', 'email belum terverifikasi di Google');
    return { email: String(c.email).toLowerCase(), name: String(c.name || '').slice(0, 80) };
  }

  return { enabled: !!(clientId && clientSecret && redirectUri), begin, finish, clearCookie };
};
