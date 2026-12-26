// ===== 설정 (기존 Google Drive 구조와 100% 동일하게 유지) =====
const CLIENT_ID = '561191719904-vdpjgrg86jtfjj17u4ltghin0t4t7lio.apps.googleusercontent.com';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = '일기장';
const PHOTO_FOLDER_NAME = '사진';
const PHOTO_MAX_PX = 1600;
const THUMB_PX = 240;
const UPLOAD_CONCURRENCY = 3;
const PHOTO_CACHE_MAX = 150;
const EMERGENCY_KEY = 'diary_emergency_draft';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

// ===== 상태 =====
let token = null;          // {access_token, expires_at}
let tokenClient = null;
let started = false;
let folderId = null;
let photoFolderId = null;
let folderPromise = null;  // 폴더 중복 생성 방지 단일 Promise

let index = {};            // 'YYYY-MM-DD' -> {id, mt}
let entries = {};          // 'YYYY-MM-DD' -> {text, photos:[{id,name}], cover, mt, local, extra?}
let pending = {};          // 오프라인 미전송 날짜 -> true
let photoCache = {};       // 사진 id -> object URL
let photoPending = {};     // 중복 사진 fetch 방지 Promise 맵

let viewYear, viewMonth;
let currentDate = null;
let currentTab = 'cal';    // 'cal' | 'feed'
let photoOnly = false;
let viewerIndex = 0;
let memoryDate = null;

// 데이터 유실 방지 가드
const loadedDates = new Set();
const dirty = new Set();
let saveTimer = null;
const saving = {};
const uploadSlots = {};    // date -> [{tempId, file, previewUrl, status, error, photo}]

// 레이어 스택 (안드로이드 뒤로가기 1단계씩 닫힘)
const layerStack = [];
let handlingPop = false;

const $ = id => document.getElementById(id);
const DOW = ['일', '월', '화', '수', '목', '금', '토'];
const pad = n => String(n).padStart(2, '0');
const fmt = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const isNetworkError = e => e instanceof TypeError || !navigator.onLine;
const blank = () => ({ text: '', photos: [], cover: null, mt: null, local: false });

// ===== 동시 실행 제한 큐 (Drive 429 및 모바일 데이터 폭격 방지) =====
function makeLimiter(max) {
  let active = 0;
  const q = [];
  const next = () => {
    while (active < max && q.length) {
      active++;
      const { fn, resolve, reject } = q.shift();
      Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); });
    }
  };
  return fn => new Promise((resolve, reject) => { q.push({ fn, resolve, reject }); next(); });
}
const entryFetchLimit = makeLimiter(4);
const photoFetchLimit = makeLimiter(3);

