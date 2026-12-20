/* PulseProof — bukti pembayaran / kuitansi non-editable.
   Menggambar kop (logo, nama perusahaan, alamat, telepon), rincian tagihan,
   tanda LUNAS (watermark + badge) ke <canvas>, lalu menampilkan sebagai GAMBAR
   (PNG) sehingga teks tidak bisa diedit di halaman cetak. */
(function () {
  'use strict';
  var FONT = "'Segoe UI',Arial,Helvetica,sans-serif";
  var MONO = "Consolas,'Courier New',monospace";
  var SCALE = 2;

  var FORMATS = {
    a4: { W: 794, pad: 52, minH: 1123, body: 13.5, small: 11.5, tiny: 9.8, h1: 21, h2: 13, logoH: 56, logoMaxW: 200, lh: 1.5, totW: 0.46, page: '210mm 297mm', imgW: '210mm' },
    a5: { W: 559, pad: 32, minH: 794, body: 10.8, small: 9.2, tiny: 8.2, h1: 16.5, h2: 10.5, logoH: 42, logoMaxW: 140, lh: 1.45, totW: 0.5, page: '148mm 210mm', imgW: '148mm' },
    '80': { W: 302, pad: 14, minH: 0, body: 10.5, small: 9.4, tiny: 8.4, h1: 14, h2: 10, logoH: 38, logoMaxW: 160, lh: 1.4, totW: 1, page: '80mm auto', imgW: '80mm' },
    '58': { W: 219, pad: 9, minH: 0, body: 8.6, small: 7.6, tiny: 7, h1: 11.5, h2: 8.4, logoH: 28, logoMaxW: 110, lh: 1.35, totW: 1, page: '58mm auto', imgW: '58mm' }
  };

  function loadImg(src) {
    return new Promise(function (resolve) {
      if (!src) return resolve(null);
      var img = new Image();
      img.onload = function () { resolve(img.naturalWidth ? img : null); };
      img.onerror = function () { resolve(null); };
      img.src = src;
    });
  }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function breakWord(ctx, w, maxW) {
    var parts = [], cur = '';
    for (var i = 0; i < w.length; i++) {
      var t = cur + w[i];
      if (ctx.measureText(t).width > maxW && cur) { parts.push(cur); cur = w[i]; } else cur = t;
    }
    if (cur) parts.push(cur);
    return parts;
  }
  function wrap(ctx, text, maxW) {
    var out = [];
    String(text == null ? '' : text).split(/\r?\n/).forEach(function (para) {
      var words = para.split(/\s+/).filter(function (w) { return w.length; });
      if (!words.length) { out.push(''); return; }
      var line = '';
      words.forEach(function (w) {
        var t = line ? line + ' ' + w : w;
        if (ctx.measureText(t).width <= maxW) { line = t; return; }
        if (line) out.push(line);
        if (ctx.measureText(w).width > maxW) {
          var ls = breakWord(ctx, w, maxW);
          line = ls.pop() || '';
          ls.forEach(function (x) { out.push(x); });
        } else line = w;
      });
      if (line) out.push(line);
    });
    return out.length ? out : [''];
  }
  function rrect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  function dashed(ctx, x1, y, x2, color) {
    ctx.save(); ctx.strokeStyle = color || '#94a3b8'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(x1, y + 0.5); ctx.lineTo(x2, y + 0.5); ctx.stroke(); ctx.restore();
  }
  function solid(ctx, x1, y, x2, color, lw) {
    ctx.save(); ctx.strokeStyle = color || '#cbd5e1'; ctx.lineWidth = lw || 1.5;
    ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(x2, y); ctx.stroke(); ctx.restore();
  }

  function paint(canvas, data) {
    var d = data || {};
    var fmt = FORMATS[d.format] ? d.format : 'a4';
    var P = FORMATS[fmt];
    var thermal = fmt === '80' || fmt === '58';
    var co = d.company || {};
    var wm = d.watermark ? String(d.watermark) : '';
    var wmRgb = String(d.watermarkColor || '22,163,74').replace(/[^0-9.,]/g, '') || '22,163,74';
    return loadImg(co.logo).then(function (img) {
      var W = P.W, pad = P.pad, fullW = W - pad * 2;
      var tall = document.createElement('canvas');
      tall.width = W * SCALE; tall.height = 3000 * SCALE;
      var ctx = tall.getContext('2d');
      ctx.scale(SCALE, SCALE);
      ctx.textBaseline = 'alphabetic';
      function font(size, weight, mono) { ctx.font = (weight || 400) + ' ' + size + 'px ' + (mono ? MONO : FONT); }
      var y = pad;

      // ---------- Kop: logo + perusahaan ----------
      function drawLogo(x, top, alignCenter) {
        if (!img) return { w: 0, h: 0 };
        var sc = Math.min(P.logoH / img.naturalHeight, P.logoMaxW / img.naturalWidth, 2.4);
        var lw = img.naturalWidth * sc, lh = img.naturalHeight * sc;
        var lx = alignCenter ? (W - lw) / 2 : x;
        ctx.drawImage(img, lx, top, lw, lh);
        return { w: lw, h: lh };
      }
      function companyLines(maxW) {
        var lines = [];
        font(P.h1 - 4, 700); ctx.fillStyle = '#0f172a';
        var nm = wrap(ctx, co.name || 'Pulse', maxW);
        lines.push({ t: nm, size: P.h1 - 4, w: 700, color: '#0f172a', gap: 2 });
        font(P.small, 400);
        if (co.address) lines.push({ t: wrap(ctx, co.address, maxW), size: P.small, w: 400, color: '#475569', gap: 1 });
        var contact = [co.phone ? 'Telp: ' + co.phone : '', co.email || '', co.website || ''].filter(Boolean).join('  ·  ');
        if (contact) lines.push({ t: wrap(ctx, contact, maxW), size: P.small, w: 400, color: '#475569', gap: 1 });
        return lines;
      }
      function drawLinesBlock(lines, x, top, alignRight) {
        var cy = top;
        lines.forEach(function (b) {
          font(b.size, b.w); ctx.fillStyle = b.color; ctx.textAlign = alignRight ? 'right' : 'left';
          b.t.forEach(function (ln) {
            ctx.fillText(ln, alignRight ? x : x, cy + b.size);
            cy += b.size * P.lh + b.gap;
          });
        });
        ctx.textAlign = 'left';
        return cy;
      }
      function blockHeight(lines) {
        return lines.reduce(function (a, b) { return a + b.t.length * (b.size * P.lh + b.gap); }, 0);
      }
      if (thermal) {
        var lg = drawLogo(0, y, true);
        y += lg.h + (lg.h ? 6 : 0);
        var cLines = companyLines(fullW).map(function (b) {
          if (b.size === P.h1 - 4) return b;
          return b;
        });
        // semua rata tengah untuk struk
        cLines.forEach(function (b) {
          ctx.font = (b.w) + ' ' + b.size + 'px ' + FONT; ctx.fillStyle = b.color;
          b.t.forEach(function (ln) {
            ctx.textAlign = 'center'; ctx.fillText(ln, W / 2, y + b.size * 0.82);
            y += b.size * P.lh + b.gap;
          });
        });
        ctx.textAlign = 'left';
        y += 3; dashed(ctx, pad, y, W - pad, '#64748b'); y += 9;
        font(P.h1, 800); ctx.fillStyle = '#0f172a'; ctx.textAlign = 'center';
        ctx.fillText(String(d.title || '').toUpperCase(), W / 2, y + P.h1 * 0.82); y += P.h1 * 1.35;
        if (d.subtitle) { font(P.small, 600); ctx.fillStyle = '#334155'; ctx.fillText(String(d.subtitle), W / 2, y + P.small * 0.82); y += P.small * 1.6; }
        if (d.metaRight && d.metaRight.length) d.metaRight.forEach(function (m) { font(P.small, 500); ctx.fillStyle = '#475569'; ctx.textAlign = 'center'; ctx.fillText(String(m), W / 2, y + P.small * 0.82); y += P.small * 1.45; });
        ctx.textAlign = 'left';
        y += 3; dashed(ctx, pad, y, W - pad, '#64748b'); y += 10;
      } else {
        var titleW = fullW * 0.34;
        var lg2 = drawLogo(pad, y, false);
        var coX = pad + (lg2.w ? lg2.w + 14 : 0);
        var coMaxW = Math.max(120, pad + fullW - titleW - coX - 10);
        var lines = companyLines(coMaxW);
        var yL = drawLinesBlock(lines, coX, y, false);
        var rightLines = [{ t: [String(d.title || '').toUpperCase()], size: P.h1, w: 800, color: '#0f172a', gap: 3 }];
        if (d.subtitle) rightLines.push({ t: wrap(ctx, d.subtitle, titleW), size: P.small + 1, w: 700, color: '#334155', gap: 2 });
        (d.metaRight || []).forEach(function (m) { rightLines.push({ t: wrap(ctx, m, titleW), size: P.small, w: 500, color: '#475569', gap: 0 }); });
        var yR = drawLinesBlock(rightLines, pad + fullW, y, true);
        y = Math.max(yL, yR, y + (img ? lg2.h : 0)) + 10;
        solid(ctx, pad, y, W - pad, '#0f172a', 2); y += 4;
        solid(ctx, pad, y, W - pad, '#cbd5e1', 1); y += 18;
      }

      // ---------- Bagian (sections) ----------
      var sections = Array.isArray(d.sections) ? d.sections.filter(function (s) { return s && s.rows && s.rows.length; }) : [];
      function secRows(sec, innerW) {
        var rows = [];
        sec.rows.forEach(function (r) { if (r && r[1] !== undefined && r[1] !== null && String(r[1]) !== '') rows.push([String(r[0]), String(r[1])]); });
        return rows;
      }
      function secHeight(sec, w) {
        var innerW = w - (thermal ? 0 : 24);
        font(P.body, 500);
        var h = thermal ? 0 : P.h2 * 1.1 + 12;
        secRows(sec).forEach(function (r) {
          font(P.tiny, 700); var lhL = P.tiny * 1.3;
          font(P.body, 600); var valLines = wrap(ctx, r[1], thermal ? innerW * 0.58 : innerW);
          h += (thermal ? 0 : lhL) + valLines.length * (thermal ? P.small * P.lh : P.body * P.lh) + (thermal ? 4 : 7);
        });
        return h + (thermal ? 0 : 10);
      }
      function drawSec(sec, x, top, w, h) {
        var innerX = x + (thermal ? 0 : 12), innerW = w - (thermal ? 0 : 24), cy = top + (thermal ? 0 : 8);
        if (!thermal) {
          ctx.save(); rrect(ctx, x, top, w, h, 8); ctx.fillStyle = '#ffffff'; ctx.fill(); ctx.strokeStyle = '#dbe1ea'; ctx.lineWidth = 1.2; ctx.stroke(); ctx.restore();
          font(P.h2, 700); ctx.fillStyle = '#64748b';
          ctx.fillText(String(sec.title || '').toUpperCase(), innerX, cy + P.h2 * 0.86); cy += P.h2 * 1.1 + 4;
        }
        secRows(sec).forEach(function (r) {
          if (thermal) {
            font(P.small, 500); var lw = ctx.measureText(r[0]).width;
            font(P.small, 600); var maxV = Math.max(40, innerW - Math.min(lw, innerW * 0.42) - 8);
            var vl = wrap(ctx, r[1], maxV);
            font(P.small, 500); ctx.fillStyle = '#475569'; ctx.fillText(r[0], innerX, cy + P.small * 0.85);
            font(P.small, 700); ctx.fillStyle = '#0f172a'; ctx.textAlign = 'right';
            vl.forEach(function (ln, i) { ctx.fillText(ln, innerX + innerW, cy + P.small * 0.85 + i * P.small * P.lh); });
            ctx.textAlign = 'left';
            cy += Math.max(1, vl.length) * P.small * P.lh + 4;
          } else {
            font(P.tiny, 700); ctx.fillStyle = '#94a3b8';
            ctx.fillText(r[0].toUpperCase(), innerX, cy + P.tiny * 0.85); cy += P.tiny * 1.3 + 1;
            font(P.body, 600); ctx.fillStyle = '#0f172a';
            wrap(ctx, r[1], innerW).forEach(function (ln) { ctx.fillText(ln, innerX, cy + P.body * 0.82); cy += P.body * P.lh; });
            cy += 7;
          }
        });
        return top + h;
      }
      if (sections.length) {
        if (thermal) {
          sections.forEach(function (sec, i) {
            if (i) { y += 3; dashed(ctx, pad, y, W - pad, '#94a3b8'); y += 8; }
            var h = secHeight(sec, fullW);
            drawSec(sec, pad, y, fullW, h); y += h;
          });
          y += 4; dashed(ctx, pad, y, W - pad, '#64748b'); y += 10;
        } else {
          var cols = fmt === 'a4' || fmt === 'a5' ? 2 : 1;
          var gap = 14, cardW = (fullW - gap * (cols - 1)) / cols;
          for (var i = 0; i < sections.length; i += cols) {
            var row = sections.slice(i, i + cols);
            var hs = row.map(function (s) { return secHeight(s, cardW); });
            var maxH = Math.max.apply(null, hs);
            row.forEach(function (s, k) { drawSec(s, pad + k * (cardW + gap), y, cardW, Math.max(hs[k], maxH)); });
            y += maxH + 14;
          }
        }
      }

      // ---------- Tabel rincian ----------
      var tbl = d.table && d.table.rows && d.table.rows.length ? d.table : null;
      var amtX = pad + fullW - (thermal ? 0 : 4);
      function drawTableRow(desc, amt, bold) {
        font(thermal ? P.small : P.body, bold ? 700 : 500);
        var amtW = ctx.measureText(String(amt)).width;
        var descMax = fullW - amtW - (thermal ? 10 : 28);
        var lines = wrap(ctx, String(desc), Math.max(40, descMax));
        var lh = (thermal ? P.small : P.body) * P.lh;
        var rowH = Math.max(1, lines.length) * lh + (thermal ? 5 : 12);
        font(thermal ? P.small : P.body, bold ? 700 : 500); ctx.fillStyle = '#0f172a';
        lines.forEach(function (ln, i) { ctx.fillText(ln, pad + (thermal ? 0 : 2), y + (thermal ? P.small : P.body) * 0.84 + i * lh); });
        ctx.textAlign = 'right'; font(thermal ? P.small : P.body, 700, thermal ? false : false);
        ctx.fillText(String(amt), amtX, y + (thermal ? P.small : P.body) * 0.84); ctx.textAlign = 'left';
        y += rowH;
        if (!thermal) solid(ctx, pad, y, pad + fullW, '#e2e8f0', 1);
      }
      if (tbl) {
        if (thermal) {
          dashed(ctx, pad, y, W - pad, '#64748b'); y += 8;
          font(P.small, 700); ctx.fillStyle = '#64748b';
          var hd = tbl.head || ['DESKRIPSI', 'JUMLAH'];
          ctx.fillText(String(hd[0]).toUpperCase(), pad, y + P.small * 0.85);
          ctx.textAlign = 'right'; ctx.fillText(String(hd[1]).toUpperCase(), amtX, y + P.small * 0.85); ctx.textAlign = 'left';
          y += P.small * 1.5 + 2; dashed(ctx, pad, y, W - pad, '#94a3b8'); y += 8;
        } else {
          var bh = P.body * 1.9;
          ctx.fillStyle = '#f8fafc'; ctx.fillRect(pad, y, fullW, bh);
          font(P.small, 700); ctx.fillStyle = '#64748b';
          var hd2 = tbl.head || ['DESKRIPSI', 'JUMLAH'];
          ctx.fillText(String(hd2[0]).toUpperCase(), pad + 8, y + bh * 0.68);
          ctx.textAlign = 'right'; ctx.fillText(String(hd2[1]).toUpperCase(), amtX - 4, y + bh * 0.68); ctx.textAlign = 'left';
          solid(ctx, pad, y, pad + fullW, '#dbe1ea', 1.2); solid(ctx, pad, y + bh, pad + fullW, '#dbe1ea', 1.2);
          y += bh + 6;
        }
        tbl.rows.forEach(function (r) { drawTableRow(r[0], r[1], false); });
        y += thermal ? 4 : 6;
      }

      // ---------- Total & badge ----------
      var totals = Array.isArray(d.totals) ? d.totals.filter(function (t) { return t && String(t[1] || '') !== ''; }) : [];
      function badgeSize(text) {
        var fs = thermal ? P.h1 : P.h1 * 0.85;
        font(fs, 800, true);
        var tw = ctx.measureText(text).width;
        return { w: tw + (thermal ? 26 : 38), h: fs * (thermal ? 1.9 : 1.85), fs: fs };
      }
      var bd = d.badge && d.badge.text ? d.badge : null;
      var totStart = y;
      if (thermal) {
        if (totals.length) {
          totals.forEach(function (t) {
            var strong = t[2] === true || t[2] === 'strong';
            var fs = strong ? P.body + 2.4 : P.small;
            font(strong ? P.small : P.small, 500); var lab = String(t[0]); var val = String(t[1]);
            font(fs, strong ? 800 : 600); var vl = wrap(ctx, val, fullW * 0.55);
            if (strong) { dashed(ctx, pad, y, W - pad, '#64748b'); y += 6; }
            font(P.small, 500); ctx.fillStyle = '#475569'; ctx.fillText(lab, pad, y + fs * 0.85);
            font(fs, strong ? 800 : 600); ctx.fillStyle = '#0f172a'; ctx.textAlign = 'right';
            vl.forEach(function (ln, i) { ctx.fillText(ln, amtX, y + fs * 0.85 + i * fs * 1.2); });
            ctx.textAlign = 'left';
            y += Math.max(1, vl.length) * fs * 1.25 + 3;
          });
        }
        if (bd) {
          y += 6;
          var bs = badgeSize(bd.text);
          var bx = (W - bs.w) / 2, bh2 = bs.h;
          ctx.save(); rrect(ctx, bx, y, bs.w, bh2, 6); ctx.fillStyle = bd.bg || '#dcfce7'; ctx.fill();
          ctx.strokeStyle = bd.color || '#15803d'; ctx.lineWidth = 2; ctx.stroke(); ctx.restore();
          font(bs.fs, 800, true); ctx.fillStyle = bd.color || '#15803d'; ctx.textAlign = 'center';
          ctx.fillText(bd.text, W / 2, y + bh2 * 0.68); ctx.textAlign = 'left';
          y += bh2 + 8;
        }
        y += 4; dashed(ctx, pad, y, W - pad, '#64748b'); y += 9;
      } else {
        var totW = fullW * P.totW, totX = pad + fullW - totW;
        var rowH = P.body * 2.05;
        var totH = totals.length * rowH + (bd ? 12 : 0);
        if (totals.length) {
          totals.forEach(function (t, i) {
            var strong = t[2] === true || t[2] === 'strong';
            var fs = strong ? P.body + 3.6 : P.body;
            var ry = y + i * rowH + (bd ? 10 : 0);
            if (strong) solid(ctx, totX, ry, pad + fullW, '#0f172a', 1.6);
            font(strong ? P.body + 0.5 : P.body, strong ? 800 : 500); ctx.fillStyle = strong ? '#0f172a' : '#64748b';
            ctx.fillText(String(t[0]), totX, ry + rowH * 0.66);
            font(fs, strong ? 800 : 700, true); ctx.fillStyle = '#0f172a'; ctx.textAlign = 'right';
            ctx.fillText(String(t[1]), pad + fullW, ry + rowH * 0.66); ctx.textAlign = 'left';
          });
        }
        if (bd) {
          var bs2 = badgeSize(bd.text);
          var bx2 = pad + 2, by2 = y + 12 + (totals.length ? Math.max(0, (totals.length - 1) * rowH + rowH * 0.5 - bs2.h / 2) : 0);
          ctx.save(); rrect(ctx, bx2, by2, bs2.w, bs2.h, 8); ctx.fillStyle = bd.bg || '#dcfce7'; ctx.fill();
          ctx.strokeStyle = bd.color || '#15803d'; ctx.lineWidth = 2.2; ctx.stroke(); ctx.restore();
          font(bs2.fs, 800); ctx.fillStyle = bd.color || '#15803d';
          ctx.fillText(bd.text, bx2 + 19, by2 + bs2.h * 0.66);
        }
        y += Math.max(totH, bd ? badgeSize(bd.text).h + 12 : 0) + 16;
      }

      // ---------- Catatan ----------
      var notes = Array.isArray(d.notes) ? d.notes.filter(function (n) { return n && (n.title || n.text); }) : [];
      notes.forEach(function (n) {
        var tone = n.tone || 'warn';
        var bg = tone === 'good' ? '#f0fdf4' : tone === 'gray' ? '#f8fafc' : '#fffdf5';
        var bdc = tone === 'good' ? '#bbf7d0' : tone === 'gray' ? '#e2e8f0' : '#fde7a8';
        var tc = tone === 'good' ? '#166534' : tone === 'gray' ? '#475569' : '#92400e';
        var innerW = fullW - 24;
        font(P.small, 500); var tl = n.text ? wrap(ctx, n.text, innerW) : [];
        font(P.body, 700); var tit = n.title ? wrap(ctx, n.title, innerW) : [];
        var h = 10 + tit.length * P.body * 1.4 + tl.length * P.small * 1.55 + 8;
        ctx.save(); rrect(ctx, pad, y, fullW, h, 7); ctx.fillStyle = bg; ctx.fill(); ctx.strokeStyle = bdc; ctx.lineWidth = 1; ctx.stroke(); ctx.restore();
        var cy = y + 9;
        if (tit.length) {
          font(P.body, 700); ctx.fillStyle = tc;
          tit.forEach(function (ln) { ctx.fillText(ln, pad + 11, cy + P.body * 0.86); cy += P.body * 1.4; });
        }
        if (tl.length) {
          font(P.small, 500); ctx.fillStyle = tone === 'warn' ? '#b45309' : tc;
          tl.forEach(function (ln) { ctx.fillText(ln, pad + 11, cy + P.small * 0.86); cy += P.small * 1.55; });
        }
        y += h + 10;
      });

      // ---------- Pembayaran ----------
      var pay = Array.isArray(d.pay) ? d.pay.filter(function (p) { return p && p[1]; }) : [];
      if (pay.length) {
        if (thermal) {
          pay.forEach(function (p) {
            font(P.small, 600); ctx.fillStyle = '#334155';
            ctx.fillText(String(p[0]) + ': ' + String(p[1]), pad, y + P.small * 0.86);
            y += P.small * 1.55;
          });
          y += 4;
        } else {
          var px = pad + 2, fs = P.small + 1;
          pay.forEach(function (p) {
            font(fs, 600); ctx.fillStyle = '#334155';
            var t = String(p[0]) + ': ' + String(p[1]);
            ctx.fillText(t, px, y + fs * 0.86); px += ctx.measureText(t).width + 26;
          });
          y += fs * 2;
        }
      }

      // ---------- Footer ----------
      if (d.footer) {
        y += thermal ? 2 : 8;
        solid(ctx, pad, y, W - pad, thermal ? '#94a3b8' : '#e2e8f0', thermal ? 1 : 1.5); y += thermal ? 8 : 12;
        font(P.small, 500); ctx.fillStyle = '#64748b';
        String(d.footer).split(/\r?\n/).forEach(function (para) {
          var lines = wrap(ctx, para, fullW);
          lines.forEach(function (ln) {
            ctx.textAlign = thermal ? 'left' : 'center';
            ctx.fillText(ln, thermal ? pad : W / 2, y + P.small * 0.85);
            y += P.small * P.lh;
          });
        });
        ctx.textAlign = 'left';
      }
      y += pad;

      // ---------- Komposisi akhir: latar putih + watermark LUNAS + konten ----------
      var finalH = thermal ? Math.ceil(y) : Math.max(P.minH, Math.ceil(y));
      var fin = document.createElement('canvas');
      fin.width = W * SCALE; fin.height = finalH * SCALE;
      var f = fin.getContext('2d');
      f.fillStyle = '#ffffff'; f.fillRect(0, 0, fin.width, fin.height);
      if (wm) {
        f.save();
        f.scale(SCALE, SCALE);
        f.translate(W / 2, finalH * (thermal ? 0.44 : 0.46));
        f.rotate(thermal ? -0.42 : -0.56);
        var wfs = thermal ? Math.round(W * 0.44) : Math.round(W * 0.2);
        f.font = '800 ' + wfs + 'px ' + FONT;
        f.textAlign = 'center'; f.textBaseline = 'middle';
        f.fillStyle = 'rgba(' + wmRgb + ',0.13)';
        f.fillText(wm, 0, 0);
        f.strokeStyle = 'rgba(' + wmRgb + ',0.28)'; f.lineWidth = Math.max(2, wfs * 0.018);
        f.strokeText(wm, 0, 0);
        f.restore();
      }
      f.drawImage(tall, 0, 0);
      canvas.width = fin.width; canvas.height = fin.height;
      canvas.getContext('2d').drawImage(fin, 0, 0);
      return { canvas: canvas, dataUrl: canvas.toDataURL('image/png'), width: W, height: finalH, format: fmt };
    });
  }

  // Tampilkan bukti sebagai GAMBAR di tab baru + dialog cetak (non-editable).
  function show(data, fileName) {
    var tmp = document.createElement('canvas');
    return paint(tmp, data).then(function (res) {
      var fmt = FORMATS[res.format] || FORMATS.a4;
      var w = window.open('', '_blank');
      if (!w) { alert('Pop-up diblokir browser. Izinkan pop-up untuk mencetak bukti pembayaran.'); return null; }
      var title = String(fileName || 'Bukti_Pembayaran').replace(/[^\w.-]+/g, '_');
      var css = '@page{size:' + fmt.page + ';margin:0}*{box-sizing:border-box}html,body{margin:0;padding:0}'
        + 'body{background:#e2e8f0;font-family:' + FONT + '}'
        + '.bar{position:fixed;top:10px;right:12px;display:flex;gap:8px;z-index:9}'
        + '.bar button{padding:8px 15px;font:600 13px ' + FONT + ';border:1px solid #cbd5e1;border-radius:8px;background:#fff;cursor:pointer;box-shadow:0 2px 8px rgba(15,23,42,.12)}'
        + '.wrap{margin:16px auto;width:' + fmt.imgW + ';max-width:100%;background:#fff;box-shadow:0 4px 24px rgba(15,23,42,.18)}'
        + '.wrap img{display:block;width:100%;height:auto;pointer-events:none;user-select:none;-webkit-user-drag:none}'
        + '@media print{body{background:#fff}.bar{display:none}.wrap{margin:0;box-shadow:none;width:' + fmt.imgW + ';max-width:none}.wrap img{width:100%}}';
      w.document.write('<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + '</title><style>' + css + '</style></head><body>'
        + '<div class="bar"><button type="button" id="pfPrint">Cetak / Simpan PDF</button><button type="button" id="pfDl">Unduh PNG</button></div>'
        + '<div class="wrap"><img id="pfImg" alt="Bukti Pembayaran" src="' + res.dataUrl + '"/></div>'
        + '<script>(function(){var im=document.getElementById("pfImg");document.getElementById("pfPrint").onclick=function(){window.print()};document.getElementById("pfDl").onclick=function(){var a=document.createElement("a");a.href=im.src;a.download=' + JSON.stringify(title + '.png') + ';document.body.appendChild(a);a.click();a.remove()};if(im.complete)setTimeout(function(){window.print()},300);else im.onload=function(){setTimeout(function(){window.print()},300)};})()<\/script>'
        + '</body></html>');
      w.document.close();
      return res;
    });
  }

  window.PulseProof = { paint: paint, show: show, formats: FORMATS };
})();
