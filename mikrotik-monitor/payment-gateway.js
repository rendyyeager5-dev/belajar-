'use strict';
// payment-gateway.js - adapter payment gateway (Duitku / Midtrans / Xendit).
// Konfigurasi dibaca dari data/integrations.json (menu Integrasi panel).
const crypto = require('crypto');
const core = require('./billing-core');

const LABELS = { duitku: 'Duitku', midtrans: 'Midtrans', xendit: 'Xendit' };
const GATEWAYS = ['duitku', 'midtrans', 'xendit'];

function integrations(dir) {
  const d = core.readJson(dir, 'integrations.json', null);
  return d && typeof d === 'object' ? d : {};
}
function rawProvider(dir, key) {
  const all = integrations(dir);
  const p = all.providers && all.providers[key];
  if (!p || p.enabled === false) return null;
  return p.config && typeof p.config === 'object' ? { ...p.config } : {};
}
function providerConfig(dir, key) {
  if (!GATEWAYS.includes(key)) return null;
  const c = rawProvider(dir, key);
  if (!c) return null;
  const cfg = { ...c };
  if (key === 'duitku') {
    if (!cfg.merchantCode || !cfg.apiKey) return null;
    cfg.baseUrl = String(cfg.baseUrl || 'https://api-prod.duitku.com').replace(/\/+$/, '');
  } else if (key === 'midtrans') {
    if (!cfg.serverKey) return null;
    cfg.baseUrl = String(cfg.baseUrl || 'https://app.midtrans.com').replace(/\/+$/, '');
  } else if (key === 'xendit') {
    if (!cfg.apiKey) return null;
    cfg.baseUrl = String(cfg.baseUrl || 'https://api.xendit.co').replace(/\/+$/, '');
  }
  return cfg;
}
function availableProviders(dir) {
  return GATEWAYS.filter((k) => !!providerConfig(dir, k));
}
function methodConfig(dir) {
  const c = rawProvider(dir, 'payment-method') || {};
  return c;
}
function manualTransfer(dir) {
  const c = rawProvider(dir, 'manual-transfer') || {};
  const out = [];
  if (c.bankName || c.accountNumber || c.accountName) {
    out.push([c.bankName || 'Transfer Bank', c.accountNumber || '', c.accountName ? 'a.n. ' + c.accountName : ''].filter(Boolean).join(' '));
  }
  if (c.notes) out.push(String(c.notes));
  return out.join('\n');
}
function pickProvider(dir, preferred) {
  const method = methodConfig(dir);
  const cand = [preferred, method.invoiceGateway, ...GATEWAYS].filter(Boolean).map((x) => String(x).toLowerCase());
  for (const k of cand) {
    if (!GATEWAYS.includes(k)) continue;
    const cfg = providerConfig(dir, k);
    if (cfg) return { key: k, label: LABELS[k], cfg };
  }
  return null;
}

async function httpJson(url, opts, ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms || 20000);
  try {
    const r = await fetch(url, { ...(opts || {}), signal: ac.signal });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
    return { ok: r.ok, status: r.status, data, text };
  } catch (e) {
    throw new Error(e && e.name === 'AbortError' ? 'Gateway pembayaran tidak merespons (timeout).' : `Tidak bisa menghubungi gateway pembayaran: ${(e && e.message) || e}`);
  } finally {
    clearTimeout(timer);
  }
}
const md5 = (s) => crypto.createHash('md5').update(String(s)).digest('hex');
const safeEmail = (s) => {
  const e = String(s || '').trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return e;
  return 'pelanggan@pulse.local';
};
const safePhone = (s) => {
  let n = String(s || '').replace(/\D/g, '');
  if (!n) return '0800000000';
  if (n.startsWith('0')) n = '62' + n.slice(1);
  return n;
};

