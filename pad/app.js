// =============================================================================
// Etherpad Lite — Cloudflare Edition (client)
// -----------------------------------------------------------------------------
// Flow: pads are AES-GCM encrypted in the browser (key = pad name, PBKDF2),
// then stored as opaque ciphertext in a Cloudflare Worker's KV namespace.
// The pad NAME never leaves the browser — only its SHA-256-derived id does.
//
// Admin credentials (worker URL + admin token) are stored encrypted under a
// key minted by the WebAuthn PRF extension (Windows Hello passkey) and only
// decrypted into memory after a biometric/PIN prompt.
// =============================================================================

'use strict';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// Optional: hardcode your deployed worker URL here so every visitor gets it
// for free. If empty, it is taken from Settings (localStorage) instead.
const DEFAULT_WORKER_URL = 'https://pad.wry.workers.dev';

const PRF_SALT = new TextEncoder().encode('Etherpad-Passkey-Salt-v1');
const AUTOSAVE_DELAY_MS = 3500;
const MAX_TTL_SECONDS = 365 * 86400;

// ---------------------------------------------------------------------------
// Element references
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
const els = {
  writeBar: $('writeBar'), readBar: $('readBar'), formatBar: $('formatBar'),
  padName: $('padName'), expiryDuration: $('expiryDuration'), expiryUnit: $('expiryUnit'),
  saveBtn: $('saveBtn'),
  passkeyUnlockBtn: $('passkeyUnlockBtn'), passkeyUnlockBtn2: $('passkeyUnlockBtn2'),
  settingsBtn: $('settingsBtn'), settingsBtn2: $('settingsBtn2'),
  readTitle: $('readTitle'), readExpiry: $('readExpiry'),
  readExpiryGroup: $('readExpiryGroup'), readExpiryDuration: $('readExpiryDuration'), readExpiryUnit: $('readExpiryUnit'),
  savePadBtn: $('savePadBtn'), copyLinkBtn: $('copyLinkBtn'), copyBtn: $('copyBtn'),
  editToggleBtn: $('editToggleBtn'), deletePadBtn: $('deletePadBtn'), newPadBtn: $('newPadBtn'),
  editor: $('padEditor'), statusBar: $('statusBar'), padStats: $('padStats'),
  autosaveToggle: $('autosaveToggle'), fontFamily: $('fontFamily'), fontSize: $('fontSize'),
  modal: $('settingsModal'), adminToken: $('adminToken'), workerUrl: $('workerUrl'),
  registerPasskeyBtn: $('registerPasskeyBtn'), saveSettingsBtn: $('saveSettingsBtn'),
  forgetBtn: $('forgetBtn'), listPadsBtn: $('listPadsBtn'), padsList: $('padsList'),
  passkeyStatus: $('passkeyStatus'),
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let currentPadName = null;   // non-null => "pad mode" (a pad is open)
let expiryAt = null;         // epoch ms, from X-Pad-Expiry
let dirty = false;           // unsaved changes in the editor
let lastSavedHtml = '';
let autosaveTimer = null;
let expiryTimer = null;
let sessionConfig = null;    // { workerUrl, adminToken } in memory after unlock

// ---------------------------------------------------------------------------
// Status helpers
// ---------------------------------------------------------------------------

function status(msg, { transient = false } = {}) {
  els.statusBar.textContent = msg;
  if (transient) setTimeout(() => { if (els.statusBar.textContent === msg) els.statusBar.textContent = 'Ready'; }, 2500);
}

function updateStats() {
  const text = els.editor.innerText || '';
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  els.padStats.textContent = `${words} words · ${text.length} chars`;
  // Explicit empty flag: after typing and deleting, browsers leave <br>/<div>
  // behind, so :empty alone would stop showing the placeholder.
  els.editor.setAttribute('data-empty', text.trim() ? 'false' : 'true');
}

// ---------------------------------------------------------------------------
// Crypto (unchanged from the original Gist version)
// ---------------------------------------------------------------------------

async function hashName(name) {
  const msgUint8 = new TextEncoder().encode(name.trim().toLowerCase());
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8);
  return Array.from(new Uint8Array(hashBuffer)).map((b) => b.toString(16).padStart(2, '0')).join('').substring(0, 24);
}

