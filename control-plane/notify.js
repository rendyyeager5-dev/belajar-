'use strict';
// Notifikasi control plane: WhatsApp (API gateway generik {target,message}) + email (SMTP), tanpa dependensi npm.
// Pesan masuk tabel `outbox`, dikirim worker tiap 30 dtk, gagal diulang sampai 5x. Tanpa konfigurasi = tidak ada yang dikirim (aman).
//
// Env WhatsApp: WA_API_URL, WA_API_KEY, WA_AUTH_HEADER=Authorization, WA_AUTH_PREFIX='', WA_TARGET_FIELD=target, WA_MESSAGE_FIELD=message, WA_CONTENT_TYPE=json|form
// Env email:    SMTP_HOST, SMTP_PORT=465, SMTP_SECURE=true (465 = TLS langsung; false = STARTTLS, mis. 587), SMTP_USER, SMTP_PASS, SMTP_FROM
const net = require('net');
const tls = require('tls');

const clean = (s) => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').trim();
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const normPhone = (p) => { let n = String(p || '').replace(/\D/g, ''); if (n.startsWith('0')) n = '62' + n.slice(1); return /^628\d{7,12}$/.test(n) ? n : ''; };

function mkReader(s) {
  let buf = '', waiter = null;
  const check = () => {
    if (!waiter) return;
    const lines = buf.split('\r\n');
    for (let i = 0; i < lines.length - 1; i++) {
      if (/^\d{3}( |$)/.test(lines[i])) {
        const resp = lines.slice(0, i + 1).join('\n'); buf = lines.slice(i + 1).join('\r\n');
        const w = waiter; waiter = null; return w.res(resp);
      }
    }
  };
  s.on('data', (d) => { buf += d.toString('utf8'); check(); });
  s.on('error', (e) => { if (waiter) { const w = waiter; waiter = null; w.rej(e); } });
  s.on('close', () => { if (waiter) { const w = waiter; waiter = null; w.rej(new Error('koneksi SMTP ditutup')); } });
  return { read: () => new Promise((res, rej) => { waiter = { res, rej }; check(); }) };
}
const connect = (o) => new Promise((res, rej) => {
  const s = o.secure ? tls.connect({ host: o.host, port: o.port, servername: o.host }) : net.connect(o.port, o.host);
  s.setTimeout(20000, () => s.destroy(new Error('SMTP timeout')));
  s.once('error', rej); s.once(o.secure ? 'secureConnect' : 'connect', () => { s.removeListener('error', rej); res(s); });
});

async function smtpSend(o, to, subject, text) {
  let s = await connect(o), r = mkReader(s);
  const expect = async (code) => { const x = await r.read(); if (!x.startsWith(String(code)) && !x.split('\n').some((l) => l.startsWith(code + ' '))) throw new Error('SMTP ' + x.slice(0, 120)); return x; };
  const cmd = async (line, code) => { s.write(line + '\r\n'); return expect(code); };
  try {
    await expect(220);
    const ehlo = await cmd('EHLO pulse-cloud', 250);
    if (!o.secure && o.starttls && /STARTTLS/i.test(ehlo)) {
      await cmd('STARTTLS', 220);
      s = tls.connect({ socket: s, servername: o.host }); await new Promise((res, rej) => { s.once('secureConnect', res); s.once('error', rej); });
      r = mkReader(s); await cmd('EHLO pulse-cloud', 250);
    }
    if (o.user) { await cmd('AUTH LOGIN', 334); await cmd(b64(o.user), 334); await cmd(b64(o.pass || ''), 235); }
    const from = clean(o.from).replace(/^.*<(.+)>.*$/, '$1');
    await cmd('MAIL FROM:<' + from + '>', 250);
    await cmd('RCPT TO:<' + clean(to) + '>', 250);
    await cmd('DATA', 354);
    const body = b64(text).match(/.{1,76}/g).join('\r\n');
    const msg = ['From: ' + clean(o.from), 'To: ' + clean(to), 'Subject: =?UTF-8?B?' + b64(clean(subject)) + '?=', 'Date: ' + new Date().toUTCString(), 'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', body].join('\r\n');
    s.write(msg + '\r\n.\r\n'); await expect(250);
    s.write('QUIT\r\n');
  } finally { s.destroy(); }
}