async function createCharge(args) {
  const { dir, provider, invoice, customer, callbackUrl, returnUrl, channel } = args || {};
  const key = String(provider || '').toLowerCase();
  const cfg = providerConfig(dir, key);
  if (!cfg) throw new Error(`Gateway ${LABELS[key] || provider} belum dikonfigurasi atau dinonaktifkan di menu Integrasi.`);
  const amount = Math.round(Number(invoice && invoice.total) || 0);
  if (!(amount > 0)) throw new Error('Total invoice tidak valid untuk pembayaran online.');
  const orderId = String(invoice.code || invoice.id || 'INV').replace(/[^A-Za-z0-9-]/g, '').slice(0, 28) + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const name = String((customer && customer.name) || invoice.name || invoice.username || 'Pelanggan').slice(0, 80);
  const email = safeEmail((customer && customer.email) || `${String(invoice.username || 'pelanggan').replace(/[^A-Za-z0-9._-]/g, '') || 'pelanggan'}@pelanggan.pulse.local`);
  const phone = safePhone((customer && customer.phone) || invoice.phone || '');

  if (key === 'duitku') {
    const base = cfg.baseUrl;
    const method = String(channel || cfg.paymentMethod || 'BC').trim();
    const sig = md5(cfg.merchantCode + orderId + amount + cfg.apiKey);
    const body = {
      merchantCode: cfg.merchantCode,
      paymentAmount: amount,
      paymentMethod: method,
      merchantOrderId: orderId,
      productDetails: ('Tagihan internet ' + (invoice.code || '')).slice(0, 100),
      email,
      phoneNumber: phone,
      customerVaName: name,
      callbackUrl,
      returnUrl: returnUrl || callbackUrl,
      expiryPeriod: 60,
      signature: sig,
    };
    const r = await httpJson(`${base}/api/merchant/v2/inquiry`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body),
    });
    const d = r.data || {};
    const okCode = String(d.statusCode || d.StatusCode || '') === '00';
    if (!r.ok || !okCode) {
      throw new Error((d.statusMessage || d.Message || d.message || `Duitku menolak permintaan (HTTP ${r.status}).`).toString().slice(0, 240));
    }
    const payUrl = d.paymentUrl || d.PaymentUrl || '';
    const va = d.vaNumber || d.VaNumber || '';
    const qr = d.qrString || d.QrString || '';
    if (!payUrl && !va && !qr) throw new Error('Duitku tidak mengembalikan alamat pembayaran.');
    return {
      provider: key, orderId, amount, payUrl, vaNumber: va, qrString: qr,
      providerRef: String(d.reference || d.Reference || '').slice(0, 120), expiresAt: '',
    };
  }

  if (key === 'midtrans') {
    const base = cfg.baseUrl;
    const body = {
      transaction_details: { order_id: orderId, gross_amount: amount },
      customer_details: { first_name: name, email, phone },
      item_details: [{ id: String(invoice.code || 'INV').slice(0, 40), price: amount, quantity: 1, name: ('Tagihan ' + (invoice.code || '')).slice(0, 50) }],
      callbacks: { finish: returnUrl || callbackUrl },
    };
    const r = await httpJson(`${base}/snap/v1/transactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(cfg.serverKey + ':').toString('base64') },
      body: JSON.stringify(body),
    });
    const d = r.data || {};
    if (!r.ok || !d.redirect_url) {
      const msg = (d.error_messages && d.error_messages.join(', ')) || d.status_message || `Midtrans menolak permintaan (HTTP ${r.status}).`;
      throw new Error(String(msg).slice(0, 240));
    }
    return {
      provider: key, orderId, amount, payUrl: d.redirect_url, vaNumber: '', qrString: '',
      providerRef: String(d.token || '').slice(0, 120), expiresAt: '',
    };
  }

  if (key === 'xendit') {
    const base = cfg.baseUrl;
    const body = {
      external_id: orderId,
      amount,
      payer_email: email,
      description: `Tagihan internet ${invoice.code || ''} (${invoice.username || ''})`.slice(0, 200),
      invoice_duration: 86400,
      success_redirect_url: returnUrl || callbackUrl,
      failure_redirect_url: returnUrl || callbackUrl,
      customer: { given_names: name, email, mobile_number: phone },
    };
    const r = await httpJson(`${base}/v2/invoices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(String(cfg.apiKey) + ':').toString('base64') },
      body: JSON.stringify(body),
    });
    const d = r.data || {};
    if (!r.ok || !d.invoice_url) {
      const msg = (d.error_code ? `${d.error_code}: ` : '') + (d.message || `Xendit menolak permintaan (HTTP ${r.status}).`);
      throw new Error(String(msg).slice(0, 240));
    }
    return {
      provider: key, orderId, amount, payUrl: d.invoice_url, vaNumber: d.available_banks && d.available_banks[0] ? '' : '', qrString: '',
      providerRef: String(d.id || '').slice(0, 120), expiresAt: d.expiry_date || '',
    };
  }

  throw new Error('Gateway pembayaran tidak dikenal.');
}

