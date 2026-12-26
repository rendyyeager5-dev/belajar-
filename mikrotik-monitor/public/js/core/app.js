// Kalau sesi login aplikasi hilang (mis. server di-restart), langsung kembali ke layar login
(function () {
  const origFetch = window.fetch.bind(window);
  let pending = 0, showTimer = null, hideTimer = null;
  const bar = () => document.getElementById('pulseLoadBar');
  function loadStart() {
    pending++;
    if (showTimer) return;
    if (pending === 1) {
      clearTimeout(hideTimer);
      // Beri jeda singkat supaya request super cepat tidak berkedip
      showTimer = setTimeout(() => {
        showTimer = null;
        if (pending > 0) {
          const el = bar();
          if (el) { el.classList.add('on'); el.dataset.since = String(Date.now()); }
        }
      }, 120);
    }
  }
  function loadEnd() {
    pending = Math.max(0, pending - 1);
    if (pending > 0) return;
    if (showTimer) { clearTimeout(showTimer); showTimer = null; }
    const el = bar();
    if (!el || !el.classList.contains('on')) return;
    const since = Number(el.dataset.since || 0);
    const wait = Math.max(0, 380 - (Date.now() - since));
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (pending === 0 && el) { el.classList.remove('on'); delete el.dataset.since; }
    }, wait);
  }
  window.PulseLoading = { start: loadStart, end: loadEnd, pending: () => pending };
  window.fetch = async function (input, init) {
    loadStart();
    let res;
    try {
      res = await origFetch(input, init);
    } catch (e) {
      loadEnd();
      throw e;
    }
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (res.status === 401 && url.indexOf('/api/') !== -1 && url.indexOf('/api/auth/') === -1) {
        const body = await res.clone().json().catch(() => null);
        const overlay = document.getElementById('appAuthOverlay');
        if (body && body.error === 'not_logged_in' && overlay && overlay.classList.contains('hidden')) {
          if (typeof stopPolling === 'function') stopPolling();
          showAppAuth(false);
          const err = document.getElementById('appAuthError');
          if (err) err.textContent = 'Sesi berakhir. Silakan login lagi.';
        }
      }
    } catch (e) { /* abaikan */ }
    loadEnd();
    return res;
  };
})();

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

// ---------- PWA: register service worker ----------
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // gagal daftar SW tidak menghalangi aplikasi tetap jalan normal
    });
  });
}

// ---------- PWA: install banner ----------
(function setupInstallBanner() {
  const banner = $('#installBanner');
  const text = $('#installBannerText');
  const installBtn = $('#installBtn');
  const dismissBtn = $('#installDismissBtn');

  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
  const dismissed = localStorage.getItem('pulse_install_dismissed') === '1';

  if (isStandalone || dismissed) return;

  dismissBtn.addEventListener('click', () => {
    banner.hidden = true;
    localStorage.setItem('pulse_install_dismissed', '1');
  });

  if (isIOS) {
    // iOS tidak punya install prompt otomatis - tampilkan panduan manual
    text.textContent = 'Tap tombol Share di Safari, lalu "Add to Home Screen" untuk install Pulse.';
    banner.hidden = false;
    return;
  }

  // Android / desktop Chrome: pakai beforeinstallprompt
  let deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    text.textContent = 'Install Pulse sebagai app di perangkat ini?';
    installBtn.hidden = false;
    banner.hidden = false;
  });

  installBtn.addEventListener('click', async () => {
    if (!deferredPrompt) return;
    installBtn.disabled = true;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    banner.hidden = true;
  });

  window.addEventListener('appinstalled', () => {
    banner.hidden = true;
  });
})();

// ---------- Auth: akun web Pulse (tahap 1) ----------
let pollHandle = null;
let routerEpoch = 0; // naik setiap pindah router; jawaban lama dibuang
let appAuthNeedsSetup = false;
window.pulseUser = { role: 'admin', regions: [], username: '' };

// ---- Uptime "real time": sinkron dari router tiap polling, lalu berdetak tiap detik di browser ----
function parseRosDuration(str) {
  if (!str) return null;
  const mult = { w: 604800, d: 86400, h: 3600, m: 60, s: 1 };
  const re = /(\d+)([wdhms])/g;
  let m, total = 0, found = false;
  while ((m = re.exec(String(str)))) { total += parseInt(m[1], 10) * mult[m[2]]; found = true; }
  return found ? total : null;
}
function fmtUptimeLive(sec) {
  sec = Math.max(0, Math.floor(sec));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const p = (n) => String(n).padStart(2, '0');
  return (d ? `${d}Hari ` : '') + `${h}J:${p(m)}M:${p(s)}D`;
}
const liveBase = new Map(); // key -> { sec, at } supaya hitungan tidak melompat mundur tiap polling
function fmtRosLive(sec) { // gaya RouterOS: 20h27m51s
  sec = Math.max(0, Math.floor(sec));
  const u = [['w', 604800], ['d', 86400], ['h', 3600], ['m', 60], ['s', 1]]; let out = '', started = false;
  for (const [n, v] of u) { const q = Math.floor(sec / v); sec -= q * v; if (q || started || n === 's') { out += q + n; started = true; } }
  return out;
}
const liveFmt = (el, sec) => (el.dataset.fmt === 'ros' ? fmtRosLive(sec) : fmtUptimeLive(sec));
function liveRos(str, key) { return liveUp(str, key, 'ros'); }
function liveUp(str, key, fmt) {
  let sec = parseRosDuration(str);
  if (sec === null) return esc(str || '—');
  let at = Date.now();
  if (key) {
    const prev = liveBase.get(key);
    if (prev) {
      const cur = prev.sec + (at - prev.at) / 1000;
      // selisih kecil (<=2 dtk) = hanya jitter polling: teruskan hitungan lama, jangan mundur
      if (Math.abs(cur - sec) <= 2) { sec = prev.sec; at = prev.at; }
    }
    liveBase.set(key, { sec, at });
  }
  const tmp = { dataset: { fmt: fmt || '' } };
  return `<span class="live-up" data-sec="${sec}" data-at="${at}"${fmt ? ` data-fmt="${fmt}"` : ''}>${liveFmt(tmp, sec + (Date.now() - at) / 1000)}</span>`;
}
// Cek tiap 150 ms (bukan 1000 ms) dan tulis hanya bila teks berubah: detik berganti tepat waktu,
// tidak ada detik yang terlewat/tertahan akibat timer 1 detik yang meleset.
setInterval(() => {
  if (document.hidden) return;
  const now = Date.now();
  document.querySelectorAll('.live-up').forEach((el) => {
    const t = liveFmt(el, Number(el.dataset.sec) + (now - Number(el.dataset.at)) / 1000);
    if (el.textContent !== t) el.textContent = t;
  });
}, 150);

function applyRole(u) {
  window.pulseUser = { role: u.role || 'admin', regions: u.regions || [], username: u.username || '', email: u.email || '', phone: u.phone || '', owner: !!u.owner };
  try { loadSecurity(); } catch (e) { /* abaikan */ }
  const op = window.pulseUser.role === 'operator';
  document.body.classList.toggle('role-operator', op);
  const regAdmin = window.pulseUser.role === 'admin' && !window.pulseUser.owner && window.pulseUser.regions.length > 0;
  window.pulseUser.regionAdmin = regAdmin;
  // Admin wilayah hanya boleh membuat akun operator di wilayahnya sendiri
  const roleSel = $('#newUserRole');
  if (roleSel) {
    if (regAdmin) {
      Array.from(roleSel.options).forEach((o) => { if (o.value !== 'operator') o.remove(); });
      const lbl = $('#newUserRegionsField > span'); if (lbl) lbl.textContent = 'Wilayah operator (pilih dari wilayah Anda: ' + window.pulseUser.regions.join(', ') + ')';
    }
  }
  document.body.classList.toggle('role-regadmin', regAdmin);
  const chip = $('#userChip');
  if (chip && u.username) {
    chip.hidden = false;
    $('#userName').textContent = u.username;
    $('#userAvatar').textContent = String(u.username).trim().charAt(0).toUpperCase() || 'U';
  }
  const badge = $('#roleBadge');
  if (badge) {
    badge.hidden = false;
    const regTxt = window.pulseUser.regions.length ? ` · ${window.pulseUser.regions.join(', ')}` : '';
    badge.textContent = op ? `Operator${regTxt}` : (window.pulseUser.owner ? `Owner${regTxt}` : (regAdmin ? `Admin Wilayah${regTxt}` : 'Admin'));
  }
  // kalau tab aktif disembunyikan untuk operator, kembali ke Overview
  const active = $('.tab.active');
  if (op && active && active.hasAttribute('data-admin-only')) $('.tab[data-tab="overview"]').click();
  if (regAdmin && active && /^(wa-api|wa-template)$/.test(active.dataset.tab || '')) $('.tab[data-tab="overview"]').click();
}

async function loadRole() {
  try {
    const s = await fetch('/api/auth/session').then((r) => r.json());
    if (s.authenticated) applyRole(s);
  } catch (e) { /* biarkan default */ }
}

async function checkAppAuth() {
  try {
    const s = await fetch('/api/auth/session').then((r) => r.json());
    if (s.authenticated) {
      applyRole(s);
      checkMikrotikSession();
    } else {
      showAppAuth(s.needsSetup);
    }
  } catch (e) {
    showAppAuth(false);
  }
}

function hideSplash() {
  try { if (window.PulseSplash && typeof window.PulseSplash.hide === 'function') window.PulseSplash.hide(); } catch (e) { /* splash opsional */ }
}

// ---- Captcha (login & pendaftaran) ----
const authCaptcha = {
  login: { id: '', token: '', verifying: false, timer: null },
  reg: { id: '', token: '', verifying: false, timer: null },
};
let authMode = 'login';

function updateAuthButtons() {
  const loginBtn = $('#appAuthSubmit');
  if (loginBtn && !loginBtn.dataset.busy) loginBtn.disabled = !appAuthNeedsSetup && !authCaptcha.login.token;
  const regBtn = $('#authRegisterSubmit');
  if (regBtn && !regBtn.dataset.busy) regBtn.disabled = !authCaptcha.reg.token;
}

async function loadCaptcha(kind) {
  const st = authCaptcha[kind];
  clearTimeout(st.timer);
  st.id = ''; st.token = ''; st.verifying = false;
  const okEl = $('#' + kind + 'CaptchaOk');
  const errEl = $('#' + kind + 'CaptchaErr');
  const img = $('#' + kind + 'CaptchaImg');
  const inp = $('#' + kind + 'CaptchaInput');
  if (okEl) okEl.hidden = true;
  if (errEl) errEl.textContent = '';
  if (inp) { inp.value = ''; inp.disabled = false; inp.classList.remove('is-ok', 'is-bad'); }
  if (!img) return;
  img.style.opacity = '0.4';
  try {
    const r = await fetch('/api/auth/captcha', { cache: 'no-store' }).then((x) => x.json());
    if (r && r.ok) { st.id = r.id; img.src = r.image; }
    else if (errEl) errEl.textContent = 'Gagal memuat captcha.';
  } catch (e) {
    if (errEl) errEl.textContent = 'Gagal memuat captcha.';
  } finally { img.style.opacity = ''; }
  updateAuthButtons();
}

function scheduleCaptchaVerify(kind) {
  const st = authCaptcha[kind];
  if (st.token) return;
  clearTimeout(st.timer);
  const inp = $('#' + kind + 'CaptchaInput');
  const errEl = $('#' + kind + 'CaptchaErr');
  if (!inp) return;
  inp.classList.remove('is-bad');
  if (errEl) errEl.textContent = '';
  if (!inp.value.trim()) return;
  st.timer = setTimeout(() => verifyCaptcha(kind), 550);
}

async function verifyCaptcha(kind) {
  const st = authCaptcha[kind];
  if (st.token || st.verifying || !st.id) return;
  const inp = $('#' + kind + 'CaptchaInput');
  const errEl = $('#' + kind + 'CaptchaErr');
  const okEl = $('#' + kind + 'CaptchaOk');
  const val = inp ? inp.value.trim() : '';
  if (!val) return;
  st.verifying = true;
  try {
    const r = await fetch('/api/auth/captcha/verify', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: st.id, answer: val }),
    }).then((x) => x.json());
    if (r && r.ok) {
      st.token = r.token;
      if (inp) { inp.disabled = true; inp.classList.add('is-ok'); }
      if (okEl) okEl.hidden = false;
      if (errEl) errEl.textContent = '';
    } else {
      if (errEl) errEl.textContent = (r && r.error) || 'Jawaban captcha salah.';
      if (inp) inp.classList.add('is-bad');
    }
  } catch (e) {
    if (errEl) errEl.textContent = 'Tidak bisa memverifikasi captcha.';
  } finally {
    st.verifying = false;
    updateAuthButtons();
  }
}

function setAuthMode(mode) {
  if (appAuthNeedsSetup) mode = 'login';
  authMode = mode;
  const lp = $('#authLoginPane'), rp = $('#authRegisterPane'), fp = $('#authForgotPane');
  if (lp) lp.hidden = mode !== 'login';
  if (rp) rp.hidden = mode !== 'register';
  if (fp) fp.hidden = mode !== 'forgot';
  const sw = $('#authSwitchToRegister');
  if (sw) sw.hidden = mode !== 'login' || appAuthNeedsSetup;
  const setText = (sel, txt) => { const el = $(sel); if (el) el.textContent = txt; };
  if (appAuthNeedsSetup) {
    setText('#appAuthSub', 'buat akun admin');
    setText('#appAuthTitle', 'Buat Akun Admin');
    setText('#appAuthLead', 'Akun pertama otomatis menjadi owner (email & WhatsApp tidak wajib)');
    setText('#appAuthSubmit', 'Buat Akun');
  } else if (mode === 'register') {
    setText('#appAuthSub', 'daftar akun');
    setText('#appAuthTitle', 'Daftar Akun Baru');
    setText('#appAuthLead', 'Isi data berikut, lalu tunggu persetujuan owner/admin.');
    if (!authCaptcha.reg.id) loadCaptcha('reg');
  } else if (mode === 'forgot') {
    setText('#appAuthSub', 'bantuan masuk');
    setText('#appAuthTitle', 'Lupa Password');
    setText('#appAuthLead', 'Langkah reset password akun Anda');
  } else {
    setText('#appAuthSub', 'masuk akun');
    setText('#appAuthTitle', 'Login ke Billing Radius');
    setText('#appAuthLead', 'Masuk dengan akun terdaftar untuk melanjutkan');
    setText('#appAuthSubmit', 'Login');
    if (!appAuthNeedsSetup && !authCaptcha.login.id) loadCaptcha('login');
  }
  updateAuthButtons();
}

function showAppAuth(needsSetup) {
  hideSplash();
  appAuthNeedsSetup = !!needsSetup;
  $('#appAuthOverlay').classList.remove('hidden');
  $('#app').classList.add('app-hidden');
  const sn = $('#appAuthSetupNotice'); if (sn) sn.hidden = !appAuthNeedsSetup;
  const captchaBox = $('#loginCaptchaBox'); if (captchaBox) captchaBox.hidden = appAuthNeedsSetup;
  const rememberRow = $('#appAuthRemember') ? $('#appAuthRemember').closest('.auth-row') : null;
  if (rememberRow) rememberRow.hidden = appAuthNeedsSetup;
  try {
    const saved = localStorage.getItem('pulse.username');
    if (saved && !$('#appAuthUsername').value) { $('#appAuthUsername').value = saved; $('#appAuthRemember').checked = true; }
  } catch (e) { /* localStorage tidak tersedia */ }
  setAuthMode('login');
}

$('#appAuthEye').addEventListener('click', () => {
  const inp = $('#appAuthPassword');
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  $('#appAuthEye').setAttribute('aria-label', show ? 'Sembunyikan password' : 'Tampilkan password');
});
$$('.pw-eye[data-pw-eye]').forEach((btn) => btn.addEventListener('click', () => {
  const inp = document.getElementById(btn.dataset.pwEye);
  if (!inp) return;
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  btn.setAttribute('aria-label', show ? 'Sembunyikan password' : 'Tampilkan password');
}));
['login', 'reg'].forEach((kind) => {
  const inp = $('#' + kind + 'CaptchaInput');
  if (inp) inp.addEventListener('input', () => scheduleCaptchaVerify(kind));
  const rf = $('#' + kind + 'CaptchaRefresh');
  if (rf) rf.addEventListener('click', () => loadCaptcha(kind));
});
if ($('#authRegisterBtn')) $('#authRegisterBtn').addEventListener('click', () => setAuthMode('register'));
if ($('#authLoginBack')) $('#authLoginBack').addEventListener('click', () => setAuthMode('login'));
if ($('#appAuthForgotBtn')) $('#appAuthForgotBtn').addEventListener('click', () => setAuthMode('forgot'));
if ($('#authForgotBack')) $('#authForgotBack').addEventListener('click', () => setAuthMode('login'));

