'use strict';

const APP_VERSION = '0.8.8';

// True inside the Android app (a Capacitor shell around these same files), false in a browser.
const NATIVE = !!window.androidBridge;
document.documentElement.classList.toggle('is-native', NATIVE);

// Matches the phone layout breakpoint in styles.css.
const PHONE = '(max-width: 600px)';

// Who the Finish & Export email goes to, comma-separated. Blank = the worker fills it in.
// Who the completed file is emailed to: set once on each tablet (home screen), kept in settings.
const emailList = key => prefs.get(key, '').split(/[\s,;]+/).filter(Boolean);

// ══════════════════════════════════════════════════════════════
//  Small helpers
// ══════════════════════════════════════════════════════════════
const $ = sel => document.querySelector(sel);
const $$ = sel => Array.from(document.querySelectorAll(sel));
const norm = s => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

// Stroke icons (24×24) for markup built in code; static ones live in index.html.
const ICON_PATHS = {
  pin: '<path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16.5v.5"/>',
  check: '<path d="M5 12l5 5L20 7"/>',
  chevron: '<path d="M9 6l6 6-6 6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  sheet: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13l6 5"/><path d="M15 13l-6 5"/>',
};
const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICON_PATHS[name]}</svg>`;
const esc = s => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

const prefs = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
  },
};

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function isoToSerial(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 864e5;
}
function serialToLabel(serial) {
  if (typeof serial !== 'number' || !isFinite(serial)) return '';
  return XLSX.SSF.format('mmm d, yyyy', serial);
}

let toastTimer;
function toast(msg, ms = 2500) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// ══════════════════════════════════════════════════════════════
//  IndexedDB — "files" holds original bytes, "routes" holds entries,
//  "kv" holds meter locations (cached + waiting to upload),
//  "trash" holds deleted routes (route + file) for TRASH_DAYS,
//  "photos" holds photos of Check readings: { id: "<route id>|<row>", blob, t }
// ══════════════════════════════════════════════════════════════
let dbPromise;
function openDb() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('meter-read-entry', 4);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('routes')) d.createObjectStore('routes', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      if (!d.objectStoreNames.contains('trash')) d.createObjectStore('trash', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('photos')) d.createObjectStore('photos', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function dbRun(storeName, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const req = fn(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
const db = {
  get: (store, id) => dbRun(store, 'readonly', s => s.get(id)),
  put: (store, rec) => dbRun(store, 'readwrite', s => s.put(rec)),
  del: (store, id) => dbRun(store, 'readwrite', s => s.delete(id)),
  all: (store, range) => dbRun(store, 'readonly', s => s.getAll(range)),
  keys: store => dbRun(store, 'readonly', s => s.getAllKeys()),
};
const kv = {
  get: key => dbRun('kv', 'readonly', s => s.get(key)),
  set: (key, value) => dbRun('kv', 'readwrite', s => s.put(value, key)),
};

// ══════════════════════════════════════════════════════════════
//  Workbook parsing
// ══════════════════════════════════════════════════════════════
// Header names are matched case-insensitively with whitespace collapsed.
// Grid columns differ between templates and are intentionally not mapped.
const FIELDS = {
  item: ['item #', 'item#', 'item no', 'item', 'sequence', 'seq #', 'seq'],
  city: ['city'],
  streetNo: ['street #', 'street#', 'street no'],
  street: ['street'],
  misc: ['misc address', 'misc'],
  name: ['name'],
  size: ['mtr sz', 'meter size', 'mtr size'],
  meter: ['meter#', 'meter #', 'meter no'],
  instrument: ['instrument #', 'instrument#', 'instrument no'],
  miniId: ['mini id', 'mini id #'],
  location: ['meter location', 'location'],
  instructions: ['meter reader instructions', 'instructions'],
  station: ['station #', 'station#'],
};

// Order of the six columns in each monthly group.
const SLOTS = ['c', 'u', 'm', 'date', 'by', 'comment'];
const READ_KEYS = ['c', 'u', 'm'];

function isGroupStart(h, c) {
  return h[c]?.startsWith('corrected')
    && h[c + 1]?.startsWith('uncorrected')
    && h[c + 2]?.startsWith('metered')
    && h[c + 3]?.startsWith('date')
    && h[c + 4]?.startsWith('read by')
    && h[c + 5]?.includes('comment');
}

function simplifyCell(cell) {
  if (!cell || cell.v == null || cell.v === '') return null;
  const w = cell.w != null ? String(cell.w).trim() : String(cell.v).trim();
  if (w === '' && typeof cell.v !== 'number') return null;
  return { v: cell.v, w, t: cell.t };
}
function cellNum(cell) {
  if (!cell) return NaN;
  if (typeof cell.v === 'number') return cell.v;
  const s = String(cell.v).replace(/[^\d.]/g, '');
  return s ? parseFloat(s) : NaN;
}
function cellText(cell) { return cell ? cell.w : ''; }

function parseWorkbook(bytes) {
  const wb = XLSX.read(bytes, { type: 'array', cellFormula: false, cellHTML: false, cellStyles: false });
  const sheetName = wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];
  if (!ws || !ws['!ref']) throw new Error('The first sheet in this file is empty.');
  const range = XLSX.utils.decode_range(ws['!ref']);
  const at = (r, c) => simplifyCell(ws[XLSX.utils.encode_cell({ r, c })]);

  // Header row = first row (within the top 10) that has a Meter# heading.
  let hr = range.s.r;
  for (let r = range.s.r; r <= Math.min(range.s.r + 10, range.e.r); r++) {
    let found = false;
    for (let c = range.s.c; c <= range.e.c; c++) {
      if (FIELDS.meter.includes(norm(cellText(at(r, c))))) { found = true; break; }
    }
    if (found) { hr = r; break; }
  }

  const headers = [];
  for (let c = 0; c <= range.e.c; c++) headers[c] = norm(cellText(at(hr, c)));

  const groups = [];
  for (let c = 0; c <= range.e.c - 5; c++) {
    if (isGroupStart(headers, c)) {
      groups.push({
        index: groups.length,
        col: c,
        letters: `${XLSX.utils.encode_col(c)}–${XLSX.utils.encode_col(c + 5)}`,
      });
      c += 5;
    }
  }
  if (!groups.length) {
    throw new Error('Could not find the monthly read columns (Corrected read, Uncorrected Read, Metered Read, Date Read, Read By, Meter Reader Comments).');
  }

  // Map info fields only from the columns before the first monthly group.
  const cols = {};
  for (const [key, names] of Object.entries(FIELDS)) {
    for (let c = 0; c < groups[0].col; c++) {
      if (names.includes(headers[c])) { cols[key] = c; break; }
    }
  }
  if (cols.meter == null) throw new Error('Could not find a "Meter#" column.');

  const meters = [];
  for (let r = hr + 1; r <= range.e.r; r++) {
    const info = {};
    for (const [key, c] of Object.entries(cols)) info[key] = cellText(at(r, c));
    if (!info.meter && !info.item) continue;

    const hist = groups.map(g => {
      const cells = {};
      let any = false;
      SLOTS.forEach((slot, k) => {
        const cell = at(r, g.col + k);
        cells[slot] = cell;
        if (cell) any = true;
      });
      return any ? cells : null;
    });
    meters.push({ r, ...info, hist });
  }
  if (!meters.length) throw new Error('No meter rows found under the header row.');

  // Label each group with the latest date found in it (helps confirm the month).
  for (const g of groups) {
    let maxDate = NaN, filled = 0;
    for (const m of meters) {
      const h = m.hist[g.index];
      if (!h) continue;
      filled++;
      const d = cellNum(h.date);
      if (isFinite(d) && !(d <= maxDate)) maxDate = d;
    }
    g.filled = filled;
    g.lastDate = isFinite(maxDate) ? maxDate : null;
  }

  const emptyGroup = groups.find(g => g.filled === 0);

  return {
    sheetName,
    headerRow: hr,
    groups,
    meters,
    suggestedTarget: emptyGroup ? emptyGroup.index : null,
  };
}

// Previous reads / typical usage relative to the chosen target month.
function meterContext(meter, target) {
  const prev = {};
  for (const key of READ_KEYS) {
    for (let gi = target - 1; gi >= 0; gi--) {
      const cell = meter.hist[gi]?.[key];
      if (cell && isFinite(cellNum(cell))) {
        prev[key] = { cell, date: cellNum(meter.hist[gi].date) };
        break;
      }
    }
  }
  const avgUse = {};
  for (const key of READ_KEYS) {
    const vals = [];
    for (let gi = target - 1; gi >= 0 && vals.length < 13; gi--) {
      const n = cellNum(meter.hist[gi]?.[key]);
      if (isFinite(n)) vals.push(n);
    }
    const diffs = [];
    for (let i = 0; i < vals.length - 1; i++) {
      const d = vals[i] - vals[i + 1];
      if (d >= 0) diffs.push(d);
    }
    avgUse[key] = diffs.length ? diffs.reduce((a, b) => a + b, 0) / diffs.length : null;
  }
  const hadMetered = meter.hist.some((h, gi) => gi < target && h?.m);
  return { prev, avgUse, hadMetered };
}

function checkRead(ctx, key, text) {
  const warnings = [];
  if (!text) return warnings;
  if (!/^\d+(\.\d+)?$/.test(text)) return ['Numbers only'];
  const val = parseFloat(text);
  const p = ctx.prev[key];
  if (!p) return warnings;
  const prevNum = cellNum(p.cell);
  if (val < prevNum) {
    warnings.push(`Lower than last read (${p.cell.w})`);
  } else {
    const avg = ctx.avgUse[key];
    const use = val - prevNum;
    if (avg != null && use > avg * 3 && use - avg > 5) {
      warnings.push(`High use: ${Math.round(use)} vs usual ~${Math.round(avg)}`);
    }
  }
  const newDigits = text.split('.')[0].replace(/^0+/, '').length;
  const prevDigits = String(p.cell.w).split('.')[0].replace(/\D/g, '').replace(/^0+/, '').length;
  if (Math.abs(newDigits - prevDigits) >= 2) warnings.push('Digit count differs from last read');
  return warnings;
}

// ══════════════════════════════════════════════════════════════
//  App state
// ══════════════════════════════════════════════════════════════
const state = {
  route: null,    // { id, name, type, entries, target, added, updated }
  bytes: null,    // ArrayBuffer of the original file
  parsed: null,   // result of parseWorkbook
  ctx: new Map(), // row -> meterContext for the current target
  filter: 'all',
  query: '',
  pos: 0,         // index into parsed.meters for the entry screen
  exportFile: null,
  exportPhotos: [], // photos of Check readings, sent with the completed file
};

function entryFor(meter) { return state.route.entries[meter.r]; }
// Any reading value entered (not the same as counting as read: see readMissing).
function hasRead(e) { return !!(e && (e.c || e.u || e.m)); }
// Readings are digits with at most one decimal point. Commas and spaces are dropped as they are
// typed ("41,200" → "41200"); anything else that isn't a number doesn't count as a read.
const cleanRead = text => String(text ?? '').replace(/[,\s]/g, '');
const isNumber = text => /^\d+(\.\d+)?$/.test(text || '');
const READ_LABEL = { c: 'Corrected', u: 'Uncorrected', m: 'Metered' };

// What a meter still needs before it counts as read; [] means it counts.
//  - every read it had last month (corrected, uncorrected, metered), or at least one read when
//    there is no history; a missing read other than corrected is excused when the corrected read
//    is in and a note says why;
//  - the Meter # box ticked, and the Instrument # box too when the meter has an instrument,
//    unless there is a note (the numbers may not match after a meter change);
//  - every read entered is a number.
const readMissing = (meter, e) => stillNeeded(meter, e).text;

// The same, also as fields: reads (keys of READ_KEYS) and ticks (ids of the boxes).
function stillNeeded(meter, e = entryFor(meter)) {
  const prev = state.ctx.get(meter.r)?.prev || {};
  const needed = READ_KEYS.filter(k => prev[k]);
  const noted = !!e?.comment?.trim();
  let lacking = needed.length ? needed.filter(k => !e?.[k]) : (hasRead(e) ? [] : ['c']);
  if (e?.c && noted) lacking = lacking.filter(k => k === 'c');
  const invalid = READ_KEYS.filter(k => e?.[k] && !isNumber(e[k])); // a note doesn't excuse these
  lacking = READ_KEYS.filter(k => lacking.includes(k) || invalid.includes(k));
  const text = lacking.map(k => invalid.includes(k) ? `${READ_LABEL[k]} read: numbers only`
    : k === 'c' ? 'Corrected read' : `${READ_LABEL[k]} read (or a note saying why)`);
  const ticks = [];
  if (!noted) {
    if (!e?.meterOk) ticks.push('chk-meter');
    if (meter.instrument && !e?.instrOk) ticks.push('chk-instr');
    const names = ticks.map(id => id === 'chk-meter' ? 'Meter #' : 'Instrument #');
    if (ticks.length) text.push(`tick ${names.join(' and ')} (or add a note, e.g. Meter changed)`);
  }
  return { text, reads: lacking, ticks };
}

// done: counts as read · partial: started but not complete · note: only a note · todo: nothing yet
function meterStatus(meter) {
  const e = entryFor(meter);
  if (!e) return 'todo';
  if (!readMissing(meter, e).length) return 'done';
  if (hasRead(e) || e.meterOk || e.instrOk) return 'partial';
  return e.comment ? 'note' : 'todo';
}

// Last time this meter had both a corrected and an uncorrected read, but only one is entered
// now and no note explains it: returns the key of the empty one ('c' or 'u'), else null.
function missingPair(meter, e = entryFor(meter)) {
  const prev = state.ctx.get(meter.r)?.prev;
  if (!e || !prev?.c || !prev?.u || !!e.c === !!e.u || (e.c && e.comment?.trim())) return null;
  return e.c ? 'u' : 'c';
}

// A note saying the meter or instrument was changed: last month's reads came from the old
// equipment, so the new reads aren't checked against them (no re-entry, no Check, no photo).
const NO_COMPARE = { prev: {}, avgUse: {} };
const equipmentChanged = e => /\b(meter|instrument) changed\b/i.test(e?.comment || '');

function meterWarnings(meter) {
  const e = entryFor(meter);
  if (!e) return [];
  const ctx = equipmentChanged(e) ? NO_COMPARE : state.ctx.get(meter.r);
  return READ_KEYS.flatMap(k => checkRead(ctx, k, e[k] || '').map(w => `${READ_LABEL[k]}: ${w}`));
}
function addressOf(m) {
  return [m.streetNo, m.street].filter(Boolean).join(' ') + (m.misc ? ` ${m.misc}` : '');
}

function rebuildContext() {
  state.ctx.clear();
  for (const m of state.parsed.meters) state.ctx.set(m.r, meterContext(m, state.route.target));
  // "ok" (counts as read) is stored on each entry for screens that don't parse the spreadsheet
  // (home list, Recover, backups); it depends on last month's reads, so refresh it here.
  for (const m of state.parsed.meters) {
    const e = entryFor(m);
    if (!e) continue;
    for (const k of READ_KEYS) if (e[k]) e[k] = cleanRead(e[k]); // saved with a comma before 0.8.7
    e.ok = !readMissing(m, e).length;
  }
}
const okCount = entries => Object.values(entries).filter(e => e.ok).length;
// Closed (as in the route header): counts as read, or only a note giving the no-read reason.
const closedCount = entries => Object.values(entries)
  .filter(e => e.ok || (e.comment && !hasRead(e) && !e.meterOk && !e.instrOk)).length;

let saveTimer;
function setSaveState(stateName) {
  const el = $('#save-state');
  el.dataset.state = stateName;
  el.innerHTML = { saving: 'Saving…', saved: `${icon('check')}Saved`, error: 'Not saved!' }[stateName] || '';
}
function scheduleSave() {
  setSaveState('saving');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 300);
}
async function saveNow() {
  clearTimeout(saveTimer);
  if (!state.route) return;
  state.route.updated = Date.now();
  try {
    await db.put('routes', state.route);
    setSaveState('saved');
    scheduleFolderBackup();
    await queueReadsUpload();
  } catch (err) {
    setSaveState('error');
    toast('Could not save to this device: ' + err.message, 5000);
  }
}

// ══════════════════════════════════════════════════════════════
//  Views
// ══════════════════════════════════════════════════════════════
function show(view) {
  $$('.view').forEach(v => v.classList.toggle('active', v.id === `view-${view}`));
  window.scrollTo(0, 0);
  if (view !== 'map') stopWatchingMe();
  if (view !== 'meter') gpsLeaveMeter();
  if (view === 'home') stopGps();
  else if (state.parsed) startGps(); // a route is open: keep the GPS warm
  if (view !== 'route' && view !== 'meter') stopNearby();
  if (view === 'home') renderHome();
  if (view === 'route') renderRoute();
  if (view === 'route' || view === 'meter') startNearby();
  if (view === 'meter' && state.parsed) renderMeterLocation(); // back from the map
}

// ── Home ───────────────────────────────────────────────────────
// ── Deleted routes: kept for TRASH_DAYS so they can be recovered (as in OUTS) ──
const TRASH_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

async function trashItems() {
  const items = await db.all('trash');
  const cutoff = Date.now() - TRASH_DAYS * DAY_MS;
  const expired = items.filter(t => t.deletedAt < cutoff);
  for (const t of expired) await db.del('trash', t.id); // expired: gone for good
  if (expired.length) await prunePhotos();
  return items.filter(t => t.deletedAt >= cutoff).sort((a, b) => b.deletedAt - a.deletedAt);
}

async function deleteRoute(id) {
  const [route, file] = await Promise.all([db.get('routes', id), db.get('files', id)]);
  if (!route) return;
  const deletedAt = Date.now();
  // Its own key: the same spreadsheet may be opened again while this copy waits in the trash.
  await db.put('trash', { id: `${id}|${deletedAt}`, deletedAt, route, bytes: file?.bytes });
  await db.del('routes', id);
  await db.del('files', id);
  // If it was the route last open, forget it, or the next auto-save would write it back.
  if (state.route?.id === id) {
    clearTimeout(saveTimer);
    state.route = null;
    state.parsed = null;
  }
}

// Fill meters that `current` hasn't touched with entries from another copy of the same route
// (a deleted one, or one from a backup file). Meters are matched by meter number, so a
// re-exported file with shifted rows still lines up. Saves and returns how many were filled.
async function mergeIntoRoute(current, otherEntries, otherBytes) {
  const file = await db.get('files', current.id);
  const other = new Map();
  for (const m of parseWorkbook(otherBytes).meters) {
    if (otherEntries[m.r] && m.meter) other.set(String(m.meter).trim(), otherEntries[m.r]);
  }
  let filled = 0;
  for (const m of parseWorkbook(file.bytes).meters) {
    const e = other.get(String(m.meter).trim());
    if (e && !current.entries[m.r]) { current.entries[m.r] = e; filled++; }
  }
  current.updated = Date.now();
  await db.put('routes', current);
  // Keep the copy in memory in step, or the next auto-save would write the old entries back.
  if (state.route?.id === current.id) state.route = current;
  return filled;
}

// Put a deleted route back. If the same file has been opened again since, merge instead:
// the current copy's entries win, and the deleted copy fills meters the current one hasn't
// touched (matched by meter number, so a re-exported file with shifted rows still lines up).
async function restoreRoute(trashId) {
  const t = await db.get('trash', trashId);
  if (!t) return '';
  const current = await db.get('routes', t.route.id);
  let message;
  if (!current) {
    await db.put('routes', t.route);
    if (t.bytes) await db.put('files', { id: t.route.id, bytes: t.bytes });
    message = `"${t.route.name}" restored`;
  } else {
    const recovered = await mergeIntoRoute(current, t.route.entries, t.bytes);
    message = recovered
      ? `"${current.name}" merged — ${recovered} meter${recovered === 1 ? '' : 's'} recovered`
      : `"${current.name}" is already open — nothing new to recover`;
  }
  await db.del('trash', trashId);
  return message;
}

// ── Daily backup (as in OUTS) ──────────────────────────────────
// Once a day, everything on the tablet goes into lvb-backup-<date>.json: every route with its
// reads and original spreadsheet, locations waiting to upload, initials and settings (never the
// GitHub token). Where the browser can write to a folder (desktop Chrome/Edge) the worker picks
// one once and the day's file is written there and kept current; elsewhere (Android, iPad) a bar
// on the home screen offers the download once a day.
const BACKUP_DATE_KEY = 'lastBackupDate';
const BACKUP_AUTO_KEY = 'backupAutoActive';
let backupBarDismissed = false;
let folderTimer;

function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64ToBuf(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

const backupName = () => `lvb-backup-${todayISO()}.json`;

async function buildBackup() {
  const routes = await db.all('routes');
  const files = new Map((await db.all('files')).map(f => [f.id, f.bytes]));
  const { geoToken, ...rest } = Object.fromEntries(['initials', 'geoSettings', 'autoOpenNearest', 'dingOnNext', 'mapStyle', 'emailTo', 'emailCc', 'geoToken']
    .map(k => [k, prefs.get(k, null)]));
  return JSON.stringify({
    kind: 'lvb-backup', version: 1, appVersion: APP_VERSION, createdAt: new Date().toISOString(),
    settings: rest,
    pendingLocations: geo.pending,
    routes: routes.map(route => ({ route, file: files.has(route.id) ? bufToB64(files.get(route.id)) : null })),
  });
}

function markBackedUp() {
  prefs.set(BACKUP_DATE_KEY, todayISO());
  renderBackupBar();
}

async function downloadBackup() {
  downloadFile(new File([await buildBackup()], backupName(), { type: 'application/json' }));
  markBackedUp();
}

// The chosen folder, if it is still allowed; forgets it once permission is gone.
async function backupFolder() {
  const handle = await kv.get('backupDir');
  if (!handle) return null;
  let perm = 'denied';
  try { perm = await handle.queryPermission({ mode: 'readwrite' }); } catch { /* not supported */ }
  if (perm === 'granted') return handle;
  await kv.set('backupDir', null);
  prefs.set(BACKUP_AUTO_KEY, false);
  return null;
}

async function writeBackupToFolder(handle) {
  try {
    const fh = await handle.getFileHandle(backupName(), { create: true });
    const w = await fh.createWritable();
    await w.write(await buildBackup());
    await w.close();
    markBackedUp();
  } catch (err) {
    console.warn('Folder backup failed', err);
    if (err.name === 'NotAllowedError') { await kv.set('backupDir', null); prefs.set(BACKUP_AUTO_KEY, false); renderBackupBar(); }
  }
}

// After each save: keep today's file in the folder current (no-op without a folder).
function scheduleFolderBackup() {
  clearTimeout(folderTimer);
  folderTimer = setTimeout(async () => {
    const handle = await backupFolder();
    if (handle) await writeBackupToFolder(handle);
  }, 3000);
}

async function chooseBackupFolder() {
  if (!window.showDirectoryPicker) {
    toast('This device can\'t save backups to a folder by itself. Use Save daily backup.', 4000);
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    await kv.set('backupDir', handle);
    prefs.set(BACKUP_AUTO_KEY, true);
    await writeBackupToFolder(handle);
    toast('Backup folder set. A backup is saved there every day.', 3500);
  } catch (err) {
    if (err.name !== 'AbortError') toast('Could not set the backup folder.');
  }
}

// On launch: with a folder, write today's backup if it isn't there yet.
async function initAutoBackup() {
  const handle = await backupFolder();
  if (handle && prefs.get(BACKUP_DATE_KEY, '') !== todayISO() && (await db.all('routes')).length) {
    await writeBackupToFolder(handle);
  }
  renderBackupBar();
}

async function renderBackupBar() {
  const bar = $('#backup-bar');
  const hasRoutes = (await db.all('routes')).length > 0;
  const last = prefs.get(BACKUP_DATE_KEY, '');
  if (hasRoutes && prefs.get(BACKUP_AUTO_KEY, false)) {
    bar.hidden = false;
    bar.className = 'backup-bar is-auto';
    bar.innerHTML = `
      <span class="backup-dot" aria-hidden="true"></span>
      <span class="backup-text small">Auto-backup on${last ? ` · last saved ${esc(last)}` : ''}</span>
      <button type="button" class="btn btn-ghost small" data-backup="folder">Change folder</button>`;
    return;
  }
  if (!hasRoutes || last === todayISO() || backupBarDismissed) { bar.hidden = true; return; }
  bar.hidden = false;
  bar.className = 'backup-bar';
  bar.innerHTML = `
    <button type="button" class="btn btn-primary small" data-backup="save">
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>Save daily backup
    </button>
    ${window.showDirectoryPicker ? '<button type="button" class="btn small" data-backup="folder" title="Save a backup to a folder automatically every day">Auto</button>' : ''}
    <span class="backup-text muted small">${last ? `Last backup ${esc(last)}` : 'No backup yet'}</span>
    <button type="button" class="btn btn-ghost small close-btn" data-backup="dismiss" aria-label="Dismiss until tomorrow">
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12"/><path d="M18 6L6 18"/></svg>
    </button>`;
}

// Restore from a backup file, in two steps: openBackup() lists the backup's routes with
// checkboxes; restoreBackup() restores the ticked ones. Routes missing from this tablet are
// added; routes already here keep their reads and gain any the backup has (the same merge as Recover).
let pendingBackup = null;

async function openBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { data = null; }
  if (data?.kind !== 'lvb-backup' || !Array.isArray(data.routes)) { appAlert(`"${file.name}" is not an LVB backup file.`); return; }
  data.routes = data.routes.filter(r => r?.route?.id && r.file);
  if (!data.routes.length) { appAlert(`"${file.name}" has no routes in it.`); return; }
  pendingBackup = data;
  $('#backup-source').textContent = `${file.name} · made ${new Date(data.createdAt).toLocaleString()}`;
  const rows = await Promise.all(data.routes.map(async ({ route }, i) => {
    const current = await db.get('routes', route.id);
    const reads = okCount(route.entries);
    const where = current
      ? `on this tablet with ${okCount(current.entries)} read · merges`
      : 'new to this tablet';
    return `
      <li><label class="backup-item">
        <input type="checkbox" value="${i}" checked>
        <span class="backup-item-main">
          <span class="strong">${esc(route.name)}</span>
          <span class="muted small">${reads} of ${route.total ?? '?'} read in backup · ${where}</span>
        </span>
      </label></li>`;
  }));
  $('#backup-list').innerHTML = rows.join('');
  updateBackupPick();
  $('#backup-dialog').showModal();
}

function updateBackupPick() {
  const boxes = $$('#backup-list input[type=checkbox]');
  const ticked = boxes.filter(b => b.checked).length;
  $('#btn-backup-restore').disabled = !ticked;
  $('#btn-backup-restore').textContent = `Restore selected (${ticked})`;
  $('#btn-backup-all').textContent = ticked === boxes.length ? 'Select none' : 'Select all';
}

async function restoreBackup(indices) {
  const data = pendingBackup;
  if (!data) return;
  let added = 0, merged = 0, filled = 0;
  for (const { route, file: b64 } of indices.map(i => data.routes[i])) {
    const bytes = b64ToBuf(b64);
    const current = await db.get('routes', route.id);
    if (!current) {
      await db.put('files', { id: route.id, bytes });
      await db.put('routes', route);
      added++;
    } else {
      filled += await mergeIntoRoute(current, route.entries, bytes);
      merged++;
    }
  }
  // Locations captured but never uploaded: put back the ones this tablet doesn't know yet.
  for (const [key, loc] of Object.entries(data.pendingLocations || {})) {
    if (!geo.pending[key] && !geo.cache.meters[key]) geo.pending[key] = loc;
  }
  await kv.set('geoPending', geo.pending);
  scheduleGeoSync();
  if (!prefs.get('initials', '') && data.settings?.initials) {
    prefs.set('initials', data.settings.initials);
    $('#initials').value = data.settings.initials;
  }
  for (const key of ['emailTo', 'emailCc']) {
    if (!prefs.get(key, '') && data.settings?.[key]) {
      prefs.set(key, data.settings[key]);
      $(`#${key === 'emailTo' ? 'email-to' : 'email-cc'}`).value = data.settings[key];
    }
  }
  pendingBackup = null;
  await renderHome();
  toast([added && `${added} route${added === 1 ? '' : 's'} added`, merged && `${merged} merged (${filled} meter${filled === 1 ? '' : 's'} filled in)`]
    .filter(Boolean).join(' · ') || 'Nothing to restore', 4500);
}

