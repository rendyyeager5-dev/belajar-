/* ============================================================================
   Pulse UI - Riwayat Metrik & Laporan Harian
   Additive: hanya membaca API baru dan menggambar canvas. Tidak mengubah app.js.
   ========================================================================== */
(function () {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const el = {
    type: $('#histType'),
    key: $('#histKey'),
    range: $('#histRange'),
    canvas: $('#histChart'),
    msg: $('#histMsg'),
    reload: $('#histReload'),
    maintStatus: $('#maintStatus'),
    reportPreview: $('#reportPreview'),
    reportMsg: $('#reportMsg'),
    reportPreviewBtn: $('#reportPreviewBtn'),
    reportSendBtn: $('#reportSendBtn'),
  };

  if (!el.type || !el.canvas) return; // halaman ini tidak punya panel riwayat

  let current = { type: 'ont', key: '', unit: '', threshold: null, label: '' };
  let lastPoints = [];
  let resizeTimer = null;

  async function api(url, opts) {
    const res = await fetch(url, Object.assign({ credentials: 'same-origin' }, opts || {}));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function fmtValue(v, unit) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return '-';
    const n = Number(v);
    const text = Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1);
    return text + (unit || '');
  }

  function fmtTime(ts, spanHours) {
    const d = new Date(ts);
    if (spanHours > 48) return d.toLocaleDateString('id-ID', { day: '2-digit', month: '2-digit' });
    return d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
  }

  function setMsg(text, isError) {
    if (!el.msg) return;
    el.msg.textContent = text || '';
    el.msg.style.color = isError ? 'var(--danger, #dc2626)' : '';
  }

  async function loadSeries() {
    const type = el.type.value;
    setMsg('Memuat daftar…');
    el.key.innerHTML = '';
    try {
      const data = await api('/api/history?type=' + encodeURIComponent(type));
      const series = data.series || [];
      if (!series.length) {
        current = { type, key: '', unit: '', threshold: null, label: '' };
        drawChart([], '', null);
        setMsg('Belum ada data untuk jenis ini. Data muncul setelah monitor berjalan beberapa menit.');
        return;
      }
      for (const s of series) {
        const opt = document.createElement('option');
        opt.value = s.key;
        const meta = [s.label || s.key];
        if (s.region) meta.push('[' + s.region + ']');
        if (s.points) meta.push('(' + s.points + ' titik)');
        opt.textContent = meta.join(' ');
        el.key.appendChild(opt);
      }
      el.key.value = series[0].key;
      await loadPoints();
    } catch (e) {
      setMsg('Gagal memuat riwayat: ' + e.message, true);
    }
  }

  async function loadPoints() {
    const type = el.type.value;
    const key = el.key.value;
    if (!key) return;
    const hours = el.range.value || '24';
    setMsg('Memuat data…');
    try {
      const data = await api('/api/history?type=' + encodeURIComponent(type) +
        '&key=' + encodeURIComponent(key) + '&hours=' + encodeURIComponent(hours));
      current = {
        type,
        key,
        unit: data.unit || '',
        threshold: (data.threshold === undefined ? null : data.threshold),
        label: data.label || key,
      };
      lastPoints = data.points || [];
      drawChart(lastPoints, current.unit, current.threshold, Number(hours));
      if (!lastPoints.length) {
        setMsg('Belum ada titik data pada rentang ini.');
      } else {
        const first = lastPoints[0][1];
        const last = lastPoints[lastPoints.length - 1][1];
        setMsg(lastPoints.length + ' titik • terakhir ' + fmtValue(last, current.unit) +
          ' • awal ' + fmtValue(first, current.unit));
      }
    } catch (e) {
      setMsg('Gagal memuat data: ' + e.message, true);
    }
  }

  function drawChart(points, unit, threshold, spanHours) {
    const c = el.canvas;
    if (!c) return;
    const cssW = Math.max(220, c.clientWidth || 600);
    const cssH = 240;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(cssW * dpr);
    c.height = Math.round(cssH * dpr);
    c.style.height = cssH + 'px';
    const ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const padL = 46;
    const padR = 14;
    const padT = 18;
    const padB = 28;
    const plotW = cssW - padL - padR;
    const plotH = cssH - padT - padB;

    // background
    ctx.fillStyle = 'rgba(15,23,42,.03)';
    ctx.fillRect(padL, padT, plotW, plotH);

    if (!points || !points.length) {
      ctx.fillStyle = 'rgba(100,116,139,.9)';
      ctx.font = '13px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Belum ada data', cssW / 2, cssH / 2);
      return;
    }

    const ts0 = points[0][0];
    const ts1 = points[points.length - 1][0];
    const spanMs = Math.max(60 * 1000, ts1 - ts0);
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of points) {
      const v = Number(p[1]);
      if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    }
    if (threshold !== null && Number.isFinite(Number(threshold))) {
      lo = Math.min(lo, Number(threshold));
      hi = Math.max(hi, Number(threshold));
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return;
    if (lo === hi) { lo -= 1; hi += 1; }
    const pad = (hi - lo) * 0.12;
    lo -= pad;
    hi += pad;

    const xOf = (ts) => padL + ((ts - ts0) / spanMs) * plotW;
    const yOf = (v) => padT + plotH - ((v - lo) / (hi - lo)) * plotH;

    // grid + label sumbu Y
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 4; i++) {
      const v = lo + ((hi - lo) * i) / 4;
      const y = yOf(v);
      ctx.strokeStyle = 'rgba(100,116,139,.18)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(cssW - padR, y);
      ctx.stroke();
      ctx.fillStyle = 'rgba(100,116,139,.95)';
      ctx.fillText(fmtValue(v, unit), padL - 6, y);
    }

    // label sumbu X
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const ts = ts0 + (spanMs * i) / ticks;
      const x = xOf(ts);
      ctx.fillStyle = 'rgba(100,116,139,.95)';
      ctx.fillText(fmtTime(ts, spanHours || 24), Math.min(cssW - padR - 18, Math.max(padL + 18, x)), cssH - padB + 8);
    }

    // garis threshold
    if (threshold !== null && Number.isFinite(Number(threshold))) {
      const ty = yOf(Number(threshold));
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = 'rgba(239,68,68,.8)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(padL, ty);
      ctx.lineTo(cssW - padR, ty);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = 'rgba(239,68,68,.9)';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText('ambang ' + fmtValue(Number(threshold), unit), padL + 4, ty - 3);
    }

    // area + garis data
    const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    grad.addColorStop(0, 'rgba(79,70,229,.28)');
    grad.addColorStop(1, 'rgba(79,70,229,.02)');

    ctx.beginPath();
    points.forEach((p, i) => {
      const x = xOf(p[0]);
      const y = yOf(Number(p[1]));
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    const lastX = xOf(points[points.length - 1][0]);
    const firstX = xOf(points[0][0]);
    ctx.lineTo(lastX, padT + plotH);
    ctx.lineTo(firstX, padT + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    points.forEach((p, i) => {
      const x = xOf(p[0]);
      const y = yOf(Number(p[1]));
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#4f46e5';
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();

    // titik terakhir
    const lastP = points[points.length - 1];
    const lx = xOf(lastP[0]);
    const ly = yOf(Number(lastP[1]));
    ctx.beginPath();
    ctx.arc(lx, ly, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = '#4f46e5';
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // judul nilai terakhir
    ctx.fillStyle = 'rgba(15,23,42,.9)';
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(fmtValue(lastP[1], unit), padL + 2, 2);
    if (current.label) {
      ctx.fillStyle = 'rgba(100,116,139,.95)';
      ctx.font = '11px system-ui, sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(String(current.label).slice(0, 42), cssW - padR, 2);
    }
  }

  async function loadMaintenance() {
    try {
      const data = await api('/api/alerts');
      updateMaintStatus(data.maintenance);
    } catch (e) { /* diamkan */ }
  }

  function updateMaintStatus(m) {
    if (!el.maintStatus) return;
    if (!m || !m.enabled) {
      el.maintStatus.textContent = 'Tidak aktif.';
      return;
    }
    const until = m.until ? new Date(m.until) : null;
    if (until && until.getTime() <= Date.now()) {
      el.maintStatus.textContent = 'Terakhir aktif sampai ' + until.toLocaleString('id-ID') + ' (sudah berakhir).';
      return;
    }
    el.maintStatus.textContent = 'Aktif' +
      (until ? ' sampai ' + until.toLocaleString('id-ID') : ' tanpa batas') +
      (m.note ? ' — ' + m.note : '') + '.';
  }
  window.updateMaintStatus = updateMaintStatus;

  async function showReportPreview() {
    if (!el.reportPreview) return;
    el.reportPreview.textContent = 'Memuat…';
    try {
      const data = await api('/api/reports/daily/preview');
      el.reportPreview.textContent = data.text || '(kosong)';
    } catch (e) {
      el.reportPreview.textContent = 'Gagal: ' + e.message;
    }
  }

  if (el.type) el.type.addEventListener('change', loadSeries);
  if (el.key) el.key.addEventListener('change', loadPoints);
  if (el.range) el.range.addEventListener('change', loadPoints);
  if (el.reload) el.reload.addEventListener('click', loadSeries);

  if (el.reportPreviewBtn) el.reportPreviewBtn.addEventListener('click', showReportPreview);
  if (el.reportSendBtn) {
    el.reportSendBtn.addEventListener('click', async () => {
      const btn = el.reportSendBtn;
      btn.disabled = true;
      const old = btn.textContent;
      btn.textContent = 'Mengirim…';
      if (el.reportMsg) el.reportMsg.textContent = '';
      try {
        await api('/api/reports/daily/send', { method: 'POST' });
        if (el.reportMsg) {
          el.reportMsg.style.color = '';
          el.reportMsg.textContent = 'Laporan dikirim ke kanal notifikasi yang aktif.';
        }
      } catch (e) {
        if (el.reportMsg) {
          el.reportMsg.style.color = 'var(--danger, #dc2626)';
          el.reportMsg.textContent = 'Gagal: ' + e.message;
        }
      } finally {
        btn.disabled = false;
        btn.textContent = old;
      }
    });
  }

  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => drawChart(lastPoints, current.unit, current.threshold, Number(el.range.value || 24)), 180);
  });

  // Muat saat panel sudah terlihat; kalau masih tersembunyi, tunggu tab Notifikasi diklik.
  loadMaintenance();
  setTimeout(() => {
    if (!el.type || !el.key) return;
    if (el.canvas && el.canvas.offsetParent !== null && !el.key.options.length) loadSeries();
  }, 1200);

  // Segarkan lembut saat tab Notifikasi diklik (tanpa mengganggu panel lain).
  // Selalu muat ulang: panel yang tadinya tersembunyi punya lebar 0, jadi grafik perlu digambar ulang.
  document.addEventListener('click', (ev) => {
    const t = ev.target && ev.target.closest && ev.target.closest('[data-go="notif"], [data-tab="notif"]');
    if (t) setTimeout(() => { loadSeries(); loadMaintenance(); }, 250);
  });
})();