$('#authRegisterSubmit').addEventListener('click', async () => {
  const btn = $('#authRegisterSubmit');
  const msgEl = $('#authRegisterMsg');
  msgEl.style.color = 'var(--danger)';
  msgEl.textContent = '';
  const username = $('#regUsername').value.trim();
  const email = $('#regEmail').value.trim();
  const phone = $('#regPhone').value.trim();
  const password = $('#regPassword').value;
  const password2 = $('#regPassword2').value;
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) { msgEl.textContent = 'Username 3-32 karakter (huruf, angka, titik, garis bawah, strip).'; $('#regUsername').focus(); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { msgEl.textContent = 'Format email tidak valid.'; $('#regEmail').focus(); return; }
  if (password.length < 6) { msgEl.textContent = 'Password minimal 6 karakter.'; $('#regPassword').focus(); return; }
  if (password !== password2) { msgEl.textContent = 'Konfirmasi password tidak sama.'; $('#regPassword2').focus(); return; }
  if (!authCaptcha.reg.token) { msgEl.textContent = 'Selesaikan verifikasi captcha terlebih dahulu.'; return; }
  btn.dataset.busy = '1'; btn.disabled = true; btn.textContent = 'Mendaftar...';
  try {
    const res = await fetch('/api/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, email, phone, password, captchaToken: authCaptcha.reg.token }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      msgEl.style.color = 'var(--ok, #15803d)';
      msgEl.textContent = data.message || 'Pendaftaran berhasil. Tunggu persetujuan owner/admin.';
      ['regUsername', 'regEmail', 'regPhone', 'regPassword', 'regPassword2'].forEach((id) => { const el = $('#' + id); if (el) el.value = ''; });
      const loginUser = $('#appAuthUsername'); if (loginUser) loginUser.value = username;
      authCaptcha.reg.token = ''; authCaptcha.reg.id = '';
      const inp = $('#regCaptchaInput'); if (inp) { inp.classList.remove('is-ok'); inp.value = ''; }
      const okEl = $('#regCaptchaOk'); if (okEl) okEl.hidden = true;
      loadCaptcha('reg');
      setTimeout(() => { if (authMode === 'register') { setAuthMode('login'); const e = $('#appAuthError'); if (e) { e.style.color = 'var(--ok, #15803d)'; e.textContent = data.message || 'Pendaftaran berhasil. Tunggu persetujuan owner/admin.'; } } }, 1800);
    } else {
      msgEl.textContent = (data && data.error) || 'Pendaftaran gagal.';
      if (data && data.captchaRequired) loadCaptcha('reg');
    }
  } catch (e) {
    msgEl.textContent = 'Tidak bisa menghubungi server aplikasi.';
  } finally {
    delete btn.dataset.busy; btn.textContent = 'Daftar Akun Baru'; updateAuthButtons();
  }
});

function hideAppAuth() {
  $('#appAuthOverlay').classList.add('hidden');
}

$('#appAuthForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#appAuthSubmit');
  const errEl = $('#appAuthError');
  errEl.style.color = '';
  errEl.textContent = '';
  if (!appAuthNeedsSetup && !authCaptcha.login.token) {
    errEl.textContent = 'Selesaikan verifikasi captcha terlebih dahulu.';
    return;
  }
  btn.dataset.busy = '1';
  btn.disabled = true;

  const payload = {
    username: $('#appAuthUsername').value.trim(),
    password: $('#appAuthPassword').value,
  };
  if (!appAuthNeedsSetup) payload.captchaToken = authCaptcha.login.token;
  const otp = ($('#appAuth2fa') && $('#appAuth2fa').value.trim()) || '';
  if (otp) payload.code = otp;
  const endpoint = appAuthNeedsSetup ? '/api/auth/setup' : '/api/auth/login';

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (data.ok) {
      try {
        if ($('#appAuthRemember').checked) localStorage.setItem('pulse.username', payload.username);
        else localStorage.removeItem('pulse.username');
      } catch (e) { /* abaikan */ }
      $('#appAuthPassword').value = '';
      if ($('#appAuth2fa')) $('#appAuth2fa').value = '';
      if ($('#appAuth2faWrap')) $('#appAuth2faWrap').hidden = true;
      hideAppAuth();
      await loadRole();
      checkMikrotikSession();
    } else if (data.twoFactorRequired) {
      if ($('#appAuth2faWrap')) $('#appAuth2faWrap').hidden = false;
      if ($('#appAuth2fa')) $('#appAuth2fa').focus();
      errEl.textContent = data.error === '2fa_required' ? 'Masukkan kode 2FA dari aplikasi authenticator.' : (data.error || 'Kode 2FA salah.');
      if (data.captchaRequired) loadCaptcha('login');
    } else {
      errEl.textContent = data.error || 'Gagal masuk.';
      if (!appAuthNeedsSetup) loadCaptcha('login');
    }
  } catch (err) {
    errEl.textContent = 'Tidak bisa menghubungi server aplikasi.';
    if (!appAuthNeedsSetup) loadCaptcha('login');
  } finally {
    delete btn.dataset.busy;
    btn.textContent = appAuthNeedsSetup ? 'Buat Akun' : 'Login';
    updateAuthButtons();
  }
});

// ---------- Auth: koneksi MikroTik (tahap 2, per router) ----------
// Layar pilih router sudah dihapus: setelah login akun, pengguna langsung masuk
// aplikasi dan memilih router lewat pemilih router di kartu Status Server dashboard.
async function autoConnectFirstRouter() {
  try {
    const res = await fetch('/api/routers').then((r) => r.json());
    const list = (res && res.data) || [];
    const pick = list.find((r) => r.enabled !== false && r.id === res.active) || list.find((r) => r.enabled !== false);
    if (!pick) {
      const dot = $('#connStatus .dot'), txt = $('#connStatus .conn-text');
      if (dot) dot.className = 'dot';
      if (txt) txt.textContent = 'Belum ada router';
      return false;
    }
    const dot = $('#connStatus .dot'), txt = $('#connStatus .conn-text');
    if (dot) dot.className = 'dot dot--pending';
    if (txt) txt.textContent = 'menghubungkan...';
    const r = await fetch(`/api/routers/${encodeURIComponent(pick.id)}/connect`, { method: 'POST' });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d && d.ok) return true;
    const msg = (d && d.error) || 'Router tidak bisa dihubungi.';
    if (dot) dot.className = 'dot dot--bad';
    if (txt) txt.textContent = 'gagal terhubung';
    if (window.pulseToast) window.pulseToast(msg, 'error');
    return false;
  } catch (e) { return false; }
}

async function checkMikrotikSession() {
  try {
    const s = await fetch('/api/session').then((r) => r.json());
    showApp();
    if (s.authenticated) { startPolling(); return; }
    // Setelah login / refresh / server restart: otomatis sambung ke router aktif
    // (atau router aktif pertama) supaya dashboard tidak kosong menunggu koneksi.
    const ok = await autoConnectFirstRouter();
    if (ok) startPolling();
    else await loadDashRouters();
  } catch (e) {
    showApp();
  }
}