async function renderRecover() {
  const items = await trashItems();
  const btn = $('#btn-recover');
  btn.hidden = !items.length;
  $('#recover-count').textContent = items.length;
  $('#recover-list').innerHTML = items.map(t => {
    const daysLeft = Math.max(1, Math.ceil((t.deletedAt + TRASH_DAYS * DAY_MS - Date.now()) / DAY_MS));
    const reads = okCount(t.route.entries);
    const when = new Date(t.deletedAt).toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `
      <li class="recover-item">
        <div class="recover-item-main">
          <div class="strong">${esc(t.route.name)}</div>
          <div class="muted small">Deleted ${esc(when)} · ${reads} of ${t.route.total ?? '?'} read · expires in ${daysLeft}d</div>
        </div>
        <button type="button" class="btn btn-primary small" data-restore="${esc(t.id)}">Restore</button>
      </li>`;
  }).join('');
  return items.length;
}

async function renderHome() {
  renderRecover();
  renderBackupBar();
  const routes = (await db.all('routes')).sort((a, b) => b.updated - a.updated);
  const list = $('#saved-routes');
  list.innerHTML = '';
  $('#no-routes').hidden = routes.length > 0;
  for (const r of routes) {
    const closed = closedCount(r.entries);
    const li = document.createElement('li');
    li.className = 'saved-route card';
    li.innerHTML = `
      <div class="saved-route-main">
        <div class="strong">${esc(r.name)}</div>
        <div class="muted small">${closed} of ${r.total ?? '?'} closed · last edited ${new Date(r.updated).toLocaleString()}</div>
      </div>
      <button class="btn btn-primary" data-open="${esc(r.id)}">Resume</button>
      <button class="btn btn-ghost danger" data-delete="${esc(r.id)}">Delete</button>`;
    list.appendChild(li);
  }
}

async function handleFile(file) {
  if (!file) return;
  const lower = file.name.toLowerCase();
  const type = lower.endsWith('.xlsx') ? 'xlsx' : lower.endsWith('.xls') ? 'xls' : null;
  if (!type) { toast('Please choose an .xlsx or .xls file.'); return; }

  let bytes, parsed;
  try {
    bytes = await file.arrayBuffer();
    parsed = parseWorkbook(bytes);
  } catch (err) {
    appAlert(`Couldn't read "${file.name}".\n\n${err.message}`);
    return;
  }

  const id = file.name;
  const existing = await db.get('routes', id);
  if (existing) {
    const keep = await appConfirm(`"${file.name}" is already on this tablet with ${Object.values(existing.entries).filter(hasRead).length} reads entered.\n\nKeep those reads and continue, or start over with this file?`,
      { ok: 'Keep reads', cancel: 'Start over' });
    if (keep) {
      await db.put('files', { id, bytes });
      await openRoute(id);
      return;
    }
  }

  const route = {
    id,
    name: file.name,
    type,
    entries: {},
    target: parsed.suggestedTarget ?? parsed.groups.length - 1,
    total: parsed.meters.length,
    added: Date.now(),
    updated: Date.now(),
  };
  await db.put('files', { id, bytes });
  await db.put('routes', route);
  await openRoute(id);
  if (parsed.suggestedTarget == null) {
    appAlert('Every month column in this file already has reads. Pick the month column to fill under Options at the top of the list before entering reads.');
  }
}

async function openRoute(id) {
  const [route, file] = await Promise.all([db.get('routes', id), db.get('files', id)]);
  if (!route || !file) { toast('That route is missing from this tablet.'); return; }
  try {
    state.parsed = parseWorkbook(file.bytes);
  } catch (err) {
    appAlert(err.message);
    return;
  }
  state.route = route;
  state.bytes = file.bytes;
  state.route.total = state.parsed.meters.length;
  state.filter = 'all';
  state.query = '';
  $('#search').value = '';
  $$('.seg-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.filter === 'all');
    b.setAttribute('aria-pressed', String(b.dataset.filter === 'all'));
  });
  rebuildContext();
  if (!prefs.get('initials', '')) askInitials();
  show('route');
  lookUpAddresses();
}

// ── LVB's own dialogs ──────────────────────────────────────────
// Used instead of the browser's confirm/alert/prompt, whose heading ("<site> says") can't be
// changed. One dialog at a time: later requests wait their turn. The answer comes straight from
// the buttons (and Escape / Enter), not the dialog's close event, which a browser may hold back
// while the page is hidden.
let askQueue = Promise.resolve();
let askFinish = null;
function ask({ message, ok = 'OK', cancel = 'Cancel', title = 'Warning - MET LVB says', input = null, maxLength = 4, placeholder = '', inputMode = 'text' }) {
  const run = () => new Promise(resolve => {
    const d = $('#ask-dialog'), field = $('#ask-input');
    $('#ask-title').textContent = title;
    $('#ask-message').textContent = message;
    field.hidden = input == null;
    field.value = input ?? '';
    field.maxLength = maxLength;
    field.placeholder = placeholder;
    field.inputMode = inputMode;
    field.classList.toggle('is-number', inputMode === 'decimal');
    $('#ask-ok').textContent = ok;
    $('#ask-cancel').textContent = cancel ?? '';
    $('#ask-cancel').hidden = cancel == null;
    askFinish = yes => {
      askFinish = null;
      d.close();
      resolve(input == null ? yes : (yes ? field.value : null));
    };
    d.showModal();
    (input == null ? $('#ask-ok') : field).focus();
  });
  const p = askQueue.then(run);
  askQueue = p.catch(() => {});
  return p;
}
const appConfirm = (message, opts = {}) => ask({ message, ...opts });
$('#ask-ok').addEventListener('click', e => { e.preventDefault(); askFinish?.(true); });
$('#ask-cancel').addEventListener('click', () => askFinish?.(false));
$('#ask-dialog').addEventListener('cancel', e => { e.preventDefault(); askFinish?.(false); }); // Escape
$('#ask-input').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); askFinish?.(true); } });
const appAlert = message => ask({ message, cancel: null });

// Initials for "Read By". Asked once at a time; entries saved before the answer get it too.
let askingInitials = null;
function askInitials() {
  askingInitials ??= ask({
    title: 'MET LVB says', message: 'Enter your initials for the "Read By" column:',
    input: prefs.get('initials', ''), ok: 'Save', cancel: 'Later',
  }).then(v => {
    askingInitials = null;
    const clean = (v || '').trim().toUpperCase().slice(0, 4);
    if (clean) {
      prefs.set('initials', clean);
      $('#initials').value = clean;
      if (state.route) {
        const blank = Object.values(state.route.entries).filter(e => !e.by);
        blank.forEach(e => { e.by = clean; });
        if (blank.length) scheduleSave();
        if ($('#read-by').textContent === '—') $('#read-by').textContent = clean;
      }
    }
    return clean;
  });
  return askingInitials;
}

// ── Route list ─────────────────────────────────────────────────
function renderRoute() {
  const { route, parsed } = state;
  $('#route-name').textContent = route.name;

  const c = routeCounts();
  $('#route-progress-text').textContent = `${c.closed} of ${c.total} closed`;
  $('#route-progress-bar').style.width = `${(c.closed / c.total) * 100}%`;
  $('#count-all').textContent = c.total;
  $('#count-todo').textContent = c.left;
  $('#count-flag').textContent = c.flagged;
  $('#count-flag').classList.toggle('is-warn', c.flagged > 0);
  $('#count-done').textContent = c.done;

  const notice = $('#route-notice');
  if (route.type === 'xls') {
    notice.hidden = false;
    notice.textContent = 'This is an older .xls file. The completed file will keep your data, but some formatting (colours, borders, column widths) may be lost. Your original file is never changed.';
  } else {
    notice.hidden = true;
  }

  const sel = $('#target-select');
  sel.innerHTML = parsed.groups.map(g => {
    const label = g.filled === 0 ? 'empty' : `${g.filled} reads${g.lastDate ? ', latest ' + serialToLabel(g.lastDate) : ''}`;
    return `<option value="${g.index}">${g.letters} (${label})</option>`;
  }).join('');
  sel.value = String(route.target);
  $('#options-summary').textContent = `· filling ${parsed.groups[route.target].letters}`;

  renderRouteGeo();
  renderMeterList();
}

// q: what was typed, through norm(). The whole address counts too, so "288 consumers" finds it.
const meterMatches = (m, q) =>
  [m.item, m.meter, m.instrument, m.miniId, m.streetNo, m.street, m.misc, m.name, m.city, m.location, addressOf(m)]
    .some(v => norm(v).includes(q));

function filteredMeters() {
  const q = norm(state.query);
  return state.parsed.meters.filter(m => {
    const status = meterStatus(m);
    if (state.filter === 'todo' && (status === 'done' || status === 'note')) return false; // Left = not closed
    if (state.filter === 'done' && status !== 'done') return false;
    if (state.filter === 'flag' && !meterWarnings(m).length) return false;
    return !q || meterMatches(m, q);
  });
}

function routeCounts() {
  const meters = state.parsed.meters;
  const done = meters.filter(m => meterStatus(m) === 'done').length;
  const notes = meters.filter(m => meterStatus(m) === 'note').length;
  // Closed = counts as read, or has only a note giving the no-read reason.
  const closed = done + notes;
  return { total: meters.length, done, notes, closed, left: meters.length - closed, flagged: meters.filter(m => meterWarnings(m).length).length };
}

// One pill per meter, most urgent first: a read to check, then done, started but incomplete,
// a note (shows the note), not read.
function statusChip(m) {
  const warns = meterWarnings(m);
  if (warns.length) return `<span class="chip chip-warn" title="${esc(warns.join('; '))}">Check</span>`;
  const status = meterStatus(m);
  if (status === 'done') return '<span class="chip chip-done">Done</span>';
  if (status === 'partial') return `<span class="chip chip-partial" title="Still needed: ${esc(readMissing(m).join(', '))}">Incomplete</span>`;
  if (status === 'note') return `<span class="chip chip-note" title="${esc(entryFor(m).comment)}">${esc(entryFor(m).comment)}</span>`;
  return '<span class="chip chip-todo">Not read</span>';
}

function renderMeterList() {
  const meters = filteredMeters();
  // Consecutive meters at the same address share one card.
  const groups = [];
  for (const m of meters) {
    const key = addressKey(m);
    const last = groups[groups.length - 1];
    if (last && key && last.key === key) last.meters.push(m);
    else groups.push({ key, meters: [m] });
  }
  const detail = m => `<span class="mono">${esc(m.meter)}</span>${m.location ? ' · ' + esc(m.location) : ''}${m.instructions ? ' · ' + esc(m.instructions) : ''}`;
  const row = (m, inGroup) => `
    <button class="meter-row" data-row="${m.r}">
      <span class="item-no">${esc(m.item || '–')}</span>
      <span class="meter-row-main">
        ${inGroup ? '' : `<span class="strong">${esc(addressOf(m) || '(no address)')}</span>`}
        <span class="muted small">${detail(m)}</span>
      </span>
      <span class="meter-row-status">${statusChip(m)}</span>
    </button>`;
  $('#meter-list').innerHTML = groups.map(g => g.meters.length === 1
    ? `<li>${row(g.meters[0], false)}</li>`
    : `<li class="meter-group">
        <div class="meter-group-head"><span class="strong">${esc(addressOf(g.meters[0]) || '(no address)')}</span><span class="muted small">${g.meters.length} meters</span></div>
        ${g.meters.map(m => row(m, true)).join('')}
      </li>`).join('') || '<li class="muted empty-list">No meters match.</li>';
}

