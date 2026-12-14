/* Pulse dialog kit — menggantikan alert()/confirm()/prompt() bawaan browser.
   Dipakai sebagai:
     await pulseAlert('Pesan')
     await pulseConfirm('Hapus data ini?', { danger: true, okLabel: 'Hapus' })  -> true/false
     await pulsePrompt('Nama wilayah', 'lama', { title: 'Ubah nama' })           -> string/null
   alert() lama otomatis diarahkan ke dialog ini (tanpa perlu ubah pemanggil).
   Obyek: window.PulseDialog = { alert, confirm, prompt, toast }. */
(function () {
  if (window.PulseDialog) return;

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const ICONS = {
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    success: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    warning: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4M12 17h.01"/>',
    danger: '<circle cx="12" cy="12" r="10"/><path d="M15 9l-6 6M9 9l6 6"/>',
    question: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.2-3 3.8M12 17h.01"/>',
  };

  const icon = (name) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || ICONS.info) + '</svg>';

  let seq = 0;
  const openStack = [];

  function mount(opts) {
    const id = 'pl-dlg-' + (++seq);
    const wrap = document.createElement('div');
    wrap.className = 'pl-dlg-wrap';
    wrap.dataset.plDialog = id;
    const wide = opts.wide ? ' pl-dlg-wide' : '';
    const tone = opts.tone || 'info';
    const bodyHtml = esc(opts.message).replace(/\n/g, '<br>');
    const inputHtml = opts.input
      ? (opts.multiline
        ? '<textarea class="pl-input" rows="3" aria-label="' + esc(opts.title || 'Isian') + '" placeholder="' + esc(opts.placeholder || '') + '"></textarea>'
        : '<input class="pl-input" type="' + esc(opts.inputType || 'text') + '" aria-label="' + esc(opts.title || 'Isian') + '" placeholder="' + esc(opts.placeholder || '') + '">')
      : '';
    wrap.innerHTML =
      '<div class="pl-dlg' + wide + '" role="dialog" aria-modal="true" aria-labelledby="' + id + '-t">' +
        '<div class="pl-dlg-top">' +
          '<span class="pl-dlg-ico pl-tone-' + tone + '">' + icon(tone === 'question' ? 'question' : tone) + '</span>' +
          '<div class="pl-dlg-text">' +
            '<h3 id="' + id + '-t">' + esc(opts.title || '') + '</h3>' +
            (opts.subtitle ? '<p class="pl-dlg-sub">' + esc(opts.subtitle) + '</p>' : '') +
          '</div>' +
          '<button type="button" class="pl-dlg-x" aria-label="Tutup">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>' +
          '</button>' +
        '</div>' +
        '<div class="pl-dlg-body">' +
          (opts.message ? '<p class="pl-dlg-msg">' + bodyHtml + '</p>' : '') +
          inputHtml +
          (opts.note ? '<p class="pl-dlg-note">' + esc(opts.note) + '</p>' : '') +
        '</div>' +
        '<div class="pl-dlg-foot">' +
          (opts.cancelText ? '<button type="button" class="pl-btn pl-btn-ghost" data-pl-cancel>' + esc(opts.cancelText) + '</button>' : '') +
          '<button type="button" class="pl-btn ' + (opts.okDanger ? 'pl-btn-danger' : 'pl-btn-primary') + '" data-pl-ok>' + esc(opts.okText || 'OK') + '</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(wrap);
    openStack.push(wrap);

    return new Promise((resolve) => {
      const dlg = wrap.querySelector('.pl-dlg');
      const input = wrap.querySelector('.pl-input');
      const okBtn = wrap.querySelector('[data-pl-ok]');
      const cancelBtn = wrap.querySelector('[data-pl-cancel]');
      const xBtn = wrap.querySelector('.pl-dlg-x');
      let done = false;

      const previousFocus = document.activeElement;

      function close(value) {
        if (done) return false;
        done = true;
        wrap.classList.add('pl-closing');
        document.removeEventListener('keydown', onKey, true);
        setTimeout(() => {
          wrap.remove();
          const i = openStack.indexOf(wrap);
          if (i >= 0) openStack.splice(i, 1);
          if (previousFocus && previousFocus.focus) { try { previousFocus.focus(); } catch (e) { /* abaikan */ } }
        }, 130);
        resolve(value);
        return true;
      }

      function onKey(ev) {
        if (openStack[openStack.length - 1] !== wrap) return;
        if (ev.key === 'Escape') { ev.preventDefault(); close(opts.input ? null : false); }
        else if (ev.key === 'Enter' && (ev.target === input || ev.target === okBtn || !opts.input)) {
          if (opts.multiline && ev.target === input) return;
          ev.preventDefault();
          okBtn.click();
        }
      }

      okBtn.addEventListener('click', () => {
        if (!opts.input) return close(true);
        const val = input.value;
        if (opts.required && !String(val).trim()) {
          input.classList.add('pl-invalid');
          input.focus();
          if (opts.emptyText) {
            const note = wrap.querySelector('.pl-dlg-note');
            if (note) note.textContent = opts.emptyText; else {
              const p = document.createElement('p');
              p.className = 'pl-dlg-note';
              p.textContent = opts.emptyText;
              wrap.querySelector('.pl-dlg-body').appendChild(p);
            }
          }
          return;
        }
        close(val);
      });
      if (cancelBtn) cancelBtn.addEventListener('click', () => close(opts.input ? null : false));
      xBtn.addEventListener('click', () => close(opts.input ? null : false));
      wrap.addEventListener('mousedown', (ev) => { if (ev.target === wrap && opts.dismissable !== false) close(opts.input ? null : false); });
      document.addEventListener('keydown', onKey, true);

      setTimeout(() => {
        if (opts.input) { input.focus(); if (opts.select !== false && input.select) input.select(); }
        else okBtn.focus();
        wrap.classList.add('pl-in');
      }, 10);
    });
  }

  function titleFor(kind, message) {
    if (kind === 'confirm') return 'Konfirmasi';
    const m = String(message || '').toLowerCase();
    if (/gagal|error|tidak bisa|tidak dapat|ditolak|invalid/.test(m)) return 'Gagal';
    if (/berhasil|tersimpan|tersalin|terkirim|sukses/.test(m)) return 'Berhasil';
    return 'Informasi';
  }

  function toneFor(kind, message, opts) {
    if (opts && opts.tone) return opts.tone;
    if (kind === 'confirm') return opts && opts.danger ? 'danger' : 'question';
    const m = String(message || '').toLowerCase();
    if (/gagal|error|tidak bisa|tidak dapat|ditolak/.test(m)) return 'danger';
    if (/berhasil|tersimpan|terkirim|sukses/.test(m)) return 'success';
    if (/peringatan|hati-hati|akan/.test(m)) return 'warning';
    return 'info';
  }

  const api = {};

  api.alert = function (message, opts) {
    opts = Object.assign({}, opts);
    return mount({
      message,
      input: false,
      title: opts.title || titleFor('alert', message),
      tone: toneFor('alert', message, opts),
      okText: opts.okText || 'Mengerti',
      cancelText: '',
      note: opts.note,
      wide: opts.wide,
    });
  };

  api.confirm = function (message, opts) {
    opts = Object.assign({}, opts);
    return mount({
      message,
      input: false,
      title: opts.title || (opts.danger ? 'Konfirmasi hapus' : 'Konfirmasi'),
      subtitle: opts.subtitle,
      tone: toneFor('confirm', message, opts),
      okText: opts.okLabel || (opts.danger ? 'Hapus' : 'Lanjutkan'),
      cancelText: opts.cancelLabel || 'Batal',
      okDanger: !!opts.danger,
      note: opts.note,
      wide: opts.wide,
    });
  };

  api.prompt = function (message, value, opts) {
    opts = Object.assign({}, opts);
    return mount({
      message,
      input: true,
      inputType: opts.type || 'text',
      multiline: !!opts.multiline,
      placeholder: opts.placeholder,
      required: opts.required !== false,
      emptyText: opts.emptyText,
      title: opts.title || 'Isian',
      subtitle: opts.subtitle,
      tone: opts.tone || 'question',
      okText: opts.okLabel || 'Simpan',
      cancelText: opts.cancelLabel || 'Batal',
      okDanger: !!opts.danger,
      note: opts.note,
      value: value,
      wide: opts.wide,
    });
  };

  api.toast = function (message, tone) {
    let host = document.querySelector('.pl-toast-host');
    if (!host) {
      host = document.createElement('div');
      host.className = 'pl-toast-host';
      document.body.appendChild(host);
    }
    const t = document.createElement('div');
    t.className = 'pl-toast pl-tone-' + (tone || 'info');
    t.innerHTML = '<span class="pl-toast-ico">' + icon(tone === 'danger' ? 'danger' : tone === 'success' ? 'success' : 'info') + '</span><span></span>';
    t.lastChild.textContent = String(message == null ? '' : message);
    host.appendChild(t);
    requestAnimationFrame(() => t.classList.add('pl-in'));
    setTimeout(() => { t.classList.remove('pl-in'); setTimeout(() => t.remove(), 220); }, 3600);
  };

  // Nilai awal prompt dipasang setelah mount agar input memiliki value.
  const rawPrompt = api.prompt;
  api.prompt = function (message, value, opts) {
    const p = rawPrompt(message, value, opts);
    if (value != null) {
      const wrap = openStack[openStack.length - 1];
      const input = wrap && wrap.querySelector('.pl-input');
      if (input) input.value = value;
    }
    return p;
  };

  // alert() bawaan dialihkan ke dialog Pulse. Pemanggil lama tidak memakai nilai balik alert().
  window.alert = function (message) { api.alert(message); };

  window.PulseDialog = api;
  window.pulseAlert = api.alert;
  window.pulseConfirm = api.confirm;
  window.pulsePrompt = api.prompt;
  window.pulseToast = api.toast;
})();
