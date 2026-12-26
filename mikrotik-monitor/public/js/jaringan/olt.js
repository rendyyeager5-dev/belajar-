/* Menu Monitoring OLT (read-only): Web Hioso, SNMP, SSH.
   Berdiri sendiri; memakai endpoint /api/olt. */
(function () {
  const ic = (n, sz) => (window.PulseUI ? window.PulseUI.icon(n, sz) : '');
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => (n == null || n === '' ? '—' : Number(n).toLocaleString('id-ID'));

  async function j(url, method, body) {
    const opt = { method: method || 'GET', credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined };
    const ac = new AbortController();
    const tm = setTimeout(() => ac.abort(), 65000);
    try {
      let r;
      try { r = await fetch(url, { ...opt, signal: ac.signal }); } finally { clearTimeout(tm); }
      let d = null;
      try { d = await r.json(); } catch (e) { d = null; }
      if (d == null) return { ok: false, error: 'Server membalas tidak valid (HTTP ' + r.status + ').' };
      return d;
    } catch (e) {
      if (e && e.name === 'AbortError') return { ok: false, error: 'OLT terlalu lama merespons (lebih dari 65 detik).' };
      return { ok: false, error: 'Tidak bisa menghubungi server aplikasi.' };
    }
  }

  const MODES = { auto: 'Otomatis', web: 'Web (Hioso)', snmp: 'SNMP', ssh: 'SSH' };
  const timeAgo = (iso) => {
    if (!iso) return 'belum pernah';
    const t = new Date(iso).getTime();
    if (!isFinite(t)) return '—';
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return s + ' dtk lalu';
    if (s < 3600) return Math.round(s / 60) + ' mnt lalu';
    if (s < 86400) return Math.round(s / 3600) + ' jam lalu';
    return Math.round(s / 86400) + ' hari lalu';
  };
  const dt = (iso) => { if (!iso) return '—'; const d = new Date(iso); return isFinite(d.getTime()) ? d.toLocaleString('id-ID') : '—'; };

  function modal(title, bodyHtml, buttons) {
    const ov = document.createElement('div');
    ov.className = 'mod-overlay';
    ov.innerHTML = `<div class="mod-dialog olt-dialog" role="dialog" aria-modal="true"><header><h3>${esc(title)}</h3><button class="mod-x" aria-label="Tutup">×</button></header><div class="mod-body">${bodyHtml}</div><footer></footer></div>`;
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
  const setMsg = (el, ok, t) => { if (el) { el.className = 'mod-msg ' + (ok ? 'ok' : 'err'); el.textContent = t || ''; } };

  const O = { list: [], regions: [], loading: false };

  function modeBadges(o) {
    const b = [];
    if (o.web && (o.web.enabled || o.web.url)) b.push('Web');
    if (o.snmp && (o.snmp.enabled || o.snmp.host)) b.push('SNMP');
    if (o.ssh && (o.ssh.enabled || o.ssh.host)) b.push('SSH');
    return b.length ? b.join(' · ') : 'belum ada sumber';
  }

  function statusBadge(st) {
    if (!st) return '<span class="olt-badge">Belum dipoll</span>';
    if (st.ok) return '<span class="olt-badge ok">Terhubung</span>';
    return '<span class="olt-badge err">Gagal</span>';
  }

  function cardHtml(o) {
    const st = o.status || null;
    const sm = (st && st.summary) || {};
    const sys = (st && st.system) || {};
    const title = sys.name || o.name;
    const model = [o.brand || sys.vendor, o.model || sys.model].filter(Boolean).join(' ');
    const detail = [];
    if (o.region) detail.push(esc(o.region));
    if (model) detail.push(esc(model));
    if (sys.ip) detail.push(esc(sys.ip));
    let name = o.name;
    if (sys.name && sys.name !== o.name) name = o.name + ' · ' + sys.name;
    const nums = [
      ['ONU', sm.onuTotal, ''],
      ['Online', sm.onuOnline, 'ok'],
      ['Offline', sm.onuOffline, sm.onuOffline > 0 ? 'warn' : ''],
      ['RX lemah', sm.rxBad, sm.rxBad > 0 ? 'bad' : ''],
    ].map((x) => `<div class="olt-num"><small>${x[0]}</small><b class="${x[2]}">${fmt(x[1])}</b></div>`).join('');
    const uptime = sys.uptime ? `<div class="olt-line">Uptime: <b>${esc(sys.uptime)}</b></div>` : '';
    const err = st && !st.ok && st.error ? `<div class="olt-err" title="${esc(st.error)}">${esc(st.error.slice(0, 160))}${st.error.length > 160 ? '…' : ''}</div>` : '';
    return `<div class="olt-card" data-id="${esc(o.id)}">
      <div class="olt-head">
        <div class="olt-title"><b>${esc(o.name)}</b><span>${detail.join(' · ') || '—'}</span></div>
        ${statusBadge(st)}
      </div>
      <div class="olt-tags"><span class="olt-tag">${esc(MODES[o.mode] || o.mode || 'Otomatis')}</span><span class="olt-tag">${esc(modeBadges(o))}</span>${st && st.modeUsed ? `<span class="olt-tag ok">via ${esc(String(st.modeUsed).toUpperCase())}</span>` : ''}</div>
      <div class="olt-nums">${nums}</div>
      <div class="olt-line">${st ? (st.ts ? 'Poll: ' + esc(timeAgo(st.ts)) + (st.ms ? ' · ' + fmt(st.ms) + ' ms' : '') : '') : 'Belum ada data.'}</div>
      ${uptime}
      ${err}
      <div class="olt-actions">
        <button class="btn-mini" data-olt-detail="${esc(o.id)}">Detail</button>
        <button class="btn-mini" data-olt-poll="${esc(o.id)}">Poll</button>
        <button class="btn-mini" data-olt-edit="${esc(o.id)}">Edit</button>
        <button class="btn-mini" data-olt-del="${esc(o.id)}">Hapus</button>
      </div>
    </div>`;
  }

  function render() {
    const list = $('#oltList');
    if (!list) return;
    const stats = { total: O.list.length, online: 0, offline: 0, onu: 0 };
    O.list.forEach((o) => {
      const st = o.status;
      if (st && st.ok) stats.online++; else stats.offline++;
      if (st && st.summary && st.summary.onuOnline != null) stats.onu += Number(st.summary.onuOnline) || 0;
    });
    $('#oltStats').innerHTML = [
      ['OLT', stats.total, ''], ['Terhubung', stats.online, 'ok'], ['Gagal', stats.offline, stats.offline ? 'bad' : ''], ['ONU online', stats.onu, 'ok'],
    ].map((x) => `<div class="pk-stat olt-${x[2]}"><div><small>${x[0]}</small><b>${fmt(x[1])}</b></div></div>`).join('');
    list.innerHTML = O.list.length ? `<div class="olt-grid">${O.list.map(cardHtml).join('')}</div>` : '<div class="olt-empty">Belum ada OLT. Klik <b>Tambah OLT</b> untuk memasukkan perangkat.</div>';
  }

  async function load() {
    if (O.loading) return;
    O.loading = true;
    try {
      const d = await j('/api/olt');
      if (!d.ok) { setMsg($('#oltMsg'), false, d.error || 'Gagal memuat data OLT.'); return; }
      O.list = d.data || [];
      O.regions = d.regions || [];
      setMsg($('#oltMsg'), true, O.list.length ? '' : 'Belum ada OLT terdaftar.');
      render();
    } finally { O.loading = false; }
  }

  function sourceSection(kind, o, fields) {
    const on = !!(o && o[kind] && o[kind].enabled);
    return `<fieldset class="olt-src" data-src="${kind}">
      <legend><label><input type="checkbox" id="olt${kind}On" ${on ? 'checked' : ''}> ${kind === 'web' ? 'Web management' : kind.toUpperCase()}</label></legend>
      <div class="olt-form">${fields}</div>
    </fieldset>`;
  }

  function formModal(olt) {
    const o = olt || {};
    const web = o.web || {}; const snmp = o.snmp || {}; const ssh = o.ssh || {};
    const regionOpts = ['<option value="">- pilih wilayah -</option>'].concat(O.regions.map((r) => `<option value="${esc(r)}" ${normEq(o.region, r) ? 'selected' : ''}>${esc(r)}</option>`)).join('');
    const body = `<p class="mod-note">Isi data OLT. Kredensial disimpan di server dan tidak ditampilkan lagi. Mode <b>Otomatis</b> mencoba Web → SNMP → SSH.</p>
      <div class="olt-form">
        <label class="mod-lbl">Nama OLT<input id="oltName" maxlength="120" placeholder="OLT KALIGAWE" value="${esc(o.name || '')}"></label>
        <label class="mod-lbl">Wilayah<select id="oltRegion">${regionOpts}</select></label>
        <label class="mod-lbl">Merek<input id="oltBrand" maxlength="60" placeholder="Hioso" value="${esc(o.brand || '')}"></label>
        <label class="mod-lbl">Model<input id="oltModel" maxlength="80" placeholder="HA7302CSM" value="${esc(o.model || '')}"></label>
        <label class="mod-lbl">Mode utama<select id="oltMode">${Object.entries(MODES).map(([k, v]) => `<option value="${k}" ${(o.mode || 'auto') === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      </div>
      ${sourceSection('web', o, `
        <label class="mod-lbl olt-wide">URL web<input id="oltwebUrl" placeholder="http://host:9881" value="${esc(web.url || '')}"></label>
        <label class="mod-lbl">User<input id="oltwebUser" autocomplete="username" value="${esc(web.user || '')}"></label>
        <label class="mod-lbl">Sandi<input id="oltwebPass" type="password" autocomplete="new-password" placeholder="${web.hasPassword ? '•••••• tersimpan (kosongkan = tetap)' : 'sandi web'}"></label>`)}
      ${sourceSection('snmp', o, `
        <label class="mod-lbl">Host / IP<input id="oltsnmpHost" placeholder="s6.billingradius.id" value="${esc(snmp.host || '')}"></label>
        <label class="mod-lbl">Port UDP<input id="oltsnmpPort" type="number" min="1" max="65535" value="${esc(snmp.port || 161)}"></label>
        <label class="mod-lbl">Community<input id="oltsnmpCommunity" placeholder="${snmp.hasCommunity ? '•••••• tersimpan (kosongkan = tetap)' : 'read-only, mis. SNMPREAD'}"></label>
        <label class="mod-lbl">Versi<select id="oltsnmpVersion"><option value="2c" ${(snmp.version || '2c') === '2c' ? 'selected' : ''}>v2c</option><option value="3" ${snmp.version === '3' ? 'selected' : ''}>v3 (belum didukung)</option></select></label>`)}
      ${sourceSection('ssh', o, `
        <label class="mod-lbl">Host / IP<input id="oltsshHost" placeholder="host atau IP" value="${esc(ssh.host || '')}"></label>
        <label class="mod-lbl">Port TCP<input id="oltsshPort" type="number" min="1" max="65535" value="${esc(ssh.port || 22)}"></label>
        <label class="mod-lbl">User<input id="oltsshUser" autocomplete="username" value="${esc(ssh.user || '')}"></label>
        <label class="mod-lbl">Sandi<input id="oltsshPass" type="password" autocomplete="new-password" placeholder="${ssh.hasPassword ? '•••••• tersimpan (kosongkan = tetap)' : 'sandi SSH'}"></label>
        <label class="mod-lbl olt-wide">Perintah baca<input id="oltsshCommand" maxlength="300" placeholder="show onu all" value="${esc(ssh.command || 'show onu all')}"></label>`)}
      <p class="mod-msg" id="oltTestMsg"></p>`;

    const m = modal(olt ? 'Edit OLT' : 'Tambah OLT', body, [
      {
        text: 'Tes Koneksi',
        onClick: async ({ btn }) => {
          const msg = $('#oltTestMsg', m.ov);
          setMsg(msg, true, 'Menghubungi OLT…');
          btn.disabled = true;
          try {
            const d = await j('/api/olt/test', 'POST', collect());
            if (!d.ok) setMsg(msg, false, d.error || 'Gagal menguji.');
            else if (d.reachable) {
              const st = d.status || {}; const sm = st.summary || {}; const sys = st.system || {};
              setMsg(msg, true, `Terhubung via ${String(st.modeUsed || '').toUpperCase()} (${fmt(st.ms)} ms). ${sys.name ? sys.name + ' · ' : ''}ONU ${fmt(sm.onuOnline)}/${fmt(sm.onuTotal)} online, port up ${fmt(sm.portUp)}/${fmt(sm.portTotal)}.`);
            } else setMsg(msg, false, d.error || 'Tidak bisa terhubung.');
          } finally { btn.disabled = false; }
        },
      },
      { text: 'Batal', onClick: ({ close }) => close() },
      {
        text: 'Simpan', primary: true,
        onClick: async ({ close, btn }) => {
          const msg = $('#oltTestMsg', m.ov);
          btn.disabled = true;
          try {
            const d = await j('/api/olt', 'POST', collect());
            if (!d.ok) { setMsg(msg, false, d.error || 'Gagal menyimpan.'); return; }
            close();
            await load();
            setMsg($('#oltMsg'), true, 'OLT disimpan. Mengambil data pertama…');
            const r = await j('/api/olt/' + encodeURIComponent(d.data.id) + '/poll', 'POST');
            if (r.ok) { setMsg($('#oltMsg'), true, r.data.status && r.data.status.ok ? 'Data OLT diperbarui.' : (r.data.status && r.data.status.error) || ''); await load(); }
          } finally { btn.disabled = false; }
        },
      },
    ]);

    const sync = () => {
      $$('.olt-src', m.ov).forEach((fs) => {
        const cb = $('input[type=checkbox]', fs);
        fs.classList.toggle('off', !cb.checked);
      });
    };
    $$('.olt-src input[type=checkbox]', m.ov).forEach((cb) => cb.addEventListener('change', sync));
    sync();

    function val(id) { const el = $('#' + id, m.ov); return el ? el.value : ''; }
    function chk(id) { const el = $('#' + id, m.ov); return !!(el && el.checked); }
    function collect() {
      return {
        id: o.id || undefined,
        name: val('oltName'), region: val('oltRegion'), brand: val('oltBrand'), model: val('oltModel'), mode: val('oltMode'),
        web: { enabled: chk('oltwebOn'), url: val('oltwebUrl'), user: val('oltwebUser'), password: val('oltwebPass') },
        snmp: { enabled: chk('oltsnmpOn'), host: val('oltsnmpHost'), port: val('oltsnmpPort'), community: val('oltsnmpCommunity'), version: val('oltsnmpVersion') },
        ssh: { enabled: chk('oltsshOn'), host: val('oltsshHost'), port: val('oltsshPort'), user: val('oltsshUser'), password: val('oltsshPass'), command: val('oltsshCommand') },
      };
    }
    return m;
  }

  function statusBanner(st) {
    if (!st) return '<p class="mod-msg">Belum ada data. Klik <b>Poll</b>.</p>';
    if (st.ok) return `<p class="mod-msg ok">Terhubung via ${esc(String(st.modeUsed || '').toUpperCase())} · ${esc(dt(st.ts))} · ${fmt(st.ms)} ms</p>`;
    return `<p class="mod-msg err">${esc(st.error || 'Gagal mengambil data.')}</p>`;
  }

  function detailModal(id) {
    const o = O.list.find((x) => x.id === id);
    if (!o) return;
    // Data lengkap (termasuk daftar ONU) diambil dari endpoint detail; fallback ke cache daftar.
    const run = async (forcePoll) => {
      let st = null;
      if (forcePoll) {
        const r = await j('/api/olt/' + encodeURIComponent(id) + '/poll', 'POST');
        st = r.ok ? r.data.status : null;
      } else {
        const r = await j('/api/olt/' + encodeURIComponent(id));
        st = r.ok ? r.data.status : null;
      }
      if (!st) st = o.status;
      renderDetail(st);
      await load();
    };

    const m = modal('Detail OLT — ' + o.name, '<div id="oltDetailBody"><p class="mod-msg">Memuat data OLT…</p></div>', [
      { text: 'Poll Ulang', onClick: async ({ btn }) => { btn.disabled = true; await run(true); btn.disabled = false; } },
      { text: 'Tutup', onClick: ({ close }) => close() },
    ]);
    const renderDetail = (st) => {
      const sys = (st && st.system) || {};
      const sm = (st && st.summary) || {};
      const ports = (st && st.ports) || [];
      const onus = (st && st.onus) || [];
      const sysRows = [
        ['Nama', sys.name], ['Merek/Model', [sys.vendor, sys.model].filter(Boolean).join(' ')],
        ['Lokasi', sys.location], ['Firmware', sys.firmware], ['Serial', sys.serial], ['MAC', sys.mac], ['IP', sys.ip],
        ['Uptime', sys.uptime], ['CPU', sys.cpu != null ? sys.cpu + ' %' : ''], ['RAM', sys.mem != null ? sys.mem + ' %' : ''],
      ].filter((x) => x[1] !== '' && x[1] != null).map((x) => `<div><small>${esc(x[0])}</small><b>${esc(x[1])}</b></div>`).join('');
      const stats = [
        ['ONU total', sm.onuTotal], ['Online', sm.onuOnline], ['Offline', sm.onuOffline], ['RX lemah', sm.rxBad], ['PON', sm.ponTotal], ['Port up', sm.portTotal != null ? (sm.portUp + '/' + sm.portTotal) : null],
      ].map((x) => `<div class="olt-num"><small>${x[0]}</small><b>${fmt(x[1])}</b></div>`).join('');
      const portsHtml = ports.length ? `<h4 class="olt-h4">Port / Uplink</h4><div class="table-wrap"><table class="table-stack"><thead><tr><th>Port</th><th>Status</th><th>Speed</th><th>Duplex</th></tr></thead><tbody>${
        ports.map((p) => `<tr><td data-label="Port"><b>${esc(p.name || p.id)}</b>${p.type ? ' · ' + esc(p.type) : ''}</td><td data-label="Status">${p.up ? '<span class="olt-pill ok">Up</span>' : `<span class="olt-pill">${esc(p.link || 'Down')}</span>`}</td><td data-label="Speed">${esc(p.speed || '—')}</td><td data-label="Duplex">${esc(p.duplex || '—')}</td></tr>`).join('')
      }</tbody></table></div>` : '';
      const onuHtml = onus.length ? `<h4 class="olt-h4">Daftar ONU <span class="muted">(${onus.length})</span></h4>
        <input class="olt-search" id="oltOnuSearch" placeholder="Cari nama / MAC / ID ONU…">
        <div class="table-wrap olt-onu-wrap"><table class="table-stack" id="oltOnuTable"><thead><tr><th>ID</th><th>Nama</th><th>MAC</th><th>Status</th><th>RX</th><th>TX</th><th>Suhu</th><th>Offline</th><th>Terakhir online</th></tr></thead><tbody>${
          onus.map((u) => `<tr data-q="${esc((u.name + ' ' + u.mac + ' ' + u.id).toLowerCase())}"><td data-label="ID">${esc(u.id)}</td><td data-label="Nama"><b>${esc(u.name)}</b></td><td data-label="MAC">${esc(u.mac)}</td><td data-label="Status">${u.online ? '<span class="olt-pill ok">Up</span>' : '<span class="olt-pill bad">Down</span>'}</td><td data-label="RX"><span class="${u.rxLevel === 'bad' ? 'olt-rx bad' : u.rxLevel === 'warn' ? 'olt-rx warn' : 'olt-rx'}">${u.rxPower != null ? esc(u.rxPower) + ' dBm' : '—'}</span></td><td data-label="TX">${u.txPower != null ? esc(u.txPower) + ' dBm' : '—'}</td><td data-label="Suhu">${u.temperature != null ? esc(u.temperature) + ' °C' : '—'}</td><td data-label="Offline">${fmt(u.offlineCount)}</td><td data-label="Terakhir online">${esc(u.registerTime || '—')}</td></tr>`).join('')
        }</tbody></table></div>` : '';
      const extra = (st && st.extra) || {};
      const sshHtml = extra.sshOutput ? `<h4 class="olt-h4">Output SSH</h4><pre class="olt-pre">${esc(extra.sshOutput)}</pre>` : '';
      $('#oltDetailBody', m.ov).innerHTML = `${statusBanner(st)}
        <div class="olt-nums olt-nums--wide">${stats}</div>
        ${sysRows ? `<h4 class="olt-h4">Informasi perangkat</h4><div class="olt-sys">${sysRows}</div>` : ''}
        ${portsHtml}${onuHtml}${sshHtml}`;
      const s = $('#oltOnuSearch', m.ov);
      if (s) s.addEventListener('input', () => {
        const q = s.value.trim().toLowerCase();
        $$('#oltOnuTable tbody tr', m.ov).forEach((tr) => { tr.hidden = !!q && !(tr.dataset.q || '').includes(q); });
      });
    };
    renderDetail(o.status);
    run(false);
  }

  const normEq = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

  function addTab(id, label, html, onShow) {
    const nav = $('nav.tabs');
    const b = document.createElement('button');
    b.className = 'tab'; b.dataset.tab = id; b.textContent = label; b.setAttribute('data-admin-only', '');
    nav.appendChild(b);
    const p = document.createElement('section');
    p.className = 'panel'; p.id = 'panel-' + id; p.setAttribute('data-admin-only', '');
    p.innerHTML = html;
    $('#panel-account').parentNode.appendChild(p);
    b.addEventListener('click', () => {
      if (typeof window.pulseActivateTab === 'function') window.pulseActivateTab(b);
      else {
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

  function init() {
    if (!$('#panel-account') || !$('nav.tabs')) return;
    addTab('olt', 'OLT', `
      <div class="card-head loose"><h2>Monitoring OLT</h2><span class="muted">Read-only · Web Hioso · SNMP · SSH</span></div>
      <div class="olt-top">
        <button type="button" class="pk-add" id="oltAdd">${ic('plus', 18)}Tambah OLT</button>
        <button type="button" class="btn-collapse" id="oltPollAll">Poll Semua</button>
        <button type="button" class="btn-collapse" id="oltReload">Muat Ulang</button>
        <span class="muted" id="oltMsg"></span>
      </div>
      <div class="pk-stats" id="oltStats"></div>
      <div id="oltList"></div>`, () => load());

    $('#oltAdd').onclick = () => formModal(null);
    $('#oltReload').onclick = () => load();
    $('#oltPollAll').onclick = async (e) => {
      const btn = e.currentTarget; btn.disabled = true;
      try {
        const list = O.list.slice();
        setMsg($('#oltMsg'), true, 'Polling ' + list.length + ' OLT…');
        let done = 0;
        for (const o of list) {
          await j('/api/olt/' + encodeURIComponent(o.id) + '/poll', 'POST');
          done++;
          setMsg($('#oltMsg'), true, 'Memproses ' + done + '/' + list.length + '…');
        }
        await load();
        setMsg($('#oltMsg'), true, 'Selesai.');
      } finally { btn.disabled = false; }
    };

    $('#panel-olt').addEventListener('click', async (e) => {
      const t = (a) => e.target.closest('[' + a + ']');
      let b;
      if ((b = t('data-olt-detail'))) return detailModal(b.dataset.oltDetail);
      if ((b = t('data-olt-edit'))) { const o = O.list.find((x) => x.id === b.dataset.oltEdit); return o && formModal(o); }
      if ((b = t('data-olt-poll'))) {
        b.disabled = true;
        const d = await j('/api/olt/' + encodeURIComponent(b.dataset.oltPoll) + '/poll', 'POST');
        b.disabled = false;
        if (!d.ok) alert(d.error || 'Gagal polling.');
        else if (d.data && d.data.status && !d.data.status.ok) alert(d.data.status.error || 'OLT tidak merespons.');
        return load();
      }
      if ((b = t('data-olt-del'))) {
        const o = O.list.find((x) => x.id === b.dataset.oltDel);
        if (!o || !(await pulseConfirm('OLT "' + o.name + '" akan dihapus dari daftar Pulse. Data di perangkat tidak berubah.', { title: 'Hapus OLT?', danger: true, okLabel: 'Hapus' }))) return;
        const d = await j('/api/olt/' + encodeURIComponent(o.id), 'DELETE');
        if (!d.ok) return alert(d.error || 'Gagal menghapus.');
        await load();
      }
    });

    setInterval(() => {
      const p = $('#panel-olt');
      if (p && p.classList.contains('active') && !document.hidden && !$('.mod-overlay')) load();
    }, 60000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