// ── Meter entry ────────────────────────────────────────────────
const COMMENT_CHIPS = ['No access', 'Locked gate', 'No U-Read', 'Instrument changed', 'Meter damaged', 'Battery exchange', 'Instrument display off', 'Meter changed'];
// These two ask for the new number and put it in the note; the matching tick no longer applies.
const CHANGE_CHIPS = {
  'Meter changed': { what: 'meter', box: '#chk-meter' },
  'Instrument changed': { what: 'instrument', box: '#chk-instr' },
};

function openMeter(pos) {
  const meters = state.parsed.meters;
  state.pos = Math.max(0, Math.min(meters.length - 1, pos));
  ding.readsAtOpen = readsText(meters[state.pos]);
  renderMeter();
  show('meter');
}

// ── Ding: Next or Next unread after entering a reading ──
// The tone is made here, so there is no sound file and it works offline. It plays at media volume.
const ding = { audio: null, readsAtOpen: '' };
// A small struck bell: overtones that are not whole multiples of the note, the high ones dying away
// first, and a close pair on the main note for the shimmer. [Hz, loudness, seconds to fade]
const BELL = [
  [1568, 0.26, 1.6], [1573, 0.16, 1.5],
  [3136, 0.12, 0.9], [4328, 0.14, 0.6],
  [6460, 0.08, 0.3], [8467, 0.06, 0.15],
];
const readsText = m => READ_KEYS.map(k => entryFor(m)?.[k] || '').join('|');

// Only for a reading entered or changed since this meter was opened, so paging past
// meters that are already done stays quiet.
function dingIfRead() {
  const m = state.parsed?.meters[state.pos];
  if (!m || !hasRead(entryFor(m)) || readsText(m) === ding.readsAtOpen) return;
  ding.readsAtOpen = readsText(m);
  if (prefs.get('dingOnNext', true)) playDing();
}

// Runs make(audio, startTime) once sound is ready; gives up quietly if it isn't soon.
async function withAudio(make) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const audio = ding.audio ||= new Ctx();
    const asked = Date.now();
    if (audio.state !== 'running') await audio.resume(); // suspended until a tap, or after the screen was off
    if (Date.now() - asked < 1000) make(audio, audio.currentTime + 0.01); // later than that, it would only confuse
  } catch (err) {
    console.warn('Could not play a sound', err);
  }
}

const playDing = () => withAudio((audio, t) => {
  for (const [freq, level, fade] of BELL) {
    const osc = audio.createOscillator(), gain = audio.createGain();
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(level, t + 0.002); // struck, so it starts sharply
    gain.gain.exponentialRampToValueAtTime(0.0001, t + fade);
    osc.connect(gain).connect(audio.destination);
    osc.start(t);
    osc.stop(t + fade + 0.02);
  }
});

// ── Buzz and vibrate: a reading that fails the check against last month ──
const BUZZ = [[0, 0.25], [0.35, 0.4]];  // two buzzes: [start, length] in seconds
const BUZZ_TONES = [185, 196];          // two close low notes, so it sounds rough
const playBuzz = () => withAudio((audio, t) => {
  for (const [start, length] of BUZZ) {
    const from = t + start, to = from + length;
    const gain = audio.createGain();
    gain.gain.setValueAtTime(0, from);
    gain.gain.linearRampToValueAtTime(0.3, from + 0.01);
    gain.gain.setValueAtTime(0.3, to - 0.03);
    gain.gain.linearRampToValueAtTime(0, to);
    gain.connect(audio.destination);
    for (const freq of BUZZ_TONES) {
      const osc = audio.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = freq;
      osc.connect(gain);
      osc.start(from);
      osc.stop(to);
    }
  }
});

// Leaving a box and the "Check this reading" box opening can come together: alert once for both.
let lastFailAlert = 0;
function failAlert() {
  if (Date.now() - lastFailAlert < 1500) return;
  lastFailAlert = Date.now();
  playBuzz();
  try { navigator.vibrate?.([250, 100, 400]); } catch { /* no vibration */ }
}

function renderMeter() {
  const meters = state.parsed.meters;
  const m = meters[state.pos];
  const ctx = state.ctx.get(m.r);
  const e = entryFor(m) || {};

  $('#meter-pos').innerHTML = `Item ${esc(m.item || '–')} <span class="muted">· ${state.pos + 1} of ${meters.length}</span>`;
  setSaveState('');

  const row = (label, value) => value ? `<div class="info-row"><span class="muted">${label}</span><span>${esc(value)}</span></div>` : '';
  const sub = [m.city, m.name].filter(Boolean).map(esc).join(' · ');
  // The reader ticks each number once it matches the equipment on site.
  const verify = (id, label, value, checked) => value ? `
    <label class="verify-row${checked ? ' is-checked' : ''}">
      <input type="checkbox" id="${id}"${checked ? ' checked' : ''}>
      <span class="verify-main"><span class="verify-label">${label}</span><span class="verify-value">${esc(value)}</span></span>
    </label>` : '';
  $('#meter-info').innerHTML = `
    <div class="meter-address-row">
      <h2 class="meter-address">${esc(addressOf(m) || '(no address)')}</h2>
      <button type="button" id="btn-find" class="btn small find-btn" aria-label="Find a meter">${icon('search')}</button>
      <button type="button" id="btn-addr-map" class="btn small addr-map">${icon('pin')}Map</button>
    </div>
    ${sub ? `<div class="meter-sub">${sub}</div>` : ''}
    ${m.instructions ? `<div class="instructions">${icon('alert')}<span><span class="sr-only">Instructions: </span>${esc(m.instructions)}</span></div>` : ''}
    <div class="verify">
      ${verify('chk-meter', 'Meter #', m.meter, e.meterOk)}
      ${verify('chk-instr', 'Instrument #', m.instrument, e.instrOk)}
    </div>
    <div class="info-grid">
      ${row('Mini ID', m.miniId)}
      ${row('Size', m.size)}
      ${row('Location', m.location)}
      ${row('Station', m.station)}
    </div>`;

  for (const key of READ_KEYS) {
    $(`#in-${key}`).value = e[key] || '';
    const p = ctx.prev[key];
    $(`#last-${key}`).innerHTML = p
      ? `Last <span class="mono">${esc(p.cell.w)}</span>${p.date ? ' · ' + esc(serialToLabel(p.date)) : ''}`
      : 'No previous read';
  }
  // A reading already there when the meter opens was entered on an earlier visit: lock it.
  // Readings typed during this visit stay editable until the worker moves on.
  for (const key of READ_KEYS) {
    const input = $(`#in-${key}`);
    const locked = isNumber(e[key]); // one that isn't a number still has to be fixed
    input.readOnly = locked;
    input.inputMode = locked ? 'none' : 'decimal';
    input.closest('.read-field').classList.toggle('is-locked', locked);
  }
  const showMetered = ctx.hadMetered || !!e.m;
  $('#field-m').hidden = !showMetered;
  $('#btn-show-m').hidden = showMetered;

  $('#in-comment').value = e.comment || '';
  $('#in-date').value = e.date || todayISO();
  $('#read-by').textContent = e.by || prefs.get('initials', '') || '—';
  updateWarnings();
  renderCompletion();
  renderMeterLocation();

  $('#btn-prev').disabled = state.pos === 0;
  $('#btn-next').disabled = state.pos === meters.length - 1;
}

function updateWarnings() {
  const m = state.parsed.meters[state.pos];
  const ctx = state.ctx.get(m.r);
  // Flag an empty half of the corrected/uncorrected pair only once the keyboard is closed,
  // so it doesn't nag while the worker is still moving from one box to the other.
  const f = document.activeElement;
  const typing = !!f?.closest('#meter-form') && /^(INPUT|TEXTAREA)$/.test(f.tagName);
  const missing = typing ? null : missingPair(m, { c: $('#in-c').value.trim(), u: $('#in-u').value.trim(), comment: $('#in-comment').value });
  const e = entryFor(m);
  const lows = [];
  for (const key of READ_KEYS) {
    const text = $(`#in-${key}`).value.trim();
    const warns = key === missing ? ['Missing — this meter had both reads last time'] : checkRead(ctx, key, text);
    const confirmed = e?.lowOk?.[key] === text || equipmentChanged({ comment: $('#in-comment').value });
    const low = !typing && isLow(m, key, text) && !confirmed;
    if (low) lows.push(key);
    $(`#warn-${key}`).innerHTML = warns.length ? `${icon('alert')}<span>${esc(warns.join(' · '))}${confirmed && e?.lowOk?.[key] === text ? ' · re-entered, kept' : ''}</span>` : '';
    $(`#in-${key}`).classList.toggle('has-warn', warns.length > 0);
    $(`#in-${key}`).classList.toggle('is-low', low);
    // Use since the last read, so a slipped digit stands out while typing.
    const p = ctx.prev[key];
    const use = p && /^\d+(\.\d+)?$/.test(text) ? parseFloat(text) - cellNum(p.cell) : NaN;
    $(`#delta-${key}`).textContent = !warns.length && use >= 0 ? `+${Number(use.toFixed(2))} since last` : '';
  }
  renderCompleteButton();
  const alert = $('#low-alert');
  alert.hidden = !lows.length;
  $('#meter-status').hidden = lows.length > 0;
  if (lows.length) {
    alert.innerHTML = `${icon('alert')}<span><strong>${esc(lows.map(k => READ_LABEL[k]).join(' and '))} ${lows.length > 1 ? 'are' : 'is'} lower than last month.</strong> Check the meter again.</span>`;
    const sig = `${state.route.id}:${m.r}:${lows.map(k => k + $(`#in-${k}`).value.trim()).join(',')}`;
    if (sig !== lastLowBuzz) { lastLowBuzz = sig; failAlert(); }
  }
}
let lastLowBuzz = '';

function captureForm() {
  const m = state.parsed.meters[state.pos];
  const prev = entryFor(m) || {};
  const next = {
    c: cleanRead($('#in-c').value),
    u: cleanRead($('#in-u').value),
    m: cleanRead($('#in-m').value),
    comment: $('#in-comment').value.trim(),
    meterOk: !!$('#chk-meter')?.checked,
    instrOk: !!$('#chk-instr')?.checked,
  };
  const empty = !next.c && !next.u && !next.m && !next.comment && !next.meterOk && !next.instrOk;
  if (empty) {
    delete state.route.entries[m.r];
  } else {
    next.date = $('#in-date').value || prev.date || todayISO();
    next.by = prev.by || prefs.get('initials', '');
    if (!next.by) askInitials(); // fills this entry in when answered
    next.t = Date.now();
    if (prev.lowOk) next.lowOk = prev.lowOk;
    if (prev.photo) next.photo = prev.photo;
    next.ok = !readMissing(m, next).length;
    state.route.entries[m.r] = next;
    $('#read-by').textContent = next.by || '—';
    if (hasRead(next) && !hasRead(prev)) autoCaptureLocation(m);
  }
  renderCompletion();
  scheduleSave();
}

// The line at the top of the reading form: what this meter still needs to count as read.
function renderCompletion() {
  const m = state.parsed.meters[state.pos];
  const needed = stillNeeded(m), missing = needed.text;
  const el = $('#meter-status');
  el.classList.toggle('is-done', !missing.length);
  el.innerHTML = missing.length
    ? `<strong>To count as read:</strong> ${esc(missing.join(' · '))}`
    : `${icon('check')}<strong>Counts as read</strong>`;
  for (const [id, ok] of [['#chk-meter', 'meterOk'], ['#chk-instr', 'instrOk']]) {
    const row = $(id)?.closest('.verify-row');
    row?.classList.toggle('is-checked', !!entryFor(m)?.[ok]);
    row?.classList.toggle('is-needed', needed.ticks.includes(id.slice(1)));
  }
  // Tinted like the line above the boxes, until filled in.
  for (const key of READ_KEYS) $(`#in-${key}`).classList.toggle('is-needed', needed.reads.includes(key));
  renderCompleteButton();
}

// A meter is closed once it counts as read, or has only a note giving the no-read reason.
const isClosed = m => ['done', 'note'].includes(meterStatus(m));

// Solid green once Complete would go through; outlined while something is still needed.
function renderCompleteButton() {
  const m = state.parsed.meters[state.pos];
  $('#btn-complete').classList.toggle('is-ready', isClosed(m) && !lowUnconfirmed(m).length);
}

// Before moving off a meter that was started but doesn't count as read yet, ask first.
// Staying puts the cursor on the first thing still needed.
// ── Reads lower than last month ──
// Meters don't go backwards, so a lower read is usually a slip. While the box is left that way it
// turns red, a red line replaces the status at the top of the form and the tablet buzzes and vibrates.
// Leaving the meter asks for the read again: typing the same number again accepts it (last
// month's read may have been the wrong one), and that is remembered in the entry (lowOk).
const isLow = (m, key, text) => {
  const p = state.ctx.get(m.r)?.prev[key];
  return !!p && /^\d+(\.\d+)?$/.test(text || '') && parseFloat(text) < cellNum(p.cell);
};
const lowUnconfirmed = (m, e = entryFor(m)) => equipmentChanged(e) ? []
  : READ_KEYS.filter(k => isLow(m, k, e?.[k]) && e?.lowOk?.[k] !== e[k]);

async function checkLowReads(m) {
  for (const key of lowUnconfirmed(m)) {
    let note = '';
    for (;;) {
      const cur = entryFor(m)?.[key] || '';
      if (!note) failAlert();
      const value = await ask({
        title: 'Check this reading',
        message: `${note}${READ_LABEL[key]} reading is less than last month, please re-enter the reading.`,
        input: '', maxLength: 15, placeholder: 'Re-enter the read', inputMode: 'decimal', ok: 'Save', cancel: 'Back to meter',
      });
      if (value === null) { $(`#in-${key}`).focus(); return false; }
      const v = cleanRead(value);
      if (!/^\d+(\.\d+)?$/.test(v)) { note = 'Numbers only, please.\n\n'; continue; }
      if (v === cur) { // the same again: keep it
        const e = entryFor(m);
        e.lowOk = { ...(e.lowOk || {}), [key]: v };
        scheduleSave();
        break;
      }
      $(`#in-${key}`).value = v; // a different number: use it, and check that one too
      captureForm();
      updateWarnings();
      if (!isLow(m, key, v)) break;
      note = '';
    }
  }
  updateWarnings();
  return true;
}

async function confirmLeaveMeter() {
  const m = state.parsed?.meters[state.pos];
  if (m && !(await checkLowReads(m))) return false;
  if (m && photoNeeded(m) && !(await askPhoto(m))) return false;
  if (!m || meterStatus(m) !== 'partial') return true;
  const missing = readMissing(m);
  if (await appConfirm(`This meter doesn't count as read yet. Still needed:\n\n• ${missing.join('\n• ')}\n\nLeave it anyway? It will show as Incomplete.`,
    { ok: 'Leave anyway', cancel: 'Stay' })) return true;
  focusNeeded(m);
  return false;
}

// Puts the cursor on the first thing the meter still needs.
function focusNeeded(m) {
  const firstRead = stillNeeded(m).reads[0];
  if (firstRead) $(`#in-${firstRead}`).focus();
  else ($('#chk-meter:not(:checked)') || $('#chk-instr:not(:checked)'))?.focus();
}

// Saves this meter and opens the next unread one, if there is one.
function goNextUnread() {
  dingIfRead();
  saveNow();
  const idx = nextUnread();
  if (idx < 0) { toast('All meters have reads or notes.'); return; }
  openMeter(idx);
}

// Complete: the same checks as Next unread, but a meter that still needs something can't be left.
let completing = false;
async function completeMeter() {
  if (completing) return; // a double tap must not land on the meter that opens next
  completing = true;
  try {
    const m = state.parsed.meters[state.pos];
    if (!(await checkLowReads(m))) return;
    if (!isClosed(m)) {
      await appAlert(`This meter isn't complete yet. Still needed:\n\n• ${readMissing(m).join('\n• ')}\n\nIf it can't be read, add a comment saying why.`);
      focusNeeded(m);
      return;
    }
    if (photoNeeded(m) && !(await askPhoto(m))) return;
    goNextUnread();
  } finally {
    setTimeout(() => { completing = false; }, 400);
  }
}

// ── Find a meter from the reading screen ──
const FIND_MAX = 40;
function renderFind() {
  const q = norm($('#find-input').value);
  const list = $('#find-list');
  if (!q) { list.innerHTML = ''; $('#find-count').textContent = 'Type a meter number, street, customer or item number.'; return; }
  const hits = state.parsed.meters.map((m, i) => ({ m, i })).filter(x => meterMatches(x.m, q));
  hits.sort((a, b) => (norm(b.m.item) === q) - (norm(a.m.item) === q)); // that exact item number first
  $('#find-count').textContent = !hits.length ? 'No meters match.'
    : hits.length > FIND_MAX ? `First ${FIND_MAX} of ${hits.length} meters. Type more to narrow it down.`
    : `${hits.length} meter${hits.length > 1 ? 's' : ''}`;
  list.innerHTML = hits.slice(0, FIND_MAX).map(({ m, i }) => `
    <li><button type="button" class="meter-row" data-pos="${i}">
      <span class="item-no">${esc(m.item || '–')}</span>
      <span class="meter-row-main">
        <span class="strong">${esc(addressOf(m) || '(no address)')}</span>
        <span class="muted small"><span class="mono">${esc(m.meter)}</span>${m.name ? ' · ' + esc(m.name) : ''}</span>
      </span>
      <span class="meter-row-status">${statusChip(m)}</span>
    </button></li>`).join('');
  list.scrollTop = 0;
}

function openFind() {
  $('#find-input').value = '';
  renderFind();
  $('#find-dialog').showModal();
  $('#find-input').focus();
}

async function goToFound(pos) {
  $('#find-input').blur();
  $('#find-dialog').close();
  if (pos === state.pos || !(await confirmLeaveMeter())) return;
  dingIfRead();
  saveNow();
  openMeter(pos);
}

// ── Photo of a Check reading ──
// Leaving a meter whose reading shows Check (lower than last month, high use, digit count) asks
// for a photo of the dial, when "Ask for a photo of Check readings" is ticked. The camera opens
// inside LVB, so a tablet locked to a few apps needs no camera app; if it can't, the tablet's own
// camera is offered instead. Skip moves on without one. The answer is kept in the entry (photo:
// { sig, taken }) for the readings it was given for, so it is asked again only if a reading changes.
// Photos stay with the route and go out with the completed file.
const PHOTO_MAX = 1600;      // longest side in pixels
const PHOTO_QUALITY = 0.82;  // JPEG
const photo = { meter: null, stream: null, blob: null, fallback: false, done: null };
const photoId = (routeId, r) => `${routeId}|${r}`;
const photoSig = e => READ_KEYS.map(k => e?.[k] || '').join('/');

function photoNeeded(m, e = entryFor(m)) {
  return prefs.get('checkPhoto', true) && !!e && meterWarnings(m).length > 0 && e.photo?.sig !== photoSig(e);
}

function askPhoto(m) {
  return new Promise(resolve => {
    photo.meter = m;
    photo.blob = null;
    photo.fallback = false;
    photo.done = result => {
      photo.done = null;
      stopCamera();
      if ($('#photo-dialog').open) $('#photo-dialog').close();
      resolve(result);
    };
    $('#photo-why').textContent = `Item ${m.item || '–'} · Meter ${m.meter || '–'}: ${meterWarnings(m).join('; ')}`;
    photoStep('live');
    $('#photo-dialog').showModal();
    failAlert();
    startCamera();
  });
}

function photoStep(step) {
  const still = step === 'still';
  $('#photo-video').hidden = still || photo.fallback;
  $('#photo-still').hidden = !still;
  $('#photo-shoot').hidden = still;
  $('#photo-use').hidden = !still;
  $('#photo-retake').hidden = !still;
  $('#photo-torch').hidden = still || !photo.torch;
  $('#photo-msg').hidden = still || !photo.fallback;
  (still ? $('#photo-use') : $('#photo-shoot')).focus();
}