// ===== IndexedDB 캐시 (5MB 한계 해소 + 사진 기기 캐시) =====
const IDB = (() => {
  const DB_NAME = 'diary-db-v1';
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    if (!('indexedDB' in window)) return Promise.resolve(null);
    dbPromise = new Promise(resolve => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
          if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries');
          if (!db.objectStoreNames.contains('photos')) {
            const st = db.createObjectStore('photos', { keyPath: 'id' });
            st.createIndex('ts', 'ts');
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return dbPromise;
  }

  async function tx(store, mode, fn) {
    const db = await open();
    if (!db) return null;
    return new Promise(resolve => {
      try {
        const t = db.transaction(store, mode);
        const st = t.objectStore(store);
        const r = fn(st);
        let val;
        if (r && 'onsuccess' in r) r.onsuccess = () => { val = r.result; };
        t.oncomplete = () => resolve(val);
        t.onerror = () => resolve(null);
        t.onabort = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  return {
    getKV: key => tx('kv', 'readonly', st => st.get(key)),
    setKV: (key, val) => tx('kv', 'readwrite', st => st.put(val, key)),
    putEntry: (date, entry) => tx('entries', 'readwrite', st => st.put(entry, date)),
    deleteEntry: date => tx('entries', 'readwrite', st => st.delete(date)),
    getAllEntries: async () => {
      const db = await open();
      if (!db) return null;
      return new Promise(resolve => {
        const out = {};
        try {
          const t = db.transaction('entries', 'readonly');
          const req = t.objectStore('entries').openCursor();
          req.onsuccess = e => {
            const c = e.target.result;
            if (c) { out[c.key] = c.value; c.continue(); }
            else resolve(out);
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    },
    getPhoto: async id => {
      const rec = await tx('photos', 'readonly', st => st.get(id));
      if (!rec || !rec.blob) return null;
      // 최근 접근 시각 갱신 (비동기, 대기 안 함)
      tx('photos', 'readwrite', st => st.put({ id, blob: rec.blob, ts: Date.now() }));
      return rec.blob;
    },
    putPhoto: async (id, blob) => {
      await tx('photos', 'readwrite', st => st.put({ id, blob, ts: Date.now() }));
      IDB.prunePhotos();
    },
    deletePhoto: id => tx('photos', 'readwrite', st => st.delete(id)),
    countPhotos: () => tx('photos', 'readonly', st => st.count()),
    prunePhotos: async () => {
      const db = await open();
      if (!db) return;
      try {
        const t = db.transaction('photos', 'readwrite');
        const st = t.objectStore('photos');
        const cntReq = st.count();
        cntReq.onsuccess = () => {
          let excess = cntReq.result - PHOTO_CACHE_MAX;
          if (excess <= 0) return;
          const cur = st.index('ts').openCursor();
          cur.onsuccess = e => {
            const c = e.target.result;
            if (c && excess > 0) { c.delete(); excess--; c.continue(); }
          };
        };
      } catch {}
    }
  };
})();

// ===== 비상 동기 백업 (앱 휙 닫을 때 단 1글자도 유실 방지) =====
function saveEmergencyDraft(date) {
  if (!date || !entries[date] || !loadedDates.has(date)) return;
  try {
    const e = entries[date];
    localStorage.setItem(EMERGENCY_KEY, JSON.stringify({
      date,
      text: e.text,
      photos: e.photos,
      cover: e.cover,
      mt: e.mt,
      extra: e.extra,
      ts: Date.now()
    }));
  } catch {
    // 썸네일 때문에 실패하면 썸네일 빼고 텍스트+사진목록만이라도 반드시 저장
    try {
      const e = entries[date];
      localStorage.setItem(EMERGENCY_KEY, JSON.stringify({
        date,
        text: e.text,
        photos: e.photos,
        cover: null,
        mt: e.mt,
        extra: e.extra,
        ts: Date.now()
      }));
    } catch {}
  }
}
function clearEmergencyDraft(date) {
  try {
    const raw = localStorage.getItem(EMERGENCY_KEY);
    if (!raw) return;
    const d = JSON.parse(raw);
    if (!date || d.date === date) localStorage.removeItem(EMERGENCY_KEY);
  } catch {}
}

// ===== 로컬 캐시 로드 & 저장 (localStorage -> IndexedDB 무손실 자동 이관) =====
async function loadCache() {
  // 1) IndexedDB 우선 로드
  const idbIndex = await IDB.getKV('index');
  const idbPending = await IDB.getKV('pending');
  const idbEntries = await IDB.getAllEntries();

  if (idbIndex && typeof idbIndex === 'object') index = idbIndex;
  if (idbPending && typeof idbPending === 'object') pending = idbPending;
  if (idbEntries && typeof idbEntries === 'object') entries = idbEntries;

  // 2) 기존 localStorage 캐시/미전송 데이터 병합 및 자동 이관
  let lsIndex = null, lsEntries = null, lsPending = null;
  try { lsIndex = JSON.parse(localStorage.getItem('index') || 'null'); } catch {}
  try { lsEntries = JSON.parse(localStorage.getItem('entries') || 'null'); } catch {}
  try { lsPending = JSON.parse(localStorage.getItem('pending') || 'null'); } catch {}

  if (lsIndex && typeof lsIndex === 'object' && !Object.keys(index).length) {
    let valid = true;
    for (const d in lsIndex) if (typeof lsIndex[d] !== 'object') { valid = false; break; }
    if (valid) { index = lsIndex; IDB.setKV('index', index); }
  }
  if (lsPending && typeof lsPending === 'object') {
    for (const d in lsPending) pending[d] = true;
    IDB.setKV('pending', pending);
  }
  if (lsEntries && typeof lsEntries === 'object') {
    let migrated = false;
    for (const d in lsEntries) {
      const e = lsEntries[d];
      if (!e) continue;
      if (!entries[d] || e.local) {
        entries[d] = e;
        IDB.putEntry(d, e);
        migrated = true;
      }
    }
    // 이관 끝났으면 localStorage 5MB 부담 덜어주기 (단, pending이 없을 때만)
    if (migrated && Object.keys(pending).length === 0) {
      try { localStorage.removeItem('entries'); } catch {}
    }
  }

  // 3) 비상 동기 드래프트 복구 (이전 세션이 저장 중 강제 종료된 경우)
  try {
    const raw = localStorage.getItem(EMERGENCY_KEY);
    if (raw) {
      const em = JSON.parse(raw);
      if (em && em.date) {
        entries[em.date] = {
          text: em.text || '',
          photos: Array.isArray(em.photos) ? em.photos : [],
          cover: em.cover || (entries[em.date]?.cover ?? null),
          mt: em.mt || null,
          local: true,
          extra: em.extra
        };
        pending[em.date] = true;
        loadedDates.add(em.date);
        IDB.putEntry(em.date, entries[em.date]);
        IDB.setKV('pending', pending);
      }
    }
  } catch {}

  for (const d in index) if (typeof index[d] !== 'object') { index = {}; break; }
  for (const d in entries) {
    if (entries[d] && entries[d].local) {
      pending[d] = true;
      loadedDates.add(d);
    }
  }
}

function persistEntryCache(date) {
  if (!entries[date]) return;
  IDB.putEntry(date, entries[date]);
}
function persistIndex() {
  IDB.setKV('index', index);
  try { localStorage.setItem('index', JSON.stringify(index)); } catch {}
}
function persistPending() {
  IDB.setKV('pending', pending);
  try { localStorage.setItem('pending', JSON.stringify(pending)); } catch {}
}

function hasEntry(date) { return !!(index[date] || pending[date]); }
function entryFresh(date) {
  const e = entries[date];
  if (!e) return false;
  if (e.local || pending[date]) return true;
  if (!index[date]) return false;
  return e.mt === index[date].mt;
}
function isUploading(date) {
  return (uploadSlots[date] || []).some(s => s.status === 'uploading');
}
function anyUploading() {
  return Object.keys(uploadSlots).some(d => isUploading(d));
}

// ===== 안드로이드 뒤로가기 레이어 스택 =====
function pushLayer(name) {
  if (layerStack[layerStack.length - 1] === name) return;
  layerStack.push(name);
  history.pushState({ layer: name, depth: layerStack.length }, '');
}
function requestCloseLayer(name) {
  const idx = layerStack.lastIndexOf(name);
  if (idx >= 0) history.back();
  else closeLayerUI(name);
}
function closeLayerUI(name) {
  if (name === 'sheet') closeSheetUI(false);
  else if (name === 'menu') closeMenuUI();
  else if (name === 'viewer') closeViewerUI();
  else if (name === 'day') closeDayUI();
  else if (name === 'search') closeSearchUI();
  else if (name === 'year') closeYearUI();
}
window.addEventListener('popstate', () => {
  if (!layerStack.length) return;
  handlingPop = true;
  const top = layerStack.pop();
  try { closeLayerUI(top); } finally { handlingPop = false; }
});

// ===== 테마 (자동 / 라이트 / 다크 + 삼성 브라우저 상태바 동기화) =====
const THEME_ICONS = {
  auto: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 3v18"/><path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" opacity="0.22"/></svg>',
  light: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>',
  dark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>'
};
const THEME_LABELS = { auto: '시스템 테마', light: '라이트 모드', dark: '다크 모드' };

function getThemePref() {
  const v = localStorage.getItem('diary_theme');
  return (v === 'light' || v === 'dark') ? v : 'auto';
}
function applyTheme(pref) {
  if (pref === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', pref);
  const darkNow = pref === 'dark' || (pref === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const meta = $('themeColorMeta');
  if (meta) meta.setAttribute('content', darkNow ? '#161412' : '#f8f5ef');
  const btn = $('themeBtn');
  if (btn) {
    btn.innerHTML = THEME_ICONS[pref];
    btn.title = `테마: ${THEME_LABELS[pref]}`;
  }
}
function cycleTheme() {
  const order = ['auto', 'light', 'dark'];
  const next = order[(order.indexOf(getThemePref()) + 1) % order.length];
  localStorage.setItem('diary_theme', next);
  applyTheme(next);
  showToast(THEME_LABELS[next]);
}

// ===== 토스트 & 커스텀 하단 시트 =====
let toastTimer = null;
function showToast(msg, opts = {}) {
  const ms = typeof opts === 'number' ? opts : (opts.ms ?? 2300);
  const actionText = typeof opts === 'object' ? opts.actionText : null;
  const onAction = typeof opts === 'object' ? opts.onAction : null;
  const el = $('toast');
  el.innerHTML = `<span class="toast-msg">${esc(msg)}</span>`;
  if (actionText && onAction) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'toast-act';
    b.textContent = actionText;
    b.onclick = () => { el.classList.add('hidden'); onAction(); };
    el.appendChild(b);
  }
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  if (ms > 0) toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

let sheetResolve = null;
function confirmSheet({ title, desc, confirmText = '확인', danger = true, replaceTop = false }) {
  return new Promise(resolve => {
    sheetResolve = resolve;
    $('sheetTitle').textContent = title;
    $('sheetDesc').textContent = desc || '';
    $('sheetDesc').classList.toggle('hidden', !desc);
    $('sheetConfirm').textContent = confirmText;
    $('sheetConfirm').classList.toggle('danger', danger);
    $('sheetBackdrop').classList.remove('hidden');
    if (replaceTop && layerStack.length) {
      layerStack[layerStack.length - 1] = 'sheet';
      history.replaceState({ layer: 'sheet', depth: layerStack.length }, '');
    } else {
      pushLayer('sheet');
    }
  });
}
function closeSheetUI(result) {
  $('sheetBackdrop').classList.add('hidden');
  if (sheetResolve) {
    const fn = sheetResolve;
    sheetResolve = null;
    fn(result);
  }
}
function answerSheet(result) {
  const fn = sheetResolve;
  sheetResolve = null;
  $('sheetBackdrop').classList.add('hidden');
  if (layerStack[layerStack.length - 1] === 'sheet') history.back();
  if (fn) fn(result);
}

// ===== 설정 및 백업 시트 =====
async function openMenu() {
  const totalDays = new Set([...Object.keys(index), ...Object.keys(pending)]).size;
  const cachedPhotos = (await IDB.countPhotos()) || 0;
  $('cacheStatText').textContent = `일기 ${totalDays}일, 기기 사진 캐시 ${cachedPhotos}장`;
  $('menuBackdrop').classList.remove('hidden');
  pushLayer('menu');
}
function closeMenuUI() {
  $('menuBackdrop').classList.add('hidden');
}

// ===== 로그인 =====
function onGisLoaded() {
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID,
    scope: SCOPE,
    callback: resp => {
      if (resp.error) {
        if (!started) $('loginMsg').textContent = '로그인 실패: ' + resp.error;
        else $('banner').classList.remove('hidden');
        return;
      }
      token = { access_token: resp.access_token, expires_at: Date.now() + resp.expires_in * 1000 };
      localStorage.setItem('token', JSON.stringify(token));
      $('banner').classList.add('hidden');
      if (started) {
        showToast('Google 연결을 갱신했습니다');
        flush();
        flushPending();
        resync();
      } else {
        start();
      }
    }
  });
  $('loginBtn').disabled = false;
  $('loginBtn').textContent = 'Google 계정으로 로그인';
}

function loadToken() {
  try {
    const t = JSON.parse(localStorage.getItem('token'));
    if (t && t.expires_at > Date.now() + 60000) token = t;
  } catch {}
}

function showLogin(msg) {
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
  if (msg) $('loginMsg').textContent = msg;
}

function tokenExpired() {
  if (token) {
    token = null;
    localStorage.removeItem('token');
  }
  if (started) $('banner').classList.remove('hidden');
  else showLogin('로그인이 만료되었습니다. 다시 로그인해 주세요.');
}

async function logout() {
  closeMenuUI();
  const ok = await confirmSheet({
    title: '로그아웃할까요?',
    desc: '저장된 일기는 Google Drive에 그대로 남아 있습니다.',
    confirmText: '로그아웃',
    danger: false,
    replaceTop: layerStack[layerStack.length - 1] === 'menu'
  });
  if (!ok) return;
  if (token && window.google) google.accounts.oauth2.revoke(token.access_token);
  token = null;
  localStorage.removeItem('token');
  location.reload();
}

// ===== Drive API =====
async function api(url, opts = {}) {
  if (!token) { tokenExpired(); throw new Error('로그인 만료'); }
  const headers = Object.assign({}, opts.headers, { Authorization: 'Bearer ' + token.access_token });
  const res = await fetch(url, Object.assign({}, opts, { headers }));
  if (res.status === 401) { tokenExpired(); throw new Error('로그인 만료'); }
  if (!res.ok) throw new Error(`Drive 오류 ${res.status}`);
  return res;
}

async function findOrCreateFolder(name, parent) {
  let q = `name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  if (parent) q += ` and '${parent}' in parents`;
  const r = await (await api(`${API}/files?q=${encodeURIComponent(q)}&fields=files(id)`)).json();
  if (r.files.length) return r.files[0].id;
  const meta = { name, mimeType: 'application/vnd.google-apps.folder' };
  if (parent) meta.parents = [parent];
  const c = await (await api(`${API}/files?fields=id`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(meta)
  })).json();
  return c.id;
}

// 폴더 중복 생성 방지 단일 진입점
function ensureFolders() {
  if (folderId && photoFolderId) return Promise.resolve({ folderId, photoFolderId });
  if (!folderPromise) {
    folderPromise = (async () => {
      try {
        folderId = await findOrCreateFolder(FOLDER_NAME);
        photoFolderId = await findOrCreateFolder(PHOTO_FOLDER_NAME, folderId);
        return { folderId, photoFolderId };
      } catch (e) {
        folderPromise = null;
        throw e;
      }
    })();
  }
  return folderPromise;
}

async function loadIndex() {
  const { folderId: fid } = await ensureFolders();
  const found = {};
  let pageToken = '';
  do {
    const q = `'${fid}' in parents and name contains '.json' and trashed=false`;
    let url = `${API}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,modifiedTime)&pageSize=1000`;
    if (pageToken) url += '&pageToken=' + pageToken;
    const r = await (await api(url)).json();
    for (const f of r.files) {
      const d = f.name.replace(/\.json$/, '');
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) found[d] = { id: f.id, mt: f.modifiedTime };
    }
    pageToken = r.nextPageToken || '';
  } while (pageToken);
  index = found;
  persistIndex();
  for (const d in entries) {
    if (!index[d] && d !== currentDate && !entries[d].local && !pending[d]) {
      delete entries[d];
      IDB.deleteEntry(d);
    }
  }
}

async function loadEntry(date) {
  if (entryFresh(date)) {
    loadedDates.add(date);
    return entries[date];
  }
  if (!index[date]) {
    entries[date] = blank();
    loadedDates.add(date);
    return entries[date];
  }
  const raw = await entryFetchLimit(async () =>
    (await api(`${API}/files/${index[date].id}?alt=media`)).json()
  );
  // 대기 사이 사용자가 로컬 수정했으면 덮어쓰지 않음
  if (entries[date] && (entries[date].local || pending[date])) {
    loadedDates.add(date);
    return entries[date];
  }
  const extra = {};
  for (const k in raw) {
    if (!['date', 'text', 'photos', 'cover'].includes(k)) extra[k] = raw[k];
  }
  entries[date] = {
    text: raw.text || '',
    photos: Array.isArray(raw.photos) ? raw.photos : [],
    cover: raw.cover || null,
    mt: index[date].mt,
    local: false,
    extra: Object.keys(extra).length ? extra : undefined
  };
  loadedDates.add(date);
  persistEntryCache(date);

  if (entries[date].photos.length && !entries[date].cover) {
    const ent = entries[date];
    updateCover(ent)
      .then(() => saveEntry(date))
      .then(() => {
        if (viewYear === parse(date).getFullYear() && viewMonth === parse(date).getMonth()) renderGrid();
      })
      .catch(() => {});
  }
  return entries[date];
}

async function ensureMonthEntries(y, m) {
  const prefix = `${y}-${pad(m + 1)}`;
  const dates = Object.keys(index).filter(d => d.startsWith(prefix) && !entryFresh(d));
  if (!dates.length) return;
  await Promise.all(dates.map(d => loadEntry(d).catch(() => {})));
  if (viewYear === y && viewMonth === m) renderGrid();
}

async function ensureAllEntries(onProgress) {
  const dates = Object.keys(index).filter(d => !entryFresh(d));
  let done = 0;
  await Promise.all(dates.map(d =>
    loadEntry(d).catch(() => {}).finally(() => {
      done++;
      if (onProgress) onProgress(done, dates.length);
    })
  ));
}

async function uploadMultipart(meta, blob) {
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }));
  form.append('file', blob);
  return (await api(`${UPLOAD}/files?uploadType=multipart&fields=id,modifiedTime`, { method: 'POST', body: form })).json();
}

function saveEntry(date) {
  saving[date] = (saving[date] || Promise.resolve()).catch(() => {}).then(() => writeEntry(date));
  return saving[date];
}

async function writeEntry(date) {
  if (!loadedDates.has(date)) return;
  const e = entries[date];
  if (!e) return;

  const isEmpty = !e.text.trim() && e.photos.length === 0;
  if (isEmpty) {
    if (isUploading(date)) return;
    if (index[date]) {
      await api(`${API}/files/${index[date].id}`, { method: 'DELETE' });
      delete index[date];
      persistIndex();
    }
    e.mt = null;
    persistEntryCache(date);
    clearEmergencyDraft(date);
    return;
  }

  const payload = Object.assign({}, e.extra || {}, {
    date,
    text: e.text,
    photos: e.photos,
    cover: e.cover
  });
  const body = JSON.stringify(payload);
  let r;
  if (index[date]) {
    r = await (await api(`${UPLOAD}/files/${index[date].id}?uploadType=media&fields=id,modifiedTime`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body
    })).json();
  } else {
    const { folderId: fid } = await ensureFolders();
    r = await uploadMultipart({ name: date + '.json', parents: [fid] }, new Blob([body], { type: 'application/json' }));
  }
  index[date] = { id: r.id, mt: r.modifiedTime };
  e.mt = r.modifiedTime;
  persistIndex();
  persistEntryCache(date);
  clearEmergencyDraft(date);
}

// 사진 로드: 메모리 캐시 -> IndexedDB 기기 캐시 -> Drive API (동시 3개 제한)
async function photoUrl(id) {
  if (photoCache[id]) return photoCache[id];
  if (photoPending[id]) return photoPending[id];
  photoPending[id] = (async () => {
    try {
      const cachedBlob = await IDB.getPhoto(id);
      if (cachedBlob) {
        return photoCache[id] = URL.createObjectURL(cachedBlob);
      }
      const blob = await photoFetchLimit(async () =>
        (await api(`${API}/files/${id}?alt=media`)).blob()
      );
      IDB.putPhoto(id, blob);
      return photoCache[id] = URL.createObjectURL(blob);
    } finally {
      delete photoPending[id];
    }
  })();
  return photoPending[id];
}

// 고화소(200MP 등) 메모리 절약 + EXIF 회전 자동 반영 리사이즈
async function resizeImage(blob, max, quality) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * s));
      const h = Math.max(1, Math.round(bmp.height * s));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d').drawImage(bmp, 0, 0, w, h);
      bmp.close();
      return await new Promise((resolve, reject) =>
        c.toBlob(b => b ? resolve(b) : reject(new Error('이미지 변환 실패')), 'image/jpeg', quality)
      );
    } catch {}
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objUrl = URL.createObjectURL(blob);
    img.onload = () => {
      const s = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * s));
      c.height = Math.max(1, Math.round(img.height * s));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(objUrl);
      c.toBlob(b => b ? resolve(b) : reject(new Error('이미지 변환 실패')), 'image/jpeg', quality);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      reject(new Error('HEIC 등 미지원 형식은 JPG로 변환해 주세요'));
    };
    img.src = objUrl;
  });
}

async function makeThumb(blob) {
  const small = await resizeImage(blob, THUMB_PX, 0.72);
  return new Promise(r => {
    const fr = new FileReader();
    fr.onload = () => r(fr.result);
    fr.readAsDataURL(small);
  });
}

async function updateCover(e) {
  if (!e.photos.length) { e.cover = null; return; }
  const url = await photoUrl(e.photos[0].id);
  e.cover = await makeThumb(await (await fetch(url)).blob());
}

// ===== 시작 / 동기화 =====
async function start() {
  started = true;
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  renderGrid();
  updateOnThisDay();
  await resync();
  flushPending();
}

async function resync() {
  if (!navigator.onLine) { setStatus('오프라인'); return; }
  if (!token) return;
  setStatus('동기화 중…');
  try {
    await loadIndex();
    renderGrid();
    updateOnThisDay();
    if (currentTab === 'feed') resetFeed();
    setStatus('');
    if (currentDate && !dirty.has(currentDate) && !isUploading(currentDate) && !entryFresh(currentDate)) {
      const d = currentDate;
      const e = await loadEntry(d);
      if (currentDate === d && !dirty.has(d)) {
        $('text').value = e.text;
        autoResizeText();
        updateMeta();
        renderPhotos();
      }
    }
    ensureMonthEntries(viewYear, viewMonth);
  } catch (e) {
    setStatus(e.message === '로그인 만료' ? '' : '동기화 실패: ' + e.message);
  }
}

async function flushPending() {
  if (!navigator.onLine || !token) return;
  for (const date of Object.keys(pending)) {
    if (!entries[date]) { delete pending[date]; continue; }
    loadedDates.add(date);
    try {
      await saveEntry(date);
      delete pending[date];
      if (!dirty.has(date)) entries[date].local = false;
      persistPending();
      persistEntryCache(date);
      if (currentDate === date) setSaveState('저장됨', 'saved');
    } catch {}
  }
  renderGrid();
}

function setStatus(t) { $('statusText').textContent = t; }
function setSaveState(t, kind = '') {
  const el = $('saveState');
  el.textContent = t;
  el.className = 'save-chip' + (kind ? ' ' + kind : '');
}

// ===== N년 전 오늘 =====
function updateOnThisDay() {
  const bar = $('onThisDay');
  const now = new Date();
  const suffix = `-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const thisY = now.getFullYear();
  const matches = Object.keys(index)
    .filter(d => d.endsWith(suffix) && Number(d.slice(0, 4)) < thisY)
    .sort()
    .reverse();
  if (!matches.length) {
    memoryDate = null;
    bar.classList.add('hidden');
    return;
  }
  memoryDate = matches[0];
  const yearsAgo = thisY - Number(memoryDate.slice(0, 4));
  $('memoryTag').textContent = `${yearsAgo}년 전 오늘`;
  const e = entries[memoryDate];
  if (e && e.text.trim()) {
    $('memoryText').textContent = firstLine(e.text);
  } else {
    $('memoryText').textContent = `${memoryDate.replace(/-/g, '.')} 기록 열어보기`;
    if (token && !e) {
      loadEntry(memoryDate).then(loaded => {
        if (memoryDate === matches[0] && loaded.text.trim()) {
          $('memoryText').textContent = firstLine(loaded.text);
        }
      }).catch(() => {});
    }
  }
  bar.classList.remove('hidden');
}

// ===== 달력 =====
function firstLine(text) { return text.trim().split('\n')[0].slice(0, 60); }

function updateDockToday() {
  const today = fmt(new Date());
  $('dockTodayLabel').textContent = hasEntry(today) ? '오늘 일기 열기' : '오늘 쓰기';
  const now = new Date();
  const isCurrentMonth = viewYear === now.getFullYear() && viewMonth === now.getMonth();
  $('thisMonthBtn').classList.toggle('hidden', isCurrentMonth || currentTab !== 'cal');
}

function renderGrid() {
  const grid = $('grid');
  grid.innerHTML = '';
  const startDow = new Date(viewYear, viewMonth, 1).getDay();
  const days = new Date(viewYear, viewMonth + 1, 0).getDate();
  const today = fmt(new Date());

  for (let i = 0; i < startDow; i++) {
    const c = document.createElement('div');
    c.className = 'cell empty';
    grid.appendChild(c);
  }

  for (let d = 1; d <= days; d++) {
    const date = fmt(new Date(viewYear, viewMonth, d));
    const c = document.createElement('div');
    c.className = 'cell';
    if (date === today) c.classList.add('today');
    if (date === currentDate) c.classList.add('sel');

    let inner = `<span class="n">${d}</span>`;
    if (hasEntry(date)) {
      const e = entries[date];
      const photoCount = e && e.photos ? e.photos.length : 0;
      if (e && e.cover) {
        c.classList.add('has-photo');
        inner =
          `<img class="thumb" src="${e.cover}" alt="" loading="lazy">` +
          `<span class="photo-grad"></span>` +
          `<span class="n">${d}</span>` +
          (photoCount > 1 ? `<span class="photo-cnt">${photoCount}</span>` : '');
      } else if (e && e.text.trim()) {
        c.classList.add('has-text');
        inner += `<span class="snip">${esc(firstLine(e.text))}</span>`;
      } else {
        c.classList.add('has-text');
        inner += '<span class="dot"></span>';
      }
    }
    c.innerHTML = inner;
    c.onclick = () => openDay(date);
    grid.appendChild(c);
  }
  $('monthTitle').textContent = `${viewYear}년 ${viewMonth + 1}월`;
  updateDockToday();
}

function moveMonth(delta) {
  const d = new Date(viewYear, viewMonth + delta, 1);
  viewYear = d.getFullYear();
  viewMonth = d.getMonth();
  renderGrid();
  ensureMonthEntries(viewYear, viewMonth);
}

function goThisMonth() {
  const now = new Date();
  viewYear = now.getFullYear();
  viewMonth = now.getMonth();
  renderGrid();
  ensureMonthEntries(viewYear, viewMonth);
}

// ===== 피드 보기 (IntersectionObserver 지연 로드 + 무한 스크롤) =====
let feedDates = [];
let feedRendered = 0;
const FEED_PAGE = 20;

const feedCardObserver = new IntersectionObserver(entriesObs => {
  for (const io of entriesObs) {
    if (!io.isIntersecting) continue;
    const card = io.target;
    feedCardObserver.unobserve(card);
    hydrateFeedCard(card);
  }
}, { rootMargin: '260px 0px' });

const feedSentinelObserver = new IntersectionObserver(entriesObs => {
  if (entriesObs.some(io => io.isIntersecting)) appendFeedBatch();
}, { rootMargin: '320px 0px' });

function getAllDatesDesc() {
  const set = new Set([...Object.keys(index), ...Object.keys(pending)]);
  return [...set].sort().reverse();
}

function switchTab(tab) {
  currentTab = tab;
  $('tabCalendar').classList.toggle('active', tab === 'cal');
  $('tabCalendar').setAttribute('aria-selected', String(tab === 'cal'));
  $('tabFeed').classList.toggle('active', tab === 'feed');
  $('tabFeed').setAttribute('aria-selected', String(tab === 'feed'));
  $('photoOnlyBtn').classList.toggle('hidden', tab !== 'feed');
  $('calView').classList.toggle('hidden', tab !== 'cal');
  $('feedView').classList.toggle('hidden', tab !== 'feed');
  $('dockPrevMonth').classList.toggle('hidden', tab !== 'cal');
  $('dockNextMonth').classList.toggle('hidden', tab !== 'cal');
  updateDockToday();
  if (tab === 'feed') resetFeed();
}

async function resetFeed() {
  feedCardObserver.disconnect();
  feedSentinelObserver.disconnect();
  const box = $('feedList');
  box.innerHTML = '';
  feedRendered = 0;

  if (photoOnly) {
    // 사진만 필터: 아직 안 불러온 일기가 있으면 먼저 빠르게 확인
    const missing = Object.keys(index).filter(d => !entryFresh(d)).length;
    if (missing > 0 && token) {
      box.innerHTML = `<div class="feed-empty">사진 일기 찾는 중… (0/${missing})</div>`;
      await ensureAllEntries((n, t) => {
        if (currentTab === 'feed' && photoOnly) {
          box.innerHTML = `<div class="feed-empty">사진 일기 찾는 중… (${n}/${t})</div>`;
        }
      });
      if (currentTab !== 'feed') return;
      box.innerHTML = '';
    }
    feedDates = getAllDatesDesc().filter(date => {
      const e = entries[date];
      return e && (e.cover || (e.photos && e.photos.length > 0));
    });
  } else {
    feedDates = getAllDatesDesc();
  }

  if (!feedDates.length) {
    box.innerHTML = `<div class="feed-empty">${photoOnly ? '사진이 있는 일기가 아직 없습니다' : '작성된 일기가 아직 없습니다'}</div>`;
    return;
  }

  appendFeedBatch();
  feedSentinelObserver.observe($('feedSentinel'));
}

function buildFeedCardInner(date, e) {
  const d = parse(date);
  const photoCount = e && e.photos ? e.photos.length : 0;
  let html =
    `<div class="feed-card-head">` +
    `<span class="feed-date">${d.getMonth() + 1}월 ${d.getDate()}일 ${DOW[d.getDay()]}요일</span>` +
    `<span class="feed-ym">${d.getFullYear()}년</span>` +
    `</div>`;
  if (e && (e.cover || photoCount > 0)) {
    const pid = e.photos && e.photos[0] ? e.photos[0].id : '';
    const src = (pid && photoCache[pid]) || e.cover || '';
    html +=
      `<div class="feed-photo-wrap">` +
      `<img data-pid="${esc(pid)}" src="${src}" alt="" loading="lazy">` +
      (photoCount > 1 ? `<span class="feed-photo-badge">사진 ${photoCount}장</span>` : '') +
      `</div>`;
  }
  if (e && e.text.trim()) {
    html += `<p class="feed-text">${esc(e.text.trim().slice(0, 220))}</p>`;
  } else if (!e) {
    html += `<p class="feed-text" style="color:var(--muted)">불러오는 중…</p>`;
  }
  return html;
}

function appendFeedBatch() {
  if (feedRendered >= feedDates.length) return;
  const box = $('feedList');
  const slice = feedDates.slice(feedRendered, feedRendered + FEED_PAGE);
  feedRendered += slice.length;
  for (const date of slice) {
    const card = document.createElement('article');
    card.className = 'feed-card';
    card.dataset.date = date;
    card.innerHTML = buildFeedCardInner(date, entries[date]);
    card.onclick = () => openDay(date);
    box.appendChild(card);
    feedCardObserver.observe(card);
  }
}

async function hydrateFeedCard(card) {
  const date = card.dataset.date;
  if (!date) return;
  let e = entries[date];
  if (!entryFresh(date) && index[date] && token) {
    try {
      e = await loadEntry(date);
      if (!card.isConnected) return;
      card.innerHTML = buildFeedCardInner(date, e);
    } catch {}
  }
  const img = card.querySelector('.feed-photo-wrap img');
  if (img && img.dataset.pid && !photoCache[img.dataset.pid]) {
    const pid = img.dataset.pid;
    photoUrl(pid).then(u => { if (card.isConnected) img.src = u; }).catch(() => {});
  }
}

// ===== 연간 보기 / 통계 =====
let statYear;
function openYear() {
  statYear = viewYear;
  $('cal').classList.add('hidden');
  $('year').classList.remove('hidden');
  renderYear();
  pushLayer('year');
}
function closeYearUI() {
  $('year').classList.add('hidden');
  $('cal').classList.remove('hidden');
}
function calcStats(year) {
  const all = [...new Set([...Object.keys(index), ...Object.keys(pending)])].sort();
  const set = new Set(all);
  const inYear = all.filter(d => d.startsWith(year + '-')).length;
  let cur = 0;
  const d = new Date();
  if (!set.has(fmt(d))) d.setDate(d.getDate() - 1);
  while (set.has(fmt(d))) { cur++; d.setDate(d.getDate() - 1); }
  let best = 0, run = 0, prev = null;
  for (const s of all) {
    const t = parse(s).getTime();
    run = (prev !== null && t - prev === 86400000) ? run + 1 : 1;
    best = Math.max(best, run);
    prev = t;
  }
  return { inYear, total: all.length, cur, best };
}
function renderYear() {
  $('yearTitle').textContent = `${statYear}년`;
  const s = calcStats(statYear);
  $('stats').innerHTML =
    `<div class="stat-card"><b>${s.inYear}</b><span>올해 기록</span></div>` +
    `<div class="stat-card"><b>${s.cur}</b><span>현재 연속</span></div>` +
    `<div class="stat-card"><b>${s.best}</b><span>최장 연속</span></div>` +
    `<div class="stat-card"><b>${s.total}</b><span>전체 일기</span></div>`;
  const box = $('months');
  box.innerHTML = '';
  const today = fmt(new Date());
  for (let m = 0; m < 12; m++) {
    const days = new Date(statYear, m + 1, 0).getDate();
    const startDow = new Date(statYear, m, 1).getDay();
    let cells = '';
    for (let i = 0; i < startDow; i++) cells += '<span></span>';
    for (let d = 1; d <= days; d++) {
      const date = fmt(new Date(statYear, m, d));
      const cls = (hasEntry(date) ? 'has ' : '') + (date === today ? 'today' : '');
      cells += `<span class="${cls}">${d}</span>`;
    }
    const div = document.createElement('div');
    div.className = 'mini';
    div.innerHTML = `<div class="mt">${m + 1}월</div><div class="mg">${cells}</div>`;
    div.onclick = () => {
      viewYear = statYear;
      viewMonth = m;
      requestCloseLayer('year');
      switchTab('cal');
      renderGrid();
      ensureMonthEntries(viewYear, viewMonth);
    };
    box.appendChild(div);
  }
}

// ===== 검색 =====
let searchTimer = null;
function openSearch() {
  $('searchBar').classList.remove('hidden');
  $('results').classList.remove('hidden');
  $('viewTabs').classList.add('hidden');
  $('onThisDay').classList.add('hidden');
  $('calView').classList.add('hidden');
  $('feedView').classList.add('hidden');
  $('q').focus();
  runSearch();
  pushLayer('search');
}
function closeSearchUI() {
  $('searchBar').classList.add('hidden');
  $('results').classList.add('hidden');
  $('viewTabs').classList.remove('hidden');
  $('q').value = '';
  $('clearSearch').classList.add('hidden');
  updateOnThisDay();
  switchTab(currentTab);
}
async function runSearch() {
  const q = $('q').value.trim().toLowerCase();
  $('clearSearch').classList.toggle('hidden', !q);
  const box = $('results');
  if (!q) { box.innerHTML = '<div class="msg">찾고 싶은 단어를 입력하세요</div>'; return; }
  const missing = Object.keys(index).filter(d => !entryFresh(d)).length;
  if (missing) {
    box.innerHTML = `<div class="msg">일기 불러오는 중… (0/${missing})</div>`;
    await ensureAllEntries((n, t) => box.innerHTML = `<div class="msg">일기 불러오는 중… (${n}/${t})</div>`);
    if ($('q').value.trim().toLowerCase() !== q) return;
  }
  const hits = Object.keys(entries).filter(d => hasEntry(d) && entries[d].text.toLowerCase().includes(q)).sort().reverse();
  if (!hits.length) { box.innerHTML = '<div class="msg">검색 결과가 없습니다</div>'; return; }
  box.innerHTML = '';
  for (const date of hits) {
    const text = entries[date].text;
    const i = text.toLowerCase().indexOf(q);
    const from = Math.max(0, i - 30);
    let snip = esc(text.slice(from, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + esc(text.slice(i + q.length, i + q.length + 70));
    if (from > 0) snip = '…' + snip;
    const d = parse(date);
    const div = document.createElement('div');
    div.className = 'res';
    div.innerHTML = `<b>${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 (${DOW[d.getDay()]})</b><span>${snip.replace(/\n/g, ' ')}</span>`;
    div.onclick = () => openDay(date);
    box.appendChild(div);
  }
}

// ===== 하루 화면 =====
function autoResizeText() {
  const ta = $('text');
  ta.style.height = 'auto';
  ta.style.height = Math.max(180, ta.scrollHeight) + 'px';
}

function updateMeta() {
  if (!currentDate || !entries[currentDate]) return;
  const e = entries[currentDate];
  const len = e.text.replace(/\s/g, '').length;
  const pc = e.photos.length + (uploadSlots[currentDate] || []).length;
  $('charCount').textContent = len ? `${len}자` : '';
  const parts = [];
  if (len) parts.push(`${len}자`);
  if (pc) parts.push(`사진 ${pc}장`);
  $('dayMeta').textContent = parts.join(', ');
}

async function openDay(date, animate = false) {
  await flush();
  const wasOpen = $('day').classList.contains('open');
  if (!wasOpen) pushLayer('day');
  currentDate = date;
  const d = parse(date);
  if (d.getFullYear() !== viewYear || d.getMonth() !== viewMonth) {
    viewYear = d.getFullYear();
    viewMonth = d.getMonth();
    ensureMonthEntries(viewYear, viewMonth);
  }
  renderGrid();
  $('day').classList.add('open');
  $('empty').classList.add('hidden');
  $('dayBody').classList.remove('hidden');
  $('editorBar').classList.remove('hidden');
  $('dayBody').scrollTop = 0;

  if (animate) {
    const sh = $('daySheet');
    sh.classList.remove('fade-in');
    void sh.offsetWidth;
    sh.classList.add('fade-in');
  }

  $('dayYm').textContent = `${d.getFullYear()}년 ${d.getMonth() + 1}월`;
  $('dayD').textContent = `${d.getDate()}일 ${DOW[d.getDay()]}요일`;
  $('dayMeta').textContent = '';
  $('charCount').textContent = '';

  const ta = $('text');
  ta.value = '';
  ta.disabled = true;
  autoResizeText();
  $('photos').innerHTML = '';
  $('photosWrap').classList.add('hidden');
  setSaveState('불러오는 중…');

  try {
    const e = await loadEntry(date);
    if (currentDate !== date) return;
    ta.value = e.text;
    ta.disabled = false;
    autoResizeText();
    updateMeta();
    renderPhotos(0);
    setSaveState(pending[date] ? '오프라인, 연결되면 저장' : '', pending[date] ? 'warn' : '');
  } catch (err) {
    if (currentDate !== date) return;
    if (entries[date]) {
      loadedDates.add(date);
      ta.value = entries[date].text;
      ta.disabled = false;
      autoResizeText();
      updateMeta();
      renderPhotos();
      setSaveState('오프라인 (저장된 내용)', 'warn');
    } else {
      setSaveState('불러오기 실패', 'warn');
      showToast('불러오기 실패: ' + err.message);
    }
  }
}

function closeDayUI() {
  if (currentDate && dirty.has(currentDate)) saveEmergencyDraft(currentDate);
  flush();
  $('text').blur();
  currentDate = null;
  $('day').classList.remove('open');
  $('empty').classList.remove('hidden');
  $('dayBody').classList.add('hidden');
  $('editorBar').classList.add('hidden');
  renderGrid();
  if (currentTab === 'feed') resetFeed();
}

function moveDay(delta) {
  if (!currentDate) return;
  const d = parse(currentDate);
  d.setDate(d.getDate() + delta);
  openDay(fmt(d), true);
}

function markDirty() {
  if (!currentDate || !loadedDates.has(currentDate)) return;
  dirty.add(currentDate);
  entries[currentDate].local = true;
  saveEmergencyDraft(currentDate);
  persistEntryCache(currentDate);
  setSaveState('작성 중…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 1200);
}

async function flushDate(date) {
  dirty.delete(date);
  if (currentDate === date) setSaveState('저장 중…');
  try {
    await saveEntry(date);
    delete pending[date];
    if (entries[date] && !dirty.has(date)) entries[date].local = false;
    persistPending();
    persistEntryCache(date);
    if (currentDate === date) setSaveState('저장됨', 'saved');
    return true;
  } catch (e) {
    if (e.message === '로그인 만료') {
      dirty.add(date);
      pending[date] = true;
      persistPending();
      saveEmergencyDraft(date);
      if (currentDate === date) setSaveState('로그인 필요', 'warn');
    } else if (isNetworkError(e)) {
      pending[date] = true;
      persistPending();
      saveEmergencyDraft(date);
      if (currentDate === date) setSaveState('오프라인, 연결되면 저장', 'warn');
    } else {
      dirty.add(date);
      saveEmergencyDraft(date);
      if (currentDate === date) setSaveState('저장 실패', 'warn');
      showToast('저장 실패: ' + e.message);
    }
    return false;
  }
}

async function flush() {
  clearTimeout(saveTimer);
  const dates = [...dirty];
  if (!dates.length) return true;
  let allOk = true;
  for (const date of dates) {
    const ok = await flushDate(date);
    if (!ok) allOk = false;
  }
  renderGrid();
  updateOnThisDay();
  return allOk;
}

// ===== 인스타그램 스타일 정사각형 사진 캐러셀 & 낙관적 병렬 업로드 =====
let carouselIdx = 0;
let carouselTotal = 0;

function updateCarouselUI() {
  const counter = $('photoCounter');
  const dots = $('photoDots');
  const prevBtn = $('carPrev');
  const nextBtn = $('carNext');

  if (!carouselTotal) {
    counter.classList.add('hidden');
    dots.classList.add('hidden');
    prevBtn.classList.add('hidden');
    nextBtn.classList.add('hidden');
    return;
  }

  carouselIdx = Math.max(0, Math.min(carouselIdx, carouselTotal - 1));
  counter.textContent = `${carouselIdx + 1}/${carouselTotal}`;
  counter.classList.remove('hidden');

  if (carouselTotal <= 1) {
    dots.classList.add('hidden');
    prevBtn.classList.add('hidden');
    nextBtn.classList.add('hidden');
    return;
  }

  prevBtn.classList.toggle('hidden', carouselIdx <= 0);
  nextBtn.classList.toggle('hidden', carouselIdx >= carouselTotal - 1);

  // 슬라이딩 도트 (최대 7개 표시, 많으면 양 끝점 축소)
  dots.classList.remove('hidden');
  dots.innerHTML = '';
  const maxDots = 7;
  let start = 0;
  let end = carouselTotal;
  if (carouselTotal > maxDots) {
    start = Math.max(0, Math.min(carouselIdx - 3, carouselTotal - maxDots));
    end = start + maxDots;
  }
  for (let i = start; i < end; i++) {
    const sp = document.createElement('span');
    if (i === carouselIdx) sp.className = 'active';
    else if (carouselTotal > maxDots && ((i === start && start > 0) || (i === end - 1 && end < carouselTotal))) {
      sp.className = 'edge';
    }
    dots.appendChild(sp);
  }
}

function scrollCarouselTo(idx, smooth = true) {
  const track = $('photos');
  if (!track || !carouselTotal) return;
  const clamped = Math.max(0, Math.min(idx, carouselTotal - 1));
  carouselIdx = clamped;
  const w = track.clientWidth;
  if (w > 0) {
    track.scrollTo({ left: clamped * w, behavior: smooth ? 'smooth' : 'auto' });
  }
  updateCarouselUI();
}

function renderPhotos(focusIdx = null) {
  if (!currentDate || !entries[currentDate]) return;
  const track = $('photos');
  const wrap = $('photosWrap');
  const photos = entries[currentDate].photos;
  const slots = uploadSlots[currentDate] || [];
  const total = photos.length + slots.length;
  carouselTotal = total;

  updateMeta();
  if (!total) {
    wrap.classList.add('hidden');
    track.innerHTML = '';
    carouselIdx = 0;
    updateCarouselUI();
    return;
  }

  wrap.classList.remove('hidden');
  $('photosHint').textContent = total > 1 ? '좌우로 넘겨보기, 탭해서 크게 보기 및 순서 변경' : '탭해서 크게 보기 및 저장';
  track.innerHTML = '';

  photos.forEach((p, i) => {
    const div = document.createElement('div');
    div.className = 'ph';
    const img = document.createElement('img');
    img.alt = p.name;
    img.loading = i <= 1 ? 'eager' : 'lazy';
    if (photoCache[p.id]) img.src = photoCache[p.id];
    else photoUrl(p.id).then(u => { img.src = u; }).catch(() => {});
    div.appendChild(img);
    if (i === 0 && total > 1) {
      const tag = document.createElement('span');
      tag.className = 'cover-tag';
      tag.textContent = '대표';
      div.appendChild(tag);
    }
    div.onclick = () => openViewer(i);
    track.appendChild(div);
  });

  slots.forEach(slot => {
    const div = document.createElement('div');
    div.className = 'ph ' + slot.status;
    const img = document.createElement('img');
    img.src = slot.previewUrl;
    img.alt = '업로드 중';
    div.appendChild(img);

    const ov = document.createElement('div');
    ov.className = 'ph-overlay';
    if (slot.status === 'uploading') {
      ov.innerHTML = '<div class="spinner"></div><span>올리는 중</span>';
    } else if (slot.status === 'failed') {
      ov.innerHTML = `<span>${esc(slot.error || '업로드 실패')}</span><div class="retry-row"><button type="button" class="retry-btn">재시도</button><button type="button" class="retry-btn ghost">취소</button></div>`;
      const [retryBtn, cancelBtn] = ov.querySelectorAll('button');
      retryBtn.onclick = ev => { ev.stopPropagation(); retryUploadSlot(currentDate, slot); };
      cancelBtn.onclick = ev => { ev.stopPropagation(); removeUploadSlot(currentDate, slot.tempId); };
    }
    div.appendChild(ov);
    track.appendChild(div);
  });

  const targetIdx = focusIdx !== null ? focusIdx : Math.min(carouselIdx, total - 1);
  carouselIdx = Math.max(0, targetIdx);
  updateCarouselUI();
  requestAnimationFrame(() => scrollCarouselTo(carouselIdx, false));
}

function removeUploadSlot(date, tempId) {
  const list = uploadSlots[date];
  if (!list) return;
  const idx = list.findIndex(s => s.tempId === tempId);
  if (idx >= 0) {
    URL.revokeObjectURL(list[idx].previewUrl);
    list.splice(idx, 1);
  }
  if (!list.length) delete uploadSlots[date];
  if (currentDate === date) renderPhotos();
}

async function uploadOneSlot(date, slot) {
  slot.status = 'uploading';
  slot.error = null;
  if (currentDate === date) renderPhotos();
  try {
    const { photoFolderId: pfid } = await ensureFolders();
    const blob = await resizeImage(slot.file, PHOTO_MAX_PX, 0.85);
    const name = `${date}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`;
    const r = await uploadMultipart({ name, parents: [pfid] }, blob);
    photoCache[r.id] = URL.createObjectURL(blob);
    IDB.putPhoto(r.id, blob);
    slot.photo = { id: r.id, name, blob };
    slot.status = 'done';
    return true;
  } catch (err) {
    slot.status = 'failed';
    slot.error = err.message === '로그인 만료' ? '로그인 필요' : (err.message || '실패');
    if (currentDate === date) renderPhotos();
    return false;
  }
}

async function commitDoneSlots(date) {
  const list = uploadSlots[date];
  const e = entries[date];
  if (!list || !e) return 0;
  let added = 0;
  let needCover = false;
  const remaining = [];
  for (const s of list) {
    if (s.status === 'done' && s.photo) {
      const wasEmpty = e.photos.length === 0;
      e.photos.push({ id: s.photo.id, name: s.photo.name });
      if (wasEmpty) needCover = s.photo.blob;
      URL.revokeObjectURL(s.previewUrl);
      added++;
    } else {
      remaining.push(s);
    }
  }
  if (remaining.length) uploadSlots[date] = remaining;
  else delete uploadSlots[date];

  if (needCover) {
    try { e.cover = await makeThumb(needCover); } catch {}
  }
  if (added > 0) {
    dirty.add(date);
    e.local = true;
    saveEmergencyDraft(date);
    if (currentDate === date) renderPhotos();
    await flushDate(date);
    renderGrid();
  }
  return added;
}

async function addPhotos(files) {
  if (!currentDate || !loadedDates.has(currentDate)) return;
  const date = currentDate;
  const list = Array.from(files).filter(f => !f.type || f.type.startsWith('image/'));
  if (!list.length) return;

  if (!uploadSlots[date]) uploadSlots[date] = [];
  const newSlots = list.map(file => ({
    tempId: `${Date.now()}_${Math.random().toString(36).slice(2)}`,
    file,
    previewUrl: URL.createObjectURL(file),
    status: 'uploading',
    error: null,
    photo: null
  }));
  const firstNewIdx = entries[date].photos.length + uploadSlots[date].length;
  uploadSlots[date].push(...newSlots);
  renderPhotos(firstNewIdx);
  $('dayBody').scrollTo({ top: 0, behavior: 'smooth' });

  setSaveState(`사진 ${newSlots.length}장 올리는 중…`);

  let cursor = 0;
  let failed = 0;
  async function worker() {
    while (cursor < newSlots.length) {
      const slot = newSlots[cursor++];
      const ok = await uploadOneSlot(date, slot);
      if (!ok) failed++;
    }
  }
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, newSlots.length) }, worker));

  const added = await commitDoneSlots(date);
  if (failed > 0) {
    showToast(`사진 ${failed}장 업로드 실패, 사진의 재시도를 눌러 주세요`, 3200);
  } else if (added > 0) {
    showToast(added === 1 ? '사진을 추가했습니다' : `사진 ${added}장을 추가했습니다`);
  }
}

async function retryUploadSlot(date, slot) {
  setSaveState('사진 다시 올리는 중…');
  const ok = await uploadOneSlot(date, slot);
  if (ok) {
    await commitDoneSlots(date);
    showToast('사진을 추가했습니다');
  } else {
    showToast('업로드에 실패했습니다');
  }
}

async function deletePhotoAt(idx) {
  const date = currentDate;
  const e = entries[date];
  if (!e || !e.photos[idx]) return;
  const ok = await confirmSheet({
    title: '이 사진을 삭제할까요?',
    desc: '일기와 Google Drive에서 사진이 삭제됩니다.',
    confirmText: '삭제',
    danger: true
  });
  if (!ok) return;

  const p = e.photos[idx];
  const wasFirst = idx === 0;
  e.photos.splice(idx, 1);
  if (wasFirst) await updateCover(e).catch(() => {});
  dirty.add(date);
  e.local = true;
  saveEmergencyDraft(date);
  renderPhotos();

  if (!$('viewer').classList.contains('hidden')) {
    if (!e.photos.length) {
      requestCloseLayer('viewer');
    } else {
      viewerIndex = Math.min(idx, e.photos.length - 1);
      showViewerImg();
    }
  }

  // 원자성 보장: JSON이 Drive에 성공적으로 반영된 뒤에만 사진 파일 삭제
  const saved = await flushDate(date);
  renderGrid();
  if (saved) {
    try { await api(`${API}/files/${p.id}`, { method: 'DELETE' }); } catch {}
    IDB.deletePhoto(p.id);
    if (photoCache[p.id]) { URL.revokeObjectURL(photoCache[p.id]); delete photoCache[p.id]; }
    showToast('사진을 삭제했습니다');
  } else {
    showToast('연결이 복구되면 삭제가 반영됩니다', 3000);
  }
}

async function movePhoto(i, dir) {
  const date = currentDate;
  const e = entries[date];
  const j = i + dir;
  if (!e || j < 0 || j >= e.photos.length) return;
  [e.photos[i], e.photos[j]] = [e.photos[j], e.photos[i]];
  viewerIndex = j;
  renderPhotos();
  if (!$('viewer').classList.contains('hidden')) showViewerImg();
  if (i === 0 || j === 0) await updateCover(e).catch(() => {});
  dirty.add(date);
  e.local = true;
  saveEmergencyDraft(date);
  flushDate(date).then(renderGrid);
}

async function setCoverPhoto(idx) {
  const date = currentDate;
  const e = entries[date];
  if (!e || idx <= 0 || idx >= e.photos.length) return;
  const [picked] = e.photos.splice(idx, 1);
  e.photos.unshift(picked);
  viewerIndex = 0;
  renderPhotos();
  if (!$('viewer').classList.contains('hidden')) showViewerImg();
  await updateCover(e).catch(() => {});
  dirty.add(date);
  e.local = true;
  saveEmergencyDraft(date);
  flushDate(date).then(renderGrid);
  showToast('달력 대표 사진으로 지정했습니다');
}

async function downloadCurrentPhoto() {
  if (!currentDate || !entries[currentDate]) return;
  const p = entries[currentDate].photos[viewerIndex];
  if (!p) return;
  try {
    const url = await photoUrl(p.id);
    const a = document.createElement('a');
    a.href = url;
    a.download = `일기장_${currentDate}_${viewerIndex + 1}.jpg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast('사진을 저장했습니다');
  } catch {
    showToast('사진 저장에 실패했습니다');
  }
}

// ===== 원클릭 전체 일기 백업 (마크다운 / JSON) =====
let exporting = false;
async function exportAll(format) {
  if (exporting) return;
  exporting = true;
  requestCloseLayer('menu');
  try {
    const missing = Object.keys(index).filter(d => !entryFresh(d)).length;
    if (missing > 0) {
      showToast(`전체 일기 불러오는 중… (0/${missing})`, { ms: 0 });
      await ensureAllEntries((n, t) => {
        if (n % 5 === 0 || n === t) showToast(`전체 일기 불러오는 중… (${n}/${t})`, { ms: 0 });
      });
    }
    const allDates = getAllDatesDesc().reverse(); // 오래된 순
    if (!allDates.length) {
      showToast('백업할 일기가 없습니다');
      return;
    }

    const stamp = fmt(new Date()).replace(/-/g, '');
    let blob, filename;
    if (format === 'json') {
      const data = allDates.map(date => {
        const e = entries[date] || blank();
        return { date, text: e.text || '', photos: e.photos || [] };
      });
      blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), count: data.length, entries: data }, null, 2)], { type: 'application/json;charset=utf-8' });
      filename = `일기장_백업_${stamp}.json`;
    } else {
      const lines = [`# 일기장 백업 (${fmt(new Date())}, 총 ${allDates.length}일)\n`];
      for (const date of allDates) {
        const e = entries[date] || blank();
        const d = parse(date);
        lines.push(`\n## ${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 (${DOW[d.getDay()]})`);
        if (e.text && e.text.trim()) lines.push('\n' + e.text.trim());
        if (e.photos && e.photos.length) {
          lines.push(`\n[사진 ${e.photos.length}장: ${e.photos.map(p => p.name).join(', ')}]`);
        }
        lines.push('\n---');
      }
      blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
      filename = `일기장_백업_${stamp}.md`;
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast(`총 ${allDates.length}일 백업 파일을 내려받았습니다`);
  } finally {
    exporting = false;
  }
}

// ===== 풀스크린 뷰어 (핀치 줌 + 더블탭 + 스와이프) =====
let vScale = 1, vTx = 0, vTy = 0;
function applyViewerTransform(animate = false) {
  const img = $('vImg');
  img.style.transition = animate ? 'transform 0.18s ease' : 'none';
  img.style.transform = `translate3d(${vTx}px, ${vTy}px, 0) scale(${vScale})`;
}
function resetZoom(animate = false) {
  vScale = 1; vTx = 0; vTy = 0;
  applyViewerTransform(animate);
}

function openViewer(i) {
  viewerIndex = i;
  showViewerImg();
  $('viewer').classList.remove('hidden');
  pushLayer('viewer');
}

function showViewerImg() {
  resetZoom(false);
  const photos = entries[currentDate].photos;
  const img = $('vImg');
  const p = photos[viewerIndex];
  if (photoCache[p.id]) img.src = photoCache[p.id];
  else {
    img.src = '';
    photoUrl(p.id).then(u => {
      if (entries[currentDate] && entries[currentDate].photos[viewerIndex]?.id === p.id) img.src = u;
    }).catch(() => {});
  }
  $('vCount').textContent = `${viewerIndex + 1}/${photos.length}`;
  $('vCoverBadge').classList.toggle('hidden', viewerIndex !== 0);
  $('vPrev').style.visibility = viewerIndex > 0 ? '' : 'hidden';
  $('vNext').style.visibility = viewerIndex < photos.length - 1 ? '' : 'hidden';

  $('vSetCover').classList.toggle('active', viewerIndex === 0);
  $('vSetCover').disabled = viewerIndex === 0;
  $('vSetCoverLabel').textContent = viewerIndex === 0 ? '대표 사진' : '대표로';
  $('vMoveLeft').disabled = viewerIndex === 0;
  $('vMoveRight').disabled = viewerIndex === photos.length - 1;
}

function viewerMove(dir) {
  const n = entries[currentDate].photos.length;
  const j = viewerIndex + dir;
  if (j < 0 || j >= n) return;
  viewerIndex = j;
  showViewerImg();
}

function closeViewerUI() {
  resetZoom(false);
  $('viewer').classList.add('hidden');
  if (currentDate && entries[currentDate] && entries[currentDate].photos.length) {
    scrollCarouselTo(viewerIndex, false);
  }
}

(function bindViewerGestures() {
  const stage = $('vStage');
  let mode = null;
  let startX = 0, startY = 0, baseTx = 0, baseTy = 0;
  let startDist = 0, baseScale = 1;
  let lastTap = 0;

  const dist = (t1, t2) => Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);

  stage.addEventListener('touchstart', e => {
    if (e.touches.length === 2) {
      mode = 'pinch';
      startDist = dist(e.touches[0], e.touches[1]);
      baseScale = vScale;
    } else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTap < 280) {
        if (vScale > 1.05) resetZoom(true);
        else { vScale = 2.2; vTx = 0; vTy = 0; applyViewerTransform(true); }
        lastTap = 0;
        mode = null;
        return;
      }
      lastTap = now;
      mode = 'drag';
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      baseTx = vTx;
      baseTy = vTy;
    }
  }, { passive: true });

  stage.addEventListener('touchmove', e => {
    if (mode === 'pinch' && e.touches.length === 2) {
      const d = dist(e.touches[0], e.touches[1]);
      vScale = Math.min(4, Math.max(1, baseScale * (d / startDist)));
      if (vScale <= 1.02) { vTx = 0; vTy = 0; }
      applyViewerTransform(false);
    } else if (mode === 'drag' && e.touches.length === 1) {
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (vScale > 1.05) {
        vTx = baseTx + dx;
        vTy = baseTy + dy;
        applyViewerTransform(false);
      }
    }
  }, { passive: true });

  stage.addEventListener('touchend', e => {
    if (mode === 'drag' && vScale <= 1.05 && e.changedTouches.length === 1) {
      const dx = e.changedTouches[0].clientX - startX;
      const dy = e.changedTouches[0].clientY - startY;
      if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        viewerMove(dx < 0 ? 1 : -1);
      } else if (dy > 95 && Math.abs(dy) > Math.abs(dx) * 1.4) {
        requestCloseLayer('viewer');
      }
    }
    if (e.touches.length === 0) mode = null;
  });
})();

// ===== 달력 좌우 스와이프 (이전 달 / 다음 달) =====
(function bindCalSwipe() {
  const el = $('calView');
  let sx = null, sy = null;
  el.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) return;
    sx = e.touches[0].clientX;
    sy = e.touches[0].clientY;
  }, { passive: true });
  el.addEventListener('touchend', e => {
    if (sx === null || e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - sx;
    const dy = e.changedTouches[0].clientY - sy;
    sx = sy = null;
    if (Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      moveMonth(dx < 0 ? 1 : -1);
    }
  }, { passive: true });
})();

// ===== 하루 화면 좌우 스와이프 (키보드 닫힘 시 어제/내일 이동, 사진 캐러셀 제외) =====
(function bindDaySwipe() {
  const el = $('dayBody');
  let sx = null, sy = null;
  el.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) return;
    if (document.body.classList.contains('kbd-open')) return;
    if (e.target.closest('#photosWrap')) return;
    sx = e.touches[0].clientX;
    sy = e.touches[0].clientY;
  }, { passive: true });
  el.addEventListener('touchend', e => {
    if (sx === null || e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - sx;
    const dy = e.changedTouches[0].clientY - sy;
    sx = sy = null;
    if (document.body.classList.contains('kbd-open')) return;
    if (window.getSelection && window.getSelection().toString()) return;
    if (Math.abs(dx) > 75 && Math.abs(dx) > Math.abs(dy) * 1.7) {
      moveDay(dx < 0 ? 1 : -1);
    }
  }, { passive: true });
})();