function showApp() {
  hideSplash();
  $('#appAuthOverlay').classList.add('hidden');
  $('#app').classList.remove('app-hidden');
  // Pulihkan tab terakhir setelah refresh / login.
  try { setTimeout(pulseRestoreTab, 0); setTimeout(pulseRestoreTab, 250); setTimeout(pulseRestoreTab, 800); } catch (e) { /* abaikan */ }
}
// ---------- Modal Tambah / Edit Perangkat MikroTik ----------
async function openRouterModal(router) {
  const edit = !!router;
  const r = router || {};
  const ic = (n, s) => (window.PulseUI ? window.PulseUI.icon(n, s) : '');
  let regionNames = [];
  let regionNote = '';
  let nasData = [];
  try {
    const [resR, nasRes] = await Promise.all([
      fetch('/api/regions'),
      fetch('/api/nas', { credentials: 'same-origin' }).then((x) => x.json()).catch(() => null),
    ]);
    const rr = await resR.json().catch(() => null);
    if (!resR.ok || !rr || rr.ok === false) regionNote = 'Daftar wilayah gagal dimuat' + (rr && (rr.message || rr.error) ? ': ' + (rr.message || rr.error) : ' (HTTP ' + resR.status + ')') + '.';
    regionNames = ((rr && rr.data) || []).map((x) => x.name);
    if (nasRes && nasRes.ok && Array.isArray(nasRes.data)) nasData = nasRes.data;
    // Wilayah milik NAS tetap bisa dipilih walau belum terdaftar di daftar wilayah.
    nasData.forEach((n) => { if (n.region && !regionNames.includes(n.region)) regionNames.push(n.region); });
    if (!regionNote && !regionNames.length) regionNote = 'Belum ada wilayah yang bisa dipilih untuk akun ini. Tambahkan wilayah lewat menu Pengaturan atau buat NAS dengan wilayah terlebih dahulu.';
  } catch (e) { regionNote = 'Daftar wilayah gagal dimuat: tidak bisa menghubungi server aplikasi.'; }
  if (r.region && !regionNames.includes(r.region)) regionNames.push(r.region);
  const scoped = window.pulseUser && (window.pulseUser.role === 'operator' || (window.pulseUser.regions || []).length > 0);

  // Mode koneksi: router lama ber-host privat (tanpa connectionMode) dianggap mode VPN.
  const privHost = (h) => /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) || /^127\./.test(h) || h === 'localhost';
  const inferNas = (x) => {
    const t = String(x.vpnType || x.nasVpn || '').toLowerCase();
    if (t) return t;
    const h = String(x.host || '');
    if (/^10\.91\.0\./.test(h)) return 'openvpn';
    if (/^10\.88\.0\./.test(h)) return 'wireguard';
    if (/^10\.90\.0\./.test(h)) return 'softether';
    return '';
  };
  const initMode = edit
    ? ((String(r.connectionMode || '').toLowerCase() === 'vpn' || (!r.connectionMode && privHost(String(r.host || '')))) ? 'vpn' : 'public')
    : 'vpn';
  const initNasId = edit ? String(r.nasId || '') : '';
  const legacyVpnType = edit && initMode === 'vpn' && !initNasId ? String(r.vpnType || r.nasVpn || inferNas(r) || '').toLowerCase() : '';
  const row = (id, label, val, ph) => `<label class="ui-f"><span class="ui-fl">${label}</span><span class="ui-in">${ic('sliders', 17)}<input type="text" id="${id}" value="${esc(val == null ? '' : val)}" placeholder="${esc(ph || '')}" autocomplete="off"/></span></label>`;

  const ov = document.createElement('div');
  ov.className = 'mod-overlay rt-ov';
  ov.style.zIndex = '4000';
  ov.innerHTML = `<div class="mod-dialog rt-modal" role="dialog" aria-modal="true" aria-labelledby="rmTitle">
    <header class="rt-mhead">
      <span class="ui-hico rt-hico">${ic('server', 20)}</span>
      <div class="rt-mttl">
        <h3 id="rmTitle">${edit ? 'Edit Perangkat MikroTik' : 'Tambah Perangkat MikroTik'}</h3>
        <p>${edit ? 'Perbarui data perangkat dan koneksi MikroTik' : 'Tambahkan perangkat Mikrotik baru ke sistem'}</p>
      </div>
      <button class="mod-x" type="button" aria-label="Tutup">${ic('x', 18)}</button>
    </header>
    <div class="mod-body">
      <div class="ui-grid rt-fgrid">
        <label class="ui-f"><span class="ui-fl">Nama Perangkat <em>*</em></span><span class="ui-in">${ic('router', 17)}<input type="text" id="rmLabel" value="${esc(r.label || '')}" placeholder="Contoh: Router Kantor" autocomplete="off"/></span></label>
        <label class="ui-f"><span class="ui-fl">Username <em>*</em></span><span class="ui-in">${ic('user', 17)}<input type="text" id="rmUser" value="${esc(r.user || '')}" placeholder="Username MikroTik" autocomplete="off"/></span></label>
        <label class="ui-f"><span class="ui-fl">NAS VPN <em>*</em></span>
          <select id="rmNas" aria-label="NAS VPN"><option value="">Memuat NAS…</option></select>
          <p class="ui-hint" id="rmNasHint">Pilih NAS untuk tunnel router ini.</p>
        </label>
        <label class="ui-f"><span class="ui-fl">Password <em>*</em></span>
          <span class="ui-in">${ic('lock', 17)}<input type="password" id="rmPass" value="" placeholder="${edit && r.hasPassword ? 'Kosongkan jika tidak diubah' : 'Password MikroTik'}" autocomplete="new-password"/><button type="button" class="ui-eye" id="rmEye" aria-label="Tampilkan atau sembunyikan password" title="Tampilkan password">${ic('eye', 17)}</button></span>
        </label>
        <div class="ui-f full">
          <span class="ui-fl">Mode Koneksi <em>*</em></span>
          <div class="rt-modes" role="radiogroup" aria-label="Mode Koneksi">
            <label class="rt-mode"><input type="radio" name="rmMode" value="public" ${initMode === 'public' ? 'checked' : ''}/><span class="rt-mode-ic">${ic('globe', 17)}</span><span class="rt-mode-tx"><b>IP Public</b><small>Router punya IP publik / domain sendiri</small></span></label>
            <label class="rt-mode"><input type="radio" name="rmMode" value="vpn" ${initMode === 'vpn' ? 'checked' : ''}/><span class="rt-mode-ic">${ic('shield', 17)}</span><span class="rt-mode-tx"><b>VPN</b><small>Lewat tunnel VPN Pulse (disarankan)</small></span></label>
          </div>
          <p class="ui-hint">Pilih mode koneksi untuk router Mikrotik ini</p>
        </div>
        <label class="ui-f"><span class="ui-fl">Deskripsi</span><span class="ui-in">${ic('edit', 17)}<input type="text" id="rmDesc" value="${esc(r.description || '')}" placeholder="Opsional" autocomplete="off"/></span></label>
        <label class="ui-f"><span class="ui-fl">IP Address <em>*</em></span><span class="ui-in" id="rmHostWrap">${ic('globe', 17)}<input type="text" id="rmHost" value="${esc(r.host || '')}" placeholder="${initMode === 'vpn' ? 'Terisi otomatis dari NAS' : '203.0.113.10 atau router.contoh.id'}" autocomplete="off"/></span><p class="ui-hint" id="rmHostHint">IP Address terisi otomatis dari NAS yang dipilih</p></label>
        <label class="ui-f"><span class="ui-fl">Wilayah <em>*</em></span>
          <select id="rmRegion" aria-label="Wilayah"><option value="">Pilih wilayah</option>${regionNames.map((n) => `<option value="${esc(n)}" ${n === r.region ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>
          ${regionNote ? `<small class="ui-hint rt-err">${esc(regionNote)}</small>` : ''}
        </label>
        <label class="ui-f"><span class="ui-fl">Port API <em>*</em></span><span class="ui-in">${ic('network', 17)}<input type="number" id="rmPort" value="${esc(r.port || (r.ssl ? 8729 : 8728))}" min="1" max="65535" inputmode="numeric" placeholder="8728"/></span></label>
      </div>
      <div class="rt-warn">${ic('shield', 18)}<p><b>Peringatan Keamanan:</b> Gunakan akun mikrotik dengan akses <b>read-only</b> untuk mengurangi risiko keamanan. Jangan gunakan akun dengan hak akses penuh (read-write).</p></div>
      <details class="mod-adv rt-adv">
        <summary>Pengaturan lanjutan ${edit ? '' : '(opsional)'}</summary>
        <div class="ui-grid rt-fgrid">
          ${row('rmAcsUrl', 'ACS NBI URL (opsional)', r.acsUrl, 'http://127.0.0.1:7557')}
          ${row('rmAcsUser', 'ACS User (opsional)', r.acsUser, '')}
          <label class="ui-f"><span class="ui-fl">ACS Password (opsional)</span><span class="ui-in">${ic('lock', 17)}<input type="password" id="rmAcsPass" value="" placeholder="${edit && r.hasAcsPassword ? '(kosongkan agar tidak berubah)' : ''}" autocomplete="new-password"/></span></label>
          ${row('rmTtl', 'TTL PPPoE (opsional)', r.ttlPppoe, 'contoh: 64')}
          ${row('rmPortal', 'Portal Isolir (opsional)', r.portalIsolir, 'http://portal.contoh.id/isolir')}
          ${row('rmIsolir', 'Profil Isolir (opsional)', r.isolirProfile, 'otomatis')}
          <label class="checkbox-field"><input type="checkbox" id="rmSsl" ${r.ssl ? 'checked' : ''}/><span>Gunakan API-SSL</span></label>
          <label class="checkbox-field"><input type="checkbox" id="rmEnabled" ${r.enabled === false ? '' : 'checked'}/><span>Aktif — ikut billing &amp; sinkronisasi</span></label>
        </div>
        <p class="mod-note" style="margin:8px 0 0">Router sebaiknya memakai jalur VPN Pulse lewat NAS atau IP publik sendiri. Jangan memakai VPN pihak ketiga.</p>
      </details>
      <p class="mod-msg" id="rmMsg"></p>
    </div>
    <footer>
      ${edit ? '<button type="button" class="btn-collapse" id="rmTtlApply" title="Pasang aturan TTL di router ini">Terapkan TTL</button>' : ''}
      <button type="button" class="btn-collapse" id="rmCancel">Batal</button>
      <button type="button" class="btn-login rt-submit" id="rmSave">${ic(edit ? 'save' : 'plus', 16)}<span>${edit ? 'Simpan Perubahan' : 'Tambah Perangkat'}</span></button>
    </footer>
  </div>`;
  document.body.appendChild(ov);
  const q = (sel) => ov.querySelector(sel);
  const close = () => { if (window.PulseUI) window.PulseUI.closeMenu(); ov.remove(); };
  q('.mod-x').onclick = close; q('#rmCancel').onclick = close;
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });

  // ---- NAS & mode koneksi ----
  const nasSel = q('#rmNas'), hostIn = q('#rmHost'), portIn = q('#rmPort');
  const nasHint = q('#rmNasHint'), hostHint = q('#rmHostHint'), hostWrap = q('#rmHostWrap');
  let lastPublicHost = initMode === 'public' ? String(r.host || '') : '';
  const curMode = () => (q('input[name="rmMode"]:checked') || {}).value || 'vpn';
  const nasById = (id) => nasData.find((n) => n.id === id) || null;
  const nasValInfo = () => {
    const v = String(nasSel.value || '');
    if (v.indexOf('__legacy__:') === 0) return { legacy: true, type: v.slice(11).toLowerCase(), nas: null };
    return { legacy: false, type: '', nas: nasById(v) };
  };
  const nasUsedByOthers = (n) => (n && n.linkedRouters ? n.linkedRouters : []).filter((x) => x.id !== r.id);

  function syncMode() {
    const m = curMode();
    if (m === 'vpn') {
      nasSel.disabled = false;
      const info = nasValInfo();
      if (info.legacy) {
        hostIn.value = edit && initMode === 'vpn' ? String(r.host || '') : '';
        hostIn.dataset.auto = '0';
        hostIn.readOnly = true;
        hostWrap.classList.add('is-off');
        hostHint.textContent = 'Memakai akun VPN lama router ini. Pilih NAS untuk memakai NAS mandiri.';
        nasHint.textContent = 'Mode VPN lama: akun tunnel tetap dikelola dari router ini.';
        nasHint.classList.remove('rt-err');
        return;
      }
      const picked = info.nas;
      if (picked && picked.address) {
        hostIn.value = picked.address;
        const regSel = q('#rmRegion');
        if (picked.region && regSel && Array.from(regSel.options).some((o) => o.value === picked.region)) regSel.value = picked.region;
      } else {
        hostIn.value = '';
      }
      hostIn.dataset.auto = '1';
      hostIn.readOnly = true;
      hostWrap.classList.add('is-off');
      hostHint.textContent = 'IP Address terisi otomatis dari alamat tunnel NAS yang dipilih.';
      if (picked) {
        const linkedHere = (picked.linkedRouters || []).some((x) => x.id === r.id);
        const bits = [String(picked.protocol || 'openvpn').toUpperCase(), picked.region || 'tanpa wilayah'];
        bits.push(linkedHere ? 'terhubung ke router ini' : (picked.online ? 'Online' : 'Offline'));
        if (picked.address) bits.push('tunnel ' + picked.address);
        if (picked.description) bits.push(picked.description);
        nasHint.textContent = bits.join(' · ');
        nasHint.classList.toggle('rt-err', !picked.online && !linkedHere);
      } else {
        nasHint.textContent = nasData.length ? 'Pilih NAS untuk tunnel router ini.' : 'Belum ada NAS. Buat NAS terlebih dahulu di menu NAS.';
        nasHint.classList.toggle('rt-err', !nasData.length);
      }
    } else {
      nasSel.disabled = true;
      hostIn.readOnly = false;
      hostWrap.classList.remove('is-off');
      const cur = String(hostIn.value || '').trim();
      if (privHost(cur) && (hostIn.dataset.auto === '1' || !edit)) hostIn.value = lastPublicHost || '';
      hostHint.textContent = 'Isi IP publik atau domain router MikroTik yang bisa dijangkau dari server Pulse.';
      nasHint.textContent = 'Mode IP Public tidak memakai NAS/VPN.';
      nasHint.classList.remove('rt-err');
    }
  }
  nasSel.addEventListener('change', () => { hostIn.dataset.auto = '1'; syncMode(); });
  hostIn.addEventListener('input', () => { hostIn.dataset.auto = '0'; if (curMode() === 'public') lastPublicHost = hostIn.value; });
  portIn.addEventListener('input', () => { portIn.dataset.touched = '1'; });
  ov.querySelectorAll('input[name="rmMode"]').forEach((rd) => rd.addEventListener('change', syncMode));
  q('#rmSsl').addEventListener('change', (e) => {
    if (portIn.dataset.touched === '1') return;
    portIn.value = e.target.checked ? '8729' : '8728';
  });
  q('#rmEye').addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    const inp = q('#rmPass'); const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    q('#rmEye').innerHTML = ic(show ? 'eyeOff' : 'eye', 17);
    q('#rmEye').title = show ? 'Sembunyikan password' : 'Tampilkan password';
  });

  function fillNasOptions() {
    const opts = ['<option value="">Pilih NAS</option>'];
    if (legacyVpnType) opts.push(`<option value="__legacy__:${esc(legacyVpnType)}">Akun VPN lama router ini (${esc(legacyVpnType.toUpperCase())}) — tetap pakai</option>`);
    nasData.forEach((n) => {
      const others = nasUsedByOthers(n);
      const unavailable = others.length > 0 || !n.address;
      const extra = others.length
        ? ` (dipakai ${others.map((x) => x.label || x.host || 'router').join(', ')})`
        : (!n.address ? ' (tanpa alamat tunnel)' : '');
      const sub = [String(n.protocol || 'openvpn').toUpperCase(), n.region || '', n.serverIp || '', n.address || '', n.online ? 'Online' : 'Offline'].filter(Boolean).join(' · ');
      opts.push(`<option value="${esc(n.id)}" data-sub="${esc(sub)}"${unavailable ? ' disabled' : ''}>${esc(n.name || n.id)} — ${esc(n.region || 'tanpa wilayah')}${esc(extra)}</option>`);
    });
    nasSel.innerHTML = opts.join('');
    if (legacyVpnType) {
      nasSel.value = `__legacy__:${legacyVpnType}`;
    } else if (initNasId && nasData.some((n) => n.id === initNasId)) {
      nasSel.value = initNasId;
    } else {
      const first = nasData.find((n) => nasUsedByOthers(n).length === 0 && !!n.address);
      if (first) nasSel.value = first.id;
    }
    syncMode();
  }
  fillNasOptions();

  // ---- Terapkan TTL (khusus edit) ----
  const ttlBtn = q('#rmTtlApply');
  if (ttlBtn) ttlBtn.onclick = async () => {
    const ttl = parseInt(q('#rmTtl').value, 10);
    const msg = q('#rmMsg');
    if (!ttl || ttl < 1 || ttl > 255) { msg.className = 'mod-msg err'; msg.textContent = 'Isi TTL antara 1 dan 255.'; return; }
    if (!(await pulseConfirm('Aturan TTL buatan Pulse (comment PULSE-TTL-PPPOE) akan diganti. Perubahan langsung diterapkan ke MikroTik.', { title: `Pasang aturan TTL ${ttl}?`, okLabel: 'Terapkan' }))) return;
    ttlBtn.disabled = true; ttlBtn.textContent = 'Menerapkan…';
    try {
      const res = await fetch(`/api/routers/${encodeURIComponent(r.id)}/ttl`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ttl }),
      }).then((x) => x.json());
      if (!res.ok) throw new Error(res.error || 'Gagal menerapkan TTL.');
      msg.className = 'mod-msg ok'; msg.textContent = res.message || `TTL ${ttl} diterapkan.`;
      if (routersLoaded) loadRoutersTable();
    } catch (e) {
      msg.className = 'mod-msg err'; msg.textContent = e.message || 'Gagal menerapkan TTL.';
    } finally { ttlBtn.disabled = false; ttlBtn.textContent = 'Terapkan TTL'; }
  };

  // ---- Simpan ----
  q('#rmSave').onclick = async () => {
    const msg = q('#rmMsg'); msg.className = 'mod-msg err'; msg.textContent = '';
    const m = curMode();
    const info = m === 'vpn' ? nasValInfo() : { legacy: false, type: '', nas: null };
    const nasIdVal = m === 'vpn' && info.nas ? info.nas.id : '';
    const nasKind = m === 'vpn' ? (info.legacy ? info.type : (info.nas ? String(info.nas.protocol || 'openvpn').toLowerCase() : '')) : '';
    const body = {
      label: q('#rmLabel').value.trim(), region: q('#rmRegion').value.trim(), host: hostIn.value.trim(),
      user: q('#rmUser').value.trim(), password: q('#rmPass').value,
      port: portIn.value ? parseInt(portIn.value, 10) : undefined,
      ssl: q('#rmSsl').checked, enabled: q('#rmEnabled').checked,
      acsUrl: q('#rmAcsUrl').value.trim(), acsUser: q('#rmAcsUser').value.trim(), acsPassword: q('#rmAcsPass').value,
      ttlPppoe: q('#rmTtl').value.trim(), portalIsolir: q('#rmPortal').value.trim(), isolirProfile: q('#rmIsolir').value.trim(),
      description: q('#rmDesc').value.trim(),
      connectionMode: m, nasId: m === 'vpn' ? nasIdVal : '',
      nasVpn: m === 'vpn' ? nasKind : '', vpnType: m === 'vpn' ? nasKind : '',
    };
    if (!body.label || !body.user) { msg.textContent = 'Nama perangkat dan username wajib diisi.'; return; }
    if (!edit && !body.password) { msg.textContent = 'Password MikroTik wajib diisi.'; return; }
    if (m === 'vpn') {
      if (!body.region) { msg.textContent = 'Pilih wilayah router.'; return; }
      if (!info.legacy && !info.nas) {
        msg.textContent = nasData.length ? 'Pilih NAS untuk mode koneksi VPN.' : 'Belum ada NAS. Buat NAS terlebih dahulu di menu NAS.';
        return;
      }
      if (info.nas) {
        if (!info.nas.address) { msg.textContent = 'NAS ini belum memiliki alamat tunnel. Buat NAS baru atau migrasikan ulang.'; return; }
        const others = nasUsedByOthers(info.nas);
        if (others.length) { msg.textContent = `NAS "${info.nas.name || info.nas.id}" sudah dipakai router ${others[0].label || others[0].host || 'lain'}. Satu NAS hanya untuk satu router.`; return; }
      }
      if (info.legacy && !nasKind) { msg.textContent = 'Pilih NAS untuk mode koneksi VPN.'; return; }
    } else {
      if (!body.host) { msg.textContent = 'IP Address wajib diisi untuk mode IP Public.'; return; }
      if (/^https?:\/\//i.test(body.host) || /[\/\s]/.test(body.host)) { msg.textContent = 'IP Address diisi IP atau domain saja, tanpa http://, garis miring, atau spasi.'; return; }
      if (scoped && !body.region) { msg.textContent = 'Pilih wilayah router.'; return; }
    }
    const btn = q('#rmSave'); btn.disabled = true;
    const oldHtml = btn.innerHTML;
    const needVpn = m === 'vpn' && (info.legacy || !nasIdVal);
    btn.innerHTML = ic('refresh', 16) + `<span>${needVpn ? 'Menyiapkan VPN…' : 'Menyimpan…'}</span>`;
    try {
      const res = await fetch(edit ? `/api/routers/${encodeURIComponent(r.id)}` : '/api/routers', {
        method: edit ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }).then((x) => x.json());
      if (!res.ok) { msg.textContent = res.error || 'Gagal menyimpan router.'; btn.disabled = false; btn.innerHTML = oldHtml; return; }
      close();
      if (window.pulseToast) pulseToast(edit ? 'Perangkat diperbarui.' : 'Perangkat MikroTik ditambahkan.', 'success');
      // Langsung sambungkan ke router yang baru disimpan agar dashboard segera terisi.
      let connected = false, connErr = '';
      if (res.data && res.data.id && res.data.enabled !== false) {
        const cr = await fetch(`/api/routers/${encodeURIComponent(res.data.id)}/connect`, { method: 'POST' }).catch(() => null);
        const cd = cr ? await cr.json().catch(() => ({})) : {};
        connected = !!(cr && cr.ok && cd && cd.ok);
        connErr = (cd && cd.error) || '';
        if (!connected && connErr && window.pulseToast) pulseToast('Router tersimpan, namun belum bisa terhubung: ' + connErr, 'error');
      }
      if (routersLoaded) loadRoutersTable();
      if (typeof loadNasPanel === 'function') loadNasPanel();
      if (connected && typeof window.pulseAfterRouterConnect === 'function') window.pulseAfterRouterConnect();
      else if (typeof loadDashRouters === 'function') loadDashRouters();
      // Router yang memakai NAS tidak perlu skrip VPN lagi (akun sudah ada di NAS).
      if (res.vpn && res.vpn.script && !res.vpn.nasId) {
        const label = (res.data && res.data.label) || body.label;
        vpnDownload(res.vpn.filename, res.vpn.script);
        vpnShowScript(`${label} · ${res.vpn.kindName || 'VPN'}`, res.vpn.script, res.vpn.filename);
      }
    } catch (e) {
      msg.textContent = 'Tidak bisa menghubungi server aplikasi.';
      btn.disabled = false; btn.innerHTML = oldHtml;
    }
  };
  q('#rmLabel').focus();
}

// "Keluar": logout akun web sekaligus (otomatis menutup koneksi MikroTik)
$('#logoutBtn').addEventListener('click', async () => {
  stopPolling();
  try { await fetch('/api/auth/logout', { method: 'POST' }); } catch (e) {}
  $('#appAuthPassword').value = '';
  checkAppAuth();
});

function startPolling() {
  if (pollHandle) return;
  loadDashRouters();
  tick();
  pollHandle = setInterval(tick, 3000);
}

function stopPolling() {
  if (pollHandle) { clearInterval(pollHandle); pollHandle = null; }
}

// ---------- Tabs ----------
function pulseActivateTab(tab, opts) {
  if (!tab || !tab.dataset.tab) return;
  const id = tab.dataset.tab;
  // Tutup modal/form yang masih terbuka supaya tidak "nyangkut" saat pindah halaman.
  document.querySelectorAll('.mod-overlay').forEach((el) => el.remove());
  document.body.classList.remove('modal-open');
  $$('.tab').forEach((t) => t.classList.remove('active'));
  $$('.panel').forEach((p) => p.classList.remove('active'));
  tab.classList.add('active');
  const panel = $('#panel-' + id);
  if (panel) panel.classList.add('active');
  const crumb = $('#crumbCurrent');
  if (crumb) crumb.textContent = tab.textContent.replace(/^\d+\s*·\s*/, '');
  if (!opts || opts.persist !== false) {
    try { localStorage.setItem('pulse.tab', id); } catch (e) { /* abaikan */ }
    if (location.hash !== '#' + id) {
      try { history.replaceState(null, '', '#' + id); } catch (e) { location.hash = id; }
    }
  }
}
function pulseRestoreTab() {
  let id = '';
  try {
    id = decodeURIComponent(String(location.hash || '').replace(/^#/, ''));
    if (!id) id = localStorage.getItem('pulse.tab') || '';
  } catch (e) { /* abaikan */ }
  if (!id) id = 'overview';
  let tab = null;
  try { tab = document.querySelector('.tab[data-tab="' + String(id).replace(/"/g, '\\"') + '"]'); } catch (e) { tab = null; }
  if (!tab) {
    // Tab dinamis (modul) mungkin belum selesai dibuat; coba lagi sebentar.
    if (id !== 'overview' && !pulseRestoreTab._retry) {
      pulseRestoreTab._retry = true;
      setTimeout(() => { pulseRestoreTab._retry = false; pulseRestoreTab(); }, 400);
    }
    return false;
  }
  if (getComputedStyle(tab).display === 'none') return false;
  if (!tab.classList.contains('active')) tab.click();
  return true;
}
window.addEventListener('hashchange', () => { if ($('#appAuthOverlay') && $('#appAuthOverlay').classList.contains('hidden')) pulseRestoreTab(); });
$$('.tab').forEach((tab) => {
  // Link navigasi (mis. /monitor) tidak punya data-tab: biarkan browser pindah halaman.
  if (!tab.dataset.tab) return;
  tab.addEventListener('click', () => pulseActivateTab(tab));
});

// ---------- Helpers ----------
function fmtBytes(n) {
  if (n === undefined || n === null || isNaN(n)) return '—';
  n = Number(n);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return n.toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
}

function fmtBps(bps) {
  if (bps === undefined || bps === null || isNaN(bps)) return '0 bps';
  bps = Number(bps);
  const units = ['bps', 'Kbps', 'Mbps', 'Gbps'];
  let i = 0;
  while (bps >= 1000 && i < units.length - 1) { bps /= 1000; i++; }
  return bps.toFixed(i === 0 ? 0 : 2) + ' ' + units[i];
}

function esc(s) {
  if (s === undefined || s === null) return '';
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

async function getJSON(url, opts) {
  const res = await fetch(url, opts);
  let body = null;
  try { body = await res.json(); } catch (e) { body = null; }
  if (res.status === 401) {
    // 401 karena router belum dipilih (bukan sesi akun habis): hentikan polling,
    // pemilih router di dashboard dipakai untuk terhubung. Sesi akun habis ditangani wrapper fetch.
    stopPolling();
    const code = body && body.error;
    if (code !== 'not_logged_in') {
      const dot = $('#connStatus .dot'), txt = $('#connStatus .conn-text');
      if (dot) dot.className = 'dot dot--pending';
      if (txt) txt.textContent = code === 'not_authenticated' ? 'Pilih router' : 'Belum terhubung';
    }
  }
  // Respons bukan JSON (mis. halaman 404 HTML dari server lama) -> tetap kembalikan objek error yang jelas
  if (!body || typeof body !== 'object') body = { ok: false, error: `HTTP ${res.status}` };
  if (!res.ok && body.ok !== false) body.ok = false;
  if (!res.ok && !body.error) body.error = `HTTP ${res.status}`;
  body.httpStatus = res.status;
  return body;
}

// ---------- Connection status + overview ----------
// ---------- Helper Status Server ----------
function setMeter(sel, pct) {
  const el = $(sel); if (!el) return;
  if (pct === null || isNaN(pct)) { el.style.width = '0'; el.className = ''; return; }
  const v = Math.max(0, Math.min(100, pct));
  el.style.width = v + '%';
  el.className = v >= 90 ? 'bad' : v >= 75 ? 'warn' : '';
}
function renderHealth(h) {
  const wrap = $('#ovHealthWrap'), box = $('#ovHealth');
  if (!wrap || !box) return;
  const items = [
    ['Suhu CPU', ['cpu-temperature'], '°C'], ['Suhu Board', ['temperature', 'board-temperature1'], '°C'],
    ['Tegangan', ['voltage'], ' V'], ['Daya', ['power-consumption'], ' W'], ['Kipas', ['fan1-speed'], ' RPM'],
  ];
  const rows = items.map(([label, keys, unit]) => {
    const k = h && keys.find((x) => h[x] !== undefined && h[x] !== '');
    return k ? `<div class="card stat"><span class="stat-label">${esc(label)}</span><span class="stat-value stat-value--sm">${esc(h[k])}${esc(unit)}</span></div>` : '';
  }).join('');
  wrap.hidden = !rows; box.innerHTML = rows;
}

async function refreshStatus() {
  const dot = $('#connStatus .dot');
  const text = $('#connStatus .conn-text');
  try {
    const ep = routerEpoch;
    const s = await getJSON('/api/status');
    if (ep !== routerEpoch) return; // jawaban dari router sebelumnya, abaikan

    if (s.connected) {
      dot.className = 'dot dot--ok';
      text.textContent = 'terhubung';
      $('#ovIdentity').textContent = s.identity || '—';
      const r = s.resource || {};
      const set = (id, v) => { const el = $(id); if (el) el.textContent = (v === undefined || v === null || v === '') ? '—' : v; };
      const ver = $('#ovVersion');
      if (ver) { ver.hidden = !r.version; ver.textContent = r.version || ''; }
      $('#ovUptime').innerHTML = liveUp(r.uptime, 'ov');
      const load = r['cpu-load'];
      set('#ovCpu', load !== undefined ? load + '%' : '');
      setMeter('#ovCpuBar', load !== undefined ? Number(load) : null);
      set('#ovCpuName', r['cpu']);
      set('#ovCpuCount', r['cpu-count']);
      set('#ovCpuFreq', r['cpu-frequency'] ? r['cpu-frequency'] + ' MHz' : '');
      set('#ovArch', r['architecture-name']);
      set('#ovPlatform', r['platform']);
      set('#ovBoard', r['board-name']);
      // Memori & disk: terpakai / total + sisa
      const usage = (idText, idSub, idBar, total, free) => {
        total = Number(total); free = Number(free);
        if (!total || isNaN(free)) { set(idText, ''); set(idSub, ''); setMeter(idBar, null); return; }
        const used = total - free;
        set(idText, `${fmtBytes(used)} / ${fmtBytes(total)}`);
        set(idSub, `Sisa ${fmtBytes(free)}`);
        setMeter(idBar, (used / total) * 100);
      };
      usage('#ovMemUsed', '#ovMem', '#ovMemBar', r['total-memory'], r['free-memory']);
      usage('#ovDiskUsed', '#ovDisk', '#ovDiskBar', r['total-hdd-space'], r['free-hdd-space']);
      // RouterBoard (hanya ada di perangkat RouterBOARD asli)
      const rb = s.routerboard;
      const show = (boxId, valId, v) => { const b = $(boxId); if (!b) return; b.hidden = !v; if (v) $(valId).textContent = v; };
      show('#ovModelBox', '#ovModel', rb && (rb.model || rb['serial-number']) ? [rb.model, rb['serial-number']].filter(Boolean).join(' · ') : '');
      show('#ovFwBox', '#ovFirmware', rb && rb['current-firmware'] ? rb['current-firmware'] + (rb['upgrade-firmware'] && rb['upgrade-firmware'] !== rb['current-firmware'] ? ` (tersedia ${rb['upgrade-firmware']})` : '') : '');
      renderHealth(s.health);
      set('#ovBuild', r['build-time']);
      set('#ovChecked', new Date(s.checkedAt || Date.now()).toLocaleTimeString('id-ID', { hour12: false }));
    } else {
      dot.className = 'dot dot--bad';
      text.textContent = 'gagal terhubung';
    }
  } catch (err) {
    dot.className = 'dot dot--bad';
    text.textContent = 'server tidak merespons';
  }
}

// ---------- Pulse strip (aggregate throughput sparkline) ----------
const pulseHistory = [];
const PULSE_MAX_POINTS = 60;

function pushPulse(totalBps) {
  pulseHistory.push(totalBps);
  if (pulseHistory.length > PULSE_MAX_POINTS) pulseHistory.shift();
  drawPulse();
  $('#pulseTotal').textContent = fmtBps(totalBps);
}

function drawPulse() {
  const svg = $('#pulseSvg');
  const w = 600, h = 40;
  const max = Math.max(1, ...pulseHistory);
  const pts = pulseHistory.map((v, i) => {
    const x = (i / (PULSE_MAX_POINTS - 1)) * w;
    const y = h - (v / max) * (h - 6) - 3;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  svg.innerHTML = `
    <polyline points="${pts}" fill="none" stroke="#ffd84d" stroke-width="1.8" opacity="1" />
    <polyline points="${pts} ${w},${h} 0,${h}" fill="#ffffff" opacity="0.16" stroke="none" />
  `;
}

// ---------- PPPoE ----------
let pppData = [];

// Hanya dipakai untuk hitungan ringkasan di Overview (dan pencocokan ONT/ACS).
async function refreshPpp() {
  try {
    const ep = routerEpoch;
    const r = await getJSON('/api/ppp/active');
    if (ep !== routerEpoch) return; // jawaban dari router sebelumnya, abaikan
    if (r.ok) {
      pppData = r.data || [];
      $('#ovPppCount').textContent = pppData.length;
    } else if (r.httpStatus !== 401) {
      $('#ovPppCount').textContent = '—';
    }
  } catch (e) {
    $('#ovPppCount').textContent = '—';
  }
}

// ---------- Interfaces ----------
let ifData = [];

async function refreshInterfaces() {
  try {
    const ep = routerEpoch;
    const r = await getJSON('/api/interfaces');
    if (ep !== routerEpoch) return; // jawaban dari router sebelumnya, abaikan
    if (r.ok) {
      ifData = r.data || [];
      const up = ifData.filter((i) => i.running === 'true' || i.running === true).length;
      const down = ifData.length - up;
      $('#ovIfUp').textContent = up;
      $('#ovIfDown').textContent = down;
      renderInterfaces();
      populateTrafficSelect();
    }
  } catch (e) { /* keep last known */ }
}

function renderInterfaces() {
  const q = ($('#ifSearch').value || '').toLowerCase();
  const rows = ifData.filter((row) => {
    if (!q) return true;
    return JSON.stringify(row).toLowerCase().includes(q);
  });

  const tbody = $('#ifTableBody');
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="muted">Tidak ada data interface.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((row) => {
    const running = row.running === 'true' || row.running === true;
    const badge = running
      ? `<span class="badge badge--up">● up</span>`
      : `<span class="badge badge--down">● down</span>`;
    return `
      <tr>
        <td>${badge}</td>
        <td>${esc(row.name)}</td>
        <td>${esc(row.type)}</td>
        <td>${esc(row.mtu)}</td>
        <td>${fmtBytes(row['rx-byte'])}</td>
        <td>${fmtBytes(row['tx-byte'])}</td>
        <td class="if-actions">
          <button class="btn-mini" data-goto="${esc(row.name)}" style="color:var(--accent)">Lihat traffic</button>
          <button class="btn-mini" data-status="${esc(row.name)}" style="color:var(--warn)">Lihat status</button>
        </td>
      </tr>
    `;
  }).join('');

  $$('#ifTableBody [data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('#trafficIfaceSelect').value = btn.dataset.goto;
      $$('.tab').forEach((t) => t.classList.remove('active'));
      $$('.panel').forEach((p) => p.classList.remove('active'));
      $('.tab[data-tab="traffic"]').classList.add('active');
      $('#panel-traffic').classList.add('active');
      resetTrafficHistory();
    });
  });

  $$('#ifTableBody [data-status]').forEach((btn) => {
    btn.addEventListener('click', () => openIfStatusModal(btn.dataset.status));
  });
}
$('#ifSearch').addEventListener('input', renderInterfaces);

function populateTrafficSelect() {
  const sel = $('#trafficIfaceSelect');
  const current = sel.value;
  sel.innerHTML = ifData.map((row) => `<option value="${esc(row.name)}">${esc(row.name)}</option>`).join('');
  if (current && ifData.some((r) => r.name === current)) sel.value = current;
}

// ---------- Modal: Lihat status interface (mirip tab Status di WinBox) ----------
function redamanClass(dbmStr) {
  const dbm = parseFloat(dbmStr);
  if (isNaN(dbm)) return '';
  if (dbm <= -25) return 'stat-value--danger';
  if (dbm <= -20) return 'stat-value--warn';
  return 'stat-value--accent';
}

function fmtVal(v, suffix) {
  if (v === undefined || v === null || v === '') return '—';
  return suffix ? `${v} ${suffix}` : String(v);
}

function ifStatusRow(label, valueHtml) {
  return `<div class="if-status-row"><span class="if-status-label">${esc(label)}</span><span class="if-status-value">${valueHtml}</span></div>`;
}

async function openIfStatusModal(name) {
  const modal = $('#ifStatusModal');
  const body = $('#ifStatusBody');
  $('#ifStatusTitle').textContent = `Status ${name}`;
  body.innerHTML = `<p class="muted">Memuat status…</p>`;
  modal.classList.remove('hidden');

  try {
    const r = await getJSON(`/api/interfaces/${encodeURIComponent(name)}/status`);
    if (!r.ok) {
      body.innerHTML = `<p class="muted">Gagal memuat status: ${esc(r.error || 'unknown error')}</p>`;
      return;
    }
    const d = r.data;
    const badge = d.status === 'link-ok'
      ? `<span class="badge badge--up">● ${esc(d.status)}</span>`
      : `<span class="badge badge--down">● ${esc(d.status || 'unknown')}</span>`;

    let html = `
      <div class="if-status-section">
        <div class="if-status-section-title">Umum</div>
        ${ifStatusRow('Status', badge)}
        ${ifStatusRow('Kecepatan Link (rate)', esc(fmtVal(d.rate)))}
        ${ifStatusRow('Full Duplex', esc(fmtVal(d.fullDuplex)))}
        ${ifStatusRow('Auto Negotiation', esc(fmtVal(d.autoNegotiation)))}
        ${ifStatusRow('MAC Address', esc(fmtVal(d.macAddress)))}
        ${ifStatusRow('Link Downs', esc(fmtVal(d.linkDowns)))}
        ${ifStatusRow('Terakhir Down', esc(fmtVal(d.lastLinkDownTime, '') === '—' ? 'belum pernah / tidak tercatat' : d.lastLinkDownTime))}
        ${ifStatusRow('Terakhir Up', esc(fmtVal(d.lastLinkUpTime)))}
      </div>
    `;

    if (d.hasSfp) {
      html += `
        <div class="if-status-section">
          <div class="if-status-section-title">Modul SFP / SFP+</div>
          ${ifStatusRow('Tipe Modul', esc(fmtVal(d.sfpType)))}
          ${ifStatusRow('Konektor', esc(fmtVal(d.sfpConnectorType)))}
          ${ifStatusRow('Merek (Vendor)', esc(fmtVal(d.sfpVendorName)))}
          ${ifStatusRow('Part Number', esc(fmtVal(d.sfpVendorPartNumber)))}
          ${ifStatusRow('Serial Number', esc(fmtVal(d.sfpVendorSerial)))}
          ${ifStatusRow('Wavelength', esc(fmtVal(d.sfpWavelength, 'nm')))}
          ${ifStatusRow('Suhu Modul', esc(fmtVal(d.sfpTemperature, '°C')))}
          ${ifStatusRow('Tegangan Supply', esc(fmtVal(d.sfpSupplyVoltage, 'V')))}
          ${ifStatusRow('TX Power', esc(fmtVal(d.sfpTxPower, 'dBm')))}
          <div class="if-status-row">
            <span class="if-status-label">RX Power (Redaman)</span>
            <span class="if-status-value ${redamanClass(d.sfpRxPower)}">${esc(fmtVal(d.sfpRxPower, 'dBm'))}</span>
          </div>
        </div>
      `;
    } else {
      html += `<p class="muted" style="margin-top:10px;">Interface ini tidak terdeteksi memakai modul SFP/SFP+ (kemungkinan port copper/RJ45 biasa).</p>`;
    }

    body.innerHTML = html;
  } catch (e) {
    body.innerHTML = `<p class="muted">Gagal memuat status: ${esc(e.message || String(e))}</p>`;
  }
}

$('#ifStatusClose').addEventListener('click', () => $('#ifStatusModal').classList.add('hidden'));
$('#ifStatusModal').addEventListener('click', (e) => {
  if (e.target.id === 'ifStatusModal') $('#ifStatusModal').classList.add('hidden');
});

// ---------- Traffic chart ----------
const trafficHistory = { rx: [], tx: [] };
const TRAFFIC_MAX_POINTS = 40;

function resetTrafficHistory() {
  trafficHistory.rx = [];
  trafficHistory.tx = [];
}

$('#trafficIfaceSelect').addEventListener('change', resetTrafficHistory);

async function refreshTraffic() {
  const iface = $('#trafficIfaceSelect').value;
  if (!iface) return;
  try {
    const ep = routerEpoch;
    const r = await getJSON(`/api/traffic/${encodeURIComponent(iface)}`);
    if (ep !== routerEpoch) return; // jawaban dari router sebelumnya, abaikan
    if (r.ok) {
      const rx = Number(r.data['rx-bits-per-second'] || 0);
      const tx = Number(r.data['tx-bits-per-second'] || 0);
      $('#trafficRx').textContent = fmtBps(rx);
      $('#trafficTx').textContent = fmtBps(tx);

      trafficHistory.rx.push(rx);
      trafficHistory.tx.push(tx);
      if (trafficHistory.rx.length > TRAFFIC_MAX_POINTS) trafficHistory.rx.shift();
      if (trafficHistory.tx.length > TRAFFIC_MAX_POINTS) trafficHistory.tx.shift();
      drawTrafficChart();

      // feed aggregate pulse strip using sum across all interfaces (approx via this sample)
    }
  } catch (e) { /* ignore transient errors */ }
}

function drawTrafficChart() {
  const svg = $('#trafficChart');
  const w = 900, h = 260, pad = 10;
  const all = [...trafficHistory.rx, ...trafficHistory.tx];
  const max = Math.max(1, ...all);

  function toPoints(arr) {
    return arr.map((v, i) => {
      const x = pad + (i / (TRAFFIC_MAX_POINTS - 1)) * (w - pad * 2);
      const y = h - pad - (v / max) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
  }

  const gridLines = [0.25, 0.5, 0.75].map((f) =>
    `<line x1="${pad}" y1="${(h * f).toFixed(1)}" x2="${w - pad}" y2="${(h * f).toFixed(1)}" stroke="#e2e7f2" stroke-width="1" />`
  ).join('');

  svg.innerHTML = `
    ${gridLines}
    <polyline points="${toPoints(trafficHistory.rx)}" fill="none" stroke="#2563eb" stroke-width="2" />
    <polyline points="${toPoints(trafficHistory.tx)}" fill="none" stroke="#f5a300" stroke-width="2" />
  `;
}

// ---------- Aggregate pulse from interfaces (sum of rx+tx byte deltas) ----------
let prevIfSnapshot = null;
async function refreshAggregatePulse() {
  try {
    const ep = routerEpoch;
    const r = await getJSON('/api/interfaces');
    if (ep !== routerEpoch) return; // jawaban dari router sebelumnya, abaikan
    if (!r.ok) return;
    const now = Date.now();
    const snapshot = {};
    let total = 0;
    r.data.forEach((row) => {
      snapshot[row.name] = { rx: Number(row['rx-byte'] || 0), tx: Number(row['tx-byte'] || 0) };
    });
    if (prevIfSnapshot) {
      const dt = (now - prevIfSnapshot.time) / 1000;
      Object.keys(snapshot).forEach((name) => {
        const prev = prevIfSnapshot.data[name];
        if (prev) {
          const dRx = Math.max(0, snapshot[name].rx - prev.rx);
          const dTx = Math.max(0, snapshot[name].tx - prev.tx);
          total += ((dRx + dTx) * 8) / Math.max(dt, 1);
        }
      });
    }
    prevIfSnapshot = { data: snapshot, time: now };
    pushPulse(total);
  } catch (e) { /* ignore */ }
}

// ---------- ONT / GenieACS ----------
// Tab ONT/ACS sekarang ada di acs.js (per wilayah, redaman, ubah WiFi + sandi, perangkat tersambung).
// Di sini hanya angka ringkas untuk kartu Dashboard, diperbarui paling cepat tiap 60 detik (bukan tiap 3 detik).
let acsOverviewAt = 0;
async function refreshAcs() {
  if (Date.now() - acsOverviewAt < 60000) return;
  acsOverviewAt = Date.now();
  if (window.PulseAcs) window.PulseAcs.refreshOverview();
}

// ---------- Tab: Router Tersimpan ----------
let routersLoaded = false;
let routersCache = [];
let editingRouterId = null;
let rtStatus = new Map();   // id -> { online, enabled }
let rtVpn = new Map();      // id -> { mode, tech }
let rtLastSync = '';

document.querySelector('.tab[data-tab="routers"]').addEventListener('click', () => {
  if (!routersLoaded) {
    routersLoaded = true;
    loadRoutersTable();
  }
});

$('#routersRefreshBtn').addEventListener('click', () => loadRoutersTable());

const RT_ICONS = {
  eye: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>',
  edit: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  trash: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>',
  power: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v9"/><path d="M6.6 6.6a8 8 0 1 0 10.8 0"/></svg>',
  link: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/></svg>'
};

function rtFmtTime(d) {
  try {
    return d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch (e) { return ''; }
}

async function loadRouterVpnModes() {
  rtVpn = new Map();
  try {
    const res = await fetch('/api/vpn/routers').then((r) => r.json());
    ((res && res.data) || []).forEach((x) => {
      const tech = x.vpn ? 'WireGuard'
        : (x.openvpn && x.openvpn.configured ? 'OpenVPN'
          : (x.softether && x.softether.configured ? 'SSTP' : ''));
      rtVpn.set(x.id, { mode: tech || (x.vpnRequired ? 'VPN' : 'Langsung'), tech });
    });
  } catch (e) { /* info VPN opsional */ }
}

function rtCard(r) {
  const st = rtStatus.get(r.id) || {};
  const enabled = r.enabled !== false;
  const online = enabled && !!st.online;
  const v = rtVpn.get(r.id) || { mode: r.vpnRequired ? 'VPN' : 'Langsung', tech: '' };
  const badge = !enabled ? 'Nonaktif' : (online ? 'Online' : 'Offline');
  return `<article class="rtc ${online ? 'rtc--on' : 'rtc--off'}" data-rt-card="${esc(r.id)}">
    <header class="rtc-head">
      <div class="rtc-title">
        <div class="rtc-name">${esc(r.label)}</div>
        <div class="rtc-sub">${!enabled ? 'Billing nonaktif' : (online ? r.host : 'Tidak merespons')}</div>
      </div>
      <span class="rtc-badge ${online ? 'rtc-badge--ok' : 'rtc-badge--bad'}"><i></i>${badge}</span>
    </header>
    <dl class="rtc-meta">
      <div><dt>Connection Mode</dt><dd><span class="rtc-chip" title="${esc(v.tech || 'Tanpa tunnel')}">${RT_ICONS.link}${esc(v.mode)}</span></dd></div>
      <div><dt>IP Address</dt><dd>${esc(r.host)}</dd></div>
      <div><dt>Port</dt><dd>${esc(String(r.port))}${r.ssl ? ' · SSL' : ''}</dd></div>
      <div><dt>Last Sync</dt><dd>${esc(rtLastSync || '—')}</dd></div>
    </dl>
    <footer class="rtc-foot">
      <div class="rtc-pass">
        <span class="rtc-pass-val" data-rt-pass="${esc(r.id)}">••••••••</span>
        <button type="button" class="rtc-ico" data-rt-reveal="${esc(r.id)}" aria-label="Tampilkan sandi" title="Tampilkan sandi">${RT_ICONS.eye}</button>
      </div>
      <div class="rtc-acts">
        <button type="button" class="rtc-ico" data-edit-router="${esc(r.id)}" aria-label="Edit router" title="Edit router">${RT_ICONS.edit}</button>
        <button type="button" class="rtc-ico${enabled ? ' rtc-ico--danger' : ''}" data-toggle-router="${esc(r.id)}" aria-label="${enabled ? 'Nonaktifkan' : 'Aktifkan'}" title="${enabled ? 'Nonaktifkan' : 'Aktifkan'}">${RT_ICONS.power}</button>
        <button type="button" class="rtc-ico rtc-ico--danger" data-del-router="${esc(r.id)}" aria-label="Hapus router" title="Hapus router">${RT_ICONS.trash}</button>
      </div>
    </footer>
  </article>`;
}

function renderRouterGroups() {
  const box = $('#routersGroups');
  if (!box) return;
  const region = $('#rtRegionFilter') ? $('#rtRegionFilter').value : '';
  const status = $('#rtStatusFilter') ? $('#rtStatusFilter').value : '';
  const rows = routersCache.filter((r) => {
    if (region && String(r.region || '').trim() !== region) return false;
    const online = r.enabled !== false && !!(rtStatus.get(r.id) || {}).online;
    if (status === 'online' && !online) return false;
    if (status === 'offline' && online) return false;
    return true;
  });
  const total = routersCache.length;
  const on = routersCache.filter((r) => r.enabled !== false && !!(rtStatus.get(r.id) || {}).online).length;
  const sum = $('#rtSummary');
  if (sum) {
    sum.innerHTML = `Total: <b>${total}</b> <span class="rt-sdot rt-sdot--ok">Online: ${on}</span> <span class="rt-sdot rt-sdot--bad">Offline: ${Math.max(0, total - on)}</span><span class="rt-prog" aria-hidden="true"><i style="width:${total ? Math.round((on / total) * 100) : 0}%"></i></span>`;
  }
  if (!total) { box.innerHTML = '<p class="muted">Belum ada router. Tekan “+ Tambah” untuk mendaftarkan perangkat.</p>'; return; }
  if (!rows.length) { box.innerHTML = '<p class="muted">Tidak ada perangkat yang cocok dengan filter.</p>'; return; }
  const groups = new Map();
  rows.forEach((r) => {
    const key = String(r.region || '').trim() || 'Tanpa wilayah';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  });
  box.innerHTML = [...groups.entries()].map(([name, list]) => `
    <section class="rt-group">
      <header class="rt-group-head"><h3>${esc(name)}</h3><span>${list.length} Mikrotik</span></header>
      <div class="rt-grid">${list.map(rtCard).join('')}</div>
    </section>`).join('');
}

async function loadRoutersTable() {
  const box = $('#routersGroups');
  if (!box) return;
  try {
    const res = await fetch('/api/routers').then((r) => r.json());
    routersCache = (res && res.data) || [];
    const sel = $('#rtRegionFilter');
    if (sel) {
      const cur = sel.value;
      const regions = [...new Set(routersCache.map((r) => String(r.region || '').trim()).filter(Boolean))].sort();
      sel.innerHTML = '<option value="">Semua wilayah</option>' + regions.map((x) => `<option value="${esc(x)}">${esc(x)}</option>`).join('');
      sel.value = regions.includes(cur) ? cur : '';
    }
    rtLastSync = rtFmtTime(new Date());
    try {
      const st = await fetch('/api/routers/status').then((x) => x.json());
      rtStatus = new Map(((st && st.data) || []).map((x) => [x.id, x]));
    } catch (e) { rtStatus = new Map(); }
    await loadRouterVpnModes();
    renderRouterGroups();
  } catch (e) {
    box.innerHTML = '<p class="muted">Gagal memuat data router.</p>';
  }
}

if ($('#rtSyncAllBtn')) {
  $('#rtSyncAllBtn').addEventListener('click', async () => {
    const btn = $('#rtSyncAllBtn');
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Menyinkron…';
    await loadRoutersTable();
    btn.disabled = false;
    btn.textContent = old;
    if (window.pulseToast) pulseToast('Status perangkat diperbarui.', 'success');
  });
}
if ($('#rtRegionFilter')) $('#rtRegionFilter').addEventListener('change', renderRouterGroups);
if ($('#rtStatusFilter')) $('#rtStatusFilter').addEventListener('change', renderRouterGroups);

// ---------- Utilitas skrip VPN router lama ----------
function vpnShowScript(router, script, filename) {
  const ov = document.createElement('div');
  ov.className = 'mod-overlay';
  ov.style.zIndex = '4200';
  ov.innerHTML = `<div class="mod-dialog" style="max-width:920px;width:94vw" role="dialog" aria-modal="true">
    <header><h3>Skrip MikroTik — ${esc(router)}</h3><button type="button" class="mod-x" aria-label="Tutup">×</button></header>
    <div class="mod-body">
      <p class="mod-note" style="margin-top:0">Buka <b>WinBox → New Terminal</b> di router, lalu tempel seluruh isi skrip ini. Skrip aman dijalankan ulang. File juga sudah diunduh sebagai <code>${esc(filename || 'pulse-router.rsc')}</code>.</p>
      <textarea class="mod-area" id="vpnScriptText" readonly style="width:100%;height:46vh;font-family:ui-monospace,Consolas,monospace;font-size:12px;white-space:pre"></textarea>
    </div>
    <footer>
      <button type="button" class="btn-collapse" id="vpnScriptCopy" style="flex:0 0 auto;width:auto;padding:10px 18px;">Salin</button>
      <button type="button" class="btn-collapse" id="vpnScriptDownload" style="flex:0 0 auto;width:auto;padding:10px 18px;">Unduh .rsc</button>
      <button type="button" class="btn-login" id="vpnScriptClose" style="flex:0 0 auto;width:auto;padding:10px 18px;">Tutup</button>
    </footer>
  </div>`;
  document.body.appendChild(ov);
  const ta = ov.querySelector('#vpnScriptText');
  ta.value = script || '';
  const close = () => ov.remove();
  ov.querySelector('.mod-x').onclick = close;
  ov.querySelector('#vpnScriptClose').onclick = close;
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
  ov.querySelector('#vpnScriptCopy').onclick = async () => {
    try { await navigator.clipboard.writeText(ta.value); ov.querySelector('#vpnScriptCopy').textContent = 'Tersalin'; }
    catch (e) { ta.select(); document.execCommand('copy'); }
  };
  ov.querySelector('#vpnScriptDownload').onclick = () => vpnDownload(filename, ta.value);
}

function vpnDownload(filename, script) {
  const blob = new Blob([script], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename || 'pulse-router.rsc';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---------- Tab: Network Access Server (NAS) ----------
const nasState = { list: [], loaded: false, loading: false, region: '', status: '', q: '' };

function nasRegionOf(n) { return String((n && n.region) || '').trim() || 'Tanpa wilayah'; }
function nasIsOnline(n) { return !!(n && n.online); }
function nasById(id) { return (nasState.list || []).find((x) => x.id === id) || null; }

async function loadNasPanel() {
  const box = $('#nasList');
  if (!box) return;
  const ic = (n, s) => (window.PulseUI ? window.PulseUI.icon(n, s) : '');
  nasState.loading = true;
  if (!nasState.loaded) box.innerHTML = `<p class="muted">Memuat NAS...</p>`;
  try {
    const d = await fetch('/api/nas', { credentials: 'same-origin' }).then((x) => x.json());
    if (!d || !d.ok) throw new Error((d && d.error) || 'Gagal memuat daftar NAS.');
    nasState.list = Array.isArray(d.data) ? d.data : [];
    nasState.loaded = true;
    renderNasFilters();
    renderNasGroups(box, ic);
  } catch (e) {
    if (!nasState.loaded) {
      box.innerHTML = `<div class="nas-empty">${ic('server', 28)}<b>Gagal memuat NAS</b><p>${esc(e.message || 'Coba lagi beberapa saat.')}</p><button type="button" class="nas-tool" data-nas-retry>${ic('refresh', 15)}<span>Coba lagi</span></button></div>`;
    } else if (window.pulseToast) {
      pulseToast(e.message || 'Gagal memuat NAS.', 'error');
    }
  } finally {
    nasState.loading = false;
  }
}

function renderNasFilters() {
  const regSel = $('#nasRegionFilter');
  if (!regSel) return;
  const regions = [...new Set(nasState.list.map((n) => nasRegionOf(n)))].sort((a, b) => a.localeCompare(b, 'id'));
  const cur = nasState.region || '';
  regSel.innerHTML = '<option value="">Semua wilayah</option>' + regions.map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join('');
  regSel.value = regions.includes(cur) ? cur : '';
  nasState.region = regSel.value;
  const stSel = $('#nasStatusFilter');
  if (stSel) stSel.value = nasState.status || '';
}

function nasFilteredList() {
  const q = String(nasState.q || '').trim().toLowerCase();
  return nasState.list.filter((n) => {
    if (nasState.status === 'online' && !nasIsOnline(n)) return false;
    if (nasState.status === 'offline' && nasIsOnline(n)) return false;
    if (nasState.region && nasRegionOf(n) !== nasState.region) return false;
    if (!q) return true;
    const linked = (n.linkedRouters || []).map((x) => `${x.label || ''} ${x.host || ''}`).join(' ');
    return [n.name, n.description, n.region, n.serverIp, n.address, n.protocol, n.username, n.type, linked].filter(Boolean).join(' ').toLowerCase().includes(q);
  });
}

function nasCardHtml(n, ic) {
  const online = nasIsOnline(n);
  const proto = String(n.protocol || 'openvpn').toLowerCase();
  const protoLabel = proto === 'wireguard' ? 'WireGuard' : proto === 'softether' ? 'SoftEther' : 'OpenVPN';
  const icon = proto === 'wireguard' ? 'shield' : proto === 'softether' ? 'network' : 'lock';
  const server = (n.serverIp || '—') + (n.port ? ':' + n.port : '');
  const linked = (n.linkedRouters || [])[0];
  return `<article class="nas-card ${online ? 'on' : 'off'}" data-nas-id="${esc(n.id)}">
    <header class="nas-h">
      <span class="nas-ic">${ic(icon, 19)}</span>
      <div class="nas-t">
        <b>${esc(n.name || 'NAS')}</b>
        <small>${esc(n.description || (linked ? 'Router: ' + (linked.label || linked.host || 'terhubung') : 'Belum dipakai router'))}</small>
      </div>
      <span class="nas-st ${online ? 'on' : 'off'}"><i></i>${online ? 'Online' : 'Offline'}</span>
    </header>
    <dl class="nas-meta">
      <div><dt>Mode Koneksi</dt><dd>VPN</dd></div>
      <div><dt>IP Server</dt><dd>${esc(server)}</dd></div>
      <div><dt>Protocol</dt><dd>${esc(protoLabel)}</dd></div>
      <div><dt>Secret</dt><dd class="nas-sec"><span data-nas-sec>••••••</span><button type="button" class="nas-eye" data-nas-eye title="Tampilkan secret" aria-label="Tampilkan secret">${ic('eye', 15)}</button></dd></div>
    </dl>
    <footer class="nas-foot">
      <button type="button" class="nas-btn" data-nas-edit title="Edit NAS">${ic('edit', 15)}Edit</button>
      <button type="button" class="nas-btn nas-btn--bad" data-nas-del title="Hapus NAS">${ic('trash', 15)}Hapus</button>
      <button type="button" class="nas-btn nas-btn--acc" data-nas-script title="Script Otomatis">${ic('copy', 15)}Script Otomatis</button>
    </footer>
  </article>`;
}

function renderNasGroups(box, ic) {
  if (!box) return;
  ic = ic || ((n, s) => (window.PulseUI ? window.PulseUI.icon(n, s) : ''));
  const list = nasFilteredList();
  if (!nasState.list.length) {
    box.innerHTML = `<div class="nas-empty">${ic('server', 30)}<b>Belum ada NAS</b><p>Tambahkan Network Access Server pertama Anda. Setelah NAS dibuat, perangkat MikroTik bisa langsung memakai NAS tersebut.</p><button type="button" class="nas-tool nas-tool--add" data-nas-add-inline>${ic('plus', 15)}<span>Tambah NAS</span></button></div>`;
    return;
  }
  if (!list.length) {
    box.innerHTML = `<div class="nas-empty">${ic('search', 26)}<b>Tidak ada NAS yang cocok</b><p>Ubah kata kunci atau filter status/wilayah.</p></div>`;
    return;
  }
  const groups = new Map();
  list.forEach((n) => {
    const reg = nasRegionOf(n);
    if (!groups.has(reg)) groups.set(reg, []);
    groups.get(reg).push(n);
  });
  const regions = [...groups.keys()].sort((a, b) => a.localeCompare(b, 'id'));
  box.innerHTML = regions.map((reg) => {
    const items = groups.get(reg);
    const online = items.filter(nasIsOnline).length;
    return `<section class="nas-group" data-nas-group>
      <button type="button" class="nas-group-head" data-nas-group-toggle aria-expanded="true">
        <span class="nas-group-caret">${ic('chevron', 16)}</span>
        <b>${esc(reg)}</b>
        <span class="nas-group-count">${items.length} NAS</span>
        <span class="nas-group-online">${online} online</span>
      </button>
      <div class="nas-grid">${items.map((n) => nasCardHtml(n, ic)).join('')}</div>
    </section>`;
  }).join('');
}

function nasDownload(text, filename) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename || 'pulse-vpn.rsc';
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1200);
}

async function nasLoadScript(item, version) {
  const r = await fetch(`/api/nas/${encodeURIComponent(item.id)}/script?version=${encodeURIComponent(version)}`, { credentials: 'same-origin' });
  const ct = String(r.headers.get('content-type') || '');
  if (!r.ok) {
    let msg = 'Gagal memuat skrip (HTTP ' + r.status + ').';
    try { const j = await r.json(); if (j && j.error) msg = j.error; } catch (e) { /* abaikan */ }
    throw new Error(msg);
  }
  if (ct.includes('application/json')) {
    const j = await r.json();
    if (!j.ok || !j.data) throw new Error((j && j.error) || 'Skrip tidak tersedia.');
    return { script: String(j.data.script || ''), filename: String(j.data.filename || '') };
  }
  return { script: await r.text(), filename: '' };
}

async function nasDeleteRemote(item) {
  const d = await fetch(`/api/nas/${encodeURIComponent(item.id)}`, { method: 'DELETE', credentials: 'same-origin' }).then((x) => x.json());
  if (!d || !d.ok) throw new Error((d && d.error) || 'Gagal menghapus NAS.');
  return d;
}

async function openNasModal(nas) {
  const edit = !!nas;
  const item = nas || {};
  const ic = (n, s) => (window.PulseUI ? window.PulseUI.icon(n, s) : '');
  let regions = [];
  try {
    const rr = await fetch('/api/regions', { credentials: 'same-origin' }).then((x) => x.json());
    regions = ((rr && rr.data) || []).map((x) => x.name).filter(Boolean);
  } catch (e) { regions = []; }
  if (item.region && !regions.includes(item.region)) regions.push(item.region);
  (nasState.list || []).forEach((n) => { if (n.region && !regions.includes(n.region)) regions.push(n.region); });

  const regionField = regions.length
    ? `<select id="nmRegion" aria-label="Wilayah"><option value="">Pilih wilayah</option>${regions.map((n) => `<option value="${esc(n)}"${n === item.region ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>`
    : `<span class="ui-in">${ic('pin', 17)}<input type="text" id="nmRegion" value="${esc(item.region || '')}" placeholder="Nama wilayah, mis. Cirebon-TMR" autocomplete="off" maxlength="120"/></span>`;
  const regionHint = regions.length
    ? 'Wilayah menentukan pengelompokan NAS dan akses akun.'
    : 'Belum ada daftar wilayah. Ketik nama wilayah untuk NAS ini.';

  const ov = document.createElement('div');
  ov.className = 'mod-overlay nas-ov nas-form-ov';
  ov.style.zIndex = '4200';
  ov.innerHTML = `<div class="mod-dialog nas-dialog nas-form-dialog" role="dialog" aria-modal="true" aria-labelledby="nmTitle">
    <header class="rt-mhead nas-mhead">
      <span class="ui-hico rt-hico nas-hico">${ic(edit ? 'edit' : 'plus', 20)}</span>
      <div class="rt-mttl">
        <h3 id="nmTitle">${edit ? 'Edit NAS' : 'Tambah NAS'}</h3>
        <p>${edit ? 'Perbarui nama, deskripsi, dan wilayah NAS' : 'Tambahkan Network Access Server baru ke sistem'}</p>
      </div>
      <button class="mod-x" type="button" aria-label="Tutup">${ic('x', 18)}</button>
    </header>
    <div class="mod-body">
      <div class="ui-grid rt-fgrid nas-fgrid">
        <label class="ui-f"><span class="ui-fl">Nama NAS <em>*</em></span><span class="ui-in">${ic('server', 17)}<input type="text" id="nmName" value="${esc(item.name || '')}" placeholder="Contoh: NAS Kantor Cirebon" autocomplete="off" maxlength="120"/></span></label>
        <label class="ui-f"><span class="ui-fl">Deskripsi</span><span class="ui-in">${ic('edit', 17)}<input type="text" id="nmDesc" value="${esc(item.description || '')}" placeholder="Opsional" autocomplete="off" maxlength="240"/></span></label>
        <label class="ui-f"><span class="ui-fl">Metode Koneksi <em>*</em></span><span class="ui-in">${ic('shield', 17)}<select id="nmMode" aria-label="Metode Koneksi"><option value="vpn" selected>VPN</option></select></span></label>
        ${edit
          ? `<label class="ui-f"><span class="ui-fl">Protokol</span><span class="ui-in is-off">${ic('lock', 17)}<input type="text" id="nmProto" value="${esc(String(item.protocol || 'openvpn').toUpperCase())}" readonly/></span></label>`
          : `<label class="ui-f"><span class="ui-fl">Protokol VPN <em>*</em></span><span class="ui-in">${ic('lock', 17)}<select id="nmProto" aria-label="Protokol VPN"><option value="openvpn" selected>OpenVPN (disarankan)</option><option value="wireguard">WireGuard (RouterOS 7)</option><option value="softether">SoftEther (SSTP)</option></select></span></label>`}
        <div class="ui-f full"><span class="ui-fl">Wilayah <em>*</em></span>
          ${regionField}
          <p class="ui-hint" id="nmRegionHint">${esc(regionHint)}</p>
        </div>
      </div>
      <p class="mod-msg" id="nmMsg"></p>
    </div>
    <footer>
      <button type="button" class="btn-collapse" id="nmCancel">Batal</button>
      <button type="button" class="btn-login rt-submit" id="nmSave">${ic(edit ? 'save' : 'plus', 16)}<span>${edit ? 'Simpan Perubahan' : 'Tambah NAS'}</span></button>
    </footer>
  </div>`;
  document.body.appendChild(ov);
  const q = (sel) => ov.querySelector(sel);
  const close = () => { if (window.PulseUI) window.PulseUI.closeMenu(); ov.remove(); };
  q('.mod-x').onclick = close; q('#nmCancel').onclick = close;
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });

  q('#nmSave').onclick = async () => {
    const msg = q('#nmMsg'); msg.className = 'mod-msg err'; msg.textContent = '';
    const name = q('#nmName').value.trim();
    const description = q('#nmDesc').value.trim();
    const region = q('#nmRegion').value.trim();
    const protocol = q('#nmProto') ? String(q('#nmProto').value || 'openvpn').toLowerCase() : String(item.protocol || 'openvpn').toLowerCase();
    if (!name) { msg.textContent = 'Nama NAS wajib diisi.'; q('#nmName').focus(); return; }
    if (!region) { msg.textContent = 'Wilayah NAS wajib dipilih.'; q('#nmRegion').focus(); return; }
    const payload = edit ? { name, description, region } : { name, description, region, protocol };
    const btn = q('#nmSave'); btn.disabled = true;
    btn.innerHTML = ic('refresh', 16) + `<span>${edit ? 'Menyimpan...' : 'Membuat akun VPN...'}</span>`;
    try {
      const res = await fetch(edit ? `/api/nas/${encodeURIComponent(item.id)}` : '/api/nas', {
        method: edit ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      }).then((x) => x.json());
      if (!res.ok) throw new Error(res.error || 'Gagal menyimpan NAS.');
      close();
      await loadNasPanel();
      if (window.pulseToast) pulseToast(edit ? 'NAS diperbarui.' : 'NAS berhasil ditambahkan.', 'success');
    } catch (e) {
      msg.textContent = e.message || 'Gagal menyimpan NAS.';
      btn.disabled = false; btn.innerHTML = ic(edit ? 'save' : 'plus', 16) + `<span>${edit ? 'Simpan Perubahan' : 'Tambah NAS'}</span>`;
    }
  };
  q('#nmName').focus();
}