async function startCamera() {
  photo.torch = false;
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('No camera access in this browser');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } },
    });
    if (!photo.done) { stream.getTracks().forEach(t => t.stop()); return; } // closed while starting
    photo.stream = stream;
    const video = $('#photo-video');
    video.srcObject = stream;
    await video.play();
    photo.torch = !!stream.getVideoTracks()[0]?.getCapabilities?.().torch;
    $('#photo-torch').hidden = !photo.torch || !$('#photo-still').hidden;
    $('#photo-torch').setAttribute('aria-pressed', 'false');
  } catch (err) {
    console.warn('Camera did not open', err);
    if (!photo.done) return;
    photo.fallback = true;
    $('#photo-msg').textContent = "LVB couldn't open the camera. Tap Take photo to use the tablet's camera, or Skip.";
    photoStep('live');
  }
}

function stopCamera() {
  photo.stream?.getTracks().forEach(t => t.stop());
  photo.stream = null;
  $('#photo-video').srcObject = null;
}

// Scale down and stamp the item, meter, readings and time along the bottom.
async function photoJpeg(source, w, h) {
  const m = photo.meter, e = entryFor(m) || {};
  const scale = Math.min(1, PHOTO_MAX / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  const g = c.getContext('2d');
  g.drawImage(source, 0, 0, c.width, c.height);
  const reads = READ_KEYS.filter(k => e[k]).map(k => `${READ_LABEL[k]} ${e[k]}`).join(' · ');
  const when = new Date().toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' });
  const text = [`Item ${m.item || '–'}`, `Meter ${m.meter || '–'}`, reads, when, e.by || prefs.get('initials', '')].filter(Boolean).join('  ·  ');
  const size = Math.max(14, Math.round(c.width / 45));
  g.font = `600 ${size}px sans-serif`;
  g.fillStyle = 'rgba(0, 0, 0, .6)';
  g.fillRect(0, c.height - size * 1.8, c.width, size * 1.8);
  g.fillStyle = '#fff';
  g.textBaseline = 'middle';
  g.fillText(text, size * 0.6, c.height - size * 0.9, c.width - size * 1.2);
  return new Promise((resolve, reject) => c.toBlob(b => (b ? resolve(b) : reject(new Error('Could not make the photo'))), 'image/jpeg', PHOTO_QUALITY));
}

async function showStill(blob) {
  photo.blob = blob;
  const img = $('#photo-still');
  if (img.src) URL.revokeObjectURL(img.src);
  img.src = URL.createObjectURL(blob);
  photoStep('still');
}

async function shootPhoto() {
  if (photo.fallback) { $('#photo-file').value = ''; $('#photo-file').click(); return; }
  const video = $('#photo-video');
  if (!video.videoWidth) { toast('The camera is still starting…'); return; }
  try { await showStill(await photoJpeg(video, video.videoWidth, video.videoHeight)); }
  catch (err) { appAlert(err.message); }
}

// A photo from the tablet's own camera app.
async function photoFromFile(file) {
  if (!file || !photo.done) return;
  try {
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch { bmp = await createImageBitmap(file); }
    await showStill(await photoJpeg(bmp, bmp.width, bmp.height));
    bmp.close?.();
  } catch (err) {
    console.warn(err);
    appAlert('That photo could not be used. Try again, or Skip.');
  }
}

async function usePhoto() {
  const m = photo.meter, e = entryFor(m);
  if (!photo.blob || !e) { photo.done?.(true); return; }
  try {
    await db.put('photos', { id: photoId(state.route.id, m.r), blob: photo.blob, t: Date.now() });
  } catch (err) {
    console.error(err);
    appAlert('The photo could not be saved on this tablet: ' + err.message);
    return;
  }
  e.photo = { sig: photoSig(e), taken: true, t: Date.now() };
  scheduleSave();
  toast('Photo saved');
  photo.done?.(true);
}

function skipPhoto() {
  const e = entryFor(photo.meter);
  if (e) {
    e.photo = { sig: photoSig(e), taken: false, t: Date.now() };
    scheduleSave();
  }
  photo.done?.(true);
}

async function toggleTorch() {
  const track = photo.stream?.getVideoTracks()[0];
  if (!track) return;
  const on = $('#photo-torch').getAttribute('aria-pressed') !== 'true';
  try {
    await track.applyConstraints({ advanced: [{ torch: on }] });
    $('#photo-torch').setAttribute('aria-pressed', String(on));
  } catch (err) { console.warn(err); toast('The light could not be turned on.'); }
}

// The route's photos as files for the email, named by item and meter number.
async function routePhotoFiles() {
  const id = state.route.id;
  const recs = await db.all('photos', IDBKeyRange.bound(`${id}|`, `${id}|￿`));
  const base = completedName(state.route.name).replace(/\.[^.]+$/, '');
  const clean = s => String(s ?? '').replace(/[^\w.]+/g, '-').replace(/^-+|-+$/g, '');
  const files = [];
  for (const m of state.parsed.meters) {
    const rec = recs.find(p => p.id === photoId(id, m.r));
    if (!rec || !entryFor(m)?.photo?.taken) continue;
    files.push(new File([rec.blob], `${clean(base)}_Item-${clean(m.item) || 'x'}_Meter-${clean(m.meter) || m.r}.jpg`, { type: 'image/jpeg' }));
  }
  return files;
}

// Photos of routes that are neither on the tablet nor in "Recover deleted routes".
async function prunePhotos() {
  try {
    const keep = new Set([...(await db.keys('routes')), ...(await db.all('trash')).map(t => t.route?.id)]);
    for (const key of await db.keys('photos')) {
      const k = String(key);
      if (!keep.has(k.slice(0, k.lastIndexOf('|')))) await db.del('photos', key);
    }
  } catch (err) { console.warn('Could not tidy photos', err); }
}

function nextUnread() {
  const meters = state.parsed.meters;
  for (let i = 1; i <= meters.length; i++) {
    const idx = (state.pos + i) % meters.length;
    if (['todo', 'partial'].includes(meterStatus(meters[idx]))) return idx;
  }
  return -1;
}

// ══════════════════════════════════════════════════════════════
//  Meter locations — captured on the tablet, shared through a JSON
//  file in a private GitHub repo: { version, updated, meters: { "<Meter#>": {lat,lng,acc,by,at} } }
// ══════════════════════════════════════════════════════════════
const geo = {
  cache: { sha: null, meters: {}, fetchedAt: 0 }, // last copy of the GitHub file
  pending: {},          // captured here, not uploaded yet
  syncing: false,
  lastError: '',
  lastSync: 0,
  autoTried: new Set(), // meters already auto-captured this session
};
let geoSyncTimer;

const geoSettings = () => ({ repo: 'metroutes-blip/meter-geocodes', path: 'geocodes.json', branch: 'main', ...prefs.get('geoSettings', {}) });
const geoToken = () => prefs.get('geoToken', '');
const geoConfigured = () => !!(geoSettings().repo && geoToken());
const meterKey = m => String(m.meter || '').trim();
const locationFor = m => {
  const key = meterKey(m);
  return key ? geo.pending[key] || geo.cache.meters[key] || null : null;
};

async function loadGeoLocal() {
  try {
    geo.cache = (await kv.get('geoCache')) || geo.cache;
    geo.pending = (await kv.get('geoPending')) || {};
  } catch (err) {
    console.warn('Could not load saved locations', err);
  }
}

// ── GPS fixes for saved locations ──
// The tablet's first answer is often a rough Wi-Fi / cell-tower guess, 10–100 m off, and offline the
// first one can take minutes. So the GPS runs the whole time a route is open (off on the Routes
// screen and while the app is in the background) and stays warm from meter to meter; switching it
// off part-way through warming up would make it start over. A saved location is the average of the
// best recent readings, not the first one.
const FIX_GOOD_M = 8;          // readings this good are worth stopping for…
const FIX_GOOD_COUNT = 3;      // …once there are this many of them
const FIX_WAIT_MS = 20000;     // longest wait; after that, the best reading so far…
const FIX_COLD_MS = 60000;     // …or, with no reading at all yet (GPS still warming up), up to this long
const FIX_WINDOW_MS = 15000;   // only readings this recent: the worker may still have been walking up
const FIX_REPLACE_M = 15;      // a saved location rougher than this is improved on the next read

const GPS_RETRY_MS = 10000;    // after "position unavailable" (e.g. Location switched off), try again

const gps = { key: null, watchId: null, retry: null, last: null, error: null, samples: [], listeners: new Set() };

function resetGpsSamples() {
  gps.samples = []; // a new array, so a fix in progress keeps the readings it started with
  gps.listeners.forEach(fn => fn());
}

function clearGpsWatch() {
  clearTimeout(gps.retry);
  gps.retry = null;
  if (gps.watchId != null) navigator.geolocation.clearWatch(gps.watchId);
  gps.watchId = null;
}

function startGps() {
  if (!navigator.geolocation || gps.watchId != null || document.hidden) return;
  clearGpsWatch();
  gps.watchId = navigator.geolocation.watchPosition(pos => {
    const c = pos.coords;
    const fix = { lat: c.latitude, lng: c.longitude, acc: c.accuracy, t: Date.now() };
    gps.error = null;
    gps.last = fix;
    gps.samples.push(fix);
    if (gps.samples.length > 60) gps.samples.shift();
    gps.listeners.forEach(fn => fn());
  }, err => {
    gps.error = err;
    // Refused or unavailable: this watch may never report again, so let a new one be started.
    if (err.code === 1 || err.code === 2) clearGpsWatch();
    if (err.code === 2) gps.retry = setTimeout(startGps, GPS_RETRY_MS);
    gps.listeners.forEach(fn => fn());
  }, { enableHighAccuracy: true, maximumAge: 0 });
}

function stopGps() {
  clearGpsWatch();
  gps.last = null;
  gps.key = null;
  resetGpsSamples();
}

// Readings near the last meter don't count for this one.
function gpsForMeter(meter) {
  const key = meterKey(meter);
  if (gps.key !== key) { gps.key = key; resetGpsSamples(); }
  startGps();
}

// Leaving the read screen: a fix in progress settles for what it has; the GPS itself keeps running.
function gpsLeaveMeter() {
  if (gps.key == null) return;
  gps.key = null;
  resetGpsSamples();
}

// The newest position, if it is recent; otherwise waits (not for long) for the next one.
const LAST_FIX_MS = 10000, NEXT_FIX_MS = 14000;
function latestPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error('Location is not available on this device')); return; }
    startGps();
    const fresh = () => gps.last && Date.now() - gps.last.t <= LAST_FIX_MS;
    if (fresh()) { resolve(gps.last); return; }
    const done = () => { clearTimeout(timer); gps.listeners.delete(check); fresh() ? resolve(gps.last) : reject(new Error('Could not get a GPS fix')); };
    const check = () => { if (fresh()) done(); };
    const timer = setTimeout(done, NEXT_FIX_MS);
    gps.listeners.add(check);
  });
}

// Weighted average of the recent readings close to the best one: { lat, lng, acc } or null.
function bestFix(samples) {
  const recent = samples.filter(s => Date.now() - s.t <= FIX_WINDOW_MS);
  if (!recent.length) return null;
  const best = Math.min(...recent.map(s => s.acc));
  const use = recent.filter(s => s.acc <= Math.max(best * 1.5, best + 3));
  let w = 0, lat = 0, lng = 0;
  for (const s of use) { const k = 1 / (s.acc * s.acc); w += k; lat += s.lat * k; lng += s.lng * k; }
  return { lat: lat / w, lng: lng / w, acc: best };
}

// Waits for a good fix for the open meter. onProgress(acc) gets the best accuracy so far.
// Leaving the meter or the screen early settles for what has come in by then.
function captureFix(onProgress) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error('Location is not available on this device')); return; }
    startGps();
    const samples = gps.samples;
    const finish = () => {
      clearTimeout(timer);
      gps.listeners.delete(check);
      const fix = bestFix(samples);
      if (fix) resolve(fix);
      else reject(new Error(gps.error?.code === 1 ? 'Location permission is turned off for this app' : 'Could not get a GPS fix'));
    };
    const check = () => {
      if (gps.samples !== samples) { finish(); return; }
      if (gps.error?.code === 1) { finish(); return; }
      const fix = bestFix(samples);
      if (fix) onProgress?.(fix.acc);
      const good = samples.filter(s => s.acc <= FIX_GOOD_M && Date.now() - s.t <= FIX_WINDOW_MS);
      if (good.length >= FIX_GOOD_COUNT) finish();
    };
    let timer = setTimeout(() => {
      if (bestFix(samples) || gps.error) finish();
      else timer = setTimeout(finish, FIX_COLD_MS - FIX_WAIT_MS); // still warming up
    }, FIX_WAIT_MS);
    gps.error = null;
    gps.listeners.add(check);
    check();
  });
}

async function recordLocation(meter, fix) {
  const key = meterKey(meter);
  if (!key) throw new Error('This meter has no meter number');
  const entry = {
    lat: +fix.lat.toFixed(6),
    lng: +fix.lng.toFixed(6),
    acc: Math.round(fix.acc),
    by: prefs.get('initials', ''),
    at: new Date().toISOString(),
  };
  geo.pending[key] = entry;
  await kv.set('geoPending', geo.pending);
  scheduleGeoSync();
  refreshGeoViews();
  return entry;
}

// Called when a meter gets its first read: save a position if there is none, or only a rough one.
function autoCaptureLocation(meter) {
  const key = meterKey(meter);
  const old = locationFor(meter);
  if (!key || (old && old.acc <= FIX_REPLACE_M) || geo.autoTried.has(key)) return;
  geo.autoTried.add(key);
  captureFix()
    .then(fix => { if (!old || fix.acc < old.acc) return recordLocation(meter, fix); })
    .catch(err => toast(`Location not saved: ${err.message}`, 4000));
}

async function saveLocationHere() {
  const meter = state.parsed.meters[state.pos];
  const btn = $('#btn-save-loc');
  btn.disabled = true;
  btn.textContent = 'Getting GPS…';
  try {
    const fix = await captureFix(acc => { btn.textContent = `Getting GPS… ±${Math.round(acc)} m`; });
    const entry = await recordLocation(meter, fix);
    toast(`Location saved (±${entry.acc} m)`);
  } catch (err) {
    toast(err.message, 4000);
  } finally {
    btn.disabled = false;
    renderMeterLocation(); // restores the button label
  }
}

function textToB64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64ToText(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function ghFetch(url, opts = {}) {
  return fetch(url, {
    cache: 'no-store',
    ...opts,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${geoToken()}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.headers || {}),
    },
  });
}
function ghError(status) {
  if (status === 401) return 'GitHub rejected the access token';
  if (status === 403) return 'The token is not allowed to do this (needs Contents: read and write)';
  if (status === 404) return 'Repository not found, or the token has no access to it';
  return `GitHub error ${status}`;
}
const ghRepoUrl = s => `https://api.github.com/repos/${s.repo}`;
const ghFileUrl = s => `${ghRepoUrl(s)}/contents/${s.path.split('/').map(encodeURIComponent).join('/')}`;

async function fetchRemoteGeo() {
  const s = geoSettings();
  const res = await ghFetch(`${ghFileUrl(s)}?ref=${encodeURIComponent(s.branch)}`);
  if (res.status === 404) {
    // Either the file doesn't exist yet (fine) or the repo is unreachable (not fine).
    const repo = await ghFetch(ghRepoUrl(s));
    if (!repo.ok) throw new Error(ghError(repo.status));
    return { sha: null, meters: {} };
  }
  if (!res.ok) throw new Error(ghError(res.status));
  const meta = await res.json();
  let b64 = meta.content;
  if (!b64) { // files over 1 MB come back without content
    const blob = await ghFetch(`${ghRepoUrl(s)}/git/blobs/${meta.sha}`);
    if (!blob.ok) throw new Error(ghError(blob.status));
    b64 = (await blob.json()).content;
  }
  const text = b64ToText(b64);
  let data = {};
  try { if (text.trim()) data = JSON.parse(text); } catch { throw new Error(`${s.path} on GitHub is not valid JSON`); }
  return { sha: meta.sha, meters: data.meters || {} };
}

// One meter per line so changes are easy to read in GitHub's history.
function geoFileText(meters) {
  const lines = Object.keys(meters).sort().map(k => `    ${JSON.stringify(k)}: ${JSON.stringify(meters[k])}`);
  return `{\n  "version": 1,\n  "updated": ${JSON.stringify(new Date().toISOString())},\n  "meters": {\n${lines.join(',\n')}\n  }\n}\n`;
}

function scheduleGeoSync() {
  clearTimeout(geoSyncTimer);
  geoSyncTimer = setTimeout(syncGeo, 4000);
}

// Pull the shared file, merge in anything captured here (newest wins), push it back.
async function syncGeo() {
  clearTimeout(geoSyncTimer);
  if (!geoConfigured() || geo.syncing || !navigator.onLine) { setGeoStatus(); return; }
  geo.syncing = true;
  setGeoStatus();
  try {
    const s = geoSettings();
    for (let attempt = 1; ; attempt++) {
      const remote = await fetchRemoteGeo();
      const snapshot = { ...geo.pending };
      const keys = Object.keys(snapshot);
      const merged = { ...remote.meters };
      for (const k of keys) {
        if (!merged[k] || !(merged[k].at > snapshot[k].at)) merged[k] = snapshot[k];
      }
      if (!keys.length) {
        geo.cache = { sha: remote.sha, meters: merged, fetchedAt: Date.now() };
        break;
      }
      const body = {
        message: `Meter locations: ${keys.length} updated${prefs.get('initials', '') ? ' by ' + prefs.get('initials', '') : ''}`,
        content: textToB64(geoFileText(merged)),
        branch: s.branch,
      };
      if (remote.sha) body.sha = remote.sha;
      const res = await ghFetch(ghFileUrl(s), { method: 'PUT', body: JSON.stringify(body) });
      if ((res.status === 409 || res.status === 422) && attempt < 4) continue; // someone else saved first
      if (!res.ok) throw new Error(ghError(res.status));
      const out = await res.json();
      geo.cache = { sha: out.content.sha, meters: merged, fetchedAt: Date.now() };
      // Keep anything re-captured while the upload was in flight.
      for (const k of keys) if (geo.pending[k] === snapshot[k]) delete geo.pending[k];
      await kv.set('geoPending', geo.pending);
      break;
    }
    await kv.set('geoCache', geo.cache);
    geo.lastError = '';
    geo.lastSync = Date.now();
  } catch (err) {
    geo.lastError = err.message === 'Failed to fetch' ? 'No connection to GitHub' : err.message;
  } finally {
    geo.syncing = false;
    setGeoStatus();
    refreshGeoViews();
  }
}