// ===== 삼성 브라우저 가상 키보드 높이 + offsetTop 칼고정 =====
(function bindViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  let fullH = Math.max(window.innerHeight, vv.height);
  function sync() {
    if (vv.height > fullH) fullH = vv.height;
    const kbdOpen = (fullH - vv.height) > 120;
    document.documentElement.style.setProperty('--vv-height', vv.height + 'px');
    document.documentElement.style.setProperty('--vv-top', Math.max(0, vv.offsetTop) + 'px');
    document.body.classList.toggle('kbd-open', kbdOpen);
  }
  vv.addEventListener('resize', sync);
  vv.addEventListener('scroll', sync);
  window.addEventListener('orientationchange', () => {
    setTimeout(() => { fullH = Math.max(window.innerHeight, vv.height); sync(); }, 250);
  });
  sync();
})();

// ===== 현재 시각 커서 삽입 =====
function insertCurrentTime() {
  const ta = $('text');
  if (ta.disabled || !currentDate) return;
  const now = new Date();
  const stamp = `${pad(now.getHours())}:${pad(now.getMinutes())} `;
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? ta.value.length;
  const before = ta.value.slice(0, start);
  const needNl = before.length > 0 && !before.endsWith('\n') && !before.endsWith(' ');
  const ins = (needNl ? '\n' : '') + stamp;
  ta.value = before + ins + ta.value.slice(end);
  const pos = start + ins.length;
  ta.focus();
  ta.setSelectionRange(pos, pos);
  entries[currentDate].text = ta.value;
  autoResizeText();
  updateMeta();
  markDirty();
}

