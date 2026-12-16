/* Port Forwarding — aturan nftables VPS. by pulse app */
(function () {
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const toast = (m, t) => { if (window.pulseToast) window.pulseToast(m, t || 'success'); };
  const confirmBox = (m, o) => (window.pulseConfirm ? window.pulseConfirm(m, o) : Promise.resolve(window.confirm(m)));

  const api = async (p, opt) => {
    const r = await fetch(p, Object.assign({ headers: { 'Content-Type': 'application/json' } }, opt || {}));
    let d;
    try { d = await r.json(); } catch (e) { d = { ok: false, error: 'Balasan server tidak valid.' }; }
    if (!r.ok && d.ok !== false) d = { ok: false, error: 'HTTP ' + r.status };
    return d;
  };

  const state = { data: [], nft: null, loaded: false };
  const fmtTime = (iso) => {
    if (!iso) return '';
    try { return new Date(iso).toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch (e) { return iso; }
  };
  const protoLabel = (p) => (p === 'both' ? 'TCP+UDP' : String(p || 'tcp').toUpperCase());

  function summary() {
    const el = $('#pfSummary');
    if (!el) return;
    const total = state.data.length;
    const on = state.data.filter((r) => r.enabled !== false).length;
    const nft = state.nft || {};
    el.innerHTML = `${total} aturan · <b>${on} aktif</b> · ${nft.active
      ? `<span style="color:#047857;font-weight:700;">nftables aktif</span>${nft.appliedAt ? ' · diterapkan ' + esc(fmtTime(nft.appliedAt)) : ''}`
      : '<span style="color:#b45309;font-weight:700;">belum diterapkan</span>'}`;
  }

  function note(msg, bad) {
    const el = $('#pfNote');
    if (!el) return;
    el.hidden = !msg;
    el.textContent = msg || '';
    el.className = 'pf-note' + (bad ? ' pf-note--bad' : '');
  }

  function row(r) {
    const on = r.enabled !== false;
    return `<tr data-pf="${esc(r.id)}">
      <td data-label="Aturan"><div class="pf-name">${esc(r.label)}</div>${r.note ? `<div class="pf-sub">${esc(r.note)}</div>` : ''}</td>
      <td data-label="Publik"><span class="pf-chip">${protoLabel(r.proto)}</span> <b>${esc(r.listenPort)}</b></td>
      <td data-label="Tujuan"><code>${esc(r.destIp)}:${esc(r.destPort)}</code></td>
      <td data-label="Sumber">${r.srcCidr ? `<code>${esc(r.srcCidr)}</code>` : '<span class="muted">Semua</span>'}</td>
      <td data-label="Status"><span class="pf-badge ${on ? 'pf-badge--on' : 'pf-badge--off'}"><i></i>${on ? 'Aktif' : 'Nonaktif'}</span></td>
      <td data-label="Aksi"><div class="acc-actions">
        <button type="button" class="btn-mini" data-pf-edit="${esc(r.id)}">Edit</button>
        <button type="button" class="btn-mini" data-pf-toggle="${esc(r.id)}">${on ? 'Nonaktifkan' : 'Aktifkan'}</button>
        <button type="button" class="btn-mini" style="color:var(--danger);" data-pf-del="${esc(r.id)}">Hapus</button>
      </div></td>
    </tr>`;
  }

  function render() {
    const tbody = $('#pfTableBody');
    if (!tbody) return;
    summary();
    if (!state.data.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="muted">Belum ada aturan. Tekan “+ Tambah Aturan” untuk membuka port.</td></tr>';
      return;
    }
    tbody.innerHTML = state.data.map(row).join('');
  }

  async function load(silent) {
    const tbody = $('#pfTableBody');
    if (tbody && !silent) tbody.innerHTML = '<tr><td colspan="6" class="muted">Memuat…</td></tr>';
    try {
      const d = await api('/api/portforwards');
      if (!d.ok) {
        note(d.error || 'Gagal memuat aturan port forwarding.', true);
        if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="muted">${esc(d.error || 'Gagal memuat aturan.')}</td></tr>`;
        return;
      }
      note('');
      state.data = d.data || [];
      state.nft = d.nft || null;
      state.loaded = true;
      render();
    } catch (e) {
      note('Tidak bisa menghubungi server.', true);
    }
  }

  function modal(rule) {
    const edit = !!rule;
    const r = rule || { proto: 'tcp', enabled: true };
    const ov = document.createElement('div');
    ov.className = 'mod-overlay';
    ov.style.zIndex = '4100';
    ov.innerHTML = `<div class="mod-dialog" role="dialog" aria-modal="true">
      <header><h3>${edit ? 'Edit Aturan — ' + esc(r.label) : 'Tambah Port Forwarding'}</h3><button class="mod-x" type="button" aria-label="Tutup">×</button></header>
      <div class="mod-body">
        <div class="mod-grid">
          <label class="mod-lbl">Nama aturan<input id="pfLabel" value="${esc(r.label || '')}" placeholder="CCTV Kantor" autocomplete="off"/></label>
          <label class="mod-lbl">Protokol<select id="pfProto">
            <option value="tcp"${r.proto === 'tcp' ? ' selected' : ''}>TCP</option>
            <option value="udp"${r.proto === 'udp' ? ' selected' : ''}>UDP</option>
            <option value="both"${r.proto === 'both' ? ' selected' : ''}>TCP + UDP</option>
          </select></label>
          <label class="mod-lbl">Port publik<input id="pfListen" type="number" min="1" max="65535" value="${esc(r.listenPort || '')}" placeholder="18080"/></label>
          <label class="mod-lbl">IP tujuan<input id="pfDestIp" value="${esc(r.destIp || '')}" placeholder="10.91.0.2" autocomplete="off"/></label>
          <label class="mod-lbl">Port tujuan<input id="pfDestPort" type="number" min="1" max="65535" value="${esc(r.destPort || '')}" placeholder="80"/></label>
          <label class="mod-lbl">Batasi sumber (opsional)<input id="pfSrc" value="${esc(r.srcCidr || '')}" placeholder="103.10.20.0/24" autocomplete="off"/></label>
          <label class="checkbox-field" style="align-self:end"><input type="checkbox" id="pfEnabled" ${r.enabled === false ? '' : 'checked'}/><span>Aktif</span></label>
          <label class="mod-lbl full">Catatan (opsional)<input id="pfNoteTxt" value="${esc(r.note || '')}" placeholder="Keterangan singkat" autocomplete="off"/></label>
        </div>
        <p class="mod-note">Port publik dibuka di VPS. IP tujuan harus IP privat/tunnel (10.x, 172.16–31.x, 192.168.x, 100.64–127.x). Batasi sumber bila layanan tidak untuk publik.</p>
        <p class="mod-msg" id="pfMsg"></p>
      </div>
      <footer><button type="button" class="btn-collapse" id="pfCancel" style="flex:0 0 auto;width:auto;padding:10px 18px">Batal</button><button type="button" class="btn-login" id="pfSave" style="flex:0 0 auto;width:auto;padding:10px 18px">${edit ? 'Simpan Perubahan' : 'Tambah Aturan'}</button></footer>
    </div>`;
    document.body.appendChild(ov);
    const q = (s) => ov.querySelector(s);
    const close = () => { if (window.PulseUI) window.PulseUI.closeMenu(); ov.remove(); };
    q('.mod-x').onclick = close;
    q('#pfCancel').onclick = close;
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    q('#pfSave').onclick = async () => {
      const msg = q('#pfMsg');
      msg.className = 'mod-msg err';
      msg.textContent = '';
      const body = {
        label: q('#pfLabel').value.trim(),
        proto: q('#pfProto').value,
        listenPort: q('#pfListen').value,
        destIp: q('#pfDestIp').value.trim(),
        destPort: q('#pfDestPort').value,
        srcCidr: q('#pfSrc').value.trim(),
        note: q('#pfNoteTxt').value.trim(),
        enabled: q('#pfEnabled').checked,
      };
      if (!body.label) { msg.textContent = 'Nama aturan wajib diisi.'; return; }
      const btn = q('#pfSave');
      btn.disabled = true;
      btn.textContent = 'Menyimpan…';
      try {
        const d = await api(edit ? '/api/portforwards/' + encodeURIComponent(r.id) : '/api/portforwards', { method: edit ? 'PUT' : 'POST', body: JSON.stringify(body) });
        if (!d.ok) {
          msg.textContent = d.error || 'Gagal menyimpan aturan.';
          btn.disabled = false;
          btn.textContent = edit ? 'Simpan Perubahan' : 'Tambah Aturan';
          return;
        }
        close();
        await load(true);
        toast(edit ? 'Aturan diperbarui dan diterapkan.' : 'Aturan ditambahkan dan diterapkan.');
      } catch (e) {
        msg.textContent = 'Tidak bisa menghubungi server.';
        btn.disabled = false;
        btn.textContent = edit ? 'Simpan Perubahan' : 'Tambah Aturan';
      }
    };
    q('#pfLabel').focus();
  }

  async function toggle(id) {
    const r = state.data.find((x) => x.id === id);
    if (!r) return;
    const on = r.enabled === false;
    if (!on && !(await confirmBox(`Aturan "${r.label}" akan dinonaktifkan dan port ${r.listenPort} ditutup.`, { title: 'Nonaktifkan aturan?', danger: true, okLabel: 'Nonaktifkan' }))) return;
    const d = await api('/api/portforwards/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify({ enabled: on }) });
    if (!d.ok) return toast(d.error || 'Gagal mengubah aturan.', 'error');
    await load(true);
    toast(on ? 'Aturan diaktifkan.' : 'Aturan dinonaktifkan.');
  }

  async function remove(id) {
    const r = state.data.find((x) => x.id === id);
    if (!r) return;
    if (!(await confirmBox(`Aturan "${r.label}" (port ${r.listenPort}) akan dihapus permanen dan port ditutup.`, { title: 'Hapus aturan?', danger: true, okLabel: 'Hapus' }))) return;
    const d = await api('/api/portforwards/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!d.ok) return toast(d.error || 'Gagal menghapus aturan.', 'error');
    await load(true);
    toast('Aturan dihapus.');
  }

  function bind() {
    const panel = $('#panel-portforward');
    if (!panel) return;
    panel.addEventListener('click', (e) => {
      const edit = e.target.closest('[data-pf-edit]');
      if (edit) {
        const r = state.data.find((x) => x.id === edit.dataset.pfEdit);
        if (r) modal(r);
        return;
      }
      const tg = e.target.closest('[data-pf-toggle]');
      if (tg) { toggle(tg.dataset.pfToggle); return; }
      const del = e.target.closest('[data-pf-del]');
      if (del) { remove(del.dataset.pfDel); }
    });
    const add = $('#pfAddBtn');
    if (add) add.addEventListener('click', () => modal(null));
    const refresh = $('#pfRefreshBtn');
    if (refresh) refresh.addEventListener('click', () => load(false));
    const applyBtn = $('#pfApplyBtn');
    if (applyBtn) applyBtn.addEventListener('click', async () => {
      applyBtn.disabled = true;
      const old = applyBtn.textContent;
      applyBtn.textContent = 'Menerapkan…';
      try {
        const d = await api('/api/portforwards/apply', { method: 'POST' });
        if (!d.ok) toast(d.error || 'Gagal menerapkan aturan.', 'error');
        else { await load(true); toast('Aturan diterapkan ke nftables.'); }
      } finally {
        applyBtn.disabled = false;
        applyBtn.textContent = old;
      }
    });
    document.querySelector('.tab[data-tab="portforward"]').addEventListener('click', () => {
      if (!state.loaded) load(false);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