function geoStatusText() {
  const n = Object.keys(geo.pending).length;
  const waiting = n ? `${n} location${n === 1 ? '' : 's'} waiting to upload` : '';
  if (!geoConfigured()) return n ? `${waiting} (location sync not set up)` : 'Location sync not set up';
  if (geo.syncing) return 'Syncing locations…';
  if (geo.lastError) return `Sync problem: ${geo.lastError}${n ? ` · ${waiting}` : ''}`;
  if (n) return navigator.onLine ? waiting : `Offline · ${waiting}`;
  if (geo.lastSync) return `Locations synced ${new Date(geo.lastSync).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  return 'Locations saved on this tablet';
}
function setGeoStatus() {
  const text = geoStatusText();
  $$('.geo-status').forEach(el => {
    el.textContent = text;
    el.classList.toggle('geo-error', !!geo.lastError);
  });
}

// ══════════════════════════════════════════════════════════════
//  Readings backup — a copy of each route's reads goes to a second private GitHub repo,
//  one file per route and month: routes/<route file name> (<month columns>).json, e.g.
//  "routes/Route 12 - input (S–X).json", one meter per line. Upload only: the
//  tablet never reads these back (the daily backup file is still the way to restore one).
//  Uses the location-sync token, which must also be allowed on this repo.
//  The LVB Viewer can delete readings from these files (never from the tablet), meant for
//  routes that are finished. It records them: "deleted": { "row N": time } for one meter,
//  "deletedAll": time for the whole file. A deleted reading is never uploaded again; after a
//  whole-file delete nothing more goes into that file. Next month's reads go to a new file.
// ══════════════════════════════════════════════════════════════
const READS_UPLOAD_DELAY = 30000; // gather a burst of edits into one upload
const reads = { pending: {}, syncing: false, lastError: '', lastSync: 0 };
let readsTimer;

const readsSettings = () => ({ repo: 'metroutes-blip/meter-reads', branch: 'main', ...prefs.get('readsSettings', {}) });
const readsConfigured = () => !!(readsSettings().repo && geoToken());
const readsPath = (route, group) => {
  const name = route.name.replace(/\.(xlsx|xls)$/i, '').replace(/[\\/:*?"<>|#%]+/g, '-').trim() || 'route';
  return `routes/${name}${group ? ` (${group.letters})` : ''}.json`;
};

// What gets uploaded for the open route: the meters' identifying details plus whatever was entered.
function readsSnapshot() {
  const { route, parsed } = state;
  const meters = {};
  for (const m of parsed.meters) {
    const e = route.entries[m.r];
    if (!e) continue;
    const rec = { item: m.item || '', meter: m.meter || '', address: addressOf(m) };
    for (const k of ['c', 'u', 'm', 'date', 'by', 'comment', 'meterOk', 'instrOk', 'ok', 't']) {
      if (e[k] !== undefined && e[k] !== '' && e[k] !== false) rec[k] = e[k];
    }
    meters[`row ${m.r + 1}`] = rec;
  }
  const g = parsed.groups[route.target];
  return {
    path: readsPath(route, g),
    route: route.name,
    sheet: parsed.sheetName,
    columns: g ? g.letters : '',
    total: parsed.meters.length,
    meters,
  };
}

// Called after each save of the open route.
async function queueReadsUpload() {
  if (!state.route || !state.parsed) return;
  try {
    reads.pending[state.route.id] = readsSnapshot();
    await kv.set('readsPending', reads.pending);
  } catch (err) {
    console.warn('Could not queue readings upload', err);
    return;
  }
  setReadsStatus();
  clearTimeout(readsTimer);
  readsTimer = setTimeout(syncReads, READS_UPLOAD_DELAY);
}

// Rows sorted by spreadsheet row, one per line, so GitHub's history shows each change clearly.
function readsFileText(snap, meters, gone = {}) {
  const rowNum = k => parseInt(k.replace(/\D/g, ''), 10) || 0;
  const lines = Object.keys(meters).sort((a, b) => rowNum(a) - rowNum(b))
    .map(k => `    ${JSON.stringify(k)}: ${JSON.stringify(meters[k])}`);
  const head = { version: 1, route: snap.route, sheet: snap.sheet, columns: snap.columns, total: snap.total, updated: new Date().toISOString() };
  if (gone.deletedAll) head.deletedAll = gone.deletedAll;
  if (gone.deleted && Object.keys(gone.deleted).length) head.deleted = gone.deleted;
  const headLines = Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  return `{\n${headLines.join('\n')}\n  "meters": {\n${lines.join(',\n')}\n  }\n}\n`;
}

async function fetchRemoteReads(s, path) {
  const url = `${ghRepoUrl(s)}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
  const res = await ghFetch(`${url}?ref=${encodeURIComponent(s.branch)}`);
  if (res.status === 404) {
    const repo = await ghFetch(ghRepoUrl(s));
    if (!repo.ok) throw new Error(repo.status === 404 ? 'Readings backup repository not found, or the token has no access to it' : ghError(repo.status));
    return { url, sha: null, meters: {}, deleted: {}, deletedAll: 0 };
  }
  if (!res.ok) throw new Error(ghError(res.status));
  const meta = await res.json();
  let b64 = meta.content;
  if (!b64) { // files over 1 MB come back without content
    const blob = await ghFetch(`${ghRepoUrl(s)}/git/blobs/${meta.sha}`);
    if (!blob.ok) throw new Error(ghError(blob.status));
    b64 = (await blob.json()).content;
  }
  let data = {};
  try { data = JSON.parse(b64ToText(b64)) || {}; } catch { /* a broken file is replaced */ }
  return { url, sha: meta.sha, meters: data.meters || {}, deleted: data.deleted || {}, deletedAll: data.deletedAll || 0 };
}

// Upload every route waiting here. Another tablet's copy of the same route is merged in:
// for each meter the most recent change (t) wins.
async function syncReads() {
  clearTimeout(readsTimer);
  if (!readsConfigured() || reads.syncing || !navigator.onLine || !Object.keys(reads.pending).length) { setReadsStatus(); return; }
  reads.syncing = true;
  setReadsStatus();
  try {
    const s = readsSettings();
    for (const id of Object.keys(reads.pending)) {
      const snap = reads.pending[id];
      for (let attempt = 1; ; attempt++) {
        const remote = await fetchRemoteReads(s, snap.path);
        const merged = { ...remote.meters };
        for (const [k, rec] of Object.entries(snap.meters)) {
          // Deleted in the viewer: never put back, even if it has changed here since.
          if (remote.deletedAll || remote.deleted[k]) continue;
          if (!merged[k] || !((merged[k].t || 0) > (rec.t || 0))) merged[k] = rec;
        }
        // Nothing new for the file (e.g. everything here was deleted in the viewer): no upload.
        if (remote.sha && JSON.stringify(merged) === JSON.stringify(remote.meters)) break;
        const n = Object.keys(snap.meters).length;
        const by = prefs.get('initials', '');
        const body = {
          message: `Readings: ${snap.route} (${n} of ${snap.total})${by ? ' by ' + by : ''}`,
          content: textToB64(readsFileText(snap, merged, remote)),
          branch: s.branch,
        };
        if (remote.sha) body.sha = remote.sha;
        const res = await ghFetch(remote.url, { method: 'PUT', body: JSON.stringify(body) });
        if ((res.status === 409 || res.status === 422) && attempt < 4) continue; // another tablet saved first
        if (!res.ok) throw new Error(res.status === 403 || res.status === 404
          ? 'The token is not allowed to save to the readings backup repository' : ghError(res.status));
        break;
      }
      // Keep it queued if the route was edited again while this upload was in flight.
      if (reads.pending[id] === snap) delete reads.pending[id];
      await kv.set('readsPending', reads.pending);
    }
    reads.lastError = '';
    reads.lastSync = Date.now();
  } catch (err) {
    reads.lastError = err.message === 'Failed to fetch' ? 'No connection to GitHub' : err.message;
  } finally {
    reads.syncing = false;
    setReadsStatus();
    if (Object.keys(reads.pending).length && !reads.lastError) { clearTimeout(readsTimer); readsTimer = setTimeout(syncReads, 2000); }
  }
}

async function loadReadsLocal() {
  try { reads.pending = (await kv.get('readsPending')) || {}; } catch { reads.pending = {}; }
}

function readsStatusText() {
  const n = Object.keys(reads.pending).length;
  const waiting = n ? `${n} route${n === 1 ? '' : 's'} waiting to upload` : '';
  if (!readsConfigured()) return 'Readings backup: not set up (needs the access token)';
  if (reads.syncing) return 'Readings backup: uploading…';
  if (reads.lastError) return `Readings backup problem: ${reads.lastError}${n ? ` · ${waiting}` : ''}`;
  if (n) return `Readings backup: ${navigator.onLine ? waiting : `offline · ${waiting}`}`;
  if (reads.lastSync) return `Readings backed up ${new Date(reads.lastSync).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  return 'Readings backup: up to date';
}
function setReadsStatus() {
  const text = readsStatusText();
  $$('.reads-status').forEach(el => {
    el.textContent = text;
    el.classList.toggle('geo-error', !!reads.lastError);
  });
}

function refreshGeoViews() {
  if (!state.parsed) return;
  if ($('#view-route').classList.contains('active')) renderRouteGeo();
  if ($('#view-meter').classList.contains('active')) renderMeterLocation();
  if ($('#view-map').classList.contains('active')) drawMapMeters(false);
}

function renderRouteGeo() {
  const c = routeCounts();
  const located = state.parsed.meters.filter(locationFor).length;
  $('#route-sub').textContent = [`${c.done} read`, `${c.notes} no read`, `${c.left} left`, c.flagged ? `${c.flagged} to check` : '', `${located} located`]
    .filter(Boolean).join(' · ');
  setGeoStatus();
}

const isApple = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function directionsUrl(meter) {
  const loc = locationFor(meter);
  const dest = loc ? `${loc.lat},${loc.lng}` : [meter.streetNo, meter.street, meter.city].filter(Boolean).join(' ');
  return isApple()
    ? `https://maps.apple.com/?daddr=${encodeURIComponent(dest)}`
    : `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}`;
}

function renderMeterLocation() {
  const meter = state.parsed.meters[state.pos];
  const loc = locationFor(meter);
  if ($('#view-meter').classList.contains('active')) gpsForMeter(meter);
  const pending = loc && geo.pending[meterKey(meter)] === loc;
  const when = loc ? new Date(loc.at).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  $('#loc-status').innerHTML = loc
    ? `Location saved <strong>±${esc(loc.acc)} m</strong> · ${esc(when)}${loc.by ? ' · ' + esc(loc.by) : ''}${pending ? ' · not uploaded yet' : ''}`
    : 'No location yet. It is saved with the first read.';
  $('#loc-status').classList.toggle('loc-weak', !!loc && loc.acc > 50);
  $('#meter-loc').classList.toggle('no-loc', !loc);
  if (!$('#btn-save-loc').disabled) $('#btn-save-loc').textContent = loc ? 'Re-save here' : 'Save location here';
  $('#btn-directions').href = directionsUrl(meter);
  $('#btn-directions').textContent = loc ? 'Directions' : 'Directions (by address)';
}

// ── Map ────────────────────────────────────────────────────────
const mapState = { map: null, meters: null, me: null, tiles: null, watchId: null, myPos: null, fitted: false, markerFor: new Map() };

// OpenStreetMap's own tile servers block apps, and CARTO now needs an API key,
// so both styles come from Esri's public basemaps. Layers are stacked in order.
const esriTiles = name => `https://server.arcgisonline.com/ArcGIS/rest/services/${name}/MapServer/tile/{z}/{y}/{x}`;
const TILES = {
  street: {
    layers: [esriTiles('World_Street_Map')],
    attribution: '© <a href="https://www.esri.com/">Esri</a>, HERE, Garmin, © OpenStreetMap contributors',
  },
  // Aerial photo with road lines and street names drawn on top.
  satellite: {
    layers: [esriTiles('World_Imagery'), esriTiles('Reference/World_Transportation'), esriTiles('Reference/World_Boundaries_and_Places')],
    attribution: '© <a href="https://www.esri.com/">Esri</a>, Maxar, Earthstar Geographics, HERE, Garmin',
  },
  // OpenStreetMap's own tiles: fine for a few tablets viewing maps (no downloading for offline use).
  osm: {
    layers: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  },
};

function setMapStyle(style) {
  if (!TILES[style]) style = 'street';
  const cfg = TILES[style];
  prefs.set('mapStyle', style);
  if (mapState.tiles) mapState.map.removeLayer(mapState.tiles);
  mapState.tiles = L.layerGroup(cfg.layers.map((url, i) => L.tileLayer(url, {
    maxZoom: 19,
    attribution: i === 0 ? cfg.attribution : '',
  }))).addTo(mapState.map);
  $('#map-style').value = style;
}

// focusMeter: opened from a reading screen — zoom to that meter, show its pin's details,
// and send the back button to the reading screen instead of the list.
function openMap(focusMeter = null) {
  $('#btn-map-back').dataset.go = focusMeter ? 'meter' : 'route';
  $('#map-back-label').textContent = focusMeter ? 'Meter' : 'List';
  show('map');
  if (!window.L) { $('#map').textContent = 'The map could not be loaded.'; return; }
  if (!mapState.map) {
    mapState.map = L.map('map', { zoomControl: true, maxZoom: 19 }).setView([43.7, -79.6], 10);
    setMapStyle(prefs.get('mapStyle', 'street'));
    mapState.meters = L.layerGroup().addTo(mapState.map);
    mapState.me = L.layerGroup().addTo(mapState.map);
    // Leaflet stops clicks inside popups from bubbling, so wire the button per popup.
    mapState.map.on('popupopen', e => {
      e.popup.getElement()?.querySelectorAll('[data-open-meter]').forEach(btn =>
        btn.addEventListener('click', () => openMeter(state.parsed.meters.findIndex(m => m.r === +btn.dataset.openMeter))));
    });
  }
  mapState.fitted = false;
  setTimeout(() => {
    mapState.map.invalidateSize();
    const saved = focusMeter && locationFor(focusMeter);
    const loc = saved || (focusMeter && approxFor(focusMeter));
    drawMapMeters(!loc);
    if (loc) {
      mapState.map.setView([loc.lat, loc.lng], saved ? 18 : 17);
      mapState.fitted = true; // don't jump to the worker's own position
      mapState.markerFor.get(focusMeter.r)?.openPopup();
    } else if (focusMeter) {
      toast('This meter has no saved location yet.', 3500);
    }
  }, 0);
  startWatchingMe();
  lookUpAddresses();
}

// A shared pin takes the colour of its most urgent meter.
const PIN_URGENCY = ['warn', 'partial', 'todo', 'note', 'done'];
const STATUS_LABEL = { warn: 'Check read', partial: 'Incomplete', todo: 'Not read', note: 'Note only', done: 'Read' };

// "4"; "1–2" or "7–9" for a consecutive run; "1+3" for two; "8…12" (first…last) for more.
// Never a bare count, which would look like an item number.
function pinLabel(items) {
  if (items.length === 1) return items[0] || '•';
  const nums = items.map(Number);
  if (items.every(s => /^\d+$/.test(s)) && nums.every((n, i) => !i || n === nums[i - 1] + 1)) return `${nums[0]}–${nums.at(-1)}`;
  if (!items.every(Boolean)) return `×${items.length}`;
  return items.length === 2 ? `${items[0]}+${items[1]}` : `${items[0]}…${items.at(-1)}`;
}

// ══════════════════════════════════════════════════════════════
//  Approximate locations — a meter with no saved GPS location still gets a pin, so the
//  worker can see there is a read waiting there. The spot comes from the address: between
//  the nearest saved meters on the same street on either side (the same side of the street
//  when there are some), or else from OpenStreetMap's address search, which is sent only the
//  street number, street and city. Estimates stay on this tablet: they are never saved as
//  meter locations, and opening the nearest meter automatically ignores them.
// ══════════════════════════════════════════════════════════════
const ADDR_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';
const ADDR_SEARCH_GAP_MS = 1100;          // OpenStreetMap allows one search a second
const ADDR_RETRY_MS = 30 * 86400000;      // an address that wasn't found is tried again after 30 days
const ADDR_FAR_M = 40000;                 // a search result this far from the route's other meters is wrong
const ADDR_SPAN_M = 1000;                 // don't estimate between saved meters farther apart than this
const ADDR_NEAR_NUMBERS = 20;             // last resort: the closest known address this many numbers away
const approx = { cache: null, queue: [], running: false, stopped: false };

const houseNo = m => { const d = String(m.streetNo || '').match(/\d+/); return d ? +d[0] : null; };
const streetKey = m => norm(`${m.street || ''} ${m.city || ''}`);
const addrSearchKey = m => norm(`${m.streetNo || ''} ${m.street || ''}, ${m.city || ''}`);

async function loadAddrCache() {
  if (approx.cache) return approx.cache;
  try { approx.cache = (await kv.get('addrCache')) || {}; } catch { approx.cache = {}; }
  return approx.cache;
}

// Saved meter locations by street, for estimating the addresses between them.
function locatedByStreet() {
  const byStreet = new Map();
  for (const m of state.parsed.meters) {
    const loc = locationFor(m), n = houseNo(m);
    if (!loc || n == null || !m.street) continue;
    const k = streetKey(m);
    if (!byStreet.has(k)) byStreet.set(k, []);
    byStreet.get(k).push({ n, lat: loc.lat, lng: loc.lng });
  }
  return byStreet;
}

function fromNeighbours(m, byStreet) {
  const n = houseNo(m);
  const list = n == null ? null : byStreet.get(streetKey(m));
  if (!list?.length) return null;
  const same = list.find(x => x.n === n);
  if (same) return { lat: same.lat, lng: same.lng, how: 'street' };
  const around = arr => {
    const lo = arr.filter(x => x.n < n).sort((a, b) => b.n - a.n)[0];
    const hi = arr.filter(x => x.n > n).sort((a, b) => a.n - b.n)[0];
    return lo && hi ? [lo, hi] : null;
  };
  const pair = around(list.filter(x => x.n % 2 === n % 2)) || around(list);
  if (!pair) return null;
  const [lo, hi] = pair;
  if (distanceM(lo, hi) > ADDR_SPAN_M) return null; // too far apart to guess in between
  const f = (n - lo.n) / (hi.n - lo.n);
  return { lat: lo.lat + f * (hi.lat - lo.lat), lng: lo.lng + f * (hi.lng - lo.lng), how: 'street' };
}

function approxFor(m, byStreet = locatedByStreet()) {
  const near = fromNeighbours(m, byStreet);
  if (near) return near;
  const hit = approx.cache?.[addrSearchKey(m)];
  if (hit && hit.lat != null && hit.house) return { lat: hit.lat, lng: hit.lng, how: 'search' };
  return nearestOnStreet(m, byStreet) || (hit && hit.lat != null ? { lat: hit.lat, lng: hit.lng, how: 'road' } : null);
}

// The closest known address on the same street (a saved meter, or a house the search found),
// for a house number neither the search nor the meters around it can place.
function nearestOnStreet(m, byStreet) {
  const n = houseNo(m);
  if (n == null) return null;
  const sk = streetKey(m);
  const known = [...(byStreet.get(sk) || []),
    ...Object.values(approx.cache || {}).filter(v => v.house && v.street === sk && v.n != null)];
  const best = known.filter(x => Math.abs(x.n - n) <= ADDR_NEAR_NUMBERS)
    .sort((a, b) => Math.abs(a.n - n) - Math.abs(b.n - n))[0];
  return best ? { lat: best.lat, lng: best.lng, how: 'near', near: best.n } : null;
}

// Middle of the route's saved locations: a search answer far from it is a different street.
function routeCentre() {
  const pts = state.parsed.meters.map(locationFor).filter(Boolean);
  if (!pts.length) return null;
  const mid = arr => arr.sort((a, b) => a - b)[arr.length >> 1];
  return { lat: mid(pts.map(p => p.lat)), lng: mid(pts.map(p => p.lng)) };
}

// Queue the open route's addresses that still have no spot, then look them up one a second.
async function lookUpAddresses() {
  if (!state.parsed || approx.stopped) return;
  const cache = await loadAddrCache();
  const byStreet = locatedByStreet();
  const now = Date.now();
  const queued = new Map();
  for (const m of state.parsed.meters) {
    if (locationFor(m) || !m.street || houseNo(m) == null || fromNeighbours(m, byStreet)) continue;
    const k = addrSearchKey(m), c = cache[k];
    if (c && (c.lat != null || now - c.t < ADDR_RETRY_MS)) continue;
    if (!queued.has(k)) queued.set(k, m);
  }
  approx.queue = [...queued.entries()];
  if (approx.queue.length && !approx.running) runAddrQueue();
}