// ===== 이벤트 연결 =====
$('loginBtn').onclick = () => tokenClient.requestAccessToken();
$('reloginBtn').onclick = () => {
  if (!tokenClient) { showToast('인터넷 연결을 확인해 주세요'); return; }
  tokenClient.requestAccessToken({ prompt: '' });
};
$('themeBtn').onclick = cycleTheme;
$('moreBtn').onclick = openMenu;
$('closeMenuBtn').onclick = () => requestCloseLayer('menu');
$('menuBackdrop').onclick = e => { if (e.target === $('menuBackdrop')) requestCloseLayer('menu'); };
$('exportMdBtn').onclick = () => exportAll('md');
$('exportJsonBtn').onclick = () => exportAll('json');
$('syncNowBtn').onclick = () => {
  requestCloseLayer('menu');
  flushPending().then(resync).then(() => showToast('Google Drive와 동기화를 마쳤습니다'));
};
$('logoutBtn').onclick = logout;

$('prevMonth').onclick = () => moveMonth(-1);
$('nextMonth').onclick = () => moveMonth(1);
$('dockPrevMonth').onclick = () => moveMonth(-1);
$('dockNextMonth').onclick = () => moveMonth(1);
$('todayTopBtn').onclick = () => openDay(fmt(new Date()));
$('dockToday').onclick = () => openDay(fmt(new Date()));
$('monthTitleBtn').onclick = openYear;
$('thisMonthBtn').onclick = goThisMonth;
$('onThisDay').onclick = () => { if (memoryDate) openDay(memoryDate); };