async function waSend(env, to, text) {
  const headers = {}; if (env.WA_API_KEY) headers[env.WA_AUTH_HEADER || 'Authorization'] = (env.WA_AUTH_PREFIX || '') + env.WA_API_KEY;
  const payload = { [env.WA_TARGET_FIELD || 'target']: to, [env.WA_MESSAGE_FIELD || 'message']: text };
  let body;
  if (String(env.WA_CONTENT_TYPE).toLowerCase() === 'form') { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(payload).toString(); }
  else { headers['Content-Type'] = 'application/json'; body = JSON.stringify(payload); }
  const r = await fetch(env.WA_API_URL, { method: 'POST', headers, body, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('WA API HTTP ' + r.status);
  // Fonnte (dan beberapa gateway lain) membalas HTTP 200 walau gagal: {"status":false,"reason":"..."}
  let j = null; try { j = await r.json(); } catch (e) { /* bukan JSON: anggap berhasil */ }
  if (j && typeof j === 'object' && (j.status === false || j.status === 'false')) throw new Error('WA API: ' + clean(j.reason || j.message || 'ditolak').slice(0, 120));
}

module.exports = function notify({ db, env = process.env, log = console }) {
  db.exec(`CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT, channel TEXT NOT NULL, to_addr TEXT NOT NULL, subject TEXT, body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL, sent_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status);`);
  const waOn = !!env.WA_API_URL;
  const smtp = env.SMTP_HOST && env.SMTP_FROM ? { host: env.SMTP_HOST, port: parseInt(env.SMTP_PORT, 10) || 465, secure: String(env.SMTP_SECURE || (env.SMTP_PORT && env.SMTP_PORT !== '465' ? 'false' : 'true')).toLowerCase() !== 'false', starttls: true, user: env.SMTP_USER, pass: env.SMTP_PASS, from: env.SMTP_FROM } : null;
  const ins = db.prepare('INSERT INTO outbox(tenant_id,channel,to_addr,subject,body,created_at) VALUES(?,?,?,?,?,?)');

  // antre pesan ke tenant (WA bila ada nomor valid, email bila ada alamat). Mengembalikan jumlah pesan yang diantre.
  function send(t, subject, text) {
    let n = 0; const now = Date.now();
    const ph = normPhone(t.phone);
    if (waOn && ph) { ins.run(t.id, 'wa', ph, null, text, now); n++; }
    if (smtp && t.email && /^\S+@\S+\.\S+$/.test(t.email)) { ins.run(t.id, 'email', clean(t.email), subject, text, now); n++; }
    return n;
  }
  let busy = false;
  async function flush() {
    if (busy) return; busy = true;
    try {
      const rows = db.prepare("SELECT * FROM outbox WHERE status='pending' AND attempts<5 ORDER BY id LIMIT 20").all();
      for (const m of rows) {
        try {
          if (m.channel === 'wa') await waSend(env, m.to_addr, m.body); else if (smtp) await smtpSend(smtp, m.to_addr, m.subject, m.body); else throw new Error('SMTP belum dikonfigurasi');
          db.prepare("UPDATE outbox SET status='sent', attempts=attempts+1, sent_at=?, last_error=NULL WHERE id=?").run(Date.now(), m.id);
        } catch (e) {
          const a = m.attempts + 1;
          db.prepare('UPDATE outbox SET attempts=?, status=?, last_error=? WHERE id=?').run(a, a >= 5 ? 'failed' : 'pending', String(e.message).slice(0, 200), m.id);
          log.error('[notify] gagal kirim #' + m.id + ' (' + m.channel + '):', e.message);
        }
      }
    } finally { busy = false; }
  }
  // kirim langsung (tanpa antrean/ulang), untuk kode OTP yang cepat kedaluwarsa. Melempar error bila gagal.
  async function sendNow(phone, text) {
    if (!waOn) throw new Error('WA belum dikonfigurasi');
    const ph = normPhone(phone); if (!ph) throw new Error('Nomor WA tidak valid');
    await waSend(env, ph, text);
  }
  const timer = setInterval(flush, 30000); timer.unref();
  setTimeout(flush, 3000).unref();
  return { send, sendNow, normPhone, flush, enabled: { wa: waOn, email: !!smtp }, recent: (n = 100) => db.prepare('SELECT id,tenant_id,channel,to_addr,subject,status,attempts,last_error,created_at,sent_at FROM outbox ORDER BY id DESC LIMIT ?').all(n) };
};
module.exports.smtpSend = smtpSend;