function safeEq(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Verifikasi callback/webhook. headers = object lowercase keys.
function verifyCallback(provider, headers, body, cfg) {
  const key = String(provider || '').toLowerCase();
  const h = {};
  Object.keys(headers || {}).forEach((k) => { h[String(k).toLowerCase()] = headers[k]; });
  const b = body && typeof body === 'object' ? body : {};
  if (!cfg) return { valid: false, paid: false, error: 'Gateway belum dikonfigurasi.' };

  if (key === 'duitku') {
    const orderId = String(b.merchantOrderId || b.merchantOrderID || '').trim();
    const amountRaw = String(b.amount || '').trim();
    const sig = String(b.signature || '').trim().toLowerCase();
    if (String(b.merchantCode || '') !== String(cfg.merchantCode || '')) return { valid: false, paid: false, error: 'Merchant code tidak cocok.' };
    const expect = md5(cfg.merchantCode + amountRaw + orderId + cfg.apiKey);
    if (!sig || !safeEq(sig, expect)) return { valid: false, paid: false, error: 'Signature Duitku tidak valid.' };
    const status = String(b.resultCode || b.statusCode || '').trim();
    const amount = Math.round(Number(amountRaw) || 0);
    return { valid: true, paid: status === '00', orderId, amount, providerRef: String(b.reference || b.referenceNumber || '').slice(0, 120), status, raw: b };
  }

  if (key === 'midtrans') {
    const orderId = String(b.order_id || '').trim();
    const statusCode = String(b.status_code || '');
    const gross = String(b.gross_amount || '');
    const sig = String(b.signature_key || '').toLowerCase();
    const expect = crypto.createHash('sha512').update(orderId + statusCode + gross + cfg.serverKey).digest('hex');
    if (!sig || !safeEq(sig.toLowerCase(), expect)) return { valid: false, paid: false, error: 'Signature Midtrans tidak valid.' };
    const ts = String(b.transaction_status || '').toLowerCase();
    const fraud = String(b.fraud_status || '').toLowerCase();
    const paid = (ts === 'settlement' || ts === 'capture') && (ts !== 'capture' || !fraud || fraud === 'accept');
    return { valid: true, paid, orderId, amount: Math.round(Number(gross) || 0), providerRef: String(b.transaction_id || '').slice(0, 120), status: ts, raw: b };
  }

  if (key === 'xendit') {
    const token = String(h['x-callback-token'] || '').trim();
    if (!cfg.callbackToken) return { valid: false, paid: false, error: 'Callback token Xendit belum diatur di menu Integrasi.' };
    if (!token || !safeEq(token, String(cfg.callbackToken))) return { valid: false, paid: false, error: 'Callback token Xendit tidak valid.' };
    const orderId = String(b.external_id || b.id || '').trim();
    const status = String(b.status || '').toUpperCase();
    const amount = Math.round(Number(b.amount || b.paid_amount || 0) || 0);
    return { valid: true, paid: status === 'PAID' || status === 'SETTLED', orderId, amount, providerRef: String(b.id || '').slice(0, 120), status, raw: b };
  }

  return { valid: false, paid: false, error: 'Gateway tidak dikenal.' };
}

module.exports = {
  LABELS, GATEWAYS, integrations, providerConfig, availableProviders, methodConfig, manualTransfer,
  pickProvider, createCharge, verifyCallback, httpJson, safeEq,
};