$('tabCalendar').onclick = () => switchTab('cal');
$('tabFeed').onclick = () => switchTab('feed');
$('photoOnlyBtn').onclick = () => {
  photoOnly = !photoOnly;
  $('photoOnlyBtn').setAttribute('aria-pressed', String(photoOnly));
  resetFeed();
};

$('prevYear').onclick = () => { statYear--; renderYear(); };
$('nextYear').onclick = () => { statYear++; renderYear(); };
$('closeYear').onclick = () => requestCloseLayer('year');

$('searchBtn').onclick = openSearch;
$('closeSearch').onclick = () => requestCloseLayer('search');
$('clearSearch').onclick = () => { $('q').value = ''; $('q').focus(); runSearch(); };
$('q').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 250); };

$('backBtn').onclick = () => requestCloseLayer('day');
$('prevDay').onclick = () => moveDay(-1);
$('nextDay').onclick = () => moveDay(1);

$('text').oninput = () => {
  if (!currentDate || !loadedDates.has(currentDate)) return;
  entries[currentDate].text = $('text').value;
  autoResizeText();
  updateMeta();
  markDirty();
};
$('text').onblur = flush;

$('text').addEventListener('paste', e => {
  const items = e.clipboardData?.items;
  if (!items) return;
  const imgs = [];
  for (const it of items) {
    if (it.type.startsWith('image/')) {
      const f = it.getAsFile();
      if (f) imgs.push(f);
    }
  }
  if (imgs.length) {
    e.preventDefault();
    addPhotos(imgs);
  }
});
$('dayBody').addEventListener('dragover', e => {
  if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
});
$('dayBody').addEventListener('drop', e => {
  const files = e.dataTransfer?.files;
  if (files && files.length) {
    e.preventDefault();
    addPhotos(files);
  }
});

