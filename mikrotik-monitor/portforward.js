'use strict';
// Modul Port Forwarding Pulse — meneruskan pengelolaan nftables VPS ke host agent.
// by pulse app
const fs = require('fs');
const path = require('path');

module.exports = function setup(ctx) {
  const { app, dataDir, audit } = ctx;
  const AGENT = String(process.env.PULSE_HOST_AGENT || 'http://172.17.0.1:4310').replace(/\/+$/, '');
  const fail = (res, code, error) => res.status(code).json({ ok: false, error });

  function token() {
    const env = String(process.env.PULSE_HOST_TOKEN || '').trim();
    if (env) return env;
    const files = [path.join(dataDir, 'host-agent.token'), '/opt/pulse-app/host-agent/token.txt'];
    for (const p of files) {
      try {
        const t = fs.readFileSync(p, 'utf8').trim();
        if (t) return t;
      } catch (e) { /* coba berkas berikutnya */ }
    }
    return '';
  }

  // Port forwarding menyentuh jaringan VPS, jadi hanya admin penuh / owner.
  const allowed = (req) => !!req.user && req.user.role === 'admin'
    && (req.user.owner === true || !((req.user.regions || []).length));

  async function call(method, p, body) {
    const t = token();
    if (!t) return { status: 500, data: { ok: false, error: 'Token host agent belum disiapkan di server.' } };
    try {
      const r = await fetch(AGENT + p, {
        method,
        headers: { 'Content-Type': 'application/json', 'x-pulse-token': t },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let data;
      try { data = await r.json(); } catch (e) { data = { ok: false, error: 'Balasan host agent tidak valid.' }; }
      return { status: r.status, data };
    } catch (e) {
      return { status: 502, data: { ok: false, error: 'Host agent tidak bisa dihubungi (port forwarding tidak tersedia).' } };
    }
  }

  const guard = (req, res) => {
    if (!allowed(req)) {
      fail(res, 403, 'Port forwarding hanya bisa dikelola admin penuh (tanpa batas wilayah).');
      return false;
    }
    return true;
  };

  app.get('/api/portforwards', async (req, res) => {
    if (!guard(req, res)) return;
    const r = await call('GET', '/rules');
    res.status(r.status).json(r.data);
  });

  app.post('/api/portforwards', async (req, res) => {
    if (!guard(req, res)) return;
    const r = await call('POST', '/rules', req.body || {});
    if (r.data && r.data.ok) audit(req, 'Port forwarding: tambah', `${r.data.data.label} → ${r.data.data.destIp}:${r.data.data.destPort} (publik ${r.data.data.listenPort})`);
    res.status(r.status).json(r.data);
  });

  app.put('/api/portforwards/:id', async (req, res) => {
    if (!guard(req, res)) return;
    const id = String(req.params.id || '');
    if (!/^[A-Za-z0-9_]+$/.test(id)) return fail(res, 400, 'ID aturan tidak valid.');
    const r = await call('PUT', `/rules/${encodeURIComponent(id)}`, req.body || {});
    if (r.data && r.data.ok) audit(req, 'Port forwarding: ubah', `${r.data.data.label} → ${r.data.data.destIp}:${r.data.data.destPort} (publik ${r.data.data.listenPort})`);
    res.status(r.status).json(r.data);
  });

  app.delete('/api/portforwards/:id', async (req, res) => {
    if (!guard(req, res)) return;
    const id = String(req.params.id || '');
    if (!/^[A-Za-z0-9_]+$/.test(id)) return fail(res, 400, 'ID aturan tidak valid.');
    const r = await call('DELETE', `/rules/${encodeURIComponent(id)}`);
    if (r.data && r.data.ok) audit(req, 'Port forwarding: hapus', id);
    res.status(r.status).json(r.data);
  });

  app.post('/api/portforwards/apply', async (req, res) => {
    if (!guard(req, res)) return;
    const r = await call('POST', '/apply');
    if (r.data && r.data.ok) audit(req, 'Port forwarding: terapkan ulang', `${(r.data.data || []).length} aturan`);
    res.status(r.status).json(r.data);
  });
};
