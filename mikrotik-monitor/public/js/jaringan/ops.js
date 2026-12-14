/* Modul Operasional ISP (PSB, Tiket, Mitra ISP, Hotspot, Konfigurasi MikroTik, Integrasi).
   Berdiri sendiri di atas endpoint /api/psb, /api/tickets, /api/business, /api/hotspot,
   /api/mikrotik/config, /api/integrations. Tidak mengubah modul billing yang sudah ada. */
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => (n == null || n === '' ? '—' : Number(n).toLocaleString('id-ID'));
  const rupiah = (n) => 'Rp' + Number(n || 0).toLocaleString('id-ID');
  const dt = (iso) => { if (!iso) return '—'; const d = new Date(iso); return isFinite(d.getTime()) ? d.toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '—'; };
  const ic = (n, sz) => (window.PulseUI ? window.PulseUI.icon(n, sz) : '');

  async function j(url, method, body) {
    const opt = { method: method || 'GET', credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined };
    const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 35000);
    try {
      let r; try { r = await fetch(url, { ...opt, signal: ac.signal }); } finally { clearTimeout(tm); }
      let d = null; try { d = await r.json(); } catch (e) {}
      if (!d) return { ok: false, error: 'Server membalas tidak valid (HTTP ' + r.status + ').' };
      return d;
    } catch (e) {
      return { ok: false, error: e && e.name === 'AbortError' ? 'Server terlalu lama merespons.' : 'Tidak bisa menghubungi server aplikasi.' };
    }
  }
  const setMsg = (el, ok, t) => { if (el) { el.className = 'mod-msg ' + (ok ? 'ok' : 'err'); el.textContent = t || ''; } };

  function modal(title, body, buttons) {
    const ov = document.createElement('div');
    ov.className = 'mod-overlay';
    ov.innerHTML = `<div class="mod-dialog ops-dialog" role="dialog" aria-modal="true"><header><h3>${esc(title)}</h3><button class="mod-x" aria-label="Tutup">×</button></header><div class="mod-body">${body}</div><footer></footer></div>`;
    const close = () => ov.remove();
    $('.mod-x', ov).onclick = close;
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    (buttons || []).forEach((b) => {
      const el = document.createElement('button');
      el.type = 'button'; el.className = b.primary ? 'btn-login' : 'btn-collapse'; el.textContent = b.text;
      el.style.cssText = 'flex:0 0 auto;width:auto;padding:9px 16px';
      el.onclick = () => b.onClick({ ov, close, btn: el });
      $('footer', ov).appendChild(el);
    });
    document.body.appendChild(ov);
    return { ov, close };
  }

  function addTab(id, label, html, onShow) {
    const nav = $('nav.tabs');
    if (!nav) return null;
    if ($('.tab[data-tab="' + id + '"]')) return $('#panel-' + id);
    const b = document.createElement('button');
    b.className = 'tab'; b.dataset.tab = id; b.textContent = label; b.setAttribute('data-admin-only', '');
    nav.appendChild(b);
    const p = document.createElement('section');
    p.className = 'panel'; p.id = 'panel-' + id; p.setAttribute('data-admin-only', '');
    p.innerHTML = html;
    $('#panel-account').parentNode.appendChild(p);
    b.addEventListener('click', () => {
      document.querySelectorAll('.mod-overlay').forEach((el) => el.remove());
      $$('.tab').forEach((t) => t.classList.remove('active'));
      $$('.panel').forEach((x) => x.classList.remove('active'));
      b.classList.add('active'); p.classList.add('active');
      const crumb = $('#crumbCurrent'); if (crumb) crumb.textContent = label;
      document.dispatchEvent(new Event('pulse:tab'));
      if (onShow) onShow();
    });
    return p;
  }

  const statusLabel = (s) => ({
    baru: 'Baru', ditugaskan: 'Ditugaskan', dikerjakan: 'Dikerjakan', menunggu_aktivasi: 'Menunggu aktivasi', aktif: 'Aktif', batal: 'Dibatalkan',
    ditangani: 'Ditangani', menunggu: 'Menunggu tindak lanjut', selesai: 'Selesai',
    belum: 'Belum dipakai', habis: 'Habis', online: 'Online', offline: 'Offline', unknown: 'Belum diketahui',
  }[s] || s || '—');
  const pill = (s) => {
    const good = ['aktif', 'selesai', 'online', 'dikerjakan', 'ditangani'].includes(s);
    const bad = ['batal', 'offline', 'habis'].includes(s);
    return `<span class="ops-pill ${good ? 'ok' : bad ? 'bad' : ''}">${esc(statusLabel(s))}</span>`;
  };
  const regionOptions = (regions, value, first) => ['<option value="">' + (first || '- pilih wilayah -') + '</option>'].concat((regions || []).map((r) => `<option value="${esc(r)}" ${String(r).toLowerCase() === String(value || '').toLowerCase() ? 'selected' : ''}>${esc(r)}</option>`)).join('');

  function table(headers, rows) {
    return `<div class="table-wrap"><table class="table-stack ops-table"><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  }
  const empty = (t) => `<div class="ops-empty">${esc(t)}</div>`;
  const statCards = (items) => `<div class="pk-stats ops-stats">${items.map((x) => `<div class="pk-stat ops-${x[2] || ''}"><div><small>${esc(x[0])}</small><b>${typeof x[1] === 'string' ? esc(x[1]) : fmt(x[1])}</b></div></div>`).join('')}</div>`;

  // ============================ PSB ============================
  const P = { list: [], stats: {}, regions: [], q: '', status: '', region: '' };

  const psbHtml = `
    <div class="card-head loose"><h2>Calon Pelanggan &amp; PSB</h2><span class="muted">Pendaftaran, penugasan teknisi, progres, sampai aktivasi layanan</span></div>
    <div class="ops-toolbar">
      <button type="button" class="pk-add" id="psbAdd">${ic('plus', 18)}Tambah PSB</button>
      <button type="button" class="btn-collapse" id="psbReload">Muat ulang</button>
      <span class="muted" id="psbMsg"></span>
    </div>
    <div id="psbStats"></div>
    <div class="ops-filters">
      <input id="psbSearch" placeholder="Cari nama / kode / no. HP…" autocomplete="off">
      <select id="psbStatus"><option value="">Semua status</option>${['baru', 'ditugaskan', 'dikerjakan', 'menunggu_aktivasi', 'aktif', 'batal'].map((s) => `<option value="${s}">${statusLabel(s)}</option>`).join('')}</select>
      <select id="psbRegion"><option value="">Semua wilayah</option></select>
    </div>
    <div id="psbList"></div>`;

  function psbFiltered() {
    const q = P.q.toLowerCase();
    return P.list.filter((x) => (!P.status || x.status === P.status) && (!P.region || x.region === P.region) &&
      (!q || [x.name, x.code, x.phone, x.packageName, x.technician].join(' ').toLowerCase().includes(q)));
  }
  function psbRender() {
    $('#psbStats').innerHTML = statCards([['Total', P.stats.total || 0, ''], ['Baru', P.stats.baru || 0, ''], ['Ditugaskan', P.stats.ditugaskan || 0, ''], ['Dikerjakan', P.stats.dikerjakan || 0, ''], ['Menunggu aktivasi', P.stats.menunggu_aktivasi || 0, ''], ['Aktif', P.stats.aktif || 0, 'ok']]);
    const list = psbFiltered();
    const el = $('#psbList');
    if (!list.length) { el.innerHTML = empty('Belum ada data PSB yang cocok.'); return; }
    el.innerHTML = table(['Calon pelanggan', 'Paket', 'Wilayah', 'Teknisi / jadwal', 'Status', 'Aksi'], list.map((x) => `<tr>
      <td data-label="Calon pelanggan"><b>${esc(x.name)}</b><div class="ops-sub">${esc(x.code)}${x.phone ? ' · ' + esc(x.phone) : ''}${x.source === 'web' ? ' · Pendaftaran web' : ''}</div></td>
      <td data-label="Paket">${esc(x.packageName || x.packageProfile || '—')}${x.packagePrice ? `<div class="ops-sub">${rupiah(x.packagePrice)}</div>` : ''}</td>
      <td data-label="Wilayah">${esc(x.region)}</td>
      <td data-label="Teknisi">${esc(x.technician || 'Belum ditugaskan')}<div class="ops-sub">${esc(x.schedule || 'Jadwal belum diisi')}</div></td>
      <td data-label="Status">${pill(x.status)}</td>
      <td data-label="Aksi"><div class="ops-actions">${x.status === 'aktif' ? `<button class="btn-mini" data-psb-cust="${esc(x.id)}">Pelanggan</button>` : `<button class="btn-mini" data-psb-tocust="${esc(x.id)}">Buat Pelanggan</button>`}<button class="btn-mini" data-psb-view="${esc(x.id)}">Detail</button><button class="btn-mini" data-psb-edit="${esc(x.id)}">Edit</button><button class="btn-mini" data-psb-del="${esc(x.id)}">Hapus</button></div></td>
    </tr>`));
  }
  async function psbLoad() {
    const d = await j('/api/psb');
    if (!d.ok) return setMsg($('#psbMsg'), false, d.error || 'Gagal memuat PSB.');
    P.list = d.data || []; P.stats = d.stats || {}; P.regions = d.regions || [];
    const sel = $('#psbRegion');
    if (sel) sel.innerHTML = '<option value="">Semua wilayah</option>' + P.regions.map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join('');
    setMsg($('#psbMsg'), true, P.list.length ? '' : 'Belum ada PSB.');
    psbRender();
  }
  // Buka menu Tambah Pelanggan dengan data PSB terisi otomatis.
  function psbToCustomer(o) {
    if (!o) return;
    window.__psbPending = {
      id: o.id, code: o.code, name: o.name, phone: o.phone, region: o.region,
      packageName: o.packageName, packageProfile: o.packageProfile, packagePrice: o.packagePrice,
    };
    const tb = document.querySelector('.tab[data-tab="cust-add"]');
    if (!tb) return alert('Menu Tambah Pelanggan tidak ditemukan. Muat ulang halaman.');
    tb.click();
    window.scrollTo(0, 0);
  }
  function psbForm(row) {
    const o = row || {};
    const body = `<p class="mod-note">Data calon pelanggan dan progres pemasangan. Aktivasi layanan dilakukan dari tombol Detail.</p>
      <div class="ops-form">
        <label class="mod-lbl ops-wide">Nama calon pelanggan<input id="psbName" maxlength="100" value="${esc(o.name || '')}"></label>
        <label class="mod-lbl">No. HP / WhatsApp<input id="psbPhone" maxlength="30" value="${esc(o.phone || '')}"></label>
        <label class="mod-lbl">Email<input id="psbEmail" type="email" maxlength="120" value="${esc(o.email || '')}"></label>
        <label class="mod-lbl">Wilayah<select id="psbRegionInput">${regionOptions(P.regions, o.region)}</select></label>
        <label class="mod-lbl ops-wide">Alamat / lokasi<input id="psbAddress" maxlength="240" value="${esc(o.address || '')}"></label>
        <label class="mod-lbl">Nama paket<input id="psbPackage" maxlength="80" placeholder="Paket Hemat 10 Mbps" value="${esc(o.packageName || '')}"></label>
        <label class="mod-lbl">Profile PPPoE<input id="psbProfile" maxlength="64" placeholder="nama profile di MikroTik" value="${esc(o.packageProfile || '')}"></label>
        <label class="mod-lbl">Harga bulanan<input id="psbPrice" type="number" min="0" value="${esc(o.packagePrice || 0)}"></label>
        <label class="mod-lbl">Teknisi<input id="psbTech" maxlength="60" value="${esc(o.technician || '')}"></label>
        <label class="mod-lbl">Jadwal<input id="psbSchedule" maxlength="80" placeholder="mis. 8 Des 2026, 09.00" value="${esc(o.schedule || '')}"></label>
        <label class="mod-lbl ops-wide">Catatan<textarea id="psbNotes" rows="3" maxlength="500">${esc(o.notes || '')}</textarea></label>
      </div>
      <p class="mod-msg" id="psbFormMsg"></p>`;
    const m = modal(row ? 'Edit PSB' : 'Tambah PSB', body, [
      { text: 'Batal', onClick: ({ close }) => close() },
      { text: 'Simpan', primary: true, onClick: async ({ close, btn }) => {
        btn.disabled = true;
        try {
          const b = { name: $('#psbName').value, phone: $('#psbPhone').value, email: $('#psbEmail').value, region: $('#psbRegionInput').value, address: $('#psbAddress').value, packageName: $('#psbPackage').value, packageProfile: $('#psbProfile').value, packagePrice: $('#psbPrice').value, technician: $('#psbTech').value, schedule: $('#psbSchedule').value, notes: $('#psbNotes').value };
          const d = row ? await j('/api/psb/' + encodeURIComponent(row.id), 'PUT', b) : await j('/api/psb', 'POST', b);
          if (!d.ok) return setMsg($('#psbFormMsg'), false, d.error || 'Gagal menyimpan.');
          close(); await psbLoad();
        } finally { btn.disabled = false; }
      } },
    ]);
  }
  function psbDetail(id) {
    const o = P.list.find((x) => x.id === id); if (!o) return;
    const body = `<div id="psbDetailBody"></div>`;
    const m = modal('Detail PSB — ' + o.name, body, [{ text: 'Tutup', onClick: ({ close }) => close() }]);
    const render = (x) => {
      const prov = (x.progress || []).slice().reverse().map((p) => `<li><b>${esc(statusLabel(p.status))}</b> · ${esc(dt(p.at))}<div>${esc(p.text)}</div><small>oleh ${esc(p.by || '—')}</small></li>`).join('');
      $('#psbDetailBody', m.ov).innerHTML = `
        <div class="ops-kv">
          <div><small>Kode</small><b>${esc(x.code)}</b></div>
          <div><small>Status</small><b>${pill(x.status)}</b></div>
          <div><small>Wilayah</small><b>${esc(x.region)}</b></div>
          <div><small>Paket</small><b>${esc(x.packageName || x.packageProfile || '—')}</b></div>
          <div><small>Harga</small><b>${rupiah(x.packagePrice)}</b></div>
          <div><small>Teknisi</small><b>${esc(x.technician || '—')}</b></div>
          <div><small>Jadwal</small><b>${esc(x.schedule || '—')}</b></div>
          <div><small>No. HP</small><b>${esc(x.phone || '—')}</b></div>
          <div><small>Email</small><b>${esc(x.email || '—')}</b></div>
        </div>
        ${x.status !== 'aktif' ? `<div class="ops-actions" style="margin:2px 0 12px"><button type="button" class="btn-login" id="psbToCust" style="width:auto;padding:10px 16px">${ic('plus', 16)} Buat Pelanggan (isi otomatis)</button></div>` : ''}
        <p class="ops-text">${esc(x.address || '')}</p>
        ${x.notes ? `<p class="ops-text"><b>Catatan:</b> ${esc(x.notes)}</p>` : ''}
        ${x.customerUsername ? `<p class="ops-note-ok">Terhubung ke pelanggan PPPoE: <b>${esc(x.customerUsername)}</b>${x.activatedRouter ? ' · ' + esc(x.activatedRouter) : ''}</p>` : ''}
        <h4 class="ops-h4">Progres pemasangan</h4>
        <div class="ops-progress-form">
          <select id="psbProgStatus">${['baru', 'ditugaskan', 'dikerjakan', 'menunggu_aktivasi', 'batal'].map((s) => `<option value="${s}" ${x.status === s ? 'selected' : ''}>${statusLabel(s)}</option>`).join('')}</select>
          <input id="psbProgText" placeholder="Catatan progres (mis. kabel terpasang, menunggu aktivasi)">
          <button type="button" class="btn-mini" id="psbProgAdd">Tambah progres</button>
        </div>
        <ul class="ops-timeline">${prov || '<li>Belum ada progres.</li>'}</ul>
        ${x.status !== 'aktif' ? `<h4 class="ops-h4">Aktivasi layanan</h4>
        <div class="ops-activate">
          <label class="mod-lbl">Username PPPoE<input id="psbActUser" value="${esc(x.customerUsername || '')}" placeholder="mis. cwl01namapelanggan"></label>
          <label class="mod-lbl">Password PPPoE<input id="psbActPass" value=""></label>
          <label class="mod-lbl">Profile PPPoE<input id="psbActProfile" value="${esc(x.packageProfile || '')}"></label>
        </div>
        <div class="ops-actions" style="margin-top:10px">
          <button type="button" class="btn-login" id="psbActivate">Aktifkan &amp; buat PPPoE</button>
          <button type="button" class="btn-collapse" id="psbActivateNoSecret">Aktifkan tanpa buat secret</button>
        </div>` : ''}`;
      const toCust = $('#psbToCust', m.ov);
      if (toCust) toCust.onclick = () => { m.close(); psbToCustomer(x); };
      $('#psbProgAdd', m.ov).onclick = async () => {
        const text = $('#psbProgText', m.ov).value.trim();
        if (!text) return alert('Catatan progres wajib diisi.');
        const d = await j('/api/psb/' + encodeURIComponent(x.id) + '/progress', 'POST', { text, status: $('#psbProgStatus', m.ov).value });
        if (!d.ok) return alert(d.error || 'Gagal menyimpan progres.');
        await psbLoad(); const nx = P.list.find((y) => y.id === x.id); render(nx || d.data);
      };
      const act = $('#psbActivate', m.ov);
      if (act) act.onclick = async () => {
        if (!(await pulseConfirm('PPP secret akan dibuat di router wilayah ' + x.region + '.', { title: 'Aktifkan layanan?', okLabel: 'Aktifkan' }))) return;
        act.disabled = true;
        const d = await j('/api/psb/' + encodeURIComponent(x.id) + '/activate', 'POST', { username: $('#psbActUser', m.ov).value, password: $('#psbActPass', m.ov).value, profile: $('#psbActProfile', m.ov).value, createSecret: true });
        act.disabled = false;
        if (!d.ok) return alert(d.error || 'Gagal aktivasi.');
        await psbLoad(); m.close();
      };
      const act2 = $('#psbActivateNoSecret', m.ov);
      if (act2) act2.onclick = async () => {
        if (!(await pulseConfirm('Layanan ditandai aktif tanpa membuat PPP secret di router.', { title: 'Aktifkan tanpa secret?', okLabel: 'Aktifkan' }))) return;
        const d = await j('/api/psb/' + encodeURIComponent(x.id) + '/activate', 'POST', { createSecret: false });
        if (!d.ok) return alert(d.error || 'Gagal aktivasi.');
        await psbLoad(); m.close();
      };
    };
    render(o);
  }

  // ============================ TIKET ============================
  const T = { list: [], stats: {}, regions: [], q: '', status: '', region: '' };
  const tkHtml = `
    <div class="card-head loose"><h2>Tiket Gangguan</h2><span class="muted">Buat, tugaskan, catat progres, dan pantau penyelesaian</span></div>
    <div class="ops-toolbar"><button type="button" class="pk-add" id="tkAdd">${ic('plus', 18)}Buat tiket</button><button type="button" class="btn-collapse" id="tkReload">Muat ulang</button><span class="muted" id="tkMsg"></span></div>
    <div id="tkStats"></div>
    <div class="ops-filters">
      <input id="tkSearch" placeholder="Cari judul / pelanggan / kode…" autocomplete="off">
      <select id="tkStatus"><option value="">Semua status</option>${['baru', 'ditugaskan', 'ditangani', 'menunggu', 'selesai', 'batal'].map((s) => `<option value="${s}">${statusLabel(s)}</option>`).join('')}</select>
      <select id="tkRegion"><option value="">Semua wilayah</option></select>
    </div>
    <div id="tkList"></div>`;

  function tkFiltered() {
    const q = T.q.toLowerCase();
    return T.list.filter((x) => (!T.status || x.status === T.status) && (!T.region || x.region === T.region) &&
      (!q || [x.title, x.code, x.customerName, x.username, x.assignee].join(' ').toLowerCase().includes(q)));
  }
  function tkRender() {
    $('#tkStats').innerHTML = statCards([['Total', T.stats.total || 0, ''], ['Baru', T.stats.baru || 0, ''], ['Ditangani', T.stats.ditangani || 0, ''], ['Menunggu', T.stats.menunggu || 0, ''], ['Selesai', T.stats.selesai || 0, 'ok']]);
    const list = tkFiltered(); const el = $('#tkList');
    if (!list.length) { el.innerHTML = empty('Belum ada tiket yang cocok.'); return; }
    el.innerHTML = table(['Tiket', 'Pelanggan', 'Wilayah', 'Prioritas', 'Status', 'Aksi'], list.map((x) => `<tr>
      <td data-label="Tiket"><b>${esc(x.title)}</b><div class="ops-sub">${esc(x.code)} · ${esc(x.category || 'Internet')} · ${esc(dt(x.createdAt))}</div></td>
      <td data-label="Pelanggan">${esc(x.customerName || '—')}<div class="ops-sub">${esc(x.username || '')}${x.phone ? ' · ' + esc(x.phone) : ''}</div></td>
      <td data-label="Wilayah">${esc(x.region)}</td>
      <td data-label="Prioritas"><span class="ops-chip ops-pr-${esc(x.priority)}">${esc(x.priority)}</span></td>
      <td data-label="Status">${pill(x.status)}${x.assignee ? `<div class="ops-sub">${esc(x.assignee)}</div>` : ''}</td>
      <td data-label="Aksi"><div class="ops-actions"><button class="btn-mini" data-tk-view="${esc(x.id)}">Detail</button><button class="btn-mini" data-tk-edit="${esc(x.id)}">Edit</button><button class="btn-mini" data-tk-del="${esc(x.id)}">Hapus</button></div></td>
    </tr>`));
  }
  async function tkLoad() {
    const d = await j('/api/tickets');
    if (!d.ok) return setMsg($('#tkMsg'), false, d.error || 'Gagal memuat tiket.');
    T.list = d.data || []; T.stats = d.stats || {}; T.regions = d.regions || [];
    const sel = $('#tkRegion'); if (sel) sel.innerHTML = '<option value="">Semua wilayah</option>' + T.regions.map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join('');
    setMsg($('#tkMsg'), true, T.list.length ? '' : 'Belum ada tiket.');
    tkRender();
  }
  function tkForm(row) {
    const o = row || {};
    const body = `<div class="ops-form">
      <label class="mod-lbl ops-wide">Judul gangguan<input id="tkTitle" maxlength="160" value="${esc(o.title || '')}" placeholder="mis. Internet mati sejak pagi"></label>
      <label class="mod-lbl">Nama pelanggan<input id="tkCust" maxlength="100" value="${esc(o.customerName || '')}"></label>
      <label class="mod-lbl">Username PPPoE<input id="tkUser" maxlength="64" value="${esc(o.username || '')}"></label>
      <label class="mod-lbl">No. HP<input id="tkPhone" maxlength="30" value="${esc(o.phone || '')}"></label>
      <label class="mod-lbl">Wilayah<select id="tkRegionInput">${regionOptions(T.regions, o.region)}</select></label>
      <label class="mod-lbl">Kategori<input id="tkCat" maxlength="40" value="${esc(o.category || 'Internet')}"></label>
      <label class="mod-lbl">Prioritas<select id="tkPriority">${['rendah', 'normal', 'tinggi', 'darurat'].map((p) => `<option value="${p}" ${(o.priority || 'normal') === p ? 'selected' : ''}>${p}</option>`).join('')}</select></label>
      <label class="mod-lbl">Ditugaskan ke<input id="tkAssignee" maxlength="60" value="${esc(o.assignee || '')}"></label>
      <label class="mod-lbl">Status<select id="tkStatusInput">${['baru', 'ditugaskan', 'ditangani', 'menunggu', 'selesai', 'batal'].map((s) => `<option value="${s}" ${(o.status || 'baru') === s ? 'selected' : ''}>${statusLabel(s)}</option>`).join('')}</select></label>
      <label class="mod-lbl ops-wide">Deskripsi<textarea id="tkDesc" rows="3" maxlength="1000">${esc(o.description || '')}</textarea></label>
    </div><p class="mod-msg" id="tkFormMsg"></p>`;
    modal(row ? 'Edit tiket' : 'Buat tiket gangguan', body, [
      { text: 'Batal', onClick: ({ close }) => close() },
      { text: 'Simpan', primary: true, onClick: async ({ close, btn }) => {
        btn.disabled = true;
        try {
          const b = { title: $('#tkTitle').value, customerName: $('#tkCust').value, username: $('#tkUser').value, phone: $('#tkPhone').value, region: $('#tkRegionInput').value, category: $('#tkCat').value, priority: $('#tkPriority').value, assignee: $('#tkAssignee').value, status: $('#tkStatusInput').value, description: $('#tkDesc').value };
          const d = row ? await j('/api/tickets/' + encodeURIComponent(row.id), 'PUT', b) : await j('/api/tickets', 'POST', b);
          if (!d.ok) return setMsg($('#tkFormMsg'), false, d.error || 'Gagal menyimpan.');
          close(); await tkLoad();
        } finally { btn.disabled = false; }
      } },
    ]);
  }
  function tkDetail(id) {
    const o = T.list.find((x) => x.id === id); if (!o) return;
    const m = modal('Tiket — ' + o.code, '<div id="tkDetailBody"></div>', [{ text: 'Tutup', onClick: ({ close }) => close() }]);
    const render = (x) => {
      const cs = (x.comments || []).slice().reverse().map((c) => `<li><b>${esc(c.by || '—')}</b> · ${esc(dt(c.at))}${c.status ? ' · ' + esc(statusLabel(c.status)) : ''}<div>${esc(c.text)}</div></li>`).join('');
      $('#tkDetailBody', m.ov).innerHTML = `<div class="ops-kv">
        <div><small>Status</small><b>${pill(x.status)}</b></div><div><small>Prioritas</small><b>${esc(x.priority)}</b></div>
        <div><small>Wilayah</small><b>${esc(x.region)}</b></div><div><small>Pelanggan</small><b>${esc(x.customerName || '—')}${x.username ? ' · ' + esc(x.username) : ''}</b></div>
        <div><small>Telepon</small><b>${esc(x.phone || '—')}</b></div><div><small>Ditugaskan</small><b>${esc(x.assignee || '—')}</b></div>
      </div>
      <p class="ops-text">${esc(x.description || '')}</p>
      <h4 class="ops-h4">Riwayat &amp; catatan</h4>
      <div class="ops-progress-form">
        <select id="tkProgStatus">${['baru', 'ditugaskan', 'ditangani', 'menunggu', 'selesai', 'batal'].map((s) => `<option value="${s}" ${x.status === s ? 'selected' : ''}>${statusLabel(s)}</option>`).join('')}</select>
        <input id="tkProgText" placeholder="Catatan penanganan…">
        <button type="button" class="btn-mini" id="tkProgAdd">Tambah catatan</button>
      </div>
      <ul class="ops-timeline">${cs || '<li>Belum ada catatan.</li>'}</ul>`;
      $('#tkProgAdd', m.ov).onclick = async () => {
        const text = $('#tkProgText', m.ov).value.trim(); if (!text) return alert('Catatan wajib diisi.');
        const d = await j('/api/tickets/' + encodeURIComponent(x.id) + '/comment', 'POST', { text, status: $('#tkProgStatus', m.ov).value });
        if (!d.ok) return alert(d.error || 'Gagal menyimpan catatan.');
        await tkLoad(); const nx = T.list.find((y) => y.id === x.id); render(nx || d.data);
      };
    };
    render(o);
  }

  // ============================ MITRA ISP ============================
  const B = { pops: [], clients: [], regions: [], routers: [], q: '', pop: '' };
  const bzHtml = `
    <div class="card-head loose"><h2>Mitra ISP</h2><span class="muted">Perangkat POP, mitra IP statik/PPPoE, limit, dan status koneksi</span></div>
    <div class="ops-toolbar">
      <button type="button" class="pk-add" id="bzAddClient">${ic('plus', 18)}Tambah mitra</button>
      <button type="button" class="btn-collapse" id="bzAddPop">Tambah POP</button>
      <button type="button" class="btn-collapse" id="bzReload">Muat ulang</button>
      <span class="muted" id="bzMsg"></span>
    </div>
    <h4 class="ops-h4">Perangkat POP</h4>
    <div id="bzPops" class="ops-pop-grid"></div>
    <h4 class="ops-h4">Daftar mitra</h4>
    <div class="ops-filters"><input id="bzSearch" placeholder="Cari mitra / IP / paket…" autocomplete="off"><select id="bzPop"><option value="">Semua POP</option></select></div>
    <div id="bzList"></div>`;

  function bzRender() {
    const pops = B.pops;
    $('#bzPops').innerHTML = pops.length ? pops.map((p) => `<div class="ops-card ops-pop"><div class="ops-pop-head"><b>${esc(p.name)}</b><span class="ops-chip">${esc(p.region)}</span></div>
      <div class="ops-sub">${esc(p.address || 'Alamat belum diisi')}</div>
      <div class="ops-sub">Router: ${esc((B.routers.find((r) => r.id === p.routerId) || {}).label || 'belum dipilih')}</div>
      <div class="ops-actions"><button class="btn-mini" data-bz-pop-edit="${esc(p.id)}">Edit</button><button class="btn-mini" data-bz-pop-del="${esc(p.id)}">Hapus</button></div></div>`).join('') : empty('Belum ada perangkat POP.');
    const popSel = $('#bzPop'); if (popSel) popSel.innerHTML = '<option value="">Semua POP</option>' + pops.map((p) => `<option value="${esc(p.id)}" ${B.pop === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
    const q = B.q.toLowerCase();
    const list = B.clients.filter((c) => (!B.pop || c.popId === B.pop) && (!q || [c.name, c.ip, c.username, c.packageName].join(' ').toLowerCase().includes(q)));
    const el = $('#bzList');
    if (!list.length) { el.innerHTML = empty('Belum ada mitra ISP yang cocok.'); return; }
    el.innerHTML = table(['Mitra', 'POP / wilayah', 'Koneksi', 'Limit', 'Status', 'Aksi'], list.map((c) => {
      const pop = B.pops.find((p) => p.id === c.popId);
      return `<tr>
        <td data-label="Mitra"><b>${esc(c.name)}</b><div class="ops-sub">${esc(c.ip || c.username || '—')}${c.packageName ? ' · ' + esc(c.packageName) : ''}</div></td>
        <td data-label="POP">${esc(pop ? pop.name : '—')}<div class="ops-sub">${esc(c.region)}</div></td>
        <td data-label="Koneksi">${esc({ static: 'IP statik', pppoe: 'PPPoE', dhcp: 'DHCP' }[c.connection] || c.connection)}</td>
        <td data-label="Limit">${esc(c.upLimit || '—')} ↑ / ${esc(c.downLimit || '—')} ↓</td>
        <td data-label="Status">${pill(c.status)}${c.lastCheck ? `<div class="ops-sub">${esc(dt(c.lastCheck))}</div>` : ''}</td>
        <td data-label="Aksi"><div class="ops-actions"><button class="btn-mini" data-bz-check="${esc(c.id)}">Cek</button><button class="btn-mini" data-bz-edit="${esc(c.id)}">Edit</button><button class="btn-mini" data-bz-del="${esc(c.id)}">Hapus</button></div></td>
      </tr>`;
    }));
  }
  async function bzLoad() {
    const d = await j('/api/business');
    if (!d.ok) return setMsg($('#bzMsg'), false, d.error || 'Gagal memuat mitra ISP.');
    B.pops = d.pops || []; B.clients = d.clients || []; B.regions = d.regions || []; B.routers = d.routers || [];
    setMsg($('#bzMsg'), true, ''); bzRender();
  }
  function bzPopForm(row) {
    const o = row || {};
    const body = `<div class="ops-form">
      <label class="mod-lbl ops-wide">Nama perangkat POP<input id="bzPopName" maxlength="80" value="${esc(o.name || '')}" placeholder="mis. RO PMY - CIAWI"></label>
      <label class="mod-lbl">Wilayah<select id="bzPopRegion">${regionOptions(B.regions, o.region)}</select></label>
      <label class="mod-lbl">Router MikroTik<select id="bzPopRouter"><option value="">- tidak ditautkan -</option>${B.routers.map((r) => `<option value="${esc(r.id)}" ${o.routerId === r.id ? 'selected' : ''}>${esc(r.label)} (${esc(r.region)})</option>`).join('')}</select></label>
      <label class="mod-lbl ops-wide">Alamat<input id="bzPopAddr" maxlength="200" value="${esc(o.address || '')}"></label>
      <label class="mod-lbl ops-wide">Catatan<textarea id="bzPopNotes" rows="2" maxlength="300">${esc(o.notes || '')}</textarea></label>
    </div><p class="mod-msg" id="bzPopMsg"></p>`;
    modal(row ? 'Edit POP' : 'Tambah POP', body, [
      { text: 'Batal', onClick: ({ close }) => close() },
      { text: 'Simpan', primary: true, onClick: async ({ close, btn }) => {
        btn.disabled = true;
        try {
          const b = { name: $('#bzPopName').value, region: $('#bzPopRegion').value, routerId: $('#bzPopRouter').value, address: $('#bzPopAddr').value, notes: $('#bzPopNotes').value };
          const d = row ? await j('/api/business/pops/' + encodeURIComponent(row.id), 'PUT', b) : await j('/api/business/pops', 'POST', b);
          if (!d.ok) return setMsg($('#bzPopMsg'), false, d.error || 'Gagal menyimpan.');
          close(); await bzLoad();
        } finally { btn.disabled = false; }
      } },
    ]);
  }
  function bzForm(row) {
    const o = row || {};
    const body = `<div class="ops-form">
      <label class="mod-lbl ops-wide">Nama mitra / perusahaan<input id="bzName" maxlength="100" value="${esc(o.name || '')}"></label>
      <label class="mod-lbl">Perangkat POP<select id="bzPopId"><option value="">- pilih POP -</option>${B.pops.map((p) => `<option value="${esc(p.id)}" ${o.popId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      <label class="mod-lbl">Wilayah<select id="bzRegion">${regionOptions(B.regions, o.region)}</select></label>
      <label class="mod-lbl">Jenis koneksi<select id="bzConn">${[['static', 'IP statik langsung'], ['pppoe', 'PPPoE dengan IP statik'], ['dhcp', 'PPPoE DHCP']].map((x) => `<option value="${x[0]}" ${(o.connection || 'static') === x[0] ? 'selected' : ''}>${x[1]}</option>`).join('')}</select></label>
      <label class="mod-lbl">IP address<input id="bzIp" maxlength="64" value="${esc(o.ip || '')}" placeholder="103.115.20.3/32"></label>
      <label class="mod-lbl">Username PPPoE<input id="bzUser" maxlength="64" value="${esc(o.username || '')}"></label>
      <label class="mod-lbl">Paket<input id="bzPkg" maxlength="80" value="${esc(o.packageName || '')}"></label>
      <label class="mod-lbl">Limit upload<input id="bzUp" maxlength="30" value="${esc(o.upLimit || '')}" placeholder="100 Mbps"></label>
      <label class="mod-lbl">Limit download<input id="bzDown" maxlength="30" value="${esc(o.downLimit || '')}" placeholder="100 Mbps"></label>
      <label class="mod-lbl ops-wide">Catatan<textarea id="bzNotes" rows="2" maxlength="300">${esc(o.notes || '')}</textarea></label>
    </div><p class="mod-msg" id="bzFormMsg"></p>`;
    modal(row ? 'Edit mitra ISP' : 'Tambah mitra ISP', body, [
      { text: 'Batal', onClick: ({ close }) => close() },
      { text: 'Simpan', primary: true, onClick: async ({ close, btn }) => {
        btn.disabled = true;
        try {
          const b = { name: $('#bzName').value, popId: $('#bzPopId').value, region: $('#bzRegion').value, connection: $('#bzConn').value, ip: $('#bzIp').value, username: $('#bzUser').value, packageName: $('#bzPkg').value, upLimit: $('#bzUp').value, downLimit: $('#bzDown').value, notes: $('#bzNotes').value };
          const d = row ? await j('/api/business/clients/' + encodeURIComponent(row.id), 'PUT', b) : await j('/api/business/clients', 'POST', b);
          if (!d.ok) return setMsg($('#bzFormMsg'), false, d.error || 'Gagal menyimpan.');
          close(); await bzLoad();
        } finally { btn.disabled = false; }
      } },
    ]);
  }

  // ============================ HOTSPOT ============================
  const H = { list: [], stats: {}, regions: [], routers: [], q: '', region: '', status: '', profiles: null };
  const hsHtml = `
    <div class="card-head loose"><h2>Hotspot &amp; Voucher</h2><span class="muted">Buat voucher massal, sinkron ke MikroTik, dan cetak A4</span></div>
    <div class="ops-toolbar">
      <button type="button" class="pk-add" id="hsAdd">${ic('plus', 18)}Buat voucher</button>
      <button type="button" class="btn-collapse" id="hsProfiles">Lihat profil hotspot</button>
      <button type="button" class="btn-collapse" id="hsReload">Muat ulang</button>
      <span class="muted" id="hsMsg"></span>
    </div>
    <div id="hsStats"></div>
    <div class="ops-filters">
      <input id="hsSearch" placeholder="Cari kode / batch / pemilik…" autocomplete="off">
      <select id="hsRegion"><option value="">Semua wilayah</option></select>
      <select id="hsStatus"><option value="">Semua status</option>${['belum', 'aktif', 'habis', 'batal'].map((s) => `<option value="${s}">${statusLabel(s)}</option>`).join('')}</select>
    </div>
    <div id="hsList"></div>`;

  function hsFiltered() {
    const q = H.q.toLowerCase();
    return H.list.filter((x) => (!H.region || x.region === H.region) && (!H.status || x.status === H.status) && (!q || [x.code, x.batch, x.profile, x.comment].join(' ').toLowerCase().includes(q)));
  }
  function hsRender() {
    $('#hsStats').innerHTML = statCards([['Total voucher', H.stats.total || 0, ''], ['Aktif', H.stats.active || 0, 'ok'], ['Belum dipakai', H.stats.unused || 0, ''], ['Habis', H.stats.expired || 0, ''], ['Nilai siap jual', rupiah(H.stats.value), 'ok']]);
    const list = hsFiltered(); const el = $('#hsList');
    if (!list.length) { el.innerHTML = empty('Belum ada voucher yang cocok.'); return; }
    const batches = [...new Set(list.map((x) => x.batch))];
    el.innerHTML = `<div class="ops-batch-bar">${batches.map((b) => `<button type="button" class="btn-mini" data-hs-print="${esc(b)}">Cetak batch ${esc(b)}</button>`).join('')}</div>` + table(['Kode', 'Wilayah', 'Profil', 'Batch', 'Harga', 'Status', 'Sinkron', 'Aksi'], list.map((x) => `<tr>
      <td data-label="Kode"><b class="ops-code">${esc(x.code)}</b><div class="ops-sub">${esc(dt(x.createdAt))}</div></td>
      <td data-label="Wilayah">${esc(x.region)}</td>
      <td data-label="Profil">${esc(x.profile)}</td>
      <td data-label="Batch">${esc(x.batch)}</td>
      <td data-label="Harga">${rupiah(x.price)}</td>
      <td data-label="Status">${pill(x.status)}</td>
      <td data-label="Sinkron">${x.syncedAt ? `<span class="ops-pill ok">Tersinkron</span><div class="ops-sub">${esc(x.syncRouter || '')}</div>` : '<span class="ops-pill">Belum</span>'}</td>
      <td data-label="Aksi"><div class="ops-actions"><button class="btn-mini" data-hs-sync="${esc(x.id)}">Sinkron</button><button class="btn-mini" data-hs-del="${esc(x.id)}">Hapus</button></div></td>
    </tr>`));
  }
  async function hsLoad() {
    const d = await j('/api/hotspot');
    if (!d.ok) return setMsg($('#hsMsg'), false, d.error || 'Gagal memuat voucher.');
    H.list = d.data || []; H.stats = d.stats || {}; H.regions = d.regions || []; H.routers = d.routers || [];
    const sel = $('#hsRegion'); if (sel) sel.innerHTML = '<option value="">Semua wilayah</option>' + H.regions.map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join('');
    setMsg($('#hsMsg'), true, ''); hsRender();
  }
  async function hsLoadProfiles(fresh) {
    const d = await j('/api/hotspot/profiles' + (fresh ? '?fresh=1' : ''));
    if (!d.ok) return null;
    H.profiles = d.data || []; return H.profiles;
  }
  async function hsForm() {
    const m = modal('Buat voucher hotspot', `<p class="mod-note">Voucher dibuat di Pulse dulu, lalu disinkronkan ke router hotspot wilayah.</p>
      <div class="ops-form">
        <label class="mod-lbl">Wilayah<select id="hsRegionIn">${regionOptions(H.regions, '')}</select></label>
        <label class="mod-lbl">Profil hotspot<select id="hsProfile"><option value="">Memuat profil…</option></select></label>
        <label class="mod-lbl">Router (opsional)<select id="hsRouter"><option value="">Otomatis (router wilayah)</option>${H.routers.map((r) => `<option value="${esc(r.id)}">${esc(r.label)} (${esc(r.region)})</option>`).join('')}</select></label>
        <label class="mod-lbl">Jumlah<input id="hsCount" type="number" min="1" max="200" value="10"></label>
        <label class="mod-lbl">Panjang kode<input id="hsLen" type="number" min="6" max="16" value="6"></label>
        <label class="mod-lbl">Prefiks<input id="hsPrefix" maxlength="6" value="" placeholder="mis. ED"></label>
        <label class="mod-lbl">Harga jual<input id="hsPrice" type="number" min="0" value="0"></label>
        <label class="mod-lbl">Nama batch<input id="hsBatch" maxlength="60" value="${esc('BATCH-' + new Date().toISOString().slice(0, 10))}"></label>
        <label class="mod-lbl ops-wide">Catatan<input id="hsComment" maxlength="120" value=""></label>
      </div>
      <p class="mod-msg" id="hsFormMsg"></p>`, [
      { text: 'Batal', onClick: ({ close }) => close() },
      { text: 'Buat voucher', primary: true, onClick: async ({ close, btn }) => {
        btn.disabled = true;
        try {
          const b = { region: $('#hsRegionIn').value, profile: $('#hsProfile').value, routerId: $('#hsRouter').value, count: $('#hsCount').value, length: $('#hsLen').value, prefix: $('#hsPrefix').value, price: $('#hsPrice').value, batch: $('#hsBatch').value, comment: $('#hsComment').value };
          const d = await j('/api/hotspot/vouchers', 'POST', b);
          if (!d.ok) return setMsg($('#hsFormMsg'), false, d.error || 'Gagal membuat voucher.');
          close(); await hsLoad(); setMsg($('#hsMsg'), true, (d.data || []).length + ' voucher dibuat.');
        } finally { btn.disabled = false; }
      } },
    ]);
    const fill = (profs) => {
      const sel = $('#hsProfile', m.ov); if (!sel) return;
      const opts = [];
      (profs || []).forEach((p) => (p.profiles || []).forEach((x) => opts.push({ label: `${x.name} · ${p.router}`, name: x.name })));
      sel.innerHTML = opts.length ? opts.map((x) => `<option value="${esc(x.name)}">${esc(x.label)}</option>`).join('') : '<option value="">Tidak ada profil terbaca</option>';
    };
    const profs = await hsLoadProfiles(false);
    fill(profs);
    if (!profs || !profs.some((p) => (p.profiles || []).length)) {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'btn-mini'; btn.textContent = 'Muat ulang profil dari router';
      btn.onclick = async () => { btn.disabled = true; fill(await hsLoadProfiles(true)); btn.disabled = false; };
      $('#hsFormMsg', m.ov).appendChild(btn);
    }
  }
  function hsPrint(batch) {
    const list = H.list.filter((x) => x.batch === batch);
    if (!list.length) return alert('Tidak ada voucher di batch ini.');
    const w = window.open('', '_blank');
    if (!w) return alert('Popup diblokir browser. Izinkan popup untuk mencetak.');
    const cards = list.map((x) => `<div class="v"><div class="v-reg">${esc(x.region)} · ${esc(x.profile)}</div><div class="v-code">${esc(x.code)}</div><div class="v-row"><span>${esc(x.batch)}</span><b>${rupiah(x.price)}</b></div></div>`).join('');
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Voucher ${esc(batch)}</title><style>
      @page{size:A4;margin:10mm}body{font-family:Inter,system-ui,Arial,sans-serif;margin:0;color:#0f172a}
      h1{font-size:16px;margin:0 0 8px}p{margin:0 0 10px;font-size:11px;color:#64748b}
      .grid{display:grid;grid-template-columns:1fr 1fr;gap:6mm}.v{border:1.5px dashed #94a3b8;border-radius:8px;padding:8px 10px;break-inside:avoid}
      .v-reg{font-size:9px;color:#64748b;text-transform:uppercase;letter-spacing:.04em}.v-code{font:700 22px ui-monospace,Consolas,monospace;letter-spacing:.08em;margin:4px 0}
      .v-row{display:flex;justify-content:space-between;font-size:10px;color:#475569}
    </style></head><body><h1>Voucher Hotspot — ${esc(batch)}</h1><p>${list.length} voucher · dicetak ${esc(new Date().toLocaleString('id-ID'))}</p><div class="grid">${cards}</div><script>print()<\/script></body></html>`);
    w.document.close();
  }
  function hsProfilesModal() {
    modal('Profil hotspot per router', '<div id="hsProfBody"><p class="mod-msg">Memuat profil dari router…</p></div>', [{ text: 'Tutup', onClick: ({ close }) => close() }]);
    hsLoadProfiles(true).then((profs) => {
      const el = $('#hsProfBody'); if (!el) return;
      el.innerHTML = (profs || []).map((p) => `<div class="ops-prof"><div class="ops-prof-head"><b>${esc(p.router)}</b><span class="ops-chip">${esc(p.region)}</span>${p.ok ? `<span class="ops-pill ok">${p.profiles.length} profil</span>` : `<span class="ops-pill bad">${esc(p.error || 'gagal')}</span>`}</div>
        ${(p.profiles || []).length ? `<div class="ops-sub">${p.profiles.map((x) => `${esc(x.name)}${x.rateLimit ? ' · ' + esc(x.rateLimit) : ''}`).join(' · ')}</div>` : ''}
        ${(p.servers || []).length ? `<div class="ops-sub">Server: ${p.servers.map((x) => `${esc(x.name)} (${esc(x.iface || '—')})`).join(' · ')}</div>` : ''}</div>`).join('') || '<p class="ops-empty">Tidak ada router hotspot.</p>';
    });
  }

  // ============================ KONFIGURASI MIKROTIK ============================
  let cfgData = [];
  const cfgHtml = `
    <div class="card-head loose"><h2>Konfigurasi MikroTik</h2><span class="muted">Read-only: identitas, resource, sesi PPP aktif, profile, pool, dan queue per router</span></div>
    <div class="ops-toolbar"><button type="button" class="btn-collapse" id="cfgReload">Muat ulang dari router</button><span class="muted" id="cfgMsg"></span></div>
    <div id="cfgList"></div>`;
  function cfgRender() {
    const el = $('#cfgList');
    if (!cfgData.length) { el.innerHTML = empty('Belum ada router yang bisa dilihat.'); return; }
    el.innerHTML = cfgData.map((r) => {
      const mem = r.resource && r.resource.totalMem ? `${(Number(r.resource.freeMem) / 1048576).toFixed(0)} / ${(Number(r.resource.totalMem) / 1048576).toFixed(0)} MB` : '—';
      return `<div class="ops-card ops-cfg">
        <div class="ops-pop-head"><b>${esc(r.identity || r.label)}</b><span class="ops-chip">${esc(r.region || '—')}</span>${r.enabled === false ? '<span class="ops-pill warn">Nonaktif billing</span>' : ''}${r.ok ? '<span class="ops-pill ok">Terhubung</span>' : `<span class="ops-pill bad">Gagal</span>`}</div>
        <div class="ops-sub">${esc(r.label)} · ${esc(r.host)}:${esc(r.port)}${r.resource && r.resource.version ? ' · RouterOS ' + esc(r.resource.version) : ''}</div>
        <div class="ops-sub">TTL PPPoE: <b>${esc(r.ttlPppoe || '—')}</b> · Portal isolir: ${r.portalIsolir ? esc(r.portalIsolir) : '—'} · Sesi PPP aktif: <b>${esc(String(r.sessionCount || 0))}</b></div>
        ${r.ok ? `<div class="ops-kv ops-kv--mini"><div><small>Uptime</small><b>${esc((r.resource || {}).uptime || '—')}</b></div><div><small>CPU</small><b>${esc((r.resource || {}).cpu || '—')}%</b></div><div><small>RAM</small><b>${esc(mem)}</b></div><div><small>Board</small><b>${esc((r.resource || {}).board || '—')}</b></div></div>` : `<div class="ops-err">${esc(r.error || 'Tidak bisa terhubung.')}</div>`}
        <div class="ops-cfg-cols">
          <details><summary>Sesi PPP aktif <span class="ops-chip">${(r.activeSessions || []).length}</span></summary><ul>${(r.activeSessions || []).map((x) => `<li><b>${esc(x.name)}</b> · ${esc(x.address || '—')} · ${esc(x.uptime || '—')}${x.caller ? ' · ' + esc(x.caller) : ''}</li>`).join('') || '<li>—</li>'}</ul></details>
          <details><summary>Profile PPP <span class="ops-chip">${(r.pppProfiles || []).length}</span></summary><ul>${(r.pppProfiles || []).map((x) => `<li><b>${esc(x.name)}</b>${x.rateLimit ? ' · ' + esc(x.rateLimit) : ''}${x.pool ? ' · pool ' + esc(x.pool) : ''}</li>`).join('') || '<li>—</li>'}</ul></details>
          <details><summary>Profil hotspot <span class="ops-chip">${(r.hotspotProfiles || []).length}</span></summary><ul>${(r.hotspotProfiles || []).map((x) => `<li><b>${esc(x.name)}</b>${x.rateLimit ? ' · ' + esc(x.rateLimit) : ''}</li>`).join('') || '<li>—</li>'}</ul></details>
          <details><summary>Server hotspot <span class="ops-chip">${(r.hotspotServers || []).length}</span></summary><ul>${(r.hotspotServers || []).map((x) => `<li><b>${esc(x.name)}</b> · ${esc(x.iface || '—')}${x.disabled ? ' · nonaktif' : ''}</li>`).join('') || '<li>—</li>'}</ul></details>
          <details><summary>IP pool <span class="ops-chip">${(r.pools || []).length}</span></summary><ul>${(r.pools || []).map((x) => `<li><b>${esc(x.name)}</b> · ${esc(x.ranges || '—')}</li>`).join('') || '<li>—</li>'}</ul></details>
          <details><summary>Simple queue <span class="ops-chip">${(r.queues || []).length}</span></summary><ul>${(r.queues || []).slice(0, 40).map((x) => `<li><b>${esc(x.name)}</b> · ${esc(x.target || '—')} · ${esc(x.maxLimit || '—')}</li>`).join('') || '<li>—</li>'}</ul></details>
        </div>
        <div class="ops-actions"><button type="button" class="btn-mini" data-cfg-open>Atur TTL PPPoE, portal, dan status router</button></div>
      </div>`;
    }).join('');
  }
  async function cfgLoad() {
    setMsg($('#cfgMsg'), true, 'Membaca konfigurasi router…');
    const d = await j('/api/mikrotik/config?fresh=1');
    if (!d.ok) return setMsg($('#cfgMsg'), false, d.error || 'Gagal membaca konfigurasi.');
    cfgData = d.data || []; setMsg($('#cfgMsg'), true, ''); cfgRender();
  }

  // ============================ INTEGRASI & API ============================
  let intData = null;
  const intHtml = `
    <div class="card-head loose"><h2>Integrasi &amp; API</h2><span class="muted">Endpoint publik, API key, dan dokumentasi singkat</span></div>
    <div class="ops-toolbar"><button type="button" class="btn-collapse" id="intReload">Muat ulang</button><span class="muted" id="intMsg"></span></div>
    <div id="intBody"></div>`;
  function intRender() {
    const d = intData; if (!d) return;
    const keyRows = (d.keys || []).map((k) => `<tr><td data-label="Nama"><b>${esc(k.name)}</b><div class="ops-sub">${esc(k.prefix)}…</div></td><td data-label="Dibuat">${esc(dt(k.createdAt))}</td><td data-label="Terakhir dipakai">${esc(k.lastUsedAt ? dt(k.lastUsedAt) : '—')}</td><td data-label="Status">${k.revokedAt ? '<span class="ops-pill bad">Dicabut</span>' : '<span class="ops-pill ok">Aktif</span>'}</td><td data-label="Aksi">${k.revokedAt ? '' : `<button class="btn-mini" data-int-revoke="${esc(k.id)}">Cabut</button>`}</td></tr>`).join('');
    const providers = d.providers || [];
    const provCards = providers.map((p) => {
      const pill = p.enabled ? '<span class="ops-pill ok">Tersambung</span>' : (p.configured ? '<span class="ops-pill warn">Nonaktif</span>' : '<span class="ops-pill bad">Belum diatur</span>');
      const src = p.source === 'integrasi' ? 'Konfigurasi tersimpan' : p.source === 'sistem' ? 'Terbaca dari pengaturan sistem' : 'Belum ada kredensial';
      return `<div class="ops-card ops-int-item">
        <div class="ops-pop-head"><b>${esc(p.name)}</b>${pill}</div>
        <div class="ops-sub">${esc(p.kind)} · ${esc(p.desc)}</div>
        <div class="ops-sub">${esc(src)}${p.updatedAt ? ' · ' + esc(dt(p.updatedAt)) : ''}</div>
        ${p.note ? `<p class="mod-note">${esc(p.note)}</p>` : ''}
        ${d.admin ? `<div class="ops-actions" style="margin-top:8px"><button type="button" class="btn-mini" style="color:var(--accent);" data-int-cfg="${esc(p.key)}">${p.configured ? 'Ubah konfigurasi' : 'Atur'}</button></div>` : ''}
      </div>`;
    }).join('');
    $('#intBody').innerHTML = `
      <div class="ops-card"><h4 class="ops-h4" style="margin-top:0">Penyedia integrasi</h4>
        <p class="mod-note">Payment gateway, mutasi bank, WhatsApp/Telegram, dan ACS. Kredensial rahasia disimpan di server dan tidak dikirim balik ke browser.</p>
        <div class="ops-int-grid">${provCards || empty('Belum ada penyedia integrasi.')}</div>
      </div>
      <div class="ops-card" style="margin-top:12px"><h4 class="ops-h4" style="margin-top:0">Endpoint</h4>
        <div class="ops-sub">Base URL: <b>${esc(d.baseUrl)}</b> · versi ${esc(d.version)}</div>
        ${table(['Metode', 'Path', 'Auth', 'Keterangan'], (d.endpoints || []).map((e) => `<tr><td data-label="Metode"><b>${esc(e.method)}</b></td><td data-label="Path"><code>${esc(e.path)}</code></td><td data-label="Auth">${esc(e.auth)}</td><td data-label="Keterangan">${esc(e.desc)}</td></tr>`))}
      </div>
      <div class="ops-card" style="margin-top:12px">
        <div class="ops-pop-head"><h4 class="ops-h4" style="margin:0">API key</h4>${(d.keysAdmin !== undefined ? d.keysAdmin : d.admin) ? '<button type="button" class="btn-mini" id="intAddKey">Buat API key</button>' : ''}</div>
        <p class="mod-note">Kirim token lewat header <code>Authorization: Bearer &lt;token&gt;</code>. Token hanya ditampilkan sekali saat dibuat.</p>
        ${keyRows ? table(['Nama', 'Dibuat', 'Terakhir dipakai', 'Status', 'Aksi'], [keyRows]) : empty('Belum ada API key.')}
      </div>`;
    const add = $('#intAddKey'); if (add) add.onclick = intAddKey;
    $$('[data-int-cfg]').forEach((b) => b.onclick = () => {
      const p = (intData.providers || []).find((x) => x.key === b.dataset.intCfg);
      if (p) intProviderForm(p);
    });
    $$('[data-int-revoke]').forEach((b) => b.onclick = async () => {
      if (!(await pulseConfirm('Integrasi yang memakai key ini akan berhenti bekerja saat key dicabut.', { title: 'Cabut API key?', danger: true, okLabel: 'Cabut' }))) return;
      const r = await j('/api/integrations/keys/' + encodeURIComponent(b.dataset.intRevoke), 'DELETE');
      if (!r.ok) return alert(r.error || 'Gagal mencabut.');
      intLoad();
    });
  }
  function intProviderForm(p) {
    const fields = (p.fields || []).map((f) => `<label class="mod-lbl ops-wide">${esc(f.label)}${f.secret ? ' <em>rahasia</em>' : ''}<input id="intp_${esc(f.key)}" type="${f.secret ? 'password' : 'text'}" value="${esc(f.secret ? '' : f.value)}" placeholder="${esc(f.secret ? (f.hasValue ? 'Tersimpan — kosongkan bila tidak diubah' : f.ph || '') : (f.ph || ''))}" autocomplete="off"></label>`).join('');
    modal('Integrasi — ' + p.name, `
      <div class="ops-form">${fields}
        <label class="mod-lbl ops-wide chk-row"><input id="intpEnabled" type="checkbox" ${p.enabled ? 'checked' : ''}><span>Aktifkan integrasi ini</span></label>
      </div>
      <p class="mod-msg" id="intpMsg"></p>
      <p class="mod-note">${esc(p.desc)}</p>`, [
      { text: 'Batal', onClick: ({ close }) => close() },
      { text: 'Simpan', primary: true, onClick: async ({ btn }) => {
        const config = {};
        (p.fields || []).forEach((f) => { if (f.secret) { const v = $('#intp_' + f.key).value; if (v) config[f.key] = v; } else config[f.key] = $('#intp_' + f.key).value.trim(); });
        btn.disabled = true;
        try {
          const d = await j('/api/integrations/providers/' + encodeURIComponent(p.key), 'PUT', { config, enabled: $('#intpEnabled').checked });
          if (!d.ok) return setMsg($('#intpMsg'), false, d.error || 'Gagal menyimpan integrasi.');
          intLoad();
          modal('Integrasi tersimpan', `<p class="mod-note">${esc(p.name)} diperbarui. Status tersambung akan tampil di daftar integrasi.</p>`, [{ text: 'Tutup', onClick: ({ close }) => close() }]);
        } finally { btn.disabled = false; }
      } },
    ]);
  }
  function intAddKey() {
    modal('Buat API key', `<div class="ops-form"><label class="mod-lbl ops-wide">Nama integrasi<input id="intName" maxlength="80" placeholder="mis. Dashboard NOC / Bot Telegram"></label></div><p class="mod-msg" id="intFormMsg"></p>`, [
      { text: 'Batal', onClick: ({ close }) => close() },
      { text: 'Buat', primary: true, onClick: async ({ btn }) => {
        btn.disabled = true;
        try {
          const d = await j('/api/integrations/keys', 'POST', { name: $('#intName').value });
          if (!d.ok) return setMsg($('#intFormMsg'), false, d.error || 'Gagal membuat API key.');
          const token = d.data.token;
          modal('API key dibuat', `<p class="mod-note">Salin token ini sekarang. Token tidak akan ditampilkan lagi.</p><label class="mod-lbl ops-wide">Token<textarea id="intToken" rows="3" readonly>${esc(token)}</textarea></label><div class="ops-actions"><button type="button" class="btn-mini" id="intCopy">Salin token</button></div>`, [{ text: 'Tutup', onClick: ({ close }) => close() }]);
          $('#intCopy').onclick = async () => { try { await navigator.clipboard.writeText(token); $('#intCopy').textContent = 'Tersalin'; } catch (e) { $('#intToken').select(); } };
          intLoad();
        } finally { btn.disabled = false; }
      } },
    ]);
  }
  async function intLoad() {
    const d = await j('/api/integrations');
    if (!d.ok) return setMsg($('#intMsg'), false, d.error || 'Gagal memuat integrasi.');
    intData = d; setMsg($('#intMsg'), true, ''); intRender();
  }

  // ============================ PAKET HALAMAN PUBLIK ============================
  const PP = { list: [], regions: [], q: '', region: '' };
  const ppHtml = `
    <div class="card-head loose"><h2>Paket Halaman Publik</h2><span class="muted">Nama, kecepatan, dan harga yang tampil di halaman pendaftaran</span></div>
    <div class="ops-toolbar">
      <button type="button" class="pk-add" id="ppAdd">${ic('plus', 18)}Tambah paket</button>
      <button type="button" class="btn-collapse" id="ppImport">Impor dari katalog</button>
      <button type="button" class="btn-collapse" id="ppReload">Muat ulang</button>
      <span class="muted" id="ppMsg"></span>
    </div>
    <p class="mod-note">Daftar ini yang tampil di halaman publik <b>/paket</b>. Nama, kecepatan, dan harga diisi bebas — tidak mengikuti profil PPPoE. Bila daftar ini kosong, halaman publik sementara memakai Katalog Paket Internet.</p>
    <div class="ops-filters">
      <input id="ppSearch" placeholder="Cari nama paket…" autocomplete="off">
      <select id="ppRegion"><option value="">Semua wilayah</option></select>
    </div>
    <div id="ppList"></div>`;

  const ppSpeed = (x) => {
    const m = Number(x.mbps) || 0, u = Number(x.up) || 0;
    if (!m) return '—';
    return (!u || u === m) ? m + ' Mbps' : m + ' Mbps ↓ / ' + u + ' Mbps ↑';
  };
  function ppRender() {
    const q = PP.q.toLowerCase();
    const list = PP.list.filter((x) => (!PP.region || x.region === PP.region) && (!q || [x.name, x.description].join(' ').toLowerCase().includes(q)));
    const regSel = $('#ppRegion');
    if (regSel) regSel.innerHTML = '<option value="">Semua wilayah</option>' + PP.regions.map((r) => `<option value="${esc(r.name)}" ${PP.region === r.name ? 'selected' : ''}>${esc(r.name)}${r.routers ? '' : ' (belum ada router aktif)'}</option>`).join('');
    const el = $('#ppList');
    if (!list.length) { el.innerHTML = empty('Belum ada paket publik. Klik "Tambah paket" atau "Impor dari katalog".'); return; }
    el.innerHTML = table(['Paket', 'Wilayah', 'Kecepatan', 'Harga', 'Status', 'Aksi'], list.map((x) => `<tr>
      <td data-label="Paket"><b>${esc(x.name)}</b>${x.description ? `<div class="ops-sub">${esc(x.description)}</div>` : ''}</td>
      <td data-label="Wilayah">${esc(x.region)}</td>
      <td data-label="Kecepatan">${esc(ppSpeed(x))}</td>
      <td data-label="Harga">${x.price ? rupiah(x.price) : '<span class="ops-sub">Hubungi admin</span>'}</td>
      <td data-label="Status">${x.active === false ? '<span class="ops-pill">Nonaktif</span>' : '<span class="ops-pill ok">Tampil</span>'}</td>
      <td data-label="Aksi"><div class="ops-actions"><button class="btn-mini" data-pp-edit="${esc(x.id)}">Edit</button><button class="btn-mini" data-pp-del="${esc(x.id)}">Hapus</button></div></td>
    </tr>`));
  }
  async function ppLoad() {
    const d = await j('/api/public-packages');
    if (!d.ok) return setMsg($('#ppMsg'), false, d.error || 'Gagal memuat paket publik.');
    PP.list = d.data || []; PP.regions = d.regions || [];
    setMsg($('#ppMsg'), true, PP.list.length ? '' : 'Belum ada paket publik — halaman /paket sementara memakai Katalog Paket Internet.');
    ppRender();
  }
  function ppForm(row) {
    const o = row || {};
    const regs = PP.regions.map((r) => `<option value="${esc(r.name)}" ${o.region === r.name ? 'selected' : ''}>${esc(r.name)}${r.routers ? '' : ' (belum ada router aktif)'}</option>`).join('');
    const body = `<div class="ops-form">
      <label class="mod-lbl ops-wide">Nama paket<input id="ppName" maxlength="80" value="${esc(o.name || '')}" placeholder="mis. Home 10 Mbps"></label>
      <label class="mod-lbl">Wilayah<select id="ppRegionIn">${regs || '<option value="">- belum ada wilayah -</option>'}</select></label>
      <label class="mod-lbl">Kecepatan unduh (Mbps)<input id="ppMbps" type="number" min="1" step="0.1" inputmode="decimal" value="${o.mbps != null ? esc(o.mbps) : ''}" placeholder="10"></label>
      <label class="mod-lbl">Kecepatan unggah (Mbps)<input id="ppUp" type="number" min="0" step="0.1" inputmode="decimal" value="${o.up ? esc(o.up) : ''}" placeholder="kosong = sama dengan unduh"></label>
      <label class="mod-lbl">Harga (Rp)<input id="ppPrice" type="number" min="0" step="1000" inputmode="numeric" value="${o.price != null ? esc(o.price) : ''}" placeholder="150000"></label>
      <label class="mod-lbl">Urutan tampil<input id="ppOrder" type="number" min="0" step="1" value="${o.order != null ? esc(o.order) : ''}" placeholder="0"></label>
      <label class="mod-lbl ops-wide">Deskripsi (opsional)<textarea id="ppDesc" rows="2" maxlength="240">${esc(o.description || '')}</textarea></label>
      <label class="mod-lbl ops-wide">Profil PPPoE untuk isi otomatis (opsional)<input id="ppProfile" maxlength="64" value="${esc(o.profile || '')}" placeholder="mis. 10Mbps"><p class="ui-hint">Hanya dipakai saat "Buat Pelanggan" dari PSB; tidak memengaruhi tampilan publik.</p></label>
      <label class="mod-lbl ops-wide chk-row">Tampilkan di halaman publik <input type="checkbox" id="ppActive" ${o.active === false ? '' : 'checked'}></label>
    </div><p class="mod-msg" id="ppFormMsg"></p>`;
    modal(row ? 'Edit paket publik' : 'Tambah paket publik', body, [
      { text: 'Batal', onClick: ({ close }) => close() },
      { text: 'Simpan', primary: true, onClick: async ({ close, btn }) => {
        btn.disabled = true;
        try {
          const b = { name: $('#ppName').value, region: $('#ppRegionIn').value, mbps: $('#ppMbps').value, up: $('#ppUp').value, price: $('#ppPrice').value, order: $('#ppOrder').value, description: $('#ppDesc').value, profile: $('#ppProfile').value, active: $('#ppActive').checked };
          const d = row ? await j('/api/public-packages/' + encodeURIComponent(row.id), 'PUT', b) : await j('/api/public-packages', 'POST', b);
          if (!d.ok) return setMsg($('#ppFormMsg'), false, d.error || 'Gagal menyimpan.');
          close(); await ppLoad();
        } finally { btn.disabled = false; }
      } },
    ]);
  }
  async function ppImport() {
    if (!(await pulseConfirm('Paket dengan nama yang sudah ada akan dilewati.', { title: 'Impor paket dari katalog?', okLabel: 'Impor' }))) return;
    setMsg($('#ppMsg'), true, 'Mengimpor…');
    const d = await j('/api/public-packages/import', 'POST', {});
    if (!d.ok) return setMsg($('#ppMsg'), false, d.error || 'Gagal mengimpor.');
    await ppLoad();
    setMsg($('#ppMsg'), true, d.added + ' paket diimpor. Total ' + d.total + ' paket publik.');
  }

  // ============================ INIT ============================
  function init() {
    if (!$('#panel-account') || !$('nav.tabs')) return;

    addTab('psb', 'PSB', psbHtml, psbLoad);
    addTab('tickets', 'Tiket', tkHtml, tkLoad);
    addTab('business', 'Mitra ISP', bzHtml, bzLoad);
    addTab('hotspot', 'Hotspot', hsHtml, hsLoad);
    addTab('public-packages', 'Paket Publik', ppHtml, ppLoad);
    addTab('integrations', 'Integrasi & API', intHtml, intLoad);

    // Konfigurasi MikroTik read-only digabung ke halaman MikroTik (satu menu).
    const cfgMount = $('#mikrotikConfigMount');
    if (cfgMount) {
      cfgMount.innerHTML = cfgHtml;
      const rl = $('#cfgReload'); if (rl) rl.onclick = cfgLoad;
      let cfgLoaded = false;
      const routerTab = $('.tab[data-tab="routers"]');
      if (routerTab) routerTab.addEventListener('click', () => { if (!cfgLoaded) { cfgLoaded = true; cfgLoad(); } });
    }

    // PSB events
    $('#psbAdd').onclick = () => psbForm(null);
    $('#psbReload').onclick = psbLoad;
    $('#psbSearch').oninput = (e) => { P.q = e.target.value; psbRender(); };
    $('#psbStatus').onchange = (e) => { P.status = e.target.value; psbRender(); };
    $('#psbRegion').onchange = (e) => { P.region = e.target.value; psbRender(); };
    $('#panel-psb').addEventListener('click', async (e) => {
      const t = (a) => e.target.closest('[' + a + ']'); let b;
      if ((b = t('data-psb-view'))) return psbDetail(b.dataset.psbView);
      if ((b = t('data-psb-tocust'))) { const o = P.list.find((x) => x.id === b.dataset.psbTocust); return psbToCustomer(o); }
      if ((b = t('data-psb-cust'))) {
        const o = P.list.find((x) => x.id === b.dataset.psbCust); if (!o) return;
        const tb = $('.tab[data-tab="pppoe"]'); if (tb) tb.click();
        setTimeout(() => { const inp = document.getElementById('pcSearch'); if (inp) { inp.value = o.customerUsername || o.name; inp.dispatchEvent(new Event('input', { bubbles: true })); } }, 450);
        return;
      }
      if ((b = t('data-psb-edit'))) { const o = P.list.find((x) => x.id === b.dataset.psbEdit); return o && psbForm(o); }
      if ((b = t('data-psb-del'))) { const o = P.list.find((x) => x.id === b.dataset.psbDel); if (!o || !(await pulseConfirm('Data pemasangan ini akan dihapus dari daftar PSB.', { title: 'Hapus data PSB "' + o.name + '"?', danger: true, okLabel: 'Hapus' }))) return; const d = await j('/api/psb/' + encodeURIComponent(o.id), 'DELETE'); if (!d.ok) return alert(d.error || 'Gagal menghapus.'); await psbLoad(); }
    });

    // Tiket events
    $('#tkAdd').onclick = () => tkForm(null);
    $('#tkReload').onclick = tkLoad;
    $('#tkSearch').oninput = (e) => { T.q = e.target.value; tkRender(); };
    $('#tkStatus').onchange = (e) => { T.status = e.target.value; tkRender(); };
    $('#tkRegion').onchange = (e) => { T.region = e.target.value; tkRender(); };
    $('#panel-tickets').addEventListener('click', async (e) => {
      const t = (a) => e.target.closest('[' + a + ']'); let b;
      if ((b = t('data-tk-view'))) return tkDetail(b.dataset.tkView);
      if ((b = t('data-tk-edit'))) { const o = T.list.find((x) => x.id === b.dataset.tkEdit); return o && tkForm(o); }
      if ((b = t('data-tk-del'))) { const o = T.list.find((x) => x.id === b.dataset.tkDel); if (!o || !(await pulseConfirm('Tiket dan riwayat percakapannya akan dihapus.', { title: 'Hapus tiket "' + o.title + '"?', danger: true, okLabel: 'Hapus' }))) return; const d = await j('/api/tickets/' + encodeURIComponent(o.id), 'DELETE'); if (!d.ok) return alert(d.error || 'Gagal menghapus.'); await tkLoad(); }
    });

    // Mitra ISP events
    $('#bzAddClient').onclick = () => bzForm(null);
    $('#bzAddPop').onclick = () => bzPopForm(null);
    $('#bzReload').onclick = bzLoad;
    $('#bzSearch').oninput = (e) => { B.q = e.target.value; bzRender(); };
    $('#bzPop').onchange = (e) => { B.pop = e.target.value; bzRender(); };
    $('#panel-business').addEventListener('click', async (e) => {
      const t = (a) => e.target.closest('[' + a + ']'); let b;
      if ((b = t('data-bz-pop-edit'))) { const o = B.pops.find((x) => x.id === b.dataset.bzPopEdit); return o && bzPopForm(o); }
      if ((b = t('data-bz-pop-del'))) { const o = B.pops.find((x) => x.id === b.dataset.bzPopDel); if (!o || !(await pulseConfirm('POP ini akan dihapus dari daftar mitra.', { title: 'Hapus POP "' + o.name + '"?', danger: true, okLabel: 'Hapus' }))) return; const d = await j('/api/business/pops/' + encodeURIComponent(o.id), 'DELETE'); if (!d.ok) return alert(d.error || 'Gagal menghapus.'); await bzLoad(); }
      if ((b = t('data-bz-edit'))) { const o = B.clients.find((x) => x.id === b.dataset.bzEdit); return o && bzForm(o); }
      if ((b = t('data-bz-del'))) { const o = B.clients.find((x) => x.id === b.dataset.bzDel); if (!o || !(await pulseConfirm('Data mitra ISP ini akan dihapus.', { title: 'Hapus mitra "' + o.name + '"?', danger: true, okLabel: 'Hapus' }))) return; const d = await j('/api/business/clients/' + encodeURIComponent(o.id), 'DELETE'); if (!d.ok) return alert(d.error || 'Gagal menghapus.'); await bzLoad(); }
      if ((b = t('data-bz-check'))) { b.disabled = true; setMsg($('#bzMsg'), true, 'Mengecek koneksi…'); const d = await j('/api/business/clients/' + encodeURIComponent(b.dataset.bzCheck) + '/check', 'POST'); b.disabled = false; if (!d.ok) return setMsg($('#bzMsg'), false, d.error || 'Gagal cek.'); setMsg($('#bzMsg'), d.online, `${d.router}: ${d.detail}`); await bzLoad(); }
    });

    // Hotspot events
    $('#hsAdd').onclick = hsForm;
    $('#hsProfiles').onclick = hsProfilesModal;
    $('#hsReload').onclick = hsLoad;
    $('#hsSearch').oninput = (e) => { H.q = e.target.value; hsRender(); };
    $('#hsRegion').onchange = (e) => { H.region = e.target.value; hsRender(); };
    $('#hsStatus').onchange = (e) => { H.status = e.target.value; hsRender(); };
    $('#panel-hotspot').addEventListener('click', async (e) => {
      const t = (a) => e.target.closest('[' + a + ']'); let b;
      if ((b = t('data-hs-print'))) return hsPrint(b.dataset.hsPrint);
      if ((b = t('data-hs-sync'))) { b.disabled = true; const d = await j('/api/hotspot/vouchers/' + encodeURIComponent(b.dataset.hsSync) + '/sync', 'POST'); b.disabled = false; if (!d.ok) return alert(d.error || 'Gagal sinkron.'); setMsg($('#hsMsg'), true, 'Voucher ' + d.data.code + ' tersinkron ke ' + d.router + '.'); await hsLoad(); }
      if ((b = t('data-hs-del'))) { if (!(await pulseConfirm('Voucher dihapus dari Pulse. User hotspot di router TIDAK ikut dihapus.', { title: 'Hapus voucher?', danger: true, okLabel: 'Hapus' }))) return; const d = await j('/api/hotspot/vouchers/' + encodeURIComponent(b.dataset.hsDel), 'DELETE'); if (!d.ok) return alert(d.error || 'Gagal menghapus.'); await hsLoad(); }
    });

    // Konfigurasi MikroTik (read-only) sudah dipasang di halaman MikroTik.
    const cfgMountEl = $('#mikrotikConfigMount');
    if (cfgMountEl) cfgMountEl.addEventListener('click', (e) => {
      if (e.target.closest('[data-cfg-open]')) {
        const form = $('#routerFormTitle');
        if (form) form.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });

    // Integrasi
    $('#intReload').onclick = intLoad;

    // Paket Halaman Publik
    $('#ppAdd').onclick = () => ppForm(null);
    $('#ppImport').onclick = ppImport;
    $('#ppReload').onclick = ppLoad;
    $('#ppSearch').oninput = (e) => { PP.q = e.target.value; ppRender(); };
    $('#ppRegion').onchange = (e) => { PP.region = e.target.value; ppRender(); };
    $('#panel-public-packages').addEventListener('click', async (e) => {
      const t = (a) => e.target.closest('[' + a + ']'); let b;
      if ((b = t('data-pp-edit'))) { const o = PP.list.find((x) => x.id === b.dataset.ppEdit); return o && ppForm(o); }
      if ((b = t('data-pp-del'))) { const o = PP.list.find((x) => x.id === b.dataset.ppDel); if (!o || !(await pulseConfirm('Paket ini tidak akan tampil lagi di halaman publik.', { title: 'Hapus paket publik "' + o.name + '"?', danger: true, okLabel: 'Hapus' }))) return; const d = await j('/api/public-packages/' + encodeURIComponent(o.id), 'DELETE'); if (!d.ok) return alert(d.error || 'Gagal menghapus.'); await ppLoad(); }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
