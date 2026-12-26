/* Modul tambahan Pulse: wilayah (dropdown), WA/Telegram per wilayah, template & broadcast,
   tambah pelanggan, anomali login, paket internet, log, dan modal Edit Akun lengkap.
   Hanya menambah elemen & event; logika lama di app.js tidak diubah. */
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  async function j(url, method, body) {
    const opt = { method: method || 'GET', credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined };
    let lastErr = null;
    // GET diulang sekali bila jaringan HP sempat putus sesaat
    for (let i = 0; i < ((opt.method === 'GET') ? 2 : 1); i++) {
      try {
        const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 50000);
        let r;
        try { r = await fetch(url, { ...opt, signal: ac.signal }); } finally { clearTimeout(tm); }
        let d = null;
        try { d = await r.json(); } catch (e) { d = null; }
        if (d == null) return { ok: false, error: 'Server membalas tidak valid (HTTP ' + r.status + '). Coba muat ulang.' };
        if (d && d.error && /tidak ada di server/.test(d.error)) d.error = 'Server masih menjalankan versi lama. Ganti semua file dengan versi terbaru (server.js + extra.js), lalu matikan dan jalankan ulang server (npm start).';
        return d;
      } catch (e) {
        lastErr = e;
        if (e && e.name === 'AbortError') return { ok: false, error: 'Router/server terlalu lama merespons (lebih dari 50 detik). Coba lagi sebentar.' };
        if (i === 0 && opt.method === 'GET') await new Promise((ok) => setTimeout(ok, 600));
      }
    }
    return { ok: false, error: 'Tidak bisa menghubungi server aplikasi.' };
  }
  const msg = (el, ok, text) => { el.className = 'mod-msg ' + (ok ? 'ok' : 'err'); el.textContent = text || ''; };
  const isOp = () => document.body.classList.contains('role-operator');

  // ---------- Wilayah (cache + dropdown) ----------
  let regions = [];
  async function loadRegions() {
    const d = await j('/api/regions');
    regions = d.data || [];
    $$('select[data-region-select]').forEach(fillSelect);
    $$('.mod-region-checks').forEach(fillChecks);
    return regions;
  }
  function fillSelect(sel) {
    const cur = sel.value;
    const names = regions.map((r) => r.name);
    if (cur && !names.includes(cur)) names.push(cur);
    sel.innerHTML = '<option value="">— pilih wilayah —</option>' + names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
    sel.value = cur;
  }
  function fillChecks(box) {
    const picked = new Set(($(box.dataset.sync) || { value: '' }).value.split(',').map((x) => x.trim()).filter(Boolean));
    box.innerHTML = regions.length
      ? regions.map((r) => `<label><input type="checkbox" value="${esc(r.name)}" ${picked.has(r.name) ? 'checked' : ''}/>${esc(r.name)}</label>`).join('')
      : '<span class="mod-note">Belum ada wilayah.</span>';
  }
  // ---------- Daerah pelanggan (terpisah dari Wilayah akun/router) ----------
  let areas = [];
  async function loadAreas() {
    const d = await j('/api/areas');
    areas = d.data || [];
    refillAreaSelects();
    return areas;
  }
  // Pilihan daerah mengikuti wilayah yang dipilih di select wilayah pasangannya (data-region-from)
  function refillAreaSelects() {
    $$('select[data-area-select]').forEach((sel) => {
      const rs = sel.dataset.regionFrom ? document.getElementById(sel.dataset.regionFrom) : null;
      const reg = rs ? rs.value : undefined; const cur = sel.value;
      const keep = cur && areas.some((a) => a.name === cur && (reg === undefined || !a.region || sameReg(a.region, reg)));
      sel.innerHTML = areaOpts(keep ? cur : '', reg);
    });
  }
  const sameReg = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  const areaOpts = (cur, region) => {
    // region === undefined: tampilkan semua; selain itu hanya daerah milik wilayah tsb (+ daerah umum tanpa wilayah)
    const list = region === undefined ? areas : areas.filter((a) => !a.region || sameReg(a.region, region));
    const hint = region !== undefined && !region ? '— pilih wilayah dulu —' : '— tanpa daerah —';
    return `<option value="">${hint}</option>` + list.map((a) => `<option value="${esc(a.name)}" ${a.name === cur ? 'selected' : ''}>${esc(a.name)}</option>`).join('') + (cur && !list.some((a) => a.name === cur) ? `<option value="${esc(cur)}" selected>${esc(cur)}</option>` : '');
  };
  const regionSelect = (id, cls) => `<select id="${id}" data-region-select class="${cls || ''}"><option value="">— pilih wilayah —</option>${regions.map((r) => `<option value="${esc(r.name)}">${esc(r.name)}</option>`).join('')}</select>`;

  // ---------- Modal ----------
  const ic = (n, sz, c) => (window.PulseUI ? window.PulseUI.icon(n, sz, c) : '');
  function modal(title, bodyHtml, buttons, opts) {
    opts = opts || {};
    const ov = document.createElement('div');
    ov.className = 'mod-overlay';
    ov.innerHTML = `<div class="mod-dialog${opts.wide ? ' sv-wide' : ''}${opts.full ? ' mod-full' : ''}" role="dialog" aria-modal="true"><header>${opts.icon ? `<span class="ui-hico">${ic(opts.icon, 20)}</span>` : ''}<h3>${esc(title)}</h3><button class="mod-x" aria-label="Tutup">${ic('x', 18)}</button></header><div class="mod-body">${bodyHtml}</div><footer></footer></div>`;
    const close = () => {
      if (window.PulseUI) window.PulseUI.closeMenu();
      if (ov.classList.contains('closing')) return;
      ov.classList.add('closing');            // animasi keluar, lalu dilepas
      setTimeout(() => ov.remove(), 150);
    };
    $('.mod-x', ov).onclick = close;
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    const foot = $('footer', ov);
    (buttons || []).forEach((b) => {
      const el = document.createElement('button');
      el.type = 'button'; el.className = b.primary ? 'btn-login' : 'btn-collapse';
      el.innerHTML = (b.icon ? ic(b.icon, 16) : '') + esc(b.text);
      el.style.flex = '0 0 auto'; el.style.width = 'auto'; el.style.padding = '10px 18px';
      el.onclick = () => b.onClick({ ov, close, btn: el });
      foot.appendChild(el);
    });
    document.body.appendChild(ov);
    return { ov, close };
  }

  // ---------- Tab & panel dinamis ----------
  const showHooks = {};
  function addTab(id, label, admin, html, onShow) {
    const nav = $('nav.tabs');
    const b = document.createElement('button');
    b.className = 'tab'; b.dataset.tab = id; b.textContent = label;
    if (admin) b.setAttribute('data-admin-only', '');
    nav.appendChild(b);
    const p = document.createElement('section');
    p.className = 'panel'; p.id = 'panel-' + id;
    if (admin) p.setAttribute('data-admin-only', '');
    p.innerHTML = html;
    $('#panel-account').parentNode.appendChild(p);
    showHooks[id] = onShow;
    b.addEventListener('click', () => {
      if (typeof window.pulseActivateTab === 'function') window.pulseActivateTab(b);
      else {
        document.querySelectorAll('.mod-overlay').forEach((el) => el.remove());
        $$('.tab').forEach((t) => t.classList.remove('active'));
        $$('.panel').forEach((x) => x.classList.remove('active'));
        b.classList.add('active'); p.classList.add('active');
        const crumb = $('#crumbCurrent'); if (crumb) crumb.textContent = label;
      }
      document.dispatchEvent(new Event('pulse:tab'));
      if (onShow) onShow();
    });
    return p;
  }
  const head = (t, s) => `<div class="card-head loose"><h2>${t}</h2><span class="muted">${s || ''}</span></div>`;

  // ====================== WILAYAH ======================
  function regionsTable() {
    const tb = $('#wlTable');
    if (tb) tb.innerHTML = regions.length ? regions.map((r) => `<tr>
      <td data-label="Wilayah"><b>${esc(r.name)}</b></td>
      <td data-label="Router">${r.routers || 0}</td>
      <td data-label="WhatsApp">${r.wa && r.wa.enabled && r.wa.apiUrl ? '<span class="mod-pill on">Aktif</span>' : '<span class="mod-pill">Belum diatur</span>'}</td>
      <td data-label="Telegram">${r.telegram && r.telegram.enabled && r.telegram.chatId ? '<span class="mod-pill on">Aktif</span>' : '<span class="mod-pill">Belum diatur</span>'}</td>
      <td data-label="GenieACS">${r.acs && r.acs.url ? '<span class="mod-pill on">Terhubung</span>' : '<span class="mod-pill">Belum diatur</span>'}</td>
      <td data-label=""><div class="mod-actions"><button class="btn-mini" data-rg-edit="${esc(r.id)}">Edit</button><button class="btn-mini" data-rg-del="${esc(r.id)}">Hapus</button></div></td></tr>`).join('')
      : '<tr><td colspan="6" class="muted">Belum ada wilayah.</td></tr>';
    const dv = $('#dvTable');
    if (dv) dv.innerHTML = regions.length ? regions.map((r) => `<tr>
      <td data-label="Wilayah"><b>${esc(r.name)}</b></td>
      <td data-label="WhatsApp">${r.wa && r.wa.apiUrl ? (r.wa.enabled ? '<span class="mod-pill on">Aktif</span>' : '<span class="mod-pill warn">Nonaktif</span>') : '<span class="mod-pill">Belum diatur</span>'}<div class="mod-note">${esc(r.wa && r.wa.target || '')}</div></td>
      <td data-label="Telegram">${r.telegram && r.telegram.chatId ? (r.telegram.enabled ? '<span class="mod-pill on">Aktif</span>' : '<span class="mod-pill warn">Nonaktif</span>') : '<span class="mod-pill">Belum diatur</span>'}<div class="mod-note">${esc(r.telegram && r.telegram.chatId || '')}</div></td>
      <td data-label=""><div class="mod-actions"><button class="btn-mini" data-rg-edit="${esc(r.id)}">Atur</button><button class="btn-mini" data-rg-test="wa" data-id="${esc(r.id)}">Tes WA</button><button class="btn-mini" data-rg-test="telegram" data-id="${esc(r.id)}">Tes Telegram</button></div></td></tr>`).join('')
      : '<tr><td colspan="4" class="muted">Belum ada wilayah.</td></tr>';
    const tgd = $('#tgDvTable');
    if (tgd) tgd.innerHTML = regions.length ? regions.map((r) => `<tr>
      <td data-label="Wilayah"><b>${esc(r.name)}</b></td>
      <td data-label="Telegram">${r.telegram && r.telegram.chatId ? (r.telegram.enabled ? '<span class="mod-pill on">Aktif</span>' : '<span class="mod-pill warn">Nonaktif</span>') : '<span class="mod-pill">Belum diatur</span>'}<div class="mod-note">${esc(r.telegram && r.telegram.chatId || '')}${r.telegram && r.telegram.hasBotToken ? ' · token tersimpan' : ''}</div></td>
      <td data-label=""><div class="mod-actions"><button class="btn-mini" data-rg-edit="${esc(r.id)}">Atur</button><button class="btn-mini" data-rg-test="telegram" data-id="${esc(r.id)}">Tes Telegram</button></div></td></tr>`).join('')
      : '<tr><td colspan="3" class="muted">Belum ada wilayah.</td></tr>';
  }
  async function refreshRegions() { await loadRegions(); regionsTable(); }

  function openRegionModal(r) {
    const wa = r.wa || {}, tg = r.telegram || {}, ac = r.acs || {};
    const inp = (id, label, val, ph, type) => `<label class="mod-lbl">${label}<input type="${type || 'text'}" id="${id}" value="${esc(val || '')}" placeholder="${esc(ph || '')}" autocomplete="off"/></label>`;
    const m = modal('Atur wilayah — ' + r.name, `
      <div class="mod-grid"><div class="full">${inp('rgName', 'Nama wilayah', r.name)}${window.pulseUser && window.pulseUser.regionAdmin ? '<small class="mod-note">Nama wilayah hanya bisa diubah admin semua wilayah.</small>' : ''}</div></div>
      <div class="mod-sec">WhatsApp (gateway wilayah ini)</div>
      <div class="mod-grid">
        <label class="mod-lbl full"><span><input type="checkbox" id="rgWaOn" ${wa.enabled ? 'checked' : ''}/> Aktifkan WhatsApp untuk wilayah ini</span></label>
        <div class="full">${inp('rgWaUrl', 'API URL gateway', wa.apiUrl, 'https://api.fonnte.com/send')}</div>
        ${inp('rgWaKey', 'API Key / Token', '', wa.hasApiKey ? '(tersimpan — kosongkan jika tidak diubah)' : '', 'password')}
        ${inp('rgWaTarget', 'Nomor / ID grup default', wa.target, '628xxxxxxxxxx atau xxx@g.us')}
        ${inp('rgWaHeader', 'Nama header auth', wa.authHeader || 'Authorization')}
        ${inp('rgWaPrefix', 'Prefix auth', wa.authPrefix, 'mis. Bearer ')}
        ${inp('rgWaTField', 'Nama field target', wa.targetField || 'target')}
        ${inp('rgWaMField', 'Nama field pesan', wa.messageField || 'message')}
        <label class="mod-lbl">Content-Type<select id="rgWaCt"><option value="json" ${wa.contentType !== 'form' ? 'selected' : ''}>JSON</option><option value="form" ${wa.contentType === 'form' ? 'selected' : ''}>Form</option></select></label>
      </div>
      <div class="mod-sec">Telegram (bot wilayah ini)</div>
      <div class="mod-grid">
        <label class="mod-lbl full"><span><input type="checkbox" id="rgTgOn" ${tg.enabled ? 'checked' : ''}/> Aktifkan Telegram untuk wilayah ini</span></label>
        ${inp('rgTgToken', 'Bot Token', '', tg.hasBotToken ? '(tersimpan — kosongkan jika tidak diubah)' : '123456:ABC…', 'password')}
        ${inp('rgTgChat', 'Chat ID (grup biasanya negatif)', tg.chatId, '-1001234567890')}
      </div>
      <div class="mod-sec">GenieACS / ONT (ACS wilayah ini)</div>
      <div class="mod-grid">
        <div class="full">${inp('rgAcsUrl', 'ACS NBI URL', ac.url, 'http://127.0.0.1:7557')}</div>
        ${inp('rgAcsUser', 'User NBI (opsional)', ac.user)}
        ${inp('rgAcsPass', 'Sandi NBI (opsional)', '', ac.hasPassword ? '(tersimpan — kosongkan jika tidak diubah)' : '', 'password')}
        ${inp('rgAcsTh', 'Batas ONT dianggap offline (detik)', ac.onlineThresholdSec || 600, '600', 'number')}
        <div class="full"><button type="button" class="btn-mini acs-rg-test" id="rgAcsTest">Tes koneksi ACS</button> <span class="mod-note" id="rgAcsRes"></span></div>
      </div>
      <p class="mod-note">Tiap wilayah boleh punya GenieACS sendiri. Kalau beberapa wilayah memakai satu ACS yang sama, isi URL yang sama lalu tetapkan wilayah tiap ONT di tab ONT / ACS (atau beri tag <code>wilayah:Nama</code> di GenieACS). Admin wilayah hanya melihat ONT wilayahnya.</p>
      <p class="mod-msg" id="rgMsg"></p>`, [
      { text: 'Tes WA', onClick: (c) => saveRegion(r, c, false, 'wa') },
      { text: 'Tes Telegram', onClick: (c) => saveRegion(r, c, false, 'telegram') },
      { text: 'Simpan', primary: true, onClick: (c) => saveRegion(r, c, true) },
    ]);
    if (window.pulseUser && window.pulseUser.regionAdmin) { const nm = $('#rgName', m.ov); if (nm) nm.disabled = true; }
    const tb = $('#rgAcsTest', m.ov);
    if (tb) tb.onclick = async () => {
      const res = $('#rgAcsRes', m.ov); res.style.color = ''; res.textContent = 'Menguji…'; tb.disabled = true;
      const t = await j('/api/acs/test', 'POST', { regionId: r.id, url: $('#rgAcsUrl', m.ov).value.trim(), user: $('#rgAcsUser', m.ov).value.trim(), password: $('#rgAcsPass', m.ov).value });
      tb.disabled = false;
      res.style.color = t.ok ? '#15803d' : '#b91c1c';
      res.textContent = t.ok ? `Terhubung. ${t.count} ONT terdaftar (${t.ms} ms).` : (t.error || 'Gagal terhubung.');
    };
    return m;
  }
  async function saveRegion(r, c, closeAfter, testChannel) {
    const v = (id) => $('#' + id, c.ov).value;
    const body = {
      name: v('rgName'),
      wa: { enabled: $('#rgWaOn', c.ov).checked, apiUrl: v('rgWaUrl').trim(), apiKey: v('rgWaKey'), target: v('rgWaTarget').trim(), authHeader: v('rgWaHeader').trim() || 'Authorization', authPrefix: v('rgWaPrefix'), targetField: v('rgWaTField').trim() || 'target', messageField: v('rgWaMField').trim() || 'message', contentType: v('rgWaCt') },
      telegram: { enabled: $('#rgTgOn', c.ov).checked, botToken: v('rgTgToken'), chatId: v('rgTgChat').trim() },
      acs: { url: v('rgAcsUrl').trim(), user: v('rgAcsUser').trim(), password: v('rgAcsPass'), onlineThresholdSec: parseInt(v('rgAcsTh'), 10) || 600 },
    };
    const out = $('#rgMsg', c.ov);
    const d = await j('/api/regions/' + encodeURIComponent(r.id), 'PUT', body);
    if (!d.ok) return msg(out, false, d.error || 'Gagal menyimpan.');
    if (testChannel) {
      msg(out, true, 'Mengirim tes…');
      const t = await j('/api/regions/' + encodeURIComponent(r.id) + '/test', 'POST', { channel: testChannel });
      msg(out, !!t.ok, t.ok ? 'Tes terkirim. Cek ' + (testChannel === 'wa' ? 'WhatsApp' : 'Telegram') + '.' : (t.error || 'Tes gagal.'));
      refreshRegions(); return;
    }
    await refreshRegions();
    if (closeAfter) c.close();
  }

  // ====================== WILAYAH (kelola daftar wilayah) ======================
  function wilayahPanel() {
    addTab('wilayah', 'Wilayah', true, `
      ${head('Wilayah', 'Wilayah dipilih dari daftar ini (router, akun, pelanggan)')}
      <div class="mod-card"><div class="mod-toolbar">
        <input type="text" id="wlNew" placeholder="Nama wilayah baru, mis. Tanggerang-CDS" style="flex:1;min-width:200px;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font:14px var(--sans)"/>
        <button class="btn-login" id="wlAdd" style="flex:0 0 auto;width:auto;padding:10px 18px">Tambah Wilayah</button></div>
        <p class="mod-msg" id="wlMsg"></p></div>
      <div class="table-wrap"><table class="table-stack"><thead><tr><th>Wilayah</th><th>Router</th><th>WhatsApp</th><th>Telegram</th><th>GenieACS</th><th>Aksi</th></tr></thead><tbody id="wlTable"></tbody></table></div>
      <p class="mod-note">Tiap wilayah punya gateway WhatsApp dan bot Telegram sendiri. Klik <b>Edit</b> untuk mengatur. Mengganti nama wilayah otomatis ikut memperbarui router dan akun yang memakainya.</p>`, refreshRegions);
    $('#wlAdd').onclick = async () => {
      const n = $('#wlNew').value.trim();
      if (!n) return msg($('#wlMsg'), false, 'Nama wilayah wajib diisi.');
      const d = await j('/api/regions', 'POST', { name: n });
      msg($('#wlMsg'), !!d.ok, d.ok ? 'Wilayah ditambahkan. Klik Edit untuk mengatur WhatsApp/Telegram.' : d.error);
      if (d.ok) { $('#wlNew').value = ''; refreshRegions(); }
    };
  }

  document.addEventListener('click', async (e) => {
    const ed = e.target.closest('[data-rg-edit]');
    if (ed) { const r = regions.find((x) => x.id === ed.dataset.rgEdit); if (r) openRegionModal(r); return; }
    const del = e.target.closest('[data-rg-del]');
    if (del) {
      const r = regions.find((x) => x.id === del.dataset.rgDel);
      if (!r || !(await pulseConfirm(`Wilayah "${r.name}" akan dihapus dari daftar. Pelanggan dan router yang memakainya tidak dihapus otomatis.`, { title: 'Hapus wilayah?', danger: true, okLabel: 'Hapus' }))) return;
      const d = await j('/api/regions/' + encodeURIComponent(r.id), 'DELETE');
      if (!d.ok) alert(d.error || 'Gagal menghapus.'); refreshRegions(); return;
    }
    const ts = e.target.closest('[data-rg-test]');
    if (ts) {
      ts.disabled = true;
      const d = await j('/api/regions/' + encodeURIComponent(ts.dataset.id) + '/test', 'POST', { channel: ts.dataset.rgTest });
      ts.disabled = false; alert(d.ok ? 'Tes terkirim.' : (d.error || 'Tes gagal.'));
    }
  });

  // ====================== DEVICES ======================
  function devicesPanel() {
    addTab('wa-devices', 'Devices', true, `
      ${head('Devices', 'Gateway WhatsApp & bot Telegram per wilayah')}
      <div class="table-wrap"><table class="table-stack"><thead><tr><th>Wilayah</th><th>WhatsApp</th><th>Telegram</th><th>Aksi</th></tr></thead><tbody id="dvTable"></tbody></table></div>
      <p class="mod-note">Tiap wilayah bisa memakai nomor WhatsApp dan bot Telegram yang berbeda. Klik <b>Atur</b> untuk mengisi API URL, token, dan target.</p>`, refreshRegions);
  }

  function tgDevicesPanel() {
    addTab('tg-devices', 'Devices Telegram', true, `
      ${head('Devices Telegram', 'Bot Telegram & Chat ID per wilayah')}
      <div class="table-wrap"><table class="table-stack"><thead><tr><th>Wilayah</th><th>Telegram</th><th>Aksi</th></tr></thead><tbody id="tgDvTable"></tbody></table></div>
      <p class="mod-note">Buat bot lewat @BotFather, masukkan <b>Bot Token</b> dan <b>Chat ID</b> grup (biasanya diawali minus) di tombol <b>Atur</b>. Pastikan bot sudah ditambahkan ke grup tujuan.</p>`, refreshRegions);
  }

  // ====================== TEMPLATE (Template Manager) ======================
  const CATS = [['reminder', 'Reminder'], ['expired', 'Expired'], ['promo', 'Promo'], ['info', 'Info'], ['umum', 'Umum']];
  const catLabel = (k) => (CATS.find((c) => c[0] === k) || CATS[4])[1];
  const PH_BASIC = ['name', 'username', 'phone', 'email', 'address', 'id_customer', 'package', 'package_price', 'wilayah_name', 'otp'];
  const PH_BILL = ['invoice_id', 'period', 'full_amount', 'payment_link', 'install_date', 'billing_type', 'billing_day', 'install_fee', 'logistic', 'app_email', 'apk', 'company'];
  const SAMPLE_FALLBACK = { name: 'John Doe', username: 'johndoe', phone: '08123456789', package: 'Paket 20 Mbps', invoice_id: 'INV-0001', full_amount: 'Rp 150.000', company: 'ISP Anda' };
  const sampleRender = (t) => String(t).replace(/\{(\w+)\}/g, (m, k) => (SAMPLE_FALLBACK[k] !== undefined ? SAMPLE_FALLBACK[k] : m));
  const chipsHtml = (list) => list.map((k) => `<button type="button" class="ph-chip" data-ph="${k}">{${k}}</button>`).join('');
  // sisipkan {placeholder} ke textarea/input terakhir yang aktif di dalam root
  function bindChips(root, getTarget) {
    root.addEventListener('click', (e) => {
      const c = e.target.closest('[data-ph]'); if (!c) return;
      const t = getTarget(); if (!t) return;
      const ins = '{' + c.dataset.ph + '}'; const st = t.selectionStart == null ? t.value.length : t.selectionStart; const en = t.selectionEnd == null ? st : t.selectionEnd;
      t.value = t.value.slice(0, st) + ins + t.value.slice(en); t.focus(); t.selectionStart = t.selectionEnd = st + ins.length;
      t.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  let templates = []; let tplFilter = 'all';
  function renderTplCards() {
    const box = $('#tplGrid'); if (!box) return;
    const list = templates.filter((t) => tplFilter === 'all' || t.category === tplFilter);
    $('#tplCount').textContent = templates.length + ' template';
    $$('#tplCats [data-cat]').forEach((b) => b.classList.toggle('on', b.dataset.cat === tplFilter));
    box.innerHTML = list.length ? list.map((t) => `
      <article class="tpl-card">
        <header><h4>${esc(t.name)}</h4><span class="mod-pill cat-${esc(t.category)}">${esc(catLabel(t.category))}</span></header>
        <div class="tpl-body">${esc(t.body)}</div>
        <footer>
          <label class="tpl-def"><span>Default ${esc(catLabel(t.category))}</span><input type="checkbox" class="sw" data-tpl-def="${esc(t.id)}" ${t.isDefault ? 'checked' : ''}/></label>
          <button class="btn-mini" data-tpl-prev="${esc(t.id)}">Preview</button>
          <button class="btn-mini" data-tpl-edit="${esc(t.id)}">Edit</button>
          <button class="btn-mini danger" data-tpl-del="${esc(t.id)}">Hapus</button>
        </footer>
      </article>`).join('') : '<p class="muted" style="padding:12px">Belum ada template di kategori ini.</p>';
  }
  async function loadTemplates() {
    const d = await j('/api/wa/templates'); templates = d.data || [];
    renderTplCards();
    $$('select[data-tpl-select]').forEach((sel) => { sel.innerHTML = '<option value="">— tanpa template (tulis manual) —</option>' + templates.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join(''); });
  }
  function tplEditor(t) {
    const m = modal(t ? 'Edit Template' : 'Template Baru', `
      <div class="mod-grid">
        <label class="mod-lbl">Nama template<input type="text" id="tdName" value="${esc(t ? t.name : '')}" placeholder="Pengingat Tagihan Formal"/></label>
        <label class="mod-lbl">Kategori<select id="tdCat">${CATS.map((c) => `<option value="${c[0]}" ${t && t.category === c[0] ? 'selected' : ''}>${c[1]}</option>`).join('')}</select></label>
        <label class="mod-lbl full">Isi pesan<textarea class="mod-area" id="tdBody" style="min-height:200px" placeholder="Kepada Yth. {name},&#10;&#10;…">${esc(t ? t.body : '')}</textarea></label>
        <label class="mod-lbl full" style="flex-direction:row;gap:8px;align-items:center"><input type="checkbox" id="tdDef" ${t && t.isDefault ? 'checked' : ''}/> Jadikan default untuk kategori ini</label>
      </div>
      <div class="mod-sec">Placeholder (klik untuk menyisipkan)</div>
      <div class="ph-wrap">${chipsHtml(PH_BASIC.concat(PH_BILL))}</div>
      <p class="mod-note">Broadcast juga mengenali <code>{nama}</code>, <code>{paket}</code>, <code>{wilayah}</code>, <code>{status}</code>.</p>
      <p class="mod-msg" id="tdMsg"></p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: 'Simpan', primary: true, onClick: async (c) => {
        const body = { name: $('#tdName', c.ov).value, body: $('#tdBody', c.ov).value, category: $('#tdCat', c.ov).value, isDefault: $('#tdDef', c.ov).checked };
        const d = t ? await j('/api/wa/templates/' + encodeURIComponent(t.id), 'PUT', body) : await j('/api/wa/templates', 'POST', body);
        if (!d.ok) return msg($('#tdMsg', c.ov), false, d.error);
        c.close(); loadTemplates();
      } }]);
    bindChips(m.ov, () => $('#tdBody', m.ov));
  }
  function templatePanel() {
    addTab('wa-template', 'Template', true, `
      <div class="card-head loose"><h2>Template Manager <span class="mod-pill" id="tplCount">0 template</span></h2></div>
      <div class="mod-toolbar tpl-bar">
        <div class="tpl-cats" id="tplCats"><button class="btn-mini on" data-cat="all">Semua</button>${CATS.map((c) => `<button class="btn-mini" data-cat="${c[0]}">${c[1]}</button>`).join('')}</div>
        <button class="btn-login" id="tplNew" style="flex:0 0 auto;width:auto;padding:8px 16px">+ Template Baru</button>
        <button class="btn-collapse" id="tplRefresh">Refresh</button>
      </div>
      <div class="tpl-grid" id="tplGrid"></div>
      <p class="mod-note">Template dipakai di Broadcast. Centang <b>Default</b> untuk menandai template utama tiap kategori (satu per kategori).</p>`, loadTemplates);
    $('#tplNew').onclick = () => tplEditor(null);
    $('#tplRefresh').onclick = loadTemplates;
    $('#tplCats').onclick = (e) => { const b = e.target.closest('[data-cat]'); if (b) { tplFilter = b.dataset.cat; renderTplCards(); } };
    $('#tplGrid').addEventListener('click', async (e) => {
      const g = (a) => { const el = e.target.closest('[' + a + ']'); return el ? templates.find((x) => x.id === el.getAttribute(a)) : null; };
      let t;
      if ((t = g('data-tpl-edit'))) return tplEditor(t);
      if ((t = g('data-tpl-prev'))) return modal('Preview: ' + t.name, `<div class="wa-bubble">${esc(sampleRender(t.body))}</div><p class="mod-note">Tampilan dengan data contoh; placeholder lain akan diisi saat dikirim.</p>`, [{ text: 'Tutup', onClick: (c) => c.close() }]);
      if ((t = g('data-tpl-del'))) { if (await pulseConfirm('Template ini tidak dipakai lagi untuk pesan otomatis.', { title: 'Hapus template "' + t.name + '"?', danger: true, okLabel: 'Hapus' })) { await j('/api/wa/templates/' + encodeURIComponent(t.id), 'DELETE'); loadTemplates(); } }
    });
    $('#tplGrid').addEventListener('change', async (e) => {
      const el = e.target.closest('[data-tpl-def]'); if (!el) return;
      const t = templates.find((x) => x.id === el.dataset.tplDef); if (!t) return;
      await j('/api/wa/templates/' + encodeURIComponent(t.id), 'PUT', { name: t.name, body: t.body, category: t.category, isDefault: el.checked });
      loadTemplates();
    });
  }

  // ====================== WHATSAPP EXTERNAL API ======================
  const XA = { vendors: [], meta: null, vid: null, ev: 'expired' };
  const xaVendor = () => XA.vendors.find((v) => v.id === XA.vid) || XA.vendors[0];
  async function xaLoad() {
    if (!XA.meta) { const m = await j('/api/wa/external/meta'); if (m.ok) XA.meta = m; }
    const d = await j('/api/wa/external'); XA.vendors = d.data || [];
    if (!xaVendor()) XA.vid = null; else XA.vid = xaVendor().id;
    xaRender(d.ok ? '' : d.error);
  }
  const rowsHtml = (list, cls) => list.map((f, i) => `<div class="xa-row" data-i="${i}"><input type="text" class="${cls}-n" value="${esc(f.name)}" placeholder="Nama field"/><input type="text" class="${cls}-v" value="${esc(f.value)}" placeholder="Nilai / {placeholder}"/><button type="button" class="btn-mini danger" data-xa-del="${cls}" data-i="${i}">Hapus</button></div>`).join('');
  function xaRender(err) {
    const box = $('#xaBody'); if (!box || !XA.meta) return;
    const v = xaVendor();
    $('#xaCount').textContent = XA.vendors.length + ' vendor';
    if (!v) { box.innerHTML = `${err ? `<p class="mod-msg err">${esc(err)}</p>` : ''}<p class="muted" style="padding:12px">Belum ada vendor. Klik <b>Tambah Vendor</b> — satu vendor = satu nomor/akun gateway (misal per wilayah).</p>`; return; }
    const e = v.events[XA.ev];
    const presets = XA.meta.presets;
    box.innerHTML = `
      <div class="xa-tabs">${XA.vendors.map((x) => `<button class="xa-tab ${x.id === v.id ? 'on' : ''}" data-xa-v="${esc(x.id)}">${esc(x.name)}${x.label ? ` <span class="mod-pill">${esc(x.label)}</span>` : ''}</button>`).join('')}</div>
      <div class="xa-tabs sub">${XA.meta.events.map((k) => `<button class="xa-tab ${k.key === XA.ev ? 'on' : ''}" data-xa-e="${k.key}"><i class="dot ${v.events[k.key].enabled ? 'on' : ''}"></i>${esc(k.label)}</button>`).join('')}</div>
      <div class="xa-layout">
        <div class="mod-card xa-form" id="xaForm">
          <div class="xa-top"><h3>${esc(XA.meta.events.find((k) => k.key === XA.ev).label)}</h3><label class="tpl-def"><span>${e.enabled ? 'Aktif' : 'Nonaktif'}</span><input type="checkbox" class="sw" id="xaOn" ${e.enabled ? 'checked' : ''}/></label></div>
          <div class="mod-sec">Template vendor</div>
          <div class="xa-presets">${Object.entries(presets).map(([k, p]) => `<button type="button" class="btn-mini ${e.vendorPreset === k ? 'on' : ''}" data-xa-preset="${k}">${esc(p.label)}</button>`).join('')}</div>
          <p class="mod-note">Klik untuk mengisi otomatis endpoint &amp; field sesuai format vendor. Vendor yang belum ada: pilih <b>Custom</b> dan isi manual dari dokumentasinya.</p>
          <label class="mod-lbl">Endpoint URL<input type="text" id="xaUrl" value="${esc(e.endpoint)}" placeholder="https://api.vendor.com/send"/></label>
          <div class="mod-sec">Authentication</div>
          <div class="mod-grid">
            <label class="mod-lbl">Nama header<input type="text" id="xaHdr" value="${esc(e.authHeader)}" placeholder="Authorization"/></label>
            <label class="mod-lbl">Auth prefix<input type="text" id="xaPre" value="${esc(e.authPrefix)}" placeholder="Bearer (kosongkan jika tidak ada)"/></label>
            <label class="mod-lbl full">API Key / Token<input type="password" id="xaKey" autocomplete="new-password" placeholder="${e.hasApiKey ? '•••••• tersimpan — kosongkan untuk tidak mengubah' : 'Tempel token vendor'}"/></label>
          </div>
          <div class="mod-sec">Pengiriman</div>
          <label class="tpl-def" style="justify-content:space-between"><span><b>Otomatis</b> <small class="mod-note">Matikan = hanya dikirim manual</small></span><input type="checkbox" class="sw" id="xaAuto" ${e.auto ? 'checked' : ''}/></label>
          <div class="mod-grid"><label class="mod-lbl">Min delay (detik)<input type="number" id="xaMin" min="5" value="${e.delayMin}"/></label><label class="mod-lbl">Max delay (detik)<input type="number" id="xaMax" min="10" value="${e.delayMax}"/></label></div>
          <p class="mod-note">Jeda acak antara min–max detik antar pesan. Minimal 5 detik untuk min dan 10 detik untuk max.</p>
          <div class="mod-sec">Konfigurasi JSON</div>
          <div class="xa-fh"><b>Field parent (root level)</b><button type="button" class="btn-mini" data-xa-add="f">+ Tambah</button></div>
          <div id="xaFields">${rowsHtml(e.fields, 'xf')}</div>
          <label class="tpl-def" style="justify-content:space-between;margin-top:10px"><span><b>Array container</b> <small class="mod-note">Tambah field berisi pesan/array ke JSON</small></span><input type="checkbox" class="sw" id="xaCont" ${e.useContainer ? 'checked' : ''}/></label>
          <div id="xaContBox" ${e.useContainer ? '' : 'hidden'}>
            <label class="mod-lbl">Nama container<input type="text" id="xaCName" value="${esc(e.containerName)}" placeholder="message"/></label>
            <label class="tpl-def" style="justify-content:space-between;margin-top:8px"><span><b>Mode field individual</b> <small class="mod-note">Mati = textarea template bebas</small></span><input type="checkbox" class="sw" id="xaInd" ${e.individualMode ? 'checked' : ''}/></label>
            <div id="xaTplBox" ${e.individualMode ? 'hidden' : ''}>
              <label class="mod-lbl">Konten pesan (mode template)
                <textarea class="mod-area" id="xaTpl" style="min-height:220px;font-family:ui-monospace,monospace" placeholder="Kepada Yth. {name}, …">${esc(e.template)}</textarea></label>
              <div class="xa-useTpl"><select id="xaPick" data-tpl-select></select><button type="button" class="btn-mini" id="xaPickBtn">Pakai template</button></div>
            </div>
            <div id="xaIndBox" ${e.individualMode ? '' : 'hidden'}>
              <div class="xa-fh"><b>Field di dalam container</b><button type="button" class="btn-mini" data-xa-add="i">+ Tambah</button></div>
              <div id="xaItems">${rowsHtml(e.items, 'xi')}</div>
            </div>
          </div>
          <div class="mod-toolbar">
            <button class="btn-login" id="xaSave" style="flex:0 0 auto;width:auto;padding:10px 18px">Simpan</button>
            <button class="btn-collapse" id="xaPrev">Lihat payload</button>
            <input type="text" id="xaTo" placeholder="08xx tujuan tes" style="padding:9px 12px;border:1px solid #cbd5e1;border-radius:8px;width:160px"/>
            <button class="btn-collapse" id="xaTest">Kirim tes</button>
          </div>
          <p class="mod-msg ${err ? 'err' : ''}" id="xaMsg">${esc(err || '')}</p>
          <pre class="xa-pre" id="xaPre2" hidden></pre>
        </div>
        <aside class="mod-card xa-side"><h3>Placeholder &amp; contoh</h3>
          <div class="mod-sec">Informasi pelanggan</div><div class="ph-wrap">${chipsHtml(PH_BASIC)}</div>
          <div class="mod-sec">Tagihan &amp; pendaftaran</div><div class="ph-wrap">${chipsHtml(PH_BILL)}</div>
          <p class="mod-note">Klik chip untuk menyisipkan ke kolom yang sedang aktif. Di field parent, <code>{phone}</code> otomatis jadi nomor tujuan (format 628xx).</p>
        </aside>
      </div>`;
    const sel = $('#xaPick'); if (sel) sel.innerHTML = '<option value="">— pilih template —</option>' + templates.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('');
  }
  function xaCollect() {
    const rows = (id, c) => $$('#' + id + ' .xa-row').map((r) => ({ name: $('.' + c + '-n', r).value, value: $('.' + c + '-v', r).value }));
    const preset = ($('#xaForm .xa-presets .on') || {}).dataset;
    return {
      enabled: $('#xaOn').checked, vendorPreset: preset ? preset.xaPreset : 'custom', endpoint: $('#xaUrl').value,
      authHeader: $('#xaHdr').value, authPrefix: $('#xaPre').value, apiKey: $('#xaKey').value,
      auto: $('#xaAuto').checked, delayMin: $('#xaMin').value, delayMax: $('#xaMax').value,
      fields: rows('xaFields', 'xf'), useContainer: $('#xaCont').checked, containerName: $('#xaCName').value,
      individualMode: $('#xaInd').checked, template: $('#xaTpl').value, items: rows('xaItems', 'xi'),
    };
  }
  function xaApplyPreset(k) {
    const p = XA.meta.presets[k]; if (!p) return;
    $$('#xaForm .xa-presets [data-xa-preset]').forEach((b) => b.classList.toggle('on', b.dataset.xaPreset === k));
    $('#xaUrl').value = p.endpoint; $('#xaHdr').value = p.authHeader; $('#xaPre').value = p.authPrefix;
    const f = [{ name: p.target, value: '{phone}' }].concat(p.extra || []);
    $('#xaFields').innerHTML = rowsHtml(f, 'xf');
    $('#xaCont').checked = true; $('#xaContBox').hidden = false; $('#xaCName').value = p.messageField; $('#xaInd').checked = false; $('#xaTplBox').hidden = false; $('#xaIndBox').hidden = true;
  }
  function externalApiPanel() {
    addTab('wa-api', 'WhatsApp External API', true, `
      <div class="card-head loose"><h2>WhatsApp External API <span class="mod-pill" id="xaCount">0 vendor</span></h2></div>
      <div class="mod-toolbar"><button class="btn-collapse" id="xaRefresh">Refresh</button><button class="btn-login" id="xaAdd" style="flex:0 0 auto;width:auto;padding:8px 16px">+ Tambah Vendor</button><button class="btn-mini danger" id="xaDel">Hapus vendor ini</button></div>
      <div id="xaBody"></div>`, async () => { await loadTemplates(); xaLoad(); });
    $('#xaRefresh').onclick = xaLoad;
    $('#xaAdd').onclick = () => {
      const m = modal('Tambah Vendor', `<div class="mod-grid"><label class="mod-lbl">Nama vendor<input type="text" id="vnName" placeholder="Fonnte"/></label><label class="mod-lbl">Label / wilayah<input type="text" id="vnLabel" placeholder="Cirebon-TMR"/></label></div><p class="mod-msg" id="vnMsg"></p>`, [
        { text: 'Batal', onClick: (c) => c.close() },
        { text: 'Tambah', primary: true, onClick: async (c) => { const d = await j('/api/wa/external', 'POST', { name: $('#vnName', c.ov).value, label: $('#vnLabel', c.ov).value }); if (!d.ok) return msg($('#vnMsg', c.ov), false, d.error); XA.vid = d.data.id; c.close(); xaLoad(); } }]);
    };
    $('#xaDel').onclick = async () => { const v = xaVendor(); if (v && await pulseConfirm('Semua event dan pengaturan vendor ini akan dihapus.', { title: 'Hapus vendor "' + v.name + '"?', danger: true, okLabel: 'Hapus' })) { await j('/api/wa/external/' + encodeURIComponent(v.id), 'DELETE'); XA.vid = null; xaLoad(); } };
    const body = $('#xaBody'); let lastField = null;
    body.addEventListener('focusin', (e) => { if (e.target.matches('input[type=text],textarea')) lastField = e.target; });
    bindChips(body, () => lastField && body.contains(lastField) ? lastField : $('#xaTpl'));
    body.addEventListener('click', async (e) => {
      const t = e.target;
      let el;
      if ((el = t.closest('[data-xa-v]'))) { XA.vid = el.dataset.xaV; return xaRender(); }
      if ((el = t.closest('[data-xa-e]'))) { XA.ev = el.dataset.xaE; return xaRender(); }
      if ((el = t.closest('[data-xa-preset]'))) return xaApplyPreset(el.dataset.xaPreset);
      if ((el = t.closest('[data-xa-add]'))) { const f = el.dataset.xaAdd === 'f'; const box = $(f ? '#xaFields' : '#xaItems'); box.insertAdjacentHTML('beforeend', rowsHtml([{ name: '', value: '' }], f ? 'xf' : 'xi')); return; }
      if ((el = t.closest('[data-xa-del]'))) { el.closest('.xa-row').remove(); return; }
      if (t.id === 'xaPickBtn') { const x = templates.find((q) => q.id === $('#xaPick').value); if (x) $('#xaTpl').value = x.body; return; }
      const v = xaVendor(); if (!v) return;
      const out = $('#xaMsg');
      if (t.id === 'xaSave') {
        const d = await j('/api/wa/external/' + encodeURIComponent(v.id), 'PUT', { event: XA.ev, config: xaCollect() });
        if (!d.ok) return msg(out, false, d.error);
        const i = XA.vendors.findIndex((q) => q.id === v.id); XA.vendors[i] = d.data; xaRender(); msg($('#xaMsg'), true, 'Tersimpan.'); return;
      }
      if (t.id === 'xaPrev') {
        const d = await j('/api/wa/external/' + encodeURIComponent(v.id) + '/preview', 'POST', { event: XA.ev, config: xaCollect() });
        if (!d.ok) return msg(out, false, d.error);
        const pre = $('#xaPre2'); pre.hidden = false; pre.textContent = `POST ${d.url}\n${JSON.stringify(d.headers, null, 2)}\n\n${JSON.stringify(d.payload, null, 2)}`; return;
      }
      if (t.id === 'xaTest') {
        const sv = await j('/api/wa/external/' + encodeURIComponent(v.id), 'PUT', { event: XA.ev, config: xaCollect() });
        if (!sv.ok) return msg(out, false, sv.error);
        msg(out, true, 'Mengirim tes…');
        const d = await j('/api/wa/external/' + encodeURIComponent(v.id) + '/test', 'POST', { event: XA.ev, to: $('#xaTo').value });
        msg(out, !!d.ok, d.ok ? 'Terkirim. Respon vendor: ' + (d.response || 'OK') : d.error);
      }
    });
    body.addEventListener('change', (e) => {
      if (e.target.id === 'xaCont') $('#xaContBox').hidden = !e.target.checked;
      if (e.target.id === 'xaInd') { $('#xaTplBox').hidden = e.target.checked; $('#xaIndBox').hidden = !e.target.checked; }
    });
  }

  // ====================== BROADCAST ======================
  const pollTimers = {};
  // cfg.p = prefix id elemen; cfg.channel = 'wa' | 'telegram'
  function broadcastPanel(cfg) {
    const { p, tab, channel } = cfg; const tg = channel === 'telegram';
    const I = (n) => '#' + p + n;
    addTab(tab, tg ? 'Broadcast Telegram' : 'Broadcast', false, `
      ${head(tg ? 'Broadcast Telegram' : 'Broadcast', tg ? 'Kirim pesan ke grup Telegram tiap wilayah' : 'Kirim pesan ke pelanggan per wilayah')}
      <div class="mod-card"><div class="mod-grid">
        <label class="mod-lbl">Wilayah${regionSelect(p + 'Region')}</label>
        ${tg ? '' : `<label class="mod-lbl">Channel<select id="${p}Channel"><option value="wa">WhatsApp (ke tiap pelanggan)</option><option value="telegram">Telegram (ke grup wilayah)</option></select></label>
        <label class="mod-lbl">Penerima<select id="${p}Filter"><option value="all">Semua pelanggan</option><option value="online">Hanya online</option><option value="offline">Hanya offline</option></select></label>`}
        <label class="mod-lbl">Template<select id="${p}Tpl" data-tpl-select><option value="">— tanpa template —</option></select></label>
        <label class="mod-lbl full">Isi pesan<textarea class="mod-area" id="${p}Msg" placeholder="${tg ? 'Info gangguan / pengumuman untuk grup wilayah…' : 'Halo {nama}, …'}"></textarea></label>
      </div>
      <p class="mod-note">${tg
        ? 'Pesan dikirim <b>sekali</b> ke grup/chat Telegram milik wilayah yang dipilih (atur Bot Token &amp; Chat ID di Telegram › Devices). Variabel <code>{...}</code> tidak diproses di Telegram.'
        : 'Variabel: <code>{nama}</code> <code>{username}</code> <code>{paket}</code> <code>{wilayah}</code> <code>{status}</code>. Pesan WhatsApp dikirim satu per satu dengan jeda ±1,5 detik.'}</p>
      <div class="mod-toolbar">${tg ? '' : `<button class="btn-collapse" id="${p}Count">Hitung penerima</button>`}<button class="btn-login" id="${p}Send" style="flex:0 0 auto;width:auto;padding:10px 18px">${tg ? 'Kirim ke Telegram' : 'Kirim Broadcast'}</button></div>
      <div class="mod-bar" id="${p}BarWrap" hidden><i id="${p}Bar"></i></div>
      <p class="mod-msg" id="${p}Out"></p></div>`, async () => { await loadRegions(); loadTemplates(); });
    $(I('Tpl')).onchange = () => { const t = templates.find((x) => x.id === $(I('Tpl')).value); if (t) $(I('Msg')).value = t.body; };
    const payload = (dry) => ({ region: $(I('Region')).value, channel: tg ? 'telegram' : $(I('Channel')).value, filter: tg ? 'all' : $(I('Filter')).value, message: $(I('Msg')).value, dryRun: dry });
    if (!tg) $(I('Count')).onclick = async () => {
      if (!$(I('Region')).value) return msg($(I('Out')), false, 'Pilih wilayah dulu.');
      msg($(I('Out')), true, 'Menghitung…');
      const d = await j('/api/wa/broadcast', 'POST', payload(true));
      msg($(I('Out')), !!d.ok, d.ok ? `${d.recipients} penerima.${d.note ? ' ' + d.note : ''}` : d.error);
    };
    $(I('Send')).onclick = async () => {
      const out = $(I('Out'));
      if (!$(I('Region')).value) return msg(out, false, 'Pilih wilayah dulu.');
      if (!$(I('Msg')).value.trim()) return msg(out, false, 'Isi pesan wajib diisi.');
      const cnt = await j('/api/wa/broadcast', 'POST', payload(true));
      if (!cnt.ok) return msg(out, false, cnt.error);
      const ask = tg ? `Kirim pesan ke grup Telegram wilayah ${$(I('Region')).value}?` : `Kirim ke ${cnt.recipients} penerima di wilayah ${$(I('Region')).value}?`;
      if (!(await pulseConfirm(ask, { title: 'Kirim pesan sekarang?', okLabel: 'Kirim' }))) return;
      const d = await j('/api/wa/broadcast', 'POST', payload(false));
      if (!d.ok) return msg(out, false, d.error);
      if (!d.jobId) return msg(out, true, 'Terkirim ke grup Telegram wilayah.');
      $(I('BarWrap')).hidden = false; clearInterval(pollTimers[p]);
      pollTimers[p] = setInterval(async () => {
        const st = await j('/api/wa/broadcast/' + d.jobId);
        if (!st.ok) { clearInterval(pollTimers[p]); return msg(out, false, st.error); }
        $(I('Bar')).style.width = Math.round(((st.sent + st.failed) / st.total) * 100) + '%';
        msg(out, st.failed === 0, `${st.done ? 'Selesai' : 'Mengirim'}: ${st.sent} terkirim, ${st.failed} gagal dari ${st.total}.${st.errors.length ? ' Contoh error: ' + st.errors[0] : ''}`);
        if (st.done) clearInterval(pollTimers[p]);
      }, 2000);
    };
  }

  // ====================== TAMBAH PELANGGAN ======================
  let profiles = []; let pools = []; let queues = []; let optionErrors = []; let pkRegion = '';
  async function loadProfiles() {
    const d = await j('/api/ppp/profiles');
    const out = { ok: !!d.ok, error: d.error };
    pkRegion = d.region || '';
    profiles = d.data || []; pools = d.pools || []; queues = d.queues || []; optionErrors = d.optionErrors || [];
    return out;
  }
  // Muat ulang pilihan IP pool & parent queue saja (dipakai form paket kalau daftarnya kosong)
  async function reloadPoolQueueOptions() {
    const d = await j('/api/ppp/profile-options');
    if (d.ok) { pools = d.pools || []; queues = d.queues || []; optionErrors = d.optionErrors || []; }
    return d;
  }
  const rp = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
  const nextMonth = () => { const d = new Date(); d.setMonth(d.getMonth() + 1); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const todayStr = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  function addCustomerPanel() {
    addTab('cust-add', 'Tambah Pelanggan', false, `
      ${head('Tambah Pelanggan', 'Membuat PPPoE secret baru di router yang sedang terhubung')}
      <div class="mod-card"><div class="mod-grid">
        <label class="mod-lbl">Username PPPoE<input type="text" id="caUser" autocomplete="off"/></label>
        <label class="mod-lbl">Password<input type="text" id="caPass" autocomplete="off"/></label>
        <label class="mod-lbl">Paket (PPP profile)<select id="caProfile"><option value="">Memuat…</option></select><small class="mod-note" id="caPriceHint"></small></label>
        <label class="mod-lbl">Jatuh tempo<input type="date" id="caDue"/><small class="mod-note">Opsional. Otomatis diisi 1 bulan dari hari ini.</small></label>
        <label class="mod-lbl">Wilayah${regionSelect('caRegion')}</label>
        <label class="mod-lbl">Daerah<select id="caArea" data-area-select data-region-from="caRegion"><option value="">— pilih wilayah dulu —</option></select><small class="mod-note">Opsional. Daftar mengikuti wilayah yang dipilih. Kelola di menu Pelanggan › Daerah.</small></label>
        <label class="mod-lbl">Nama pelanggan<input type="text" id="caName" autocomplete="off"/></label>
        <label class="mod-lbl">No. telepon / WhatsApp<input type="text" id="caPhone" placeholder="08123456789" autocomplete="off"/></label>
        <label class="mod-lbl">IP statik (opsional)<input type="text" id="caIp" placeholder="kosong = otomatis dari pool paket" autocomplete="off" inputmode="decimal"/><small class="mod-note" id="caIpHint"></small></label>
        <div class="mod-sec full">Biaya &amp; tagihan awal</div>
        <label class="mod-lbl">Tanggal pasang<input type="date" id="caInstall"/></label>
        <label class="mod-lbl">Biaya PSB (Rp)<input type="number" min="0" step="1000" id="caPsb" placeholder="mis. 250000" inputmode="numeric"/>
          <span class="ca-chk"><input type="checkbox" id="caPsbFree"/> PSB gratis (hanya bayar biaya bulanan)</span></label>
        <label class="mod-lbl full ca-chkrow"><span class="ca-chk"><input type="checkbox" id="caProrata"/> <b>Prorata</b> — tagihan bulan pertama dihitung dari tanggal pasang sampai jatuh tempo (bukan sebulan penuh)</span></label>
        <label class="mod-lbl">Diskon<span class="ca-disc"><input type="number" min="0" id="caDisc" placeholder="0" inputmode="numeric"/><select id="caDiscType"><option value="rp">Rp</option><option value="percent">%</option></select></span></label>
        <label class="mod-lbl">Diskon berlaku untuk<select id="caDiscTarget"><option value="all">Semua tagihan awal</option><option value="psb">Biaya PSB saja</option><option value="monthly">Tagihan bulan pertama saja</option></select></label>
        <div class="full ca-sum" id="caSum"></div>
        <label class="mod-lbl full ca-chkrow"><span class="ca-chk"><input type="checkbox" id="caWelcome" checked/> Kirim WhatsApp ucapan registrasi ke pelanggan</span><small class="mod-note">Memakai template <b>Ucapan Registrasi</b> (menu Template) lewat WhatsApp wilayah, atau vendor WA event Ucapan Registrasi bila aktif. Butuh nomor WhatsApp pelanggan.</small></label>
      </div>
      <div class="mod-toolbar"><button class="btn-login" id="caSave" style="flex:0 0 auto;width:auto;padding:10px 18px">Simpan Pelanggan</button></div>
      <p class="mod-msg" id="caMsg"></p></div>
      <p class="mod-note">Invoice awal (Biaya Pasang + tagihan bulan pertama) otomatis muncul di menu Invoice. Data disimpan di comment secret dengan format <code>Nama | Wilayah | Telepon</code> sehingga langsung terbaca di daftar pelanggan. IP statik disimpan sebagai <code>remote-address</code> secret; pakai IP di luar rentang pool paket supaya tidak bentrok.</p>`, async () => {
      await Promise.all([loadRegions(), loadAreas()]);
      const r = await loadProfiles();
      $('#caProfile').innerHTML = r.ok ? '<option value="">— pilih paket —</option>' + profiles.map((p) => `<option value="${esc(p.name)}">${esc(p.name)}${p.rateLimit ? ' (' + esc(p.rateLimit) + ')' : ''}${p.price ? ' — ' + rp(p.price) + '/bln' : ''}</option>`).join('') : '<option value="">(router belum terhubung)</option>';
      if (!$('#caDue').value) $('#caDue').value = nextMonth();
      if (!$('#caInstall').value) $('#caInstall').value = todayStr();
      if (!r.ok) msg($('#caMsg'), false, r.error || 'Hubungkan router dulu.');
      if (window.__psbPending) applyPsbPrefill();
      caPreview();
    });
    function clearPsbPending() {
      window.__psbPending = null;
      const el = $('#caPsbNote'); if (el) el.remove();
    }
    function applyPsbPrefill() {
      const p = window.__psbPending; if (!p) return;
      if (p.name) $('#caName').value = p.name;
      if (p.phone) $('#caPhone').value = p.phone;
      if (p.region) $('#caRegion').value = p.region;
      const prof = p.packageProfile || p.packageName || '';
      if (prof && [...$('#caProfile').options].some((o) => o.value === prof)) $('#caProfile').value = prof;
      const same = !p.region || !pkRegion || String(p.region).trim().toLowerCase() === String(pkRegion).trim().toLowerCase();
      const profMissing = !!prof && $('#caProfile').value !== prof;
      const old = $('#caPsbNote'); if (old) old.remove();
      const el = document.createElement('div');
      el.id = 'caPsbNote';
      el.className = 'mod-msg' + (same && !profMissing ? '' : ' err');
      el.innerHTML = `<b>Dari PSB ${esc(p.code || '')}</b> — data calon pelanggan sudah diisi otomatis. `
        + (profMissing ? `Paket <b>${esc(prof)}</b> belum ada di router aktif; pilih paket yang sesuai atau hubungkan router wilayahnya. ` : '')
        + (same ? 'Lengkapi username, password, dan biaya lalu simpan pelanggan.' : `Router aktif wilayah <b>${esc(pkRegion || '-')}</b>, sedangkan PSB wilayah <b>${esc(p.region)}</b>. Hubungkan router wilayah PSB dulu.`);
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'ui-link'; btn.style.marginTop = '8px'; btn.textContent = 'Batalkan isian PSB';
      btn.onclick = clearPsbPending;
      el.appendChild(btn);
      const card = $('#panel-cust-add .mod-card'); if (card) card.prepend(el); else $('#panel-cust-add').prepend(el);
    }
    const caBody = () => ({ profile: $('#caProfile').value, installDate: $('#caInstall').value, due: $('#caDue').value, psbFree: $('#caPsbFree').checked, psbFee: $('#caPsb').value, prorata: $('#caProrata').checked, discountValue: $('#caDisc').value, discountType: $('#caDiscType').value, discountTarget: $('#caDiscTarget').value });
    let caTimer = null;
    function caPreview() {
      clearTimeout(caTimer);
      caTimer = setTimeout(async () => {
        const box = $('#caSum'); if (!box) return;
        $('#caPsb').disabled = $('#caPsbFree').checked;
        if (!$('#caProfile').value) { box.innerHTML = ''; return; }
        const d = await j('/api/ppp/signup-preview', 'POST', caBody());
        if (!d.ok) { box.innerHTML = `<span class="mod-msg err">${esc(d.error)}</span>`; return; }
        const row = (l, v, neg) => `<div class="ca-r${neg ? ' neg' : ''}"><span>${l}</span><b>${neg ? '− ' : ''}${rp(v)}</b></div>`;
        box.innerHTML = '<div class="ca-t">Tagihan awal yang akan dibuat</div>'
          + (d.psbFree ? '<div class="ca-r"><span>Biaya PSB</span><b>Gratis</b></div>' : row('Biaya PSB', d.psbFee))
          + row(d.prorata ? `Prorata (${d.prorata.days}/${d.prorata.cycle} hari)` : 'Biaya bulanan', d.monthly)
          + (d.psbDisc + d.monDisc ? row('Diskon', d.psbDisc + d.monDisc, true) : '')
          + `<div class="ca-r ca-tot"><span>Total dibayar pelanggan</span><b>${rp(d.total)}</b></div>`;
      }, 250);
    }
    ['caProfile', 'caInstall', 'caDue', 'caPsb', 'caPsbFree', 'caProrata', 'caDisc', 'caDiscType', 'caDiscTarget'].forEach((id) => { $('#' + id).addEventListener('input', caPreview); $('#' + id).addEventListener('change', caPreview); });
    $('#caRegion').addEventListener('change', refillAreaSelects);
    $('#caProfile').addEventListener('change', () => {
      const p = profiles.find((x) => x.name === $('#caProfile').value);
      $('#caPriceHint').textContent = p ? (p.price ? 'Harga paket: ' + rp(p.price) + ' per bulan' : 'Harga paket belum diisi (atur di menu Paket Internet).') : '';
      $('#caIpHint').textContent = p && p.remote ? `Pool paket ini: ${p.remote}${p.remoteRanges ? ' (' + p.remoteRanges + ')' : ''}. Isi IP statik di luar rentang ini.` : '';
    });
    $('#caSave').onclick = async () => {
      const caUsername = $('#caUser').value.trim();
      const d = await j('/api/ppp/secrets', 'POST', { username: $('#caUser').value, password: $('#caPass').value, profile: $('#caProfile').value, region: $('#caRegion').value, area: $('#caArea').value, name: $('#caName').value, phone: $('#caPhone').value, staticIp: $('#caIp').value, ...caBody(), sendWelcome: $('#caWelcome').checked });
      let okText = 'Pelanggan ditambahkan.';
      if (d.ok) {
        if (d.invoices && d.invoices.length) okText += ' Invoice: ' + d.invoices.map((x) => x.code + ' (' + x.type + ' ' + rp(x.total) + ')').join(', ') + '.';
        if (d.welcome === 'terkirim') okText += ' WA ucapan registrasi terkirim.';
        if (d.warnings && d.warnings.length) okText += ' ⚠ ' + d.warnings.join(' ');
        const pend = window.__psbPending;
        if (pend && pend.id && caUsername) {
          try {
            const l = await j('/api/psb/' + encodeURIComponent(pend.id) + '/link', 'POST', { username: caUsername });
            if (l.ok) okText += ' PSB ' + (pend.code || '') + ' ditandai aktif.';
          } catch (e) { /* PSB tetap bisa dihubungkan manual */ }
        }
        clearPsbPending();
      }
      msg($('#caMsg'), !!d.ok, d.ok ? okText : d.error);
      if (d.ok) ['caUser', 'caPass', 'caName', 'caPhone', 'caIp', 'caPsb', 'caDisc'].forEach((i) => { $('#' + i).value = ''; });
      if (d.ok) { $('#caDue').value = nextMonth(); $('#caInstall').value = todayStr(); caPreview(); }
    };
  }

  // ====================== BLOK / DESA ======================
  function areaPanel() {
    addTab('areas', 'Daerah', true, `
      ${head('Daerah', 'Pengelompokan pelanggan per daerah (blok rumah atau desa), masing-masing khusus satu wilayah')}
      <div class="mod-card"><div class="mod-toolbar">
        <select id="arRegion" data-region-select style="flex:0 1 220px;min-width:150px;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font:14px var(--sans)"><option value="">— pilih wilayah —</option></select>
        <input type="text" id="arNew" maxlength="60" placeholder="Nama daerah, mis. Kosambi" style="flex:1;min-width:200px;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font:14px var(--sans)"/>
        <button class="btn-login" id="arAdd" style="flex:0 0 auto;width:auto;padding:10px 18px">Tambah</button></div>
        <p class="mod-msg" id="arMsg"></p></div>
      <div class="table-wrap"><table class="table-stack"><thead><tr><th>Daerah</th><th>Wilayah</th><th data-acc-col>Akun</th><th>Pelanggan</th><th>Aksi</th></tr></thead><tbody id="arTable"></tbody></table></div>
      <p class="mod-note">Setiap daerah hanya muncul untuk pelanggan di wilayahnya (mis. Kosambi hanya untuk wilayah Beber-Jatipancur), dan akun hanya melihat daerah di wilayah aksesnya. Pilih saat <b>Tambah Pelanggan</b> atau <b>Edit pelanggan</b>, lalu saring di daftar pelanggan. Data disimpan di Pulse, bukan di router. Mengganti nama otomatis ikut memperbarui pelanggannya. Daerah yang masih dipakai pelanggan tidak bisa dihapus.</p>`, refreshAreas);
    const add = async () => {
      const d = await j('/api/areas', 'POST', { name: $('#arNew').value, region: $('#arRegion').value });
      msg($('#arMsg'), !!d.ok, d.ok ? 'Daerah ditambahkan.' : d.error);
      if (d.ok) { $('#arNew').value = ''; refreshAreas(true); }
    };
    $('#arAdd').onclick = add;
    $('#arNew').addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
    $('#arTable').addEventListener('click', async (e) => {
      const ed = e.target.closest('[data-ar-edit]'), del = e.target.closest('[data-ar-del]'), rg = e.target.closest('[data-ar-reg]');
      const btn = ed || del || rg; if (!btn) return;
      const a = areas.find((x) => x.id === (btn.dataset.arEdit || btn.dataset.arDel || btn.dataset.arReg));
      if (!a) return;
      if (ed || rg) {
        const regOpts = regions.map((r) => `<option value="${esc(r.name)}"${a.region && r.name.toLowerCase() === a.region.toLowerCase() ? ' selected' : ''}>${esc(r.name)}</option>`).join('');
        const lockReg = a.region && a.customers > 0 && !a.orphan;
        modal('Edit daerah', `
          <div class="ar-edit">
            <div class="ar-hero"><span class="ar-ico">${ic('pin', 20)}</span><div><b>${esc(a.name)}</b><small>${a.region ? esc(a.region) : 'Umum (belum ada wilayah)'} · ${a.customers} pelanggan</small></div></div>
            ${a.orphan ? `<div class="ar-warn">Wilayah <b>${esc(a.region)}</b> sudah tidak ada (kemungkinan sudah diganti nama). Pilih wilayah yang benar di bawah.</div>` : ''}
            <label class="mod-lbl">Nama daerah<input type="text" id="arEdName" maxlength="60" value="${esc(a.name)}" autocomplete="off"/></label>
            <label class="mod-lbl">Wilayah<select id="arEdReg"><option value="">— pilih wilayah —</option>${regOpts}</select>
              <small class="mod-note">${lockReg ? 'Wilayah dikunci karena daerah ini masih dipakai pelanggan. Pindahkan pelanggannya dulu.' : 'Daerah hanya muncul untuk pelanggan di wilayah ini.'}</small></label>
            <p class="mod-msg" id="arEdMsg"></p>
          </div>`, [
          { text: 'Batal', onClick: (x) => x.close() },
          { text: 'Simpan', primary: true, onClick: async (x) => {
            const name = $('#arEdName', x.ov).value.trim(), region = $('#arEdReg', x.ov).value;
            if (!name) return msg($('#arEdMsg', x.ov), false, 'Nama daerah wajib diisi.');
            if (!region) return msg($('#arEdMsg', x.ov), false, 'Pilih wilayah.');
            if (name === a.name && region.toLowerCase() === (a.region || '').toLowerCase()) return x.close();
            const payload = { name }; if (region.toLowerCase() !== (a.region || '').toLowerCase()) payload.region = region;
            const d = await j('/api/areas/' + encodeURIComponent(a.id), 'PUT', payload);
            if (!d.ok) return msg($('#arEdMsg', x.ov), false, d.error || 'Gagal menyimpan.');
            x.close(); msg($('#arMsg'), true, 'Daerah diperbarui.'); refreshAreas(true);
          } }]);
        setTimeout(() => { const i = document.getElementById('arEdName'); if (i) { i.focus(); i.select(); } }, 30);
        if (lockReg) setTimeout(() => { const r = document.getElementById('arEdReg'); if (r) r.disabled = true; }, 0);
        return;
      } else if (await pulseConfirm('Daerah ini akan dihapus dari daftar. Pelanggan yang memakainya tidak dihapus.', { title: 'Hapus daerah "' + a.name + '"?', danger: true, okLabel: 'Hapus' })) {
        const d = await j('/api/areas/' + encodeURIComponent(a.id), 'DELETE');
        msg($('#arMsg'), !!d.ok, d.ok ? 'Daerah dihapus.' : d.error); refreshAreas(true);
      }
    });
  }
  async function refreshAreas(keepMsg) {
    await loadAreas();
    if (keepMsg !== true) msg($('#arMsg'), true, '');
    const showAcc = areas.some((a) => a.accounts !== undefined);
    const th = document.querySelector('[data-acc-col]'); if (th) th.hidden = !showAcc;
    const accCell = (a) => !showAcc ? '' : `<td data-label="Akun">${a.accounts === null ? '<span class="muted">Semua akun</span>' : (a.accounts && a.accounts.length ? a.accounts.map(esc).join(', ') : '<span class="muted">Hanya admin semua wilayah</span>')}</td>`;
    $('#arTable').innerHTML = areas.length ? areas.map((a) => `<tr><td data-label="Daerah"><b>${esc(a.name)}</b></td><td data-label="Wilayah">${a.region ? esc(a.region) + (a.orphan ? ' <span class="mod-pill warn">wilayah lama</span>' : '') : '<span class="muted">Umum (belum diatur)</span>'}</td>${accCell(a)}<td data-label="Pelanggan">${a.customers}</td>
      <td data-label=""><div class="mod-actions"><button class="btn-mini" data-ar-edit="${esc(a.id)}">Edit</button><button class="btn-mini" data-ar-del="${esc(a.id)}">Hapus</button></div></td></tr>`).join('')
      : `<tr><td colspan="${showAcc ? 5 : 4}" class="muted">Belum ada daerah. Pilih wilayah, isi nama, lalu Tambah.</td></tr>`;
  }

  // ====================== ANOMALI LOGIN ======================
  function anomaliPanel() {
    addTab('anomali', 'Anomali Login', true, `
      ${head('Anomali Login', 'Dibaca dari log & sesi aktif router')}
      <div class="mod-toolbar"><button class="btn-collapse" id="anRefresh">Muat ulang</button></div><p class="mod-msg" id="anMsg"></p>
      <div class="mod-card"><h3>Gagal login (dari log router)</h3><div class="table-wrap"><table class="table-stack"><thead><tr><th>Username</th><th>Jumlah</th><th>Terakhir</th><th>Pesan</th></tr></thead><tbody id="anFailed"></tbody></table></div></div>
      <div class="mod-card"><h3>Sesi ganda (satu username aktif lebih dari sekali)</h3><div class="table-wrap"><table class="table-stack"><thead><tr><th>Username</th><th>Sesi</th></tr></thead><tbody id="anDup"></tbody></table></div></div>
      <div class="mod-card"><h3>Caller-ID dipakai banyak username</h3><div class="table-wrap"><table class="table-stack"><thead><tr><th>Caller-ID (MAC)</th><th>Username</th></tr></thead><tbody id="anShared"></tbody></table></div></div>`, loadAnomali);
    $('#anRefresh').onclick = loadAnomali;
  }
  async function loadAnomali() {
    msg($('#anMsg'), true, 'Memuat…');
    const d = await j('/api/ppp/anomalies');
    if (!d.ok) return msg($('#anMsg'), false, d.error || 'Gagal memuat.');
    d.failed = d.failed || []; d.duplicate = d.duplicate || []; d.sharedCaller = d.sharedCaller || [];
    if (d.note) msg($('#anMsg'), false, d.note); else msg($('#anMsg'), true, `${d.logLines || 0} baris log dibaca.`);
    const none = (n) => `<tr><td colspan="${n}" class="muted">Tidak ada.</td></tr>`;
    $('#anFailed').innerHTML = d.failed.length ? d.failed.map((f) => `<tr><td data-label="Username">${esc(f.username)}</td><td data-label="Jumlah"><span class="mod-pill bad">${f.count}×</span></td><td data-label="Terakhir">${esc(f.last)}</td><td data-label="Pesan">${esc(f.message)}</td></tr>`).join('') : none(4);
    $('#anDup').innerHTML = d.duplicate.length ? d.duplicate.map((x) => `<tr><td data-label="Username">${esc(x.username)}</td><td data-label="Sesi">${x.sessions.map((s) => esc(`${s.address} · ${s.callerId} · ${s.uptime}${s.source ? ' · ' + s.source : ''}`)).join('<br>')}</td></tr>`).join('') : none(2);
    $('#anShared').innerHTML = d.sharedCaller.length ? d.sharedCaller.map((x) => `<tr><td data-label="Caller-ID">${esc(x.callerId)}</td><td data-label="Username">${x.users.map(esc).join(', ')}</td></tr>`).join('') : none(2);
  }

  // ====================== PAKET INTERNET ======================
  const UNIT_NAME = { k: 'Kbps', m: 'Mbps', g: 'Gbps' };
  // "10M/20M" -> { up, dn, unit } ; null jika bukan format sederhana (burst, dll.)
  function parseRate(rl) {
    const m = String(rl || '').trim().match(/^(\d+(?:\.\d+)?)([kKmMgG]?)\/(\d+(?:\.\d+)?)([kKmMgG]?)$/);
    if (!m) return null;
    // Normalisasi ke bps (tanpa satuan = bps), lalu pilih satuan terbesar yang pas untuk keduanya
    const mul = { '': 1, k: 1e3, m: 1e6, g: 1e9 };
    const a = Math.round(parseFloat(m[1]) * mul[m[2].toLowerCase()]), b = Math.round(parseFloat(m[3]) * mul[m[4].toLowerCase()]);
    for (const [u, f] of [['G', 1e9], ['M', 1e6], ['k', 1e3]]) {
      if (a % f === 0 && b % f === 0 && a >= f && b >= f) return { up: String(a / f), dn: String(b / f), unit: u };
    }
    return null;
  }
  const speedPill = (cls, icon, n, u) => `<span class="pk-pill ${cls}">${ic(icon, 13)}${esc(n)} ${UNIT_NAME[String(u).toLowerCase()] || 'bps'}</span>`;
  function speedCell(rl) {
    if (!rl) return '<span class="muted">—</span>';
    const m = String(rl).trim().match(/^(\d+(?:\.\d+)?)([kKmMgG]?)\/(\d+(?:\.\d+)?)([kKmMgG]?)$/);
    if (!m) return `<span class="pk-pill raw">${esc(rl)}</span>`;
    return `<span class="pk-speed">${speedPill('up', 'up', m[1], m[2])}${speedPill('dn', 'down', m[3], m[4])}</span>`;
  }
  let pkCatMounted = false;
  // Katalog Paket (catalog.js) = satu-satunya tampilan tab Paket Internet.
  function showPaket() {
    const root = $('#pkCatRoot');
    if (!root) return;
    if (!window.PulseCatalog) { root.innerHTML = '<p class="mod-msg err">catalog.js belum termuat. Muat ulang halaman (Ctrl+F5).</p>'; return; }
    if (!pkCatMounted) { window.PulseCatalog.mount(root, { modal, j, ic, msg, rp, esc }); pkCatMounted = true; }
    window.PulseCatalog.show();
  }
  function paketPanel() {
    addTab('paket', 'Paket Internet', false, '<div id="pkCatRoot"></div>', showPaket);
  }
  let pkQuery = '';

  function openPaketModal(p) {
    const edit = !!p;
    const parsed = edit ? parseRate(p.rateLimit) : { up: '', dn: '', unit: 'M' };
    const st = { unit: parsed ? parsed.unit : 'M', raw: edit && !parsed && !!p.rateLimit, sync: parsed ? parsed.up === parsed.dn : true };
    const locals = [...new Set(profiles.map((x) => x.local).filter(Boolean))].slice(0, 6);
    const poolOpts = pools.map((x) => `<option value="${esc(x.name)}" data-icon="database" data-sub="${esc(x.ranges || '')}" ${p && p.remote === x.name ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
    const queueOpts = queues.map((x) => `<option value="${esc(x.name)}" data-icon="sliders" data-sub="${esc(x.type)}" ${p && p.parentQueue === x.name ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
    const extraQ = p && p.parentQueue && !queues.some((x) => x.name === p.parentQueue) ? `<option value="${esc(p.parentQueue)}" selected>${esc(p.parentQueue)}</option>` : '';
    const extra = p && p.remote && !pools.some((x) => x.name === p.remote) ? `<option value="${esc(p.remote)}" selected>${esc(p.remote)}</option>` : '';
    const fld = (id, label, icon, val, ph, extraAttr) => `<label class="ui-f"><span class="ui-fl">${label}</span><span class="ui-in">${ic(icon, 18)}<input id="${id}" type="text" value="${esc(val || '')}" placeholder="${esc(ph || '')}" autocomplete="off" ${extraAttr || ''}/></span></label>`;
    const m = modal(edit ? 'Edit Paket' : 'Tambah Paket', `
      <div class="ui-grid">
        <div class="full">${fld('pkName', 'Nama paket', 'package', edit ? p.name : '', 'Paket Upto 5M atau PAKET-10MBPS', edit ? 'disabled' : '')}${edit ? '<p class="ui-hint" style="margin-top:6px">Nama paket tidak bisa diubah karena dipakai oleh pelanggan.</p>' : ''}</div>
        <div class="ui-f full">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px"><span class="ui-fl">Kecepatan <em>upload / download</em></span><button type="button" class="ui-link" id="pkRawBtn"></button></div>
          <div id="pkSimple">
            <div class="pk-presets" id="pkPre">${[5, 10, 20, 30, 50, 100].map((n) => `<button type="button" data-pre="${n}">${n} Mbps</button>`).join('')}</div>
            <div class="pk-speedrow" style="margin-top:12px">
              <label class="ui-f"><span class="ui-fl">Upload</span><span class="ui-in">${ic('up', 18)}<input id="pkUp" type="number" min="0" step="any" inputmode="decimal" placeholder="10"/><span class="ui-unit" data-unit></span></span></label>
              <label class="ui-f"><span class="ui-fl">Download</span><span class="ui-in" id="pkDnBox">${ic('down', 18)}<input id="pkDn" type="number" min="0" step="any" inputmode="decimal" placeholder="10"/><span class="ui-unit" data-unit></span></span></label>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-top:12px">
              <label class="pk-sw"><input type="checkbox" id="pkSync"/><i></i>Samakan upload dan download</label>
              <div class="ui-seg ui-seg--sm" id="pkUnit"><button type="button" data-u="k">Kbps</button><button type="button" data-u="M">Mbps</button><button type="button" data-u="G">Gbps</button></div>
            </div>
          </div>
          <label class="ui-f" id="pkRawWrap" hidden><span class="ui-in">${ic('sliders', 18)}<input id="pkRaw" type="text" value="${esc(edit ? p.rateLimit : '')}" placeholder="10M/10M 20M/20M 8M/8M 8/8" autocomplete="off"/></span><span class="ui-hint">Format MikroTik lengkap: rx/tx, burst-limit, burst-threshold, burst-time, dan seterusnya.</span></label>
        </div>
        <div class="full">${fld('pkPrice', 'Harga per bulan <em>Rupiah</em>', 'tag', edit && p.price ? p.price : '', '150000', 'inputmode="numeric"')}<p class="ui-hint" style="margin-top:6px">Disimpan di Pulse (bukan di router). ${pkRegion ? `Harga ini khusus <b>wilayah ${esc(pkRegion)}</b>; wilayah lain tidak terpengaruh. Kosongkan untuk memakai harga umum.` : 'Router ini belum punya wilayah, jadi ini harga umum (cadangan semua wilayah). Kosongkan jika belum ada harga.'}</p></div>
        <div class="pk-prev full"><span>Rate-limit yang dikirim ke router</span><code id="pkPrev"></code></div>
        <div class="ui-f">${fld('pkLocal', 'Local address', 'router', edit ? p.local : '', '10.10.0.1', 'inputmode="decimal"').replace('<label class="ui-f">', '<div class="ui-f">').replace(/<\/label>$/, '</div>')}${locals.length ? `<div class="pk-chips" id="pkLocals">${locals.map((l) => `<button type="button" data-l="${esc(l)}">${esc(l)}</button>`).join('')}</div>` : ''}</div>
        <label class="ui-f"><span class="ui-fl">IP Pool <em>dari MikroTik</em></span><select id="pkRemote"><option value="">Tanpa pool</option>${poolOpts}${extra}</select><span class="ui-hint" id="pkPoolHint"></span></label>
        <label class="ui-f full"><span class="ui-fl">Parent Queue <em>dari MikroTik</em></span><select id="pkParent"><option value="">Tanpa parent queue</option>${queueOpts}${extraQ}</select><span class="ui-hint" id="pkQueueHint">Antrean induk tempat queue dinamis pelanggan paket ini ditempatkan.</span></label>
        <div class="full"><button type="button" class="ui-link" id="pkReloadOpts">Muat ulang daftar pool &amp; parent queue dari router</button></div>
      </div>
      <p class="ui-msg" id="pkErr"></p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: edit ? 'Simpan Perubahan' : 'Tambah Paket', icon: edit ? 'save' : 'plus', primary: true, onClick: async (c) => {
        const err = $('#pkErr', c.ov); err.className = 'ui-msg'; err.textContent = '';
        const fail = (t) => { err.className = 'ui-msg err'; err.innerHTML = ic('alert', 16) + '<span>' + esc(t) + '</span>'; };
        const name = $('#pkName', c.ov).value.trim();
        if (!name) return fail('Nama paket wajib diisi.');
        if (name.length > 64) return fail('Nama paket maksimal 64 karakter.');
        if (/[\x00-\x1f"]/.test(name)) return fail('Nama paket tidak boleh mengandung tanda kutip ganda atau karakter kontrol.');
        const rate = build();
        if (rate === null) return fail('Isi upload dan download, atau kosongkan keduanya jika paket tanpa batas kecepatan.');
        const price = $('#pkPrice', c.ov).value.replace(/[^\d]/g, '');
        const body = { name, price, rateLimit: rate, local: $('#pkLocal', c.ov).value.trim(), remote: $('#pkRemote', c.ov).value, parentQueue: $('#pkParent', c.ov).value };
        c.btn.disabled = true;
        const d = edit ? await j('/api/ppp/profiles/' + encodeURIComponent(p.id), 'PUT', body) : await j('/api/ppp/profiles', 'POST', body);
        c.btn.disabled = false;
        if (!d.ok) return fail(d.error || 'Gagal menyimpan paket.');
        c.close();
        msg($('#pkMsg'), true, edit ? `Paket ${name} diperbarui.` : `Paket ${name} ditambahkan.`);
        loadPaket(true);
      } },
    ], { icon: 'package' });

    const q = (sel) => $(sel, m.ov);
    // Isi ulang dropdown pool & parent queue; pilihan yang sedang dipakai paket tetap dipertahankan
    function fillPoolQueue() {
      const curPool = q('#pkRemote').value || (edit ? p.remote : '');
      const curQ = q('#pkParent').value || (edit ? p.parentQueue : '');
      const po = pools.map((x) => `<option value="${esc(x.name)}" data-icon="database" data-sub="${esc(x.ranges || '')}">${esc(x.name)}</option>`).join('');
      const qo = queues.map((x) => `<option value="${esc(x.name)}" data-icon="sliders" data-sub="${esc(x.type)}">${esc(x.name)}</option>`).join('');
      const xp = curPool && !pools.some((x) => x.name === curPool) ? `<option value="${esc(curPool)}">${esc(curPool)}</option>` : '';
      const xq = curQ && !queues.some((x) => x.name === curQ) ? `<option value="${esc(curQ)}">${esc(curQ)}</option>` : '';
      q('#pkRemote').innerHTML = '<option value="">Tanpa pool</option>' + po + xp;
      q('#pkParent').innerHTML = '<option value="">Tanpa parent queue</option>' + qo + xq;
      q('#pkRemote').value = curPool || ''; q('#pkParent').value = curQ || '';
      const errPool = optionErrors.find((x) => /^IP pool/.test(x)), errQ = optionErrors.find((x) => /^(Queue Tree|Simple Queue)/.test(x));
      q('#pkPoolHint').textContent = errPool ? 'Gagal memuat IP pool: ' + errPool.replace(/^IP pool:\s*/, '') : (pools.length ? '' : 'Router belum punya IP pool (buat dulu di IP > Pool).');
      q('#pkQueueHint').textContent = errQ ? 'Gagal memuat parent queue: ' + errQ.replace(/^[^:]+:\s*/, '') : (queues.length ? 'Antrean induk tempat queue dinamis pelanggan paket ini ditempatkan.' : 'Router belum punya Queue Tree / Simple Queue untuk dijadikan parent.');
    }
    q('#pkReloadOpts').onclick = async () => {
      const b = q('#pkReloadOpts'); b.disabled = true; b.textContent = 'Memuat...';
      const d = await reloadPoolQueueOptions();
      b.disabled = false; b.textContent = 'Muat ulang daftar pool & parent queue dari router';
      if (!d.ok) { q('#pkPoolHint').textContent = d.error || 'Gagal memuat dari router.'; return; }
      fillPoolQueue();
    };
    fillPoolQueue();
    if (!pools.length || !queues.length) q('#pkReloadOpts').click(); // daftar kosong -> coba ambil ulang otomatis
    const up = q('#pkUp'), dn = q('#pkDn');
    if (parsed) { up.value = parsed.up; dn.value = parsed.dn; }
    q('#pkSync').checked = st.sync;
    // hasil rate-limit: '' = tanpa batas, null = belum lengkap
    function build() {
      if (st.raw) return q('#pkRaw').value.trim();
      const u = up.value.trim(), d = (st.sync ? up.value : dn.value).trim();
      if (!u && !d) return '';
      if (!u || !d || Number(u) <= 0 || Number(d) <= 0) return null;
      return `${u}${st.unit}/${d}${st.unit}`;
    }
    function refresh() {
      q('#pkSimple').hidden = st.raw; q('#pkRawWrap').hidden = !st.raw;
      q('#pkRawBtn').textContent = st.raw ? 'Kembali ke mode sederhana' : 'Tulis manual';
      $$('[data-unit]', m.ov).forEach((x) => { x.textContent = UNIT_NAME[st.unit.toLowerCase()]; });
      $$('#pkUnit button', m.ov).forEach((x) => x.classList.toggle('on', x.dataset.u === st.unit));
      dn.disabled = st.sync; q('#pkDnBox').classList.toggle('is-off', st.sync);
      if (st.sync) dn.value = up.value;
      $$('#pkPre button', m.ov).forEach((x) => x.classList.toggle('on', st.unit === 'M' && up.value === x.dataset.pre && (st.sync || dn.value === x.dataset.pre)));
      const r = build();
      q('#pkPrev').textContent = r === null ? 'belum lengkap' : (r || 'tanpa batas');
    }
    q('#pkRawBtn').onclick = () => {
      if (st.raw) { const pr = parseRate(q('#pkRaw').value); if (pr) { up.value = pr.up; dn.value = pr.dn; st.unit = pr.unit; st.sync = pr.up === pr.dn; q('#pkSync').checked = st.sync; } st.raw = false; }
      else { const r = build(); if (r) q('#pkRaw').value = r; st.raw = true; }
      refresh();
    };
    q('#pkRaw').addEventListener('input', refresh);
    up.addEventListener('input', refresh); dn.addEventListener('input', refresh);
    q('#pkSync').addEventListener('change', (e) => { st.sync = e.target.checked; refresh(); });
    q('#pkUnit').addEventListener('click', (e) => { const b2 = e.target.closest('button'); if (b2) { st.unit = b2.dataset.u; refresh(); } });
    q('#pkPre').addEventListener('click', (e) => { const b2 = e.target.closest('button'); if (!b2) return; st.unit = 'M'; st.sync = true; q('#pkSync').checked = true; up.value = b2.dataset.pre; refresh(); });
    const lc = q('#pkLocals'); if (lc) lc.addEventListener('click', (e) => { const b2 = e.target.closest('button'); if (b2) q('#pkLocal').value = b2.dataset.l; });
    refresh();
    // Mode ubah: jangan auto-fokus ke Upload (bikin keyboard/kursor langsung muncul). Mode tambah: fokus nama hanya di desktop.
    if (!edit && !(window.matchMedia && matchMedia('(pointer:coarse)').matches)) setTimeout(() => { const f = q('#pkName'); if (f) f.focus({ preventScroll: true }); }, 60);
  }

  // ---- Paket & harga per wilayah (tanpa pindah router) ----
  const digits = (v) => String(v == null ? '' : v).replace(/[^\d]/g, '');
  const fmtNum = (v) => { const d = digits(v).replace(/^0+(?=\d)/, ''); return d ? Number(d).toLocaleString('id-ID') : ''; };
  // Penanda asal harga: harga wilayah (hijau) / ikut harga umum (kuning) / belum ada (abu)
  function priceTag(src, price) {
    if (src === 'wilayah') return `<span class="pkr-tag w">${ic('tag', 12)}Harga wilayah</span>`;
    if (price) return `<span class="pkr-tag u">Ikut harga umum ${rp(price)}</span>`;
    return '<span class="pkr-tag n">Belum ada harga</span>';
  }
  function pkrRow(g, p) {
    const own = p.priceSource === 'wilayah' ? digits(p.price) : '';
    const hay = [p.name, p.rateLimit, p.local, p.remote, p.remoteRanges, p.parentQueue, p.routers.join(' ')].join(' ').toLowerCase();
    const price = g.canEditPrice
      ? `<div class="pkr-pc"><label class="ui-in pkr-in"><span class="pkr-rp">Rp</span><input type="text" inputmode="numeric" class="pkr-price" autocomplete="off" value="${fmtNum(own)}" data-orig="${own}" placeholder="${p.price ? fmtNum(p.price) : '0'}" aria-label="Harga ${esc(p.name)} per bulan"/></label><span class="pkr-src">${priceTag(p.priceSource, p.price)}</span></div>`
      : `<div class="pkr-pc">${p.price ? `<b>${rp(p.price)}</b>` : '<span class="muted">—</span>'}<span class="pkr-src">${priceTag(p.priceSource, p.price)}</span></div>`;
    return `<tr data-pkr-profile="${esc(p.name)}" data-hay="${esc(hay)}">
      <td data-label="Paket"><div class="pk-name"><span class="ico">${ic('zap', 18)}</span><div><b>${esc(p.name)}</b>${p.routers.length > 1 ? `<div class="mod-note">${p.routers.length} router</div>` : ''}</div></div></td>
      <td data-label="Kecepatan">${speedCell(p.rateLimit)}</td>
      <td data-label="Local address">${esc(p.local) || '<span class="muted">—</span>'}</td>
      <td data-label="IP Pool">${esc(p.remote) || '<span class="muted">—</span>'}${p.remoteRanges ? `<div class="mod-note">${esc(p.remoteRanges)}</div>` : ''}</td>
      <td data-label="Parent Queue">${esc(p.parentQueue) || '<span class="muted">—</span>'}</td>
      <td data-label="Pelanggan"><span class="pk-users">${ic('users', 16)}${p.users == null ? '—' : p.users}</span></td>
      <td data-label="Harga / bulan">${price}</td>
      <td data-label="">${g.canEditPrice ? `<button type="button" class="btn-mini pk-edit" data-pkr-save disabled>${ic('save', 14)}Simpan</button>` : ''}</td></tr>`;
  }
  async function loadPkRegions() {
    const box = $('#pkRegBox'), btn = $('#pkRegLoad'); box.innerHTML = '<p class="mod-note">Memuat paket lengkap dari router tiap wilayah…</p>';
    btn.disabled = true;
    const d = await j('/api/packages');
    btn.disabled = false;
    if (!d.ok) { box.innerHTML = `<p class="mod-msg err">${esc(d.error || 'Gagal memuat.')}</p>`; return; }
    if (!d.regions.length) { box.innerHTML = '<p class="mod-note">Belum ada router yang bisa Anda lihat.</p>'; return; }
    const allPk = d.regions.reduce((n, g) => n + g.packages.length, 0);
    const allUsers = d.regions.reduce((n, g) => n + g.packages.reduce((m, p) => m + (+p.users || 0), 0), 0);
    const bad = d.regions.reduce((n, g) => n + g.routers.filter((r) => !r.ok).length, 0);
    box.innerHTML = `<div class="pkr-bar"><label class="ui-in">${ic('search', 17)}<input type="search" id="pkrSearch" placeholder="Cari paket, kecepatan, pool, atau parent queue" autocomplete="off"/></label>
        <span class="pkr-sum">${d.regions.length} wilayah · ${allPk} paket · ${allUsers} pelanggan${bad ? ` · <b class="pkr-badtxt">${bad} router gagal dibaca</b>` : ''}</span></div>`
      + d.regions.map((g) => `<div class="pkr-card" data-pkr-region="${esc(g.region)}">
      <div class="pkr-head"><span class="ico">${ic('server', 18)}</span><b>${g.region ? 'Wilayah ' + esc(g.region) : 'Tanpa wilayah (harga umum)'}</b>
        <span class="pkr-routers">${g.routers.map((r) => `<span class="pkr-chip ${r.ok ? 'ok' : 'bad'}" title="${r.ok ? r.total + ' paket' : esc(r.error || 'gagal dibaca')}"><i></i>${esc(r.label)}${r.ok ? '' : ' — gagal dibaca'}</span>`).join('')}</span></div>
      <div class="table-wrap"><table class="table-stack pk-table pkr-table"><thead><tr><th>Paket</th><th>Kecepatan</th><th>Local address</th><th>IP Pool</th><th>Parent Queue</th><th>Pelanggan</th><th>Harga / bulan</th><th></th></tr></thead><tbody>${g.packages.length ? g.packages.map((p) => pkrRow(g, p)).join('') : '<tr><td colspan="8" class="muted">Tidak ada paket terbaca.</td></tr>'}</tbody></table></div>
      ${g.canEditPrice ? '<p class="mod-note">Kosongkan harga lalu Simpan untuk memakai harga umum.</p>' : ''}</div>`).join('') + '<p class="mod-msg" id="pkRegMsg"></p>';
  }
  function filterPkRegions(e) {
    const q = e.target.value.trim().toLowerCase();
    $$('#pkRegBox .pkr-card').forEach((card) => {
      let vis = 0;
      $$('tr[data-pkr-profile]', card).forEach((tr) => { const ok = !q || tr.dataset.hay.includes(q); tr.hidden = !ok; if (ok) vis++; });
      card.hidden = !!q && !vis;
    });
  }
  // ketik harga: format ribuan otomatis; tombol Simpan aktif hanya bila nilai berubah
  function onPkrInput(e) {
    if (e.target.id === 'pkrSearch') return filterPkRegions(e);
    const inp = e.target.closest('.pkr-price'); if (!inp) return;
    const v = fmtNum(inp.value); if (inp.value !== v) inp.value = v;
    const row = inp.closest('tr'); const sv = $('[data-pkr-save]', row);
    if (sv) sv.disabled = digits(inp.value) === inp.dataset.orig;
  }
  function onPkrKey(e) {
    if (e.key !== 'Enter' || !e.target.closest('.pkr-price')) return;
    const sv = $('[data-pkr-save]', e.target.closest('tr')); if (sv && !sv.disabled) sv.click();
  }
  async function savePkRegionPrice(e) {
    const btn = e.target.closest('[data-pkr-save]'); if (!btn || btn.disabled) return;
    const row = btn.closest('[data-pkr-profile]'); const card = btn.closest('[data-pkr-region]');
    const inp = $('.pkr-price', row);
    const price = digits(inp.value);
    btn.disabled = true;
    const r = await j('/api/packages/price', 'PUT', { region: card.dataset.pkrRegion, profile: row.dataset.pkrProfile, price });
    const m = $('#pkRegMsg');
    if (!r.ok) { btn.disabled = false; return msg(m, false, r.error); }
    const own = r.priceSource === 'wilayah' ? digits(r.price) : '';
    inp.dataset.orig = own; inp.value = fmtNum(own); inp.placeholder = r.price ? fmtNum(r.price) : '0';
    $('.pkr-src', row).innerHTML = priceTag(r.priceSource, r.price);
    btn.disabled = true;
    msg(m, true, `Harga ${row.dataset.pkrProfile}${card.dataset.pkrRegion ? ' wilayah ' + card.dataset.pkrRegion : ''} disimpan.`);
    if (pkCatMounted && window.PulseCatalog) window.PulseCatalog.show();
  }

  let pkErr = '';
  function renderPaket() {
    const list = profiles.filter((p) => !pkQuery || (p.name + ' ' + (p.rateLimit || '') + ' ' + (p.remote || '') + ' ' + (p.parentQueue || '')).toLowerCase().includes(pkQuery));
    $('#pkStats').innerHTML = [
      ['package', 'Total paket', profiles.length], ['users', 'Total pelanggan', profiles.reduce((a, x) => a + (+x.users || 0), 0)], ['database', 'IP pool tersedia', pools.length],
      ['server', 'Wilayah router ini', pkRegion || 'Umum'],
    ].map((x) => `<div class="pk-stat"><span class="ico">${ic(x[0], 20)}</span><div><small>${x[1]}</small><b>${x[2]}</b></div></div>`).join('');
    $('#pkTable').innerHTML = list.length ? list.map((p) => `<tr>
      <td data-label="Paket"><div class="pk-name"><span class="ico">${ic('zap', 18)}</span><b>${esc(p.name)}</b></div></td>
      <td data-label="Kecepatan">${speedCell(p.rateLimit)}</td>
      <td data-label="Local">${esc(p.local) || '<span class="muted">—</span>'}</td>
      <td data-label="IP Pool">${esc(p.remote) || '<span class="muted">—</span>'}${p.remoteRanges ? `<div class="mod-note">${esc(p.remoteRanges)}</div>` : ''}</td>
      <td data-label="Parent Queue">${esc(p.parentQueue) || '<span class="muted">—</span>'}</td>
      <td data-label="Harga / bulan">${p.price ? `<b>${rp(p.price)}</b><div class="mod-note">${p.priceSource === 'wilayah' ? 'harga wilayah ' + esc(pkRegion) : 'harga umum'}</div>` : '<span class="muted">—</span>'}</td>
      <td data-label="Pelanggan"><span class="pk-users">${ic('users', 16)}${p.users == null ? '—' : p.users}</span></td>
      <td data-label="" data-admin-only><button class="btn-mini pk-edit" data-pk-edit="${esc(p.id)}">${ic('edit', 14)}Edit</button></td></tr>`).join('')
      : `<tr><td colspan="8"><div class="pk-empty">${ic('package', 34)}<div>${pkErr ? 'Paket gagal dimuat: ' + esc(pkErr === 'not_authenticated' ? 'router belum terhubung, pilih router dulu' : pkErr) : profiles.length ? 'Tidak ada paket yang cocok dengan pencarian.' : 'Belum ada paket. Tekan Tambah Paket untuk membuat yang pertama.'}</div></div></td></tr>`;
  }
  async function loadPaket(keepMsg) {
    const r = await loadProfiles();
    pkErr = r.ok ? '' : (r.error || 'Hubungkan router dulu.');
    if (keepMsg !== true) msg($('#pkMsg'), r.ok, r.ok ? '' : (r.error || 'Hubungkan router dulu.'));
    renderPaket();
  }

  // ====================== LOG ======================
  function logPanel() {
    addTab('log', 'Log', true, `
      ${head('Log Aktivitas', 'Login, perubahan akun, wilayah, paket, broadcast')}
      <div class="mod-toolbar"><button class="btn-collapse" id="lgRefresh">Muat ulang</button></div>
      <div class="table-wrap"><table class="table-stack"><thead><tr><th>Waktu</th><th>Pengguna</th><th>Aksi</th><th>Detail</th></tr></thead><tbody id="lgTable"></tbody></table></div>`, loadLog);
    $('#lgRefresh').onclick = loadLog;
  }
  async function loadLog() {
    const d = await j('/api/logs?limit=300');
    $('#lgTable').innerHTML = (d.data || []).length ? d.data.map((l) => `<tr><td data-label="Waktu">${esc(new Date(l.t).toLocaleString('id-ID'))}</td><td data-label="Pengguna">${esc(l.user)}</td><td data-label="Aksi">${esc(l.action)}</td><td data-label="Detail">${esc(l.detail)}</td></tr>`).join('') : '<tr><td colspan="4" class="muted">Belum ada aktivitas.</td></tr>';
  }

  // ====================== AKUN: wilayah dropdown + modal Edit ======================
  function patchAccountForm() {
    const old = $('#newUserRegions');
    if (old) {
      old.type = 'hidden';
      const box = document.createElement('div');
      box.className = 'mod-checks mod-region-checks'; box.dataset.sync = '#newUserRegions';
      old.after(box);
      box.addEventListener('change', () => { old.value = $$('input:checked', box).map((i) => i.value).join(','); });
      const lbl = $('#newUserRegionsField > span'); if (lbl) lbl.textContent = 'Wilayah (pilih satu atau lebih)';
      const btn = $('#addUserBtn');
      if (btn) btn.addEventListener('click', () => setTimeout(() => { if (!old.value) $$('input:checked', box).forEach((i) => { i.checked = false; }); }, 1500));
    }
    // modal Edit menggantikan prompt() lama
    $('#panel-account').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-edit-user]'); if (!b) return;
      e.stopPropagation(); e.preventDefault();
      const row = b.closest('tr');
      const uname = row ? ($('[data-label="Username"]', row) || {}).textContent || '' : '';
      openUserModal({ id: b.dataset.editUser, username: uname.trim(), role: b.dataset.role, email: b.dataset.email, phone: b.dataset.phone, owner: b.dataset.owner === '1', regions: (b.dataset.regions || '').split(',').map((x) => x.trim()).filter(Boolean) });
    }, true);
  }
  async function openUserModal(u) {
    if (!regions.length) await loadRegions();
    const fld = (id, label, icon, val, type, ph) => `<label class="ui-f"><span class="ui-fl">${label}</span><span class="ui-in">${ic(icon, 18)}<input type="${type || 'text'}" id="${id}" value="${esc(val || '')}" placeholder="${esc(ph || '')}" autocomplete="off"/>${type === 'password' ? `<button type="button" class="ui-eye" id="euEye" aria-label="Tampilkan password">${ic('eye', 16)}</button>` : ''}</span></label>`;
    // jenis akun: admin (semua wilayah) | regadmin (Admin Wilayah) | operator
    const kindOf = () => (u.owner ? 'admin' : u.role === 'operator' ? 'operator' : (u.regions || []).length ? 'regadmin' : 'admin');
    const st = { kind: kindOf() };
    const myRegAdmin = !!(window.pulseUser && window.pulseUser.regionAdmin); // admin wilayah: hanya mengelola operator di wilayahnya
    if (myRegAdmin) st.kind = 'operator';
    const m = modal('Edit akun', `
      <div class="ui-grid">
        ${fld('euName', 'Username', 'user', u.username)}
        ${fld('euPass', 'Password baru', 'key', '', 'password', 'kosongkan jika tidak diganti')}
        ${fld('euEmail', u.owner ? 'Email <em>opsional untuk owner</em>' : 'Email', 'mail', u.email, 'email')}
        ${fld('euPhone', u.owner ? 'No. telepon <em>opsional</em>' : 'No. telepon / WhatsApp', 'phone', u.phone, 'text', '08123456789')}
        <div class="ui-f full"><span class="ui-fl">Peran</span>
          <div class="ui-seg" id="euRole">
            <button type="button" data-r="admin" ${u.owner ? 'disabled' : ''}>${ic('shield', 17)}Admin</button>
            <button type="button" data-r="regadmin" ${u.owner ? 'disabled' : ''}>${ic('userCog', 17)}Admin wilayah</button>
            <button type="button" data-r="operator" ${u.owner ? 'disabled' : ''}>${ic('pin', 17)}Operator</button>
          </div>
        </div>
        <div class="ui-box full" id="euRegWrap">
          <div class="ui-box-h">
            <b>${ic('pin', 17)}Wilayah</b><span class="ui-count" id="euCount"></span>
            <button type="button" class="ui-link" id="euAll" ${u.owner ? 'disabled' : ''}>Pilih semua</button>
            <button type="button" class="ui-link" id="euNone" ${u.owner ? 'disabled' : ''}>Kosongkan</button>
          </div>
          <div class="mod-checks" id="euRegs">${regions.map((r) => `<label><input type="checkbox" value="${esc(r.name)}" ${u.regions.includes(r.name) ? 'checked' : ''} ${u.owner ? 'disabled' : ''}/>${esc(r.name)}</label>`).join('') || '<span class="mod-note">Belum ada wilayah. Buat dulu di Pengaturan, bagian Wilayah.</span>'}</div>
          <p class="ui-note" id="euNote"></p>
        </div>
      </div><p class="ui-msg" id="euMsg"></p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: 'Simpan', icon: 'save', primary: true, onClick: async (c) => {
        const em = $('#euMsg', c.ov); em.className = 'ui-msg'; em.textContent = '';
        const picked = $$('#euRegs input:checked', c.ov).map((i) => i.value);
        const kind = u.owner ? 'admin' : st.kind;
        const role = kind === 'operator' ? 'operator' : 'admin';
        if (kind !== 'admin' && !picked.length) { em.className = 'ui-msg err'; em.innerHTML = ic('alert', 16) + '<span>' + (kind === 'regadmin' ? 'Admin wilayah' : 'Operator') + ' wajib punya minimal satu wilayah. Centang wilayah di atas.</span>'; return; }
        const body = { username: $('#euName', c.ov).value, email: $('#euEmail', c.ov).value, phone: $('#euPhone', c.ov).value, role, regions: kind === 'admin' ? [] : picked, regionAdmin: kind === 'regadmin' };
        const pw = $('#euPass', c.ov).value; if (pw) body.password = pw;
        c.btn.disabled = true;
        const d = await j('/api/auth/users/' + encodeURIComponent(u.id), 'PUT', body);
        c.btn.disabled = false;
        if (!d.ok) { em.className = 'ui-msg err'; em.innerHTML = ic('alert', 16) + '<span>' + esc(d.error || 'Gagal menyimpan.') + '</span>'; return; }
        c.close();
        if (window.loadUsersTable) window.loadUsersTable();
        try { const s = await j('/api/auth/session'); if (s.authenticated && window.applyRole) window.applyRole(s); } catch (e) { /* abaikan */ }
      } },
    ], { icon: 'userCog' });
    const q = (sel) => $(sel, m.ov);
    const boxes = () => $$('#euRegs input[type=checkbox]', m.ov);
    function refresh() {
      $$('#euRole button', m.ov).forEach((b) => b.classList.toggle('on', b.dataset.r === st.kind));
      const n = boxes().filter((i) => i.checked).length;
      q('#euCount').textContent = u.owner || (st.kind === 'admin') ? 'Semua wilayah' : `${n} dari ${boxes().length} dipilih`;
      q('#euNote').innerHTML = ic('info', 15) + '<span>' + (u.owner
        ? 'Owner selalu Admin dan memiliki akses ke semua wilayah.'
        : st.kind === 'admin'
          ? 'Admin punya akses penuh ke semua wilayah, termasuk akun dan pengaturan.'
          : st.kind === 'regadmin'
            ? 'Admin wilayah bisa mengelola router, pelanggan, paket, keuangan, dan broadcast di wilayah yang dicentang saja. Tidak bisa mengelola akun, notifikasi, dan pengaturan global.'
            : 'Operator hanya bisa melihat pelanggan dan mengubah data pelanggan di wilayah yang dicentang.') + '</span>';
      q('#euRegWrap').classList.toggle('is-all', u.owner || st.kind === 'admin');
    }
    if (myRegAdmin) { $$('#euRole button', m.ov).forEach((b) => { if (b.dataset.r !== 'operator') b.remove(); }); const al = q('#euAll'); if (al) al.style.display = ''; }
    q('#euRole').addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b || b.disabled) return;
      st.kind = b.dataset.r;
      if (st.kind === 'admin') boxes().forEach((i) => { i.checked = false; });
      refresh();
    });
    q('#euRegs').addEventListener('change', () => {
      if (boxes().some((i) => i.checked) && st.kind === 'admin' && !u.owner) st.kind = 'regadmin';
      refresh();
    });
    q('#euAll').onclick = () => { boxes().forEach((i) => { i.checked = true; }); if (!u.owner && st.kind === 'admin') st.kind = 'regadmin'; refresh(); };
    q('#euNone').onclick = () => { boxes().forEach((i) => { i.checked = false; }); refresh(); };
    const eye = q('#euEye');
    if (eye) eye.onclick = () => { const f = q('#euPass'); const show = f.type === 'password'; f.type = show ? 'text' : 'password'; eye.innerHTML = ic(show ? 'eyeOff' : 'eye', 16); };
    refresh();
  }

  // ====================== Router: wilayah jadi dropdown ======================
  function patchRouterForm() {
    const old = $('#rtRegion'); if (!old) return;
    const sel = document.createElement('select');
    sel.id = 'rtRegion'; sel.setAttribute('data-region-select', '');
    old.replaceWith(sel); fillSelect(sel);
  }


  // ====================== PPPoE: kartu pelanggan ======================
  const PC = { all: [], notes: {}, q: '', region: '', area: '', status: 'all', ipType: 'all', sel: new Set(), due: {}, expired: [], stopped: [], flag: '', page: 1, size: 12, timer: null, loaded: false };
  const pcIcon = {
    detail: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3h7v7M10 14 21 3M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/></svg>',
    edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
    note: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z"/><path d="M14 3v6h6M8 13h8M8 17h6"/></svg>',
    ping: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h4l3-8 4 16 3-8h6"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
    wa: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-12.4 7.4L3 20.5l1.7-5.4A8.4 8.4 0 1 1 21 11.5z"/></svg>',
  };
  const fmtSec = (s) => { if (s == null) return ''; const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60); return d ? `${d} hari ${h} jam` : h ? `${h} jam ${m} menit` : `${m} menit`; };
  const waNum = (p) => { let x = String(p || '').replace(/\D/g, ''); if (x.startsWith('0')) x = '62' + x.slice(1); else if (x.startsWith('8')) x = '62' + x; return x; };

  const pcDate = (d) => { const t = new Date(d + 'T00:00:00'); return isNaN(t) ? d : t.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' }); };
  function pcBar() {
    const n = PC.sel.size, list = pcFiltered(), a = (PC.page - 1) * PC.size, pageNames = list.slice(a, a + PC.size).map((c) => c.username);
    const allPage = pageNames.length > 0 && pageNames.every((u) => PC.sel.has(u));
    const bar = $('#pcSelBar'); if (!bar) return;
    bar.innerHTML = `<label class="pc-chkw"><input type="checkbox" id="pcAll" ${allPage ? 'checked' : ''}/> Pilih halaman ini</label>` + (n ? `<span class="pc-seln"><b>${n} pelanggan terpilih</b> <button class="pg-x" id="pcClr" title="Batal pilih">${ic('x', 15)}</button>${n < list.length && allPage ? ` <button class="btn-mini" id="pcAllF">Pilih semua ${list.length} hasil</button>` : ''}</span>
      <span class="pc-bact"><button class="btn-bulk del" data-bk="delete">${ic('trash', 15)}Hapus</button><button class="btn-bulk" data-bk="expire">${ic('alert', 15)}Expired Massal</button><button class="btn-bulk" data-bk="stop">${ic('ban', 15)}Berhenti</button><button class="btn-bulk" data-bk="activate">${ic('checkCircle', 15)}Aktifkan</button><button class="btn-bulk dark" data-bk="due">${ic('calendar', 15)}Edit Jatuh Tempo</button></span>` : '');
    bar.classList.toggle('has', n > 0);
  }
  async function pcBulk(action, one) {
    const names = one ? [one] : [...PC.sel]; if (!names.length) return;
    const lbl = { delete: 'HAPUS', expire: 'Expired (pindah ke profil isolir)', stop: 'Berhenti (nonaktifkan akun + putuskan sesi)', activate: 'Aktifkan kembali (paket asal / akun aktif lagi)', due: 'Edit jatuh tempo' }[action];
    const run = async (x, due) => {
      // Kirim router asal tiap pelanggan supaya akun wilayah yang punya >1 router
      // tetap bisa mengubah paket/jatuh tempo pelanggan di router mana pun.
      const targets = names.map((u) => {
        const c = PC.all.find((it) => it.username === u);
        return { username: u, routerId: (c && c.routerId) || '' };
      });
      const d = await j('/api/ppp/bulk', 'POST', { action, usernames: names, targets, due });
      if (!d.ok) return x ? msg($('#pcBMsg', x.ov), false, d.error || 'Gagal.') : msg($('#pcMsg'), false, d.error || 'Gagal.');
      if (x) x.close();
      PC.sel.clear(); await pcLoad(true);
      msg($('#pcMsg'), !d.failed.length, `${d.done} berhasil` + (d.failed.length ? `, ${d.failed.length} gagal: ` + d.failed.slice(0, 5).map((f) => f.u + ' (' + f.error + ')').join(', ') : '.'));
    };
    if (action === 'due') {
      modal('Edit Jatuh Tempo — ' + names.length + ' pelanggan', `<label class="mod-lbl">Tanggal jatuh tempo baru<input type="date" id="pcDue"/></label><p class="mod-note">Kosongkan tanggal untuk menghapus jatuh tempo. Tanggal disimpan di Pulse (tidak mengubah router).</p><p class="mod-msg" id="pcBMsg"></p>`, [
        { text: 'Batal', onClick: (x) => x.close() }, { text: 'Simpan', primary: true, onClick: (x) => run(x, $('#pcDue', x.ov).value) }]);
      return;
    }
    const warn = action === 'delete' ? 'Secret PPPoE akan dihapus PERMANEN dari router.' : action === 'stop' ? 'Secret dinonaktifkan dan sesi diputus.' : action === 'expire' ? 'Paket dipindah ke profil isolir dan sesi aktif diputus agar langsung berlaku.' : 'Paket dikembalikan ke paket sebelum expired.';
    if (!(await pulseConfirm(`${lbl} ${names.length} pelanggan?\n\n${warn}`, { title: 'Konfirmasi tindakan massal', danger: action === 'delete' || action === 'stop', okLabel: 'Lanjutkan' }))) return;
    if (action === 'delete' && names.length > 5 && (await pulsePrompt(`Tindakan ini permanen. Ketik ${names.length} untuk konfirmasi.`, '', { title: 'Konfirmasi hapus permanen', required: true, emptyText: `Ketik angka ${names.length}.`, okLabel: 'Hapus', danger: true })) !== String(names.length)) return;
    run(null);
  }
  function pcFiltered() {
    const q = PC.q.trim().toLowerCase();
    return PC.all.filter((c) => {
      if (PC.status === 'online' && !c.online) return false;
      if (PC.status === 'offline' && c.online) return false;
      if (PC.flag === 'expired' && !PC.expired.includes(c.username)) return false;
      // Pelanggan isolir/expired (termasuk yang offline) baru tampil di daftar setelah klik EXPIRED.
      if (!PC.flag && PC.expired.includes(c.username)) return false;
      if (PC.flag === 'stopped' && !PC.stopped.includes(c.username)) return false;
      if (PC.region && c.region !== PC.region) return false;
      if (PC.area === '__none') { if (c.area) return false; } else if (PC.area && c.area !== PC.area) return false;
      if (PC.ipType === 'static' && !c.staticIp) return false;
      if (PC.ipType === 'dynamic' && (c.staticIp || c.staticIp === undefined)) return false;
      if (!q) return true;
      return [c.username, c.name, c.phone, c.profile, c.packageName, c.ip, c.staticIp, c.region, c.area, c.callerId].some((v) => String(v || '').toLowerCase().includes(q));
    });
  }
  const PC_AV = ['#2563eb', '#0d9488', '#7c3aed', '#d97706', '#e11d48', '#0891b2', '#16a34a', '#4f46e5'];
  function pcInitial(c) {
    const diff = c.name && String(c.name).trim().toLowerCase() !== String(c.username || '').trim().toLowerCase();
    const src = String((diff ? c.name : (c.name || c.username)) || '?').trim();
    const m = src.match(/[A-Za-z]/);
    return (m ? m[0] : (src.charAt(0) || '?')).toUpperCase();
  }
  function pcAvColor(u) { let h = 0; const s = String(u || ''); for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return PC_AV[h % PC_AV.length]; }
  function pcCard(c) {
    const note = PC.notes[c.username];
    const expired = PC.expired.includes(c.username), stopped = PC.stopped.includes(c.username);
    const nm = String(c.name || '').trim(), u = String(c.username || '');
    const hasDiffName = !!nm && nm.toLowerCase() !== u.toLowerCase();
    const title = hasDiffName ? nm : u;
    const pkgName = c.packageName || c.profile || '';
    const pkgText = c.packageName ? pkgName : (c.profile ? 'Paket ' + c.profile : '');
    const sub = [hasDiffName ? u : '', pkgText].filter(Boolean).join(' · ') || 'Tanpa paket';
    const ipTxt = (c.online && c.ip) ? c.ip : (c.staticIp || '');
    const ipVal = ipTxt ? esc(ipTxt) + (c.staticIp ? '<span class="pc-tag">Statik</span>' : '') : '<span class="pc-dash">—</span>';
    const loc = [c.region, c.area].filter(Boolean).join(' · ');
    const actTitle = c.online
      ? 'Uptime ' + (c.uptime || '-')
      : [c.offlineSec != null ? 'Offline ' + fmtSec(c.offlineSec) : 'Offline', c.lastLoggedOut ? 'terakhir putus: ' + c.lastLoggedOut : '', c.reason ? 'alasan: ' + c.reason : ''].filter(Boolean).join(' · ');
    const actHtml = c.online
      ? 'Uptime ' + (typeof liveRos === 'function' ? liveRos(c.uptime, 'pc:' + c.username) : esc(c.uptime || '-'))
      : esc(c.offlineSec != null ? 'Offline ' + fmtSec(c.offlineSec) : 'Offline');
    const due = PC.due[c.username] ? pcDate(PC.due[c.username]) : '';
    const phone = c.phone
      ? `<span class="pc-ph">${esc(c.phone)}</span><span class="pc-inl"><button type="button" class="pc-sm" data-pc="wa" title="Chat WhatsApp" aria-label="Chat WhatsApp">${pcIcon.wa}<span>WA</span></button><button type="button" class="pc-sm" data-pc="copy" title="Salin nomor" aria-label="Salin nomor">${pcIcon.copy}<span>Copy</span></button></span>`
      : '<span class="pc-dash">—</span>';
    return `<article class="pc-card${PC.sel.has(c.username) ? ' sel' : ''}" data-u="${esc(u)}">
      <div class="pc-top">
        <label class="pc-chkw" title="Pilih ${esc(u)}"><input type="checkbox" class="pc-chk"${PC.sel.has(c.username) ? ' checked' : ''}/><span class="pc-av" style="--av:${pcAvColor(u)}" aria-hidden="true">${esc(pcInitial(c))}</span></label>
        <div class="pc-id"><b title="${esc(title)}">${esc(title)}</b><span class="pc-sub" title="${esc(sub)}">${esc(sub)}</span></div>
        <span class="pc-pills">${stopped ? '<span class="pc-pill bad">Berhenti</span>' : expired ? '<span class="pc-pill warn">Expired</span>' : ''}<span class="pc-pill ${c.online ? 'on' : 'off'}"><i></i>${c.online ? 'Online' : 'Offline'}</span></span>
      </div>
      <dl class="pc-info">
        <div class="pc-r" title="Wilayah: ${esc(loc || '-')}"><dt>${ic('pin', 14)}</dt><dd>${loc ? esc(loc) : '<span class="pc-dash">—</span>'}</dd></div>
        <div class="pc-r" title="Alamat IP"><dt>${ic('globe', 14)}</dt><dd>${ipVal}</dd></div>
        <div class="pc-r" title="Aktivitas${actTitle ? ' — ' + esc(actTitle) : ''}"><dt>${ic('activity', 14)}</dt><dd>${actHtml}</dd></div>
        <div class="pc-r" title="Jatuh tempo"><dt>${ic('calendar', 14)}</dt><dd>${due ? esc(due) : '<span class="pc-dash">—</span>'}</dd></div>
        <div class="pc-r${c.phone ? '' : ' is-empty'}" title="Telepon"><dt>${ic('phone', 14)}</dt><dd>${phone}</dd></div>
      </dl>
      <div class="pc-btns">
        ${expired || stopped ? `<button type="button" class="pc-act on" data-pc="activate" title="Aktifkan pelanggan">${ic('checkCircle', 15)}<span>Aktifkan</span></button>` : ''}${stopped ? '' : expired ? `<button type="button" class="pc-act stop" data-pc="stop" title="Isolir pelanggan">${ic('alert', 15)}<span>Berhenti</span></button>` : ''}
        ${c.online && c.activeId ? `<button type="button" class="pc-dis" data-pc="disconnect" title="Putuskan sesi PPPoE">${ic('ban', 15)}<span>Putuskan</span></button>` : ''}
        <button type="button" class="pc-detail" data-pc="detail" title="Detail pelanggan">${ic('eye', 15)}<span>Detail</span></button>
        <button type="button" class="pc-ico" data-pc="edit" title="Edit pelanggan" aria-label="Edit pelanggan">${pcIcon.edit}</button>
        <button type="button" class="pc-ico${note ? ' has' : ''}" data-pc="note" title="${note ? 'Catatan: ' + esc(note) : 'Tambah catatan pelanggan'}" aria-label="Catatan pelanggan">${pcIcon.note}</button>
      </div></article>`;
  }
  function pcRender() {
    const list = pcFiltered();
    const live = PC.all.filter((c) => !PC.expired.includes(c.username));
    const on = live.filter((c) => c.online).length;
    const off = live.filter((c) => !c.online).length;
    const fe = $('#pcFExp'); if (fe) fe.innerHTML = `${ic('alert', 13)}EXPIRED (${PC.expired.length})`;
    const fs = $('#pcFStop'); if (fs) fs.innerHTML = `${ic('ban', 13)}BERHENTI (${PC.stopped.length})`;
    $('#pcStats').innerHTML = `<span class="pc-all">Total: <b>${PC.all.length}</b></span><span class="pc-on">Online: <b>${on}</b></span><span class="pc-off">Offline: <b>${off}</b></span><span class="pc-exp">Expired: <b>${PC.expired.length}</b></span><span class="pc-stop">Berhenti: <b>${PC.stopped.length}</b></span><span class="pc-ip">IP statik: <b>${PC.all.filter((c) => c.staticIp).length}</b></span><span class="pc-show">Tampil: <b>${list.length}</b></span>`;
    const pages = Math.max(1, Math.ceil(list.length / PC.size));
    if (PC.page > pages) PC.page = pages;
    const a = (PC.page - 1) * PC.size;
    pcBar();
    $('#pcList').innerHTML = list.slice(a, a + PC.size).map(pcCard).join('') || '<p class="mod-note">Tidak ada pelanggan yang cocok.</p>';
    const nums = pages <= 7 ? Array.from({ length: pages }, (_, i) => i + 1)
      : [...new Set([1, 2, PC.page - 1, PC.page, PC.page + 1, pages - 1, pages].filter((n) => n >= 1 && n <= pages))].sort((x, y) => x - y);
    let btns = '', prev = 0;
    nums.forEach((n) => { if (n - prev > 1) btns += '<span class="pg-gap">…</span>'; btns += `<button class="pg-btn${n === PC.page ? ' on' : ''}" data-pg="${n}">${n}</button>`; prev = n; });
    $('#pcPager').innerHTML = list.length ? `<div class="pg-info">Menampilkan ${a + 1} - ${Math.min(a + PC.size, list.length)} dari ${list.length} pelanggan <span class="pg-sep">|</span> Tampilkan: <select id="pcSize" class="co-select">${[12, 24, 48, 96].map((n) => `<option ${n === PC.size ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
      <div class="pg-nav"><button class="pg-btn" data-pg="${PC.page - 1}" ${PC.page <= 1 ? 'disabled' : ''}>‹</button>${btns}<button class="pg-btn" data-pg="${PC.page + 1}" ${PC.page >= pages ? 'disabled' : ''}>›</button></div>` : '';
  }
  async function pcLoad(silent) {
    if (!silent) msg($('#pcMsg'), true, 'Memuat pelanggan…');
    const [d, n, du] = await Promise.all([j('/api/ppp/customers'), j('/api/notes'), j('/api/ppp/due'), loadAreas()]);
    if (!d.ok) { msg($('#pcMsg'), false, d.error || 'Gagal memuat pelanggan.'); return; }
    msg($('#pcMsg'), true, '');
    PC.all = d.data || []; PC.notes = n.data || {}; PC.due = (du && du.data) || {}; PC.stopped = (du && du.stopped) || [];
    // Expired = daftar dari router + pelanggan yang profilnya isolir/expired (mis. prof-expire, EXPIRE_PULSE, EXPIRE).
    const isoName = String((du && du.isolir) || '').trim();
    const isoRe = /(expire|isolir)/i;
    const fromProfile = PC.all.filter((c) => { const p = String(c.profile || '').trim(); return !!p && ((isoName && p === isoName) || isoRe.test(p)); }).map((c) => c.username);
    PC.expired = [...new Set([...((du && du.expired) || []), ...fromProfile])];
    PC.sel = new Set([...PC.sel].filter((u) => PC.all.some((c) => c.username === u))); PC.loaded = true;
    const regs = [...new Set(PC.all.map((c) => c.region).filter(Boolean))].sort();
    const sel = $('#pcRegion'); const cur = PC.region;
    sel.innerHTML = '<option value="">Semua wilayah</option>' + regs.map((r) => `<option ${r === cur ? 'selected' : ''}>${esc(r)}</option>`).join('');
    pcFillAreaFilter();
  }
  function pcFillAreaFilter() {
    const inReg = (a) => !PC.region || !a.region || sameReg(a.region, PC.region);
    const ar = [...new Set([...areas.filter(inReg).map((a) => a.name), ...PC.all.filter((c) => !PC.region || c.region === PC.region).map((c) => c.area).filter(Boolean)])].sort((x, y) => x.localeCompare(y, 'id', { numeric: true }));
    if (PC.area && PC.area !== '__none' && !ar.includes(PC.area)) PC.area = '';
    $('#pcArea').innerHTML = '<option value="">Semua daerah</option>' + ar.map((r) => `<option value="${esc(r)}" ${r === PC.area ? 'selected' : ''}>${esc(r)}</option>`).join('') + `<option value="__none" ${PC.area === '__none' ? 'selected' : ''}>Tanpa daerah</option>`;
    pcRender();
  }
  // Putuskan sesi PPPoE pelanggan (dari kartu maupun modal Detail pelanggan)
  async function pcDisconnect(c, btn, afterOk) {
    if (!c || !c.online || !c.activeId) {
      if (window.pulseToast) pulseToast('Sesi aktif pelanggan tidak ditemukan. Muat ulang daftar pelanggan.', 'error');
      return false;
    }
    if (!(await pulseConfirm('Sesi PPPoE pelanggan ini akan diputus. Perangkat biasanya tersambung lagi otomatis.', { title: 'Putuskan koneksi — ' + c.username + '?', okLabel: 'Putuskan' }))) return false;
    const old = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = ic('refresh', 16) + '<span>Memutus…</span>'; }
    try {
      const d = await j('/api/ppp/active/' + encodeURIComponent(c.activeId) + '/disconnect', 'POST', { routerId: c.routerId || '' });
      if (!d.ok) {
        if (btn) { btn.disabled = false; btn.innerHTML = old; }
        if (window.pulseToast) pulseToast(d.error || 'Gagal memutus sesi pelanggan.', 'error');
        return false;
      }
      if (typeof afterOk === 'function') afterOk();
      if (window.pulseToast) pulseToast('Sesi ' + c.username + ' diputus.', 'success');
      await pcLoad(true);
      return true;
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = old; }
      if (window.pulseToast) pulseToast('Tidak bisa menghubungi server.', 'error');
      return false;
    }
  }
  async function pcConnLog(c) {
    const m = modal('Log koneksi — ' + c.username, `<p class="mod-note" style="margin-top:0">Riwayat online/offline pelanggan dari router <b>${esc(c.router || '-')}</b>. Log dicatat otomatis oleh Pulse.</p><div id="pcLogOut"><p class="mod-note">Memuat log koneksi…</p></div><p class="mod-msg" id="pcLogMsg"></p>`, [{ text: 'Tutup', onClick: (x) => x.close() }], { icon: 'clock' });
    const out = $('#pcLogOut', m.ov);
    const msgEl = $('#pcLogMsg', m.ov);
    try {
      const d = await j('/api/ppp/customers/' + encodeURIComponent(c.username) + '/connection-log?limit=40' + (c.routerId ? '&routerId=' + encodeURIComponent(c.routerId) : ''));
      if (!d.ok) { msgEl.textContent = d.error || 'Gagal memuat log koneksi.'; msgEl.className = 'mod-msg err'; return; }
      const list = d.data || [];
      if (!list.length) { out.innerHTML = '<p class="mod-note">Belum ada catatan koneksi untuk pelanggan ini. Log akan terisi setelah Pulse mendeteksi perubahan online/offline.</p>'; return; }
      const fmtT = (e) => {
        try { return new Date(e.t || e.ts).toLocaleString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
        catch (err) { return String(e.ts || ''); }
      };
      out.innerHTML = `<div class="dt-log">${list.map((e) => {
        const on = e.type === 'online';
        return `<div class="dt-log-row ${on ? 'on' : 'off'}">
          <span class="dt-log-dot"><i></i></span>
          <div class="dt-log-tx">
            <b>${on ? 'Online' : 'Offline'}${e.ip ? ` · <span class="mono">${esc(e.ip)}</span>` : ''}</b>
            <small>${esc(fmtT(e))}${e.router ? ' · ' + esc(e.router) : ''}</small>
            ${e.reason ? `<small class="dt-log-rsn">Alasan: ${esc(e.reason)}</small>` : ''}
            ${on && e.uptime ? `<small>Uptime saat tercatat: ${esc(e.uptime)}</small>` : ''}
          </div>
          <span class="dt-log-pill">${on ? 'Online' : 'Offline'}</span>
        </div>`;
      }).join('')}</div>`;
    } catch (e) {
      msgEl.textContent = 'Gagal memuat log koneksi.';
      msgEl.className = 'mod-msg err';
    }
  }
  function pcDetail(c) {
    const on = !!c.online;
    const init = String(c.name || c.username || '?').trim().charAt(0).toUpperCase();
    const item = (icon, label, val, o) => {
      if (!val) return '';
      o = o || {};
      const tag = o.copy === false ? 'div' : 'button type="button"';
      const end = o.copy === false ? 'div' : 'button';
      return `<${tag} class="dt-it${o.mono ? ' mono' : ''}"${o.copy === false ? '' : ` data-copy="${esc(val)}" title="Ketuk untuk menyalin"`}><span class="dt-ico">${ic(icon, 18)}</span><span class="dt-tx"><small>${label}</small><b>${esc(val)}</b></span>${o.copy === false ? '' : `<span class="dt-cp">${pcIcon.copy}</span>`}</${end}>`;
    };
    const sec = (title, items) => { const h = items.filter(Boolean); return h.length ? `<section class="dt-sec"><h4>${title}</h4><div class="dt-grid">${h.join('')}</div></section>` : ''; };
    const chip = (icon, t) => (t ? `<span class="dt-chip">${ic(icon, 14)}${esc(t)}</span>` : '');
    const expired = PC.expired.includes(c.username);
    const stopped = PC.stopped.includes(c.username);
    const act = (key, icon, label, cls) => `<button type="button" class="pc-act${cls ? ' ' + cls : ''}" data-dt-act="${key}">${ic(icon, 16)}<span>${label}</span></button>`;
    const acts = `<section class="dt-sec"><h4>Aksi cepat</h4><div class="pc-btns dt-acts">
      ${on && c.activeId ? act('disconnect', 'ban', 'Putuskan', 'stop') : ''}
      ${act('due', 'calendar', 'Jatuh tempo')}
      ${(expired || stopped) ? act('activate', 'checkCircle', 'Aktifkan', 'on') : act('isolir', 'alert', 'Isolir', 'stop')}
      ${act('edit', 'edit', 'Edit')}
      ${act('note', 'note', 'Catatan')}
      ${c.phone ? act('wa', 'wa', 'WhatsApp') : ''}
    </div></section>`;
    const connIp = c.ip || '';
    const html = `
      <div class="dt-hero">
        <span class="dt-av">${esc(init)}</span>
        <div class="dt-id"><b>${esc(c.name || c.username)}</b><span>${esc(c.username)}</span></div>
        <span class="dt-st ${on ? 'on' : 'off'}"><i></i>${on ? 'Online' : 'Offline'}</span>
      </div>
      <div class="dt-chips">${chip('package', c.packageName || c.profile)}${chip('pin', c.region)}${chip('pin', c.area)}${chip('router', c.router)}</div>
      <div class="dt-conn">
        <div class="dt-conn-row">
          <span class="dt-conn-st ${on ? 'on' : 'off'}"><i></i>Koneksi PPPoE ${on ? 'Online' : 'Offline'}</span>
          ${connIp ? `<span class="dt-conn-ip">· IP sesi <b class="mono">${esc(connIp)}</b></span>` : ''}
          <span class="dt-conn-btns">
            ${connIp ? `<button type="button" class="dt-mini" data-copy="${esc(connIp)}" title="Salin IP sesi">${ic('copy', 14)}<span>Salin</span></button>` : ''}
            <button type="button" class="dt-mini" id="dtConnLogBtn">${ic('history', 14)}<span>Log koneksi</span></button>
            <button type="button" class="dt-mini dt-ping-toggle" id="dtPingBtn">${ic('activity', 14)}<span>Ping ONU</span></button>
          </span>
        </div>
        <p class="dt-ping-msg" id="dtPingMsg"></p>
        <div class="dt-ping" id="dtPingPanel" hidden>
          <div class="dt-ping-h"><span class="dt-ping-dot"></span><b id="dtPingTitle">Ping dari MikroTik ${esc(connIp || '-')} · Mengirim…</b></div>
          <div class="dt-ping-sum" id="dtPingSum">Mengirim ping pertama…</div>
          <div class="dt-ping-bars" id="dtPingBars" aria-hidden="true"></div>
          <div class="dt-ping-list" id="dtPingList" aria-live="polite"></div>
          <div class="dt-ping-f"><button type="button" class="dt-mini dt-ping-stop" id="dtPingStop">${ic('stop', 13)}<span>Stop</span></button></div>
        </div>
      </div>
      ${acts}
      ${sec('Koneksi', [
        item('globe', 'IP', c.ip, { mono: true }), item('lock', 'IP statik', c.staticIp, { mono: true }),
        item('zap', 'Uptime', c.uptime, { copy: false }), item('network', 'Caller-ID (MAC)', c.callerId, { mono: true }),
      ])}
      ${sec('Riwayat', [item('calendar', 'Terakhir putus', c.lastLoggedOut, { copy: false }), item('alert', 'Alasan putus', c.reason, { copy: false })])}
      ${sec('Kontak & Catatan', [item('phone', 'Telepon', c.phone), item('info', 'Comment router', c.comment, { copy: false }), item('tag', 'Catatan', PC.notes[c.username], { copy: false })])}`;
    const m = modal('Detail pelanggan', html, [{ text: 'Tutup', onClick: (x) => x.close() }], { icon: 'user' });
    // ---- Ping ONU live (satu balasan per permintaan, berurutan) ----
    let pingRun = null;
    const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
    const fmtMs = (v) => (v == null || !isFinite(v)) ? '—' : String(Math.round(Number(v) * 10) / 10).replace('.', ',') + ' ms';
    const hhmmss = (d) => [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join('.');
    function stopPing() {
      if (!pingRun) return;
      pingRun.stop = true;
      const btn = $('#dtPingBtn', m.ov); if (btn) { btn.classList.remove('on'); btn.innerHTML = ic('activity', 14) + '<span>Ping ONU</span>'; }
    }
    function startPing() {
      if (pingRun) {
        if (!pingRun.stop) { stopPing(); return; }
        pingRun = null;
      }
      const panel = $('#dtPingPanel', m.ov), btn = $('#dtPingBtn', m.ov), stopBtn = $('#dtPingStop', m.ov);
      const title = $('#dtPingTitle', m.ov), sumEl = $('#dtPingSum', m.ov), barsEl = $('#dtPingBars', m.ov), listEl = $('#dtPingList', m.ov), msgEl = $('#dtPingMsg', m.ov);
      if (!panel || !btn) return;
      const run = { stop: false };
      pingRun = run;
      panel.hidden = false;
      btn.classList.add('on'); btn.innerHTML = ic('stop', 14) + '<span>Stop</span>';
      msgEl.textContent = '';
      const ipLabel = connIp || '—';
      title.textContent = `Ping dari MikroTik ${ipLabel} · Mengirim…`;
      let seq = 0, sent = 0, got = 0, latSum = 0, latN = 0, started = false;
      const bars = [];
      const paint = () => {
        const loss = sent ? Math.round(((sent - got) / sent) * 100) : 0;
        const avg = latN ? latSum / latN : null;
        sumEl.textContent = sent ? `${got}/${sent} balasan · Hilang ${loss}% · Rata-rata ${avg == null ? '—' : fmtMs(avg).replace(' ms', ' ms')}` : 'Mengirim ping pertama…';
      };
      const addBar = (ms, ok) => {
        bars.push({ ms, ok });
        if (bars.length > 26) bars.shift();
        const max = Math.max(10, ...bars.map((b) => b.ms || 0));
        barsEl.innerHTML = bars.map((b) => {
          const h = !b.ok ? 6 : Math.max(8, Math.round((Math.max(0.2, b.ms || 0.2) / max) * 30));
          return `<i class="${b.ok ? '' : 'bad'}" style="height:${h}px"></i>`;
        }).join('');
      };
      const addRow = (n, when, text, ok) => {
        const row = document.createElement('div');
        row.className = 'dt-ping-row' + (ok ? '' : ' bad');
        row.innerHTML = `<span class="n">#${n}</span><span class="t">${esc(hhmmss(when))}</span><span class="v">${esc(text)}</span>`;
        listEl.insertBefore(row, listEl.firstChild);
        while (listEl.children.length > 48) listEl.removeChild(listEl.lastChild);
      };
      paint();
      (async () => {
        while (!run.stop) {
          const cycleStart = Date.now();
          seq++;
          const when = new Date();
          sent++;
          let ok = false, ms = null, text = 'timeout';
          try {
            const d = await j('/api/ppp/customers/' + encodeURIComponent(c.username) + '/ping', 'POST', { routerId: c.routerId || '', count: 1 });
            if (d && d.ok && d.data) {
              const r = d.data;
              const recv = r.received == null ? 1 : Number(r.received);
              ok = recv > 0;
              if (ok) {
                ms = (r.avg != null) ? Number(r.avg) : (r.min != null ? Number(r.min) : (r.max != null ? Number(r.max) : null));
                text = ms == null ? 'reply' : fmtMs(ms);
              } else text = 'timeout';
            } else if (d && d.error) {
              text = 'gagal';
              msgEl.textContent = d.error;
            }
          } catch (e) { text = 'gagal'; }
          if (run.stop && !ok) { sent--; break; }
          if (ok) { got++; if (ms != null) { latSum += ms; latN++; } }
          if (sent > 0) {
            started = true;
            title.textContent = `Ping dari MikroTik ${ipLabel} · Berjalan`;
            addRow(seq, when, ok ? text : 'timeout', ok);
            addBar(ms || 0, ok);
            paint();
          }
          if (run.stop) break;
          if (!m.ov.isConnected) { run.stop = true; break; }
          // Jaga irama ~1 ping/detik: sisa waktu dihitung dari awal siklus.
          await sleep(Math.max(120, 1000 - (Date.now() - cycleStart)));
        }
        if (pingRun === run) {
          if (started) title.textContent = `Ping dari MikroTik ${ipLabel} · ${run.stop ? 'Dihentikan' : 'Selesai'}`;
          pingRun = null;
          const b2 = $('#dtPingBtn', m.ov);
          if (b2) { b2.classList.remove('on'); b2.innerHTML = ic('activity', 14) + '<span>Ping ONU</span>'; }
        }
      })();
      void stopBtn;
      void started;
    }
    m.ov.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-dt-act]');
      if (!b) return;
      const a = b.dataset.dtAct;
      if (a === 'disconnect') { pcDisconnect(c, b, () => m.close()); return; }
      if (a === 'edit') { m.close(); pcEdit(c); return; }
      if (a === 'note') { m.close(); pcNote(c); return; }
      if (a === 'wa') { const n = waNum(c.phone); if (n) window.open('https://wa.me/' + n, '_blank'); return; }
      if (a === 'due') {
        const cur = (PC.due && PC.due[c.username]) || '';
        modal('Jatuh tempo — ' + c.username, `<label class="mod-lbl">Tanggal jatuh tempo<input type="date" id="dtDue" value="${esc(cur)}"/></label><p class="mod-note">Kosongkan untuk menghapus. Tanggal disimpan di Pulse; invoice yang belum dibayar ikut disesuaikan.</p><p class="mod-msg" id="dtDueMsg"></p>`, [
          { text: 'Batal', onClick: (x) => x.close() },
          { text: 'Simpan', primary: true, onClick: async (x) => {
            const d = await j('/api/ppp/bulk', 'POST', { action: 'due', usernames: [c.username], due: $('#dtDue', x.ov).value });
            if (!d.ok) return msg($('#dtDueMsg', x.ov), false, d.error || 'Gagal menyimpan.');
            x.close(); m.close(); pcLoad(true);
          } },
        ]);
        return;
      }
      const isAct = a === 'activate';
      const ask = isAct
        ? `Paket pelanggan "${c.username}" dikembalikan ke paket asal dan akun diaktifkan lagi.`
        : `Pelanggan "${c.username}" dipindah ke profil isolir dan sesinya diputus agar langsung berlaku.`;
      if (!(await pulseConfirm(ask, { title: isAct ? 'Aktifkan pelanggan?' : 'Isolir pelanggan?', danger: !isAct, okLabel: isAct ? 'Aktifkan' : 'Isolir' }))) return;
      b.disabled = true;
      try {
        const d = await j('/api/ppp/bulk', 'POST', { action: isAct ? 'activate' : 'expire', usernames: [c.username], targets: [{ username: c.username, routerId: c.routerId || '' }] });
        if (!d.ok || (d.failed && d.failed.length)) {
          if (window.pulseToast) pulseToast((d.error || (d.failed && d.failed[0] && d.failed[0].error) || 'Gagal memproses.'), 'error');
          b.disabled = false;
          return;
        }
        m.close();
        await pcLoad(true);
        if (window.pulseToast) pulseToast(isAct ? 'Pelanggan diaktifkan.' : 'Pelanggan diisolir.', 'success');
      } catch (err) {
        b.disabled = false;
        if (window.pulseToast) pulseToast('Tidak bisa menghubungi server.', 'error');
      }
    });
    // Tombol di baris status koneksi (di luar [data-dt-act])
    const logBtn = $('#dtConnLogBtn', m.ov);
    if (logBtn) logBtn.addEventListener('click', () => pcConnLog(c));
    const pingBtn = $('#dtPingBtn', m.ov);
    if (pingBtn) pingBtn.addEventListener('click', startPing);
    const pingStop = $('#dtPingStop', m.ov);
    if (pingStop) pingStop.addEventListener('click', stopPing);
    // Hentikan ping saat modal ditutup
    const origClose = m.close;
    const wrappedClose = () => { stopPing(); origClose(); };
    m.close = wrappedClose;
    const xBtn = $('.mod-x', m.ov); if (xBtn) xBtn.addEventListener('click', stopPing, true);
    m.ov.addEventListener('mousedown', (e) => { if (e.target === m.ov) stopPing(); }, true);
    $$('.dt-it', m.ov).forEach((el, i) => el.style.setProperty('--i', i));
    m.ov.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-copy]'); if (!b) return;
      const v = b.dataset.copy;
      try { await navigator.clipboard.writeText(v); } catch (err) {
        const t = document.createElement('textarea'); t.value = v; t.style.position = 'fixed'; t.style.opacity = '0';
        document.body.appendChild(t); t.select(); try { document.execCommand('copy'); } catch (e2) { /* abaikan */ } t.remove();
      }
      const cp = $('.dt-cp', b);
      if (cp) {
        const old = cp.innerHTML;
        b.classList.add('copied'); cp.innerHTML = ic('check', 16) + '<em>Tersalin</em>';
        setTimeout(() => { b.classList.remove('copied'); cp.innerHTML = old; }, 1300);
      } else {
        const old = b.innerHTML;
        b.classList.add('copied'); b.innerHTML = ic('check', 14) + '<span>Tersalin</span>';
        setTimeout(() => { b.classList.remove('copied'); b.innerHTML = old; }, 1300);
      }
    });
  }
  async function pcEdit(c) {
    if (!regions.length) await loadRegions();
    await loadAreas();
    const r = await loadProfiles();
    const f = (id, l, v, t, ph, dis) => `<label class="mod-lbl">${l}<input type="${t || 'text'}" id="${id}" value="${esc(v || '')}" placeholder="${esc(ph || '')}" autocomplete="off"${dis ? ' disabled' : ''}/></label>`;
    const names = regions.map((x) => x.name); if (c.region && !names.includes(c.region) && c.region !== 'Tanpa wilayah') names.push(c.region);
    const pn = profiles.map((p) => p.name); if (c.profile && !pn.includes(c.profile)) pn.push(c.profile);
    const dueInit = (PC.due && PC.due[c.username]) || '';
    const m = modal('Edit pelanggan — ' + c.username, `<div class="mod-grid">
      ${f('pcName', 'Nama', c.name)}${f('pcPhone', 'Telepon / WhatsApp', c.phone, 'text', '08123456789')}
      <label class="mod-lbl">Wilayah<select id="pcReg"><option value="">— tanpa wilayah —</option>${names.map((n) => `<option ${n === c.region ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
      <label class="mod-lbl">Daerah<select id="pcArea2" data-area-select data-region-from="pcReg">${areaOpts(c.area || '', c.region && c.region !== 'Tanpa wilayah' ? c.region : '')}</select></label>
      <label class="mod-lbl">Jatuh tempo<input type="date" id="pcDue2" value="${esc(dueInit)}"/><small class="mod-note">Kosongkan untuk menghapus. Ikut memperbarui invoice yang belum dibayar.</small></label>
      <label class="mod-lbl">Paket<select id="pcProf">${pn.map((n) => `<option value="${esc(n)}" ${n === c.profile ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
      <div class="mod-lbl pc-pkinfo full" id="pcPkInfo"></div>
      ${f('pcIp', 'IP statik', c.staticIp, 'text', 'kosong = otomatis dari pool')}
      ${f('pcUser', 'Username PPPoE', c.username, 'text', '', c.online)}
      ${f('pcPass', 'Password PPPoE baru', '', 'text', c.online ? 'hanya bisa saat offline' : 'kosongkan jika tidak diganti', c.online)}
      </div><p class="mod-note">${c.online ? 'Pelanggan sedang <b>online</b>: username &amp; password terkunci dan hanya bisa diubah saat offline. ' : ''}Jika paket atau IP statik diubah, sesi pelanggan otomatis diputus supaya langsung berlaku.</p>${r.ok ? '' : '<p class="mod-msg err">Daftar paket gagal dimuat: ' + esc(r.error || '') + '</p>'}<p class="mod-msg" id="pcEMsg"></p>`, [
      { text: 'Batal', onClick: (x) => x.close() },
      { text: 'Simpan', primary: true, onClick: async (x) => {
        const body = { name: $('#pcName', x.ov).value, phone: $('#pcPhone', x.ov).value, region: $('#pcReg', x.ov).value, area: $('#pcArea2', x.ov).value, profile: $('#pcProf', x.ov).value, staticIp: $('#pcIp', x.ov).value.trim(), routerId: c.routerId || '' };
        const dueNow = $('#pcDue2', x.ov).value;
        if (dueNow !== dueInit) body.due = dueNow;
        const un = $('#pcUser', x.ov).value.trim(); if (!c.online && un && un !== c.username) body.username = un;
        const pw = $('#pcPass', x.ov).value; if (pw && !c.online) body.password = pw;
        const d = await j('/api/ppp/secrets/' + encodeURIComponent(c.username), 'PUT', body);
        if (!d.ok) return msg($('#pcEMsg', x.ov), false, d.error || 'Gagal menyimpan.');
        x.close(); pcLoad(true);
      } }]);
    $('#pcReg', m.ov).addEventListener('change', refillAreaSelects);
    // Rincian paket terpilih: kecepatan, IP pool, parent queue (diambil dari router)
    const info = () => {
      const pk = profiles.find((p) => p.name === $('#pcProf', m.ov).value);
      const row = (l, v) => `<span><em>${l}</em> ${v ? esc(v) : '<i>-</i>'}</span>`;
      $('#pcPkInfo', m.ov).innerHTML = pk
        ? row('Kecepatan', pk.rateLimit || 'tanpa batas') + row('IP Pool', pk.remote ? pk.remote + (pk.remoteRanges ? ' (' + pk.remoteRanges + ')' : '') : '') + row('Parent Queue', pk.parentQueue)
        : '<span><em>Rincian paket tidak tersedia (router belum terhubung / paket tidak ditemukan).</em></span>';
      $('#pcIp', m.ov).placeholder = pk && pk.remote ? 'kosong = otomatis dari pool ' + pk.remote : 'kosong = otomatis dari pool';
    };
    $('#pcProf', m.ov).addEventListener('change', info);
    info();
    return m;
  }
  function pcNote(c) {
    modal('Catatan — ' + c.username, `<textarea class="mod-area" id="pcNoteTxt" maxlength="1000" placeholder="Tulis catatan…">${esc(PC.notes[c.username] || '')}</textarea><p class="mod-msg" id="pcNMsg"></p>`, [
      { text: 'Batal', onClick: (x) => x.close() },
      { text: 'Simpan', primary: true, onClick: async (x) => {
        const d = await j('/api/notes/' + encodeURIComponent(c.username), 'PUT', { note: $('#pcNoteTxt', x.ov).value });
        if (!d.ok) return msg($('#pcNMsg', x.ov), false, d.error || 'Gagal menyimpan.');
        x.close(); pcLoad(true);
      } }]);
  }
  function pppoeCards() {
    const panel = $('#panel-pppoe'); if (!panel) return;
    const wrap = document.createElement('div');
    wrap.innerHTML = `<div id="pcWrap"><div class="pc-head"><h2>Pelanggan</h2><div class="pc-stats" id="pcStats"></div>
        <div class="pc-filters"><input type="search" id="pcSearch" class="search" placeholder="Cari nama, username, telepon, paket, IP…" aria-label="Cari pelanggan"/><select id="pcRegion" class="co-select" aria-label="Wilayah"></select><select id="pcArea" class="co-select" aria-label="Daerah"></select>
        <select id="pcIpType" class="co-select" aria-label="Tipe IP"><option value="all">Semua tipe IP</option><option value="static">IP statik</option><option value="dynamic">IP dinamis (pool)</option></select>
        <button class="btn-collapse" id="pcReload" title="Muat ulang data pelanggan">${ic('refresh', 14)}Muat ulang</button></div>
        <div class="pc-statusrow"><div class="pc-statuschips" id="pcStatusChips" role="tablist" aria-label="Status pelanggan"><button type="button" class="pc-chip on" data-pcstatus="all">Semua</button><button type="button" class="pc-chip" data-pcstatus="online">Online</button><button type="button" class="pc-chip" data-pcstatus="offline">Offline</button></div>
        <button class="btn-collapse flag" id="pcFExp" data-flag="expired">${ic('alert', 13)}EXPIRED (0)</button><button class="btn-collapse flag" id="pcFStop" data-flag="stopped">${ic('ban', 13)}BERHENTI (0)</button><button type="button" class="ui-link" id="pcReset">Reset filter</button></div>
        <p class="mod-msg" id="pcMsg"></p></div>
        <div class="pc-selbar" id="pcSelBar"></div><div class="pc-grid" id="pcList"></div><div class="pg-bar" id="pcPager"></div></div>`;
    panel.insertBefore(wrap, panel.firstChild);
    let st; $('#pcSearch').addEventListener('input', (e) => { clearTimeout(st); st = setTimeout(() => { PC.q = e.target.value; PC.page = 1; pcRender(); }, 150); });
    $('#pcRegion').addEventListener('change', (e) => { PC.region = e.target.value; PC.page = 1; pcFillAreaFilter(); });
    $('#pcArea').addEventListener('change', (e) => { PC.area = e.target.value; PC.page = 1; pcRender(); });
    $('#pcStatusChips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-pcstatus]'); if (!b) return;
      PC.status = b.dataset.pcstatus; PC.page = 1;
      $$('#pcStatusChips .pc-chip').forEach((x) => x.classList.toggle('on', x === b));
      pcRender();
    });
    $('#pcReset').addEventListener('click', () => {
      PC.q = ''; PC.region = ''; PC.area = ''; PC.status = 'all'; PC.ipType = 'all'; PC.flag = ''; PC.page = 1;
      $('#pcSearch').value = ''; $('#pcRegion').value = ''; $('#pcIpType').value = 'all';
      $$('#pcStatusChips .pc-chip').forEach((x) => x.classList.toggle('on', x.dataset.pcstatus === 'all'));
      $('#pcFExp').classList.remove('on'); $('#pcFStop').classList.remove('on');
      pcFillAreaFilter();
    });
    $('#pcIpType').addEventListener('change', (e) => { PC.ipType = e.target.value; PC.page = 1; pcRender(); });
    $('#pcReload').addEventListener('click', () => pcLoad(false));
    ['#pcFExp', '#pcFStop'].forEach((id) => $(id).addEventListener('click', (e) => {
      PC.flag = PC.flag === e.currentTarget.dataset.flag ? '' : e.currentTarget.dataset.flag; PC.page = 1;
      $('#pcFExp').classList.toggle('on', PC.flag === 'expired'); $('#pcFStop').classList.toggle('on', PC.flag === 'stopped'); pcRender();
    }));
    $('#pcPager').addEventListener('click', (e) => { const b = e.target.closest('[data-pg]'); if (!b || b.disabled) return; PC.page = +b.dataset.pg; pcRender(); $('#pcWrap').scrollIntoView({ block: 'start' }); });
    $('#pcPager').addEventListener('change', (e) => { if (e.target.id === 'pcSize') { PC.size = +e.target.value; PC.page = 1; pcRender(); } });
    $('#pcSelBar').addEventListener('click', (e) => {
      if (e.target.id === 'pcClr') { PC.sel.clear(); pcRender(); }
      else if (e.target.id === 'pcAllF') { pcFiltered().forEach((c) => PC.sel.add(c.username)); pcRender(); }
      else if (e.target.dataset.bk) pcBulk(e.target.dataset.bk);
    });
    $('#pcSelBar').addEventListener('change', (e) => {
      if (e.target.id !== 'pcAll') return;
      const a = (PC.page - 1) * PC.size; pcFiltered().slice(a, a + PC.size).forEach((c) => (e.target.checked ? PC.sel.add(c.username) : PC.sel.delete(c.username))); pcRender();
    });
    $('#pcList').addEventListener('change', (e) => {
      if (!e.target.classList.contains('pc-chk')) return;
      const card = e.target.closest('.pc-card'); const u = card.dataset.u;
      if (e.target.checked) PC.sel.add(u); else PC.sel.delete(u);
      card.classList.toggle('sel', e.target.checked); pcBar();
    });
    $('#pcList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-pc]'); if (!b || b.disabled) return;
      const c = PC.all.find((x) => x.username === b.closest('.pc-card').dataset.u); if (!c) return;
      const a = b.dataset.pc;
      if (a === 'activate' || a === 'stop') return pcBulk(a, c.username);
      if (a === 'wa') window.open('https://wa.me/' + waNum(c.phone), '_blank', 'noopener');
      else if (a === 'copy') { (navigator.clipboard ? navigator.clipboard.writeText(c.phone) : Promise.reject()).then(() => { b.lastChild.textContent = ' Tersalin'; setTimeout(() => { b.lastChild.textContent = ' Copy'; }, 1200); }).catch(() => pulsePrompt('Salin nomor pelanggan secara manual:', c.phone, { title: 'Nomor telepon', required: false, okLabel: 'Selesai', select: true })); }
      else if (a === 'disconnect') pcDisconnect(c, b);
      else if (a === 'detail') pcDetail(c);
      else if (a === 'edit') pcEdit(c);
      else if (a === 'note') pcNote(c);
    });
    $('.tab[data-tab="pppoe"]').addEventListener('click', () => pcLoad(PC.loaded));
    PC.timer = setInterval(() => { if (panel.classList.contains('active') && !document.querySelector('.mod-overlay')) pcLoad(true); }, 20000);
    pcLoad(false);
  }

  // ====================== Init ======================
  async function init() {
    if (!$('#panel-account') || !$('nav.tabs')) return;
    await loadRegions();
    addCustomerPanel(); areaPanel(); anomaliPanel(); paketPanel();
    broadcastPanel({ p: 'bc', tab: 'wa-broadcast', channel: 'wa' }); templatePanel(); externalApiPanel(); devicesPanel();
    broadcastPanel({ p: 'tb', tab: 'tg-broadcast', channel: 'telegram' }); tgDevicesPanel();
    wilayahPanel(); logPanel(); pppoeCards();
    patchRouterForm(); patchAccountForm();
    $$('.mod-region-checks').forEach(fillChecks);
    // sinkronkan role (tab admin-only disembunyikan CSS lewat body.role-operator)
    if (window.pulseUser && window.pulseUser.role === 'operator') document.body.classList.add('role-operator');
    // pastikan menu mobile menyorot tab aktif saat tab baru diklik
    $$('.tab').forEach((t) => t.addEventListener('click', () => { const a = $('#mTitle'); if (a) a.textContent = t.textContent.replace(/^\d+\s*·\s*/, '').trim(); }));
  }
  // dropdown wilayah harus diisi ulang setelah login akun web (daftar /api/regions butuh sesi)
  document.addEventListener('click', (e) => { if (e.target.closest('.tab[data-tab="routers"], .tab[data-tab="account"]')) loadRegions(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