async function encryptText(plainText, keyString) {
  const enc = new TextEncoder();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(keyString), { name: 'PBKDF2' }, false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, keyMaterial,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt']
  );
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plainText));
  const combined = new Uint8Array(salt.length + iv.length + encrypted.byteLength);
  combined.set(salt, 0); combined.set(iv, salt.length); combined.set(new Uint8Array(encrypted), salt.length + iv.length);
  return btoa(String.fromCharCode(...combined));
}

async function decryptText(cipherBase64, keyString) {
  const combined = new Uint8Array(atob(cipherBase64).split('').map((c) => c.charCodeAt(0)));
  const salt = combined.slice(0, 16); const iv = combined.slice(16, 28); const data = combined.slice(28);
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(keyString), { name: 'PBKDF2' }, false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, keyMaterial,
    { name: 'AES-GCM', length: 256 }, false, ['decrypt']
  );
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
  return new TextDecoder().decode(decrypted);
}

// ---------------------------------------------------------------------------
// WebAuthn / Windows Hello (PRF extension)
// -----------------------------------------------------------------------------
// Windows Hello mints the PRF secret on the *second* ceremony: we create the
// credential with a prf "eval" (which primes it), then immediately run a
// get() to obtain the actual key bytes. Older builds expose the legacy
// "evalFirst" spelling; both are requested. If the authenticator has no PRF
// support at all, we fall back to SHA-256(credId || salt) and say so.
// ---------------------------------------------------------------------------

function b64(bytes) { return btoa(String.fromCharCode(...bytes)); }
function unb64(s) { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); }

function prfKeyFrom(results) {
  const prf = results && (results.prf || results.evalFirst);
  if (prf && prf.results && prf.results.first) return new Uint8Array(prf.results.first);
  return null;
}

async function evaluatePrf(rawId = null) {
  const publicKey = {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    userVerification: 'required',
    // "eval" is the standard spelling; "evalFirst" is the legacy one some
    // older builds only recognize. Passing both maximizes compatibility.
    extensions: { prf: { eval: { first: PRF_SALT }, evalFirst: { first: PRF_SALT } } },
  };
  if (rawId) {
    publicKey.allowCredentials = [{ type: 'public-key', id: rawId }];
  }

  const assertion = await navigator.credentials.get({ publicKey });
  return {
    key: prfKeyFrom(assertion.getClientExtensionResults()),
    rawId: new Uint8Array(assertion.rawId),
  };
}

async function derivePasskeyKey() {
  const credIdBase64 = localStorage.getItem('passkey_cred_id');
  const knownRawId = credIdBase64 ? unb64(credIdBase64) : null;
  const { key, rawId } = await evaluatePrf(knownRawId);
  if (key) return { key, rawId, weak: false };

  // Fallback for authenticators without PRF (weaker: derived from public cred id)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...rawId, ...PRF_SALT])));
  return { key: digest, rawId, weak: true };
}

async function syncEncryptedAdminConfigToKv(workerUrl, adminToken, encrypted) {
  const base = workerUrl.trim().replace(/\/+$/, '');
  const res = await fetch(`${base}/api/admin-config`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Token': adminToken,
    },
    body: JSON.stringify({ encrypted }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Failed to save vault in KV (HTTP ${res.status})`);
}

async function fetchEncryptedAdminConfigFromKv() {
  const res = await apiFetch('/api/admin-config');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Failed to load vault from KV (HTTP ${res.status})`);
  return data.encrypted || null;
}

// ---------------------------------------------------------------------------
// Settings / admin credentials
// ---------------------------------------------------------------------------

function getStoredConfig() {
  return {
    workerUrl: localStorage.getItem('worker_url') || DEFAULT_WORKER_URL || '',
    adminToken: localStorage.getItem('admin_token') || '',
  };
}

function getWorkerUrl() {
  const url = (sessionConfig && sessionConfig.workerUrl) || getStoredConfig().workerUrl;
  return url.trim().replace(/\/+$/, '');
}

function getAdminToken() {
  if (sessionConfig && sessionConfig.adminToken) return sessionConfig.adminToken;
  return getStoredConfig().adminToken || null;
}