async function nasConfirmDelete(item) {
  if (!(await pulseConfirm(`NAS "${item.name || ''}" akan dihapus beserta akun VPN-nya. NAS yang masih dipakai router tidak bisa dihapus.`, { title: 'Hapus NAS?', danger: true, okLabel: 'Hapus' }))) return false;
  try {
    await nasDeleteRemote(item);
    if (window.pulseToast) pulseToast('NAS dihapus.', 'success');
    return true;
  } catch (e) {
    if (window.pulseToast) pulseToast(e.message || 'Gagal menghapus NAS.', 'error'); else alert(e.message || 'Gagal menghapus NAS.');
    return false;
  }
}

async function migrateNasFromRouters() {
  if (!(await pulseConfirm('Impor akun VPN dari router lama menjadi NAS? Router yang sudah ada tetap berjalan dan tidak ada tunnel yang diputus. Akun yang sudah pernah dimigrasikan tidak akan diduplikasi.', { title: 'Migrasi NAS dari router?', okLabel: 'Migrasi' }))) return;
  const btn = $('#nasMigrateBtn');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/nas/migrate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((x) => x.json());
    if (!res.ok) throw new Error(res.error || 'Gagal memigrasikan NAS.');
    await loadNasPanel();
    const n = Number(res.added || 0);
    if (window.pulseToast) pulseToast(n ? `${n} NAS berhasil diimpor dari router lama.` : 'Tidak ada akun VPN router lama yang perlu dimigrasikan.', n ? 'success' : undefined);
  } catch (e) {
    if (window.pulseToast) pulseToast(e.message || 'Gagal memigrasikan NAS.', 'error'); else alert(e.message || 'Gagal memigrasikan NAS.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function nasKv(rows) {
  return `<dl class="nas-kv">${(rows || []).filter((r) => r && r[1] !== undefined && r[1] !== null && String(r[1]) !== '').map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`;
}

function nasDetailModal(item, openScript) {
  const ic = (n, s) => (window.PulseUI ? window.PulseUI.icon(n, s) : '');
  const online = nasIsOnline(item);
  const proto = String(item.protocol || 'openvpn').toLowerCase();
  const protoLabel = proto === 'wireguard' ? 'WireGuard' : proto === 'softether' ? 'SoftEther' : 'OpenVPN';
  const linked = (item.linkedRouters || [])[0];
  const ov = document.createElement('div');
  ov.className = 'mod-overlay nas-ov';
  ov.style.zIndex = '4200';
  const server = (item.serverIp || '—') + (item.port ? ':' + item.port : '');
  const rowsConn = [
    ['Mode Koneksi', 'VPN'], ['Protokol', protoLabel + (item.port ? ' · Port ' + item.port : '')],
    ['IP Server', server], ['Jaringan Tunnel', item.network || ''],
    ['IP Tunnel Server', item.tunnelIp || ''], ['Alamat Tunnel NAS', item.address || ''],
    ['Status', online ? 'Online / aktif' : 'Offline'],
  ];
  const rowsNas = [
    ['Nama NAS', item.name || ''], ['Deskripsi', item.description || ''], ['Wilayah', item.region || ''],
    ['Router Terkait', linked ? (linked.label || linked.host || '') : 'Belum dipakai router'],
    ['Username', item.username || ''], ['Status Layanan', item.serviceActive ? 'Aktif' : 'Nonaktif'],
  ];
  const sec = (id, title, inner, open) => `<details class="nas-acc" ${open ? 'open' : ''} data-acc="${id}"><summary>${esc(title)}</summary><div class="nas-acc-body">${inner}</div></details>`;
  const connHtml = nasKv(rowsConn) + `<div class="nas-secret-row"><span>Secret / Password</span><b data-sec-text>••••••••</b><button type="button" class="nas-eye" data-sec-eye title="Tampilkan secret" aria-label="Tampilkan secret">${ic('eye', 15)}</button></div>`;
  const nasHtml = nasKv(rowsNas) + `<p class="nas-hint">Akun VPN NAS dikelola otomatis oleh Pulse. Gunakan tombol <b>Edit NAS</b> untuk mengubah nama, deskripsi, atau wilayah.</p>`;
  const scriptHtml = `<div class="nas-ver" role="group" aria-label="Versi RouterOS">
      <button type="button" class="nas-ver-btn" data-nas-ver="6">RouterOS v6</button>
      <button type="button" class="nas-ver-btn" data-nas-ver="7">RouterOS v7</button>
    </div>
    <div class="nas-warn" data-nas-warn>${ic('alert', 16)}<span>Silakan pilih versi RouterOS terlebih dahulu.</span></div>
    <div class="nas-script-bar">
      <button type="button" class="nas-btn nas-btn--acc" data-nas-script-load disabled>${ic('refresh', 15)}Muat Skrip</button>
      <button type="button" class="nas-btn" data-nas-script-dl disabled>${ic('copy', 15)}Unduh .rsc</button>
      <button type="button" class="nas-btn" data-nas-script-copy disabled>${ic('copy', 15)}Salin</button>
    </div>
    <pre class="nas-script-pre" data-nas-pre>Pilih versi RouterOS (v6 / v7), lalu skrip dimuat otomatis.</pre>
    <div class="nas-guide">
      <b>${ic('info', 16)} Petunjuk Penggunaan</b>
      <ul>
        <li>Buka <b>WinBox → New Terminal</b> di router, tempel seluruh isi skrip, lalu tekan Enter.</li>
        <li>RouterOS <b>v6</b> memakai parameter <code>action-data</code> untuk pengalihan halaman isolir; RouterOS <b>v7</b> memakai <code>redirect-to</code>. Pilih versi sesuai router.</li>
        <li>Skrip memuat tunnel VPN (OpenVPN / WireGuard / SoftEther), profil PPP isolir, NAT redirect HTTP, dan filter firewall. Aman dijalankan ulang.</li>
        <li>Skrip tidak diterapkan otomatis oleh Pulse — selalu periksa kembali di router setelah ditempel.</li>
      </ul>
    </div>`;
  ov.innerHTML = `<div class="mod-dialog nas-dialog" role="dialog" aria-modal="true">
    <header><h3>Script Otomatis — ${esc(item.name || 'NAS')}</h3><button type="button" class="mod-x" aria-label="Tutup">${ic('x', 18)}</button></header>
    <div class="mod-body">
      <div class="nas-dhead"><div><b>${esc(item.name || '')}</b><small>${esc(protoLabel)} · ${esc(item.region || 'tanpa wilayah')} · ${esc(item.address || '—')}</small></div><span class="nas-st ${online ? 'on' : 'off'}"><i></i>${online ? 'Online' : 'Offline'}</span></div>
      ${sec('conn', 'Informasi Koneksi', connHtml, false)}
      ${sec('nas', 'Informasi NAS', nasHtml, false)}
      ${sec('script', 'Script Otomatis', scriptHtml, !!openScript)}
    </div>
    <footer class="nas-dfoot">
      <button type="button" class="btn-collapse nas-fbtn" data-nas-edit2>${ic('edit', 15)}Edit NAS</button>
      <button type="button" class="btn-collapse nas-fbtn nas-fbtn--bad" data-nas-del2>${ic('trash', 15)}Hapus NAS</button>
      <button type="button" class="btn-login nas-fbtn" data-nas-close>Tutup</button>
    </footer>
  </div>`;
  document.body.appendChild(ov);
  const close = () => ov.remove();
  ov.querySelector('.mod-x').onclick = close;
  ov.querySelector('[data-nas-close]').onclick = close;
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });

  const st = { version: '', script: '', filename: '' };
  const secText = ov.querySelector('[data-sec-text]'), secEye = ov.querySelector('[data-sec-eye]');
  let secShown = false;
  secEye.onclick = () => { secShown = !secShown; secText.textContent = secShown ? (item.secret || '(kosong)') : '••••••••'; secEye.innerHTML = ic(secShown ? 'eyeOff' : 'eye', 15); };

  const warn = ov.querySelector('[data-nas-warn]');
  const btns = [...ov.querySelectorAll('[data-nas-ver]')];
  const pre = ov.querySelector('[data-nas-pre]');
  const loadBtn = ov.querySelector('[data-nas-script-load]');
  const dlBtn = ov.querySelector('[data-nas-script-dl]');
  const cpBtn = ov.querySelector('[data-nas-script-copy]');
  function updateBtns() {
    const hasV = !!st.version, hasS = !!st.script;
    loadBtn.disabled = !hasV; dlBtn.disabled = !hasS; cpBtn.disabled = !hasS;
    warn.hidden = hasV;
    btns.forEach((b) => b.classList.toggle('on', b.dataset.nasVer === st.version));
  }
  async function fetchScript() {
    if (!st.version) return;
    pre.textContent = 'Memuat skrip RouterOS v' + st.version + '…';
    try {
      const out = await nasLoadScript(item, st.version);
      st.script = out.script; st.filename = out.filename;
      pre.textContent = st.script || '(skrip kosong)';
    } catch (e) {
      st.script = ''; st.filename = '';
      pre.textContent = 'Gagal memuat skrip: ' + (e.message || e);
    }
    updateBtns();
  }
  btns.forEach((b) => { b.onclick = () => { st.version = b.dataset.nasVer; st.script = ''; st.filename = ''; updateBtns(); fetchScript(); }; });
  loadBtn.onclick = () => { fetchScript(); };
  dlBtn.onclick = () => { if (st.script) nasDownload(st.script, st.filename || ((item.protocol || 'vpn') + '-' + (item.name || 'nas') + '-v' + st.version + '.rsc')); };
  cpBtn.onclick = async () => {
    if (!st.script) return;
    try { await navigator.clipboard.writeText(st.script); cpBtn.textContent = 'Tersalin ✓'; setTimeout(() => { cpBtn.innerHTML = ic('copy', 15) + 'Salin'; }, 1600); }
    catch (e) { alert('Gagal menyalin otomatis. Blok teks skrip lalu salin manual.'); }
  };
  updateBtns();

  ov.querySelector('[data-nas-edit2]').onclick = () => { close(); openNasModal(item); };
  const delBtn = ov.querySelector('[data-nas-del2]');
  delBtn.onclick = async () => {
    delBtn.disabled = true;
    const ok = await nasConfirmDelete(item);
    if (ok) { close(); await loadNasPanel(); }
    else delBtn.disabled = false;
  };
}
let nasUiBound = false;
function bindNasUi() {
  if (nasUiBound) return;
  const listEl = $('#nasList');
  if (!listEl) return;
  nasUiBound = true;
  listEl.addEventListener('click', async (e) => {
    if (e.target.closest('[data-nas-add-inline]')) { openNasModal(null); return; }
    if (e.target.closest('[data-nas-retry]')) { loadNasPanel(); return; }
    const grpBtn = e.target.closest('[data-nas-group-toggle]');
    if (grpBtn) {
      const grp = grpBtn.closest('[data-nas-group]');
      if (grp) {
        const closed = grp.classList.toggle('collapsed');
        grpBtn.setAttribute('aria-expanded', String(!closed));
      }
      return;
    }
    const card = e.target.closest('[data-nas-id]');
    if (!card) return;
    const item = nasById(card.dataset.nasId);
    if (!item) return;
    if (e.target.closest('[data-nas-eye]')) {
      const el = card.querySelector('[data-nas-sec]'); const shown = el.dataset.shown === '1';
      el.textContent = shown ? '••••••' : (item.secret || '(kosong)');
      el.dataset.shown = shown ? '0' : '1';
      const eye = e.target.closest('[data-nas-eye]');
      eye.innerHTML = (window.PulseUI ? window.PulseUI.icon(shown ? 'eye' : 'eyeOff', 15) : '');
      return;
    }
    if (e.target.closest('[data-nas-edit]')) { openNasModal(item); return; }
    if (e.target.closest('[data-nas-script]')) { nasDetailModal(item, true); return; }
    if (e.target.closest('[data-nas-del]')) {
      const ok = await nasConfirmDelete(item);
      if (ok) { await loadNasPanel(); }
    }
  });
  const infoBtn = $('#nasInfoBtn'), infoBox = $('#nasInfoBox');
  if (infoBtn && infoBox) infoBtn.addEventListener('click', () => { infoBox.hidden = !infoBox.hidden; });
  const refreshBtn = $('#nasRefreshBtn');
  if (refreshBtn) refreshBtn.addEventListener('click', () => { loadNasPanel(); });
  const addBtn = $('#nasAddBtn');
  if (addBtn) addBtn.addEventListener('click', () => openNasModal(null));
  const migBtn = $('#nasMigrateBtn');
  if (migBtn) migBtn.addEventListener('click', migrateNasFromRouters);
  const search = $('#nasSearch');
  if (search) search.addEventListener('input', () => { nasState.q = search.value; renderNasGroups($('#nasList')); });
  const stSel = $('#nasStatusFilter');
  if (stSel) stSel.addEventListener('change', () => { nasState.status = stSel.value; renderNasGroups($('#nasList')); });
  const regSel = $('#nasRegionFilter');
  if (regSel) regSel.addEventListener('change', () => { nasState.region = regSel.value; renderNasGroups($('#nasList')); });
}
bindNasUi();