async function runAddrQueue() {
  approx.running = true;
  try {
    while (approx.queue.length && navigator.onLine && !approx.stopped) {
      const [k, m] = approx.queue.shift();
      const q = [`${m.streetNo} ${m.street}`, m.city, 'Ontario'].filter(Boolean).join(', ');
      let res;
      try {
        res = await fetch(`${ADDR_SEARCH_URL}?format=jsonv2&limit=1&addressdetails=1&countrycodes=ca&q=${encodeURIComponent(q)}`,
          { headers: { 'Accept-Language': 'en' } });
      } catch { break; } // no connection: try again next time the route or map is opened
      if (res.status === 429 || res.status === 403) { approx.stopped = true; break; } // asked to slow down: stop for today
      if (res.ok) {
        const hit = (await res.json().catch(() => []))[0];
        const ll = hit && { lat: +hit.lat, lng: +hit.lon };
        const centre = routeCentre();
        const house = !!hit?.address?.house_number;
        const usable = ll && Number.isFinite(ll.lat) && (house || hit.addresstype === 'road')
          && (!centre || distanceM(centre, ll) < ADDR_FAR_M);
        approx.cache[k] = usable ? { ...ll, house, street: streetKey(m), n: houseNo(m), t: Date.now() } : { t: Date.now() };
        try { await kv.set('addrCache', approx.cache); } catch { /* kept for this session only */ }
        if (usable && $('#view-map').classList.contains('active')) drawMapMeters(false);
      }
      await new Promise(r => setTimeout(r, ADDR_SEARCH_GAP_MS));
    }
  } finally {
    approx.running = false;
  }
}

function drawMapMeters(fit) {
  if (!mapState.map) return;
  mapState.meters.clearLayers();
  mapState.markerFor.clear();
  // One pin per address: meters in the same room would otherwise stack and hide each other.
  // Meters with no saved location are placed from their address (outlined pins).
  const byStreet = locatedByStreet();
  const est = new Map();
  for (const m of state.parsed.meters) if (!locationFor(m)) { const a = approxFor(m, byStreet); if (a) est.set(m.r, a); }
  const groups = new Map();
  for (const m of state.parsed.meters) {
    if (!locationFor(m) && !est.has(m.r)) continue;
    const key = addressKey(m);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m); // already in route order
  }
  const points = [];
  let located = 0, placed = 0;
  for (const meters of groups.values()) {
    const real = meters.find(locationFor);
    const isApprox = !real;
    for (const m of meters) { if (locationFor(m)) located++; else placed++; }
    const statuses = meters.map(m => meterWarnings(m).length ? 'warn' : meterStatus(m));
    const status = PIN_URGENCY.find(s => statuses.includes(s));
    const text = pinLabel(meters.map(m => m.item));
    const w = Math.max(32, 14 + text.length * 8);
    const icon = L.divIcon({
      className: '',
      html: `<div class="pin pin-${status}${isApprox ? ' pin-approx' : ''}" style="width:${w}px">${esc(text)}</div>`,
      iconSize: [w, 32],
      iconAnchor: [w / 2, 16],
    });
    const loc = real ? locationFor(real) : est.get(meters[0].r);
    const note = isApprox
      ? `<div class="pop-approx">Approximate spot, from the address${loc.how === 'street' ? ' and the saved meters near it on this street'
        : loc.how === 'near' ? ` (next to number ${loc.near}; this house number was not found)`
        : loc.how === 'road' ? ' (street only, the house number was not found)' : ''}. No GPS location saved yet.</div>` : '';
    const head = meters.length > 1
      ? `<strong>${esc(addressOf(meters[0]))}</strong> · ${meters.length} meters`
      : `<strong>Item ${esc(meters[0].item)} · ${esc(addressOf(meters[0]))}</strong>`;
    const rows = meters.map((m, i) => `
      <div class="pop-meter">
        ${meters.length > 1 ? `<strong>Item ${esc(m.item)}</strong> · ` : ''}Meter ${esc(m.meter)} · ${STATUS_LABEL[statuses[i]]}
        ${m.name ? `<br>Customer: ${esc(m.name)}` : ''}
        ${m.location ? `<br>Meter location: ${esc(m.location)}` : ''}
        ${m.instructions ? `<br><em>${esc(m.instructions)}</em>` : ''}
        <br><button type="button" class="btn btn-primary small" data-open-meter="${m.r}">Open meter</button>
      </div>`).join('');
    const marker = L.marker([loc.lat, loc.lng], { icon })
      .bindPopup(`<div class="pop">${head}${note}${rows}</div>`)
      .addTo(mapState.meters);
    for (const m of meters) mapState.markerFor.set(m.r, marker);
    points.push([loc.lat, loc.lng]);
  }
  const missing = state.parsed.meters.length - located - placed;
  $('#map-summary').textContent = [`${located} of ${state.parsed.meters.length} meters located`,
    placed ? `${placed} placed from address` : '', missing ? `${missing} not on map` : ''].filter(Boolean).join(' · ');
  if (fit && points.length) {
    mapState.map.fitBounds(points, { padding: [40, 40], maxZoom: 18 });
    mapState.fitted = true;
  }
}

function startWatchingMe() {
  if (!navigator.geolocation || mapState.watchId != null) return;
  mapState.watchId = navigator.geolocation.watchPosition(pos => {
    const ll = [pos.coords.latitude, pos.coords.longitude];
    mapState.myPos = ll;
    mapState.me.clearLayers();
    L.circle(ll, { radius: pos.coords.accuracy, color: '#2b7de9', weight: 1, fillOpacity: 0.12 }).addTo(mapState.me);
    L.circleMarker(ll, { radius: 8, color: '#ffffff', weight: 3, fillColor: '#2b7de9', fillOpacity: 1 }).addTo(mapState.me);
    if (!mapState.fitted) { mapState.map.setView(ll, 16); mapState.fitted = true; }
  }, () => {}, { enableHighAccuracy: true, maximumAge: 5000 });
}
function stopWatchingMe() {
  if (mapState.watchId != null) navigator.geolocation.clearWatch(mapState.watchId);
  mapState.watchId = null;
}

// ══════════════════════════════════════════════════════════════
//  Nearby meters — while the route list or a read screen is showing, check
//  GPS every 15 s and open a meter automatically when it is clearly the one
//  you're standing at. The route list also shows the closest unread meters.
// ══════════════════════════════════════════════════════════════
const NEARBY_EVERY_MS = 15000;
const NEARBY_LIST_M = 100;      // list unread meters within this distance
const NEARBY_MAX_ACC_M = 50;    // ignore GPS fixes rougher than this
const AUTO_OPEN_M = 15;         // auto-open the nearest unread meter within this distance…
const AUTO_OPEN_MARGIN_M = 20;  // …unless another address's unread meter is less than this much farther
const AUTO_OPEN_ACC_M = 20;     // …and both fixes are at least this good
const AUTO_OPEN_IDLE_MS = 5000; // read screen: wait this long after the last tap or keystroke
const nearby = { timer: null, busy: false, opened: new Set(), lastTouch: 0, idleTimer: null };

function distanceM(a, b) {
  const rad = Math.PI / 180, R = 6371000;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// 'route' or 'meter' when one of the screens that uses nearby meters is in front, else null.
const nearbyScreen = () => document.hidden ? null
  : ['route', 'meter'].find(v => $(`#view-${v}`).classList.contains('active')) || null;

// On a read screen, only move on once this meter is dealt with (a read or a note)
// and the worker has stopped typing and tapping for a few seconds.
function readScreenReady() {
  const m = state.parsed?.meters[state.pos];
  if (!m || !['done', 'note'].includes(meterStatus(m))) return false; // counts as read, or a note only
  if (lowUnconfirmed(m).length) return false; // a lower read still to be re-entered
  const f = document.activeElement;
  if (f?.closest('#view-meter') && /^(INPUT|TEXTAREA|SELECT)$/.test(f.tagName)) return false;
  return Date.now() - nearby.lastTouch >= AUTO_OPEN_IDLE_MS;
}

function startNearby() {
  if (!navigator.geolocation) return;
  checkNearby();
  if (!nearby.timer) nearby.timer = setInterval(checkNearby, NEARBY_EVERY_MS);
}
function stopNearby() {
  clearInterval(nearby.timer);
  nearby.timer = null;
}

async function checkNearby() {
  const screen = nearbyScreen();
  if (nearby.busy || !screen || !state.parsed) return;
  // The read screen has no nearby list, so it only needs GPS when it might auto-open.
  if (screen === 'meter' && !(prefs.get('autoOpenNearest', true) && readScreenReady())) return;
  // No meter on this route has a location yet: nothing to compare against.
  if (!state.parsed.meters.some(locationFor)) { renderNearby(null, []); return; }
  nearby.busy = true;
  try {
    const me = await latestPosition();
    if (nearbyScreen() !== screen) return; // moved on while waiting for GPS
    if (screen === 'meter' && !readScreenReady()) return;
    const unread = state.parsed.meters
      .map((m, i) => ({ m, i, loc: locationFor(m) }))
      .filter(x => x.loc && meterStatus(x.m) === 'todo')
      .map(x => ({ ...x, d: distanceM(me, x.loc) }))
      .sort((a, b) => a.d - b.d);
    renderNearby(me, unread);
    await maybeAutoOpen(me, unread, screen);
  } catch {
    renderNearby(null, []);
  } finally {
    nearby.busy = false;
  }
}

function renderNearby(me, unread) {
  const box = $('#route-nearby');
  if (!me || me.acc > NEARBY_MAX_ACC_M) { box.hidden = true; return; }
  // Two on a phone, so the pinned area leaves room for the list.
  const close = unread.filter(x => x.d <= NEARBY_LIST_M).slice(0, matchMedia(PHONE).matches ? 2 : 3);
  const auto = prefs.get('autoOpenNearest', true) ? 'auto-open on' : 'auto-open off';
  box.hidden = false;
  box.innerHTML = `
    <div class="nearby-head">${icon('pin')}<strong>Nearby</strong><span>· GPS ±${Math.round(me.acc)} m · ${auto}</span></div>
    ${close.length ? close.map((x, n) => `
      <button type="button" class="nearby-btn${n === 0 ? ' first' : ''}" data-pos="${x.i}">
        <span class="item-no">${esc(x.m.item || '–')}</span>
        <span class="nearby-main">
          <span class="strong">${esc(addressOf(x.m) || '(no address)')}</span>
          <span class="muted small mono">${esc(x.m.meter)}</span>
        </span>
        <span class="nearby-dist">${Math.round(x.d)} m</span>
      </button>`).join('')
    : `<span class="muted small">No unread meters within ${NEARBY_LIST_M} m.</span>`}`;
}

async function maybeAutoOpen(me, unread, screen) {
  if (!prefs.get('autoOpenNearest', true) || me.acc > AUTO_OPEN_ACC_M) return;
  // Don't pull the list out from under someone who is searching or has a dialog open.
  if (document.activeElement === $('#search') || document.querySelector('dialog[open]')) return;
  const first = unread[0];
  if (!first || first.d > AUTO_OPEN_M || (first.loc.acc ?? 0) > AUTO_OPEN_ACC_M) return;
  // Several unread meters about as close: fine if they all share one address (open the first in
  // route order); if any is at a different address, let the worker pick from the strip.
  const addr = addressKey(first.m);
  const close = unread.filter(x => x.d <= first.d + AUTO_OPEN_MARGIN_M);
  if (close.some(x => addressKey(x.m) !== addr)) return;
  const pick = close.reduce((a, b) => (b.i < a.i ? b : a));
  const key = `${state.route.id}:${pick.m.r}`;
  if (nearby.opened.has(key)) return; // only once per meter, so "‹ Routes" doesn't bounce straight back
  nearby.opened.add(key);
  if (screen === 'meter') await saveNow();
  openMeter(pick.i);
  toast(close.length > 1
    ? `Opened the first of ${close.length} unread meters at this address`
    : `Opened the nearest meter (${Math.round(pick.d)} m away)`, 3500);
}
const addressKey = m => norm(`${addressOf(m)} ${m.city || ''}`);

// ══════════════════════════════════════════════════════════════
//  Export
// ══════════════════════════════════════════════════════════════
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MIME_XLS = 'application/vnd.ms-excel';

// The six values to write for one meter: { kind: 'read'|'date'|'text', value } or null.
function valuesToWrite(entry) {
  const initials = entry.by || prefs.get('initials', '');
  const anything = hasRead(entry) || entry.comment;
  return [
    entry.c ? { kind: 'read', value: entry.c } : null,
    entry.u ? { kind: 'read', value: entry.u } : null,
    entry.m ? { kind: 'read', value: entry.m } : null,
    anything ? { kind: 'date', value: isoToSerial(entry.date || todayISO()) } : null,
    anything && initials ? { kind: 'text', value: initials } : null,
    entry.comment ? { kind: 'text', value: entry.comment } : null,
  ];
}

// "Route 12 - input.xlsx" → "Completed - Route 12.xlsx": the word goes first so finished files stand out.
function completedName(name) {
  const dot = name.lastIndexOf('.');
  const base = name.slice(0, dot), ext = name.slice(dot);
  const core = base.replace(/[\s_-]*(input|completed)/i, '').replace(/^[\s_-]+/, '').trim() || base;
  return `Completed - ${core}${ext}`;
}

async function firstSheetPath(zip) {
  const parser = new DOMParser();
  const wbDoc = parser.parseFromString(await zip.file('xl/workbook.xml').async('string'), 'application/xml');
  const sheet = wbDoc.getElementsByTagName('sheet')[0];
  const rid = sheet.getAttributeNS(REL_NS, 'id') || sheet.getAttribute('r:id');
  const relDoc = parser.parseFromString(await zip.file('xl/_rels/workbook.xml.rels').async('string'), 'application/xml');
  const rel = Array.from(relDoc.getElementsByTagName('Relationship')).find(x => x.getAttribute('Id') === rid);
  const target = rel.getAttribute('Target');
  return target.startsWith('/') ? target.slice(1) : `xl/${target}`;
}

// .xlsx: edit only the target cells inside the sheet XML; every other part of
// the package (external links, formulas, styles, calcChain) is left untouched.
async function exportXlsx() {
  const { parsed, route } = state;
  const zip = await JSZip.loadAsync(state.bytes);
  const sheetPath = await firstSheetPath(zip);
  const xml = await zip.file(sheetPath).async('string');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Could not read the sheet inside this file.');

  const NS = doc.documentElement.namespaceURI;
  const sheetData = doc.getElementsByTagNameNS(NS, 'sheetData')[0];
  const rows = new Map();
  for (const row of sheetData.getElementsByTagNameNS(NS, 'row')) rows.set(+row.getAttribute('r'), row);

  const target = parsed.groups[route.target];
  const prevGroup = parsed.groups[route.target - 1];
  const colOf = ref => XLSX.utils.decode_cell(ref).c;

  const getRow = rowNum => {
    let row = rows.get(rowNum);
    if (row) return row;
    row = doc.createElementNS(NS, 'row');
    row.setAttribute('r', rowNum);
    const after = Array.from(rows.keys()).sort((a, b) => a - b).find(n => n > rowNum);
    sheetData.insertBefore(row, after ? rows.get(after) : null);
    rows.set(rowNum, row);
    return row;
  };
  const findCell = (row, col) => {
    for (const c of row.getElementsByTagNameNS(NS, 'c')) if (colOf(c.getAttribute('r')) === col) return c;
    return null;
  };
  const getCell = (row, r, col) => {
    const existing = findCell(row, col);
    if (existing) return existing;
    const cell = doc.createElementNS(NS, 'c');
    cell.setAttribute('r', XLSX.utils.encode_cell({ r, c: col }));
    const after = Array.from(row.getElementsByTagNameNS(NS, 'c')).find(c => colOf(c.getAttribute('r')) > col);
    row.insertBefore(cell, after || null);
    return cell;
  };
  const isStringCell = c => c && ['s', 'str', 'inlineStr'].includes(c.getAttribute('t'));

  let written = 0;
  for (const m of parsed.meters) {
    const entry = route.entries[m.r];
    if (!entry) continue;
    const vals = valuesToWrite(entry);
    const row = getRow(m.r + 1);
    vals.forEach((val, k) => {
      if (!val) return;
      const col = target.col + k;
      const model = prevGroup ? findCell(row, prevGroup.col + k) : null;
      const cell = getCell(row, m.r, col);
      if (!cell.getAttribute('s') && model?.getAttribute('s')) cell.setAttribute('s', model.getAttribute('s'));
      while (cell.firstChild) cell.removeChild(cell.firstChild);
      cell.removeAttribute('t');

      const asText = val.kind === 'text'
        || (val.kind === 'read' && (isStringCell(model) || /^0\d/.test(val.value) || !isNumber(val.value)));
      if (asText) {
        cell.setAttribute('t', 'inlineStr');
        const is = doc.createElementNS(NS, 'is');
        const t = doc.createElementNS(NS, 't');
        t.setAttributeNS(XML_NS, 'xml:space', 'preserve');
        t.textContent = String(val.value);
        is.appendChild(t);
        cell.appendChild(is);
      } else {
        const v = doc.createElementNS(NS, 'v');
        v.textContent = String(val.kind === 'read' ? parseFloat(val.value) : val.value);
        cell.appendChild(v);
      }
    });
    written++;
  }

  let out = new XMLSerializer().serializeToString(doc);
  if (!out.startsWith('<?xml')) out = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' + out;
  zip.file(sheetPath, out, { createFolders: false });
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', mimeType: MIME_XLSX });
  return { blob, written };
}

// .xls: legacy binary can't be patched in place, so rewrite it with SheetJS.
function exportXls() {
  const { parsed, route } = state;
  const wb = XLSX.read(state.bytes, { type: 'array', cellStyles: true, cellFormula: true, cellNF: true, cellDates: false });
  const ws = wb.Sheets[parsed.sheetName];
  const target = parsed.groups[route.target];
  const prevGroup = parsed.groups[route.target - 1];
  const range = XLSX.utils.decode_range(ws['!ref']);

  let written = 0;
  for (const m of parsed.meters) {
    const entry = route.entries[m.r];
    if (!entry) continue;
    valuesToWrite(entry).forEach((val, k) => {
      if (!val) return;
      const col = target.col + k;
      const addr = XLSX.utils.encode_cell({ r: m.r, c: col });
      const model = prevGroup ? ws[XLSX.utils.encode_cell({ r: m.r, c: prevGroup.col + k })] : null;
      const asText = val.kind === 'text'
        || (val.kind === 'read' && (model?.t === 's' || /^0\d/.test(val.value) || !isNumber(val.value)));
      const cell = asText
        ? { t: 's', v: String(val.value) }
        : { t: 'n', v: val.kind === 'read' ? parseFloat(val.value) : val.value };
      if (val.kind === 'date') cell.z = (model?.z && model.z !== 'General') ? model.z : 'm/d/yyyy';
      if (model?.s) cell.s = model.s;
      ws[addr] = cell;
      range.e.c = Math.max(range.e.c, col);
      range.e.r = Math.max(range.e.r, m.r);
    });
    written++;
  }
  ws['!ref'] = XLSX.utils.encode_range(range);
  const out = XLSX.write(wb, { bookType: 'xls', type: 'array', cellStyles: true });
  return { blob: new Blob([out], { type: MIME_XLS }), written };
}

function openExport() {
  const { parsed } = state;
  const meters = parsed.meters;
  const done = meters.filter(m => meterStatus(m) === 'done');
  const notes = meters.filter(m => meterStatus(m) === 'note');
  const todo = meters.filter(m => meterStatus(m) === 'todo');
  const partial = meters.filter(m => meterStatus(m) === 'partial');
  const flagged = meters.filter(m => meterWarnings(m).length);
  const target = parsed.groups[state.route.target];
  state.exportCounts = { done: done.length, partial: partial.length, notes: notes.length, todo: todo.length, flagged: flagged.length, columns: target.letters };

  $('#export-summary').innerHTML = `
    <div class="summary-grid">
      <div class="tile-done"><span class="big-num">${done.length}</span>Read</div>
      <div class="tile-partial"><span class="big-num">${partial.length}</span>Incomplete</div>
      <div class="tile-note"><span class="big-num">${notes.length}</span>Note only</div>
      <div class="tile-todo"><span class="big-num">${todo.length}</span>Not read</div>
      <div class="tile-warn"><span class="big-num">${flagged.length}</span>To check</div>
    </div>`;

  // Meters that need a look before sending: tap one to go to it.
  const issue = (m, chip, why = '') => `
    <li><button type="button" class="issue-btn" data-jump="${m.r}">
      ${chip}<span class="issue-text">Item ${esc(m.item)} · ${esc(addressOf(m))}${why ? ` — ${esc(why)}` : ''}</span>${icon('chevron')}
    </button></li>`;
  const issues = [
    ...flagged.map(m => issue(m, '<span class="chip chip-warn">Check</span>', meterWarnings(m)[0])),
    ...partial.map(m => issue(m, '<span class="chip chip-partial">Incomplete</span>', `needs ${readMissing(m).join(', ')}`)),
    ...todo.map(m => issue(m, '<span class="chip chip-todo">Not read</span>')),
  ];
  $('#export-issues').innerHTML = issues.length ? `<ul class="issue-list">${issues.join('')}</ul>` : '';

  state.exportFile = null;
  state.exportPhotos = [];
  $('#export-status').textContent = '';
  $('#btn-build').hidden = false;
  $('#export-send').hidden = true;
  $('#export-geo').hidden = true;
  $('#btn-download').hidden = true;
  $('#export-dialog').showModal();
}

async function buildExport() {
  const status = $('#export-status');
  const btn = $('#btn-build');
  btn.disabled = true;
  status.textContent = 'Creating file…';
  try {
    await saveNow();
    const { blob, written } = state.route.type === 'xls' ? exportXls() : await exportXlsx();
    const name = completedName(state.route.name);
    state.exportFile = new File([blob], name, { type: blob.type });
    state.exportPhotos = await routePhotoFiles();
    const nPhotos = state.exportPhotos.length;
    status.innerHTML = `
      <div class="file-card">
        <span class="file-icon">${icon('sheet')}</span>
        <span class="file-main">
          <span class="strong small ellipsis">${esc(name)}</span>
          <span class="muted small">${written} meters written · columns ${esc(state.exportCounts.columns)}${nPhotos ? ` · ${nPhotos} photo${nPhotos === 1 ? '' : 's'}` : ''}</span>
        </span>
      </div>`;
    btn.hidden = true;
    const canShare = NATIVE || !!(navigator.canShare && navigator.canShare({ files: [state.exportFile] }));
    $('#btn-share').hidden = !canShare;
    $('#email-pick').textContent = canShare ? 'Or open a new email in:' : 'Open a new email in:';
    $('#export-send').hidden = false;
    $('#btn-download').hidden = false;
    syncLocationsForExport();
  } catch (err) {
    console.error(err);
    status.textContent = 'Could not create the file: ' + err.message;
  } finally {
    btn.disabled = false;
  }
}

// Push any meter locations still waiting on this device when the work is sent,
// and say in the dialog how that went (toasts sit behind an open dialog).
async function syncLocationsForExport() {
  const el = $('#export-geo');
  const line = text => { el.innerHTML = `${icon('pin')}<span>${esc(text)}</span>`; };
  const waiting = () => Object.keys(geo.pending).length;
  const plural = n => `${n} meter location${n === 1 ? '' : 's'}`;
  el.hidden = false;
  if (!geoConfigured()) {
    line(waiting() ? `${plural(waiting())} saved on this device only — location sync isn't set up.` : '');
    el.hidden = !waiting();
    return;
  }
  if (!navigator.onLine) {
    line(waiting() ? `No connection — ${plural(waiting())} will upload when there is one.` : 'Meter locations are up to date.');
    return;
  }
  line('Uploading meter locations…');
  while (geo.syncing) await new Promise(r => setTimeout(r, 300)); // let a sync already under way finish
  const before = waiting();
  await syncGeo();
  const left = waiting();
  line(geo.lastError
    ? `Meter locations not uploaded (${geo.lastError}). ${left ? `${plural(left)} will retry automatically.` : ''}`
    : left ? `${plural(left)} still waiting to upload.`
      : before ? `${plural(before)} uploaded.` : 'Meter locations are up to date.');
}

function emailSubject() {
  const base = state.exportFile.name.replace(/\.[^.]+$/, '');
  return `Meter Reads — ${base} — ${new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;
}

// The daily report, laid out like the OUTS app's: a plain-text block for the email body
// and the attached report file. Lists are cut at maxList in the body to keep mail links short.
function buildReportText(maxList = Infinity) {
  const meters = state.parsed.meters;
  const done = meters.filter(m => meterStatus(m) === 'done');
  const notes = meters.filter(m => meterStatus(m) === 'note');
  const todo = meters.filter(m => meterStatus(m) === 'todo');
  const partial = meters.filter(m => meterStatus(m) === 'partial');
  const flagged = meters.filter(m => meterWarnings(m).length);
  const name = state.route.name.replace(/\.[^.]+$/, '').replace(/\s*input\s*$/i, '');
  const pick = re => (name.match(re) || [])[1] || '';
  const cycle = pick(/cycle\s*(\d+)/i), area = pick(/area\s*(\d+)/i), grid = pick(/grid\s*(\d+)/i);
  const month = pick(/\b((?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4})\b/i);
  const sep = '  ' + '─'.repeat(40);
  const row = (label, n) => `  ${label.padEnd(14)} ${String(n).padStart(5)}`;
  const list = (title, ms, why) => {
    if (!ms.length) return [];
    const shown = ms.slice(0, maxList).map(m => `  Item ${m.item || '–'} · ${addressOf(m)} · Meter ${m.meter}${why ? ` — ${why(m)}` : ''}`);
    const more = ms.length > maxList ? [`  … and ${ms.length - maxList} more (see the attached report)`] : [];
    return ['', `${title} (${ms.length})`, ...shown, ...more];
  };
  return [
    'METER READER DAILY REPORT',
    'M.E.T. Utilities Management Ltd.',
    'LVB Monthly Reads',
    '',
    `Route:        ${name}`,
    ...(cycle ? [`Cycle:        ${cycle}`] : []),
    ...(area || grid ? [`Area / Grid:  ${area || '—'} / ${grid || '—'}`] : []),
    ...(month ? [`Month:        ${month}`] : []),
    `Report Date:  ${todayISO()}`,
    `Columns:      ${state.parsed.groups[state.route.target].letters}`,
    `Total Issued: ${meters.length}`,
    `Total Read:   ${done.length}`,
    '',
    '  Status         Meters',
    sep,
    row('Read', done.length),
    row('Incomplete', partial.length),
    row('Note only', notes.length),
    row('Not read', todo.length),
    row('To check', flagged.length),
    sep,
    row('Total issued', meters.length),
    ...list('Not read', todo),
    ...list('Incomplete', partial, m => `needs ${readMissing(m).join(', ')}`),
    ...list('Notes', notes, m => entryFor(m).comment),
    ...list('To check', flagged, m => meterWarnings(m).join('; ') + photoNote(m)),
    '',
    `Meter Reader: ${prefs.get('initials', '') || '—'}`,
    'Signed:       ______________________________',
  ].join('\r\n');
}

function photoNote(m) {
  const p = entryFor(m)?.photo;
  return p?.taken ? ' (photo attached)' : p ? ' (photo skipped)' : '';
}

function reportFile() {
  const base = state.route.name.replace(/\.[^.]+$/, '').replace(/\s*input\s*$/i, '')
    .replace(/\s*-\s*/g, '-').replace(/\s+/g, '_');
  return new File([buildReportText()], `report_${base}_${todayISO()}.txt`, { type: 'text/plain' });
}

// The email text is the top of the report only, down to "Total issued": the lists of meters and the
// signature line are in the attached report. Web mail can't attach files, so it says to attach them.
function emailBody(attached) {
  const lines = buildReportText().split('\r\n');
  const summary = lines.slice(0, lines.findIndex(l => l.trim().startsWith('Total issued')) + 1).join('\r\n');
  return attached ? summary
    : `${summary}\r\n\r\n(Attach the completed spreadsheet${photosLine()} and the report from your Downloads.)`;
}
function photosLine() {
  const n = state.exportPhotos?.length || 0;
  return n ? `, ${n} photo${n === 1 ? '' : 's'} of readings to check,` : '';
}

async function shareExport() {
  // share() needs a fresh tap, which is why the file is built first.
  // On iPad, picking Mail or Outlook opens a new email with both files already attached.
  try {
    const files = [state.exportFile, reportFile(), ...(state.exportPhotos || [])];
    const shared = NATIVE
      ? nativeEmail(files, { subject: emailSubject(), body: emailBody(true) })
      : navigator.share({ files, title: emailSubject(), text: emailBody(true) });
    syncLocationsForExport(); // after share() has used the tap
    await shared;
    await offerDeleteAfterEmail();
  } catch (err) {
    if (err.name !== 'AbortError' && !/cancel/i.test(err.message || '')) {
      toast(NATIVE ? 'Sharing failed — use Download only, then attach the file from Documents / LVB.' : 'Sharing failed — use one of the email buttons instead.', 5000);
    }
  }
}

// Once the email has gone, the finished route can come off the tablet. It goes to "Recover deleted
// routes" like any deleted route, and readings or locations still waiting to upload go anyway.
const whenVisible = () => new Promise(resolve => {
  if (!document.hidden) { resolve(); return; }
  const go = () => { if (!document.hidden) { document.removeEventListener('visibilitychange', go); resolve(); } };
  document.addEventListener('visibilitychange', go);
});

async function offerDeleteAfterEmail() {
  const route = state.route;
  if (!route) return;
  await whenVisible(); // back from the mail app
  const yes = await appConfirm(`Was the email sent?\n\nIf so, delete "${route.name}" from this tablet now? You can recover it from "Recover deleted routes" for ${TRASH_DAYS} days.`,
    { title: 'MET LVB says', ok: 'Delete route', cancel: 'Keep it' });
  if (!yes || state.route?.id !== route.id) return;
  await saveNow();
  if ($('#export-dialog').open) $('#export-dialog').close();
  await deleteRoute(route.id);
  show('home');
  toast(`Deleted. Recover it within ${TRASH_DAYS} days from "Recover deleted routes".`, 4000);
}

// Web mail can't take an attachment from a link, so download the file first, then open a compose window.
function emailExport(provider) {
  downloadExport();
  downloadFile(reportFile());
  syncLocationsForExport();
  const to = encodeURIComponent(emailList('emailTo').join(','));
  const cc = encodeURIComponent(emailList('emailCc').join(','));
  const su = encodeURIComponent(emailSubject());
  const body = encodeURIComponent(emailBody(false));
  const urls = {
    gmail: `https://mail.google.com/mail/?view=cm&to=${to}&cc=${cc}&su=${su}&body=${body}`,
    outlook: `https://outlook.live.com/mail/deeplink/compose?to=${to}&cc=${cc}&subject=${su}&body=${body}`,
    yahoo: `https://compose.mail.yahoo.com/?to=${to}&cc=${cc}&subject=${su}&body=${body}`,
  };
  setTimeout(() => {
    if (urls[provider]) window.open(urls[provider], '_blank');
    else location.href = `mailto:${to}?${cc ? `cc=${cc}&` : ''}subject=${su}&body=${body}`;
  }, 400);
}