const openSettings = () => {
  const c = getStoredConfig();
  els.workerUrl.value = c.workerUrl;
  // Never display a stored token; keep the field blank unless a plain config exists.
  els.adminToken.value = '';
  els.adminToken.placeholder = c.adminToken ? 'Admin token (saved — leave blank to keep)' : 'Admin token (choose a strong passphrase)';
  els.passkeyStatus.textContent = localStorage.getItem('encrypted_admin_config')
    ? 'A passkey-protected config is stored on this device. Use 🔑 Unlock (top bar) to load it.'
    : 'No passkey-protected config stored yet.';
  els.padsList.classList.remove('visible');
  els.padsList.innerHTML = '';
  els.modal.style.display = 'flex';
};
els.settingsBtn.onclick = openSettings;
els.settingsBtn2.onclick = openSettings;


els.registerPasskeyBtn.onclick = async () => {
  const workerUrl = els.workerUrl.value.trim();
  const adminToken = els.adminToken.value.trim() || getStoredConfig().adminToken;
  if (!workerUrl || !adminToken) { els.passkeyStatus.textContent = 'Please fill in the Worker URL and admin token first.'; return; }

  try {
    els.passkeyStatus.textContent = 'Waiting for Windows Hello…';
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const userId = crypto.getRandomValues(new Uint8Array(16));
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: { name: 'Etherpad App' },
        user: { id: userId, name: 'etherpad-admin', displayName: 'Etherpad Admin' },
        pubKeyCredParams: [{ alg: -7, type: 'public-key' }, { alg: -257, type: 'public-key' }],
        authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
        extensions: { prf: { eval: { first: PRF_SALT }, evalFirst: { first: PRF_SALT } } },
      },
    });

    const rawId = new Uint8Array(cred.rawId);
    localStorage.setItem('passkey_cred_id', b64(rawId));

    // Mint the PRF secret (Windows Hello returns it on a follow-up get()).
    let key = prfKeyFrom(cred.getClientExtensionResults());
    let weak = false;
    if (!key) {
      try { key = (await evaluatePrf(rawId)).key; } catch { /* PRF eval failed — fall back */ }
    }
    if (!key) {
      key = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...rawId, ...PRF_SALT])));
      weak = true;
    }

    const payload = JSON.stringify({ workerUrl, adminToken });
    const encrypted = await encryptText(payload, b64(key));
    localStorage.setItem('encrypted_admin_config', encrypted);
    localStorage.setItem('worker_url', workerUrl);
    localStorage.removeItem('admin_token');
    sessionConfig = { workerUrl, adminToken };

    await syncEncryptedAdminConfigToKv(workerUrl, adminToken, encrypted);

    els.modal.style.display = 'none';
    status(weak
      ? 'Passkey registered (no PRF support — weaker fallback key used) and config encrypted in KV.'
      : 'Passkey registered and config encrypted in KV with your Windows Hello key.');
  } catch (err) {
    els.passkeyStatus.textContent = `Passkey registration error: ${err.message}`;
  }
};

const unlockWithPasskey = async () => {
  try {
    status('Touch your biometric sensor / enter your PIN…');
    let encrypted = localStorage.getItem('encrypted_admin_config');
    if (!encrypted) {
      encrypted = await fetchEncryptedAdminConfigFromKv();
      if (encrypted) localStorage.setItem('encrypted_admin_config', encrypted);
    }
    if (!encrypted) throw new Error('No encrypted config found in localStorage or KV.');

    const { key, rawId, weak } = await derivePasskeyKey();
    if (rawId && !localStorage.getItem('passkey_cred_id')) {
      localStorage.setItem('passkey_cred_id', b64(rawId));
    }

    sessionConfig = JSON.parse(await decryptText(encrypted, b64(key)));
    status(weak ? 'Unlocked (weak fallback key). Admin config loaded into memory.' : 'Unlocked via passkey — admin config loaded into memory.');
  } catch (err) {
    status(`Unlock failed: ${err.message}`);
  }
};

els.passkeyUnlockBtn.onclick = unlockWithPasskey;
els.passkeyUnlockBtn2.onclick = unlockWithPasskey;