function supportBadge(supported) {
  if (supported === true) return '<span style="color:var(--accent);font-size:12px;">WireGuard</span>';
  if (supported === false) return '<span class="muted" style="font-size:12px;">URL publik</span>';
  return '<span class="muted" style="font-size:12px;">belum dicek</span>';
}

const nasTabBtn = document.querySelector('.tab[data-tab="nas"]');
if (nasTabBtn) nasTabBtn.addEventListener('click', () => {
  setTimeout(() => { if (typeof loadNasPanel === 'function') loadNasPanel(); }, 50);
});
function startEditRouter(id) {
  const r = routersCache.find((x) => x.id === id);
  if (r) openRouterModal(r);
}

if ($('#routersGroups')) $('#routersGroups').addEventListener('click', async (e) => {
  const revealBtn = e.target.closest('button[data-rt-reveal]');
  if (revealBtn) {
    const id = revealBtn.dataset.rtReveal;
    const span = document.querySelector(`[data-rt-pass="${CSS.escape(id)}"]`);
    if (!span) return;
    if (span.dataset.shown === '1') {
      span.textContent = '••••••••';
      span.dataset.shown = '0';
      return;
    }
    revealBtn.disabled = true;
    try {
      const res = await fetch(`/api/routers/${encodeURIComponent(id)}/credentials`).then((x) => x.json());
      if (res && res.ok) {
        span.textContent = res.data && res.data.password ? res.data.password : '(tanpa sandi)';
        span.dataset.shown = '1';
      } else if (window.pulseToast) {
        pulseToast((res && (res.error || res.message)) || 'Sandi tidak bisa dibuka.', 'error');
      }
    } catch (err) {
      if (window.pulseToast) pulseToast('Tidak bisa menghubungi server.', 'error');
    } finally {
      revealBtn.disabled = false;
    }
    return;
  }
  const toggleBtn = e.target.closest('button[data-toggle-router]');
  if (toggleBtn) {
    const r = routersCache.find((x) => x.id === toggleBtn.dataset.toggleRouter);
    if (!r) return;
    const turnOn = r.enabled === false;
    if (!turnOn && !(await pulseConfirm(`Pelanggan router "${r.label}" tidak akan dihitung di billing dan sinkronisasi, tetapi router tetap tersimpan.`, { title: 'Nonaktifkan router?', danger: true, okLabel: 'Nonaktifkan' }))) return;
    toggleBtn.disabled = true;
    try {
      const res = await fetch(`/api/routers/${encodeURIComponent(r.id)}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: turnOn }),
      }).then((x) => x.json());
      if (!res.ok) alert(res.error || 'Gagal mengubah status router.');
    } catch (err) {
      alert('Tidak bisa menghubungi server aplikasi.');
    }
    loadRoutersTable();
    return;
  }
  const editBtn = e.target.closest('button[data-edit-router]');
  if (editBtn) {
    startEditRouter(editBtn.dataset.editRouter);
    return;
  }
  const delBtn = e.target.closest('button[data-del-router]');
  if (delBtn) {
    if (!(await pulseConfirm('Router ini akan dihapus dari daftar Pulse. Konfigurasi di perangkat tidak berubah.', { title: 'Hapus router?', danger: true, okLabel: 'Hapus' }))) return;
    try {
      await fetch(`/api/routers/${encodeURIComponent(delBtn.dataset.delRouter)}`, { method: 'DELETE' });
    } catch (err) {}
    loadRoutersTable();
  }
});

$('#addRouterBtn').addEventListener('click', () => openRouterModal(null));

// ---------- Tab: Akun Web ----------
document.querySelector('.tab[data-tab="account"]').addEventListener('click', () => {
  loadUsersTable();
});

function fmtDate(iso) {
  if (!iso) return '—';
  try { return new Date(iso).toLocaleString('id-ID'); } catch (e) { return iso; }
}

async function loadUsersTable() {
  const tbody = $('#usersTableBody');
  try {
    const res = await fetch('/api/auth/users').then((r) => r.json()).catch(() => null);
    if (!res || !res.ok || !Array.isArray(res.data)) {
      const why = res && (res.message || (res.error === 'not_logged_in' ? 'Sesi berakhir, silakan login lagi.' : res.error)) || 'Tidak bisa menghubungi server.';
      tbody.innerHTML = `<tr><td colspan="7" class="muted">Gagal memuat daftar akun: ${esc(why)} <button type="button" class="btn-mini" data-reload-users>Coba lagi</button></td></tr>`;
      return;
    }
    const users = res.data;
    if (!users.length) { tbody.innerHTML = '<tr><td colspan="7" class="muted">Belum ada akun.</td></tr>'; return; }
    const fullAdmin = (u) => u.role === 'admin' && !(u.regions || []).length;
    const admins = users.filter(fullAdmin).length;
    tbody.innerHTML = users.map((u) => `
      <tr>
        <td data-label="Username">${esc(u.username)}${u.pending ? ' <span class="badge badge--warn">Menunggu</span>' : ''}</td>
        <td data-label="Email">${u.email ? esc(u.email) : '<span class="muted">—</span>'}</td>
        <td data-label="WhatsApp">${u.phone ? esc(u.phone) : '<span class="muted">—</span>'}</td>
        <td data-label="Peran"><span class="badge ${u.pending ? 'badge--warn' : (u.role === 'admin' ? 'badge--up' : 'badge--unmatched')}">${u.pending ? 'Menunggu persetujuan' : (u.owner ? 'Owner' : (u.role === 'admin' ? ((u.regions || []).length ? 'Admin Wilayah' : 'Admin') : 'Operator'))}</span></td>
        <td data-label="Wilayah">${(u.regions || []).length ? esc(u.regions.join(', ')) : '<span class="muted">Semua wilayah</span>'}</td>
        <td data-label="Dibuat">${esc(fmtDate(u.createdAt))}</td>
        <td data-label="">
          <div class="acc-actions">${u.pending && !u.owner && !window.pulseUser.regionAdmin ? `<button type="button" class="btn-mini" style="color:#15803d;" data-approve-user="${esc(u.id)}" data-username="${esc(u.username)}" data-regions="${esc((u.regions || []).join(', '))}">Setujui</button>` : ''}<button type="button" class="btn-mini" style="color:var(--accent);" data-edit-user="${esc(u.id)}" data-role="${esc(u.role)}" data-email="${esc(u.email || '')}" data-phone="${esc(u.phone || '')}" data-owner="${u.owner ? 1 : 0}" data-regions="${esc((u.regions || []).join(', '))}" data-username="${esc(u.username)}">Edit</button>
          <button type="button" class="btn-mini" data-del-user="${esc(u.id)}" ${users.length <= 1 || u.owner || (fullAdmin(u) && admins <= 1) ? `disabled title="${u.owner ? 'Akun owner tidak bisa dihapus' : 'Tidak bisa menghapus admin terakhir'}"` : ''}>Hapus</button></div>
        </td>
      </tr>
    `).join('');
  } catch (e) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted">Gagal memuat daftar akun.</td></tr>';
  }
}

$('#newUserRole').addEventListener('change', () => {
  $('#newUserRegionsField').querySelector('span').textContent = $('#newUserRole').value === 'admin' ? 'Wilayah (tidak perlu diisi: akses semua wilayah)' : 'Wilayah (pilih satu atau lebih)';
});

$('#usersTableBody').addEventListener('click', async (e) => {
  if (e.target.closest('[data-reload-users]')) { loadUsersTable(); return; }
  const approveBtn = e.target.closest('button[data-approve-user]');
  if (approveBtn) {
    const uname = approveBtn.dataset.username || '';
    const defRegions = approveBtn.dataset.regions || '';
    let regions = defRegions;
    if (!regions) {
      if (typeof pulsePrompt !== 'function') return;
      const input = await pulsePrompt('Wilayah untuk akun operator (pisahkan dengan koma)', '', { title: 'Setujui akun ' + uname, placeholder: 'Contoh: JATIPANCUR, ANCARAN' });
      if (input === null) return;
      regions = String(input || '').trim();
    }
    if (!regions) { if (window.pulseToast) pulseToast('Tentukan minimal satu wilayah untuk operator.', 'error'); return; }
    approveBtn.disabled = true;
    try {
      const r = await fetch(`/api/auth/users/${encodeURIComponent(approveBtn.dataset.approveUser)}/approve`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'operator', regions }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) { if (window.pulseToast) pulseToast(d.error || 'Gagal menyetujui akun.', 'error'); approveBtn.disabled = false; return; }
      if (window.pulseToast) pulseToast('Akun ' + uname + ' disetujui.', 'success');
      loadUsersTable();
    } catch (err) { approveBtn.disabled = false; if (window.pulseToast) pulseToast('Tidak bisa menghubungi server aplikasi.', 'error'); }
    return;
  }
  const edit = e.target.closest('button[data-edit-user]');
  if (edit) {
    const isOwner = edit.dataset.owner === '1';
    const userName = edit.closest('tr') ? edit.closest('tr').querySelector('[data-label="Username"]').textContent.trim() : '';
    const ov = document.createElement('div');
    ov.className = 'mod-overlay';
    ov.style.zIndex = '4000';
    ov.innerHTML = `<div class="mod-dialog" role="dialog" aria-modal="true" style="width:min(480px,100%)">
      <header><h3>Edit Akun${userName ? ' — ' + esc(userName) : ''}</h3><button class="mod-x" type="button" aria-label="Tutup">×</button></header>
      <div class="mod-body">
        <div class="mod-grid">
          <div class="full"><label class="mod-lbl">Wilayah akun<textarea id="aeuRegions" rows="2" placeholder="Contoh: JATIPANCUR, ANCARAN" ${isOwner ? 'disabled' : ''}>${esc(edit.dataset.regions || '')}</textarea>
            <small class="mod-note">Pisahkan dengan koma. ${isOwner ? 'Akun owner selalu memiliki akses semua wilayah.' : 'Admin: kosongkan = semua wilayah. Operator: kosongkan = menjadi Admin semua wilayah.'}</small></div>
          <label class="mod-lbl">Email${isOwner ? ' (boleh kosong)' : ''}<input type="email" id="aeuEmail" value="${esc(edit.dataset.email || '')}" autocomplete="off" placeholder="nama@perusahaan.com"/></label>
          <label class="mod-lbl">Nomor WhatsApp${isOwner ? ' (boleh kosong)' : ''}<input type="tel" id="aeuPhone" value="${esc(edit.dataset.phone || '')}" autocomplete="off" placeholder="08123456789"/></label>
          <div class="full"><label class="mod-lbl">Reset password <span class="muted">(opsional)</span><input type="password" id="aeuPassword" autocomplete="new-password" placeholder="Kosongkan bila tidak diubah (min. 6 karakter)"/></label></div>
        </div>
        <p class="mod-msg" id="aeuMsg"></p>
      </div>
      <footer><button type="button" class="btn-collapse" id="aeuCancel" style="flex:0 0 auto;width:auto;padding:10px 18px">Batal</button><button type="button" class="btn-login" id="aeuSave" style="flex:0 0 auto;width:auto;padding:10px 18px">Simpan Perubahan</button></footer>
    </div>`;
    document.body.appendChild(ov);
    const q = (sel) => ov.querySelector(sel);
    const close = () => ov.remove();
    q('.mod-x').onclick = close; q('#aeuCancel').onclick = close;
    ov.addEventListener('mousedown', (ev) => { if (ev.target === ov) close(); });
    setTimeout(() => { const el = q(isOwner ? '#aeuEmail' : '#aeuRegions'); if (el && !el.disabled) el.focus(); }, 40);
    q('#aeuSave').onclick = async () => {
      const msgEl = q('#aeuMsg');
      const regions = isOwner ? [] : q('#aeuRegions').value.split(',').map((x) => x.trim()).filter(Boolean);
      const emailIn = q('#aeuEmail').value.trim();
      const phoneIn = q('#aeuPhone').value.trim();
      msgEl.style.color = 'var(--danger)'; msgEl.textContent = '';
      if (!isOwner && !emailIn) { msgEl.textContent = 'Email wajib diisi.'; q('#aeuEmail').focus(); return; }
      if (!isOwner && !phoneIn) { msgEl.textContent = 'Nomor WhatsApp wajib diisi.'; q('#aeuPhone').focus(); return; }
      const newPass = q('#aeuPassword') ? q('#aeuPassword').value : '';
      if (newPass && newPass.length < 6) { msgEl.textContent = 'Password baru minimal 6 karakter.'; q('#aeuPassword').focus(); return; }
      const saveBtn = q('#aeuSave'); saveBtn.disabled = true; saveBtn.textContent = 'Menyimpan…';
      try {
        const payload = { role: isOwner ? 'admin' : (edit.dataset.role === 'admin' ? 'admin' : (regions.length ? 'operator' : 'admin')), regions, email: emailIn, phone: phoneIn };
        if (newPass) payload.password = newPass;
        const res = await fetch(`/api/auth/users/${encodeURIComponent(edit.dataset.editUser)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!data.ok) { msgEl.textContent = data.error || 'Gagal mengubah akun.'; saveBtn.disabled = false; saveBtn.textContent = 'Simpan Perubahan'; return; }
        close(); loadUsersTable();
        if (window.pulseToast) pulseToast(newPass ? 'Akun dan password diperbarui.' : 'Akun diperbarui.', 'success');
      } catch (err) {
        msgEl.textContent = 'Tidak bisa menghubungi server aplikasi.';
        saveBtn.disabled = false; saveBtn.textContent = 'Simpan Perubahan';
      }
    };
    return;
  }
  const btn = e.target.closest('button[data-del-user]');
  if (!btn || btn.disabled) return;
  if (!(await pulseConfirm('Akun ini tidak akan bisa login lagi. Riwayat aktivitasnya tetap tersimpan.', { title: 'Hapus akun?', danger: true, okLabel: 'Hapus' }))) return;
  try {
    const res = await fetch(`/api/auth/users/${encodeURIComponent(btn.dataset.delUser)}`, { method: 'DELETE' });
    const data = await res.json();
    if (data.ok && data.selfDeleted) {
      // akun yang sedang login menghapus dirinya sendiri -> kembali ke layar login akun
      stopPolling();
      checkAppAuth();
      return;
    }
  } catch (err) {}
  loadUsersTable();
});