function downloadExport() {
  downloadFile(state.exportFile);
  (state.exportPhotos || []).forEach((f, i) => setTimeout(() => downloadFile(f), 300 * (i + 1)));
}

// ── Android app: files go through the tablet's own storage and share sheet ──
// A web view can't download a file or share one, so the app's Filesystem and Share plugins do it.
const NATIVE_FOLDER = 'LVB'; // inside the tablet's Documents
const APK_URL = 'https://github.com/metroutes-blip/meter-read-entry/releases/latest/download/LVB.apk';
const RELEASE_API = 'https://api.github.com/repos/metroutes-blip/meter-read-entry/releases/latest';

function nativeCall(plugin, method, options) {
  const p = window.Capacitor?.Plugins?.[plugin];
  return p?.[method] ? p[method](options) : window.Capacitor.nativePromise(plugin, method, options);
}

async function nativeWrite(file, directory, path = file.name) {
  const data = bufToB64(await file.arrayBuffer());
  return (await nativeCall('Filesystem', 'writeFile', { path, data, directory, recursive: true })).uri;
}

async function nativeShare(files, { title, text } = {}) {
  const uris = [];
  for (const f of files) uris.push(await nativeWrite(f, 'CACHE'));
  await nativeCall('Share', 'share', { title, text, files: uris, dialogTitle: title });
}