els.forgetBtn.onclick = () => {
  if (!confirm('Forget the passkey, the encrypted config and all saved settings on this device? The pads on the server are NOT deleted.')) return;
  ['passkey_cred_id', 'encrypted_admin_config', 'worker_url', 'admin_token'].forEach((k) => localStorage.removeItem(k));
  sessionConfig = null;
  els.modal.style.display = 'none';
  status('All local credentials and settings forgotten.');
};

// Admin: list stored pads, with per-pad delete buttons
els.listPadsBtn.onclick = async () => {
  const token = els.adminToken.value.trim() || getAdminToken();
  const base = els.workerUrl.value.trim() || getWorkerUrl();
  if (!token || !base) { els.passkeyStatus.textContent = 'Worker URL and admin token are required.'; return; }
  els.passkeyStatus.textContent = 'Listing pads…';
  try {
    const res = await fetch(`${base.replace(/\/+$/, '')}/api/pads`, { headers: { 'X-Admin-Token': token } });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || res.statusText);
    renderPadsList(data.pads || [], base, token);
    els.passkeyStatus.textContent = `${(data.pads || []).length} pad(s) stored.`;
  } catch (err) {
    els.passkeyStatus.textContent = `List failed: ${err.message}`;
  }
};

function renderPadsList(pads, base, token) {
  els.padsList.innerHTML = '';
  els.padsList.classList.add('visible');
  if (!pads.length) {
    const row = document.createElement('div');
    row.className = 'pad-row';
    row.textContent = 'No pads stored.';
    els.padsList.appendChild(row);
    return;
  }
  pads.sort((a, b) => (a.exp || 0) - (b.exp || 0)).forEach((p) => {
    const row = document.createElement('div');
    row.className = 'pad-row';
    const id = document.createElement('span');
    id.className = 'pad-row-id';
    id.textContent = p.id;
    const exp = document.createElement('span');
    exp.className = 'pad-row-exp';
    exp.textContent = p.expired ? 'expired' : p.exp ? new Date(p.exp).toLocaleString() : 'no expiry';
    if (p.expired) exp.style.color = '#e07a5a';
    const del = document.createElement('button');
    del.textContent = 'Delete';
    del.onclick = async () => {
      if (!confirm(`Delete pad ${p.id}? This cannot be undone.`)) return;
      const res = await fetch(`${base}/api/pad/${p.id}`, { method: 'DELETE', headers: { 'X-Admin-Token': token } });
      if (res.ok) { row.remove(); status(`Pad ${p.id} deleted.`); } else { status(`Delete failed: ${(await res.json()).error || res.statusText}`); }
    };
    row.append(id, exp, del);
    els.padsList.appendChild(row);
  });
}

// ---------------------------------------------------------------------------
// Worker API client
// ---------------------------------------------------------------------------

async function apiFetch(path, opts = {}) {
  const base = getWorkerUrl();
  if (!base) throw new Error('Worker URL not configured — open ⚙️ Settings (or 🔑 Unlock) and set it.');
  const res = await fetch(`${base}${path}`, opts);
  return res;
}

// ---------------------------------------------------------------------------
// HTML sanitization — pads are editable by ANYONE with the link, so nothing
// from the server (or from a paste) is ever trusted. Allowlist-based.
// ---------------------------------------------------------------------------

const ALLOWED_TAGS = new Set(['B', 'I', 'U', 'S', 'STRIKE', 'BR', 'DIV', 'P', 'UL', 'OL', 'LI', 'FONT', 'A', 'SPAN', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE']);
const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'IMG', 'VIDEO', 'AUDIO', 'SOURCE', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA', 'SELECT', 'SVG', 'TEMPLATE', 'BASE']);
const ALLOWED_FONTS = new Set(['monospace', 'Georgia, serif', "'Segoe UI', system-ui, sans-serif"]);

function sanitizeHtml(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  cleanNode(doc.body);
  return doc.body.innerHTML;
}

function cleanNode(node) {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      cleanNode(child); // clean the subtree first so unwrapping keeps it clean
      const tag = child.tagName;
      if (DROP_TAGS.has(tag)) { child.remove(); continue; }
      if (!ALLOWED_TAGS.has(tag)) {
        const frag = document.createDocumentFragment();
        while (child.firstChild) frag.appendChild(child.firstChild);
        child.replaceWith(frag);
        continue;
      }
      cleanAttributes(child);
    } else if (child.nodeType === Node.COMMENT_NODE) {
      child.remove();
    }
  }
}