$('#addUserBtn').addEventListener('click', async () => {
  const msgEl = $('#addUserMsg');
  msgEl.textContent = '';
  const payload = {
    username: $('#newUserUsername').value.trim(),
    password: $('#newUserPassword').value,
    role: $('#newUserRole').value === 'operator' ? 'operator' : 'admin',
    regionAdmin: $('#newUserRole').value === 'regadmin',
    regions: $('#newUserRole').value === 'admin' ? '' : $('#newUserRegions').value,
    email: $('#newUserEmail').value.trim(),
    phone: $('#newUserPhone').value.trim(),
  };
  if (!payload.username || !payload.password || payload.password.length < 6) {
    msgEl.style.color = 'var(--danger)';
    msgEl.textContent = 'Username wajib diisi dan password minimal 6 karakter.';
    return;
  }
  if (!payload.email || !payload.phone) {
    msgEl.style.color = 'var(--danger)';
    msgEl.textContent = 'Email dan nomor WhatsApp wajib diisi.';
    return;
  }
  try {
    const res = await fetch('/api/auth/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (data.ok) {
      msgEl.style.color = 'var(--accent)';
      msgEl.textContent = 'Akun ditambahkan.';
      $('#newUserUsername').value = '';
      $('#newUserPassword').value = '';
      $('#newUserRegions').value = '';
      $('#newUserEmail').value = '';
      $('#newUserPhone').value = '';
      loadUsersTable();
    } else {
      msgEl.style.color = 'var(--danger)';
      msgEl.textContent = data.error || 'Gagal menambah akun.';
    }
  } catch (e) {
    msgEl.style.color = 'var(--danger)';
    msgEl.textContent = 'Tidak bisa menghubungi server aplikasi.';
  }
});