// A new email in the tablet's mail app with To, Cc, subject, body and the files already in place.
// The files are written to the app's cache first and only their paths go to LVB's own LvbEmail plugin
// (android-native/LvbEmailPlugin.java), which hands the email straight to Gmail. Sending the files
// themselves (base64) through the bridge made LVB crash once Gmail opened, and going through
// Android's app picker gave a blank email on locked tablets.
// If no mail app takes it, fall back to the share sheet (which can't fill in the addresses).
async function nativeEmail(files, { subject, body }) {
  try {
    try { await nativeCall('Filesystem', 'rmdir', { path: 'email', directory: 'CACHE', recursive: true }); } catch { /* none yet */ }
    const paths = [];
    for (const f of files) {
      const uri = await nativeWrite(f, 'CACHE', `email/${f.name}`);
      paths.push(decodeURIComponent(uri.replace(/^file:\/\//, '')));
    }
    await nativeCall('LvbEmail', 'open', { to: emailList('emailTo'), cc: emailList('emailCc'), subject, body, paths });
    await hiddenWithin(5000); // Gmail is opening: questions on return wait until LVB is back in front
  } catch (err) {
    console.warn('Could not open an email draft', err);
    await nativeShare(files, { title: subject, text: body });
  }
}

// Resolves once the page is hidden (another app came to the front), or after ms if it never is.
const hiddenWithin = ms => new Promise(resolve => {
  if (document.hidden) { resolve(); return; }
  const done = () => { clearTimeout(timer); document.removeEventListener('visibilitychange', done); resolve(); };
  const timer = setTimeout(done, ms);
  document.addEventListener('visibilitychange', done);
});

// Save into Documents / LVB; if the tablet won't allow that, offer the share sheet instead.
async function nativeSave(file) {
  try {
    await nativeWrite(file, 'DOCUMENTS', `${NATIVE_FOLDER}/${file.name}`);
    toast(`Saved to Documents / ${NATIVE_FOLDER}: ${file.name}`, 4000);
  } catch (err) {
    console.warn('Could not save to Documents', err);
    try { await nativeShare([file], { title: file.name }); }
    catch (e) { if (!/cancel/i.test(e.message || '')) toast(`Could not save ${file.name}`, 4000); }
  }
}

const newerVersion = (a, b) => {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
};

// The Android app is updated by installing a newer LVB.apk over it: say so when one is out.
async function checkNativeUpdate() {
  if (!NATIVE || !navigator.onLine) return;
  try {
    const res = await fetch(RELEASE_API, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) return;
    const latest = String((await res.json()).tag_name || '').replace(/^v/, '');
    const bar = $('#update-bar');
    bar.hidden = !(/^\d+(\.\d+)*$/.test(latest) && newerVersion(latest, APP_VERSION));
    if (!bar.hidden) {
      bar.innerHTML = `
        <span class="backup-text small">Version ${esc(latest)} is available. Your routes and reads are kept.</span>
        <a class="btn btn-primary small" href="${APK_URL}">Download update</a>`;
    }
  } catch (err) {
    console.warn('Update check failed', err);
  }
}

// The tablet's Back button: same as the on-screen back button of the screen in front.
function nativeBack() {
  if (document.querySelector('dialog[open]')) return;
  document.querySelector('.view.active .back-btn')?.click();
}

function downloadFile(file) {
  if (NATIVE) { nativeSave(file); return; }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function testGeoConnection() {
  prefs.set('geoSettings', {
    repo: $('#gh-repo').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$|\/$/g, ''),
    path: $('#gh-path').value.trim() || 'geocodes.json',
    branch: $('#gh-branch').value.trim() || 'main',
  });
  prefs.set('geoToken', $('#gh-token').value.trim());
  $('#gh-repo').value = geoSettings().repo;
  const out = $('#gh-result');
  if (!geoConfigured()) { out.textContent = 'Enter the repository and access token.'; return; }
  out.textContent = 'Checking…';
  try {
    const s = geoSettings();
    const res = await ghFetch(ghRepoUrl(s));
    if (!res.ok) throw new Error(ghError(res.status));
    const info = await res.json();
    const remote = await fetchRemoteGeo();
    const notes = [];
    if (!info.private) notes.push('⚠ This repository is PUBLIC — anyone can see the meter locations. Make it private.');
    if (info.permissions && !info.permissions.push) notes.push('⚠ This token can read but not save.');
    if (!remote.sha) notes.push(`${s.path} will be created on the first upload.`);
    // The same token also uploads the readings backup to a second repository.
    const rs = readsSettings();
    const rres = await ghFetch(ghRepoUrl(rs));
    const rinfo = rres.ok ? await rres.json() : null;
    if (!rinfo) notes.push(`⚠ Readings backup: the token has no access to ${rs.repo}. Add that repository to the token on GitHub.`);
    else if (rinfo.permissions && !rinfo.permissions.push) notes.push(`⚠ Readings backup: the token can read ${rs.repo} but not save to it.`);
    else notes.push(`Readings backup to ${rinfo.full_name} is allowed.`);
    out.textContent = `Connected to ${info.full_name} · ${Object.keys(remote.meters).length} locations on GitHub. ${notes.join(' ')}`;
    geo.lastError = '';
    reads.lastError = '';
    await syncGeo();
    await syncReads();
  } catch (err) {
    out.textContent = err.message === 'Failed to fetch' ? 'No connection to GitHub.' : err.message;
  }
}

// ══════════════════════════════════════════════════════════════
//  Wiring
// ══════════════════════════════════════════════════════════════
function init() {
  $$('.app-version').forEach(el => { el.textContent = `Version ${APP_VERSION}`; });

  // The pinned search bar sits just under the route list's top bar, whatever its height.
  const routeBar = $('#view-route .topbar');
  new ResizeObserver(() => {
    if (routeBar.offsetHeight) $('#view-route').style.setProperty('--topbar-h', `${routeBar.offsetHeight}px`);
  }).observe(routeBar);

  const initials = $('#initials');
  initials.value = prefs.get('initials', '');
  initials.addEventListener('input', () => {
    initials.value = initials.value.toUpperCase();
    prefs.set('initials', initials.value.trim());
  });

  $('#file-input').addEventListener('change', e => {
    handleFile(e.target.files[0]);
    e.target.value = '';
  });

  $('#saved-routes').addEventListener('click', async e => {
    const open = e.target.closest('[data-open]');
    const del = e.target.closest('[data-delete]');
    if (open) openRoute(open.dataset.open);
    if (del && await appConfirm(`Delete "${del.dataset.delete}" and the reads entered for it?\n\nYou can recover it from this tablet for ${TRASH_DAYS} days.`, { ok: 'Delete' })) {
      await deleteRoute(del.dataset.delete);
      renderHome();
      toast(`Deleted. Recover it within ${TRASH_DAYS} days from "Recover deleted routes".`, 4000);
    }
  });

  // Daily backup and restore
  $('#backup-bar').addEventListener('click', e => {
    const action = e.target.closest('[data-backup]')?.dataset.backup;
    if (action === 'save') downloadBackup();
    if (action === 'folder') chooseBackupFolder().then(renderBackupBar);
    if (action === 'dismiss') { backupBarDismissed = true; renderBackupBar(); }
  });
  $('#backup-input').addEventListener('change', e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) openBackup(file);
  });
  $('#backup-list').addEventListener('change', updateBackupPick);
  $('#btn-backup-all').addEventListener('click', () => {
    const boxes = $$('#backup-list input[type=checkbox]');
    const all = !boxes.every(b => b.checked);
    boxes.forEach(b => { b.checked = all; });
    updateBackupPick();
  });
  $('#btn-backup-restore').addEventListener('click', async () => {
    const picked = $$('#backup-list input:checked').map(b => +b.value);
    $('#backup-dialog').close();
    await restoreBackup(picked);
  });

  // Recover deleted routes
  $('#btn-recover').addEventListener('click', async () => {
    if (await renderRecover()) $('#recover-dialog').showModal();
  });
  $('#recover-list').addEventListener('click', async e => {
    const btn = e.target.closest('[data-restore]');
    if (!btn) return;
    btn.disabled = true;
    let message;
    try {
      message = await restoreRoute(btn.dataset.restore);
    } catch (err) {
      message = 'Could not restore: ' + err.message;
    }
    $('#recover-dialog').close();
    await renderHome();
    if (message) toast(message, 4000);
  });

  $$('[data-go]').forEach(b => b.addEventListener('click', async () => {
    if ($('#view-meter').classList.contains('active') && !(await confirmLeaveMeter())) return;
    if (b.dataset.go === 'home') await saveNow();
    show(b.dataset.go);
  }));

  // Route list
  $$('.seg-btn').forEach(b => b.addEventListener('click', () => {
    state.filter = b.dataset.filter;
    $$('.seg-btn').forEach(x => {
      x.classList.toggle('active', x === b);
      x.setAttribute('aria-pressed', String(x === b));
    });
    renderMeterList();
  }));
  $('#search').addEventListener('input', e => { state.query = e.target.value; renderMeterList(); });
  $('#meter-list').addEventListener('click', e => {
    const row = e.target.closest('[data-row]');
    if (!row) return;
    openMeter(state.parsed.meters.findIndex(m => m.r === +row.dataset.row));
  });
  // Route options: open on tablets, collapsed on phones (see the phone styles).
  // A phone turned sideways, or a resized window, crosses the breakpoint: on the wide layout
  // the Options summary is hidden, so the panel must be open or its settings can't be reached.
  const phone = matchMedia(PHONE);
  $('#route-options').open = !phone.matches;
  const openWhenWide = () => { if (!phone.matches) $('#route-options').open = true; };
  phone.addEventListener('change', openWhenWide);
  window.addEventListener('resize', openWhenWide);
  $('#target-select').addEventListener('change', async e => {
    const next = +e.target.value;
    const g = state.parsed.groups[next];
    if (g.filled > 0 && !(await appConfirm(`Columns ${g.letters} already have ${g.filled} reads. Reads you enter will overwrite those cells. Use this column anyway?`, { ok: 'Use this column' }))) {
      e.target.value = String(state.route.target);
      return;
    }
    state.route.target = next;
    rebuildContext();
    scheduleSave();
    renderRoute();
  });
  $('#btn-export').addEventListener('click', openExport);

  // Meter entry
  for (const key of READ_KEYS) {
    const input = $(`#in-${key}`);
    input.addEventListener('input', () => {
      const clean = cleanRead(input.value);
      if (clean !== input.value) { // take the comma or space out, keeping the cursor in place
        const at = cleanRead(input.value.slice(0, input.selectionStart)).length;
        input.value = clean;
        input.setSelectionRange(at, at);
      }
      updateWarnings();
      captureForm();
    });
  }
  $('#in-comment').addEventListener('input', () => { captureForm(); updateWarnings(); });
  // The comment is written in a box at the top of the screen, so the keyboard never covers it.
  const commentDialog = $('#comment-dialog'), commentEdit = $('#comment-edit');
  const openCommentEditor = () => {
    const m = state.parsed?.meters[state.pos];
    if (!m) return;
    $('#comment-meter').textContent = [`Item ${m.item || '?'}`, addressOf(m), m.meter].filter(Boolean).join(' · ');
    commentEdit.value = $('#in-comment').value;
    commentDialog.showModal();
    commentEdit.focus();
    commentEdit.setSelectionRange(commentEdit.value.length, commentEdit.value.length);
  };
  const closeCommentEditor = save => {
    if (save) {
      $('#in-comment').value = commentEdit.value.trim();
      captureForm();
      updateWarnings();
    }
    commentEdit.blur();
    commentDialog.close();
  };
  $('#in-comment').addEventListener('click', openCommentEditor);
  $('#comment-done').addEventListener('click', e => { e.preventDefault(); closeCommentEditor(true); });
  $('#comment-cancel').addEventListener('click', () => closeCommentEditor(false));
  commentDialog.addEventListener('cancel', e => { e.preventDefault(); closeCommentEditor(false); }); // Back button
  // The keyboard's "done" key on a one-line habit: Enter saves; Shift+Enter starts a new line.
  commentEdit.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); closeCommentEditor(true); } });
  // Meter # / Instrument # ticks (the info card is redrawn per meter, so listen on the card).
  $('#meter-info').addEventListener('change', e => { if (e.target.matches('.verify-row input')) { captureForm(); updateWarnings(); } });
  $('#in-date').addEventListener('change', captureForm);
  $('#btn-show-m').addEventListener('click', () => {
    $('#field-m').hidden = false;
    $('#btn-show-m').hidden = true;
    $('#in-m').focus();
  });
  // Common comments: picking one adds it to the comment box, then the list goes back to its prompt.
  const pick = $('#comment-pick');
  pick.insertAdjacentHTML('beforeend', COMMENT_CHIPS.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join(''));
  pick.addEventListener('change', async () => {
    let text = pick.value;
    pick.value = '';
    if (!text) return;
    const change = CHANGE_CHIPS[text];
    if (change) {
      const value = await ask({
        title: 'MET LVB says', message: `Enter the new ${change.what} number:`,
        input: '', maxLength: 20, placeholder: `New ${change.what} #`, ok: 'Save',
      });
      const num = (value || '').trim().toUpperCase();
      if (!num) { if (value !== null) toast(`No ${change.what} number entered — nothing added.`); return; }
      text = `${text}: new ${change.what} # ${num}`;
      const box = $(change.box);
      if (box) box.checked = false; // the number on site no longer matches the spreadsheet
    }
    const ta = $('#in-comment');
    ta.value = ta.value ? `${ta.value.replace(/[\s.;]*$/, '')}; ${text}` : text;
    captureForm();
    updateWarnings();
  });
  // ☰ menu on the reading screen.
  const menu = $('#meter-menu'), menuBtn = $('#btn-meter-menu');
  const setMenu = open => {
    menu.hidden = !open;
    menuBtn.setAttribute('aria-expanded', String(open));
    if (!open) return;
    const e = entryFor(state.parsed.meters[state.pos]);
    $('#menu-clear-read').disabled = !hasRead(e);
    $('#btn-clear').disabled = !e;
    menu.querySelector('button:not(:disabled)')?.focus();
  };
  menuBtn.addEventListener('click', () => setMenu(menu.hidden));
  document.addEventListener('pointerdown', e => { if (!menu.hidden && !e.target.closest?.('.menu-wrap')) setMenu(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !menu.hidden) { setMenu(false); menuBtn.focus(); } });

  $('#menu-map').addEventListener('click', () => {
    setMenu(false);
    saveNow();
    openMap(state.parsed.meters[state.pos]);
  });
  // The Map button beside the address: the same as View map in the menu.
  $('#meter-info').addEventListener('click', e => {
    if (e.target.closest('#btn-find')) { openFind(); return; }
    if (!e.target.closest('#btn-addr-map')) return;
    saveNow();
    openMap(state.parsed.meters[state.pos]);
  });
  $('#menu-clear-read').addEventListener('click', async () => {
    setMenu(false);
    if (!(await appConfirm('Clear the readings for this meter?\n\nThe comment and location are kept.', { ok: 'Clear reading' }))) return;
    READ_KEYS.forEach(k => { $(`#in-${k}`).value = ''; });
    captureForm();
    renderMeter();
    $('#in-c').focus();
  });
  $('#btn-clear').addEventListener('click', async () => {
    setMenu(false);
    if (!(await appConfirm('Clear everything entered for this meter?', { ok: 'Clear everything' }))) return;
    ['#in-c', '#in-u', '#in-m', '#in-comment'].forEach(s => { $(s).value = ''; });
    $$('.verify-row input').forEach(b => { b.checked = false; });
    captureForm();
    renderMeter();
  });
  // A tap on a locked reading explains how to change it.
  $('#meter-form').addEventListener('click', e => {
    if (e.target.matches('.read-field input[readonly]')) toast('This reading is locked. To change it, use ☰ › Clear reading.', 3500);
  });
  $('#btn-prev').addEventListener('click', async () => { if (!(await confirmLeaveMeter())) return; saveNow(); openMeter(state.pos - 1); });
  $('#btn-next').addEventListener('click', async () => { if (!(await confirmLeaveMeter())) return; dingIfRead(); saveNow(); openMeter(state.pos + 1); });
  $('#btn-next-todo').addEventListener('click', async () => {
    if (await confirmLeaveMeter()) goNextUnread();
  });
  $('#btn-complete').addEventListener('click', completeMeter);

  // Find a meter: the magnifying glass beside Map.
  $('#find-input').addEventListener('input', renderFind);
  $('#find-input').addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault(); // Enter would close the box
    const rows = $$('#find-list [data-pos]');
    if (rows.length === 1) goToFound(+rows[0].dataset.pos);
    else e.target.blur(); // put the keyboard away to show more of the list
  });
  $('#find-list').addEventListener('click', e => {
    const row = e.target.closest('[data-pos]');
    if (row) goToFound(+row.dataset.pos);
  });

  // Swipe left/right on the info card to move between meters.
  let touchStart = null;
  const info = $('#meter-info');
  info.addEventListener('touchstart', e => { touchStart = e.touches[0]; }, { passive: true });
  info.addEventListener('touchend', async e => {
    if (!touchStart) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - touchStart.clientX, dy = t.clientY - touchStart.clientY;
    touchStart = null;
    if (Math.abs(dx) > 80 && Math.abs(dy) < 60) {
      if (!(await confirmLeaveMeter())) return;
      saveNow();
      openMeter(state.pos + (dx < 0 ? 1 : -1));
    }
  });

  // Re-check once focus settles, so a missing half of the read pair shows when the keyboard closes.
  $('#meter-form').addEventListener('focusout', () => setTimeout(updateWarnings, 0));

  // Enter on a read field jumps to the next visible field.
  $('#meter-form').addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
    e.preventDefault();
    const fields = $$('#meter-form input[type=text], #meter-form textarea').filter(el => !el.closest('[hidden]') && !el.readOnly);
    fields[fields.indexOf(e.target) + 1]?.focus();
  });

  // Export dialog
  $('#btn-build').addEventListener('click', buildExport);
  $('#btn-share').addEventListener('click', shareExport);
  $('#btn-download').addEventListener('click', downloadExport);
  $$('[data-mail]').forEach(btn => btn.addEventListener('click', () => emailExport(btn.dataset.mail)));
  $('#export-issues').addEventListener('click', e => {
    const jump = e.target.closest('[data-jump]');
    if (!jump) return;
    $('#export-dialog').close();
    openMeter(state.parsed.meters.findIndex(m => m.r === +jump.dataset.jump));
  });

  // Email addresses for the completed file
  for (const [id, key] of [['email-to', 'emailTo'], ['email-cc', 'emailCc']]) {
    $(`#${id}`).value = prefs.get(key, '');
    $(`#${id}`).addEventListener('change', e => {
      e.target.value = e.target.value.split(/[\s,;]+/).filter(Boolean).join(', ');
      prefs.set(key, e.target.value);
      toast('Email addresses saved');
    });
  }

  // Locations & map
  const gs = geoSettings();
  $('#gh-repo').value = gs.repo;
  $('#gh-path').value = gs.path;
  $('#gh-branch').value = gs.branch;
  $('#gh-token').value = geoToken();
  $('#btn-gh-save').addEventListener('click', testGeoConnection);
  $$('.btn-sync').forEach(b => b.addEventListener('click', () => { syncGeo(); syncReads(); }));
  $('#btn-map').addEventListener('click', () => openMap());
  $('#btn-save-loc').addEventListener('click', saveLocationHere);
  $('#map-style').addEventListener('change', e => { if (mapState.map) setMapStyle(e.target.value); });
  $('#btn-locate').addEventListener('click', () => {
    if (mapState.myPos) mapState.map.setView(mapState.myPos, 17);
    else toast('Waiting for GPS…');
  });
  window.addEventListener('online', syncGeo);
  window.addEventListener('online', syncReads);
  window.addEventListener('offline', setReadsStatus);
  window.addEventListener('offline', setGeoStatus);
  loadGeoLocal().then(() => { setGeoStatus(); syncGeo(); });
  loadReadsLocal().then(() => { setReadsStatus(); syncReads(); });
  initAutoBackup();

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { saveNow().then(syncReads); stopGps(); } // upload before the tablet sleeps
    else {
      if (state.parsed && !$('#view-home').classList.contains('active')) startGps();
      checkNearby(); // back from another app or a locked screen: refresh straight away
      if (state.parsed && $('#view-meter').classList.contains('active')) gpsForMeter(state.parsed.meters[state.pos]);
    }
  });

  // Nearby meters
  const autoOpen = $('#auto-open');
  autoOpen.checked = prefs.get('autoOpenNearest', true);
  autoOpen.addEventListener('change', () => prefs.set('autoOpenNearest', autoOpen.checked));
  const dingOn = $('#ding-on');
  dingOn.checked = prefs.get('dingOnNext', true);
  dingOn.addEventListener('change', () => { prefs.set('dingOnNext', dingOn.checked); if (dingOn.checked) playDing(); });
  const photoOn = $('#photo-on');
  photoOn.checked = prefs.get('checkPhoto', true);
  photoOn.addEventListener('change', () => prefs.set('checkPhoto', photoOn.checked));
  $('#photo-shoot').addEventListener('click', shootPhoto);
  $('#photo-use').addEventListener('click', usePhoto);
  $('#photo-skip').addEventListener('click', skipPhoto);
  $('#photo-retake').addEventListener('click', () => { photo.blob = null; photoStep('live'); if (photo.fallback) shootPhoto(); });
  $('#photo-torch').addEventListener('click', toggleTorch);
  $('#photo-file').addEventListener('change', e => photoFromFile(e.target.files[0]));
  // Escape or the back gesture: back to the meter, nothing decided.
  $('#photo-dialog').addEventListener('cancel', e => { e.preventDefault(); photo.done?.(false); });
  // Keep the Prev / Next bar above the on-screen keyboard. Chrome on Android shrinks the page
  // (interactive-widget in index.html), so this measures 0 there; Safari lays the keyboard over
  // the page, so lift the bar by however much of the page the keyboard covers.
  const vv = window.visualViewport;
  if (vv) {
    const fitKeyboard = () => {
      const covered = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      document.documentElement.style.setProperty('--kb', `${covered}px`);
    };
    vv.addEventListener('resize', fitKeyboard);
    vv.addEventListener('scroll', fitKeyboard);
    fitKeyboard();
  }

  // Keep the box being typed in above the keyboard. The reading screen fits the tablet exactly,
  // so there is nothing to scroll; while the keyboard is up, room is added under the page (the
  // keyboard's height, if the app window wasn't shrunk for it) and the box is scrolled into view.
  const keyboard = { height: 0, startHeight: window.innerHeight };
  const fieldInView = () => {
    const f = document.activeElement;
    if (!f || !/^(INPUT|TEXTAREA|SELECT)$/.test(f.tagName) || f.closest('dialog')) return;
    f.scrollIntoView({ block: 'center' });
  };
  const setKeyboardRoom = px => {
    document.documentElement.style.setProperty('--kb-room', `${px}px`);
    document.documentElement.classList.toggle('kb-open', px > 0);
  };
  // The window got smaller (keyboard coming up): bring the box back into view.
  const typingNow = () => /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '');
  const onShrink = () => {
    const h = vv?.height ?? window.innerHeight;
    if (!typingNow()) { keyboard.startHeight = h; return; } // no keyboard: the full height (also after turning the tablet)
    if (h < keyboard.startHeight - 80) setTimeout(fieldInView, 50);
  };
  vv?.addEventListener('resize', onShrink);
  window.addEventListener('resize', onShrink);
  const kbPlugin = window.Capacitor?.Plugins?.Keyboard;
  if (NATIVE && kbPlugin?.addListener) {
    kbPlugin.addListener('keyboardWillShow', () => { keyboard.startHeight = window.innerHeight; });
    kbPlugin.addListener('keyboardDidShow', info => {
      keyboard.height = info?.keyboardHeight || 0;
      // If the window shrank for the keyboard, a little room is enough; if not, the keyboard's height.
      const shrunk = window.innerHeight < keyboard.startHeight - 80;
      setKeyboardRoom(shrunk ? 120 : keyboard.height);
      setTimeout(fieldInView, 60);
    });
    kbPlugin.addListener('keyboardWillHide', () => { keyboard.height = 0; setKeyboardRoom(0); });
  } else {
    // In a browser: the page shrinks for the keyboard (interactive-widget), so some room is enough.
    document.addEventListener('focusin', e => {
      if (!e.target.closest?.('#view-meter') || !/^(TEXTAREA|INPUT)$/.test(e.target.tagName)) return;
      setKeyboardRoom(120);
      setTimeout(fieldInView, 350);
    });
    document.addEventListener('focusout', () => setTimeout(() => {
      if (!/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '')) setKeyboardRoom(0);
    }, 0));
  }

  // Read screen: note each tap or keystroke, and check again once things go quiet.
  ['pointerdown', 'keydown', 'input'].forEach(type => $('#view-meter').addEventListener(type, () => {
    nearby.lastTouch = Date.now();
    clearTimeout(nearby.idleTimer);
    nearby.idleTimer = setTimeout(checkNearby, AUTO_OPEN_IDLE_MS + 500);
  }, true));
  $('#route-nearby').addEventListener('click', e => {
    const btn = e.target.closest('[data-pos]');
    if (btn) openMeter(+btn.dataset.pos);
  });

  if (NATIVE) {
    // The app's files are inside the install, so there is nothing to cache; updates come as a new install.
    checkNativeUpdate();
    window.addEventListener('online', checkNativeUpdate);
    try { window.Capacitor?.Plugins?.App?.addListener?.('backButton', nativeBack); } catch (err) { console.warn(err); }
  } else if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('Service worker not registered', err));
  }

  // Refresh app: drop this app's cached files and its service worker, then reload from the
  // network. Routes, reads, settings, the token and waiting locations live in IndexedDB and
  // localStorage, which this never touches. OUTS shares this origin, so only LVB's own
  // caches and only this page's service worker are removed.
  const refreshBtn = $('#btn-refresh');
  const setRefreshState = () => {
    refreshBtn.disabled = !navigator.onLine;
    refreshBtn.title = navigator.onLine ? 'Refresh app (your routes and reads are kept)' : 'Unavailable offline';
  };
  setRefreshState();
  window.addEventListener('online', setRefreshState);
  window.addEventListener('offline', setRefreshState);
  refreshBtn.addEventListener('click', async () => {
    if (!navigator.onLine) return;
    refreshBtn.disabled = true;
    toast('Refreshing the app…');
    try {
      await saveNow();
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys
          .filter(k => k.startsWith('meter-read-entry-'))
          .map(k => caches.delete(k)));
      }
      const reg = await navigator.serviceWorker?.getRegistration();
      if (reg) await reg.unregister();
      // Refill the browser's own cache with the current files, so the reload can't pick up stale ones.
      await Promise.all(['./', 'index.html', 'app.js', 'styles.css', 'sw.js', 'manifest.json', 'vendor/fonts/fonts.css']
        .map(u => fetch(u, { cache: 'reload' }).catch(() => {})));
    } catch (err) {
      console.warn('Refresh cleanup failed', err);
    }
    location.reload();
  });

  show('home');
}

init();