function cleanAttributes(el) {
  const tag = el.tagName;
  const keep = new Map();
  if (tag === 'FONT') {
    const face = el.getAttribute('face');
    const size = el.getAttribute('size');
    if (face && ALLOWED_FONTS.has(face)) keep.set('face', face);
    if (size && /^[1-7]$/.test(size)) keep.set('size', size);
  } else if (tag === 'A') {
    const href = el.getAttribute('href');
    if (href && /^https?:\/\//i.test(href)) {
      keep.set('href', href);
      keep.set('target', '_blank');
      keep.set('rel', 'noopener noreferrer');
    }
  }
  while (el.attributes.length) el.removeAttribute(el.attributes[0].name);
  for (const [k, v] of keep) el.setAttribute(k, v);
}

// ---------------------------------------------------------------------------
// Mode switching (write mode vs. pad mode)
// ---------------------------------------------------------------------------

function enterWriteMode() {
  currentPadName = null;
  expiryAt = null;
  dirty = false;
  els.writeBar.classList.remove('hidden');
  els.readBar.style.display = 'none';
  els.editor.innerHTML = '';
  els.editor.setAttribute('data-placeholder', 'Write your text here… or open a shared pad link, e.g. #my-pad');
  setEditable(true);
  updateStats();
  updateExpiryLabel();
  els.padName.focus();
}

function enterPadMode(name) {
  currentPadName = name;
  els.writeBar.classList.add('hidden');
  els.readBar.style.display = 'flex';
  els.readTitle.textContent = `Pad: ${name}`;
  setEditable(true);
}

function setEditable(editable) {
  els.editor.contentEditable = editable ? 'true' : 'false';
  els.formatBar.style.display = editable ? 'flex' : 'none';
  els.editToggleBtn.textContent = editable ? '👁 Read' : '✏️ Edit';
  els.editToggleBtn.title = editable ? 'Switch to read-only view' : 'Switch to edit mode';
  els.savePadBtn.disabled = !editable;
  els.readExpiryGroup.classList.toggle('hidden', !editable);
}

// ---------------------------------------------------------------------------
// Save / load / delete pads
// ---------------------------------------------------------------------------

function ttlSecondsFrom(durationEl, unitEl) {
  const d = Math.max(1, parseInt(durationEl.value, 10) || 1);
  const mult = { minutes: 60, hours: 3600, days: 86400 }[unitEl.value] || 3600;
  return Math.min(d * mult, MAX_TTL_SECONDS);
}

function markClean() {
  dirty = false;
  lastSavedHtml = els.editor.innerHTML;
}

async function savePad({ name, ttl }) {
  const html = sanitizeHtml(els.editor.innerHTML);
  if (!els.editor.innerText.trim()) throw new Error('The pad is empty.');

  const id = await hashName(name);
  const cipher = await encryptText(html, name);
  const res = await apiFetch(`/api/pad/${id}?ttl=${ttl}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain' },
    body: cipher,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Save failed (HTTP ${res.status})`);

  // Re-render the sanitized version so the editor shows exactly what was saved.
  const sel = saveSelection();
  els.editor.innerHTML = html;
  restoreSelection(sel);
  expiryAt = data.expiresAt;
  markClean();
  updateStats();
  updateExpiryLabel();
  return data;
}

// Remember/restore the caret across the sanitize re-render (best effort).
function saveSelection() {
  const sel = window.getSelection();
  if (!sel.rangeCount || !els.editor.contains(sel.anchorNode)) return null;
  return sel.getRangeAt(0).cloneRange();
}

function restoreSelection(range) {
  if (!range) return;
  try {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } catch { /* editor content changed too much — caret goes to start */ }
}

