'use strict';
// billing.js - billing lanjutan: auto un-isolir + kuitansi WA otomatis setelah lunas,
// payment gateway online (VA/QRIS/link + webhook), bukti transfer portal, rekonsiliasi mutasi bank.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const core = require('./billing-core');
const gw = require('./payment-gateway');

module.exports = function setupBilling(ctx) {
  const { hooks, app, requireAuth, regionAllowed, dataDir, audit, loadRouters, connectWithCreds, safeClose, rosWrite } = ctx;

  const fail = (res, msg, code) => res.status(code || 400).json({ ok: false, error: (msg && msg.message) || String(msg) });
  const isScoped = (u) => !!u && (u.role !== 'admin' || (u.regions || []).length > 0);
  const canSee = (u, region) => !isScoped(u) || regionAllowed(u, region);
  const adminOnly = (req, res) => {
    if (!req.user || req.user.role !== 'admin') { fail(res, 'Hanya admin yang boleh melakukan aksi ini.', 403); return false; }
    return true;
  };
  const sysReq = (username) => ({ user: { username: username || 'sistem', role: 'admin', regions: [] } });
  const readInv = (invId) => {
    const d = core.readJson(dataDir, 'invoices.json', null);
    if (!d || !Array.isArray(d.items)) return null;
    return d.items.find((x) => x.id === invId || x.code === invId) || null;
  };
  const dueRuleFor = (inv) => (hooks && typeof hooks.packageDueRule === 'function' && inv ? hooks.packageDueRule(inv.profile, inv.region) : null);

  // ============================ Auto un-isolir + kuitansi WA ============================
  hooks.postPaymentSettled = async ({ invoice, payment, username, region, req } = {}) => {
    const out = { unisolir: null, receipt: null };
    const uname = String(username || (invoice && invoice.username) || (payment && payment.username) || '').trim();
    const rg = String(region || (invoice && invoice.region) || (payment && payment.region) || '').trim();
    if (!uname) return out;
    const pol = hooks && typeof hooks.policy === 'function' ? hooks.policy(rg) : null;
    if (pol && pol.autoUnisolir === false) out.unisolir = { skipped: true, reason: 'Auto un-isolir dimatikan di Pengaturan.' };
    else {
      try {
        const ivFile = core.readJson(dataDir, 'invoices.json', null);
        const open = (ivFile && Array.isArray(ivFile.items) ? ivFile.items : []).filter((x) => x.username === uname && (x.status === 'pending' || x.status === 'debt' || x.status === 'expired') && (!x.id || !invoice || x.id !== invoice.id));
        if (open.length) out.unisolir = { skipped: true, reason: `Masih ada ${open.length} tagihan belum lunas.` };
        else {
          let fallback = invoice && invoice.profile ? invoice.profile : '';
          if (!fallback) {
            const paid = (ivFile && Array.isArray(ivFile.items) ? ivFile.items : []).filter((x) => x.username === uname && x.profile).sort((a, b) => String(b.paidAt || b.createdAt || '').localeCompare(String(a.paidAt || a.createdAt || '')));
            if (paid[0]) fallback = paid[0].profile;
          }
          let routers = [];
          try { routers = loadRouters() || []; } catch (e) { routers = []; }
          out.unisolir = await core.autoUnisolir({ dataDir, routers, username: uname, region: rg, connectWithCreds, rosWrite, safeClose, fallbackProfile: fallback });
          if (req && out.unisolir && out.unisolir.changed) audit(req, 'Auto un-isolir', `${uname} -> profil ${out.unisolir.profile} (${out.unisolir.router || ''})`);
        }
      } catch (e) { out.unisolir = { ok: false, changed: false, error: (e && e.message) || String(e) }; }
    }

    if (payment && payment.id) {
      if (pol && pol.autoReceiptWa === false) out.receipt = { sent: false, skipped: true, error: 'Kuitansi WA otomatis dimatikan.' };
      else if (hooks && typeof hooks.sendReceiptByPayment === 'function') {
        try {
          const phone = payment.phone || (invoice && invoice.phone) || '';
          out.receipt = await hooks.sendReceiptByPayment(payment.id, phone);
          if (req && out.receipt && out.receipt.sent) audit(req, 'Kuitansi WA otomatis', `${uname} (${out.receipt.no || ''})`);
        } catch (e) { out.receipt = { sent: false, error: (e && e.message) || String(e) }; }
      }
    }
    core.appendLog(dataDir, 'billing-events.json', {
      at: core.nowIso(), type: 'payment-settled', username: uname, region: rg,
      invoiceId: invoice && invoice.id || '', invoiceCode: invoice && invoice.code || '', paymentId: payment && payment.id || '',
      method: (invoice && invoice.method) || (payment && payment.method) || '', unisolir: out.unisolir, receipt: out.receipt,
    }, 300);
    return out;
  };
  hooks.autoUnisolir = async ({ username, region, fallbackProfile } = {}) => {
    let routers = [];
    try { routers = loadRouters() || []; } catch (e) { routers = []; }
    return core.autoUnisolir({ dataDir, routers, username, region, connectWithCreds, rosWrite, safeClose, fallbackProfile });
  };

  function recordOrder(order) {
    const list = core.readJson(dataDir, 'payment-orders.json', []);
    const arr = Array.isArray(list) ? list : [];
    arr.push(order);
    while (arr.length > 1000) arr.shift();
    core.writeJson(dataDir, 'payment-orders.json', arr);
  }
  function updateOrder(orderId, patch) {
    const arr = core.readJson(dataDir, 'payment-orders.json', []);
    const list = Array.isArray(arr) ? arr : [];
    const x = list.find((o) => o.orderId === orderId);
    if (x) Object.assign(x, patch);
    core.writeJson(dataDir, 'payment-orders.json', list);
    return x;
  }
  function requestOrigin(req) {
    if (process.env.PULSE_PUBLIC_URL) return String(process.env.PULSE_PUBLIC_URL).replace(/\/+$/, '');
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim() || 'https';
    const host = String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
    return `${proto}://${host}`;
  }

  // ============================ Payment gateway ============================
  app.post('/api/invoices/:id/pay-online', requireAuth, async (req, res) => {
    try {
      const inv = readInv(req.params.id);
      if (!inv) return fail(res, 'Invoice tidak ditemukan.', 404);
      if (!canSee(req.user, inv.region)) return fail(res, 'Invoice di luar wilayah akun Anda.', 403);
      if (inv.status === 'paid') return fail(res, 'Invoice ini sudah lunas.');
      if (!gw.availableProviders(dataDir).length) return fail(res, 'Belum ada payment gateway aktif. Atur Duitku/Midtrans/Xendit di menu Integrasi terlebih dahulu.');
      const preferred = req.body && req.body.provider ? req.body.provider : '';
      const pick = gw.pickProvider(dataDir, preferred);
      if (!pick) return fail(res, 'Gateway pembayaran yang dipilih belum dikonfigurasi.');
      const origin = requestOrigin(req);
      const callbackUrl = `${origin}/api/payments/callback/${pick.key}`;
      const out = await gw.createCharge({
        dir: dataDir, provider: pick.key, invoice: inv, customer: { name: inv.name, phone: inv.phone, email: '' },
        callbackUrl, returnUrl: origin + '/', channel: req.body && req.body.channel,
      });
      const order = {
        id: crypto.randomUUID(), orderId: out.orderId, invoiceId: inv.id, invoiceCode: inv.code,
        username: inv.username, name: inv.name || '', phone: inv.phone || '', region: inv.region || '',
        provider: pick.key, providerLabel: pick.label, amount: out.amount,
        status: 'pending', payUrl: out.payUrl || '', vaNumber: out.vaNumber || '', qrString: out.qrString || '',
        providerRef: out.providerRef || '', expiresAt: out.expiresAt || '', createdAt: core.nowIso(), paidAt: '',
      };
      recordOrder(order);
      audit(req, 'Buat pembayaran online', `${inv.code} ${pick.label} ${core.rp(order.amount)}`);
      res.json({ ok: true, data: order });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/payment-orders/:orderId', requireAuth, (req, res) => {
    const arr = core.readJson(dataDir, 'payment-orders.json', []);
    const o = (Array.isArray(arr) ? arr : []).find((x) => x.orderId === req.params.orderId);
    if (!o) return fail(res, 'Transaksi tidak ditemukan.', 404);
    if (!canSee(req.user, o.region)) return fail(res, 'Di luar wilayah akun Anda.', 403);
    res.json({ ok: true, data: o });
  });

  app.get('/api/payment-orders', requireAuth, (req, res) => {
    const arr = core.readJson(dataDir, 'payment-orders.json', []);
    const list = (Array.isArray(arr) ? arr : []).filter((x) => canSee(req.user, x.region)).slice().reverse().slice(0, 200);
    res.json({ ok: true, data: list, gateways: gw.availableProviders(dataDir).map((k) => ({ key: k, label: gw.LABELS[k] })) });
  });

  async function handleCallback(provider, headers, body, res) {
    const key = String(provider || '').toLowerCase();
    const ack = (code, obj) => {
      if (key === 'duitku') { res.status(code === 200 ? 200 : code).type('text/plain').send(code === 200 ? 'OK' : (obj && obj.error) || 'ERROR'); return; }
      res.status(code).json(obj || { ok: code === 200 });
    };
    const cfg = gw.providerConfig(dataDir, key);
    const v = gw.verifyCallback(key, headers, body, cfg);
    if (!v.valid) {
      core.appendLog(dataDir, 'billing-events.json', { at: core.nowIso(), type: 'callback-invalid', provider: key, error: v.error, body }, 300);
      return ack(401, { ok: false, error: v.error || 'Callback tidak valid.' });
    }
    if (!v.paid) {
      core.appendLog(dataDir, 'billing-events.json', { at: core.nowIso(), type: 'callback-pending', provider: key, orderId: v.orderId, status: v.status }, 300);
      return ack(200, { ok: true, received: true });
    }
    const arr = core.readJson(dataDir, 'payment-orders.json', []);
    const list = Array.isArray(arr) ? arr : [];
    const order = list.find((o) => o.orderId === v.orderId);
    if (!order) {
      core.appendLog(dataDir, 'billing-events.json', { at: core.nowIso(), type: 'callback-unknown', provider: key, orderId: v.orderId, amount: v.amount }, 300);
      return ack(404, { ok: false, error: 'Order tidak ditemukan.' });
    }
    if (order.status === 'paid') return ack(200, { ok: true, already: true });
    if (v.amount && Math.round(v.amount) !== Math.round(order.amount)) {
      core.appendLog(dataDir, 'billing-events.json', { at: core.nowIso(), type: 'callback-amount-mismatch', provider: key, orderId: v.orderId, expect: order.amount, got: v.amount }, 300);
      return ack(400, { ok: false, error: 'Nominal callback tidak cocok.' });
    }
    const inv = readInv(order.invoiceId);
    if (!inv) return ack(404, { ok: false, error: 'Invoice tidak ditemukan.' });
    const pay = core.markInvoicePaid(dataDir, inv.id, {
      method: 'Online ' + (order.providerLabel || gw.LABELS[key] || key), date: core.todayIso(),
      note: `Pembayaran online ${order.providerLabel || key} ${order.orderId}`, by: 'gateway', amount: order.amount,
      dueRule: dueRuleFor(inv), provider: key, providerRef: v.providerRef || order.providerRef || '',
    });
    if (!pay.ok) {
      core.appendLog(dataDir, 'billing-events.json', { at: core.nowIso(), type: 'callback-settle-failed', provider: key, orderId: v.orderId, error: pay.error }, 300);
      return ack(500, { ok: false, error: pay.error });
    }
    updateOrder(order.orderId, { status: 'paid', paidAt: core.nowIso(), providerRef: v.providerRef || order.providerRef || '', paymentId: pay.payment ? pay.payment.id : '', invoiceId: inv.id });
    let settled = null;
    if (!pay.already && pay.payment) {
      try { settled = await hooks.postPaymentSettled({ invoice: pay.invoice || inv, payment: pay.payment, username: order.username, region: order.region }); } catch (e) { settled = { error: (e && e.message) || String(e) }; }
    }
    audit(sysReq('gateway'), 'Pembayaran online lunas', `${order.orderId} ${inv.code} ${(order.providerLabel || key)} ${core.rp(order.amount)}`);
    core.appendLog(dataDir, 'billing-events.json', { at: core.nowIso(), type: 'callback-paid', provider: key, orderId: order.orderId, invoiceCode: inv.code, amount: order.amount, settled }, 300);
    return ack(200, { ok: true });
  }

  // Callback publik (tanpa sesi web). Didaftarkan di PUBLIC_AUTH_PATHS server.js.
  const cbParsers = [express.urlencoded({ extended: false, limit: '256kb' }), express.json({ limit: '256kb' })];
  app.post('/api/payments/callback/:provider', cbParsers, async (req, res) => {
    try { await handleCallback(req.params.provider, req.headers, req.body || {}, res); }
    catch (e) { try { res.status(500).json({ ok: false, error: (e && e.message) || String(e) }); } catch (_) { /* abaikan */ } }
  });

  // ============================ Bukti transfer dari portal ============================
  const PROOF_FILE = 'payment-proofs.json';
  const proofList = () => { const l = core.readJson(dataDir, PROOF_FILE, []); return Array.isArray(l) ? l : []; };
  const proofSave = (l) => core.writeJson(dataDir, PROOF_FILE, l);
  const proofDir = path.join(dataDir, 'payment-proofs');

  app.get('/api/payment-proofs', requireAuth, (req, res) => {
    const list = proofList().filter((x) => canSee(req.user, x.region)).slice().sort((a, b) => String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || '')));
    res.json({ ok: true, data: list, summary: { menunggu: list.filter((x) => x.status === 'menunggu').length, disetujui: list.filter((x) => x.status === 'disetujui').length, ditolak: list.filter((x) => x.status === 'ditolak').length } });
  });

  app.get('/api/payment-proofs/:id/file', requireAuth, (req, res) => {
    const p = proofList().find((x) => x.id === req.params.id);
    if (!p) return fail(res, 'Bukti pembayaran tidak ditemukan.', 404);
    if (!canSee(req.user, p.region)) return fail(res, 'Di luar wilayah akun Anda.', 403);
    const f = path.join(proofDir, path.basename(String(p.file || '')));
    if (!fs.existsSync(f)) return fail(res, 'File bukti tidak ditemukan di server.', 404);
    res.setHeader('Content-Type', p.mime || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `inline; filename="${path.basename(f)}"`);
    fs.createReadStream(f).pipe(res);
  });

  app.post('/api/payment-proofs/:id/approve', requireAuth, async (req, res) => {
    if (!adminOnly(req, res)) return;
    try {
      const list = proofList(); const p = list.find((x) => x.id === req.params.id);
      if (!p) return fail(res, 'Bukti pembayaran tidak ditemukan.', 404);
      if (!canSee(req.user, p.region)) return fail(res, 'Di luar wilayah akun Anda.', 403);
      if (p.status !== 'menunggu') return fail(res, `Bukti ini sudah ${p.status}.`);
      const inv = readInv(p.invoiceId) || readInv(p.invoiceCode || '');
      if (!inv) return fail(res, 'Invoice untuk bukti ini tidak ditemukan.', 404);
      const b = req.body || {};
      const method = String(b.method || 'Transfer Manual').trim().slice(0, 30) || 'Transfer Manual';
      const pay = core.markInvoicePaid(dataDir, inv.id, {
        method, date: b.date || core.todayIso(), note: b.note || `Bukti transfer portal ${p.id}`, by: req.user.username,
        amount: inv.total, dueRule: dueRuleFor(inv), provider: 'portal-proof', providerRef: p.id,
      });
      if (!pay.ok) return fail(res, pay.error);
      p.status = 'disetujui'; p.approvedAt = core.nowIso(); p.approvedBy = req.user.username; p.method = method; p.paymentId = pay.payment ? pay.payment.id : ''; p.reason = '';
      proofSave(list);
      let settled = null;
      if (!pay.already && pay.payment) settled = await hooks.postPaymentSettled({ invoice: pay.invoice || inv, payment: pay.payment, username: inv.username, region: inv.region, req });
      audit(req, 'Setujui bukti bayar', `${p.username} ${inv.code} ${core.rp(inv.total)}`);
      res.json({ ok: true, data: p, invoice: pay.invoice || inv, settled });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/payment-proofs/:id/reject', requireAuth, (req, res) => {
    if (!adminOnly(req, res)) return;
    const list = proofList(); const p = list.find((x) => x.id === req.params.id);
    if (!p) return fail(res, 'Bukti pembayaran tidak ditemukan.', 404);
    if (!canSee(req.user, p.region)) return fail(res, 'Di luar wilayah akun Anda.', 403);
    if (p.status !== 'menunggu') return fail(res, `Bukti ini sudah ${p.status}.`);
    p.status = 'ditolak'; p.rejectedAt = core.nowIso(); p.rejectedBy = req.user.username; p.reason = String((req.body && req.body.reason) || '').trim().slice(0, 200);
    proofSave(list);
    audit(req, 'Tolak bukti bayar', `${p.username} ${p.invoiceCode || ''}${p.reason ? ' - ' + p.reason : ''}`);
    res.json({ ok: true, data: p });
  });

  // ============================ Rekonsiliasi mutasi bank ============================
  const RECON_FILE = 'reconciliation.json';
  const reconList = () => { const l = core.readJson(dataDir, RECON_FILE, []); return Array.isArray(l) ? l : []; };
  const reconSave = (l) => core.writeJson(dataDir, RECON_FILE, l);

  function openInvoices() {
    const d = core.readJson(dataDir, 'invoices.json', null);
    return d && Array.isArray(d.items) ? d.items.filter((x) => x.status !== 'paid' && x.status !== 'cancelled') : [];
  }
  function matchInvoice(row) {
    const open = openInvoices();
    const desc = String(row.description || '').toLowerCase();
    const byCode = open.filter((inv) => inv.code && desc.includes(String(inv.code).toLowerCase()));
    if (byCode.length) {
      const exact = byCode.find((inv) => Math.round(Number(inv.total)) === Math.round(row.amount));
      if (exact) return { invoice: exact, type: 'kode+nominal' };
      return { error: `Kode invoice ${byCode[0].code} ada di mutasi tetapi nominal tidak cocok (tagihan ${core.rp(byCode[0].total)}).` };
    }
    const byAmount = open.filter((inv) => Math.round(Number(inv.total)) === Math.round(row.amount));
    if (byAmount.length === 1) return { invoice: byAmount[0], type: 'nominal' };
    if (byAmount.length > 1) return { error: `Ada ${byAmount.length} invoice terbuka dengan nominal sama.` };
    return { error: 'Tidak ada invoice terbuka dengan nominal yang cocok.' };
  }

  async function settleReconEntry(entry, inv, req, matchType) {
    const label = String(entry.provider || 'bank').toUpperCase();
    const pay = core.markInvoicePaid(dataDir, inv.id, {
      method: 'Transfer ' + label, date: entry.date || core.todayIso(),
      note: `Rekonsiliasi ${label} ${entry.ref || ''}`.trim().slice(0, 180), by: req.user.username, amount: entry.amount,
      dueRule: dueRuleFor(inv), provider: 'recon-' + String(entry.provider || 'bank'), providerRef: entry.ref || '',
    });
    if (!pay.ok) { entry.status = 'unmatched'; entry.note = pay.error; return { ok: false, error: pay.error }; }
    entry.status = 'matched'; entry.invoiceId = inv.id; entry.invoiceCode = inv.code; entry.region = inv.region || '';
    entry.paymentId = pay.payment ? pay.payment.id : ''; entry.matchType = matchType; entry.matchedAt = core.nowIso(); entry.matchedBy = req.user.username; entry.note = '';
    if (!pay.already && pay.payment) {
      try { entry.settled = await hooks.postPaymentSettled({ invoice: pay.invoice || inv, payment: pay.payment, username: inv.username, region: inv.region, req }); } catch (e) { entry.settled = { error: (e && e.message) || String(e) }; }
    }
    return { ok: true };
  }

  app.post('/api/reconciliation/import', requireAuth, async (req, res) => {
    if (!adminOnly(req, res)) return;
    try {
      const b = req.body || {};
      const provider = String(b.provider || 'bank').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20) || 'bank';
      let rows = Array.isArray(b.rows) ? b.rows : null;
      let parseMeta = null;
      if (!rows) {
        const parsed = core.parseBankCsv(b.csv || '', provider);
        if (parsed.error) return fail(res, parsed.error, 400);
        rows = parsed.rows; parseMeta = { skipped: parsed.skipped, delimiter: parsed.delimiter, header: parsed.header };
      }
      if (!rows.length) return fail(res, 'Tidak ada baris mutasi masuk yang bisa dibaca. Periksa format CSV bank.', 400);
      rows = rows.map((r) => ({
        date: /^\d{4}-\d{2}-\d{2}$/.test(String(r.date || '')) ? r.date : (r.date || core.todayIso()),
        amount: Math.round(Number(r.amount) || 0),
        description: String(r.description || '').trim().slice(0, 240),
        ref: String(r.ref || '').trim().slice(0, 100),
      })).filter((r) => r.amount > 0).map((r) => ({ ...r, id: r.id || core.rowHash(provider, r) }));
      const entries = reconList();
      const seen = new Set(entries.map((e) => e.rowId));
      const added = [];
      let matched = 0, unmatched = 0, duplicate = 0;
      for (const r of rows) {
        if (seen.has(r.id)) { duplicate++; continue; }
        seen.add(r.id);
        const entry = {
          id: crypto.randomUUID(), rowId: r.id, provider, date: r.date, amount: r.amount, description: r.description,
          ref: r.ref, status: 'unmatched', invoiceId: '', invoiceCode: '', region: '', paymentId: '', matchType: '',
          note: '', createdAt: core.nowIso(), by: req.user.username,
        };
        const m = matchInvoice(r);
        if (m.invoice) entry.region = m.invoice.region || '';
        if (!m.invoice || !canSee(req.user, m.invoice.region)) {
          entry.note = m.error || 'Invoice di luar wilayah akun Anda.';
          unmatched++;
        } else {
          const out = await settleReconEntry(entry, m.invoice, req, 'auto-' + m.type);
          if (out.ok) matched++; else unmatched++;
        }
        entries.push(entry); added.push(entry);
      }
      reconSave(entries);
      audit(req, 'Rekonsiliasi bank', `${provider.toUpperCase()}: ${matched} cocok, ${unmatched} belum cocok, ${duplicate} duplikat`);
      res.json({ ok: true, summary: { rows: rows.length, matched, unmatched, duplicate, ...(parseMeta || {}) }, data: added });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/reconciliation', requireAuth, (req, res) => {
    const list = reconList().filter((e) => !e.region || canSee(req.user, e.region)).slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const status = String(req.query.status || '').trim();
    const filtered = status ? list.filter((e) => e.status === status) : list;
    res.json({ ok: true, data: filtered.slice(0, 500), summary: { total: list.length, matched: list.filter((e) => e.status === 'matched').length, unmatched: list.filter((e) => e.status === 'unmatched').length } });
  });

  app.post('/api/reconciliation/:id/match', requireAuth, async (req, res) => {
    if (!adminOnly(req, res)) return;
    try {
      const entries = reconList(); const entry = entries.find((e) => e.id === req.params.id);
      if (!entry) return fail(res, 'Baris rekonsiliasi tidak ditemukan.', 404);
      if (entry.status === 'matched') return fail(res, 'Baris ini sudah cocok dengan invoice.');
      const inv = readInv(String((req.body && req.body.invoiceId) || ''));
      if (!inv) return fail(res, 'Invoice tidak ditemukan.', 404);
      if (!canSee(req.user, inv.region)) return fail(res, 'Invoice di luar wilayah akun Anda.', 403);
      const out = await settleReconEntry(entry, inv, req, 'manual');
      if (!out.ok) return fail(res, out.error);
      reconSave(entries);
      audit(req, 'Cocokkan mutasi manual', `${entry.provider.toUpperCase()} ${core.rp(entry.amount)} -> ${inv.code}`);
      res.json({ ok: true, data: entry });
    } catch (e) { fail(res, e); }
  });
};