$('#changePasswordBtn').addEventListener('click', async () => {
  const msgEl = $('#changePasswordMsg');
  msgEl.textContent = '';
  const currentPassword = $('#cpCurrent').value;
  const newPassword = $('#cpNew').value;
  if (!newPassword || newPassword.length < 6) {
    msgEl.style.color = 'var(--danger)';
    msgEl.textContent = 'Password baru minimal 6 karakter.';
    return;
  }
  try {
    const res = await fetch('/api/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    const data = await res.json();
    if (data.ok) {
      msgEl.style.color = 'var(--accent)';
      msgEl.textContent = 'Password berhasil diganti.';
      $('#cpCurrent').value = '';
      $('#cpNew').value = '';
    } else {
      msgEl.style.color = 'var(--danger)';
      msgEl.textContent = data.error || 'Gagal mengganti password.';
    }
  } catch (e) {
    msgEl.style.color = 'var(--danger)';
    msgEl.textContent = 'Tidak bisa menghubungi server aplikasi.';
  }
});

// ---------- Keamanan akun: 2FA & cabut sesi ----------
async function loadSecurity() {
  const msg = $('#secMsg');
  if (!msg) return;
  try {
    const res = await fetch('/api/auth/security', { credentials: 'same-origin' });
    if (!res.ok) return;
    const s = await res.json();
    const on = !!s.twoFactorEnabled;
    $('#sec2faStatus').textContent = on ? '2FA aktif' : '2FA belum aktif';
    $('#sec2faStatus').style.color = on ? 'var(--ok, #15803d)' : '';
    $('#sec2faStartBtn').hidden = on;
    $('#sec2faConfirmBtn').hidden = true;
    $('#sec2faDisableBtn').hidden = !on;
    $('#sec2faEnableBox').hidden = true;
    $('#sec2faHint').textContent = on
      ? 'Akun ini dilindungi kode 6 digit saat login. Pastikan aplikasi authenticator tetap dapat diakses.'
      : 'Aktifkan 2FA agar login memerlukan kode dari Google Authenticator / Authy.';
  } catch (e) { /* abaikan */ }
}

$('#sec2faStartBtn') && $('#sec2faStartBtn').addEventListener('click', async () => {
  const msg = $('#secMsg');
  msg.textContent = '';
  try {
    const res = await fetch('/api/auth/2fa/setup', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' } });
    const data = await res.json();
    if (!data.ok) { msg.style.color = 'var(--danger)'; msg.textContent = data.error || 'Gagal memulai 2FA.'; return; }
    $('#sec2faEnableBox').hidden = false;
    $('#sec2faSecret').value = data.secret;
    $('#sec2faConfirmBtn').hidden = false;
    $('#sec2faStartBtn').hidden = true;
    $('#sec2faHint').textContent = 'Tambahkan secret di atas ke aplikasi authenticator, lalu masukkan kode 6 digit untuk konfirmasi.';
    $('#sec2faCode').focus();
  } catch (e) {
    msg.style.color = 'var(--danger)'; msg.textContent = 'Tidak bisa menghubungi server.';
  }
});

$('#sec2faConfirmBtn') && $('#sec2faConfirmBtn').addEventListener('click', async () => {
  const msg = $('#secMsg');
  msg.textContent = '';
  try {
    const res = await fetch('/api/auth/2fa/enable', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: $('#sec2faCode').value.trim() }),
    });
    const data = await res.json();
    if (!data.ok) { msg.style.color = 'var(--danger)'; msg.textContent = data.error || 'Kode salah.'; return; }
    msg.style.color = 'var(--accent)'; msg.textContent = '2FA berhasil diaktifkan.';
    $('#sec2faCode').value = '';
    await loadSecurity();
  } catch (e) {
    msg.style.color = 'var(--danger)'; msg.textContent = 'Tidak bisa menghubungi server.';
  }
});