// Write-mode "Save Pad": create a new pad and switch to pad mode
els.saveBtn.onclick = async () => {
  const name = els.padName.value.trim();
  if (!name) { status('Please give the pad a name first.'); els.padName.focus(); return; }
  const ttl = ttlSecondsFrom(els.expiryDuration, els.expiryUnit);
  try {
    status('Encrypting and saving pad…');
    await savePad({ name, ttl });
    enterPadMode(name); // keeps the editor content; switches the top bar
    history.replaceState(null, '', `#${encodeURIComponent(name)}`);
    const shareUrl = `${window.location.origin}${window.location.pathname}#${encodeURIComponent(name)}`;
    status(`Pad saved! Share link: ${shareUrl}`);
  } catch (err) {
    status(`Error: ${err.message}`);
  }
};

// Pad-mode "Save": re-save the open pad (also refreshes its expiry)
els.savePadBtn.onclick = async () => {
  if (!currentPadName) return;
  const ttl = ttlSecondsFrom(els.readExpiryDuration, els.readExpiryUnit);
  try {
    status('Encrypting and saving changes…');
    await savePad({ name: currentPadName, ttl });
    status(`Saved ✓ (expires ${new Date(expiryAt).toLocaleString()})`);
  } catch (err) {
    status(`Error: ${err.message}`);
  }
};