$('addPhoto').onclick = () => $('fileInput').click();
$('addCamera').onclick = () => $('cameraInput').click();
$('insertTime').onclick = insertCurrentTime;
$('hideKbd').onclick = () => $('text').blur();
$('fileInput').onchange = () => { addPhotos($('fileInput').files); $('fileInput').value = ''; };
$('cameraInput').onchange = () => { addPhotos($('cameraInput').files); $('cameraInput').value = ''; };

// 캐러셀 스크롤 인덱스 동기화 & PC 좌우 화살표
(function bindCarousel() {
  const track = $('photos');
  let raf = null;
  track.addEventListener('scroll', () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = null;
      const w = track.clientWidth;
      if (!w || !carouselTotal) return;
      const idx = Math.round(track.scrollLeft / w);
      if (idx !== carouselIdx) {
        carouselIdx = idx;
        updateCarouselUI();
      }
    });
  }, { passive: true });
  $('carPrev').onclick = e => { e.stopPropagation(); scrollCarouselTo(carouselIdx - 1, true); };
  $('carNext').onclick = e => { e.stopPropagation(); scrollCarouselTo(carouselIdx + 1, true); };
})();

// 뷰어 버튼
$('vPrev').onclick = e => { e.stopPropagation(); viewerMove(-1); };
$('vNext').onclick = e => { e.stopPropagation(); viewerMove(1); };
$('vClose').onclick = () => requestCloseLayer('viewer');
$('vDownload').onclick = downloadCurrentPhoto;
$('vSetCover').onclick = () => setCoverPhoto(viewerIndex);
$('vMoveLeft').onclick = () => movePhoto(viewerIndex, -1);
$('vMoveRight').onclick = () => movePhoto(viewerIndex, 1);
$('vDelete').onclick = () => deletePhotoAt(viewerIndex);