$('#sec2faDisableBtn') && $('#sec2faDisableBtn').addEventListener('click', async () => {
  const msg = $('#secMsg');
  msg.textContent = '';
  const password = window.prompt('Masukkan password akun untuk menonaktifkan 2FA:');
  if (!password) return;
  const code = window.prompt('Masukkan kode 2FA saat ini (6 digit):');
  if (!code) return;
  try {
    const res = await fetch('/api/auth/2fa/disable', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, code }),
    });
    const data = await res.json();
    if (!data.ok) { msg.style.color = 'var(--danger)'; msg.textContent = data.error || 'Gagal menonaktifkan 2FA.'; return; }
    msg.style.color = 'var(--accent)'; msg.textContent = '2FA dinonaktifkan.';
    await loadSecurity();
  } catch (e) {
    msg.style.color = 'var(--danger)'; msg.textContent = 'Tidak bisa menghubungi server.';
  }
});

$('#revokeOthersBtn') && $('#revokeOthersBtn').addEventListener('click', async () => {
  const msg = $('#secMsg');
  if (!window.confirm('Cabut semua sesi login lain? Perangkat lain akan diminta login ulang.')) return;
  try {
    const res = await fetch('/api/auth/sessions/revoke', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ all: false }),
    });
    const data = await res.json();
    msg.style.color = data.ok ? 'var(--accent)' : 'var(--danger)';
    msg.textContent = data.ok ? 'Sesi lain dicabut.' : (data.error || 'Gagal mencabut sesi.');
  } catch (e) {
    msg.style.color = 'var(--danger)'; msg.textContent = 'Tidak bisa menghubungi server.';
  }
});

$('#revokeAllBtn') && $('#revokeAllBtn').addEventListener('click', async () => {
  if (!window.confirm('Keluar dari SEMUA perangkat, termasuk perangkat ini?')) return;
  try {
    await fetch('/api/auth/sessions/revoke', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ all: true }),
    });
    window.location.href = '/';
  } catch (e) {
    const msg = $('#secMsg');
    msg.style.color = 'var(--danger)'; msg.textContent = 'Tidak bisa menghubungi server.';
  }
});


async function tick() {
  if (window.pulseUser.role === 'operator') {
    await Promise.all([refreshStatus(), refreshPpp()]);
    return;
  }
  await Promise.all([
    refreshStatus(),
    refreshPpp(),
    refreshInterfaces(),
    refreshTraffic(),
    refreshAggregatePulse(),
    refreshAcs(),
  ]);
}

// ---------- Pindah router langsung dari dashboard ----------
// Pilih router lain di kartu Status Server -> koneksi pindah, tampilan lama dikosongkan, dan semua data
// (status, PPPoE, interface, traffic) langsung diambil dari router baru tanpa menunggu siklus berikutnya.
let dashActiveRouter = '';
async function loadDashRouters() {
  const wrap = $('#ovRouterWrap'), sel = $('#ovRouterSelect');
  if (!wrap || !sel) return;
  try {
    const res = await fetch('/api/routers').then((r) => r.json());
    const list = (res && res.data) || [];
    dashActiveRouter = (res && res.active) || '';
    sel.innerHTML = list.map((r) => `<option value="${esc(r.id)}" data-icon="router" data-sub="${esc(r.host)}${r.port ? ':' + esc(String(r.port)) : ''}"${r.id === dashActiveRouter ? ' data-badge="Terhubung"' : ''}>${esc(r.label || r.host)}</option>`).join('');
    if (dashActiveRouter) sel.value = dashActiveRouter;
    wrap.hidden = list.length < 2;
  } catch (e) { wrap.hidden = true; }
}

function resetDashboardState() {
  routerEpoch++; liveBase.clear();
  ['#ovIdentity', '#ovCpu', '#ovCpuName', '#ovCpuCount', '#ovCpuFreq', '#ovArch', '#ovPlatform', '#ovBoard', '#ovMemUsed', '#ovMem',
    '#ovDiskUsed', '#ovDisk', '#ovBuild', '#ovChecked', '#ovPppCount', '#ovIfUp', '#ovIfDown'].forEach((q) => { const e = $(q); if (e) e.textContent = '—'; });
  const up = $('#ovUptime'); if (up) up.textContent = '—';
  const ver = $('#ovVersion'); if (ver) { ver.hidden = true; ver.textContent = ''; }
  ['#ovCpuBar', '#ovMemBar', '#ovDiskBar'].forEach((q) => setMeter(q, null));
  ['#ovModelBox', '#ovFwBox'].forEach((q) => { const b = $(q); if (b) b.hidden = true; });
  renderHealth(null);
  const dot = $('#connStatus .dot'), txt = $('#connStatus .conn-text');
  if (dot) dot.className = 'dot'; if (txt) txt.textContent = 'menghubungkan…';
  pulseHistory.length = 0; drawPulse(); $('#pulseTotal').textContent = '—';
  resetTrafficHistory(); drawTrafficChart();
  pppData = []; ifData = []; prevIfSnapshot = null;
  const ts = $('#trafficIfaceSelect'); if (ts) ts.innerHTML = '';
}

// Dipanggil setelah koneksi ke router baru sukses (juga oleh filter router di Pelanggan)
window.pulseAfterRouterConnect = function () {
  stopPolling();
  resetDashboardState();
  startPolling(); // langsung tick() + muat ulang daftar router
};

$('#ovRouterSelect').addEventListener('change', async () => {
  const sel = $('#ovRouterSelect'), id = sel.value, prev = dashActiveRouter;
  if (!id || id === prev) return;
  sel.disabled = true;
  stopPolling();
  resetDashboardState();
  let ok = false, err = '';
  try {
    const r = await fetch(`/api/routers/${encodeURIComponent(id)}/connect`, { method: 'POST' });
    const d = await r.json(); ok = !!d.ok; err = d.error || '';
  } catch (e) { err = 'Tidak bisa menghubungi server aplikasi.'; }
  sel.disabled = false;
  if (!ok) {
    sel.value = prev;
    startPolling(); // koneksi lama masih aktif
    if (window.pulseToast) window.pulseToast('Gagal pindah router: ' + (err || 'tidak bisa terhubung'), 'error');
    return;
  }
  startPolling();
});

checkAppAuth();