async function loadPad(name) {
  enterPadMode(name);
  setEditable(false);
  els.editor.setAttribute('data-placeholder', 'Loading & decrypting pad…');
  status('Fetching pad…');
  try {
    const id = await hashName(name);
    const res = await apiFetch(`/api/pad/${id}`);
    if (res.status === 404) {
      expiryAt = null;
      updateExpiryLabel();
      setEditable(true);
      els.editor.setAttribute('data-placeholder', 'This pad does not exist (yet). Type below and press Save to create it.');
      els.editor.innerHTML = '';
      markClean();
      status('Pad not found or expired — type content and press 💾 Save to create it.');
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    expiryAt = parseInt(res.headers.get('X-Pad-Expiry') || '', 10) || null;
    const cipher = await res.text();
    status('Decrypting…');
    const html = sanitizeHtml(await decryptText(cipher, name));
    els.editor.innerHTML = html;
    els.editor.setAttribute('data-placeholder', 'This pad is empty — start typing.');
    markClean();
    setEditable(true);
    updateStats();
    updateExpiryLabel();
    status('Pad loaded and decrypted ✓');
  } catch (err) {
    setEditable(true); // let the user retry/save even though loading failed
    els.editor.setAttribute('data-placeholder', err.message);
    status(`Error: ${err.message}`);
  }
}

els.deletePadBtn.onclick = async () => {
  if (!currentPadName) return;
  const token = getAdminToken();
  if (!token) {
    status('Admin credentials required to delete — click 🔑 Unlock or open ⚙️ Settings.');
    return;
  }
  if (!confirm(`Delete the pad "${currentPadName}" from the server? This cannot be undone.`)) return;
  try {
    const id = await hashName(currentPadName);
    const res = await apiFetch(`/api/pad/${id}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Token': token },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    status('Pad deleted.');
    window.location.hash = '';
    enterWriteMode();
  } catch (err) {
    status(`Delete failed: ${err.message}`);
  }
};

// ---------------------------------------------------------------------------
// Expiry label + autosave + dirty tracking
// ---------------------------------------------------------------------------

function updateExpiryLabel() {
  clearInterval(expiryTimer);
  if (!expiryAt) { els.readExpiry.textContent = ''; return; }
  const render = () => {
    const msLeft = expiryAt - Date.now();
    if (msLeft <= 0) {
      els.readExpiry.textContent = 'expired';
      els.readExpiry.style.color = '#e07a5a';
      clearInterval(expiryTimer);
      return;
    }
    els.readExpiry.style.color = '';
    const mins = Math.floor(msLeft / 60000);
    const h = Math.floor(mins / 60); const m = mins % 60; const d = Math.floor(h / 24);
    let txt = d > 0 ? `${d}d ${h % 24}h left` : h > 0 ? `${h}h ${m}m left` : `${m}m left`;
    if (mins < 60) txt += ' — press Save to extend';
    els.readExpiry.textContent = txt;
  };
  render();
  expiryTimer = setInterval(render, 30000);
}

function scheduleAutosave() {
  if (!currentPadName || !els.autosaveToggle.checked) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(async () => {
    if (!dirty || !currentPadName) return;
    try {
      const ttl = ttlSecondsFrom(els.readExpiryDuration, els.readExpiryUnit);
      await savePad({ name: currentPadName, ttl });
      status(`Autosaved ✓ ${new Date().toLocaleTimeString()}`);
    } catch (err) {
      status(`Autosave failed: ${err.message}`);
    }
  }, AUTOSAVE_DELAY_MS);
}

els.editor.addEventListener('input', () => {
  dirty = els.editor.innerHTML !== lastSavedHtml;
  updateStats();
  scheduleAutosave();
});

els.autosaveToggle.addEventListener('change', () => {
  clearTimeout(autosaveTimer);
  if (els.autosaveToggle.checked && dirty) scheduleAutosave();
});

// ---------------------------------------------------------------------------
// Formatting toolbar (document.execCommand — deprecated but universally
// supported; content is sanitized before save AND before render)
// ---------------------------------------------------------------------------

// Keep the editor selection when a toolbar button is pressed (the classic
// contenteditable pitfall: a plain mousedown moves focus and can collapse
// the selection in some browsers).
els.formatBar.addEventListener('mousedown', (e) => {
  if (e.target.closest('.fmt-btn')) e.preventDefault();
});

els.formatBar.addEventListener('click', (e) => {
  const btn = e.target.closest('.fmt-btn');
  if (!btn) return;
  e.preventDefault();
  els.editor.focus();
  document.execCommand(btn.dataset.cmd, false, null);
  refreshToolbarState();
});

els.fontFamily.addEventListener('change', () => {
  if (els.fontFamily.value) document.execCommand('fontName', false, els.fontFamily.value);
  els.editor.focus();
});

els.fontSize.addEventListener('change', () => {
  if (els.fontSize.value) document.execCommand('fontSize', false, els.fontSize.value);
  els.editor.focus();
});

function refreshToolbarState() {
  const states = ['bold', 'italic', 'underline', 'strikeThrough', 'insertUnorderedList', 'insertOrderedList'];
  for (const cmd of states) {
    const btn = els.formatBar.querySelector(`[data-cmd="${cmd}"]`);
    if (!btn) continue;
    try { btn.classList.toggle('active', document.queryCommandState(cmd)); } catch { /* ignore */ }
  }
}

document.addEventListener('selectionchange', () => {
  if (document.activeElement === els.editor) refreshToolbarState();
});

// Tab / Shift+Tab indent inside the editor
els.editor.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    document.execCommand(e.shiftKey ? 'outdent' : 'indent');
  }
});

// Ctrl/Cmd+S saves in whichever mode is active
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    if (currentPadName) els.savePadBtn.click();
    else els.saveBtn.click();
  }
});

// Warn before leaving with unsaved changes
window.addEventListener('beforeunload', (e) => {
  if (dirty) { e.preventDefault(); e.returnValue = ''; }
});

// ---------------------------------------------------------------------------
// Read-mode buttons
// ---------------------------------------------------------------------------

els.editToggleBtn.onclick = () => setEditable(els.editor.contentEditable !== 'true');

els.copyBtn.onclick = () => {
  navigator.clipboard.writeText(els.editor.innerText);
  status('Pad text copied to clipboard.', { transient: true });
};

els.copyLinkBtn.onclick = () => {
  const url = `${window.location.origin}${window.location.pathname}#${encodeURIComponent(currentPadName || '')}`;
  navigator.clipboard.writeText(url);
  status('Share link copied.', { transient: true });
};

els.newPadBtn.onclick = () => {
  if (dirty && !confirm('You have unsaved changes. Start a new pad anyway?')) return;
  window.location.hash = '';
  enterWriteMode();
  status('New pad.');
};

// Close the settings modal when clicking outside the content box
window.addEventListener('click', (event) => {
  if (event.target === els.modal) els.modal.style.display = 'none';
});

// ---------------------------------------------------------------------------
// Router: #pad-name opens a pad; no hash => write mode
// ---------------------------------------------------------------------------

function routeFromHash() {
  const name = decodeURIComponent(window.location.hash.substring(1)).trim();
  if (name) loadPad(name);
  else enterWriteMode();
}

window.addEventListener('hashchange', routeFromHash);

// Init
updateStats();
routeFromHash();