// 확인 시트
$('sheetCancel').onclick = () => answerSheet(false);
$('sheetConfirm').onclick = () => answerSheet(true);
$('sheetBackdrop').onclick = e => { if (e.target === $('sheetBackdrop')) answerSheet(false); };

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && layerStack.length) {
    requestCloseLayer(layerStack[layerStack.length - 1]);
    return;
  }
  if ($('viewer').classList.contains('hidden')) return;
  if (e.key === 'ArrowLeft') viewerMove(-1);
  else if (e.key === 'ArrowRight') viewerMove(1);
});

window.addEventListener('beforeunload', e => {
  if (currentDate && dirty.has(currentDate)) saveEmergencyDraft(currentDate);
  flush();
  if (anyUploading()) {
    e.preventDefault();
    e.returnValue = '';
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (currentDate && dirty.has(currentDate)) saveEmergencyDraft(currentDate);
    flush();
    return;
  }
  if (!started) return;
  if (token && token.expires_at < Date.now()) tokenExpired();
  else resync();
});
window.addEventListener('online', () => { if (started) flushPending().then(resync); });
window.addEventListener('offline', () => setStatus('오프라인'));
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (getThemePref() === 'auto') applyTheme('auto');
});

// PWA 서비스 워커 등록 및 새 버전 자동 안내
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return;
    showToast('새 버전이 준비되었습니다', {
      ms: 8000,
      actionText: '적용',
      onAction: () => location.reload()
    });
  });
}

// ===== 시작 =====
(async function init() {
  applyTheme(getThemePref());
  const now = new Date();
  viewYear = now.getFullYear();
  viewMonth = now.getMonth();
  await loadCache();
  loadToken();
  if (token) start();
  else showLogin();
})();
