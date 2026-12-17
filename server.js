const http = require('http');
const https = require('https');
const querystring = require('querystring');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { monitorEventLoopDelay } = require('perf_hooks');
const QRCode = require('qrcode');
const WebSocket = require('ws');
const dripEngine = require('./drip-engine');
const courseGate = require('./course-gate');
const temperament = require('./temperament-survey');

// ---- Lightweight performance telemetry -----------------------------------
// Maintenance AI uses this to find slow routes and narrow bottlenecks. It is
// intentionally an in-memory ring/aggregate: no request is written to the DB,
// and the cost per request is a timestamp plus a few integer updates.
const MAI_PERF = {
    enabled: String(process.env.MAI_PERF_TRACKING || '1') !== '0',
    startedAt: Date.now(),
    requests: 0,
    apiRequests: 0,
    slowRequests: 0,
    inFlight: 0,
    lastRequestAt: 0,
    lastRequestFinishedAt: 0,
    byRoute: Object.create(null),
    recent: [],
    dbFlushes: 0,
    dbFlushMs: 0,
    dbFlushMaxMs: 0,
    dbFlushStores: 0,
    lastDbFlushAt: 0
};
const MAI_PERF_RECENT_CAP = 300;
const MAI_PERF_ROUTE_CAP = 160;
const MAI_PERF_SLOW_MS = 1000;
let _maiEventLoop = null;
try {
    if (MAI_PERF.enabled) {
        _maiEventLoop = monitorEventLoopDelay({ resolution: 20 });
        _maiEventLoop.enable();
    }
} catch (e) { _maiEventLoop = null; }

function _perfRouteName(method, rawUrl) {
    let path = String(rawUrl || '/').split('?')[0].split('#')[0];
    if (!path) path = '/';
    path = path.replace(/^\/api\/db\/[^/]+/, '/api/db/:store');
    path = path.replace(/^\/api\/db\/:store\/[^/]+/, '/api/db/:store/:key');
    path = path.replace(/^\/api\/maintenance\/repairs\/[^/]+(?:\/[^/]+)?$/, '/api/maintenance/repairs/:id');
    path = path.replace(/^\/api\/[^/]+\/[^/]+\/[^/]+$/, (m) => m.split('/').slice(0, 4).join('/') + '/:id');
    if (path.length > 120) path = path.slice(0, 120);
    return String(method || 'GET').toUpperCase() + ' ' + path;
}
function _perfRecordRequest(req, startedNs, statusCode, route, bytes) {
    if (!MAI_PERF.enabled) return;
    try {
        const ms = Number(process.hrtime.bigint() - startedNs) / 1e6;
        if (!Number.isFinite(ms)) return;
        const status = Number(statusCode) || 0;
        const size = Math.max(0, Number(bytes) || 0);
        MAI_PERF.lastRequestFinishedAt = Date.now();
        MAI_PERF.requests++;
        if (route.indexOf('GET /api/') === 0 || route.indexOf('POST /api/') === 0 || route.indexOf('PUT /api/') === 0 || route.indexOf('DELETE /api/') === 0) MAI_PERF.apiRequests++;
        if (ms >= MAI_PERF_SLOW_MS) MAI_PERF.slowRequests++;
        let a = MAI_PERF.byRoute[route];
        if (!a) {
            if (Object.keys(MAI_PERF.byRoute).length >= MAI_PERF_ROUTE_CAP) return;
            a = MAI_PERF.byRoute[route] = { route, count: 0, totalMs: 0, maxMs: 0, lastMs: 0, slow: 0, errors: 0, lastAt: 0, bytes: 0 };
        }
        a.count++;
        a.totalMs += ms;
        a.maxMs = Math.max(a.maxMs, ms);
        a.lastMs = ms;
        a.lastAt = Date.now();
        a.bytes += size;
        if (ms >= MAI_PERF_SLOW_MS) a.slow++;
        if (status >= 400) a.errors++;
        MAI_PERF.recent.push({ at: Date.now(), route, ms: Math.round(ms * 10) / 10, status, bytes: size });
        if (MAI_PERF.recent.length > MAI_PERF_RECENT_CAP) MAI_PERF.recent.splice(0, MAI_PERF.recent.length - MAI_PERF_RECENT_CAP);
    } catch (e) { /* measurement must never affect a request */ }
}
function _perfRecordDbFlush(ms, stores) {
    try {
        const n = Math.max(0, Number(ms) || 0);
        MAI_PERF.dbFlushes++;
        MAI_PERF.dbFlushMs += n;
        MAI_PERF.dbFlushMaxMs = Math.max(MAI_PERF.dbFlushMaxMs, n);
        MAI_PERF.dbFlushStores += Math.max(0, Number(stores) || 0);
        MAI_PERF.lastDbFlushAt = Date.now();
    } catch (e) {}
}
function _maiEventLoopSnapshot() {
    if (!_maiEventLoop) return null;
    try {
        const ns = 1e6;
        return {
            meanMs: Math.round((_maiEventLoop.mean / ns) * 10) / 10,
            maxMs: Math.round((_maiEventLoop.max / ns) * 10) / 10,
            p50Ms: Math.round((_maiEventLoop.percentile(50) / ns) * 10) / 10,
            p95Ms: Math.round((_maiEventLoop.percentile(95) / ns) * 10) / 10,
            p99Ms: Math.round((_maiEventLoop.percentile(99) / ns) * 10) / 10
        };
    } catch (e) { return null; }
}
function _perfSnapshot() {
    try {
        const routes = Object.values(MAI_PERF.byRoute || {});
        const byMax = routes.slice().sort((a, b) => b.maxMs - a.maxMs).slice(0, 15).map(r => ({
            route: r.route,
            count: r.count,
            maxMs: Math.round(r.maxMs * 10) / 10,
            avgMs: r.count ? Math.round((r.totalMs / r.count) * 10) / 10 : 0,
            slow: r.slow,
            errors: r.errors,
            lastMs: Math.round(r.lastMs * 10) / 10,
            lastAt: r.lastAt
        }));
        const recent = (MAI_PERF.recent || []).slice(-60).map(r => Object.assign({}, r));
        return {
            enabled: MAI_PERF.enabled,
            startedAt: MAI_PERF.startedAt,
            uptimeSec: Math.round(process.uptime()),
            requests: MAI_PERF.requests,
            apiRequests: MAI_PERF.apiRequests,
            slowRequests: MAI_PERF.slowRequests,
            slowRate: MAI_PERF.requests ? Math.round((MAI_PERF.slowRequests / MAI_PERF.requests) * 10000) / 100 : 0,
            eventLoop: _maiEventLoopSnapshot(),
            db: {
                flushes: MAI_PERF.dbFlushes,
                avgFlushMs: MAI_PERF.dbFlushes ? Math.round((MAI_PERF.dbFlushMs / MAI_PERF.dbFlushes) * 10) / 10 : 0,
                maxFlushMs: Math.round(MAI_PERF.dbFlushMaxMs * 10) / 10,
                storesWritten: MAI_PERF.dbFlushStores,
                lastFlushAt: MAI_PERF.lastDbFlushAt
            },
            memory: (() => { try { const m = process.memoryUsage(); return { rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external || 0 }; } catch (e) { return null; } })(),
            routes: byMax,
            recent
        };
    } catch (e) { return { enabled: false, error: String(e && e.message || e) }; }
}

// ---- Password hashing --------------------------------------------------
// New and changed passwords are stored as PBKDF2-HMAC-SHA256 with a random
// per-user salt, never as a bare digest. Accounts that predate this change
// still hold a bare sha256 digest: they keep working, and are upgraded to
// PBKDF2 the first time their owner signs in successfully.
const PBKDF2_ITERATIONS = 120000;
const PBKDF2_KEYLEN = 32;
function hashPassword(pw) {
    const salt = crypto.randomBytes(16);
    const dk = crypto.pbkdf2Sync(String(pw), salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, 'sha256');
    return 'pbkdf2$' + PBKDF2_ITERATIONS + '$' + salt.toString('base64') + '$' + dk.toString('base64');
}
function verifyPassword(pw, stored) {
    if (!stored) return false;
    const v = String(stored);
    if (v.startsWith('pbkdf2$')) {
        const p = v.split('$');
        const iter = parseInt(p[1], 10) || PBKDF2_ITERATIONS;
        let salt, want;
        try { salt = Buffer.from(p[2] || '', 'base64'); want = Buffer.from(p[3] || '', 'base64'); } catch { return false; }
        if (!salt.length || !want.length) return false;
        const dk = crypto.pbkdf2Sync(String(pw), salt, iter, want.length, 'sha256');
        return dk.length === want.length && crypto.timingSafeEqual(dk, want);
    }
    // Legacy: a bare sha256 digest.
    if (/^[0-9a-f]{64}$/i.test(v)) {
        const legacy = Buffer.from(crypto.createHash('sha256').update(String(pw), 'utf8').digest('hex'), 'hex');
        const storedBuf = Buffer.from(v, 'hex');
        return storedBuf.length === legacy.length && crypto.timingSafeEqual(storedBuf, legacy);
    }
    return false;
}

process.on('uncaughtException', e => { try { process.stderr.write('UNCAUGHT: ' + (e && e.stack || e) + '\n'); } catch {} });
process.on('unhandledRejection', (reason) => { try { process.stderr.write('UNHANDLED: ' + (reason && reason.stack || reason) + '\n'); } catch {} });
process.stderr.write('SERVER_STARTING\n');

const PORT = process.env.PORT || 3000;
// Build version: changes on every server start (i.e. every deploy/restart), so
// clients can detect a new deployment and auto-reload without a manual refresh.
const BUILD_VERSION = process.env.BUILD_VERSION || ('build-' + Date.now());
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT) || 3443;
const ROOT = __dirname;
const DATA_ROOT = process.pkg ? path.dirname(process.execPath) : __dirname;
let _mpesaSettings = null;
let _httpsPort = null; // set after HTTPS starts

// ---- Externalized document store (PDF blobs moved out of server-data.json) ----
// Large base64 PDFs inflate the single JSON database (~33% overhead) and are
// parsed/rewritten on every request, which does not scale. We keep the heavy
// bytes on disk under DOC_STORE_DIR and reference them by path on the record.
//
// Phase 2 (active): PDF bytes live in docs/ (+ persistent /data volume copies)
// and are STRIPPED from server-data.json once the volume copy is confirmed.
// Reads serve the disk file (via /api/doc-content). server-data.json stays small
// so every save is milliseconds and the event loop never freezes the live system.
const DOC_STORE_DIR = process.env.DOC_STORE_DIR || path.join(DATA_ROOT, 'docs');
const DOC_STRIP_INLINE = process.env.DOC_STRIP_INLINE === '1';
// Persistent volume for document files (mirrors the DB volume strategy).
// /data exists on Railway; absent locally (dev keeps inline copies as before).
const DOC_VOLUME_DIR = process.env.DOC_VOLUME_DIR || '/data/docs';
function volumeRoot() { try { return path.dirname(DOC_VOLUME_DIR); } catch { return '/data'; } }
function volumeAvailable() { try { return fs.existsSync(volumeRoot()); } catch { return false; } }
function syncDocFileToVolume(filename) {
    // Best-effort persistent copy. Returns true only when the volume copy is confirmed.
    try {
        const src = path.join(DOC_STORE_DIR, filename);
        if (!fs.existsSync(src)) return false;
        try { fs.mkdirSync(DOC_VOLUME_DIR, { recursive: true }); } catch {}
        fs.copyFileSync(src, path.join(DOC_VOLUME_DIR, filename));
        return fs.existsSync(path.join(DOC_VOLUME_DIR, filename));
    } catch (e) { return false; }
}
function restoreDocsFromVolume() {
    // After an ephemeral restart, bring back doc files from the persistent volume.
    let restored = 0;
    try {
        ensureDocStore();
        if (!fs.existsSync(DOC_VOLUME_DIR)) return 0;
        const files = fs.readdirSync(DOC_VOLUME_DIR).filter(f => f.endsWith('.pdf') || f.endsWith('.html'));
        for (const f of files) {
            try {
                const dest = path.join(DOC_STORE_DIR, f);
                if (!fs.existsSync(dest)) { fs.copyFileSync(path.join(DOC_VOLUME_DIR, f), dest); restored++; }
            } catch {}
        }
    } catch (e) { console.error('restoreDocsFromVolume failed:', e.message); }
    return restored;
}
function docSafeKey(key) {
    return String(key || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200) || ('doc-' + Date.now());
}
function docPath(key) { return path.join(DOC_STORE_DIR, docSafeKey(key) + '.pdf'); }
// Module-scope file helpers (the request handler shadows `path`, so plain
// path.join() there would throw "path.join is not a function").
function docPathByKey(key) { try { return path.join(DOC_STORE_DIR, docSafeKey(key) + '.pdf'); } catch { return null; } }
function docVolPathByKey(key) { try { return path.join(DOC_VOLUME_DIR, docSafeKey(key) + '.pdf'); } catch { return null; } }
function ensureDocStore() {
    try { if (!fs.existsSync(DOC_STORE_DIR)) fs.mkdirSync(DOC_STORE_DIR, { recursive: true }); } catch (e) { console.error('docstore mkdir failed:', e); }
}
// Copy the inline base64 PDF to disk (idempotent) and stamp the record with a
// contentPath. Non-destructive in phase 1: we keep the inline `content` as the
// backup copy. Returns { record, stored }. Safe for HTML docs (no-op).
function externalizeCertificate(cert) {
    if (!cert || typeof cert.content !== 'string') return { record: cert, stored: false };
    const c = String(cert.content).trim();
    const isPdf = /^JVBERi0/.test(c) || /^%PDF-/.test(c);
    if (!isPdf) return { record: cert, stored: false };
    const b64 = c.startsWith('data:') ? (c.split(',')[1] || '') : c;
    if (!b64) return { record: cert, stored: false };
    ensureDocStore();
    const key = cert.id || cert.docId || cert.vCode;
    const file = docPath(key);
    const rec = Object.assign({}, cert);
    rec.contentPath = '/api/doc-content/' + encodeURIComponent(key);
    if (!fs.existsSync(file)) {
        try {
            const buf = Buffer.from(b64, 'base64');
            fs.writeFileSync(file, buf);
        } catch (e) { console.error('externalizeCertificate failed:', key, e); return { record: cert, stored: false }; }
    }
    // Disk copy verified (pre-existing or just written): persist to the volume,
    // then drop the inline bytes so server-data.json stays small. Inline is kept
    // ONLY when no persistent volume exists (local dev) or the copy failed.
    try {
        if (syncDocFileToVolume(docSafeKey(key) + '.pdf')) delete rec.content;
    } catch {}
    return { record: rec, stored: true };
}
// Apply phase-2 stripping during a GET read: remove the inline base64 backup
// copy once the disk file is confirmed present and DOC_STRIP_INLINE is enabled.
function maybeStripInline(cert) {
    if (!DOC_STRIP_INLINE || !cert || typeof cert.content !== 'string') return cert;
    if (!cert.contentPath) return cert;
    const file = docPath(cert.id || cert.docId || cert.vCode);
    if (!fs.existsSync(file)) return cert; // never lose data if disk file missing
    const out = Object.assign({}, cert);
    delete out.content;
    return out;
}
// Archive LARGE HTML document content to disk (same idea as the PDF-template
// blobs) so server-data.json stays small. Re-injected transparently on read.
// Small docs (< threshold) stay inline; any stale archive is removed on update.
const HTML_DOC_MAX_INLINE = 60000;
function htmlContentPath(key) { return path.join(DOC_STORE_DIR, 'cert-html-' + docSafeKey(key) + '.html'); }
function archiveHtmlContent(cert) {
    if (!cert || typeof cert.content !== 'string') return cert;
    const c = String(cert.content).trim();
    if (/^JVBERi0/.test(c) || /^%PDF-/.test(c)) return cert; // PDFs handled by externalizeCertificate
    const key = docSafeKey(cert.id || cert.docId || cert.vCode || 'doc');
    const file = htmlContentPath(key);
    const out = Object.assign({}, cert);
    if (c.length > HTML_DOC_MAX_INLINE) {
        try {
            ensureDocStore();
            fs.writeFileSync(file, cert.content);
            try { syncDocFileToVolume('cert-html-' + key + '.html'); } catch {}
            out.contentArchived = key;
            delete out.content;
            return out;
        } catch (e) { console.error('archiveHtmlContent failed:', key, e); return cert; }
    }
    if (cert.contentArchived || fs.existsSync(file)) {
        try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch {}
        delete out.contentArchived;
    }
    return out;
}
// Transparency for archived docs: if a record was parked on disk, refill its
// `content` from the archive so every client viewer works unchanged.
function maybeReinjectArchived(rec) {
    if (!rec || !rec.contentArchived) return rec;
    if (typeof rec.content === 'string' && rec.content) return rec;
    const file = htmlContentPath(rec.contentArchived);
    try {
        if (fs.existsSync(file)) {
            const out = Object.assign({}, rec);
            out.content = fs.readFileSync(file, 'utf8');
            return out;
        }
    } catch (e) { console.error('reinject html failed:', rec.id, e); }
    return rec;
}
// ---- Certificate document archive / restore (owner only) ------------------
// Certificate document files live on disk under DOC_STORE_DIR as
//   cert-html-<key>.html   (archived HTML letters)
//   <key>.pdf              (PDF certificates)
// This lets the owner download every certificate document as a single base64
// NDJSON archive, store it off-volume (e.g. on a Pinnacle server), and later
// restore the certificate files only - without touching users, grades,
// sessions, audit logs, or WhatsApp state.
function isCertDocFilename(filename) {
    return certKeyFromFilename(filename) !== null;
}
function certKeyFromFilename(filename) {
    if (filename.startsWith('cert-html-') && filename.endsWith('.html')) return filename.slice(10, -5);
    if (filename.endsWith('.pdf')) return filename.slice(0, -4);
    return null;
}
function buildCertDocIndex() {
    const byKey = new Map();
    const consider = [...(db.certificates || []), ...(db.idCards || []), ...(db.idcards || [])];
    for (const rec of consider) {
        if (!rec || typeof rec !== 'object') continue;
        const keys = [String(rec.id || ''), String(rec.docId || ''), String(rec.vCode || ''), String(rec.contentArchived || '')].filter(Boolean);
        for (const k of keys) { if (!byKey.has(k)) byKey.set(k, rec); }
    }
    return byKey;
}
// List every certificate document file currently on disk under DOC_STORE_DIR.
function listCertDocFiles() {
    const out = [];
    try {
        if (!fs.existsSync(DOC_STORE_DIR)) return out;
        const files = fs.readdirSync(DOC_STORE_DIR).filter(f => isCertDocFilename(f)).sort();
        for (const f of files) {
            try {
                const full = path.join(DOC_STORE_DIR, f);
                const st = fs.statSync(full);
                out.push({ filename: f, key: certKeyFromFilename(f), mime: f.endsWith('.html') ? 'text/html' : 'application/pdf', size: st.size, path: full });
            } catch {}
        }
    } catch {}
    return out;
}
// Lazily externalize the inline PDF of every certificate/idCard record on read,
// so legacy records get a disk copy + contentPath without a full migration job.
// Returns records safe to serialize back to the client. Triggers a saveDB only
// when at least one record was actually updated in the DB.
// Country-aware branding overlay: for a coordinator scoped to a country (or an
// admin previewing a country), the branding record they read must reflect the
// identity of THAT country — brandName, initials, contact phone and postal address.
// The global branding record always remains the base (logos, terms, theme), and
// only the country's own identity fields override it. This makes every document,
// receipt, transcript and ID card generated by a country coordinator read as that
// country's institution, with the coordinator/contact phone on the document.
function applyCountryBranding(user, rec) {
    try {
        if (!rec) return rec;
        const scope = countryScopeOf(user);
        if (!scope) return rec;
        const countriesSetting = (db.settings || []).find(s => s.key === 'countries');
        const countries = countriesSetting ? (countriesSetting.value || countriesSetting) : [];
        const entry = (Array.isArray(countries) ? countries : []).find(c => c && c.name === scope);
        if (!entry) return rec;
        const out = Object.assign({}, rec);
        const globalInitials = (rec && rec.initials) || '';
        if (entry.postalAddress) out.postalAddress = String(entry.postalAddress);
        if (entry.phone) out.phone = String(entry.phone);
        if (entry.brandName) out.schoolName = String(entry.brandName);
        if (entry.initials) out.initials = String(entry.initials);
        out.country = scope;
        out.countryIsOverlay = true;
        // instituteCode is ALWAYS the global Net Foundation initials (e.g. "NF"),
        // regardless of the country's own brand initials (Togo="TG", Uganda="UG").
        // Admission numbers use this global code as their first segment while the
        // country identity lives in the study-center code (e.g. "UNSC").
        out.instituteCode = globalInitials || out.initials || 'NF';
        return out;
    } catch (e) { console.error('applyCountryBranding failed:', e); return rec; }
}

function externalizeStoreRecords(store, rows) {
    if (store !== 'certificates' && store !== 'idCards' && store !== 'idcards') return rows;
    let changed = false;
    const out = [];
    for (const r of rows) {
        if (!r || !r.content) { out.push(maybeReinjectArchived(maybeStripInline(r))); continue; }
        const res = externalizeCertificate(r);
        const gainedPath = !!res.record.contentPath && res.record.contentPath !== r.contentPath;
        if (gainedPath) {
            const idx = db[store].findIndex(x => x === r);
            if (idx >= 0) { db[store][idx] = res.record; changed = true; }
        }
        out.push(maybeReinjectArchived(maybeStripInline(res.record)));
    }
    if (changed) { try { broadcastEvent('db-change', { store }); saveDB(); } catch (e) { console.error('externalizeStoreRecords save failed:', e); } }
    return out;
}
// Heavy settings blobs (PDF templates) live on disk, NOT in server-data.json.
// Transparent to clients: PUT strips template->disk, GET re-injects it.
const SETTINGS_BLOBS = { diplomaPdfConfig: 'template', completionPdfConfig: 'template' };
function settingsBlobPath(key) { return path.join(DOC_STORE_DIR, 'settings-' + docSafeKey(key) + '-template.pdf'); }
function externalizeSettingsRecord(rec) {
    if (!rec || !SETTINGS_BLOBS[rec.key]) return null;
    const field = SETTINGS_BLOBS[rec.key];
    const holder = rec.value && typeof rec.value === 'object' ? rec.value : rec;
    const tpl = holder ? holder[field] : null;
    if (typeof tpl === 'string' && tpl.length > 1000) {
        let buf;
        try { buf = Buffer.from(tpl, 'base64'); } catch (e) { return 'Invalid PDF template encoding. Please re-upload the template.'; }
        if (buf.length < 8 || buf.slice(0, 5).toString('ascii') !== '%PDF-') {
            return 'Uploaded file is not a valid PDF. Please save a real PDF template (e.g. export from Word/Canva) and upload that.';
        }
        try {
            ensureDocStore();
            fs.writeFileSync(settingsBlobPath(rec.key), buf);
            // Keep base64 in DB as persistent source of truth (disk is
            // ephemeral on Railway). Previously we nulled the field and
            // relied solely on disk - a restart wiped the template and
            // `loadGeneratorTemplateBytes` fell through to the "upload
            // template" toast even though the user had saved. We now keep
            // the value so `config.template` remains usable after restarts.
            return null;
        } catch (e) { console.error('externalizeSettingsRecord failed:', rec.key, e); return 'Could not write the PDF template to disk: ' + (e.message || e); }
    } else if (!tpl) {
        try { if (fs.existsSync(settingsBlobPath(rec.key))) fs.unlinkSync(settingsBlobPath(rec.key)); } catch {}
    }
    return null;
}
function injectSettingsBlobs(rec) {
    if (!rec || !SETTINGS_BLOBS[rec.key]) return rec;
    const field = SETTINGS_BLOBS[rec.key];
    const holder = rec.value && typeof rec.value === 'object' ? rec.value : rec;
    if (holder && !holder[field]) {
        try {
            const file = settingsBlobPath(rec.key);
            if (fs.existsSync(file)) {
                const out = Object.assign({}, rec);
                const hv = Object.assign({}, holder);
                hv[field] = fs.readFileSync(file).toString('base64');
                if (out.value && typeof out.value === 'object') out.value = hv;
                else Object.assign(out, hv);
                return out;
            }
        } catch (e) { console.error('injectSettingsBlobs failed:', rec.key, e); }
    }
    return rec;
}
function backfillSettingsBlobs() {
    try {
        if (!Array.isArray(db.settings)) return;
        let changed = false;
        db.settings.forEach((r, i) => {
            if (r && SETTINGS_BLOBS[r.key]) {
                const holder = r.value && typeof r.value === 'object' ? r.value : r;
                if (holder && typeof holder[SETTINGS_BLOBS[r.key]] === 'string' && holder[SETTINGS_BLOBS[r.key]].length > 1000) {
                    externalizeSettingsRecord(r);
                    changed = true;
                }
            }
        });
        if (changed) saveDB();
    } catch (e) { console.error('backfillSettingsBlobs failed:', e); }
}
// One-time (idempotent) migration: move legacy inline PDF bytes to disk +
// volume, then strip them from server-data.json. Only strips when the volume
// copy is confirmed, so data is never at risk. Shrinks the DB for real.
function stripStoredInlineBlobs() {
    try {
        if (!volumeAvailable()) return 0; // local dev: keep inline copies
        let stripped = 0;
        for (const store of ['certificates', 'idCards', 'idcards']) {
            const rows = db[store];
            if (!Array.isArray(rows)) continue;
            for (const r of rows) {
                if (!r || typeof r.content !== 'string') continue;
                const c = r.content.trim();
                if (!(/^JVBERi0/.test(c) || /^%PDF-/.test(c))) continue;
                const key = r.id || r.docId || r.vCode;
                if (!key) continue;
                try {
                    ensureDocStore();
                    const file = docPath(key);
                    if (!fs.existsSync(file)) {
                        const b64 = c.startsWith('data:') ? (c.split(',')[1] || '') : c;
                        if (!b64) continue;
                        fs.writeFileSync(file, Buffer.from(b64, 'base64'));
                    }
                    r.contentPath = '/api/doc-content/' + encodeURIComponent(key);
                    if (syncDocFileToVolume(docSafeKey(key) + '.pdf')) { delete r.content; stripped++; }
                } catch (e) { console.error('stripStoredInlineBlobs failed:', key, e.message); }
            }
        }
        if (stripped) saveDB();
        return stripped;
    } catch (e) { console.error('stripStoredInlineBlobs failed:', e.message); return 0; }
}
const CERT_ID_PREFIX = { diploma: 'DIP', admission: 'ADL', completion: 'CMP', enrollment: 'ENL', recommendation: 'REC', 'fee-statement': 'FEE', transcript: 'TRX', 'final-transcript': 'FTR', certificate: 'CERT' };
function certDocId(cert) {
    const p = (CERT_ID_PREFIX[(cert || {}).type] || 'DOC').toUpperCase();
    return p + '-' + String(Date.now().toString(36)).toUpperCase() + Math.random().toString(36).substr(2, 6).toUpperCase();
}
// Guarantee every document record has a unique Document ID + Verification Code
// so all letters, transcripts, diplomas and certificates can be verified and
// reprinted against institutional records, including legacy rows that were
// saved before document IDs were standardised.
function backfillCertIdentifiers(store, rows) {
    if (store !== 'certificates') return rows;
    let changed = false;
    const out = [];
    for (const r of rows) {
        if (!r) { out.push(r); continue; }
        let rec = r;
        if (!rec.docId) { rec = Object.assign({}, rec, { docId: certDocId(rec) }); changed = true; }
        if (!rec.vCode) { rec = Object.assign({}, rec, { vCode: 'V-' + Math.random().toString(36).substr(2,4).toUpperCase() + '-' + Math.random().toString(36).substr(2,4).toUpperCase() }); changed = true; }
        if (changed && rec !== r) {
            const idx = db[store].findIndex(x => x === r);
            if (idx >= 0) { db[store][idx] = rec; }
        }
        out.push(rec);
    }
    if (changed) { try { broadcastEvent('db-change', { store }); saveDB(); } catch (e) { console.error('backfillCertIdentifiers save failed:', e); } }
    return out;
}
function certVerifyCode() {
    return 'V-' + Math.random().toString(36).substr(2, 4).toUpperCase() + '-' + Math.random().toString(36).substr(2, 4).toUpperCase();
}
const DOC_IDENTITY_STORES = new Set(['certificates', 'idCards', 'idcards']);
// Document ID + Verification Code are the IMMUTABLE identity of an issued
// document. Once a record exists, its docId/vCode can never change and can
// never be dropped by an update, reprint, upgrade or legacy payload. New
// records that somehow arrive without identifiers get them minted at WRITE
// time (never left to be invented later on a read), so every stored document
// permanently verifies against what was printed on it.
function preserveDocIdentity(store, incoming, existing) {
    if (!DOC_IDENTITY_STORES.has(store) || !incoming || typeof incoming !== 'object') return incoming;
    if (existing) {
        if (existing.docId) incoming.docId = String(existing.docId);
        if (existing.vCode) incoming.vCode = String(existing.vCode);
    }
    if (!incoming.docId) incoming.docId = certDocId(incoming);
    if (!incoming.vCode) incoming.vCode = certVerifyCode();
    return incoming;
}

// SSE clients for real-time updates
const sseClients = [];
// Diagnostic stamp: event name + how many clients it was delivered to. Lets us
// prove whether a broadcast reached anyone instead of guessing from the browser.
let __lastBroadcast = null;
// Public maintenance-status subscribers (login screen has no session token)
const maintClients = [];
function broadcastMaintenance(active) {
    try {
        const m = getMaintenanceSetting();
        const info = getMaintenanceScheduleInfo(m, Date.now());
        const scheduledActive = !!info.active;
        const msg = `event: maintenance\ndata: ${JSON.stringify({ active: !!active, scheduledEnabled: !!m.scheduledEnabled, scheduledStart: info.start ? new Date(info.start).toISOString() : null, scheduledEnd: info.end ? new Date(info.end).toISOString() : null, scheduledActive: scheduledActive, recurrence: info.recurrence || 'one-time' })}\n\n`;
        for (const list of [sseClients, maintClients]) {
            for (let i = list.length - 1; i >= 0; i--) {
                const client = list[i];
                if (!client.res.writableEnded) {
                    try { client.res.write(msg); } catch {}
                } else {
                    list.splice(i, 1);
                }
            }
        }
    } catch (e) {}
}

// WebSocket server for discussions
let wss = null;
const wsClients = new Map(); // courseId -> Set of { ws, userId, userName, userRole }

// ---- Crash-safe data layer with auto-backup -------------------------------
// The database lives as ONE FILE PER STORE under db-stores/, with append-only
// JSON Lines archives for the log stores. It used to be a single 33 MB
// server-data.json that was re-serialised, rewritten, copied to the volume and
// copied AGAIN as a backup on every save: roughly 600 ms of blocked event
// loop and ~100 MB of I/O per change. That is what makes a busy exam hall
// crawl. Per-store files mean a change rewrites only the store that changed,
// so a submitted paper costs a few kilobytes instead of megabytes.
//
// DB_STORAGE=single restores the old single-file behaviour (kill switch).
const DB_FILE = path.join(DATA_ROOT, 'server-data.json');
const DB_VOLUME_PATH = '/data/server-data.json'; // Railway volume path
const DB_TEMP = DB_FILE + '.tmp';
const DB_BACKUP = path.join(DATA_ROOT, 'server-data.backup.json');
const DB_BACKUP_DIR = path.join(DATA_ROOT, 'server-data-backups');
const MAX_BACKUPS = 20;

// ---- Per-store persistence -------------------------------------------------
const STORE_DIR = path.join(DATA_ROOT, 'db-stores');
const VOLUME_STORE_DIR = '/data/db-stores';
const LOG_DIR = path.join(DATA_ROOT, 'db-logs');
const VOLUME_LOG_DIR = '/data/db-logs';
const DB_STORAGE_MODE = String(process.env.DB_STORAGE || 'files').toLowerCase() === 'single' ? 'single' : 'files';
// A log store only ever grows and is read as a "recent window". The window is
// kept in the store file; everything that rolls out of it is kept FOREVER in
// an append-only archive, so the audit trail is never truncated by a restart.
const LOG_STORES = {
    audit:           { window: 1000, archive: 'audit' },
    alerts:          { window: 1000, archive: 'alerts' },
    whatsappLog:     { window: 500,  archive: 'whatsapp-log' },
    analyticsEvents: { window: 500,  archive: 'analytics-events' },
    // Every sign-in attempt (success, failure, or refused by the single-device
    // rule) with the country the request came from - kept even when that country
    // is not one of the configured ones. Read by the Analytics screen.
    loginEvents:     { window: 3000, archive: 'login-events' },
    smsLog:          { window: 500,  archive: 'sms-log' }
};
// Runtime-only keys are rebuilt on boot and must never reach the disk.
const RUNTIME_DB_KEYS = ['__countryIndex'];

function ensureDir(dir) {
    try { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); } catch {}
}
function ensureBackupDir() { ensureDir(DB_BACKUP_DIR); }

function readJSON(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

// Atomic write: write to temp file, then rename (atomic on same filesystem).
function atomicWriteFile(file, content) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, content, 'utf8');
    for (let retries = 0; retries < 15; retries++) {
        try { fs.renameSync(tmp, file); return true; }
        catch (e) {
            if (e.code !== 'EPERM' && e.code !== 'EBUSY') throw e;
            if (retries < 14) { const start = Date.now(); while (Date.now() - start < 200) { /* spin */ } }
        }
    }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    console.error('atomicWriteFile: rename failed after 15 retries: ' + file);
    return false;
}

// Always mirror the live data back to the Railway volume so it never goes stale.
const _volumeMirrorWarned = {};
function mirrorFileToVolume(file, volumeDir) {
    try {
        ensureDir(volumeDir);
        fs.copyFileSync(file, path.join(volumeDir, path.basename(file)));
    } catch (e) {
        // A missing/unwritable volume must not be noisy: warn once per
        // directory, then carry on writing to the local copy.
        if (!_volumeMirrorWarned[volumeDir]) {
            _volumeMirrorWarned[volumeDir] = true;
            process.stderr.write('DB_VOLUME_SYNC_FAILED: ' + e.message + '\n');
        }
    }
}
function syncToVolume() {
    try {
        if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, DB_VOLUME_PATH);
    } catch (e) { process.stderr.write('DB_VOLUME_SYNC_FAILED: ' + e.message + '\n'); }
}

// ---- Store files -----------------------------------------------------------
// The store name is encoded so it survives the filesystem untouched and can
// always be read back exactly as it was written.
function storeFileName(store) { return encodeURIComponent(String(store)) + '.json'; }
function storeNameFromFile(file) {
    const raw = file.replace(/\.json$/, '');
    try { return decodeURIComponent(raw); } catch { return raw; }
}
function storeFilePath(store) { return path.join(STORE_DIR, storeFileName(store)); }
function isLogStore(store) { return Object.prototype.hasOwnProperty.call(LOG_STORES, store); }

// Write ONE store to its own file and mirror it to the volume.
function writeStoreFile(store, value) {
    if (DB_STORAGE_MODE !== 'files') return false;
    try {
        ensureDir(STORE_DIR);
        const file = storeFilePath(store);
        const ok = atomicWriteFile(file, JSON.stringify(value));
        if (ok) mirrorFileToVolume(file, VOLUME_STORE_DIR);
        return ok;
    } catch (e) { console.error('writeStoreFile failed (' + store + '): ' + e.message); return false; }
}

// ---- Append-only archive for the log stores --------------------------------
// The archive is the durable home of the entries that rolled out of the
// recent window. It is only ever appended to, never rewritten, and it is split
// into ordered segments so the history always reads oldest -> newest.
const MAX_LOG_SEGMENT_BYTES = 8 * 1024 * 1024;
function logArchiveDir(store) { return path.join(LOG_DIR, LOG_STORES[store].archive); }
function logArchiveSegments(store) {
    try {
        return fs.readdirSync(logArchiveDir(store)).filter(f => f.endsWith('.jsonl')).sort();
    } catch { return []; }
}
function appendLogArchive(store, records) {
    if (DB_STORAGE_MODE !== 'files' || !records || !records.length) return;
    try {
        const dir = logArchiveDir(store);
        ensureDir(dir);
        const segs = logArchiveSegments(store);
        let name = segs.length ? segs[segs.length - 1] : '0001.jsonl';
        // Start a new segment when the current one has grown large, so a
        // segment is never rewritten and the order is never disturbed.
        try {
            if (segs.length && fs.statSync(path.join(dir, name)).size > MAX_LOG_SEGMENT_BYTES) {
                name = String(segs.length + 1).padStart(4, '0') + '.jsonl';
            }
        } catch {}
        const target = path.join(dir, name);
        fs.appendFileSync(target, records.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
        mirrorFileToVolume(target, path.join(VOLUME_LOG_DIR, LOG_STORES[store].archive));
    } catch (e) { console.error('log archive append failed (' + store + '): ' + e.message); }
}
// A deleted record is recorded as a tombstone so it cannot come back when the
// archive is replayed at boot.
function tombstoneLogArchive(store, record) {
    if (DB_STORAGE_MODE !== 'files' || !record) return;
    try { appendLogArchive(store, [{ __tombstone: true, id: record.id || null, at: Date.now() }]); }
    catch (e) { /* keep going - the record is still gone from the window */ }
}
// Remove every archived entry of a log store (an explicit instruction).
function clearLogArchive(store) {
    if (DB_STORAGE_MODE !== 'files') return;
    try {
        const dir = logArchiveDir(store);
        for (const f of logArchiveSegments(store)) {
            try { fs.unlinkSync(path.join(dir, f)); } catch {}
            try { fs.unlinkSync(path.join(VOLUME_LOG_DIR, LOG_STORES[store].archive, f)); } catch {}
        }
    } catch {}
}
// The newest `want` entries of a log archive, with tombstoned ids removed.
function readLogArchiveTail(store, want) {
    const dir = logArchiveDir(store);
    const entries = [];
    const dead = new Set();
    for (const seg of logArchiveSegments(store)) {
        let raw = '';
        try { raw = fs.readFileSync(path.join(dir, seg), 'utf8'); } catch { continue; }
        for (const line of raw.split('\n')) {
            const t = line.trim();
            if (!t) continue;
            let rec = null;
            try { rec = JSON.parse(t); } catch { continue; }
            if (!rec || typeof rec !== 'object') continue;
            if (rec.__tombstone) { if (rec.id) dead.add(String(rec.id)); continue; }
            entries.push(rec);
        }
    }
    const alive = entries.filter(r => !(r && r.id && dead.has(String(r.id))));
    return want > 0 ? alive.slice(Math.max(0, alive.length - want)) : alive;
}

// ---- Dirty-store tracking --------------------------------------------------
// Every write to a store is tracked automatically, so a save can never miss a
// change and can never rewrite a store that did not change.
const _dirtyStores = new Set();
// Lazy lookup indexes (users, students, alumni, centres, regions, courses …).
// They are rebuilt only after their backing store changes, which removes the
// repeated full-store scans from authentication, learner scoping and drip sync.
const _lookupCaches = Object.create(null);
function invalidateLookupCaches(store) {
    if (!store) {
        for (const k of Object.keys(_lookupCaches)) delete _lookupCaches[k];
        return;
    }
    const s = String(store);
    delete _lookupCaches[s];
    const prefix = s + ':';
    for (const k of Object.keys(_lookupCaches)) {
        if (k.indexOf(prefix) === 0) delete _lookupCaches[k];
    }
}
function markStoreDirty(store) {
    const s = String(store || '');
    if (!s || RUNTIME_DB_KEYS.indexOf(s) >= 0) return;
    _dirtyStores.add(s);
    invalidateLookupCaches(s);
}
// A record can also be edited in place (rec.field = x) without replacing the
// array element, so the records themselves are tracked too. The proxies are
// created lazily - only for the records that are actually read.
const _recordProxyCache = new WeakMap();   // raw record -> proxy
const _recordRaw = new WeakMap();          // proxy -> raw record
const _storeRaw = new WeakMap();           // store-array proxy -> raw array
function wrapRecord(rec, store) {
    if (!rec || typeof rec !== 'object') return rec;
    if (_recordRaw.has(rec)) return rec;                 // already a proxy
    const cached = _recordProxyCache.get(rec);
    if (cached) return cached;
    const proxy = new Proxy(rec, {
        set(t, k, v) { markStoreDirty(store); t[k] = v; return true; },
        deleteProperty(t, k) { markStoreDirty(store); delete t[k]; return true; }
    });
    _recordProxyCache.set(rec, proxy);
    _recordRaw.set(proxy, rec);
    return proxy;
}
function wrapStoreValue(store, value) {
    if (!Array.isArray(value)) return value;
    // Never wrap an array that is already a tracked store array. A handler that
    // reassigns a store to itself (e.g. `db.x = db.x || []`) would otherwise
    // stack one proxy on top of another on every pass, until Reflect.get blew
    // the call stack and the store could no longer be read or saved at all.
    if (_storeRaw.has(value)) return value;
    const proxy = new Proxy(value, {
        get(target, prop) {
            const v = Reflect.get(target, prop);
            // Element access hands out the tracked record.
            if (typeof prop === 'string' && /^(0|[1-9][0-9]*)$/.test(prop)) return wrapRecord(v, store);
            return v;
        },
        set(target, prop, val) {
            markStoreDirty(store);
            // Keep the raw record in the array so it is never wrapped twice.
            const raw = (val && typeof val === 'object' && _recordRaw.has(val)) ? _recordRaw.get(val) : val;
            return Reflect.set(target, prop, raw);
        },
        deleteProperty(target, prop) { markStoreDirty(store); return Reflect.deleteProperty(target, prop); }
    });
    _storeRaw.set(proxy, value);
    return proxy;
}
function wrapDBObject(raw) {
    const target = {};
    if (raw && typeof raw === 'object') {
        Object.keys(raw).forEach(k => { target[k] = wrapStoreValue(k, raw[k]); });
    }
    return new Proxy(target, {
        set(t, k, v) { markStoreDirty(k); t[k] = wrapStoreValue(k, v); return true; },
        deleteProperty(t, k) { markStoreDirty(k); delete t[k]; return true; }
    });
}

// ---- Lazy lookup indexes ---------------------------------------------------
// Authentication, learner scoping and drip updates run on every request. These
// indexes turn their repeated full-store linear scans into O(1) lookups while
// keeping the exact first-match semantics of the old find() calls.
function _userIndex() {
    let idx = _lookupCaches.users;
    if (idx) return idx;
    const byUsername = new Map();
    const byLower = new Map();
    const byId = new Map();
    const byStudentId = new Map();
    for (const u of (db.users || [])) {
        if (!u) continue;
        const un = String(u.username == null ? '' : u.username);
        if (un && !byUsername.has(un)) byUsername.set(un, u);
        const low = un.toLowerCase();
        if (low && !byLower.has(low)) byLower.set(low, u);
        if (u.id != null) {
            const id = String(u.id);
            if (id && !byId.has(id)) byId.set(id, u);
        }
        if (u.studentId != null) {
            const sid = String(u.studentId);
            if (sid) {
                let arr = byStudentId.get(sid);
                if (!arr) byStudentId.set(sid, arr = []);
                arr.push(u);
            }
        }
    }
    idx = { byUsername, byLower, byId, byStudentId };
    _lookupCaches.users = idx;
    return idx;
}
function findUserByUsername(username, opts) {
    const key = String(username == null ? '' : username);
    if (!key) return null;
    const idx = _userIndex();
    if (opts && opts.ci) {
        return idx.byUsername.get(key) || idx.byLower.get(key.toLowerCase()) || null;
    }
    return idx.byUsername.get(key) || null;
}
function findUsersByStudentId(studentId) {
    const key = String(studentId == null ? '' : studentId);
    if (!key) return [];
    return _userIndex().byStudentId.get(key) || [];
}
function _studentIndex() {
    let idx = _lookupCaches.students;
    if (idx) return idx;
    const order = new WeakMap();
    const maps = {
        byId: new Map(), byAdmission: new Map(), byPhone: new Map(),
        byEmailLower: new Map(), byNameLower: new Map()
    };
    const add = (map, key, s) => {
        if (key == null) return;
        const k = String(key);
        if (!k) return;
        let arr = map.get(k);
        if (!arr) map.set(k, arr = []);
        arr.push(s);
    };
    let i = 0;
    for (const s of (db.students || [])) {
        if (!s) { i++; continue; }
        order.set(s, i++);
        add(maps.byId, s.id, s);
        add(maps.byAdmission, s.admissionNumber, s);
        add(maps.byPhone, s.phone, s);
        if (s.email) add(maps.byEmailLower, String(s.email).toLowerCase(), s);
        if (s.name) add(maps.byNameLower, String(s.name).trim().toLowerCase(), s);
    }
    idx = Object.assign({ order }, maps);
    _lookupCaches.students = idx;
    return idx;
}
function _firstStudent(idx, lists, predicate) {
    let best = null;
    let bestOrder = Infinity;
    for (const list of lists) {
        if (!list) continue;
        for (const s of list) {
            const pos = idx.order.get(s);
            if (best && pos >= bestOrder) continue;
            if (!predicate || predicate(s)) { best = s; bestOrder = pos; }
        }
    }
    return best || null;
}
function findStudentById(id) {
    if (id == null || id === '') return null;
    const list = _studentIndex().byId.get(String(id));
    return list && list.length ? list[0] : null;
}
function findStudentByAdmission(admissionNumber) {
    if (admissionNumber == null || admissionNumber === '') return null;
    const list = _studentIndex().byAdmission.get(String(admissionNumber));
    return list && list.length ? list[0] : null;
}
function findStudentByPhone(phone, opts) {
    if (phone == null || phone === '') return null;
    const idx = _studentIndex();
    const list = idx.byPhone.get(String(phone));
    if (!list || !list.length) return null;
    const needActive = !!(opts && opts.excludePending);
    return _firstStudent(idx, [list], needActive ? (s => s.status !== 'pending') : null);
}
function findStudentByEmail(email) {
    if (!email) return null;
    const list = _studentIndex().byEmailLower.get(String(email).toLowerCase());
    return list && list.length ? list[0] : null;
}
function findStudentByLoginKeys(keys, predicate) {
    const idx = _studentIndex();
    const lists = [];
    for (const k of (keys || [])) {
        if (!k || !k.type) continue;
        if (k.type === 'id') lists.push(idx.byId.get(String(k.value)));
        else if (k.type === 'admission') lists.push(idx.byAdmission.get(String(k.value)));
        else if (k.type === 'phone') lists.push(idx.byPhone.get(String(k.value)));
        else if (k.type === 'email') lists.push(idx.byEmailLower.get(String(k.value).toLowerCase()));
    }
    return _firstStudent(idx, lists, predicate || null);
}
function _alumniIndex() {
    let idx = _lookupCaches.alumni;
    if (idx) return idx;
    const byId = new Map();
    const byStudentOrId = new Map();
    const byAnyLogin = new Map();
    const byPhone9 = new Map();
    const byNameLower = new Map();
    for (const a of (db.alumni || [])) {
        if (!a) continue;
        const addFirst = (map, key) => {
            if (key == null) return;
            const k = String(key);
            if (k && !map.has(k)) map.set(k, a);
        };
        addFirst(byId, a.id);
        addFirst(byStudentOrId, a.studentId);
        addFirst(byStudentOrId, a.id);
        [a.id, a.studentId, a.admissionNumber, a.phone].forEach(v => addFirst(byAnyLogin, v));
        if (a.email) addFirst(byAnyLogin, String(a.email).toLowerCase());
        if (a.phone) {
            const digits = String(a.phone).replace(/[^0-9]/g, '').slice(-9);
            if (digits) addFirst(byPhone9, digits);
        }
        if (a.name) {
            const k = String(a.name).trim().toLowerCase();
            if (k) {
                let arr = byNameLower.get(k);
                if (!arr) byNameLower.set(k, arr = []);
                arr.push(a);
            }
        }
    }
    idx = { byId, byStudentOrId, byAnyLogin, byPhone9, byNameLower };
    _lookupCaches.alumni = idx;
    return idx;
}
function findRecordByIdCached(store, id) {
    if (id == null || id === '') return null;
    const cacheKey = String(store) + ':id';
    let map = _lookupCaches[cacheKey];
    if (!map) {
        map = new Map();
        for (const r of (db[store] || [])) {
            if (!r || r.id == null) continue;
            const k = String(r.id);
            if (k && !map.has(k)) map.set(k, r);
        }
        _lookupCaches[cacheKey] = map;
    }
    return map.get(String(id)) || null;
}
function findCenterById(id) {
    return findRecordByIdCached('studyCenters', id);
}
function findRegionById(id) {
    return findRecordByIdCached('regions', id);
}
function findCourseById(id) {
    return findRecordByIdCached('courses', id);
}
function findLessonById(id) {
    return findRecordByIdCached('lessons', id);
}
function findExamById(id) {
    return findRecordByIdCached('exams', id);
}
function findQuizById(id) {
    return findRecordByIdCached('quizzes', id);
}

// The database as it should be written to disk (runtime caches removed).
function persistableDB() {
    const out = {};
    for (const k of Object.keys(db)) {
        if (RUNTIME_DB_KEYS.indexOf(k) >= 0) continue;
        out[k] = db[k];
    }
    return out;
}

// Keep only the most recent entries of a log store in memory; the rest is
// moved into the append-only archive.
function trimLogStore(store) {
    const cfg = LOG_STORES[store];
    if (!cfg) return;
    const rows = db[store];
    if (!Array.isArray(rows) || rows.length <= cfg.window) return;
    const overflow = rows.slice(0, rows.length - cfg.window);
    db[store] = rows.slice(rows.length - cfg.window);
    appendLogArchive(store, overflow);
}

// ---- Backups ----------------------------------------------------------------
// A full backup used to be written on every save (another 33 MB). It is now
// written on a timer and on shutdown, which is what a backup is for.
const FULL_BACKUP_INTERVAL_MS = 15 * 60 * 1000;
let _lastFullBackup = 0;
function pruneBackups() {
    try {
        const files = fs.readdirSync(DB_BACKUP_DIR)
            .filter(f => f.startsWith('server-data.') && f.endsWith('.json'))
            .sort().reverse();
        if (files.length > MAX_BACKUPS) {
            files.slice(MAX_BACKUPS).forEach(f => {
                try { fs.unlinkSync(path.join(DB_BACKUP_DIR, f)); } catch {}
            });
        }
    } catch {}
}
// The backup is assembled from the store files instead of from one huge
// in-memory string, so building it never blocks the event loop. It is written
// as a stream, so even a very large database never needs a second copy in
// memory.
function listStoreEntries() {
    const entries = [];
    let files = [];
    try { files = fs.readdirSync(STORE_DIR).filter(f => f.endsWith('.json')).sort(); } catch {}
    for (const f of files) {
        const name = storeNameFromFile(f);
        if (RUNTIME_DB_KEYS.indexOf(name) >= 0) continue;
        entries.push([name, path.join(STORE_DIR, f)]);
    }
    return entries;
}
function writeChunk(stream, chunk) {
    return new Promise((resolve, reject) => {
        const onError = err => { stream.off('drain', onDrain); reject(err); };
        const onDrain = () => { stream.off('error', onError); resolve(); };
        stream.once('error', onError);
        if (stream.write(chunk)) { stream.off('error', onError); resolve(); }
        else stream.once('drain', onDrain);
    });
}
async function writeFullBackup() {
    let out = null;
    try {
        ensureBackupDir();
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupPath = path.join(DB_BACKUP_DIR, 'server-data.' + stamp + '.json');
        const tmpPath = backupPath + '.tmp';
        out = fs.createWriteStream(tmpPath, { encoding: 'utf8' });
        await writeChunk(out, '{');
        let first = true;
        for (const [name, file] of listStoreEntries()) {
            let content = '';
            try { content = await fs.promises.readFile(file, 'utf8'); } catch { continue; }
            await writeChunk(out, (first ? '' : ',') + JSON.stringify(name) + ':' + content);
            first = false;
        }
        await writeChunk(out, '}');
        await new Promise((resolve, reject) => {
            out.once('error', reject);
            out.end(err => (err ? reject(err) : resolve()));
        });
        out = null;
        try { fs.renameSync(tmpPath, backupPath); } catch { /* keep the tmp copy */ }
        // The single "latest good" copy the boot fallback reads.
        await fs.promises.copyFile(backupPath, DB_BACKUP);
        pruneBackups();
    } catch (e) {
        console.error('full backup failed: ' + e.message);
        try { if (out) out.destroy(); } catch {}
    }
}
function scheduleFullBackup() {
    if (DB_STORAGE_MODE === 'single') return;   // single mode backs up on every save
    const now = Date.now();
    if (now - _lastFullBackup < FULL_BACKUP_INTERVAL_MS) return;
    _lastFullBackup = now;
    setTimeout(() => { try { writeFullBackup(); } catch (e) { /* logged inside */ } }, 1500);
}

// ---- Reading the store files ----------------------------------------------
// The Railway volume is the durable copy, so it wins - exactly as the old boot
// copied /data/server-data.json over the local file.
function prepareFileStorage() {
    ensureDir(STORE_DIR);
    ensureDir(LOG_DIR);
    try {
        if (fs.existsSync(VOLUME_STORE_DIR)) {
            for (const f of fs.readdirSync(VOLUME_STORE_DIR)) {
                if (!f.endsWith('.json')) continue;
                try { fs.copyFileSync(path.join(VOLUME_STORE_DIR, f), path.join(STORE_DIR, f)); } catch {}
            }
        }
    } catch {}
    try {
        if (fs.existsSync(VOLUME_LOG_DIR)) {
            for (const store of Object.keys(LOG_STORES)) {
                const archive = LOG_STORES[store].archive;
                const volDir = path.join(VOLUME_LOG_DIR, archive);
                if (!fs.existsSync(volDir)) continue;
                ensureDir(path.join(LOG_DIR, archive));
                for (const f of fs.readdirSync(volDir)) {
                    if (!f.endsWith('.jsonl')) continue;
                    try { fs.copyFileSync(path.join(volDir, f), path.join(LOG_DIR, archive, f)); } catch {}
                }
            }
        }
    } catch {}
}
function loadStoresFromDisk() {
    const out = {};
    let files = [];
    try { files = fs.readdirSync(STORE_DIR).filter(f => f.endsWith('.json')); } catch {}
    for (const f of files) {
        const data = readJSON(path.join(STORE_DIR, f));
        // A store may hold any JSON value (most hold a list, some a settings
        // object). Only an unreadable file is skipped.
        if (data === null || data === undefined) continue;
        const name = storeNameFromFile(f);
        // Runtime caches are rebuilt on boot and must never be read back.
        if (RUNTIME_DB_KEYS.indexOf(name) >= 0) continue;
        out[name] = data;
    }
    // A log store keeps its recent window in the store file; the older entries
    // live in the append-only archive and are NOT loaded back into memory -
    // the screens read the recent window, exactly as before.
    for (const store of Object.keys(LOG_STORES)) {
        if (!Object.prototype.hasOwnProperty.call(out, store)) {
            // No window file (fresh or recovered): take the newest entries from
            // the archive so the history is not lost.
            out[store] = readLogArchiveTail(store, LOG_STORES[store].window);
        }
    }
    return out;
}
// One-off: split the old single-file database into store files.
function migrateLegacyToStores(legacy) {
    const written = [];
    for (const store of Object.keys(legacy)) {
        if (RUNTIME_DB_KEYS.indexOf(store) >= 0) continue;
        const value = legacy[store];
        if (isLogStore(store)) {
            const cfg = LOG_STORES[store];
            const rows = Array.isArray(value) ? value : [];
            const overflow = rows.length > cfg.window ? rows.slice(0, rows.length - cfg.window) : [];
            const window = rows.length > cfg.window ? rows.slice(rows.length - cfg.window) : rows;
            if (overflow.length) appendLogArchive(store, overflow);
            writeStoreFile(store, window);
        } else {
            writeStoreFile(store, value);
        }
        written.push(store);
    }
    return written;
}

// Atomic write (legacy single-file mode): write to temp file, then rename.
function safeWriteJSON(data) {
    const json = JSON.stringify(data);
    try {
        // Write to temp file first
        fs.writeFileSync(DB_TEMP, json, 'utf8');
        // No verify re-read: it doubled every save's I/O (read + full re-parse
        // on the event loop) and serializer output needs no validation.
        // Atomic rename with retry (AV may lock temp file temporarily)
        let renamed = false;
        for (let retries = 0; retries < 15; retries++) {
            try { fs.renameSync(DB_TEMP, DB_FILE); renamed = true; break; } catch (e) {
                if (e.code !== 'EPERM' && e.code !== 'EBUSY') throw e;
                if (retries < 14) { const start = Date.now(); while (Date.now() - start < 200) { /* spin */ } }
            }
        }
        if (!renamed) { console.error('safeWriteJSON: rename failed after 15 retries'); try { if (fs.existsSync(DB_TEMP)) fs.unlinkSync(DB_TEMP); } catch {} return false; }
        // Keep the Railway volume in sync so data is never lost on redeploy
        syncToVolume();
        // Create timestamped backup asynchronously (non-blocking)
        ensureBackupDir();
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupPath = path.join(DB_BACKUP_DIR, 'server-data.' + stamp + '.json');
        fs.writeFile(backupPath, json, 'utf8', err => {
            if (err) console.error('Backup write error:', err);
            pruneBackups();
        });
        return true;
    } catch (e) {
        console.error('safeWriteJSON error:', e);
        // Clean up temp file on failure
        try { if (fs.existsSync(DB_TEMP)) fs.unlinkSync(DB_TEMP); } catch {}
        return false;
    }
}

// Load DB with multi-level fallback
// Strip runtime-only keys from a freshly loaded DB object. Always-on safety:
// if a previous process ever persisted db.__countryIndex (Maps flattened to {}),
// discard it so buildCountryIndex() rebuilds valid Maps instead of returning
// the stale corrupt object and throwing mid-request.
function purgeRuntimeCaches(obj) {
    if (obj && typeof obj === 'object') {
        try { delete obj.__countryIndex; } catch {}
    }
}
// The old single-file reader. It stays as the migration source and as the
// fallback chain for a database that has never been split.
function loadLegacyDB() {
    const sources = [
        { file: DB_VOLUME_PATH, label: 'volume' },
        { file: DB_FILE, label: 'main' },
        { file: DB_BACKUP, label: 'backup' },
    ];
    // Add timestamped backups (most recent first)
    try {
        ensureBackupDir();
        const backups = fs.readdirSync(DB_BACKUP_DIR)
            .filter(f => f.startsWith('server-data.') && f.endsWith('.json'))
            .sort()
            .reverse()
            .slice(0, 5);
        backups.forEach(f => sources.push({ file: path.join(DB_BACKUP_DIR, f), label: f }));
    } catch {}
    // In pkg mode, fall back to snapshot-bundled server-data.json
    if (process.pkg && ROOT !== DATA_ROOT) {
        sources.push({ file: path.join(ROOT, 'server-data.json'), label: 'snapshot' });
    }
    // Final fallback: shipped seed template (never real data) so a fresh deploy
    // without a volume starts empty instead of overwriting with a stale snapshot.
    try {
        const seedPath = path.join(DATA_ROOT, 'server-data.seed.json');
        if (fs.existsSync(seedPath)) sources.push({ file: seedPath, label: 'seed' });
    } catch {}
    // Main file first, with retries: transient locks (AV scanners briefly hold
    // the file on Windows) are the most common cause of a first-read failure
    // on a healthy file. A flaky read must never trigger a fallback overwrite.
    for (let attempt = 0; attempt < 4; attempt++) {
        const main = readJSON(DB_FILE);
        if (main && typeof main === 'object' && !Array.isArray(main)) {
            if (attempt > 0) process.stderr.write('DB_MAIN_RECOVERED_AFTER_RETRY attempt=' + attempt + '\n');
            purgeRuntimeCaches(main);
            return main;
        }
        if (attempt < 3) { const s = Date.now(); while (Date.now() - s < 150) {} }
    }
    // Main is missing or unreadable after retries: walk the remaining fallbacks
    // (volume, backup, timestamped, seed). A fallback becomes the new main ONLY
    // if there is no main file to protect or it is genuinely newer — a stale
    // backup must never silently overwrite a newer main file. Otherwise boot
    // from it in memory and shout, preserving the file for forensics.
    for (const { file, label } of sources) {
        if (label === 'main') continue;
        const data = readJSON(file);
        if (data && typeof data === 'object' && !Array.isArray(data)) {
            console.log('DB loaded from fallback: ' + label);
            purgeRuntimeCaches(data);
            if (shouldAdoptFallback(DB_FILE, file, label)) {
                safeWriteJSON(data);
            } else {
                process.stderr.write('DB_FALLBACK_NOT_ADOPTED: kept existing main file; running from ' + label + ' in memory. INVESTIGATE before next restart.\n');
            }
            return data;
        }
    }
    console.error('All data sources corrupted! Starting with empty DB.');
    return { mpesaSettings: {}, mpesaTransactions: [] };
}

// The database is read from the store files. When they do not exist yet the
// old single file is migrated into them, once.
// One-off: split the old single-file database into store files. The legacy
// object is released as soon as the files are written, so the migration never
// needs two copies of the database in memory at the same time.
function migrateLegacyFileToStores() {
    let legacy = null;
    try {
        legacy = loadLegacyDB();
        if (!legacy || typeof legacy !== 'object') return 0;
        const written = migrateLegacyToStores(legacy);
        process.stderr.write('DB_MIGRATED_TO_STORE_FILES: ' + written.length + ' stores\n');
        // Keep the old file for forensics, but never read it again.
        try { if (fs.existsSync(DB_FILE)) fs.renameSync(DB_FILE, DB_FILE + '.pre-split'); } catch {}
        return written.length;
    } finally {
        legacy = null;   // let the garbage collector reclaim it before the read back
    }
}
function loadDB() {
    if (DB_STORAGE_MODE === 'files') {
        try {
            prepareFileStorage();
            // The database is only "present" when a store file exists. An
            // empty store directory means this is a first run and the old
            // single file has to be migrated.
            let storeFiles = [];
            try { storeFiles = fs.readdirSync(STORE_DIR).filter(f => f.endsWith('.json')); } catch {}
            if (storeFiles.length) {
                const stores = loadStoresFromDisk();
                if (Object.keys(stores).length) return stores;
            }
        } catch (e) {
            process.stderr.write('DB_STORE_LOAD_FAILED: ' + e.message + ' - falling back to the single-file database\n');
        }
        try {
            if (migrateLegacyFileToStores()) {
                const stores = loadStoresFromDisk();
                if (Object.keys(stores).length) return stores;
            }
        } catch (e) {
            process.stderr.write('DB_STORE_MIGRATION_FAILED: ' + e.message + ' - using the single-file database\n');
        }
        return loadLegacyDB() || { mpesaSettings: {}, mpesaTransactions: [] };
    }
    return loadLegacyDB() || { mpesaSettings: {}, mpesaTransactions: [] };
}
// Adopt a fallback as the new main file ONLY when it cannot destroy newer
// data: main missing, or fallback genuinely newer. Seed templates (empty by
// design) never overwrite an existing main file.
function shouldAdoptFallback(mainFile, fallbackFile, label) {
    try {
        if (!fs.existsSync(mainFile)) return true;
        if (label === 'seed') return false;
        const mainStat = fs.statSync(mainFile);
        const fbStat = fs.statSync(fallbackFile);
        return fbStat.mtimeMs > mainStat.mtimeMs;
    } catch { return false; }
}

// Copy database from volume before first load. In per-store mode the volume
// already holds the store files (prepareFileStorage copies them), so the
// single-file copy is only needed as the migration source.
try {
    if (DB_STORAGE_MODE === 'files') {
        prepareFileStorage();
        let hasStores = false;
        try { hasStores = fs.readdirSync(STORE_DIR).some(f => f.endsWith('.json')); } catch {}
        if (!hasStores && fs.existsSync(DB_VOLUME_PATH)) {
            fs.copyFileSync(DB_VOLUME_PATH, DB_FILE);
            process.stderr.write('DB_COPIED_FROM_VOLUME\n');
        }
    } else if (fs.existsSync(DB_VOLUME_PATH)) {
        fs.copyFileSync(DB_VOLUME_PATH, DB_FILE);
        process.stderr.write('DB_COPIED_FROM_VOLUME\n');
    }
} catch (e) { process.stderr.write('DB_VOLUME_COPY_FAILED: ' + e.message + '\n'); }
// On startup, create a safety backup of whatever file exists
try {
    ensureBackupDir();
    if (fs.existsSync(DB_FILE)) {
        const content = fs.readFileSync(DB_FILE, 'utf8');
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.writeFileSync(path.join(DB_BACKUP_DIR, 'boot-' + stamp + '.json'), content, 'utf8');
    }
} catch {}

// ---- End crash-safe data layer ----
const STUDENT_SSE_STORES = new Set([
    'students', 'courses', 'lessons', 'notes', 'quizzes', 'exams', 'enrollments',
    'alumniEnrollments', 'examRegistrations', 'quizRegistrations', 'submissions',
    'attendance', 'grades', 'payments', 'retakeRequests', 'seating',
    'courseCompletions', 'lessonCompletions', 'lessonUnlocks', 'alumni',
    'meetings', 'waivers', 'events', 'feeAgreements', 'studyCenters', 'settings',
    'regions', 'announcements', 'tickets', 'borrows', 'borrowings', 'books', 'library',
    'bookCategories', 'musicRegistrations', 'musicAssignments', 'musicTeachers',
    'musicClasses', 'questionBank', 'categories', 'programs', 'manuals'
]);
// Per-learner stores: a change is only relevant to the affected student(s).
// Staff still receive every signal so admin screens stay live.
const LEARNER_TARGETED_STORES = new Set([
    'students', 'payments', 'grades', 'submissions', 'attendance', 'enrollments',
    'alumniEnrollments', 'examRegistrations', 'quizRegistrations', 'retakeRequests',
    'lessonCompletions', 'lessonUnlocks', 'courseCompletions', 'feeAgreements',
    'waivers', 'seating', 'borrows', 'tickets'
]);
function sseClientIsStudent(client) {
    const u = client && (client.user || client);
    const role = u && (u.role || (u.user && u.user.role));
    return String(role || '') === 'student';
}
function sseClientUsername(client) {
    const u = client && (client.user || client);
    return String((u && (u.username || (u.user && u.user.username))) || client && client.username || '');
}
function _dbChangeAllowedForStudent(data) {
    if (!data || typeof data !== 'object') return true;
    if (data.store) return STUDENT_SSE_STORES.has(String(data.store));
    if (Array.isArray(data.stores)) return data.stores.some(s => STUDENT_SSE_STORES.has(String(s)));
    return true;
}
function broadcastEvent(event, data, filter) {
    // `filter(client)` decides who receives this payload. It exists so private
    // records (staff <-> student messages) are pushed ONLY to the people who own
    // them, instead of being broadcast to every signed-in browser.
    let delivered = 0;
    let defaultJson = null;
    const encodeDefault = () => {
        if (defaultJson === null) {
            try {
                const s = JSON.stringify(data);
                defaultJson = s === undefined ? 'undefined' : s;
            } catch (e) { defaultJson = 'null'; }
        }
        return defaultJson;
    };
    const isDbChange = event === 'db-change';
    for (let i = sseClients.length - 1; i >= 0; i--) {
        const client = sseClients[i];
        if (client.res.writableEnded) { sseClients.splice(i, 1); continue; }
        let payload = data;
        let encoded = null;
        if (filter) {
            let ok = false;
            try { ok = !!filter(client, data); } catch (e) { ok = false; }
            if (!ok) continue;
            if (typeof filter.payload === 'function') {
                try { payload = filter.payload(client, data); } catch (e) { continue; }
                if (payload === data) encoded = encodeDefault();
                else {
                    try {
                        const s = JSON.stringify(payload);
                        encoded = s === undefined ? 'undefined' : s;
                    } catch (e) { continue; }
                }
            } else {
                encoded = encodeDefault();
            }
        } else {
            // Students only need the stores their own screens use. Skipping
            // staff-only stores here keeps irrelevant changes off learner tabs.
            if (isDbChange && sseClientIsStudent(client) && !_dbChangeAllowedForStudent(data)) continue;
            encoded = encodeDefault();
        }
        try { client.res.write('event: ' + event + '\ndata: ' + encoded + '\n\n'); delivered++; } catch (e) {}
    }
    __lastBroadcast = { event: event, delivered: delivered, at: Date.now() };
}

// Push the changed row along with the event so the client can update its screen
// from what it already has, instead of refetching (one round-trip is ~700ms here).
function broadcastStoreChange(store, record, action) {
    const payload = { store: store, action: action || (record ? 'upsert' : 'change') };
    if (record) payload.record = record;
    broadcastEvent('db-change', payload);
}

// Resolve the login username(s) linked to a learner record. Student sessions
// are keyed by users.username (often the phone number), while records carry a
// student id, admission number or phone. The cache lookups make this cheap.
function _learnerUsernamesForRecord(rec, store) {
    const out = new Set();
    if (!rec || typeof rec !== 'object') return out;
    const addUsername = (v) => {
        if (v == null) return;
        const key = String(v).trim();
        if (!key) return;
        const hit = findUserByUsername(key, { ci: true });
        if (hit && hit.username != null) out.add(String(hit.username).toLowerCase());
        else out.add(key.toLowerCase());
    };
    if (rec.username != null) addUsername(rec.username);
    if (rec.userId != null) {
        const hit = findUserByUsername(rec.userId, { ci: true });
        if (hit && hit.username != null) out.add(String(hit.username).toLowerCase());
    }
    const sids = new Set();
    if (rec.studentId != null) sids.add(String(rec.studentId));
    if (store === 'students' && rec.id != null) sids.add(String(rec.id));
    for (const sid of sids) {
        if (!sid) continue;
        for (const u of findUsersByStudentId(sid)) addUsername(u.username);
        const direct = findUserByUsername(sid, { ci: true });
        if (direct) addUsername(direct.username);
        const stu = findStudentById(sid) || findStudentByAdmission(sid);
        if (stu) {
            const aliasKeys = new Set([
                stu.id, stu.admissionNumber, stu.phone, stu.email, stu.username
            ].filter(v => v != null && v !== '').map(String));
            for (const key of aliasKeys) {
                for (const u of findUsersByStudentId(key)) addUsername(u.username);
                const directUser = findUserByUsername(key, { ci: true });
                if (directUser) addUsername(directUser.username);
            }
        }
    }
    if (rec.studentPhone) {
        const hit = findUserByUsername(rec.studentPhone, { ci: true });
        if (hit) addUsername(hit.username);
    }
    return out;
}
function broadcastLearnerChange(store, records, opts) {
    const storeName = String(store || '');
    const payload = { store: storeName };
    if (!LEARNER_TARGETED_STORES.has(storeName)) return broadcastEvent('db-change', payload);
    const list = Array.isArray(records) ? records : (records ? [records] : []);
    const targets = new Set();
    let unresolved = list.length === 0;
    for (const rec of list) {
        const names = _learnerUsernamesForRecord(rec, storeName);
        if (!names.size) unresolved = true;
        names.forEach(n => targets.add(n));
    }
    // Unknown/legacy record shapes fall back to the broad signal so no learner
    // misses an update. A brand-new student with no login yet has no student
    // audience, so only staff need that signal.
    const unresolvedToAll = !(opts && opts.unresolvedToAll === false) && storeName !== 'students';
    if (unresolved && unresolvedToAll) return broadcastEvent('db-change', payload);
    const filter = function (c) {
        if (!sseClientIsStudent(c)) return true;
        if (!STUDENT_SSE_STORES.has(storeName)) return false;
        return targets.has(sseClientUsername(c).toLowerCase());
    };
    broadcastEvent('db-change', payload, filter);
}
function broadcastStoreSignal(store, records, opts) {
    if (LEARNER_TARGETED_STORES.has(String(store))) return broadcastLearnerChange(store, records, opts);
    return broadcastEvent('db-change', { store });
}

// Private store: only the sender and the recipient receive the row itself.
function broadcastPrivateChange(store, record, usernames) {
    const allow = new Set((usernames || []).filter(Boolean).map(String));
    const filter = function (c) {
        const un = (c.user && c.user.username) || c.username || '';
        return allow.has(String(un));
    };
    filter.payload = function () { return { store: store, action: 'upsert', record: record }; };
    broadcastEvent('db-change', filter.payload(), filter);
}

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.mp4': 'video/mp4',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip'
};

const COMPRESSIBLE = ['.html', '.css', '.js', '.json', '.svg', '.txt', '.xml'];

// ---------------------------------------------------------------------------
// Static file allowlist
//
// The app directory is also the HTTP document root, so every file that ships
// with the deployment used to be downloadable by anyone: server.js, the live
// database (server-data.json), package.json, railway.json, the Dockerfile and
// so on. Nothing outside this allowlist is served any more - an unknown path
// is a 404, exactly as if the file did not exist.
// ---------------------------------------------------------------------------

// Top-level documents the browser may fetch.
const PUBLIC_HTML_FILES = new Set([
    '/index.html',
    '/maintenance.html',
    '/student-manual.html',
    '/coordinator-manual.html',
    '/admin-manual.html',
    '/assistant-admin-manual.html',
    '/staff-manual.html'
]);

// Asset directories whose contents are public. Only the listed file types are
// served from them.
const PUBLIC_ASSET_DIRS = [
    { prefix: '/css/', exts: ['.css'] },
    { prefix: '/js/', exts: ['.js'] },
    { prefix: '/js/face-models/', exts: ['.json', ''] }, // face-api tiny detector model (manifest + shard)
    { prefix: '/manual-screenshots/', exts: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'] }
];

function isPublicStaticAsset(url) {
    if (!url) return false;
    // Normalise: no query string, no traversal, single leading slash.
    let p = String(url).split('?')[0].split('#')[0];
    try { p = decodeURIComponent(p); } catch { return false; }
    if (p.indexOf('..') !== -1) return false;
    if (p[0] !== '/') return false;
    if (PUBLIC_HTML_FILES.has(p)) return true;
    for (const dir of PUBLIC_ASSET_DIRS) {
        if (p.indexOf(dir.prefix) !== 0) continue;
        const rel = p.slice(dir.prefix.length);
        if (!rel || rel.indexOf('/') !== -1) continue; // no nested directories
        const ext = path.extname(rel).toLowerCase();
        if (dir.exts.indexOf(ext) !== -1) return true;
    }
    return false;
}

function compress(res, data, contentType) {
    const accept = res.getHeader('Accept-Encoding') || '';
    if (accept.includes('gzip') && data.length > 512) {
        zlib.gzip(data, { level: 6 }, (err, result) => {
            if (!err) {
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Content-Length', result.length);
                res.end(result);
            } else {
                res.setHeader('Content-Length', data.length);
                res.end(data);
            }
        });
    } else {
        res.setHeader('Content-Length', data.length);
        res.end(data);
    }
}

// Cache for frequently accessed files
const fileCache = new Map();
const MAX_CACHE_SIZE = 10 * 1024 * 1024; // 10MB
let cacheSize = 0;

// Rendered HTML pages (index and manuals) used to be rebuilt from the 205 KB
// template for every visitor. That is cheap in CPU but expensive in origin
// work when a link is shared and thousands of people arrive at once. Keep the
// rendered page (and its gzipped copy) in memory, keyed by everything that can
// change it, and let Cloudflare serve it for a short window. A branding or
// maintenance-message change produces a new key immediately.
const renderedPageCache = new Map();
const PAGE_CACHE_MAX_ENTRIES = 24;
const PAGE_EDGE_MAX_AGE = 30;
// Keep the stale window short. A long stale-while-revalidate made Railway's
// edge keep serving the old page for minutes after maintenance mode or branding
// changed. 30s still absorbs bursts without hiding an emergency switch.
const PAGE_EDGE_STALE = 30;

function pageCacheEtag(key) {
    return '"' + crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 24) + '"';
}

function sendInjectedPage(res, req, html, etag, entry) {
    const accept = String((req && req.headers && req.headers['accept-encoding']) || '');
    const inm = String((req && req.headers && req.headers['if-none-match']) || '');
    const noStore = !!(entry && entry.noStore);
    const cacheValue = noStore
        ? 'no-store, max-age=0'
        : 'public, max-age=' + PAGE_EDGE_MAX_AGE + ', stale-while-revalidate=' + PAGE_EDGE_STALE;
    const cdnValue = noStore
        ? 'no-store'
        : 'public, max-age=' + PAGE_EDGE_MAX_AGE + ', stale-while-revalidate=' + PAGE_EDGE_STALE;
    const headers = {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': cacheValue,
        'CDN-Cache-Control': cdnValue,
        'ETag': etag,
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'Referrer-Policy': 'strict-origin-when-cross-origin'
    };
    if (inm && inm.split(',').map(s => s.trim()).indexOf(etag) !== -1) {
        res.writeHead(304, headers);
        return res.end();
    }
    const gzipWanted = html.length > 2048 && /\bgzip\b/i.test(accept);
    if (gzipWanted) {
        headers['Vary'] = 'Accept-Encoding';
        if (entry && entry.gz) {
            headers['Content-Encoding'] = 'gzip';
            headers['Content-Length'] = entry.gz.length;
            res.writeHead(200, headers);
            return res.end(entry.gz);
        }
        return zlib.gzip(Buffer.from(html, 'utf8'), { level: 9 }, (err, gz) => {
            if (err || res.headersSent) {
                headers['Content-Length'] = Buffer.byteLength(html, 'utf8');
                res.writeHead(200, headers);
                return res.end(html);
            }
            if (entry) entry.gz = gz;
            headers['Content-Encoding'] = 'gzip';
            headers['Content-Length'] = gz.length;
            res.writeHead(200, headers);
            res.end(gz);
        });
    }
    headers['Content-Length'] = Buffer.byteLength(html, 'utf8');
    res.writeHead(200, headers);
    res.end(html);
}

// A static asset is safe to cache forever only when its URL carries a version
// (either ?v=... or the /name.123.js form). The generated index/manual pages
// use their own short edge cache and ETag instead (see sendInjectedPage).
function isVersionedAssetRequest(req, url) {
    const raw = (req && req.url) || url || '';
    return /[?&]v=[^&]+/.test(raw) || /\.\d+\.(?:css|js)(?:[?#]|$)/i.test(raw);
}

function appendVary(res, value) {
    const cur = String(res.getHeader('Vary') || '');
    if (!cur) { res.setHeader('Vary', value); return; }
    if (cur.toLowerCase().split(',').map(v => v.trim()).indexOf(value.toLowerCase()) === -1) {
        res.setHeader('Vary', cur + ', ' + value);
    }
}

// Persist a freshly compressed asset so the next request is served straight
// from disk. In-flight paths are tracked so a burst of first requests does not
// queue the same multi-megabyte write repeatedly.
const gzipWriteInFlight = new Set();
function persistGzip(gzPath, buf) {
    if (!gzPath || gzipWriteInFlight.has(gzPath)) return;
    gzipWriteInFlight.add(gzPath);
    fs.writeFile(gzPath, buf, err => {
        gzipWriteInFlight.delete(gzPath);
        if (err) console.error('persistGzip failed (' + gzPath + '): ' + err.message);
    });
}

function setAssetCacheHeaders(res, opts) {
    const versioned = !!opts.versioned;
    const isCode = !!opts.isCode;
    const longLived = !!opts.longLived;
    if (isCode) {
        if (versioned) {
            // The filename/query changes with every deploy, so this is safe.
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            res.setHeader('CDN-Cache-Control', 'public, max-age=31536000, immutable');
        } else {
            // Unversioned code must be revalidated, never served stale.
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('CDN-Cache-Control', 'no-store');
        }
    } else {
        const secs = longLived ? 604800 : 3600;
        res.setHeader('Cache-Control', 'public, max-age=' + secs);
        res.setHeader('CDN-Cache-Control', 'public, max-age=' + secs);
    }
    // Compressed and identity responses are different representations.
    appendVary(res, 'Accept-Encoding');
}

function serveCachedFile(res, filePath, url, req) {
    const isBundle = url.includes('bundle.js');
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';
    const skipGzip = ['.png', '.jpg', '.jpeg', '.gif', '.ico', '.woff', '.woff2', '.ttf', '.eot', '.svg'].includes(ext);
    const isCode = isBundle || ext === '.css' || ext === '.js';
    const versioned = isVersionedAssetRequest(req, url);
    const acceptEncoding = (req && req.headers) ? req.headers['accept-encoding'] || '' : '';
    const wantsGzip = acceptEncoding.includes('gzip');
    
    // Serve pre-compressed .gz if available and fresh (avoids runtime gzip cost)
    const gzPath = filePath + '.gz';
    let gzFresh = false;
    if (wantsGzip && !skipGzip && fs.existsSync(gzPath)) {
        try {
            const srcMtime = fs.statSync(filePath).mtimeMs;
            const gzMtime = fs.statSync(gzPath).mtimeMs;
            gzFresh = gzMtime >= srcMtime;
        } catch { gzFresh = false; }
    }
    if (gzFresh) {
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Encoding', 'gzip');
        setAssetCacheHeaders(res, { versioned, isCode, longLived: skipGzip });
        const stat = fs.statSync(gzPath);
        const cacheKey = gzPath + '|' + stat.mtimeMs + '|' + stat.size;
        const cached = fileCache.get(cacheKey);
        if (cached) {
            res.setHeader('Content-Length', cached.length);
            return res.end(cached);
        }
        return fs.readFile(gzPath, (err, data) => {
            if (err) {
                if (!res.headersSent) res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
                return res.end(res.headersSent ? '' : '404 Not Found');
            }
            cacheFile(cacheKey, data);
            res.setHeader('Content-Length', data.length);
            res.end(data);
        });
    }
    
    fs.readFile(filePath, (err, data) => {
        if (err) {
            if (res.headersSent) return;
            res.writeHead(404, { 'Content-Type': 'text/html' });
            return res.end('<h2>404</h2>');
        }
        
        if (res.headersSent) return;
        res.setHeader('Content-Type', mime);
        setAssetCacheHeaders(res, { versioned, isCode, longLived: skipGzip });
        
        if (!skipGzip && wantsGzip && data.length > 512) {
            zlib.gzip(data, { level: 9 }, (err, result) => {
                if (err || res.headersSent) {
                    res.setHeader('Content-Length', data.length);
                    res.end(data);
                } else {
                    // Keep a pre-compressed copy next to the asset. Production
                    // images also run scripts/precompress.js at build time, so
                    // this is mainly a first-request safety net for local/OTA
                    // deployments.
                    persistGzip(gzPath, result);
                    res.setHeader('Content-Encoding', 'gzip');
                    res.setHeader('Content-Length', result.length);
                    res.end(result);
                }
            });
        } else {
            res.setHeader('Content-Length', data.length);
            res.end(data);
        }
    });
}

function cacheFile(cacheKey, data) {
    if (data.length > 1024 * 1024) return;
    const prev = fileCache.get(cacheKey);
    if (prev) cacheSize = Math.max(0, cacheSize - prev.length);
    if (cacheSize + data.length > MAX_CACHE_SIZE) {
        fileCache.clear();
        cacheSize = 0;
    }
    fileCache.set(cacheKey, data);
    cacheSize += data.length;
}


// Online user tracking â€” heartbeat every 30s, expires after 90s
const onlineUsers = new Map();
function cleanOnlineUsers() {
    const cutoff = Date.now() - 90000;
    for (const [user, ts] of onlineUsers) if (ts < cutoff) onlineUsers.delete(user);
}
setInterval(cleanOnlineUsers, 30000);

let db = wrapDBObject(loadDB());

// ---- Settings record cache -------------------------------------------------
// Authorisation reads the same handful of settings records on every API call
// (the admin tab switches, the assistant switches, the active grading scale).
// A linear scan of the store per check is wasted work, so those records are
// cached and the cache is dropped whenever the settings store is written.
const settingsRecordCache = new Map();
let _activeGradeScaleKey = null;
function settingRecord(key) {
    if (settingsRecordCache.has(key)) return settingsRecordCache.get(key);
    const rec = (db.settings || []).find(s => s && s.key === key) || null;
    settingsRecordCache.set(key, rec);
    return rec;
}
function settingValue(key) {
    const rec = settingRecord(key);
    return rec ? (rec.value !== undefined ? rec.value : rec) : null;
}
function invalidateSettingsCache() {
    settingsRecordCache.clear();
    _activeGradeScaleKey = null;
}

// ---- The owner (the author of the system) --------------------------------
// One account, created from the environment so that no credential is ever
// stored in the repository. The owner IS an admin, with two extra powers:
// deciding which tabs the overall admin may open, and running the owner-only
// security actions. Authorisation always sees the role 'admin', so no
// existing admin check has to change; the extra powers travel with isOwner.
function ownerUsername() {
    const env = String(process.env.OWNER_USERNAME || '').trim();
    if (env) return env;
    const cacheKey = 'settings:ownerRecord';
    let rec = _lookupCaches[cacheKey];
    if (rec === undefined) {
        rec = (db.settings || []).find(s => s.key === 'owner') || null;
        _lookupCaches[cacheKey] = rec;
    }
    const v = rec ? (rec.value || rec) : null;
    return v && v.username ? String(v.username) : '';
}
function isOwnerUser(user) {
    if (!user) return false;
    const u = user.user || user;
    if (u.role === 'owner' || u.isOwner) return true;
    const name = ownerUsername();
    return !!name && String(u.username || '').toLowerCase() === name.toLowerCase();
}
// The primary admin account is recoverable only by the owner. The Users screen
// hides its reset button from everyone else; this helper lets the API enforce
// the same rule even when the button is bypassed.
function isPrimaryAdminUsername(username) {
    return String(username || '').trim().toLowerCase() === 'admin';
}
// Only the owner and the overall administrator may issue OFFICIAL / FINAL
// documents. Coordinators and assistants may still issue their own letters.
// RULE OF THUMB: the owner is the overall authority. The owner always holds
// every privilege the administrator holds, and more; an administrator is
// subordinate to the owner. Every "is this an admin?" checkpoint must therefore
// admit the owner too. Use this helper instead of comparing role strings.
function hasAdminPrivileges(user) {
    if (!user) return false;
    const u = user.user || user;
    return u.role === 'admin' || u.role === 'owner' || u.isOwner === true || isOwnerUser(user);
}
// Kept as the historical name used by the document/delete gates.
function isOwnerOrAdminUser(user) { return hasAdminPrivileges(user); }
// Destructive operations (deleting lessons, students, courses, or any other
// record) are reserved for the owner and the overall administrator. Staff roles
// can still create and edit, but never remove data through the API.
function canDeleteData(user) { return hasAdminPrivileges(user); }
function asAuthorisedUser(u) {
    if (!u) return u;
    // A stored role of 'owner' is the usual shape, but an account whose
    // username is the configured owner must also carry the owner flag even if
    // its record says 'admin'. This keeps the extra owner powers intact no
    // matter how the record was created or promoted.
    if (u.role === 'owner' || u.isOwner === true || isOwnerUser(u)) {
        return Object.assign({}, u, { role: 'admin', isOwner: true });
    }
    return u;
}
function mustChangePassword(user) {
    if (!user) return false;
    const u = user.user || user;
    return !!u.mustChangePassword;
}

// Which tab owns which store. This is the app's own store->tab mapping (the
// one the assistant access control already used) plus the extra stores the
// overall admin's tabs own. The owner uses it to decide which tabs the admin
// may open: a tab that is switched off removes the WRITE access behind it on
// the server. Reads stay available so features that depend on them (the
// login screen, the grade scale, the transcript) keep working.
const STORE_TO_TAB = {
    students: 'students', courses: 'courses', lessons: 'lessons', attendance: 'attendance',
    grades: 'grades', exams: 'exams', manuals: 'manuals', staff: 'staff',
    payments: 'finance', income: 'finance', expenses: 'finance', fees: 'finance', invoices: 'finance',
    hostel: 'hostel', hostels: 'hostel', borrows: 'hostel',
    library: 'library', inventory: 'inventory', alumni: 'alumni',
    alumniEnrollments: 'alumni',
    certificates: 'certificates', events: 'events', whatsapp: 'whatsapp', whatsappTemplates: 'whatsapp', whatsappLog: 'whatsapp',
    audit: 'audit', idcards: 'idcards', idCards: 'idcards', questions: 'questions', quizzes: 'quizzes',
    submissions: 'submissions', notes: 'notes', portal: 'portal', pending: 'pending',
    tickets: 'tickets', progress: 'progress', settings: 'settings', verify: 'verify', reprint: 'reprint',
    discussions: 'discussions', regions: 'regions', communication: 'communication', messages: 'messages',
    sms: 'sms', smsLog: 'sms', smsSettings: 'sms', chapel: 'chapel', graduation: 'graduation',
    users: 'users', counters: 'counters', studyCenters: 'regions', studyCenter: 'regions'
};
// The admin's own tabs own a few stores the assistant's list does not cover.
const ADMIN_STORE_TO_TAB = Object.assign({}, STORE_TO_TAB, {
    media: 'media', mediaUploads: 'media', lessonFiles: 'media',
    books: 'library', library: 'library',
    meetings: 'meetings', meeting: 'meetings',
    examRegistrations: 'exams', quizRegistrations: 'quizzes',
    questionBank: 'questions', courseCompletions: 'certificates',
    analyticsEvents: 'analytics', notifications: 'messages',
    whatsappOutbox: 'whatsapp', whatsappRuns: 'whatsapp',
    smsTemplates: 'sms', transcriptVerifications: 'verify',
    lessonCompletions: 'progress', pendingRegistrations: 'pending',
    hostels: 'hostel', auditTrail: 'audit'
});
function adminTabBlocked(store) {
    const acc = settingValue('adminAccess');
    if (!acc || typeof acc !== 'object') return false;
    const tab = ADMIN_STORE_TO_TAB[store];
    if (tab && acc[tab] === false) return true;
    if (FINANCIAL_STORES.has(store) && acc['finance'] === false) return true;
    return false;
}

// The owner account is created once, from the environment.
function bootstrapOwner() {
    const uname = String(process.env.OWNER_USERNAME || '').trim();
    const upw = String(process.env.OWNER_BOOTSTRAP_PASSWORD || '');
    const disp = String(process.env.OWNER_DISPLAY_NAME || '').trim() || 'Owner';
    if (!uname || !upw) return;
    const users = db.users || (db.users = []);
    const owner = users.find(u => u.role === 'owner');
    if (owner) {
        // The owner already exists: the bootstrap password is only used when
        // that owner has no password yet.
        if (!owner.password && String(owner.username || '').toLowerCase() === uname.toLowerCase()) {
            owner.password = hashPassword(upw);
            saveDB();
            process.stderr.write('OWNER_BOOTSTRAP: first password set for ' + uname + '\n');
        }
        return;
    }
    const existing = users.find(u => String(u.username || '').toLowerCase() === uname.toLowerCase());
    if (existing) {
        existing.role = 'owner';
        existing.status = 'active';
        saveDB();
        process.stderr.write('OWNER_BOOTSTRAP: promoted "' + uname + '" to owner\n');
        return;
    }
    users.push({
        username: uname, password: hashPassword(upw), name: disp, role: 'owner',
        status: 'active', createdAt: new Date().toISOString()
    });
    saveDB();
    process.stderr.write('OWNER_BOOTSTRAP: created the owner account "' + uname + '". Remove OWNER_BOOTSTRAP_PASSWORD from the environment now.\n');
}

const SAVE_DEBOUNCE_MS = 500;
const SAVE_MAX_WAIT_MS = 2500;
// Stores that receive very frequent small progress updates (lesson reading /
// video tracking). They are still written without data loss, just coalesced so
// a busy hour cannot rewrite the whole store on every heartbeat.
const STORE_FLUSH_MIN_MS = { lessonCompletions: 5000 };
const _lastStoreFlushAt = Object.create(null);
const _storeRetryAfter = Object.create(null);
let _saveTimer = null;
let _saveTimerDueAt = 0;
let _saveFirstDirtyAt = 0;
function _armSaveTimer(dueAt) {
    if (_saveTimer) {
        if (_saveTimerDueAt && _saveTimerDueAt <= dueAt) return;
        clearTimeout(_saveTimer);
    }
    const wait = Math.max(0, Number(dueAt) - Date.now());
    _saveTimerDueAt = Date.now() + wait;
    _saveTimer = setTimeout(() => {
        _saveTimer = null;
        _saveTimerDueAt = 0;
        flushStores(false);
    }, wait);
    if (_saveTimer && typeof _saveTimer.unref === 'function') _saveTimer.unref();
}
function _earliestReadyStore(now) {
    let allWaiting = _dirtyStores.size > 0;
    let earliest = Infinity;
    for (const store of _dirtyStores) {
        const waitUntil = Math.max(
            _storeRetryAfter[store] || 0,
            (_lastStoreFlushAt[store] || 0) + (STORE_FLUSH_MIN_MS[store] || 0)
        );
        if (waitUntil <= now) { allWaiting = false; break; }
        if (waitUntil < earliest) earliest = waitUntil;
    }
    return allWaiting ? earliest : 0;
}
function saveDB() {
    const now = Date.now();
    if (!_saveFirstDirtyAt) _saveFirstDirtyAt = now;
    const waitingUntil = _earliestReadyStore(now);
    const dueAt = waitingUntil || Math.min(now + SAVE_DEBOUNCE_MS, _saveFirstDirtyAt + SAVE_MAX_WAIT_MS);
    _armSaveTimer(dueAt);
}
function flushDB() {
    if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
    _saveTimerDueAt = 0;
    _saveFirstDirtyAt = 0;
    flushStores(true);
}
// Write the stores that changed - and only those.
function flushStores(force) {
    const _flushStarted = process.hrtime.bigint();
    if (DB_STORAGE_MODE === 'single') {
        safeWriteJSON(db);
        _saveFirstDirtyAt = 0;
        _perfRecordDbFlush(Number(process.hrtime.bigint() - _flushStarted) / 1e6, 1);
        return;
    }
    const stores = Array.from(_dirtyStores);
    const now = Date.now();
    let written = 0;
    let retryDueAt = 0;
    for (const store of stores) {
        if (RUNTIME_DB_KEYS.indexOf(store) >= 0) { _dirtyStores.delete(store); continue; }
        const minMs = force ? 0 : (STORE_FLUSH_MIN_MS[store] || 0);
        const last = _lastStoreFlushAt[store] || 0;
        if (minMs && now - last < minMs) {
            retryDueAt = Math.max(retryDueAt, last + minMs);
            continue;
        }
        const retryAfter = force ? 0 : (_storeRetryAfter[store] || 0);
        if (retryAfter > now) {
            retryDueAt = Math.max(retryDueAt, retryAfter);
            continue;
        }
        if (isLogStore(store)) { try { trimLogStore(store); } catch (e) { console.error('trimLogStore failed: ' + e.message); } }
        const ok = writeStoreFile(store, db[store]);
        if (ok) {
            _dirtyStores.delete(store);
            delete _storeRetryAfter[store];
            _lastStoreFlushAt[store] = Date.now();
            written++;
        } else {
            // Keep the store dirty and back off before retrying instead of
            // silently dropping the change. Force flushes (shutdown/restore)
            // still attempt the write immediately.
            const retryAt = Date.now() + 2000;
            _storeRetryAfter[store] = retryAt;
            retryDueAt = Math.max(retryDueAt, retryAt);
        }
    }
    if (retryDueAt) {
        _saveFirstDirtyAt = _dirtyStores.size ? Date.now() : 0;
        _armSaveTimer(Math.max(retryDueAt, Date.now() + 50));
    } else if (_dirtyStores.size) {
        // A store was marked during the pass: make sure its save is scheduled.
        _saveFirstDirtyAt = Date.now();
        saveDB();
    } else {
        _saveFirstDirtyAt = 0;
    }
    if (written) scheduleFullBackup();
    _perfRecordDbFlush(Number(process.hrtime.bigint() - _flushStarted) / 1e6, written);
}
process.on('exit', flushDB);
// Railway (and every sane supervisor) stops a container with SIGTERM. Without
// this handler the last few hundred milliseconds of writes would be lost.
process.on('SIGTERM', () => { try { flushDB(); } catch {} process.exit(0); });
process.on('SIGINT', () => { flushDB(); process.exit(); });

// ---- Guarantee every learner has a working login -------------------------
// A student must ALWAYS have an online account: username = the registered
// phone number, password = the admission number. The browser tries to create
// it when a student is enrolled or approved, but that path can silently be
// skipped or blocked (a country coordinator may not write the users store, a
// name clash used to suppress creation, a dropped request, an approval that
// half-completed). This runs on the SERVER at the moment the student record
// is written, so registration reliably yields a login no matter who registered
// the student or how the browser behaved. It is idempotent and only ever
// repairs what is safe: an existing, deliberately set password is never reset.
const LOGIN_STUDENT_STATUSES = new Set(['active', 'admitted', 'enrolled', 'graduated', 'alumni']);
function ensureStudentLoginAccount(student) {
    try {
        if (!student || typeof student !== 'object') return null;
        if (student.testAccount) return null;
        const status = String(student.status || '').toLowerCase();
        if (!LOGIN_STUDENT_STATUSES.has(status)) return null;
        const phone = String(student.phone || '').trim();
        const adm = String(student.admissionNumber || '').trim();
        if (!phone || !adm) return null;
        if (!Array.isArray(db.users)) db.users = [];
        const users = db.users;
        const phoneLower = phone.toLowerCase();
        let user = users.find(u => u && student.id != null && String(u.studentId) === String(student.id))
            || users.find(u => u && String(u.username || '').toLowerCase() === phoneLower);
        if (!user) {
            user = {
                username: phone,
                password: hashPassword(adm),
                name: student.name || '',
                role: 'student',
                status: 'active',
                studentId: student.id,
                createdAt: new Date().toISOString()
            };
            users.push(user);
            auditLog('account-auto-created', 'user', { username: phone, studentId: student.id }, 'system');
            saveDB();
            return user;
        }
        // An account already exists. Repair only what is unambiguously broken;
        // never touch a password the learner or an admin has set on purpose.
        if (user.role === 'student') {
            let changed = false;
            if (student.id != null && !user.studentId) { user.studentId = student.id; changed = true; }
            if (!user.password) { user.password = hashPassword(adm); changed = true; }
            if (user.status === 'pending' || !user.status) { user.status = 'active'; changed = true; }
            if (changed) saveDB();
        }
        return user;
    } catch (e) {
        try { console.error('ensureStudentLoginAccount failed:', e && e.message); } catch {}
        return null;
    }
}

// One-time boot stamp: every stored document record must already carry its
// immutable docId/vCode so a later read can never invent new identifiers and
// invalidate printed documents. Runs once on start (and only saves when some
// legacy record had to be fixed).
function stampDocIdentifiersAtBoot() {
    try {
        let changed = false;
        for (const store of docStoreNames()) {
            const rows = db[store];
            if (!Array.isArray(rows)) continue;
            for (let i = 0; i < rows.length; i++) {
                const r = rows[i];
                if (!r || typeof r !== 'object') continue;
                const before = JSON.stringify(r.docId || null) + '\u0000' + JSON.stringify(r.vCode || null);
                preserveDocIdentity(store, r, {
                    docId: r.docId || null,
                    vCode: r.vCode || null
                });
                const after = JSON.stringify(r.docId || null) + '\u0000' + JSON.stringify(r.vCode || null);
                if (before !== after) changed = true;
            }
        }
        if (changed) { try { flushDB(); } catch (e) { console.error('stampDocIdentifiersAtBoot save failed:', e); } }
    } catch (e) { console.error('stampDocIdentifiersAtBoot failed:', e.message); }
}
function docStoreNames() {
    return ['certificates', 'idCards', 'idcards'];
}
try { stampDocIdentifiersAtBoot(); } catch (e) { console.error('boot doc-id stamp failed:', e); }

// ---- Stored results follow the ACTIVE grading scale ----------------------
// A stored result keeps its score; the letter and the grade points are
// re-derived from that score under the scale the institution uses now. The
// run happens once at boot, it is idempotent (a second run finds nothing to
// change) and it is recorded in the audit trail. A mark that is not a plain
// letter (a competency mark such as "PASS") is left exactly as it is.
function normaliseStoredGradeScale() {
    try {
        const scale = activeGradeScaleServer();
        const changed = [];
        for (const g of (db.grades || [])) {
            if (!g || typeof g !== 'object') continue;
            const score = Number(g.score);
            if (!Number.isFinite(score) || score < 0 || score > 100) continue;
            const letter = String(g.grade == null ? '' : g.grade).trim();
            if (!/^[A-F][+-]?$/i.test(letter)) continue;   // not a scale letter
            const band = gradeBandForScore(score);
            if (letter === band.grade && Number(g.gpa) === band.gpa) continue;
            g.grade = band.grade;
            g.gpa = band.gpa;
            changed.push({ id: g.id, score: score, grade: band.grade });
        }
        if (!changed.length) return 0;
        auditLog('normalised', 'grades', { count: changed.length, scale: scale.label }, 'system');
        try { flushDB(); } catch (e) { console.error('grade normalisation save failed:', e); }
        process.stderr.write('GRADE_SCALE_NORMALISED: ' + changed.length + ' stored result(s) re-derived from the active scale\n');
        return changed.length;
    } catch (e) { console.error('normaliseStoredGradeScale failed:', e.message); return 0; }
}

// ---- CORS ------------------------------------------------------------------
// Only trusted origins may call the API from a browser. The live site is
// same-origin (browsers send no Origin header for it); the development app
// runs on http://localhost:8080. Extra origins can be added with the
// CORS_ALLOWED_ORIGINS environment variable (comma separated). A request from
// any other origin simply receives no CORS grant, so the browser blocks it.
const CORS_ALLOWED = String(process.env.CORS_ALLOWED_ORIGINS || 'http://localhost:8080,http://127.0.0.1:8080')
    .split(',').map(o => o.trim().replace(/\/$/, '')).filter(Boolean);
function allowedOrigin(req) {
    const origin = String((req && req.headers && req.headers.origin) || '').replace(/\/$/, '');
    if (!origin) return '';
    if (CORS_ALLOWED.includes(origin)) return origin;
    // The page may be served from the very host that is answering (behind a
    // proxy the scheme can differ), which is always same-origin as far as the
    // browser is concerned.
    try {
        const host = String((req.headers && req.headers.host) || '');
        if (host && new URL(origin).host === host) return origin;
    } catch {}
    return '';
}
function json(res, code, data) {
    const req = res && res.req;
    const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Cache-Control': 'no-store, max-age=0'
    };
    // A few public, infrequently-changing responses (light branding) opt in to
    // edge caching and conditional revalidation. Everything else keeps the
    // conservative no-store default.
    if (res && res.__cacheControl) headers['Cache-Control'] = res.__cacheControl;
    if (res && res.__cdnCacheControl) headers['CDN-Cache-Control'] = res.__cdnCacheControl;
    if (res && res.__etag) headers['ETag'] = res.__etag;
    if (res && res.__corsOrigin) {
        headers['Access-Control-Allow-Origin'] = res.__corsOrigin;
        headers['Vary'] = 'Origin';
    }
    const inm = String((req && req.headers && req.headers['if-none-match']) || '');
    if (res && res.__etag && inm && inm.split(',').map(s => s.trim()).indexOf(res.__etag) !== -1) {
        res.writeHead(304, headers);
        res.end();
        return true;
    }
    const body = data === undefined ? '' : JSON.stringify(data);
    const raw = Buffer.from(body, 'utf8');
    const accept = String((req && req.headers && req.headers['accept-encoding']) || '');
    if (code !== 204 && raw.length > 2048 && /\bgzip\b/i.test(accept)) {
        zlib.gzip(raw, { level: 6 }, (err, gz) => {
            if (err || res.headersSent) {
                headers['Content-Length'] = raw.length;
                res.writeHead(code, headers);
                return res.end(raw);
            }
            headers['Content-Encoding'] = 'gzip';
            headers['Vary'] = headers['Vary'] ? headers['Vary'] + ', Accept-Encoding' : 'Accept-Encoding';
            headers['Content-Length'] = gz.length;
            res.writeHead(code, headers);
            res.end(gz);
        });
        return true;
    }
    headers['Content-Length'] = raw.length;
    res.writeHead(code, headers);
    res.end(raw);
    return true;
}

// ---- Jitsi JWT moderator tokens (Virtual Classroom) ----
// Uses 8x8 JaaS: tokens are RS256-signed with the tenant private key.
// Token format per https://developer.8x8.com/jaas/docs/api-keys-jwt and the
// official sample https://github.com/8x8/jaas_demo (header kid + alg RS256).
// Requires JWT_APP_ID, JWT_API_KEY_ID, JWT_PRIVATE_KEY and JITSI_BASE_URL.
const JWT_APP_ID = process.env.JWT_APP_ID || 'netkenya';
const JWT_API_KEY_ID = process.env.JWT_API_KEY_ID || '';
const JWT_PRIVATE_KEY = process.env.JWT_PRIVATE_KEY || '';
const JITSI_BASE_URL = (process.env.JITSI_BASE_URL || '').replace(/\/+$/, '');
const PRIVILEGED_ROLES = ['admin', 'lecturer', 'trainer', 'staff', 'coordinator', 'registrar', 'teacher'];
function isPrivilegedRole(role) {
    return PRIVILEGED_ROLES.indexOf(role || '') !== -1;
}
function jitsiJwtEnabled() {
    return !!(JWT_APP_ID && JWT_API_KEY_ID && JWT_PRIVATE_KEY && JITSI_BASE_URL);
}
function b64url(obj) {
    return Buffer.from(JSON.stringify(obj)).toString('base64url');
}
// The private key is stored as a PEM string; allow base64-encoded PEM too
// (Railway env vars dislike literal newlines).
function decodePrivateKey(key) {
    const trimmed = String(key || '').trim();
    if (/^-----BEGIN/.test(trimmed)) return trimmed;
    try {
        const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
        return /^-----BEGIN/.test(decoded.trim()) ? decoded : trimmed;
    } catch { return trimmed; }
}
function buildJitsiJwt(user, privileged) {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
        aud: 'jitsi',
        context: {
            user: {
                id: user.username || '',
                name: user.name || user.username || '',
                email: user.email || undefined,
                moderator: privileged ? 'true' : 'false'
            },
            features: {
                livestreaming: 'true',
                recording: 'true',
                transcription: 'true',
                'outbound-call': 'true'
            }
        },
        iss: 'chat',
        room: '*',
        sub: JWT_APP_ID,
        exp: now + 6 * 3600,
        nbf: now - 30
    };
    const data = b64url({ alg: 'RS256', typ: 'JWT', kid: JWT_API_KEY_ID }) + '.' + b64url(payload);
    const sign = crypto.createSign('RSA-SHA256');
    sign.update(data);
    return data + '.' + sign.sign(decodePrivateKey(JWT_PRIVATE_KEY), 'base64url');
}

// Financial stores that require special authorization
const FINANCIAL_STORES = new Set(['payments', 'income', 'expenses', 'fees', 'invoices']);

// Roles allowed to access ALL financial data
const FINANCE_ADMIN_ROLES = new Set(['admin', 'finance', 'registrar']);

// Stores with sensitive records that students must never read.
// (students/users are handled separately via per-row filtering below)
// Note: 'alumni' is NOT denied - graduated students need to read their own alumni record
const STUDENT_DENY_STORES = new Set([
    'staff', 'payroll', 'audit', 'counters',
    'certificates', 'idCards', 'idcards', 'backups', 'smsLog', 'smsSettings',
    'mpesaSettings', 'mpesaTransactions', 'income', 'expenses', 'fees',
    'invoices', 'installments', 'whatsappTemplates', 'whatsappLog', 'whatsappOutbox', 'whatsappRuns',
    'expenseCategories', 'gradRequirements', 'sessions', 'submissionResets', 'analyticsEvents',
    'loginEvents', 'loginStats', 'maintenanceReports', 'maintenanceAIState'
]);

// Stores a student is allowed to write to (their own activity records)
const STUDENT_WRITE_STORES = new Set([
    'submissions', 'quizRegistrations', 'examRegistrations',
    'retakeRequests', 'seating', 'borrows', 'tickets', 'enrollments',
    'alumniEnrollments'
]);

// Stores with NO country identity by design — institution-wide shared content
// that every country coordinator legitimately needs in full: the unified
// curriculum/catalog (one academy runs the same courses/exams/quizzes in every
// country), reference lists, templates/manuals, communication content, and
// the settings keys coordinators may read (branding, academic). These stay
// visible to all countries. EVERY other store is strictly scoped: a record
// must resolve — via its own country, its student, its study center or its
// region — to exactly the viewer's country, or it is hidden (admin-only)
// until adopted into a country.
const GLOBAL_SHARED_STORES = new Set([
    // Curriculum / catalog
    'courses', 'lessons', 'lessonFiles', 'exams', 'quizzes', 'questionBank',
    'programs', 'feeStructure', 'gradRequirements', 'campuses',
    // Templates / manuals / logs
    // NOTE: whatsappLog / smsLog / messages are deliberately NOT here — message
    // logs are per-country. They used to be shared, which meant every
    // coordinator could read every other country's messaging history.
    'manuals', 'whatsappTemplates', 'smsTemplates',
    // Reference lists
    'expenseCategories', 'incomeCategories', 'deductionAccounts',
    // Staff payroll definitions and deliverables
    'salaryDeductions', 'payslips', 'deductionDisbursements',
    // Communication / assets
    'events', 'alerts', 'notes', 'meetings',
    'books', 'hostels', 'inventory',
    // Settings (read exemptions live at the route level; must flow unfiltered)
    'settings'
]);

// Extract the authenticated user from the request (server-verified).
// Legacy X-User-Id / X-User-Role headers are NO LONGER trusted — a caller must
// present a valid session token (Authorization: Bearer <token> or the `session`
// cookie) that was issued at login. Admins carrying a valid maintenance-bypass
// cookie are also accepted (that cookie is itself server-verified).
function getRequestUser(req) {
    const sessionUser = getSessionUser(req);
    if (sessionUser) {
        const u = asAuthorisedUser(sessionUser);
        return { role: u.role, username: u.username, user: u, isOwner: !!u.isOwner };
    }
    if (hasMaintenanceBypass(req)) {
        const token = parseCookies(req).mt_bypass;
        const entry = token && maintenanceBypassTokens.get(token);
        const user = entry && findUserByUsername(entry.username);
        if (user) {
            const u = asAuthorisedUser(user);
            return { role: u.role, username: u.username, user: u, isOwner: !!u.isOwner };
        }
    }
    return null;
}

// Country-scoped administrator: a coordinator bound to a country (and NOT to a
// region — regional coordinators keep their existing narrower behavior).
// Returns the country name, or null. Role from the session, scope from the record.
function countryScopeOf(user) {
    if (!user || !user.user) return null;
    if (user.role !== 'coordinator') return null;
    const rec = user.user;
    if (!rec.country || rec.regionId) return null;
    return rec.country;
}

// Per-country Generate Diploma / Generate Completion toggles. Stored in the
// settings key `documentGenFlags` as a value object shaped like:
//   { diploma: { KENYA: true, TOGO: false }, completion: { KENYA: true, TOGO: true } }
// A type is ON for a country unless the flags record explicitly sets it to
// false for that country. Only country-scoped coordinators are ever gated —
// admins, assistants, regional coordinators and other staff keep full access.
const DOC_GEN_TYPES = ['diploma', 'completion'];
function docGenFlagsRecord() {
    const rec = (db.settings || []).find(s => s && s.key === 'documentGenFlags');
    return rec ? ((rec.value && typeof rec.value === 'object') ? rec.value : rec) : null;
}
function docTypeEnabledFor(user, type) {
    if (!user) return true;
    if (hasAdminPrivileges(user)) return true;
    const country = countryScopeOf(user);
    if (!country) return true;
    const flags = docGenFlagsRecord();
    const perCountry = flags && flags[type] && typeof flags[type] === 'object' ? flags[type] : {};
    return perCountry[country] !== false;
}

// -------- Derived country resolution --------
// Legacy/global records (payments, income, expenses, installments, fee
// agreements, waivers, alumni, students) frequently carry NO explicit country
// field — records created before country tagging or never refreshed. Their
// true country is resolved through their linked student, and a student's
// country through its study center and that center's region. Only the overall
// admin sees truly unresolvable/global rows.
//
// The resolution chain is fully generic: any record resolves via its explicit
// `country`, its `studentId`/`studentPhone`/`phone`, its `studyCenterId`, or
// its `regionId`. There is NO "untagged = visible to every country" fallback
// anymore — a row that resolves to no country is visible to the overall admin
// only, until it is explicitly adopted into a country.
let _countryIndexCache = null;
function buildCountryIndex() {
    // Never persist the index into server-data.json: it holds Maps/sets that
    // JSON.stringify flattens to {}, and once such a corrupt object is cached
    // back into the in-memory DB every recordCountryOf() throws mid-request
    // (idx.byStudentId.has is not a function) — the response is never sent and
    // the client hangs until timeout. The cache lives OUTSIDE db entirely.
    if (_countryIndexCache && _countryIndexCache.byStudentId instanceof Map && _countryIndexCache.byPhone instanceof Map) {
        return _countryIndexCache;
    }
    _countryIndexCache = null;
    const regionCountry = {};
    (db.regions || []).forEach(r => { if (r && r.id) regionCountry[r.id] = r.country || ''; });
    const centerCountry = {};
    (db.studyCenters || []).forEach(c => {
        if (!c) return;
        centerCountry[c.id] = c.country || ((c.regionId && regionCountry[c.regionId]) || '');
    });
    const byStudentId = new Map();
    const byPhone = new Map();
    (db.students || []).forEach(s => {
        if (!s || !s.id) return;
        const c = s.country || ((s.studyCenterId && centerCountry[s.studyCenterId]) || '');
        byStudentId.set(String(s.id), c);
        if (s.phone) byPhone.set(String(s.phone), c);
        if (s.admissionNumber) byStudentId.set(String(s.admissionNumber), c);
        if (s.email) byPhone.set(String(s.email), c);
    });
    // Alumni too: a certificate issued before graduation references a student who
    // has since left db.students, and without this it resolves to no country and
    // is hidden from every coordinator (and appears "not found" in-app).
    (db.alumni || []).forEach(s => {
        if (!s || !s.id) return;
        if (byStudentId.has(String(s.id))) return;
        const c = s.country || ((s.studyCenterId && centerCountry[s.studyCenterId]) || '');
        byStudentId.set(String(s.id), c);
        if (s.phone) byPhone.set(String(s.phone), c);
        if (s.admissionNumber) byStudentId.set(String(s.admissionNumber), c);
        if (s.email) byPhone.set(String(s.email), c);
    });
    _countryIndexCache = { regionCountry, centerCountry, byStudentId, byPhone };
    return _countryIndexCache;
}
function invalidateCountryIndex() { _countryIndexCache = null; }
function recordCountryOf(store, rec) {
    if (!rec) return '';
    if (rec.country) return String(rec.country);
    const idx = buildCountryIndex();
    if (store === 'students') {
        return rec.country || (idx.centerCountry[rec.studyCenterId] || '');
    }
    if (store === 'studyCenters') {
        return rec.country || (rec.regionId && idx.regionCountry[rec.regionId]) || '';
    }
    if (store === 'staff') {
        if (rec && rec._user && rec._user.country) return String(rec._user.country);
        if (rec && rec.userId) {
            const u = (db.users || []).find(x => x && String(x.username) === String(rec.userId)) || (db.users || []).find(x => x && String(x.id) === String(rec.userId));
            if (u && u.country) return String(u.country);
        }
        if (rec && rec.loginUsername) {
            const u2 = (db.users || []).find(x => x && String(x.username) === String(rec.loginUsername));
            if (u2 && u2.country) return String(u2.country);
        }
        if (rec && rec.phone) {
            const u3 = (db.users || []).find(x => x && String(x.username) === String(rec.phone));
            if (u3 && u3.country) return String(u3.country);
        }
        if (rec && rec.studyCenterId && idx.centerCountry[rec.studyCenterId]) return idx.centerCountry[rec.studyCenterId];
        return '';
    }
    if (store === 'regions') return rec.country || '';
    // Generic chain: student-linked records (finance, attendance, grades,
    // enrollments, tickets, seating, borrows, mpesa...) then center/region.
    const sid = rec.studentId != null ? String(rec.studentId) : '';
    if (sid && idx.byStudentId.has(sid)) return idx.byStudentId.get(sid);
    // webhook/payment records that only carry the payer's phone
    const ph = rec.studentPhone || rec.phone || '';
    if (ph && idx.byPhone.has(String(ph))) return idx.byPhone.get(String(ph));
    if (sid && idx.byPhone.has(sid)) return idx.byPhone.get(sid);
    if (rec.studyCenterId && idx.centerCountry[rec.studyCenterId]) return idx.centerCountry[rec.studyCenterId];
    if (rec.regionId && idx.regionCountry[rec.regionId]) return idx.regionCountry[rec.regionId];
    return '';
}
// ---- Lesson pacing configuration/scoping --------------------------------
// Pace overrides live under the `lessonPacing` settings record. Coordinators
// cannot write global settings, so they use the dedicated /api/lesson-pacing
// route, which enforces the same country/region fence as the Fee Gate.
function pacingSameCountry(a, b) {
    const x = String(a == null ? '' : a).trim();
    const y = String(b == null ? '' : b).trim();
    return !!x && !!y && x.toLowerCase() === y.toLowerCase();
}
function pacingConfiguredCountries() {
    const rec = (db.settings || []).find(s => s && s.key === 'countries');
    const raw = rec ? (rec.value || rec) : [];
    return (Array.isArray(raw) ? raw : [])
        .map(c => (typeof c === 'string' ? { name: c } : c))
        .filter(c => c && c.name)
        .map(c => ({ name: String(c.name), code: c.code || '', brandName: c.brandName || c.name }));
}
function pacingRoleOf(user) {
    if (!user) return null;
    if (hasAdminPrivileges(user)) return 'admin';
    if (user.role !== 'coordinator' || !user.user) return null;
    if (countryScopeOf(user)) return 'country';
    if (user.user.regionId) return 'region';
    return null;
}
function pacingScopeInfo(user, role) {
    if (role === 'country') return { country: countryScopeOf(user) || '' };
    if (role === 'region') {
        const regionId = String((user && user.user && user.user.regionId) || '');
        const region = findRegionById(regionId);
        return { country: String((region && region.country) || ''), regionId: regionId };
    }
    return {};
}
function pacingRegionById(id) {
    return findRegionById(id);
}
function pacingCenterById(id) {
    return findCenterById(id);
}
function pacingStudentById(id) {
    return findStudentByLoginKeys([{ type: 'id', value: id }, { type: 'admission', value: id }]);
}
function pacingStudentRegionId(student) {
    if (!student) return '';
    const center = student.studyCenterId ? pacingCenterById(student.studyCenterId) : null;
    return String((center && center.regionId) || student.regionId || '');
}
function pacingCountryForCenter(center) {
    return center ? recordCountryOf('studyCenters', center) : '';
}
function pacingCountryForStudent(student) {
    return student ? recordCountryOf('students', student) : '';
}
function pacingCanonicalScope(scope, id) {
    const key = String(id == null ? '' : id).trim();
    if (!key) return null;
    if (scope === 'country') {
        const hit = pacingConfiguredCountries().find(c => pacingSameCountry(c.name, key));
        return { id: hit ? hit.name : key, rec: hit || { name: key } };
    }
    if (scope === 'region') {
        const rec = pacingRegionById(key);
        return rec ? { id: String(rec.id), rec: rec } : null;
    }
    if (scope === 'center') {
        const rec = pacingCenterById(key);
        return rec ? { id: String(rec.id), rec: rec } : null;
    }
    if (scope === 'student') {
        const rec = pacingStudentById(key);
        return rec ? { id: String(rec.id), rec: rec } : null;
    }
    return null;
}
function pacingCanEdit(user, role, scope, canonical) {
    if (role === 'admin') return true;
    if (!canonical) return false;
    if (role === 'country') {
        const country = countryScopeOf(user);
        if (!country) return false;
        if (scope === 'country') return pacingSameCountry(canonical.id, country) || pacingSameCountry(canonical.rec && canonical.rec.name, country);
        if (scope === 'region') return pacingSameCountry(canonical.rec && canonical.rec.country, country);
        if (scope === 'center') return pacingSameCountry(pacingCountryForCenter(canonical.rec), country);
        if (scope === 'student') return pacingSameCountry(pacingCountryForStudent(canonical.rec), country);
        return false;
    }
    if (role === 'region') {
        const rid = String((user && user.user && user.user.regionId) || '');
        if (!rid) return false;
        if (scope === 'region') return String(canonical.id) === rid;
        if (scope === 'center') return String((canonical.rec && canonical.rec.regionId) || '') === rid;
        if (scope === 'student') return pacingStudentRegionId(canonical.rec) === rid;
        return false;
    }
    return false;
}
function pacingFilterConfig(cfg, role, scopeInfo) {
    if (role === 'admin') return cfg;
    const out = { countries: {}, regions: {}, centers: {}, students: {} };
    const country = String((scopeInfo && scopeInfo.country) || '');
    const regionId = String((scopeInfo && scopeInfo.regionId) || '');
    Object.keys(cfg.countries || {}).forEach(id => {
        if (pacingSameCountry(id, country)) out.countries[id] = cfg.countries[id];
    });
    Object.keys(cfg.regions || {}).forEach(id => {
        const rec = pacingRegionById(id);
        if (role === 'region' ? String(id) === regionId : pacingSameCountry(rec && rec.country, country)) out.regions[id] = cfg.regions[id];
    });
    Object.keys(cfg.centers || {}).forEach(id => {
        const rec = pacingCenterById(id);
        if (role === 'region' ? String((rec && rec.regionId) || '') === regionId : pacingSameCountry(pacingCountryForCenter(rec), country)) out.centers[id] = cfg.centers[id];
    });
    Object.keys(cfg.students || {}).forEach(id => {
        const rec = pacingStudentById(id);
        if (role === 'region' ? pacingStudentRegionId(rec) === regionId : pacingSameCountry(pacingCountryForStudent(rec), country)) out.students[id] = cfg.students[id];
    });
    return out;
}
function pacingOptionsFor(role, scopeInfo) {
    const configured = pacingConfiguredCountries();
    let regions = (db.regions || []).filter(Boolean);
    let centers = (db.studyCenters || []).filter(Boolean);
    let students = (db.students || []).filter(Boolean);
    if (role === 'country') {
        const country = String((scopeInfo && scopeInfo.country) || '');
        regions = regions.filter(r => pacingSameCountry(r.country, country));
        centers = centers.filter(c => pacingSameCountry(pacingCountryForCenter(c), country));
        students = students.filter(s => pacingSameCountry(pacingCountryForStudent(s), country));
    } else if (role === 'region') {
        const regionId = String((scopeInfo && scopeInfo.regionId) || '');
        regions = regions.filter(r => String(r.id) === regionId);
        centers = centers.filter(c => String((c && c.regionId) || '') === regionId);
        students = students.filter(s => pacingStudentRegionId(s) === regionId);
    }
    const countryMap = {};
    if (role === 'admin') {
        configured.forEach(c => { countryMap[String(c.name).toLowerCase()] = c; });
        regions.forEach(r => { if (r.country && !countryMap[String(r.country).toLowerCase()]) countryMap[String(r.country).toLowerCase()] = { name: String(r.country), code: '', brandName: String(r.country) }; });
        centers.forEach(c => { const n = pacingCountryForCenter(c); if (n && !countryMap[n.toLowerCase()]) countryMap[n.toLowerCase()] = { name: n, code: '', brandName: n }; });
        students.forEach(s => { const n = pacingCountryForStudent(s); if (n && !countryMap[n.toLowerCase()]) countryMap[n.toLowerCase()] = { name: n, code: '', brandName: n }; });
    } else {
        const name = String((scopeInfo && scopeInfo.country) || '');
        if (name) {
            const hit = configured.find(c => pacingSameCountry(c.name, name));
            countryMap[name.toLowerCase()] = hit || { name: name, code: '', brandName: name };
        }
    }
    return {
        countries: Object.keys(countryMap).map(k => countryMap[k]).sort((a, b) => String(a.name).localeCompare(String(b.name))),
        regions: regions.map(r => ({ id: String(r.id), name: r.name || '', country: r.country || '' })).sort((a, b) => String(a.name).localeCompare(String(b.name))),
        centers: centers.map(c => ({ id: String(c.id), name: c.name || '', code: c.code || '', regionId: c.regionId || '', country: pacingCountryForCenter(c) })).sort((a, b) => String(a.name).localeCompare(String(b.name))),
        students: students.map(s => ({ id: String(s.id), name: s.name || s.fullName || '', admissionNumber: s.admissionNumber || '', studyCenterId: s.studyCenterId || '', regionId: pacingStudentRegionId(s), country: pacingCountryForStudent(s) })).sort((a, b) => String(a.name).localeCompare(String(b.name)))
    };
}
function pacingSaveConfig(cfg, user) {
    const clean = { countries: {}, regions: {}, centers: {}, students: {} };
    ['countries', 'regions', 'centers', 'students'].forEach(level => {
        const src = (cfg && cfg[level]) || {};
        Object.keys(src).forEach(id => {
            const byCourse = src[id] || {};
            const courses = {};
            Object.keys(byCourse).forEach(cid => {
                const entry = byCourse[cid] || {};
                const pace = dripEngine.dripNormalizePace(entry.value, entry.unit);
                if (pace) courses[String(cid)] = { value: pace.value, unit: pace.unit };
            });
            if (Object.keys(courses).length) clean[level][String(id)] = courses;
        });
    });
    db.settings = db.settings || [];
    let rec = db.settings.find(s => s && s.key === 'lessonPacing');
    if (!rec) { rec = { key: 'lessonPacing' }; db.settings.push(rec); }
    rec.value = clean;
    rec.updatedAt = new Date().toISOString();
    rec.updatedBy = (user && user.username) || 'system';
    saveDB();
    try { broadcastEvent('db-change', { store: 'settings' }); } catch (e) {}
}

// Counter keys a country/region coordinator may legitimately read/write: the
// per-month payment receipt counters (payment-YYYYMM) needed to issue RCT
// receipt numbers. Everything else (e.g. the global staff ID counter) stays
// admin/finance-only.
function isPaymentCounterKey(key) {
    return typeof key === 'string' && /^payment-\d{6}$/.test(key);
}
// Write fence for country administrators: creations get stamped with their
// country; touching another country's tagged records is rejected. Everyone
// else (admins, regionals, students, others) passes through untouched.
// ---- Server-side marking -------------------------------------------------
// Re-marks a stored submission against the answer key. This is the authority
// for a learner's score: the browser never gets to decide its own marks.
// Returns null when the attempt cannot be marked automatically (written
// answers, or questions that no longer exist).
function scoreSubmissionOnServer(sub) {
    if (!sub || !Array.isArray(sub.answers)) return null;
    const quiz = (db.quizzes || []).find(q => q && String(q.id) === String(sub.quizId))
        || (db.exams || []).find(e => e && String(e.id) === String(sub.quizId));
    if (!quiz) return null;
    const byId = new Map((db.questionBank || []).map(q => [String(q.id), q]));
    const norm = v => String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, ' ');
    let earned = 0, total = 0;
    for (const a of sub.answers) {
        if (!a) return null;
        const q = byId.get(String(a.questionId));
        if (!q) return null;                              // question removed
        // The question bank owns the type. Trusting the browser's answer type
        // let a tampered submission label an essay as an MCQ and award itself
        // full marks, so the type in the paper is what decides how it is marked.
        const qType = String(q.type || a.type || '').toLowerCase();
        if (qType === 'essay') return null;                // staff-marked
        const pts = Number(q.points) || 0;
        total += pts;
        if (qType === 'mcq' || qType === 'truefalse') {
            const key = Array.isArray(q.correctAnswers) && q.correctAnswers.length ? q.correctAnswers : [q.correctAnswer];
            const given = Array.isArray(a.answer) ? a.answer : (a.answer != null ? [a.answer] : []);
            const keyN = key.map(norm), givenN = given.map(norm);
            const ok = keyN.length === givenN.length && keyN.every(k => givenN.includes(k));
            if (ok) earned += pts;
        } else if (qType === 'matching') {
            const pairs = Array.isArray(q.pairs) ? q.pairs : [];
            if (!pairs.length) return null;
            let hits = 0;
            pairs.forEach((p, i) => {
                const got = Array.isArray(a.pairs) && a.pairs[i] ? a.pairs[i].userAnswer : '';
                if (norm(got) === norm(p.right)) hits++;
            });
            earned += (hits / pairs.length) * pts;
        } else if (qType === 'fillin') {
            const blanks = Array.isArray(q.blanks) ? q.blanks : [];
            if (!blanks.length) return null;
            let hits = 0;
            blanks.forEach((b, i) => {
                const got = Array.isArray(a.blankResults) && a.blankResults[i] ? a.blankResults[i].userAnswer : '';
                if (norm(got) && norm(got) === norm(b.answer)) hits++;
            });
            earned += (hits / blanks.length) * pts;
        } else {
            return null;
        }
    }
    if (!(total > 0)) return null;
    return { score: Math.round((earned / total) * 100), pointsEarned: Math.round(earned * 100) / 100, totalPoints: total };
}

// ---- THE GRADING SCALE (one table, shared with the browser) -------------
// The browser renders the same bands (js/bundle.js GRADE_SCALES). The active
// scale is the one the institution selected in Settings > Academic
// (settings.academic.grading). Both sides MUST use the same table, otherwise
// the letter printed on a transcript disagrees with the letter stored for the
// same score.
const GRADE_SCALES = {
    gpa4: { label: '4.0', bands: [
        { min: 90, grade: 'A', gpa: 4.0 }, { min: 80, grade: 'B+', gpa: 3.5 },
        { min: 75, grade: 'B', gpa: 3.0 }, { min: 70, grade: 'B-', gpa: 2.7 },
        { min: 65, grade: 'C+', gpa: 2.3 }, { min: 60, grade: 'C', gpa: 2.0 },
        { min: 50, grade: 'D', gpa: 1.0 }, { min: 0, grade: 'F', gpa: 0.0 }] },
    gpa5: { label: '5.0', bands: [
        { min: 90, grade: 'A', gpa: 5.0 }, { min: 80, grade: 'B+', gpa: 4.5 },
        { min: 75, grade: 'B', gpa: 4.0 }, { min: 70, grade: 'B-', gpa: 3.5 },
        { min: 65, grade: 'C+', gpa: 3.0 }, { min: 60, grade: 'C', gpa: 2.5 },
        { min: 55, grade: 'C-', gpa: 2.0 }, { min: 50, grade: 'D', gpa: 1.0 },
        { min: 0, grade: 'F', gpa: 0.0 }] },
    ects: { label: 'ECTS', bands: [
        { min: 90, grade: 'A', gpa: 4.0 }, { min: 80, grade: 'B', gpa: 3.0 },
        { min: 70, grade: 'C', gpa: 2.0 }, { min: 60, grade: 'D', gpa: 1.0 },
        { min: 50, grade: 'E', gpa: 0.5 }, { min: 0, grade: 'F', gpa: 0.0 }] },
    percent: { label: 'Percentage', bands: [
        { min: 70, grade: 'A', gpa: 4.0 }, { min: 60, grade: 'B', gpa: 3.0 },
        { min: 50, grade: 'C', gpa: 2.0 }, { min: 40, grade: 'D', gpa: 1.0 },
        { min: 0, grade: 'F', gpa: 0.0 }] },
    standard: { label: '4.0', bands: [
        { min: 75, grade: 'A', gpa: 4.0 }, { min: 70, grade: 'B+', gpa: 3.5 },
        { min: 65, grade: 'B', gpa: 3.0 }, { min: 60, grade: 'B-', gpa: 2.7 },
        { min: 55, grade: 'C+', gpa: 2.3 }, { min: 50, grade: 'C', gpa: 2.0 },
        { min: 45, grade: 'D+', gpa: 1.5 }, { min: 40, grade: 'D', gpa: 1.0 },
        { min: 0, grade: 'F', gpa: 0.0 }] }
};
function activeGradeScaleServer() {
    if (_activeGradeScaleKey === null) {
        try {
            const rec = settingRecord('academic');
            _activeGradeScaleKey = String((rec && rec.grading) || '');
        } catch { _activeGradeScaleKey = ''; }
    }
    return GRADE_SCALES[_activeGradeScaleKey] || GRADE_SCALES.standard;
}
// Grade letters must match the student-facing table in the browser.
function gradeBandForScore(score) {
    const s = Number(score) || 0;
    const bands = activeGradeScaleServer().bands;
    for (const b of bands) { if (s >= b.min) return { grade: b.grade, gpa: b.gpa }; }
    return { grade: 'F', gpa: 0.0 };
}

// ---- One course result from its assessment components --------------------
// The transcript prints a COURSE-LEVEL result (GRD-...), never an individual
// exam/quiz/CAT mark. This block keeps that result in step with the components:
// it reads the course weightage, merges the exams + quizzes stores, takes the
// learner's best attempt for each assessment, applies the component weights and
// writes a course-level grade when every component that exists for the course
// has a mark. A component category with no assessments in the course is not
// required, so a course that only has an exam is graded from that exam (and
// attendance if the course records it) instead of being held at zero by a quiz
// that was never offered.
const COURSE_COMPONENT_ORDER = ['exam', 'quiz', 'cat', 'attendance', 'other'];
const COURSE_COMPONENT_LABELS = { exam: 'Exam', quiz: 'Quiz', cat: 'CAT', attendance: 'Attendance', other: 'Other' };
const COURSE_ATT_AWARD_MIN = 80;

function courseComponentType(row) {
    const label = String((row && row.label) || '').toLowerCase();
    if (/attendance/.test(label)) return 'attendance';
    if (/\bcat\b|class\s*assessment|mid[-\s]*sem/.test(label)) return 'cat';
    if (/quiz/.test(label)) return 'quiz';
    if (/exam|final|paper|practicum|essay|project|assignment|portfolio|presentation|\blab\b/.test(label)) return 'exam';
    const type = String((row && row.type) || '').toLowerCase();
    return ['exam', 'quiz', 'cat', 'attendance'].includes(type) ? type : 'other';
}

function courseWeightGroups(course) {
    const src = course || {};
    let rows = Array.isArray(src.weightage) ? src.weightage.filter(r => Number(r && r.value) > 0) : [];
    if (!rows.length) {
        rows = [
            { label: 'Exam', value: src.examWeight != null ? src.examWeight : 30, type: 'exam' },
            { label: 'Quiz', value: src.quizWeight != null ? src.quizWeight : 20, type: 'quiz' },
            { label: 'CAT', value: src.catWeight != null ? src.catWeight : 25, type: 'cat' },
            { label: 'Attendance', value: src.attWeight != null ? src.attWeight : 10, type: 'attendance' }
        ].filter(r => Number(r.value) > 0);
    }
    if (!rows.length) rows = [
        { label: 'Exam', value: 30, type: 'exam' },
        { label: 'Quiz', value: 20, type: 'quiz' },
        { label: 'CAT', value: 25, type: 'cat' },
        { label: 'Attendance', value: 10, type: 'attendance' }
    ];
    const groups = { exam: 0, quiz: 0, cat: 0, attendance: 0, other: 0 };
    const labels = { exam: [], quiz: [], cat: [], attendance: [], other: [] };
    for (const row of rows) {
        const type = courseComponentType(row);
        const value = Number(row && row.value) || 0;
        if (!(value > 0)) continue;
        groups[type] += value;
        if (row && row.label) labels[type].push(String(row.label));
    }
    const total = groups.exam + groups.quiz + groups.cat + groups.attendance + groups.other;
    return { rows, groups, labels, total };
}

function assessmentComponentType(assessment, isExam) {
    const explicit = String((assessment && assessment.assessmentType) || '').toLowerCase();
    if (['exam', 'quiz', 'cat'].includes(explicit)) return explicit;
    return isExam ? 'exam' : 'quiz';
}

// The exams store is the assessment source. Quizzes is retained for older
// CAT/quiz records. A component belongs to the semester of its assessment.
function courseAssessmentComponents(courseId, semester) {
    const out = new Map();
    const add = (assessment, isExam) => {
        if (!assessment || !assessment.id) return;
        if (String(assessment.courseId || '') !== String(courseId)) return;
        if (semester !== null && semester !== undefined && semester !== '' && String(semester) !== 'all'
            && Number(assessment.semester != null ? assessment.semester : 1) !== Number(semester)) return;
        const type = assessmentComponentType(assessment, isExam);
        out.set(String(assessment.id), { id: String(assessment.id), type, assessment, isExam: !!isExam });
    };
    (db.quizzes || []).forEach(q => add(q, false));
    (db.exams || []).forEach(e => add(e, true));
    return Array.from(out.values());
}

function bestAssessmentScores(studentId, components) {
    const ids = new Set(components.map(c => c.id));
    const best = new Map();
    for (const sub of (db.submissions || [])) {
        if (!sub || String(sub.studentId || '') !== String(studentId)) continue;
        const assessmentId = String(sub.quizId || sub.examId || '');
        if (!ids.has(assessmentId)) continue;
        if (sub.needsReview === true || sub.status === 'pending_review') continue;
        const score = Number(sub.score);
        if (!Number.isFinite(score)) continue;
        const prior = best.get(assessmentId);
        if (!prior || score > prior.score) {
            best.set(assessmentId, { score, submissionId: sub.id, scoredAt: sub.submittedAt || sub.gradedAt || '' });
        }
    }
    return best;
}

function isCourseLevelGradeRecord(grade) {
    if (!grade || !grade.courseId) return false;
    if (grade.weighted === true) return true;
    return /^GRD-/.test(String(grade.id || ''));
}

function findCourseLevelGrade(studentId, courseId, semester) {
    return (db.grades || []).find(g => g && isCourseLevelGradeRecord(g)
        && String(g.studentId || '') === String(studentId)
        && String(g.courseId || '') === String(courseId)
        && String(g.semester) === String(semester)) || null;
}

function computeCourseResultFromAssessments(studentId, courseId, semester) {
    const course = (db.courses || []).find(c => c && String(c.id) === String(courseId));
    if (!course || !studentId || !courseId) return null;
    const weight = courseWeightGroups(course);
    const components = courseAssessmentComponents(courseId, semester);
    const best = bestAssessmentScores(studentId, components);
    const details = {};
    const missing = [];
    let requiredWeight = 0;
    let weighted = 0;
    let hasAcademic = false;

    for (const type of ['exam', 'quiz', 'cat']) {
        const groupWeight = Number(weight.groups[type]) || 0;
        if (!(groupWeight > 0)) continue;
        const definitions = components.filter(c => c.type === type);
        // If the course has no assessment of this type, it is not a missing
        // component - it is simply not part of this course's assessment plan.
        if (!definitions.length) continue;
        hasAcademic = true;
        requiredWeight += groupWeight;
        const scores = definitions.map(d => best.get(d.id)).filter(Boolean)
            .map(x => Number(x.score)).filter(Number.isFinite);
        const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
        if (!scores.length) missing.push(type);
        weighted += avg * groupWeight;
        details[type] = {
            type,
            label: (weight.labels[type] || []).join(' + ') || COURSE_COMPONENT_LABELS[type],
            weight: groupWeight,
            avg,
            count: scores.length,
            defined: definitions.length
        };
    }

    // Attendance is a component only when the course records attendance for
    // this learner (or at all). No attendance sheet means "not offered".
    const attRows = (db.attendance || []).filter(a => a
        && String(a.studentId || '') === String(studentId)
        && String(a.courseId || '') === String(courseId));
    const courseHasAttendance = (db.attendance || []).some(a => a && String(a.courseId || '') === String(courseId));
    const attWeight = Number(weight.groups.attendance) || 0;
    let attendancePct = 0;
    if (attWeight > 0 && attRows.length) {
        requiredWeight += attWeight;
        attendancePct = (attRows.filter(a => a.status === 'present' || a.status === 'late').length / attRows.length) * 100;
        const attAward = attendancePct >= COURSE_ATT_AWARD_MIN ? 100 : 0;
        weighted += attAward * attWeight;
        details.attendance = {
            type: 'attendance',
            label: (weight.labels.attendance || []).join(' + ') || COURSE_COMPONENT_LABELS.attendance,
            weight: attWeight,
            avg: attAward,
            count: attRows.length,
            defined: attRows.length
        };
    } else if (attWeight > 0 && courseHasAttendance) {
        requiredWeight += attWeight;
        missing.push('attendance');
        details.attendance = {
            type: 'attendance',
            label: (weight.labels.attendance || []).join(' + ') || COURSE_COMPONENT_LABELS.attendance,
            weight: attWeight,
            avg: 0,
            count: 0,
            defined: 0
        };
    }

    if (weight.groups.other > 0) {
        requiredWeight += weight.groups.other;
        missing.push('other');
        details.other = {
            type: 'other',
            label: (weight.labels.other || []).join(' + ') || COURSE_COMPONENT_LABELS.other,
            weight: weight.groups.other,
            avg: 0,
            count: 0,
            defined: 0
        };
    }

    const score = requiredWeight > 0 ? Math.round(weighted / requiredWeight) : 0;
    return {
        complete: hasAcademic && requiredWeight > 0 && missing.length === 0,
        score,
        weightedScore: score,
        requiredWeight,
        missing,
        groups: weight.groups,
        labels: weight.labels,
        components: Object.values(details),
        attendancePct,
        examAvg: details.exam ? details.exam.avg : 0,
        quizAvg: details.quiz ? details.quiz.avg : 0,
        catAvg: details.cat ? details.cat.avg : 0,
        attAwarded: !!(details.attendance && details.attendance.avg >= 100),
        examCount: details.exam ? details.exam.count : 0,
        quizCount: details.quiz ? details.quiz.count : 0,
        catCount: details.cat ? details.cat.count : 0,
        attTotal: details.attendance ? details.attendance.count : 0,
        examWeight: weight.groups.exam,
        quizWeight: weight.groups.quiz,
        catWeight: weight.groups.cat,
        attWeight: weight.groups.attendance,
        otherWeight: weight.groups.other
    };
}

// Write the course-level result only when the component set is complete. A
// manually entered result is absolutely protected; an older imported result
// (neither manual nor weighted) is also left alone. A result this engine wrote,
// or a staff "compute weighted" snapshot, is refreshed as marks change.
function syncCourseGradeFromAssessments(studentId, courseId, semester, opts) {
    try {
        const options = opts || {};
        const result = computeCourseResultFromAssessments(studentId, courseId, semester);
        // There must be ONE course-level result per course + semester. Older
        // data contains duplicate GRD records (for example a stale failed mark
        // under an old student id and the current computed result). Pick the
        // authoritative record instead of whichever happens to come first, and
        // remove the duplicates below. A manual record always wins.
        const matches = (db.grades || []).filter(g => g && isCourseLevelGradeRecord(g)
            && String(g.studentId || '') === String(studentId)
            && String(g.courseId || '') === String(courseId)
            && String(g.semester) === String(semester));
        const manualRecord = matches.find(g => g.manual === true) || null;
        const existing = manualRecord
            || matches.find(g => g.source === 'assessments')
            || matches.find(g => g.weighted === true)
            || matches[0] || null;
        if (!result || !result.complete) {
            if (options.removeIfIncomplete) {
                const removable = matches.filter(g => g.manual !== true && g.source === 'assessments');
                if (removable.length) {
                    db.grades = (db.grades || []).filter(g => !removable.includes(g));
                    saveDB();
                    try { broadcastLearnerChange('grades', [{ studentId: studentId }]); } catch {}
                    auditLog('removed', 'course-grade', {
                        studentId, courseId, semester: Number(semester) || 1, reason: 'incomplete', count: removable.length
                    }, 'system');
                    return { id: removable[0].id, removed: true };
                }
            }
            return result ? Object.assign({}, result, { recorded: false, existing: false }) : null;
        }
        if (existing && existing.manual === true) return Object.assign({}, result, { id: existing.id, recorded: true, protected: 'manual' });
        if (existing && existing.source !== 'assessments' && existing.weighted !== true) {
            return Object.assign({}, result, { id: existing.id, recorded: true, protected: 'imported' });
        }
        if (options.createOnly && existing) return Object.assign({}, result, { id: existing.id, recorded: true, unchanged: true });
        const band = gradeBandForScore(result.score);
        const id = existing ? existing.id : `GRD-${studentId}-${courseId}-${semester}`;
        const now = new Date().toISOString();
        const duplicates = matches.filter(g => g && String(g.id) !== String(id) && g.manual !== true);
        const same = existing
            && Number(existing.score) === result.score
            && existing.grade === band.grade
            && Number(existing.gpa) === band.gpa
            && JSON.stringify(existing.components || []) === JSON.stringify(result.components);
        if (same && !duplicates.length) return Object.assign({}, result, { id, recorded: true, unchanged: true });
        const record = Object.assign({}, existing || {}, {
            id,
            studentId,
            courseId,
            semester: Number(semester) || 1,
            score: result.score,
            grade: band.grade,
            gpa: band.gpa,
            weighted: true,
            source: 'assessments',
            computedFrom: 'exam+quiz+cat+attendance',
            components: result.components,
            weights: result.groups,
            computedAt: now,
            updatedAt: now
        });
        if (!existing) record.gradedAt = now;
        if (!db.grades) db.grades = [];
        const idx = db.grades.findIndex(g => g && String(g.id) === String(id));
        if (idx >= 0) db.grades[idx] = record; else db.grades.push(record);
        if (duplicates.length) {
            db.grades = db.grades.filter(g => !duplicates.includes(g));
        }
        saveDB();
        try { broadcastLearnerChange('grades', [{ studentId: studentId }]); } catch {}
        auditLog(existing ? 'recomputed' : 'computed', 'course-grade', {
            studentId, courseId, semester: Number(semester) || 1, score: result.score,
            source: 'assessments', duplicatesRemoved: duplicates.length
        }, 'system');
        return Object.assign({}, result, {
            id, recorded: true, created: !existing, changed: true, duplicatesRemoved: duplicates.length
        });
    } catch (e) {
        console.error('syncCourseGradeFromAssessments failed:', e.message);
        return null;
    }
}

// One idempotent pass at boot for results that were scored before this engine
// existed. It only looks at assessments that actually have a mark; missing
// components stay missing (partial courses do not get a transcript result).
function backfillCourseGradesFromAssessments() {
    try {
        const pairs = new Map();
        for (const sub of (db.submissions || [])) {
            if (!sub || sub.needsReview === true || sub.status === 'pending_review') continue;
            if (!Number.isFinite(Number(sub.score))) continue;
            const assessment = (db.exams || []).find(a => a && String(a.id) === String(sub.quizId || sub.examId))
                || (db.quizzes || []).find(a => a && String(a.id) === String(sub.quizId || sub.examId));
            if (!assessment || !assessment.courseId) continue;
            const semester = Number(assessment.semester != null ? assessment.semester : 1) || 1;
            pairs.set(String(sub.studentId) + '|' + assessment.courseId + '|' + semester, {
                studentId: String(sub.studentId), courseId: String(assessment.courseId), semester
            });
        }
        let created = 0, updated = 0;
        for (const pair of pairs.values()) {
            const r = syncCourseGradeFromAssessments(pair.studentId, pair.courseId, pair.semester, {});
            if (r && r.created) created++;
            else if (r && r.changed) updated++;
        }
        if (created || updated) {
            process.stderr.write('COURSE_GRADE_BACKFILL: ' + created + ' created, ' + updated + ' updated\n');
        }
        return { created, updated };
    } catch (e) {
        console.error('backfillCourseGradesFromAssessments failed:', e.message);
        return { created: 0, updated: 0 };
    }
}

// Keep an EXISTING automatic course result current when its inputs outside the
// submissions store change (attendance, course weightage). This deliberately
// does not create new records: an attendance edit alone must not turn a course
// with no academic components into a result.
function syncExistingCourseGradesFor(studentId, courseId) {
    const rows = (db.grades || []).filter(g => g && isCourseLevelGradeRecord(g)
        && g.source === 'assessments' && g.manual !== true
        && String(g.studentId || '') === String(studentId)
        && String(g.courseId || '') === String(courseId));
    for (const g of rows) {
        syncCourseGradeFromAssessments(g.studentId, g.courseId, g.semester, {});
    }
}
function syncExistingCourseGradesForCourse(courseId) {
    const seen = new Set();
    for (const g of (db.grades || [])) {
        if (!g || !isCourseLevelGradeRecord(g) || g.source !== 'assessments' || g.manual === true) continue;
        if (String(g.courseId || '') !== String(courseId)) continue;
        const key = String(g.studentId) + '|' + String(g.semester);
        if (seen.has(key)) continue;
        seen.add(key);
        syncCourseGradeFromAssessments(g.studentId, g.courseId, g.semester, {});
    }
}

// The stored results are brought in line with the ACTIVE scale once the scale
// itself is available (the tables above are declared before this point).
try { normaliseStoredGradeScale(); } catch (e) { console.error('boot grade normalisation failed:', e); }
try { backfillCourseGradesFromAssessments(); } catch (e) { console.error('boot course-grade backfill failed:', e); }
// The identifiers a learner may answer to: the student id, the username and
// the admission number. A session may carry any one of them. Alumni keep the
// original student's academic id, so grants and history stay linked even when
// the students-store row has been archived.
function findAlumniForUser(user) {
    if (!user) return null;
    const uRec = findUserByUsername(user.username) || {};
    const alumniIdx = _alumniIndex();
    const aid = String(user.alumniId || uRec.alumniId || '').trim();
    const sid = String(user.studentId || uRec.studentId || '').trim();
    const login = String(user.username || '').trim();
    const digits = login.replace(/[^0-9]/g, '').slice(-9);
    let hit = aid ? (alumniIdx.byId.get(aid) || null) : null;
    if (!hit && sid) hit = alumniIdx.byStudentOrId.get(sid) || null;
    if (!hit && login) hit = alumniIdx.byAnyLogin.get(login) || alumniIdx.byAnyLogin.get(login.toLowerCase()) || null;
    if (!hit && digits) hit = alumniIdx.byPhone9.get(digits) || null;
    if (!hit && user._allowAlumniNameMatch === true) {
        const nameLower = String(user.name || uRec.name || '').trim().toLowerCase();
        if (nameLower) {
            const matches = alumniIdx.byNameLower.get(nameLower) || [];
            if (matches.length === 1) hit = matches[0];
        }
    }
    return hit || null;
}
function studentAliases(user) {
    if (!user) return new Set();
    const uRec = findUserByUsername(user.username);
    const stuId = String(user.studentId || '');
    const myStu = findStudentById(stuId || (uRec && uRec.studentId) || '');
    const alumni = findAlumniForUser(user);
    return new Set([
        stuId, String((uRec && uRec.studentId) || ''), String(user.username || ''),
        String((myStu && myStu.admissionNumber) || ''),
        String(user.alumniId || (uRec && uRec.alumniId) || ''),
        String((alumni && alumni.studentId) || ''), String((alumni && alumni.id) || ''),
        String((alumni && alumni.admissionNumber) || ''),
        String((alumni && alumni.phone) || ''), String((alumni && alumni.email) || '')
    ].filter(Boolean));
}
// WHICH student a session belongs to. The server decides this - the browser
// never says whose paper it is.
function serverStudentId(user) {
    if (!user) return '';
    const uRec = findUserByUsername(user.username);
    const direct = String(user.studentId || (uRec && uRec.studentId) || '');
    if (direct && findStudentById(direct)) return direct;
    const login = String(user.username || '');
    const byLogin = findStudentByLoginKeys([
        { type: 'id', value: login },
        { type: 'id', value: 'STU-' + login },
        { type: 'admission', value: login },
        { type: 'email', value: login }
    ]);
    if (byLogin) return String(byLogin.id);
    const alumni = findAlumniForUser(user);
    if (alumni) return String(alumni.studentId || alumni.id || '');
    return '';
}
// Course-level alumni access. Courses opt in explicitly; a course created
// before this feature has no alumniAccess block and is therefore not exposed.
function alumniCourseSettings(course) {
    const a = course && course.alumniAccess && typeof course.alumniAccess === 'object' ? course.alumniAccess : null;
    const enabled = !!(a ? a.enabled !== false : (course && course.alumniEnabled === true));
    const mode = a && a.mode === 'invite' ? 'invite' : 'open';
    const rawDays = a ? Number(a.accessDays) : 365;
    const accessDays = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(3650, Math.round(rawDays)) : 365;
    return {
        enabled, mode, accessDays,
        certificate: a ? a.certificate !== false : true,
        certificateFee: Math.max(0, Number(a && a.certificateFee) || 0)
    };
}
function alumniGrantActive(grant, now) {
    if (!grant) return false;
    const status = String(grant.status || 'active').toLowerCase();
    if (['invited', 'dropped', 'declined', 'expired', 'revoked', 'cancelled'].includes(status)) return false;
    const t = now == null ? Date.now() : now;
    const start = grant.startsAt ? Date.parse(String(grant.startsAt)) : NaN;
    if (Number.isFinite(start) && start > t) return false;
    const end = grant.expiresAt ? Date.parse(String(grant.expiresAt)) : NaN;
    if (Number.isFinite(end) && end < t) return false;
    return true;
}
// Students may accept their own invitation or self-enrol in an open alumni
// course. They may never create an invitation, enrol another learner, or
// reach a course whose alumni access is switched off.
function studentAlumniEnrollmentError(user, rec, existing) {
    if (!user || user.role !== 'student' || !rec) return 'Not permitted';
    // Alumni access is a lifelong-learner entitlement, never a shortcut for
    // an active student to bypass tuition or the normal enrolment process.
    if (!isAlumniAccount(user)) return 'Alumni course access is for alumni accounts';
    const sid = serverStudentId(user);
    if (!sid) return 'Your session is not linked to an alumni record';
    const aliases = studentAliases(user);
    const recSid = String(rec.studentId || (existing && existing.studentId) || '');
    if (recSid && recSid !== sid && !aliases.has(recSid)) return 'You may only change your own alumni access';
    const existingSid = String((existing && existing.studentId) || '');
    if (existingSid && existingSid !== sid && !aliases.has(existingSid)) return 'You may only change your own alumni access';
    const courseId = String(rec.courseId || (existing && existing.courseId) || '');
    // An existing grant may be accepted or renewed, but never moved to a
    // different course: otherwise an open-course grant could be re-pointed at
    // an invitation-only course and bypass the invitation.
    if (existing && String(existing.courseId || '') !== courseId) {
        return 'An alumni grant cannot be moved to another course';
    }
    const course = (db.courses || []).find(c => c && String(c.id) === courseId);
    if (!course) return 'Course not found';
    const settings = alumniCourseSettings(course);
    if (!settings.enabled) return 'This course is not open to alumni';
    const existingStatus = String((existing && existing.status) || '').toLowerCase();
    if (settings.mode === 'invite' && !existing) return 'This course is invitation-only';
    if (settings.mode === 'invite' && existingStatus === 'active' && !alumniGrantActive(existing)) {
        return 'This invitation has expired — ask the alumni office to invite you again';
    }
    if (settings.mode === 'invite' && existingStatus && !['invited', 'active'].includes(existingStatus)) {
        return 'This invitation is no longer active';
    }
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const currentEnd = existing && existing.expiresAt ? Date.parse(String(existing.expiresAt)) : NaN;
    const keepEnd = existingStatus === 'active' && Number.isFinite(currentEnd) && currentEnd > now;
    rec.id = existing && existing.id ? existing.id : `AENR-${courseId}-${sid}`;
    rec.courseId = courseId;
    rec.studentId = sid;
    rec.accountType = 'alumni';
    rec.status = 'active';
    rec.accessDays = settings.accessDays;
    rec.expiresAt = keepEnd ? new Date(currentEnd).toISOString() : new Date(now + settings.accessDays * 86400000).toISOString();
    rec.acceptedAt = (existing && existing.acceptedAt) || nowIso;
    if (existing && existing.invitedAt) rec.invitedAt = existing.invitedAt;
    if (!rec.enrolledAt) rec.enrolledAt = nowIso;
    return null;
}
function studentAlumniGrantDeleteError(user, rec) {
    if (!user || user.role !== 'student' || !rec) return 'Not permitted';
    const sid = serverStudentId(user);
    if (!sid) return 'Your session is not linked to an alumni record';
    const aliases = studentAliases(user);
    const recSid = String(rec.studentId || '');
    if (recSid !== sid && !aliases.has(recSid)) return 'You may only change your own alumni access';
    return null;
}
// Link an existing student login to its lifelong-learner identity without
// creating a student record, admission number, or public registration.
function isAlumniAccount(user) {
    if (!user || user.role !== 'student') return false;
    const su = user.user || user;
    if (su.accountType === 'alumni' || su.alumniId) return true;
    const uRec = (db.users || []).find(u => u && String(u.username) === String(user.username)) || null;
    if (uRec && (uRec.accountType === 'alumni' || uRec.alumniId)) return true;
    const sid = serverStudentId(user);
    const student = (db.students || []).find(s => s && String(s.id) === String(sid)) || null;
    if (student) return String(student.status || '').toLowerCase() === 'alumni';
    return !!findAlumniForUser(user);
}
function markAlumniAccount(user, storedUser) {
    if (!user || user.role !== 'student') return;
    const target = storedUser || user;
    const studentId = String(user.studentId || target.studentId || '');
    const student = (db.students || []).find(s => s && String(s.id) === studentId) || null;
    const archivedStudent = !!(student && String(student.status || '').toLowerCase() === 'alumni');
    if (archivedStudent || user.accountType === 'alumni' || target.accountType === 'alumni') {
        user._allowAlumniNameMatch = true;
    }
    const alumni = findAlumniForUser(user);
    if (!alumni && !archivedStudent && user.accountType !== 'alumni' && target.accountType !== 'alumni') return;
    const linkedStudentId = String(
        user.studentId || target.studentId ||
        (alumni && alumni.studentId) || (student && student.id) || (alumni && alumni.id) || ''
    );
    const alumniId = String(
        (alumni && alumni.id) || user.alumniId || target.alumniId || ''
    );
    const alumniSince = (alumni && alumni.gradYear) || user.alumniSince || target.alumniSince || '';
    for (const rec of [user, target]) {
        if (!rec) continue;
        rec.accountType = 'alumni';
        if (alumniId) rec.alumniId = alumniId;
        if (linkedStudentId) rec.studentId = linkedStudentId;
        if (alumniSince !== '') rec.alumniSince = alumniSince;
    }
}

// ---- Course-sequence enforcement (server-authoritative) -------------------
// Reads that would expose locked course material, and writes that would create
// progress/registration inside a locked course, are checked here. The browser
// still renders the same state for a friendly UI; this is the boundary that
// cannot be bypassed by calling the API directly.
const COURSE_GATED_READ_STORES = new Set(['lessons', 'quizzes', 'exams', 'notes', 'questionBank']);
const COURSE_GATED_WRITE_STORES = new Set(['submissions', 'examRegistrations', 'quizRegistrations', 'retakeRequests']);
const COURSE_GATE_INVALIDATE_STORES = new Set([
    'settings', 'students', 'alumni', 'studyCenters', 'courses', 'enrollments',
    'grades', 'submissions', 'quizzes', 'exams', 'lessons',
    'lessonCompletions', 'courseCompletions'
]);

function courseGateLookup() { return courseGate.createLookup(db); }

function filterCourseLockedRows(user, store, rows, lookup) {
    if (!user || user.role !== 'student' || !COURSE_GATED_READ_STORES.has(store)) return rows;
    const sid = serverStudentId(user);
    if (!sid) return rows;
    const ctx = courseGate.contextFor(db, sid);
    if (!ctx.gated || !ctx.allowed) return rows;
    const lk = lookup || courseGateLookup();
    return (rows || []).filter(rec => {
        // An "Ungated" assessment is deliberately usable even when its course
        // is still locked; the flag is set by staff on the assessment record.
        if ((store === 'exams' || store === 'quizzes') && rec && rec.ungated === true) return true;
        const cid = courseGate.resolveCourseId(store, rec, lk);
        return !cid || ctx.allowed.has(String(cid));
    });
}

function courseGateReadDenied(user, store, rec, lookup) {
    if (!user || user.role !== 'student' || !rec || !COURSE_GATED_READ_STORES.has(store)) return null;
    if ((store === 'exams' || store === 'quizzes') && (rec.ungated === true || isOpenWindowValue(rec.openWindow))) return null;
    // An exam whose window is currently open is readable by every student.
    if (store === 'exams' && courseGate.isUngatedAssessment(db, store, rec)) return null;
    const sid = serverStudentId(user);
    if (!sid) return null;
    const cid = courseGate.resolveCourseId(store, rec, lookup || courseGateLookup());
    if (!cid) return null;
    const access = courseGate.courseAccess(db, sid, cid);
    return access.ok ? null : courseGate.lockedMessage(access);
}

function courseGateWriteDenied(user, store, rec, lookup) {
    if (!user || user.role !== 'student' || !rec || !COURSE_GATED_WRITE_STORES.has(store)) return null;
    if (courseGate.isUngatedAssessment(db, store, rec)) return null;
    const sid = serverStudentId(user);
    if (!sid) return null;
    const cid = courseGate.resolveCourseId(store, rec, lookup || courseGateLookup());
    if (!cid) return null;
    const access = courseGate.courseAccess(db, sid, cid);
    return access.ok ? null : courseGate.lockedMessage(access);
}

// The authoritative audit entry for a course-sequence override. The browser
// also writes a log entry, but only this one is trusted: it runs inside the
// authenticated write handler, after the change has been accepted.
function auditContentGateChange(oldRec, newRec, user) {
    try {
        const diff = courseGate.gateDiff(oldRec, newRec);
        if (!diff.changed) return;
        auditLog('content-gate-update', 'settings', diff, user && user.username);
    } catch (e) { console.error('content-gate audit failed:', e.message); }
}
// A stable id for the grade of one attempt, so the server and the browser
// always write the SAME record (no duplicates when both write it).
function assessmentGradeId(studentId, quizId) {
    const clean = v => String(v == null ? '' : v).replace(/[^A-Za-z0-9_-]/g, '_');
    return 'GRADE-' + clean(studentId) + '-' + clean(quizId);
}
// Create (or refresh) the grade record that belongs to a marked submission.
// The SERVER is the only writer of a grade record that comes from a paper, so
// there can never be two copies of the same mark.
// Returns { id, created } so the caller can tell a fresh record from an
// updated one.
function upsertGradeFromSubmission(sub, marked, band, assessment, scoredBy) {
    const studentId = String(sub.studentId || '');
    const quizId = String(sub.quizId || sub.examId || '');
    const courseId = String((assessment && assessment.courseId) || sub.courseId || '');
    // A grade always belongs to a learner and an assessment.
    if (!studentId || !quizId) return null;
    const existing = (db.grades || []).find(x => x && String(x.studentId) === studentId && String(x.quizId) === quizId);
    const id = existing ? existing.id : assessmentGradeId(studentId, quizId);
    const entry = {
        id: id,
        studentId: studentId,
        submissionId: sub.id,
        courseId: courseId,
        score: marked.score,
        grade: band.grade,
        gpa: band.gpa,
        type: (assessment && assessment.assessmentType) || 'exam',
        quizId: quizId,
        semester: Number(sub.semester != null ? sub.semester : ((assessment && assessment.semester) != null ? assessment.semester : 1)) || 1,
        gradedAt: new Date().toISOString(),
        scoredBy: scoredBy || 'server'
    };
    const gi = (db.grades || []).findIndex(x => x && x.id === id);
    if (gi >= 0) db.grades[gi] = entry; else db.grades.push(entry);
    // Refresh the COURSE result as soon as a component is marked. This is the
    // bridge that makes an exam/quiz/CAT reach the transcript; the transcript
    // itself keeps printing the course-level GRD record, never this one.
    const courseResult = courseId
        ? syncCourseGradeFromAssessments(studentId, courseId, entry.semester, {})
        : null;
    return {
        id: id,
        created: gi < 0,
        courseGradeId: courseResult && courseResult.id ? courseResult.id : null,
        courseGradeComplete: !!(courseResult && courseResult.complete),
        courseGradeRecorded: !!(courseResult && courseResult.recorded)
    };
}


// ---- Assessment window (server authority) ------------------------------
const ASSESSMENT_GRACE_DAYS = 4;
// The Date/Time fields in the exam and quiz forms are wall-clock times at the
// campus, not UTC. The server container runs in UTC, so comparing those strings
// directly made a 17:00 East Africa exam look like it opened at 20:00 local and
// rejected every learner in between. Resolve the campus timezone first, then
// compare actual instants.
const ASSESSMENT_DEFAULT_TIME_ZONE = 'Africa/Nairobi';
const ASSESSMENT_TIME_ZONES = {
    KENYA: 'Africa/Nairobi', KE: 'Africa/Nairobi',
    UGANDA: 'Africa/Kampala', UG: 'Africa/Kampala',
    TANZANIA: 'Africa/Dar_es_Salaam', TZ: 'Africa/Dar_es_Salaam',
    RWANDA: 'Africa/Kigali', RW: 'Africa/Kigali',
    BURUNDI: 'Africa/Bujumbura', BI: 'Africa/Bujumbura',
    ETHIOPIA: 'Africa/Addis_Ababa', ET: 'Africa/Addis_Ababa',
    'SOUTH SUDAN': 'Africa/Juba', SS: 'Africa/Juba',
    SOMALIA: 'Africa/Mogadishu', SO: 'Africa/Mogadishu',
    ZAMBIA: 'Africa/Lusaka', ZM: 'Africa/Lusaka',
    TOGO: 'Africa/Lome', TG: 'Africa/Lome',
    NIGERIA: 'Africa/Lagos', NG: 'Africa/Lagos',
    GHANA: 'Africa/Accra', GH: 'Africa/Accra',
    CAMEROON: 'Africa/Douala', CM: 'Africa/Douala'
};
function assessmentTimeZone(a, user) {
    const explicit = String((a && (a.timeZone || a.timezone)) || '').trim();
    if (explicit) {
        try { new Intl.DateTimeFormat('en-US', { timeZone: explicit }).format(new Date()); return explicit; } catch {}
    }
    const names = [];
    if (a && a.country) names.push(String(a.country).trim().toUpperCase());
    try {
        const sid = serverStudentId(user || {});
        const student = sid ? findStudentById(sid) : null;
        if (student) {
            if (student.country) names.push(String(student.country).trim().toUpperCase());
            const center = findCenterById(student.studyCenterId);
            if (center && center.country) names.push(String(center.country).trim().toUpperCase());
            const regionId = (center && center.regionId) || student.regionId;
            const region = regionId ? findRegionById(regionId) : null;
            if (region && region.country) names.push(String(region.country).trim().toUpperCase());
        }
    } catch {}
    for (const name of names) if (ASSESSMENT_TIME_ZONES[name]) return ASSESSMENT_TIME_ZONES[name];
    return ASSESSMENT_DEFAULT_TIME_ZONE;
}
function assessmentTimePartsServer(time) {
    const raw = String(time || '').trim();
    if (!raw) return { start: '', end: '' };
    const range = raw.match(/(\d{1,2}):(\d{2})\s*(?:-|\u2013|to|\u2014)\s*(\d{1,2}):(\d{2})/i);
    if (range) {
        const pad = n => String(n).padStart(2, '0');
        return { start: pad(range[1]) + ':' + pad(range[2]), end: pad(range[3]) + ':' + pad(range[4]) };
    }
    const single = raw.match(/(\d{1,2}):(\d{2})/);
    if (single) { const p = String(single[1]).padStart(2, '0') + ':' + String(single[2]).padStart(2, '0'); return { start: p, end: '' }; }
    return { start: '', end: '' };
}
// Convert a wall-clock date/time in an IANA timezone to a UTC epoch. The
// zones used by the institution have no daylight-saving transition, but the
// two-pass offset calculation also behaves correctly at a DST boundary.
function assessmentEpoch(day, clock, timeZone) {
    const dm = String(day || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!dm) return NaN;
    const tm = String(clock || '00:00').match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!tm) return NaN;
    const guess = Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]),
        Number(tm[1]), Number(tm[2]), Number(tm[3] || 0));
    try {
        const dtf = new Intl.DateTimeFormat('en-US', {
            timeZone: timeZone || ASSESSMENT_DEFAULT_TIME_ZONE, hour12: false,
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit'
        });
        const offsetAt = (ms) => {
            const p = {};
            for (const part of dtf.formatToParts(new Date(ms))) if (part.type !== 'literal') p[part.type] = part.value;
            let hour = Number(p.hour); if (hour === 24) hour = 0;
            const asUTC = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day),
                hour, Number(p.minute), Number(p.second));
            return asUTC - ms;
        };
        let epoch = guess - offsetAt(guess);
        const settled = guess - offsetAt(epoch);
        if (Number.isFinite(settled)) epoch = settled;
        return epoch;
    } catch { return guess; }
}
// Manual close date wins; then the end time in the Time field; then the
// 4-day default. The Time field also sets the earliest start of the day.
function assessmentWindowServer(a, user) {
    const now = Date.now();
    if (!a) return { opensAtISO: '', closesAtISO: '', closesAt: '', closed: false, notYetOpen: false, timeZone: ASSESSMENT_DEFAULT_TIME_ZONE, openWindow: false };
    const openWindow = isOpenWindowValue(a.openWindow);
    const timeZone = assessmentTimeZone(a, user);
    const t = assessmentTimePartsServer(a.time);
    const baseDay = String(a.opensAt || a.date || '').slice(0, 10);
    let opensAtISO = '';
    let opensAtEpoch = NaN;
    if (baseDay) {
        const start = t.start || '00:00';
        opensAtISO = baseDay + 'T' + start + ':00';
        opensAtEpoch = assessmentEpoch(baseDay, start, timeZone);
    }
    let closesAt = a.closesAt || '';
    let closesAtISO = '';
    let closesAtEpoch = NaN;
    if (closesAt) {
        const closeDay = String(closesAt).slice(0, 10);
        closesAtISO = closeDay + 'T23:59:59';
        closesAtEpoch = assessmentEpoch(closeDay, '23:59:59', timeZone);
    } else if (baseDay && t.end) {
        closesAtISO = baseDay + 'T' + t.end + ':00';
        closesAtEpoch = assessmentEpoch(baseDay, t.end, timeZone);
        closesAt = baseDay;
    } else if (baseDay) {
        const d = new Date(baseDay + 'T12:00:00Z');
        if (!isNaN(d.getTime())) {
            d.setUTCDate(d.getUTCDate() + ASSESSMENT_GRACE_DAYS);
            closesAt = d.toISOString().slice(0, 10);
            closesAtISO = closesAt + 'T23:59:59';
            closesAtEpoch = assessmentEpoch(closesAt, '23:59:59', timeZone);
        }
    }
    return {
        opensAtISO, closesAtISO, closesAt, timeZone, openWindow,
        opensAtEpoch, closesAtEpoch,
        closed: openWindow ? false : (Number.isFinite(closesAtEpoch) && now > closesAtEpoch),
        notYetOpen: openWindow ? false : (Number.isFinite(opensAtEpoch) && now < opensAtEpoch)
    };
}

function scopeWrite(user, store, rec, existing) {
    // Coordinators (country OR region bound) may write counters ONLY for the
    // payment receipt keys they need while recording payments. This guard runs
    // for every coordinator regardless of country scope so a region coordinator
    // cannot forge the global staff / other counters either.
    if (user && user.role === 'coordinator' && store === 'counters') {
        return isPaymentCounterKey(rec && rec.key) ? null : 'Not permitted';
    }
    const scope = countryScopeOf(user);
    if (!scope) return null;
    if (['users', 'settings', 'sessions', 'maintenanceBypassTokens', 'audit'].includes(store)) return 'Not permitted';
    if (store === 'counters') return isPaymentCounterKey(rec && rec.key) ? null : 'Not permitted';
    const tagged = rec && rec.country ? String(rec.country) : '';
    const cur = existing && existing.country ? String(existing.country) : '';
    if (tagged && tagged !== scope) return 'Outside your country scope';
    if (cur && cur !== scope) return 'Outside your country scope';
    if (rec && !rec.country) rec.country = scope;
    return null;
}
// Study centers must keep globally-unique short codes: the code is the exact
// token embedded in admission numbers (NF/UNSC/09-26/001), so a duplicate
// would corrupt students' admission numbers across centers.
function studyCenterCodeConflict(rec) {
    try {
        if (!rec || !rec.code) return null;
        const code = String(rec.code).toUpperCase();
        const id = rec.id;
        const hit = (db.studyCenters || []).find(r => r && String(r.code || '').toUpperCase() === code && String(r.id) !== String(id));
        return hit ? String(hit.code) : null;
    } catch (e) { return null; }
}

// ---------------------------------------------------------------------------
// Public (unauthenticated) surface allowlists
//
// The login screen and the public registration form have to work for a
// visitor with no session, so a small, explicit slice of the data stays
// readable anonymously. Everything else - M-Pesa/SMS credentials, the
// WhatsApp sender, fee rules, admission-sequence state, PDF templates,
// signature images and the whole student database - is staff-only and must
// never be handed to an anonymous caller.
//
// These lists are the ONLY thing an anonymous visitor can read. A store that
// is not listed here stays fully private; a listed store is filtered row by
// row through the projections below.
// ---------------------------------------------------------------------------

// Settings records an anonymous visitor may read.
//   branding   - school identity shown on the login screen (public fields only)
//   academic   - programme list used by the registration form
//   maintenance- on/off flag shown on the login screen
const PUBLIC_SETTING_KEYS = new Set(['branding', 'academic', 'maintenance']);

// Branding fields that must never leave the server for an anonymous visitor:
// the registrar/dean/director signature images, the college stamp and the
// tax PIN. They are used on transcripts, diplomas and receipts - staff only.
const PRIVATE_BRANDING_FIELDS = new Set([
    'sig_registrar', 'sig_dean', 'sig_director', 'sig_finance', 'college_stamp', 'collegeStamp',
    'kraPin', 'paidSignature', 'receivedSignature', 'stamp', 'sig_stamp', 'signatureLayout'
]);

// Study-centre and region rows are needed by the public registration form.
// Only these columns are exposed; anything added to those records later stays
// server-side by default.
const PUBLIC_CENTER_FIELDS = ['id', 'name', 'code', 'country', 'regionId', 'address'];
const PUBLIC_REGION_FIELDS = ['id', 'name', 'country'];

// The Student Hub needs lesson/note metadata to draw courses, search filters
// and the lesson sequence. It does not need the long lesson reference text or
// the full note body until the learner opens that lesson or note. Those two
// fields account for roughly 90% of the Hub's first payload, so student batch
// reads omit them and the single-record endpoint still returns the full record
// when the viewer (or a lazy fetch) asks for it.
const STUDENT_LESSON_FIELDS = [
    'id', 'courseId', 'title', 'titleSw', 'description', 'descriptionSw', 'order',
    'videoUrl', 'videoLang', 'videos',
    'published', 'publishAt', 'releaseMode', 'virtualEnabled', 'virtualRoom',
    'virtualPassword', 'virtualScheduled', 'virtualRecording', 'virtualLobby',
    'virtualTrainer', 'survey', 'createdAt', 'updatedAt'
];
// Only short fields travel in the list: the note BODY (content / contentSw) is
// fetched lazily when the learner opens the note, exactly as before.
const STUDENT_NOTE_FIELDS = ['id', 'courseId', 'lessonId', 'title', 'titleSw', 'createdAt', 'updatedAt'];

// Copy a record keeping only the listed columns.
function projectRecord(rec, fields) {
    if (!rec || typeof rec !== 'object') return rec;
    const out = {};
    for (const f of fields) if (rec[f] !== undefined) out[f] = rec[f];
    return out;
}

// Drop the private fields from a branding record (no-op for other records).
function stripPrivateBranding(rec) {
    if (!rec || rec.key !== 'branding') return rec;
    const out = {};
    for (const k of Object.keys(rec)) {
        if (PRIVATE_BRANDING_FIELDS.has(k)) continue;
        out[k] = rec[k];
    }
    return out;
}

// Public branding images. Logos are stored in the settings record as base64
// data URLs. Embedding those in index.html and in every light-branding response
// made the first paint download the same ~400 KB twice. The image endpoint
// below serves them once with a content-addressed, immutable URL instead.
const PUBLIC_BRANDING_IMAGE_KEYS = new Set(['logo', 'logoDark', 'receiptLogo']);
function brandingRecordHolder(rec) {
    if (!rec || typeof rec !== 'object') return null;
    return (rec.value && typeof rec.value === 'object') ? rec.value : rec;
}
function brandingImageVersion(raw) {
    try { return crypto.createHash('sha256').update(String(raw)).digest('hex').slice(0, 16); } catch (e) { return ''; }
}
function publicBrandingImageUrl(key, rec) {
    const holder = brandingRecordHolder(rec);
    const raw = holder && holder[key];
    if (!raw || typeof raw !== 'string') return '';
    if (!/^data:image\//i.test(raw)) return raw;
    // Only base64 data URLs are rewritten; anything else stays as the browser
    // already understands it.
    if (!/^data:[^,]*;base64,/i.test(raw)) return raw;
    const v = brandingImageVersion(raw);
    return '/api/branding/image/' + encodeURIComponent(key) + '.png' + (v ? '?v=' + v : '');
}
function lightBrandingView(rec) {
    if (!rec || typeof rec !== 'object') return rec;
    const drop = new Set(['schoolSeal', 'officialSeal', 'sig_registrar', 'sig_dean', 'sig_director', 'sig_finance', 'college_stamp', 'collegeStamp', 'signaturePrefs', 'signatureLayout', 'partner1Logo', 'partner2Logo', 'kraPin', 'paidSignature', 'receivedSignature', 'stamp', 'sig_stamp']);
    const apply = (src) => {
        const dst = Object.assign({}, src);
        drop.forEach(k => { try { delete dst[k]; } catch (e) {} });
        PUBLIC_BRANDING_IMAGE_KEYS.forEach(k => {
            const url = publicBrandingImageUrl(k, src);
            if (url) dst[k] = url;
        });
        return dst;
    };
    if (rec.value && typeof rec.value === 'object') {
        const out = apply(rec);
        out.value = apply(rec.value);
        return out;
    }
    return apply(rec);
}

// Decoded public branding images are tiny compared with their base64 form and
// are read on the login path. Keep them in memory; the URL hash changes when
// the underlying logo changes, so a stale entry can never be served.
const brandingImageCache = new Map();
function brandingImageFromRecord(key, rec) {
    if (!PUBLIC_BRANDING_IMAGE_KEYS.has(key)) return null;
    const holder = brandingRecordHolder(rec);
    const raw = holder && holder[key];
    if (!raw || typeof raw !== 'string') return null;
    const m = /^data:(image\/[a-zA-Z0-9.+-]+)(?:;[^,]*)?;base64,([\s\S]+)$/.exec(raw);
    if (!m) return null;
    try {
        const buf = Buffer.from(m[2], 'base64');
        if (!buf.length) return null;
        const hash = brandingImageVersion(raw);
        const cached = brandingImageCache.get(key);
        if (!cached || cached.hash !== hash) brandingImageCache.set(key, { hash, mime: m[1], buf });
        return { hash, mime: m[1], buf };
    } catch (e) { return null; }
}

// The anonymous view of the settings store: only the public keys, and for
// branding only the public fields. Applied AFTER blob injection so an
// injected blob can never re-add a signature.
function publicSettingsView(rows) {
    return (rows || []).filter(r => r && PUBLIC_SETTING_KEYS.has(r.key)).map(stripPrivateBranding);
}

// Settings records a learner's screens actually need. Everything else -
// WhatsApp/SMS/M-Pesa credentials, translation keys, access maps, admission
// counters, audit config, petty-cash templates - stays staff-only. A new
// settings record is invisible to students until it is explicitly added here.
const STUDENT_SETTING_KEYS = new Set([
    'branding', 'academic', 'contentGate', 'feeGate', 'feeRules', 'mpesa',
    'maintenance', 'documentGenFlags', 'diplomaPdfConfig',
    'completionPdfConfig', 'sessionSecurity', 'announcementBanner'
]);

// Return the student-safe projection of settings rows. Branding loses the
// signature/stamp/KRA fields, contentGate and feeGate lose every other
// student's exemptions/overrides, and M-Pesa keeps only the pay-button flag.
function studentSettingsView(user, rows) {
    const sid = serverStudentId(user);
    const student = sid ? (db.students || []).find(s => s && String(s.id) === sid) : null;
    const centerId = student && student.studyCenterId ? String(student.studyCenterId) : '';
    const center = centerId ? (db.studyCenters || []).find(c => c && String(c.id) === centerId) : null;
    const regionId = center && center.regionId ? String(center.regionId) : '';
    const out = [];
    (rows || []).forEach(r => {
        if (!r || !STUDENT_SETTING_KEYS.has(r.key)) return;
        const v = r.value !== undefined ? r.value : r;
        if (r.key === 'branding') { out.push(stripPrivateBranding(r)); return; }
        if (r.key === 'mpesa') {
            out.push({ key: 'mpesa', payButtonEnabled: !!((v && v.payButtonEnabled)) });
            return;
        }
        if (r.key === 'sessionSecurity') {
            const mins = Math.max(1, Math.min(1440, Math.round(Number(v && v.idleMinutes) || 30)));
            out.push({ key: 'sessionSecurity', value: { idleMinutes: mins } });
            return;
        }
        if (r.key === 'announcementBanner') {
            // The student banner only needs timing. Never forward arbitrary
            // future fields or staff metadata from this settings record.
            const dsRaw = Number(v && v.displaySeconds);
            const ds = Number.isFinite(dsRaw) && dsRaw > 0 ? Math.max(2, Math.min(120, Math.round(dsRaw))) : 8;
            const ivRaw = v && v.intervalSeconds;
            const ivNum = Number(ivRaw);
            const iv = (ivRaw === undefined || ivRaw === null || ivRaw === '' || !Number.isFinite(ivNum))
                ? 300 : Math.max(0, Math.min(86400, Math.round(ivNum)));
            out.push({ key: 'announcementBanner', value: { displaySeconds: ds, intervalSeconds: iv } });
            return;
        }
        if (r.key === 'contentGate') {
            const g = {
                key: 'contentGate',
                enabled: !!(v && v.enabled),
                mode: (v && v.mode) || 'global',
                locks: { ...((v && v.locks) || {}) }
            };
            if (v && Array.isArray(v.unlocked)) g.unlocked = v.unlocked.slice();
            if (sid && v && v.students && v.students[sid]) g.students = { [sid]: v.students[sid] };
            if (centerId && v && v.centers && v.centers[centerId]) g.centers = { [centerId]: v.centers[centerId] };
            if (regionId && v && v.regions && v.regions[regionId]) g.regions = { [regionId]: v.regions[regionId] };
            out.push(g);
            return;
        }
        if (r.key === 'feeGate') {
            const g = {
                key: 'feeGate',
                enabled: !!(v && v.enabled),
                amount: v && v.amount,
                day: v && v.day,
                time: v && v.time,
                tabs: (v && v.tabs) || {},
                scope: (v && v.scope) || 'all',
                mode: (v && v.mode) || 'global'
            };
            if (regionId && v && v.mode === 'per-region' && v.regions && v.regions[regionId]) {
                const rc = v.regions[regionId] || {};
                const safeRc = { ...rc };
                // A regional config carries its own per-student overrides.
                // Never hand a learner the rest of the region's list.
                safeRc.overrides = (sid && rc.overrides && rc.overrides[sid]) ? { [sid]: rc.overrides[sid] } : {};
                g.regions = { [regionId]: safeRc };
            }
            const ov = (sid && v && v.overrides && v.overrides[sid]) ? v.overrides[sid] : null;
            g.overrides = ov ? { [sid]: ov } : {};
            out.push(g);
            return;
        }
        out.push(r);
    });
    return out;
}

// Check if user can access a store
function canAccessStore(user, store, method) {
    if (user && (user.isOwner || user.role === 'owner')) return true;
    // Sensitive internal stores - admin only, never via API.
    // loginEvents carries sign-in IPs and account names, so it is admin-only
    // too (the Analytics screen that shows it is admin-only). loginStats is the
    // compact daily summary derived from it.
    if (store === 'sessions' || store === 'maintenanceBypassTokens' || store === 'loginEvents' || store === 'loginStats') {
        return hasAdminPrivileges(user);
    }
    // Allow unauthenticated reads for login screen / registration.
    // The ROWS that come back are filtered by the public allowlists above
    // (publicSettingsView / projectRecord), so this grant never exposes the
    // credential- or PII-bearing records of those stores.
    if (!user && method === 'GET' && (store === 'settings' || store === 'studyCenters' || store === 'regions')) return true;
    if (!user) return false;
    // A user who must change their password may only read their own record
    // and the settings the login screen needs; everything else waits.
    if (mustChangePassword(user)) {
        if (store === 'users' && method === 'GET') return true;
        if (store === 'settings' && method === 'GET') return true;
        return false;
    }
    // The overall admin is never limited — full view and full write on every
    // store, checked before any role/country/assistant rule below can apply.
    // The one exception: the owner decides which tabs the admin may open, and
    // a tab that is switched off removes the write access behind it.
    if (hasAdminPrivileges(user) && !isOwnerUser(user)) {
        if (method !== 'GET' && adminTabBlocked(store)) return false;
    }
    if (hasAdminPrivileges(user)) return true;
    // Students store: only admin and assistant (if enabled) may create/update/delete
    if (store === 'students' && method !== 'GET') {
        if (hasAdminPrivileges(user) || countryScopeOf(user)) return true;
        if (user.role === 'assistant') {
            const access = settingValue('assistantAccess');
            if (!access || access['students'] !== false) return true;
            return false;
        }
        return false;
    }
    // Fee agreements + waivers: reads for staff, writes admin/finance/registrar/assistant(with Finance tab)
    if (store === 'feeAgreements' || store === 'waivers') {
        if (method === 'GET') return true;
        if (hasAdminPrivileges(user) || user.role === 'finance' || user.role === 'registrar' || countryScopeOf(user)) return true;
        if (user.role === 'assistant') {
            const access = settingValue('assistantAccess');
            if (!access || access['finance'] !== false) return true;
            return false;
        }
        return false;
    }
    if (FINANCE_ADMIN_ROLES.has(user.role)) return true;

    if (user.role === 'student') {
        if (STUDENT_DENY_STORES.has(store)) return false;
        // A grade is written by the learner only as a request to have their own
        // submission marked; the server re-marks it and owns the score.
        if (method !== 'GET' && store === 'grades') return true;
        if (method !== 'GET' && !STUDENT_WRITE_STORES.has(store)) return false;
        if (method === 'GET' && store === 'payments') return true; // filtering happens in the handler
        return true;
    }

    // NOTE: read-only exceptions for specific settings keys (branding, academic)
    // live at the /api/db route level, where the requested key IS in scope.
    // canAccessStore is store-only and stays strict: settings is never granted
    // here, so no unintended settings key ever leaks to non-admin roles.
// Country administrator: coordinator bound to a country (no region).
    // Near-admin access scoped to their country — can access everything
    // except Settings, global admin stores, and audit logs. Can also
    // create regions and study centers for their country. The counters
    // store is granted but key-scoped (payment receipt counters only; see
    // isPaymentCounterKey in scopeWrite + filterStoreForUser).
    if (countryScopeOf(user)) {
        if (store === 'users' || store === 'sessions' || store === 'maintenanceBypassTokens' || store === 'settings' || store === 'audit') return false;
        return true;
    }
    // Coordinator: sub-admin scoped to their region.
    if (user.role === 'coordinator') {
        if (['settings','regions','users'].includes(store)) return false;
        if (['courses','exams','quizzes','questionBank','lessons'].includes(store) && method !== 'GET') return false;
        if (!FINANCIAL_STORES.has(store)) return true;
        return true;
    }

    // Assistant admin: granular per-tab toggles stored in settings:assistantAccess
    if (user.role === 'assistant') {
        // Only admin can change the assistantAccess config itself
        if (store === 'settings' && method !== 'GET') {
            // Defer to later check for assistantAccess key; but block changing it
            // We need the parsed body to check key, but here we only have store/method.
            // Allow PUT to settings only if the tab 'settings' is enabled; the
            // specific 'assistantAccess' key check is done in the PUT handler.
            const access = settingValue('assistantAccess');
            if (store === 'settings' && access && access['settings'] === false) return false;
        }
        const access = settingValue('assistantAccess');
        // If no config yet, default to allow all (so new assistant isn't locked out)
        if (!access) return true;
        const tab = STORE_TO_TAB[store];
        if (tab) {
            if (access[tab] === false) return false;
            // Also deny financial stores if finance tab disabled
            if (FINANCIAL_STORES.has(store) && access['finance'] === false) return false;
            return true;
        }
        if (!FINANCIAL_STORES.has(store)) return true;
        return false;
    }

    // Restricted/legacy roles — never let an unknown role slip through the net
    if (user.role === 'librarian') {
        // Library desk: manage books/borrows; read student names for borrowing only
        if (['books', 'library', 'borrows', 'borrowings', 'bookCategories'].includes(store)) return true;
        if (store === 'students' && method === 'GET') return true;
        return false;
    }
    if (user.role === 'staff' || user.role === 'teacher' || user.role === 'trainer') {
        if (!FINANCIAL_STORES.has(store) && method === 'GET') return true;
        return false;
    }

    // Unknown role: read-only on non-financial stores, never writes, never finance
    if (!FINANCIAL_STORES.has(store) && method === 'GET') return true;

    return false;
}

// Meeting visibility: staff see rooms whose roles include them (or open rooms);
// students only see Virtual Hall meetings scoped to them.
function meetingVisibleTo(user, mtg) {
    if (!user || !mtg) return false;
    if (hasAdminPrivileges(user)) return true;
    const aud = mtg.audience || {};
    const roles = Array.isArray(aud.roles) ? aud.roles : [];
    if (user.role === 'student') {
        if (mtg.kind !== 'hall') return false;
        if (roles.length && !roles.includes('student')) return false;
        const su = user.user || {};
        const sid = String(su.studentId || '');
        const stu = sid ? findStudentById(sid) : null;
        const myCenter = stu ? (stu.studyCenterId || '') : '';
        let myRegion = '';
        if (myCenter) {
            const c = findCenterById(myCenter);
            myRegion = c ? (c.regionId || '') : '';
        }
        const rids = Array.isArray(aud.regionIds) ? aud.regionIds.map(String) : [];
        const cids = Array.isArray(aud.centerIds) ? aud.centerIds.map(String) : [];
        if (rids.length && !rids.includes(String(myRegion))) return false;
        if (cids.length && !cids.includes(String(myCenter))) return false;
        return true;
    }
    if (roles.length && !roles.includes(user.role)) return false;
    if (user.role === 'coordinator') {
        const myRegion = user.user.regionId || '';
        const rids = Array.isArray(aud.regionIds) ? aud.regionIds.map(String) : [];
        if (rids.length && myRegion && !rids.includes(String(myRegion))) return false;
    }
    return true;
}
// A learner's own assessment scope. The browser narrows the same lists for
// presentation, but this is the authority: a student can read only the
// assessments for their active enrolled courses and their own country,
// region and study center. Table exams need their own registration (or an
// open-window exam deliberately published to all enrolled learners), and the
// same applies to CATs, exams and scheduled quizzes. Ordinary lesson quizzes
// remain course work for every learner enrolled in the course.
function learnerAssessmentContext(user) {
    const sid = serverStudentId(user || {});
    if (!sid) return null;
    const student = findStudentById(sid)
        || findAlumniForUser(user || {})
        || null;
    if (!student) return null;
    const canonicalId = String(student.studentId || student.id || sid);
    const aliases = studentAliases(user || {});
    aliases.add(String(student.id || ''));
    aliases.add(canonicalId);
    if (student.studentId) aliases.add(String(student.studentId));
    if (student.admissionNumber) aliases.add(String(student.admissionNumber));
    const center = findCenterById(student.studyCenterId) || null;
    const region = findRegionById((center && center.regionId) || student.regionId) || null;
    const enrolledCourseIds = new Set((db.enrollments || [])
        .filter(e => e && aliases.has(String(e.studentId)))
        .map(e => String(e.courseId)));
    // Active alumni access grants are course enrolments too. Invitations do
    // not count until the learner accepts them, and closing a course to alumni
    // closes its grants with it.
    (db.alumniEnrollments || [])
        .filter(g => {
            if (!g || !aliases.has(String(g.studentId)) || !alumniGrantActive(g)) return false;
            const course = findCourseById(g.courseId);
            return !!(course && alumniCourseSettings(course).enabled);
        })
        .forEach(g => enrolledCourseIds.add(String(g.courseId)));
    const examRegIds = new Set((db.examRegistrations || [])
        .filter(r => r && aliases.has(String(r.studentId)))
        .map(r => String(r.examId || r.quizId)));
    const quizRegIds = new Set((db.quizRegistrations || [])
        .filter(r => r && aliases.has(String(r.studentId)))
        .map(r => String(r.quizId)));
    const retakeExamIds = new Set((db.retakeRequests || [])
        .filter(r => r && aliases.has(String(r.studentId)) && r.status !== 'rejected')
        .map(r => String(r.examId)));
    // Supplementary papers are student-specific: only an approved retake grant
    // unlocks one. Include both ids because a retake of a supplementary paper
    // records the supp paper in examId and the next paper in supplementaryExamId.
    const approvedSuppExamIds = new Set();
    (db.retakeRequests || []).forEach(r => {
        if (!r || !aliases.has(String(r.studentId)) || r.status !== 'approved') return;
        if (r.supplementaryExamId) approvedSuppExamIds.add(String(r.supplementaryExamId));
        if (r.examId) approvedSuppExamIds.add(String(r.examId));
    });
    const submittedIds = new Set((db.submissions || [])
        .filter(r => r && aliases.has(String(r.studentId)))
        .map(r => String(r.quizId)));
    return {
        studentId: canonicalId,
        student,
        centerId: String(student.studyCenterId || (center && center.id) || ''),
        regionId: String((center && center.regionId) || student.regionId || (region && region.id) || ''),
        country: String(student.country || (center && center.country) || (region && region.country) || ''),
        enrolledCourseIds,
        examRegIds,
        quizRegIds,
        retakeExamIds,
        approvedSuppExamIds,
        submittedIds
    };
}
function assessmentInLearnerScope(ctx, rec) {
    if (!ctx || !rec) return false;
    const recId = String(rec.id || '');
    // Owner/admin region + centre scope. Existing registrations, submissions,
    // retakes and per-student centre overrides always keep their access so no
    // learner loses a paper that was already granted to them.
    const ov = (rec.centerAccessOverrides && typeof rec.centerAccessOverrides === 'object') ? rec.centerAccessOverrides : {};
    const student = ctx.student || {};
    const keys = [ctx.studentId, student.id, student.studentId, student.admissionNumber].filter(Boolean).map(String);
    const overrideAllowed = keys.some(k => ov[k] === true);
    const scopedBypass = overrideAllowed
        || (ctx.examRegIds && ctx.examRegIds.has(recId))
        || (ctx.quizRegIds && ctx.quizRegIds.has(recId))
        || (ctx.submittedIds && ctx.submittedIds.has(recId))
        || (ctx.retakeExamIds && ctx.retakeExamIds.has(recId))
        || (ctx.approvedSuppExamIds && ctx.approvedSuppExamIds.has(recId));
    if (rec.country && (!ctx.country || String(rec.country) !== String(ctx.country))) return false;
    if (!scopedBypass) {
        if (rec.studyCenterId && (!ctx.centerId || String(rec.studyCenterId) !== String(ctx.centerId))) return false;
        const regionIds = new Set();
        if (rec.regionId) regionIds.add(String(rec.regionId));
        if (Array.isArray(rec.regionIds)) rec.regionIds.forEach(r => { if (r) regionIds.add(String(r)); });
        if (regionIds.size && (!ctx.regionId || !regionIds.has(String(ctx.regionId)))) return false;
        const mode = String(rec.centerScopeMode || 'all').toLowerCase();
        const scopeIds = Array.isArray(rec.centerScopeIds) ? rec.centerScopeIds.map(String).filter(Boolean) : [];
        if (scopeIds.length) {
            const myCenter = String(ctx.centerId || '');
            if (mode === 'include' && (!myCenter || !scopeIds.includes(myCenter))) return false;
            if (mode === 'exclude' && myCenter && scopeIds.includes(myCenter)) return false;
        }
    }
    return true;
}
// Server-side scope enforcement for learner writes: a submission, exam
// registration or quiz registration must belong to an assessment the learner
// can actually access (region + centre scope). Staff writes are unaffected.
function studentScopedAssessmentError(user, store, rec) {
    if (!user || user.role !== 'student' || !rec) return null;
    if (store !== 'submissions' && store !== 'examRegistrations' && store !== 'quizRegistrations') return null;
    const ctx = learnerAssessmentContext(user);
    if (!ctx) return 'Your session is not linked to a student record';
    let target = null;
    if (store === 'submissions') {
        const ids = [rec.quizId, rec.examId].filter(Boolean).map(String);
        target = (db.exams || []).find(e => e && (ids.includes(String(e.id)) || (e.linkedQuizId && ids.includes(String(e.linkedQuizId))))) || null;
        if (!target) target = (db.quizzes || []).find(q => q && ids.includes(String(q.id))) || null;
    } else if (store === 'examRegistrations') {
        target = (db.exams || []).find(e => e && String(e.id) === String(rec.examId)) || null;
    } else {
        target = (db.quizzes || []).find(q => q && String(q.id) === String(rec.quizId)) || null;
        if (!target) target = (db.exams || []).find(e => e && String(e.linkedQuizId || '') === String(rec.quizId)) || null;
    }
    if (target && !assessmentInLearnerScope(ctx, target)) {
        return 'This assessment is not available for your region or study center.';
    }
    return null;
}
function isScheduledLearnerAssessment(rec) {
    // opensAt/closesAt is just the availability window of an ordinary course
    // quiz; it does not turn that quiz into a registered sitting. A real
    // scheduled assessment carries a date/time (CATs and exams are handled by
    // their assessment type regardless).
    return !!(rec && (rec.date || rec.time || isOpenWindowValue(rec.openWindow)));
}
function isCourseworkQuizServer(rec) {
    if (!rec) return false;
    const type = String(rec.assessmentType || '').toLowerCase();
    return (type === 'quiz' || !type) && !isScheduledLearnerAssessment(rec);
}
function isOpenWindowValue(value) {
    // Older imported rows sometimes store openWindow as a string or number.
    // Treat every true-like form exactly like true so an open paper is never
    // mistaken for a closed or not-yet-open one.
    return value === true || value === 'true' || value === 1 || value === '1';
}

function filterLearnerAssessments(user, store, rows, ctxIn) {
    const ctx = ctxIn || learnerAssessmentContext(user);
    if (!ctx) return [];
    const activeCourses = new Set((db.courses || [])
        .filter(c => c && c.status !== 'inactive')
        .map(c => String(c.id)));
    return (rows || []).filter(rec => {
        if (!rec || rec.published === false) return false;
        const id = String(rec.id);
        const types = [rec.type, rec.assessmentType].map(v => String(v || '').toLowerCase());
        const isSupplementary = types.includes('supplementary');
        const isExam = store === 'exams' || types.includes('exam') || isSupplementary;

        // A supplementary paper is learner-specific. An open-window flag must
        // never bypass the approved retake grant that makes it available.
        if (store === 'exams' && isSupplementary && !ctx.approvedSuppExamIds.has(id)) return false;

        // Resolve region/centre scope before the enrolment and open-window
        // shortcuts: a scoped exam must not leak to another region or centre
        // just because its window is currently open.
        const scopeOk = assessmentInLearnerScope(ctx, rec);

        // Open-ended or currently-open exams are published to every student,
        // even without an active enrolment. This keeps an open paper usable
        // when an imported student has no course-enrolment row.
        if (scopeOk && store === 'exams' && isOpenWindowValue(rec.openWindow)) return true;
        if (store === 'exams') {
            try {
                const now = Date.now();
                const base = String(rec.date || '').slice(0, 10);
                if (base) {
                    const t = rec.time ? String(rec.time).split('-')[0].trim() : '00:00';
                    const start = new Date(base + 'T' + t + ':00');
                    if (!isNaN(start.getTime()) && rec.date && rec.time) {
                        const durMins = (rec.durationDays || 0) * 1440 + (rec.durationHours || 0) * 60 + (rec.durationMinutes || 0) + (rec.timeLimitDays || 0) * 1440 + (rec.timeLimitHours || 0) * 60 + (rec.timeLimitMinutes || 0) || parseInt(rec.duration || rec.timeLimit || 0) || 0;
                        const close = durMins > 0 ? start.getTime() + durMins * 60000 : start.getTime() + 4 * 86400000;
                        if (now >= start.getTime() && now <= close && scopeOk) return true;
                    }
                }
            } catch (e) {}
        }

        if (!activeCourses.has(String(rec.courseId))) return false;
        if (!scopeOk) return false;

        if (store === 'exams') {
            // The exam catalogue is shared with learners so they can see every
            // published sitting - future, current, past and missed. A paper is
            // never hidden just because the student has no enrolment row (many
            // imported accounts never got one) or has not registered yet.
            // Supplementary papers remain student-specific and require an
            // approved retake grant.
            if (isSupplementary) return ctx.approvedSuppExamIds.has(id);
            return true;
        }
        if (store === 'quizzes') {
            // Ordinary lesson quizzes stay inside the learner's courses. A quiz
            // explicitly filed as an exam follows the same visibility as an exam.
            if (isExam) {
                if (isSupplementary) return ctx.approvedSuppExamIds.has(id);
                return true;
            }
            if (!ctx.enrolledCourseIds.has(String(rec.courseId))) return false;
            if (isOpenWindowValue(rec.openWindow)) return true;
            if (ctx.quizRegIds.has(id) || ctx.examRegIds.has(id) || ctx.submittedIds.has(id)) return true;
            return isCourseworkQuizServer(rec);
        }
        return false;
    });
}

// Restrict which rows of a store a user may see. Students only ever see their
// own student record and their own login record (users store).
function filterStoreForUser(user, store, rows, opts) {
    if (user && user.role === 'student') {
        const su = user.user || {};
        const uid = String(user.username || '').trim();
        const sid = String(su.studentId || serverStudentId(user) || '').trim();
        const alumniId = String(su.alumniId || '').trim();
        const uidDigits = uid.replace(/[^0-9]/g, '').slice(-9);
        const nameLower = String(su.name || user.username || '').trim().toLowerCase();
        if (store === 'students') {
            return rows.filter(r => {
                if (!r) return false;
                if (String(r.id) === sid || String(r.id) === uid || String(r.id) === 'STU-' + uid || String(r.id) === 'STU-' + sid) return true;
                if (r.admissionNumber && (String(r.admissionNumber) === uid || String(r.admissionNumber) === sid)) return true;
                if (r.phone && uidDigits && String(r.phone).replace(/[^0-9]/g,'').slice(-9) === uidDigits) return true;
                if (r.phone && String(r.phone) === uid) return true;
                if (r.email && String(r.email).toLowerCase() === uid.toLowerCase()) return true;
                if (r.email && sid && String(r.email).toLowerCase() === String(sid).toLowerCase()) return true;
                if (nameLower && r.name && String(r.name).trim().toLowerCase() === nameLower) return true;
                return false;
            });
        }
        if (store === 'users') {
            return rows.filter(r => r && String(r.username) === uid);
        }
        // Per-learner records: a student may ONLY ever see their own rows.
        // Grades, submissions, attendance, enrolments and exam/quiz registrations
        // are keyed by studentId and were previously readable by any signed-in
        // student account.
        const LEARNER_OWNED = ['grades', 'submissions', 'attendance', 'enrollments', 'alumniEnrollments',
            'examRegistrations', 'quizRegistrations', 'retakeRequests', 'seating'];
        if (LEARNER_OWNED.includes(store)) {
            const learnerAliases = studentAliases(user);
            return rows.filter(r => r && (String(r.studentId) === sid || String(r.studentId) === uid || learnerAliases.has(String(r.studentId))));
        }
        // Alerts are staff/system notices (they contain other learners' names and
        // reasons). Students must not see the alert log at all.
        if (store === 'alerts' || store === 'lessonFiles') return [];
        if (store === 'courseCompletions') {
            return rows.filter(r => r && (String(r.studentId) === sid || String(r.studentId) === uid));
        }
        if (store === 'payments') {
            // Payments are per-learner on every read path (batch too). This was
            // only enforced in the single-store GET handler, so /api/db/batch
            // returned the whole payments ledger to a student Hub. Match the
            // same linked IDs/phone used for the learner's own records.
            const aliases = studentAliases(user);
            aliases.add(sid); aliases.add(uid);
            return rows.filter(r => {
                if (!r) return false;
                if (aliases.has(String(r.studentId))) return true;
                if (r.studentPhone) {
                    const sp = String(r.studentPhone).trim();
                    if (sp === uid) return true;
                    if (uidDigits && sp.replace(/[^0-9]/g, '').slice(-9) === uidDigits) return true;
                }
                return false;
            });
        }
        if (store === 'feeAgreements') {
            return rows.filter(r => r && (String(r.studentId) === sid || String(r.studentId) === uid));
        }
        if (store === 'waivers') {
            return rows.filter(r => r && (String(r.studentId) === sid || String(r.studentId) === uid));
        }
        if (store === 'lessonUnlocks' || store === 'lessonCompletions') {
            // Drip records are per-learner: a student may only ever see their own.
            return rows.filter(r => r && (String(r.studentId) === sid || String(r.studentId) === uid));
        }
        if (store === 'meetings') {
            return rows.filter(r => r && meetingVisibleTo(user, r));
        }
        if (store === 'alumni') {
            return rows.filter(r => {
                if (!r) return false;
                if (r.studentId && (String(r.studentId) === sid || String(r.studentId) === uid)) return true;
                if (r.id && (String(r.id) === sid || String(r.id) === uid || (alumniId && String(r.id) === alumniId))) return true;
                if (r.userId && String(r.userId) === uid) return true;
                if (r.phone && uidDigits && String(r.phone).replace(/[^0-9]/g,'').slice(-9) === uidDigits) return true;
                if (r.phone && String(r.phone) === uid) return true;
                if (r.email && String(r.email).toLowerCase() === uid.toLowerCase()) return true;
                if (nameLower && r.name && String(r.name).trim().toLowerCase() === nameLower) return true;
                return false;
            });
        }
        // Assessment definitions are shared curriculum, but a learner may only
        // see the requests that belong to them. Registrations alone were already
        // scoped above; the exam/quiz rows that feed the student screens were not.
        if (store === 'exams' || store === 'quizzes') {
            return filterLearnerAssessments(user, store, rows, opts && opts.learnerCtx);
        }
    }
    // Country filtering for all authenticated users (except main admin).
    // Main admin (role === 'admin') sees ALL countries - global administrator.
    // Exempt stores that are global or identity-only.
    //
    // NO "generic/untagged" fallback exists anymore. Every record a country
    // coordinator sees must resolve — via its own `country` field, its linked
    // student, its study center, or its region — to EXACTLY the coordinator's
    // scope country. Rows that resolve to NO country (or a different country)
    // are hidden from every coordinator and are visible to the overall admin
    // only, until they are adopted into a country. Stores in
    // GLOBAL_SHARED_STORES are deliberate institution-wide content (shared
    // curriculum, templates, manuals) that has no country identity by design.
    const countryExemptStores = ['users', 'counters', 'sessions', 'maintenanceBypassTokens', 'announcements'];
    // Coordinators may only ever see the payment receipt counters (payment-YYYYMM)
    // they touch while recording payments — never the global staff / other counters.
    if (user && user.role === 'coordinator' && store === 'counters') {
        return rows.filter(r => r && isPaymentCounterKey(r.key));
    }
    if (user && !hasAdminPrivileges(user) && !countryExemptStores.includes(store)) {
        // A country-scoped user filters on their own country. A region-scoped
        // coordinator has no country of their own, so their scope is the country
        // their region belongs to — otherwise "scoped per country" would leave
        // regional coordinators reading every country's message logs.
        let scope = user.user.country || '';
        if (!scope && user.user.regionId) {
            const region = findRegionById(user.user.regionId);
            scope = (region && region.country) || '';
        }
        if (!scope) return rows;
        if (GLOBAL_SHARED_STORES.has(store)) {
            // Deliberately-shared institution content: no country filtering.
        } else if (store === 'messages') {
            // Staff-to-staff messages: your own threads always stay visible even
            // when the other party sits in another country, otherwise a Kenya
            // coordinator could not read a message sent to them by Togo.
            const me = String(user.username || (user.user && user.user.username) || '');
            rows = rows.filter(r => r && (r.sender === me || r.recipient === me || recordCountryOf(store, r) === scope));
        } else {
            rows = rows.filter(r => r && recordCountryOf(store, r) === scope);
        }
    }
    return rows;
}

// Server-verified session tokens. A tab that stays open remains active: each
// authenticated request slides the 12h expiry forward, and the refreshed expiry
// is persisted at most once a minute so a server restart does not lose it.
const sessions = new Map(); // token -> { username, expires, createdAt, deviceId, ip, country }
const SESSION_TTL = 12 * 3600 * 1000;
const SESSION_FILE = path.join(DATA_ROOT, 'sessions.json');
let _lastSessionSaveAt = 0;
function loadSessions() {
    try {
        if (!fs.existsSync(SESSION_FILE)) return;
        const arr = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
        if (!Array.isArray(arr)) return;
        const now = Date.now();
        for (const e of arr) {
            if (e && e.token && e.username && e.expires && e.expires > now) {
                sessions.set(e.token, { username: e.username, expires: e.expires, createdAt: e.createdAt || now, deviceId: e.deviceId || '', ip: e.ip || '', country: e.country || '' });
            }
        }
    } catch (e) { console.error('loadSessions failed:', e.message); }
}
function saveSessions() {
    try {
        _lastSessionSaveAt = Date.now();
        const arr = [];
        for (const [token, s] of sessions) arr.push({ token, username: s.username, expires: s.expires, createdAt: s.createdAt, deviceId: s.deviceId || '', ip: s.ip || '', country: s.country || '' });
        fs.writeFileSync(SESSION_FILE, JSON.stringify(arr), 'utf8');
        try { if (fs.existsSync(SESSION_FILE) && DATA_ROOT !== '/data') fs.copyFileSync(SESSION_FILE, '/data/sessions.json'); } catch {}
        try { if (fs.existsSync('/data/sessions.json') && !fs.existsSync(SESSION_FILE)) fs.copyFileSync('/data/sessions.json', SESSION_FILE); } catch {}
    } catch (e) { console.error('saveSessions failed:', e.message); }
}
setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const [token, s] of sessions) if (s.expires < now) { sessions.delete(token); changed = true; }
    if (changed) saveSessions();
}, 10 * 60 * 1000);

function issueSession(username, meta) {
    const token = crypto.randomBytes(32).toString('hex');
    const m = meta || {};
    sessions.set(token, {
        username,
        expires: Date.now() + SESSION_TTL,
        createdAt: Date.now(),
        // The device that signed in, so the single-device rule can tell this
        // account's other devices apart (and release them when they go idle).
        deviceId: String(m.deviceId || '').slice(0, 64),
        ip: String(m.ip || '').slice(0, 64),
        country: String(m.country || '').slice(0, 40)
    });
    saveSessions();
    return token;
}

// A password change or reset is a security event: every OTHER device that was
// signed in as that account must sign in again with the new password. The
// caller's own request can be kept (the user just proved the password) and so
// can the owner's, so a bulk reset never locks the owner out mid-operation.
function revokeUserSessions(username, keepToken) {
    const uname = String(username || '').toLowerCase();
    if (!uname) return 0;
    let revoked = 0;
    for (const [token, s] of sessions) {
        if (!s || String(s.username || '').toLowerCase() !== uname) continue;
        if (keepToken && token === keepToken) continue;
        sessions.delete(token);
        revoked++;
    }
    if (revoked) { try { saveSessions(); } catch (e) { console.error('saveSessions failed:', e.message); } }
    return revoked;
}
// ---- Student single-device lock -------------------------------------------
// A student may be signed in on exactly ONE device at a time, and a device may
// hold exactly ONE signed-in student account. "Device" is the stable id the
// browser keeps in localStorage and sends as X-Device-Id (or `deviceId` on the
// login body). Only sessions that carry a device id take part, so the rollout
// never blocks a pre-existing session. A session counts as ACTIVE while it has
// been seen within the idle window; a closed tab stops heart-beating, so a
// lost or closed browser frees the device shortly after instead of holding the
// student out for the full 12h session life.
function deviceLockConfig() {
    let v = null;
    try { v = settingValue('deviceLock'); } catch (e) {}
    const obj = (v && typeof v === 'object') ? v : {};
    const idleMin = Number(obj.idleMinutes);
    return {
        enabled: obj.enabled !== false,                   // ON for students by default
        mode: obj.mode === 'force' ? 'force' : 'block',   // 'block' unless told otherwise
        // 0 means "strictest": a device is only freed by an explicit sign-out,
        // so the idle window is effectively infinite. Otherwise the device is
        // freed once it has been quiet for that many minutes.
        idleMs: (isFinite(idleMin) && idleMin >= 0)
            ? (idleMin === 0 ? Infinity : idleMin * 60 * 1000)
            : 10 * 60 * 1000
    };
}
function sessionLastSeen(s) {
    if (!s) return 0;
    // `expires` slides forward on activity, so lastSeen = expires - TTL.
    return Math.max((Number(s.expires) || 0) - SESSION_TTL, Number(s.createdAt) || 0);
}
// Live, device-tagged STUDENT sessions that collide with this (account, device).
// Staff, coordinators and admins are deliberately excluded: the rule is a
// student anti-sharing rule, so a staff sign-in on the same device must never
// block a student (or be blocked by one).
function deviceLockConflicts(username, deviceId, idleMs) {
    const uname = String(username || '').toLowerCase();
    const did = String(deviceId || '');
    const now = Date.now();
    const cutoff = now - (Number(idleMs) || 0);
    const studentNames = new Set(
        (db.users || []).filter(u => u && u.role === 'student').map(u => String(u.username || '').toLowerCase())
    );
    const accountElsewhere = [];   // this account is live on a different device
    const deviceElsewhere = [];    // another student account is live on this device
    for (const [token, s] of sessions) {
        if (!s || !s.deviceId || s.expires < now) continue;
        if (sessionLastSeen(s) < cutoff) continue;        // stale -> treat as gone
        if (!studentNames.has(String(s.username || '').toLowerCase())) continue;
        const sameAccount = String(s.username || '').toLowerCase() === uname;
        const sameDevice = String(s.deviceId) === did;
        if (sameAccount && !sameDevice) accountElsewhere.push(token);
        else if (!sameAccount && sameDevice) deviceElsewhere.push(token);
    }
    return { accountElsewhere, deviceElsewhere };
}
function revokeSessionTokens(tokens) {
    let n = 0;
    for (const t of (tokens || [])) { if (sessions.delete(t)) n++; }
    if (n) { try { saveSessions(); } catch (e) { console.error('saveSessions failed:', e.message); } }
    return n;
}
// Tell a pushed-out device to sign out at once. It would also notice on its
// next API call, so a dropped stream can never leave a stale tab signed in.
function pushSessionRevoked(username) {
    try {
        broadcastEvent('session-revoked', { username: username, at: Date.now() }, function (c) {
            return !!(c && c.user && String(c.user.username || '').toLowerCase() === String(username || '').toLowerCase());
        });
    } catch (e) {}
}

// ---- Sign-in audit (who visited / signed in, and from where) ---------------
// The country comes from the edge header (Cloudflare's cf-ipcountry), so it
// costs no lookup and no latency. The RAW code is stored even when it is not a
// configured country, and a friendly name is added when it matches one.
function requestCountryCode(req) {
    const edge = String(
        (req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'] || req.headers['x-country-code'] || '')
    ).toUpperCase().slice(0, 2);
    return (edge && edge !== 'XX') ? edge : '';
}
function countryNameForCode(code) {
    if (!code) return '';
    try {
        const list = settingValue('countries');
        const arr = Array.isArray(list) ? list : [];
        const hit = arr.find(c => c && (
            (typeof c === 'object' && (String(c.code || '').toUpperCase() === code || String(c.name || '').toUpperCase() === code)) ||
            (typeof c === 'string' && String(c).toUpperCase() === code)
        ));
        if (hit) return typeof hit === 'string' ? hit : (hit.name || code);
    } catch (e) {}
    return '';
}
// A full display name for ANY country code: the configured name when we have
// one, otherwise the ICU region name (Node ships full ICU), otherwise ''. Used
// so the visitor log and analytics read as names ("Zimbabwe"), not codes ("ZW"),
// including countries that are not in the configured list.
let _regionNames = null;
let _regionCodesByName = null;
function regionDisplayNames() {
    if (_regionNames === null) {
        try { _regionNames = new Intl.DisplayNames(['en'], { type: 'region' }); }
        catch (e) { _regionNames = false; }
    }
    return _regionNames || null;
}
function countryDisplayName(code) {
    const c = String(code || '').toUpperCase();
    if (!/^[A-Z]{2}$/.test(c) || c === 'XX') return '';
    const configured = countryNameForCode(c);
    if (configured) return configured;
    const dn = regionDisplayNames();
    if (!dn) return '';
    try { const name = dn.of(c); if (name && name !== c) return name; } catch (e) {}
    return '';
}
// Resolve a country written in ANY form - a code ("KE"), a name ("Kenya"), or
// the same in any case ("KENYA") - to one ISO alpha-2 code. This is what makes
// "KE", "Kenya" and "KENYA" count as the same country everywhere. Built from the
// ICU region names Node already ships: no external data, no network calls, and
// the reverse map is built once and cached.
function countryCodeOf(value) {
    const v = String(value || '').trim();
    if (!v) return '';
    const up = v.toUpperCase();
    if (/^[A-Z]{2}$/.test(up) && countryDisplayName(up)) return up;
    if (_regionCodesByName === null) {
        _regionCodesByName = {};
        const dn = regionDisplayNames();
        if (dn) {
            for (let a = 65; a <= 90; a++) {
                for (let b = 65; b <= 90; b++) {
                    const code = String.fromCharCode(a) + String.fromCharCode(b);
                    let nm; try { nm = dn.of(code); } catch (e) { continue; }
                    if (nm && nm !== code) _regionCodesByName[nm.toLowerCase()] = code;
                }
            }
        }
    }
    return _regionCodesByName[v.toLowerCase()] || '';
}
// The one canonical name for any country written in any form, so stored data
// and exports never carry "KENYA" and "Kenya" as two different countries.
function canonicalCountryName(value) {
    const raw = String(value || '').trim();
    const code = countryCodeOf(raw);
    if (code) return countryDisplayName(code) || raw;
    return raw;
}
// English-speaking countries of Africa - the curated set offered on the public
// registration form. ONLY these may ever be auto-added to settings.countries
// when a registrant picks one that is not configured yet; nothing else is ever
// created from a public form. name is the canonical stored value, code is the
// ISO 3166-1 alpha-2 code.
const AFRICA_ENGLISH_COUNTRIES = [
    { name: 'Botswana', code: 'BW' },
    { name: 'Cameroon', code: 'CM' },
    { name: 'Eritrea', code: 'ER' },
    { name: 'Eswatini', code: 'SZ' },
    { name: 'Ethiopia', code: 'ET' },
    { name: 'Gambia', code: 'GM' },
    { name: 'Ghana', code: 'GH' },
    { name: 'Kenya', code: 'KE' },
    { name: 'Lesotho', code: 'LS' },
    { name: 'Liberia', code: 'LR' },
    { name: 'Malawi', code: 'MW' },
    { name: 'Mauritius', code: 'MU' },
    { name: 'Namibia', code: 'NA' },
    { name: 'Nigeria', code: 'NG' },
    { name: 'Rwanda', code: 'RW' },
    { name: 'Seychelles', code: 'SC' },
    { name: 'Sierra Leone', code: 'SL' },
    { name: 'Somalia', code: 'SO' },
    { name: 'South Africa', code: 'ZA' },
    { name: 'South Sudan', code: 'SS' },
    { name: 'Sudan', code: 'SD' },
    { name: 'Tanzania', code: 'TZ' },
    { name: 'Uganda', code: 'UG' },
    { name: 'Zambia', code: 'ZM' },
    { name: 'Zimbabwe', code: 'ZW' }
];
function findCuratedCountry(value) {
    const v = String(value || '').trim().toLowerCase();
    if (!v) return null;
    return AFRICA_ENGLISH_COUNTRIES.find(c => c.name.toLowerCase() === v || c.code.toLowerCase() === v) || null;
}
// Ensure a curated country exists in settings.countries. Returns the configured
// (canonical) name. Never edits or renames an existing country - it only ever
// appends a brand-new curated one, and does nothing if it is already present.
function ensureCuratedCountry(curated) {
    if (!curated) return '';
    try {
        const setting = (db.settings || []).find(s => s && s.key === 'countries');
        const list = setting ? (setting.value || setting) : [];
        const arr = Array.isArray(list) ? list : [];
        const existing = arr.find(c => c && (
            String(c.name || '').trim().toLowerCase() === curated.name.toLowerCase() ||
            String(c.code || '').toUpperCase() === curated.code
        ));
        if (existing) return String(existing.name || curated.name);
        const entry = {
            name: curated.name, code: curated.code, brandName: curated.name,
            initials: curated.code, phone: '', postalAddress: '',
            currencyCode: '', currencySymbol: '', currencyDecimals: 2
        };
        db.settings = db.settings || [];
        if (!setting) db.settings.push({ key: 'countries', value: [entry] });
        else setting.value = arr.concat([entry]);
        invalidateSettingsCache();
        auditLog('created', 'country', { name: curated.name, source: 'signup' });
        return entry.name;
    } catch (e) {
        console.error('ensureCuratedCountry failed:', e.message);
        return '';
    }
}
// A tiny, permanently-kept daily summary (one small record per day) so the
// long-term view survives after the raw sign-in rows are cleaned. Counters only:
// no IPs, no account names - so it costs almost no space and stays cheap.
function bumpLoginStats(code, outcome) {
    try {
        const day = new Date().toISOString().slice(0, 10);
        if (!Array.isArray(db.loginStats)) db.loginStats = [];
        let rec = null;
        for (let i = db.loginStats.length - 1; i >= 0; i--) {
            const r = db.loginStats[i];
            if (r && r.day === day) { rec = r; break; }
        }
        if (!rec) {
            rec = { day: day, total: 0, success: 0, blocked: 0, failed: 0, countries: {} };
            db.loginStats.push(rec);
            if (db.loginStats.length > 730) db.loginStats.splice(0, db.loginStats.length - 730);
        }
        rec.total++;
        if (outcome === 'success') rec.success++;
        else if (outcome === 'blocked') rec.blocked++;
        else if (outcome === 'failed') rec.failed++;
        const key = code || 'Unknown';
        if (!rec.countries) rec.countries = {};
        rec.countries[key] = (rec.countries[key] || 0) + 1;
    } catch (e) {}
}
function recordLoginEvent(req, opts) {
    try {
        const o = opts || {};
        const ua = String(req.headers['user-agent'] || '');
        const code = requestCountryCode(req);
        const outcome = String(o.outcome || 'success').slice(0, 24);
        const country = countryDisplayName(code) || code || 'Unknown';
        if (!Array.isArray(db.loginEvents)) db.loginEvents = [];
        db.loginEvents.push({
            id: 'LE-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
            at: new Date().toISOString(),
            username: String(o.username || '').slice(0, 80),
            role: String(o.role || 'anonymous').slice(0, 20),
            outcome: outcome,
            ip: clientIp(req),
            country: country,
            countryCode: code,
            device: /Mobi|Android/i.test(ua) ? (/iPad|Tablet/i.test(ua) ? 'Tablet' : 'Mobile') : 'Desktop',
            deviceId: String(o.deviceId || '').slice(0, 12),
            reason: String(o.reason || '').slice(0, 60)
        });
        bumpLoginStats(code, outcome);
        saveDB();
    } catch (e) { console.error('recordLoginEvent failed:', e.message); }
}

// ---- Cleaning the raw sign-in log -----------------------------------------
// The daily summary above is always kept; these controls only touch the raw
// rows (and their archive), so cleaning the log frees space without losing the
// long-term numbers. An explicit admin action, so the archive rewrite cost is
// acceptable - it never runs on the request path otherwise.
function pruneLogArchive(store, cutoff, keepNewest) {
    if (DB_STORAGE_MODE !== 'files') return 0;
    const dir = logArchiveDir(store);
    const segs = logArchiveSegments(store);
    if (!segs.length) return 0;
    const tombstones = [];
    let entries = [];
    for (const seg of segs) {
        let raw = '';
        try { raw = fs.readFileSync(path.join(dir, seg), 'utf8'); } catch { continue; }
        for (const line of raw.split('\n')) {
            const t = line.trim();
            if (!t) continue;
            let rec = null;
            try { rec = JSON.parse(t); } catch { continue; }
            if (!rec || typeof rec !== 'object') continue;
            if (rec.__tombstone) { tombstones.push(rec); continue; }
            entries.push(rec);
        }
    }
    const before = entries.length;
    if (cutoff) entries = entries.filter(r => { const ts = r.at ? Date.parse(r.at) : 0; return !ts || ts >= cutoff; });
    // keepNewest: null/undefined = no cap, 0 = keep none, N>0 = keep newest N.
    if (keepNewest !== null && keepNewest !== undefined && entries.length > keepNewest) {
        entries = keepNewest > 0 ? entries.slice(entries.length - keepNewest) : [];
    }
    const removed = before - entries.length;
    if (!removed) return 0;
    for (const seg of segs) {
        try { fs.unlinkSync(path.join(dir, seg)); } catch {}
        try { fs.unlinkSync(path.join(VOLUME_LOG_DIR, LOG_STORES[store].archive, seg)); } catch {}
    }
    // Write the survivors back oldest -> newest, in chunks so no single segment
    // grows without bound.
    const out = tombstones.concat(entries);
    for (let i = 0; i < out.length; i += 5000) appendLogArchive(store, out.slice(i, i + 5000));
    return removed;
}
function pruneLoginEvents(opts) {
    const o = opts || {};
    const days = Number(o.days) || 0;
    const keep = Number(o.keep) || 0;
    const clearAll = !!o.clearAll;
    const cutoff = days > 0 ? Date.now() - days * 86400000 : 0;
    let removed = 0;
    if (!Array.isArray(db.loginEvents)) db.loginEvents = [];
    if (clearAll) {
        removed = db.loginEvents.length;
        db.loginEvents = [];
        clearLogArchive('loginEvents');
    } else {
        if (cutoff) {
            for (let i = db.loginEvents.length - 1; i >= 0; i--) {
                const r = db.loginEvents[i];
                const ts = r && r.at ? Date.parse(r.at) : 0;
                if (ts && ts < cutoff) { db.loginEvents.splice(i, 1); removed++; }   // never guess at an unparseable row
            }
        }
        if (keep > 0 && db.loginEvents.length > keep) {
            removed += db.loginEvents.length - keep;
            db.loginEvents.splice(0, db.loginEvents.length - keep);
        }
        // The archive is the durable copy; prune it too or the space is not freed
        // and the rows come back on the next boot. `keep` is a hard cap on the
        // TOTAL raw rows, so the archive keeps whatever budget is left after the
        // recent window.
        if (keep > 0) {
            const budget = Math.max(0, keep - db.loginEvents.length);
            removed += pruneLogArchive('loginEvents', cutoff, budget);
        } else if (cutoff) {
            removed += pruneLogArchive('loginEvents', cutoff, null);
        }
    }
    saveDB();
    broadcastEvent('db-change', { store: 'loginEvents' });
    return { removed: removed, remaining: db.loginEvents.length };
}
// Automatic retention: run the same clean once a day (and at boot) using the
// saved policy, so the log can never grow without bound unattended. With no
// policy saved yet, a conservative default keeps the raw log bounded (older
// rows are still counted forever in the compact daily summary).
const DEFAULT_LOGIN_RETENTION_DAYS = 180;
function runLoginLogRetention() {
    try {
        const cfg = settingValue('visitorLog');
        const hasPolicy = !!(cfg && typeof cfg === 'object');
        const obj = hasPolicy ? cfg : { retainDays: DEFAULT_LOGIN_RETENTION_DAYS, maxEntries: 0 };
        const days = Number(obj.retainDays);
        const keep = Number(obj.maxEntries);
        if (!(days > 0) && !(keep > 0)) return;
        const res = pruneLoginEvents({ days: days > 0 ? days : 0, keep: keep > 0 ? keep : 0 });
        if (res.removed) auditLog('login-log-retention', 'system', res, 'system');
    } catch (e) { console.error('runLoginLogRetention failed:', e.message); }
}

function requestToken(req) {
    const auth = (req && req.headers && req.headers['authorization']) || '';
    let token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token) { try { token = parseCookies(req).session || ''; } catch {} }
    return token;
}

function sessionUserForToken(token) {
    if (!token) return null;
    const now = Date.now();
    const s = sessions.get(token);
    if (!s || s.expires < now) {
        if (s) sessions.delete(token);
        return null;
    }
    const user = findUserByUsername(s.username, { ci: true });
    if (!user || (user.status && user.status !== 'active')) return null;
    // Activity keeps a background/open tab signed in. Throttle the disk write,
    // not the in-memory extension, so normal requests stay fast.
    if (s.expires - now < SESSION_TTL - 60000) {
        s.expires = now + SESSION_TTL;
        if (now - _lastSessionSaveAt > 60000) saveSessions();
    }
    // Every session-derived identity is authorised with admin privileges when
    // it is the owner. The stored record keeps its own role for display, but
    // no consumer of a session may ever see the owner as less than an admin.
    return asAuthorisedUser(user);
}

function getSessionUser(req) {
    const auth = req.headers['authorization'] || '';
    let token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token) token = parseCookies(req).session || '';
    return sessionUserForToken(token);
}

// Restore persisted sessions AFTER all session helpers are defined
// (calling earlier throws a TDZ error on SESSION_FILE and silently skips).
try {
    if (fs.existsSync('/data/sessions.json') && !fs.existsSync(SESSION_FILE)) {
        fs.copyFileSync('/data/sessions.json', SESSION_FILE);
    }
    loadSessions();
} catch (e) { console.error('loadSessions at startup failed:', e.message); }
try { backfillSettingsBlobs(); } catch (e) { console.error('backfillSettingsBlobs failed:', e.message); }
try { const n = restoreDocsFromVolume(); if (n) console.log('restoreDocsFromVolume: restored', n, 'doc files from volume'); } catch (e) { console.error('restoreDocsFromVolume failed:', e.message); }
try { const n = stripStoredInlineBlobs(); if (n) console.log('stripStoredInlineBlobs: stripped inline bytes from', n, 'records'); } catch (e) { console.error('stripStoredInlineBlobs failed:', e.message); }

// Brute-force protection for /api/login
const loginAttempts = new Map(); // ip -> { count, windowStart, blockedUntil }
const loginIdAttempts = new Map(); // ip:identifier -> { count, windowStart, blockedUntil }
// Throttle for the public login-country smart-filter (per IP, per minute).
// Lookups never count as login attempts and never create sessions.
const loginCountryHits = new Map(); // ip -> { count, windowStart }
const LOGIN_COUNTRY_MAX = parseInt(process.env.LOGIN_COUNTRY_MAX) || 60;
const LOGIN_MAX_ATTEMPTS = parseInt(process.env.LOGIN_MAX_ATTEMPTS) || 10;
const LOGIN_ID_MAX_ATTEMPTS = parseInt(process.env.LOGIN_ID_MAX_ATTEMPTS) || 5;
const LOGIN_WINDOW_MS = (parseInt(process.env.LOGIN_WINDOW_MS) || 15) * 60 * 1000;
const LOGIN_BLOCK_MS = (parseInt(process.env.LOGIN_BLOCK_MS) || 15) * 60 * 1000;

function clientIp(req) {
    const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const real = String(req.headers['x-real-ip'] || '').trim();
    return fwd || real || req.connection.remoteAddress || req.socket.remoteAddress || 'unknown';
}
function loginRateKey(req, input) {
    const ip = clientIp(req);
    const id = String(input || '').trim().toLowerCase().slice(0, 120);
    return id ? `${ip}::${id}` : '';
}
function _rateRecBlocked(map, key) {
    if (!key) return false;
    const rec = map.get(key);
    if (!rec) return false;
    if (rec.blockedUntil && rec.blockedUntil > Date.now()) return true;
    if (Date.now() - rec.windowStart > LOGIN_WINDOW_MS) {
        map.delete(key);
        return false;
    }
    return false;
}
function _rateRecFail(map, key, maxAttempts) {
    if (!key) return;
    const now = Date.now();
    let rec = map.get(key);
    if (!rec || now - rec.windowStart > LOGIN_WINDOW_MS) rec = { count: 0, windowStart: now, blockedUntil: 0 };
    rec.count++;
    if (rec.count >= maxAttempts) rec.blockedUntil = now + LOGIN_BLOCK_MS;
    map.set(key, rec);
}
function _rateRecClear(map, key) {
    if (key) map.delete(key);
}

function loginRateBlocked(req, input) {
    const ip = clientIp(req);
    if (_rateRecBlocked(loginAttempts, ip)) return true;
    return _rateRecBlocked(loginIdAttempts, loginRateKey(req, input));
}

function loginRateFail(req, input) {
    const ip = clientIp(req);
    _rateRecFail(loginAttempts, ip, LOGIN_MAX_ATTEMPTS);
    _rateRecFail(loginIdAttempts, loginRateKey(req, input), LOGIN_ID_MAX_ATTEMPTS);
}

function loginRateSuccess(req, input) {
    const ip = clientIp(req);
    _rateRecClear(loginAttempts, ip);
    _rateRecClear(loginIdAttempts, loginRateKey(req, input));
}

// Rate limiting for public /api/verify (separate from login)
const verifyAttempts = new Map();
const VERIFY_MAX_ATTEMPTS = parseInt(process.env.VERIFY_MAX_ATTEMPTS) || 20;
function verifyRateBlocked(req) {
    const ip = clientIp(req);
    const rec = verifyAttempts.get(ip);
    if (!rec) return false;
    if (rec.blockedUntil && rec.blockedUntil > Date.now()) return true;
    if (Date.now() - rec.windowStart > LOGIN_WINDOW_MS) {
        verifyAttempts.delete(ip);
        return false;
    }
    return false;
}
function verifyRateFail(req) {
    const ip = clientIp(req);
    const now = Date.now();
    let rec = verifyAttempts.get(ip);
    if (!rec || now - rec.windowStart > LOGIN_WINDOW_MS) rec = { count: 0, windowStart: now, blockedUntil: 0 };
    rec.count++;
    if (rec.count >= VERIFY_MAX_ATTEMPTS) rec.blockedUntil = now + LOGIN_BLOCK_MS;
    verifyAttempts.set(ip, rec);
}
function verifyRateSuccess(req) {
    verifyAttempts.delete(clientIp(req));
}

// Expensive / externally-billed endpoints. These do not need a high request
// ceiling for normal screens, but one runaway loop (or a hostile account) can
// burn CPU, disk or an AI/SMS/translation bill in seconds. Login and public
// verification keep their own stricter, failure-based limiters above.
const EXPENSIVE_API_LIMITS = Object.freeze({
    'ai': { max: 20, windowMs: 60000 },
    'translate': { max: 30, windowMs: 60000 },
    'report': { max: 10, windowMs: 60000 },
    'security': { max: 10, windowMs: 60000 },
    'certificate': { max: 30, windowMs: 60000 },
    'backup': { max: 2, windowMs: 60000 },
    'backups': { max: 10, windowMs: 60000 },
    'restore': { max: 2, windowMs: 60000 },
    'restore-from-backup': { max: 2, windowMs: 60000 },
    'send-sms': { max: 10, windowMs: 60000 },
    'whatsapp-cloud': { max: 20, windowMs: 60000 },
    'wa-auto': { max: 20, windowMs: 60000 },
    'mpesa': { max: 60, windowMs: 60000 },
    'media': { max: 30, windowMs: 60000 },
    'qr': { max: 30, windowMs: 60000 },
    'public-contact': { max: 5, windowMs: 60000 },
    'signup': { max: 5, windowMs: 60000 },
    'change-password': { max: 10, windowMs: 60000 },
    'reset-password': { max: 10, windowMs: 60000 },
    'jitsi-token': { max: 30, windowMs: 60000 }
});
const expensiveApiHits = new Map();

function expensiveApiBlocked(req, routeKey) {
    const cfg = EXPENSIVE_API_LIMITS[routeKey];
    if (!cfg) return false;
    const reqUser = getRequestUser(req);
    const id = (reqUser ? 'u:' + reqUser.username : 'ip:' + clientIp(req)) + ':' + routeKey;
    const now = Date.now();
    let rec = expensiveApiHits.get(id);
    if (!rec || now - rec.windowStart > cfg.windowMs) rec = { count: 0, windowStart: now };
    rec.count++;
    expensiveApiHits.set(id, rec);
    if (expensiveApiHits.size > 5000) {
        for (const [k, v] of expensiveApiHits) {
            if (now - v.windowStart > 5 * 60 * 1000) expensiveApiHits.delete(k);
        }
    }
    return rec.count > cfg.max;
}

// Server-side audit trail for security-relevant events
function auditLog(action, entity, details, user) {
    try {
        if (!Array.isArray(db.audit)) db.audit = [];
        db.audit.push({
            id: 'SVR-' + Date.now() + '-' + Math.random().toString(36).substr(2, 6),
            source: 'server',
            userId: user || 'system',
            action,
            entity,
            details: details ? JSON.stringify(details).slice(0, 2000) : '',
            date: new Date().toISOString(),
            timestamp: Date.now()
        });
        if (db.audit.length > 20000) db.audit = db.audit.slice(-15000);
        saveDB();
} catch (e) {}
}

// Stores where a generic create/update is itself a security or financial
// event. Deletes/clears already have their own audit entries, so this covers
// only insert/update. Values are summarised, never dumped: passwords, tokens,
// API keys, PINs, signatures and stamps must not reach the audit log.
const MUTATION_AUDIT_STORES = new Set([
    'users', 'settings', 'counters', 'payments', 'students', 'grades',
    'certificates', 'idCards', 'idcards', 'transcriptVerifications',
    'sessions', 'maintenanceBypassTokens', 'feeAgreements'
]);
const AUDIT_SECRET_FIELD = /(pass(word)?|secret|token|api.?key|access.?key|consumer.?key|credential|pin\b|otp\b|hash|salt|sig(_|nature|$)|stamp|private.?key)/i;

function auditSafeFieldNames(obj, limit) {
    if (!obj || typeof obj !== 'object') return [];
    return Object.keys(obj)
        .filter(k => k !== 'key' && k !== 'value' && !AUDIT_SECRET_FIELD.test(k))
        .slice(0, limit || 40);
}

function auditRecordSummary(store, rec) {
    if (!rec || typeof rec !== 'object') return {};
    if (store === 'settings') {
        const v = rec.value !== undefined ? rec.value : rec;
        return {
            key: rec.key || rec.id || '',
            fields: auditSafeFieldNames(v, 30)
        };
    }
    if (store === 'users') {
        return {
            username: rec.username || '',
            role: rec.role || '',
            status: rec.status || '',
            studentId: rec.studentId || '',
            hasPassword: !!rec.password
        };
    }
    if (store === 'payments') {
        return {
            id: rec.id || '',
            studentId: rec.studentId || '',
            amount: rec.amount,
            method: rec.method || rec.paymentMethod || '',
            reference: rec.reference || rec.receipt || rec.mpesaReceipt || '',
            date: rec.date || rec.createdAt || ''
        };
    }
    if (store === 'counters') {
        return { key: rec.key || rec.id || '', value: rec.value };
    }
    if (store === 'students') {
        return {
            id: rec.id || '',
            admissionNumber: rec.admissionNumber || '',
            status: rec.status || '',
            studyCenterId: rec.studyCenterId || '',
            country: rec.country || '',
            regionId: rec.regionId || ''
        };
    }
    if (store === 'grades') {
        return {
            id: rec.id || '',
            studentId: rec.studentId || '',
            courseId: rec.courseId || '',
            score: rec.score,
            grade: rec.grade || ''
        };
    }
    if (store === 'certificates' || store === 'idCards' || store === 'idcards') {
        return { id: rec.id || '', studentId: rec.studentId || '', type: rec.type || '' };
    }
    if (store === 'sessions' || store === 'maintenanceBypassTokens') {
        return { username: rec.username || rec.user || '', role: rec.role || '' };
    }
    return { id: rec.id || rec.docId || '', fields: auditSafeFieldNames(rec, 25) };
}

// ---- Security & integrity layer ----
// The served code files (index.html, manuals, css/*.css, js/*.js) are hashed at
// boot into a baseline. A routine watchdog re-hashes them: any file that no
// longer matches the boot baseline is BLOCKED from being served (HTTP 403) and
// raises a severe admin alert + audit + WhatsApp push until an admin rebaselines
// or restores it. The baseline is re-taken on every server start (a restart is a
// fresh, trusted code deployment), so the watchdog catches runtime tampering
// while the process is alive.
const SECURITY_DB_FILE = path.join(DATA_ROOT, 'integrity.json');
const SECURE = {
    manifest: null,             // { version, createdAt, updatedAt, files: { rel: sha } }
    blockedFiles: new Set(),    // absolute paths currently withheld from serving
    blockedAnnounced: new Set(),// rel paths with an already-announced tamper alert (dedupe)
    lastCheck: null,
    candidates: [],             // current cleanup candidates (server memory)
    candidatesAt: null,
    checking: false
};
function trackedCodeFiles() {
    const out = [];
    try {
        const push = f => { if (f && /\.(js|css|html)$/i.test(f)) out.push(path.resolve(f)); };
        push(path.join(ROOT, 'index.html'));
        push(path.join(ROOT, 'maintenance.html'));
        push(path.join(ROOT, 'student-manual.html'));
        push(path.join(ROOT, 'coordinator-manual.html'));
        push(path.join(ROOT, 'admin-manual.html'));
        push(path.join(ROOT, 'assistant-admin-manual.html'));
        push(path.join(ROOT, 'staff-manual.html'));
        for (const dir of ['css', 'js']) {
            const full = path.join(ROOT, dir);
            if (!fs.existsSync(full)) continue;
            for (const name of fs.readdirSync(full)) {
                if (/\.(js|css|html)$/i.test(name)) push(path.join(full, name));
            }
        }
    } catch (e) { console.error('trackedCodeFiles failed:', e.message); }
    return out;
}
function sha256File(file) {
    try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
    catch { return null; }
}
// Helper for use inside handleAPI where the module-level `path` is shadowed by
// the URL pathname variable of the same name.
function relTracked(absPath) {
    return path.relative(ROOT, absPath).split('\\').join('/');
}
function loadIntegrityManifest() {
    try { SECURE.manifest = JSON.parse(fs.readFileSync(SECURITY_DB_FILE, 'utf8')); }
    catch { SECURE.manifest = null; }
}
function saveIntegrityManifest() {
    try {
        fs.writeFileSync(SECURITY_DB_FILE, JSON.stringify(SECURE.manifest, null, 2), 'utf8');
        try { if (fs.existsSync(SECURITY_DB_FILE) && DATA_ROOT !== '/data') fs.copyFileSync(SECURITY_DB_FILE, path.join('/data', 'integrity.json')); } catch {}
    } catch (e) { console.error('saveIntegrityManifest failed:', e.message); }
}
function createIntegrityBaseline() {
    const oldFiles = SECURE.manifest && SECURE.manifest.files ? SECURE.manifest.files : null;
    const manifest = { version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), files: {} };
    for (const f of trackedCodeFiles()) {
        const h = sha256File(f);
        if (h) manifest.files[path.relative(ROOT, f).split('\\').join('/')] = h;
    }
    if (oldFiles) {
        const changed = [];
        for (const rel of Object.keys(manifest.files)) {
            if (oldFiles[rel] && oldFiles[rel] !== manifest.files[rel]) changed.push(rel);
        }
        if (changed.length) {
            console.log('Baseline changed across restart (expected on deploy):', changed.length, 'file(s)');
            for (const rel of changed.slice(0, 10)) { try { auditLog('baseline-changed', 'security', { file: rel }, 'system'); } catch (e) {} }
        }
    }
    SECURE.manifest = manifest;
    SECURE.blockedFiles.clear();
    SECURE.blockedAnnounced.clear();
    saveIntegrityManifest();
    console.log('Integrity baseline:', Object.keys(manifest.files).length, 'files');
}
// Push a WhatsApp + whatsappLog record to the configured admin number for severe events.
function notifyAdminSecurity(title, details) {
    try {
        const rec = (db.settings || []).find(s => s.key === 'whatsapp');
        const adminNumber = rec && rec.adminNumber ? String(rec.adminNumber).trim() : '';
        if (adminNumber) {
            if (!db.whatsappLog) db.whatsappLog = [];
            db.whatsappLog.push({
                id: 'SEC-WA-' + Date.now() + '-' + Math.random().toString(36).substr(2, 4),
                phone: adminNumber, name: 'Admin', template: 'security',
                message: '🔐 ' + title + ' — ' + details,
                date: new Date().toISOString().slice(0, 10), time: new Date().toISOString().slice(11, 19),
                createdAt: new Date().toISOString()
            });
            saveDB();
            broadcastEvent('db-change', { store: 'whatsappLog' });
            broadcastEvent('security-push', { phone: adminNumber, title, details });
        }
    } catch (e) { console.error('notifyAdminSecurity failed:', e.message); }
}
function runIntegrityCheck() {
    if (SECURE.checking) return;
    SECURE.checking = true;
    try {
        if (!SECURE.manifest) return;
        const files = trackedCodeFiles();
        const now = new Date().toISOString();
        for (const f of files) {
            const rel = path.relative(ROOT, f).split('\\').join('/');
            const expected = SECURE.manifest.files[rel];
            if (!expected) continue;
            const h = sha256File(f);
            if (h && h !== expected) {
                SECURE.blockedFiles.add(path.resolve(f));
                if (!SECURE.blockedAnnounced.has(rel)) {
                    SECURE.blockedAnnounced.add(rel);
                    try {
                        if (!db.alerts) db.alerts = [];
                        if (!db.alerts.some(a => a.ruleId === 'sec-file-tamper' && a.entityId === rel && a.status === 'active')) {
                            db.alerts.push({
                                id: 'ALERT-' + Date.now() + '-' + Math.random().toString(36).substr(2, 4),
                                ruleId: 'sec-file-tamper', entityId: rel, type: 'danger', severity: 'severe',
                                title: '⚠ Code file tampered',
                                message: rel + ' no longer matches the approved baseline. The file is now blocked from being served with HTTP 403 until an administrator rebaselines or restores it.',
                                createdAt: now, read: false, status: 'active'
                            });
                            saveDB();
                            broadcastEvent('db-change', { store: 'alerts' });
                        }
                        auditLog('file-tamper-detected', 'security', { file: rel }, 'system');
                        notifyAdminSecurity('Code file tampered', rel + ' was modified outside the approved baseline and is now blocked from serving.');
                    } catch (e) { console.error('tamper alert failed:', e.message); }
                }
            }
        }
        SECURE.lastCheck = now;
    } catch (e) { console.error('runIntegrityCheck failed:', e.message); }
    SECURE.checking = false;
}
// Routine cleanup: gather candidates (with consent rules).
//  - alerts: status 'resolved' (responded/seen) or older than 45 days
//  - messages: read messages the recipient has since replied to (responded), or read older than 30 days
//  - tickets: closed/resolved tickets older than 14 days
// Nothing is deleted here — each candidate must be explicitly confirmed by an admin.
function collectCleanupCandidates() {
    try {
        const nowTs = Date.now();
        const day = 86400000;
        const candidates = [];
        const seen = new Set();
        const add = (store, id, kind, label, when) => {
            if (!id || seen.has(store + ':' + id)) return;
            seen.add(store + ':' + id);
            candidates.push({ store, id, kind, label: String(label || '').slice(0, 200), at: when || new Date(nowTs).toISOString() });
        };
        for (const a of (db.alerts || [])) {
            const created = a.createdAt ? Date.parse(a.createdAt) : 0;
            if (a.status === 'resolved' || (created && nowTs - created > 45 * day)) {
                add('alerts', a.id, 'alert', (a.title || a.message || a.id).slice(0, 90), a.createdAt);
            }
        }
        const msgs = db.messages || [];
        for (const m of msgs) {
            if (!m || !m.id || !m.sender || !m.recipient || !m.read) continue;
            const mt = Date.parse(m.timestamp || m.createdAt || 0) || 0;
            const replied = msgs.some(m2 => m2 && m2.sender === m.recipient && m2.recipient === m.sender && ((Date.parse(m2.timestamp || m2.createdAt || 0)) || 0) > mt);
            if (replied || (mt && nowTs - mt > 30 * day)) {
                add('messages', m.id, 'message', (m.message || m.text || m.content || '').toString().slice(0, 90) || m.id, m.timestamp || m.createdAt);
            }
        }
        for (const t of (db.tickets || [])) {
            if (!t || !t.id) continue;
            const isClosed = /closed|resolved|answered|complete/i.test(String(t.status || ''));
            const tTime = Date.parse(t.updatedAt || t.createdAt || 0) || 0;
            if (isClosed && tTime && nowTs - tTime > 14 * day) {
                add('tickets', t.id, 'ticket', (t.subject || t.title || t.id).toString().slice(0, 90), t.updatedAt || t.createdAt);
            }
        }
        SECURE.candidates = candidates;
        SECURE.candidatesAt = new Date(nowTs).toISOString();
        return candidates;
    } catch (e) { console.error('collectCleanupCandidates failed:', e.message); return []; }
}
function announceCleanupCandidates() {
    try {
        const c = collectCleanupCandidates();
        broadcastEvent('cleanup-candidates', { count: c.length, at: SECURE.candidatesAt });
    } catch (e) {}
}
// Apply ADMIN-CONFIRMED deletions only. Unconfirmed candidates are untouched.
function applyCleanupConfirmations(confirmations) {
    const results = { ok: 0, errors: [], remaining: 0 };
    try {
        const byStore = {};
        for (const c of (confirmations || [])) {
            if (!c || !c.store || !c.id) { results.errors.push({ error: 'Missing store/id' }); continue; }
            if (!byStore[c.store]) byStore[c.store] = [];
            byStore[c.store].push(String(c.id));
        }
        const KEY_PATHS = { settings: 'key', counters: 'key', users: 'username', transcriptVerifications: 'docId', manuals: 'id' };
        for (const store of Object.keys(byStore)) {
            const arr = db[store];
            if (!Array.isArray(arr)) { results.errors.push({ store, error: 'Unknown store' }); continue; }
            const keyPath = KEY_PATHS[store] || 'id';
            const ids = byStore[store];
            let changed = false;
            for (let i = arr.length - 1; i >= 0; i--) {
                const rec = arr[i];
                if (!rec) continue;
                const pk = String(rec[keyPath] || rec.id || '');
                if (ids.indexOf(pk) >= 0) { arr.splice(i, 1); results.ok++; changed = true; }
            }
            if (changed) {
                try {
                    broadcastEvent('db-change', { store });
                    saveDB();
                    auditLog('cleanup-confirmed', store, { deleted: results.ok }, 'system');
                } catch (e) { console.error('cleanup save failed:', e.message); }
            }
        }
    } catch (e) { console.error('applyCleanupConfirmations failed:', e.message); }
    SECURE.candidates = collectCleanupCandidates();
    results.remaining = SECURE.candidates.length;
    try { broadcastEvent('cleanup-candidates', { count: SECURE.candidates.length, at: SECURE.candidatesAt }); } catch {}
    return results;
}
// Strip ASCII control characters (except tab/newline) and cap field length on
// anything written into the DB, to blunt injection / corruption attempts.
// Pass `preserve` (array of top-level keys) to skip the LENGTH cap for those
// fields only (control chars are still stripped). Documents carry long HTML
// content (transcripts ~99KB, letters embed logo/signatures as base64) and were
// being silently truncated mid-tag, which is why generated documents broke.
function sanitizeBodyFields(obj, maxLen, preserve) {
    if (!obj || typeof obj !== 'object') return obj;
    const cap = maxLen || 20000;
    for (const k of Object.keys(obj)) {
        const v = obj[k];
        if (typeof v === 'string') {
            const clean = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
            const isPreserved = !!(preserve && preserve.includes(k));
            // Data URIs and raw base64 of images/PDFs (signature images, logos,
            // templates) must never be length-capped at ANY nesting depth — a
            // truncated blob silently breaks or hangs every document that embeds it.
            const isBinaryBlob = clean.length > cap && (/^data:/i.test(clean) || /^(iVBORw0KGgo|JVBERi0|\/9j\/)/.test(clean));
            obj[k] = (isPreserved || isBinaryBlob) ? clean : clean.slice(0, cap);
        } else if (v && typeof v === 'object' && !Buffer.isBuffer(v)) {
            sanitizeBodyFields(v, cap, preserve);
        }
    }
    return obj;
}

// Branding images (logo + signature fields) and PDF templates should never be
// length-capped the same way normal settings strings are; a truncated base64
// silently breaks every letter/certificate or diploma that embeds it.
function brandingImageKeys(rec) {
    const holder = rec && rec.value && typeof rec.value === 'object' ? rec.value : (rec || null);
    if (!holder) return [];
    const keys = Object.keys(holder).filter(k => k === 'logo' || k === 'logoDark' || k === 'receiptLogo' || k.indexOf('sig') === 0 || k.toLowerCase().includes('logo') || k === 'template');
    // Always preserve the PDF template field for diploma/completion configs
    if (rec && rec.key && SETTINGS_BLOBS[rec.key] && !keys.includes(SETTINGS_BLOBS[rec.key])) keys.push(SETTINGS_BLOBS[rec.key]);
    return keys;
}
// Boot + watchdog: fresh restart = fresh trust baseline (a legit deploy), then
// the 15-minute watchdog blocks any runtime tampering while the process lives.
try { loadIntegrityManifest(); } catch (e) {}
try { createIntegrityBaseline(); } catch (e) { console.error('integrity baseline failed:', e.message); }
setTimeout(() => { try { runIntegrityCheck(); } catch (e) {} }, 5000);
setInterval(() => { try { runIntegrityCheck(); } catch (e) {} }, 15 * 60 * 1000);
setTimeout(() => { try { announceCleanupCandidates(); } catch (e) {} }, 12000);
setInterval(() => { try { announceCleanupCandidates(); } catch (e) {} }, 30 * 60 * 1000);

// Pass 1: Extract text positions directly from the PDF content stream via pdf.js.
// This is free, instant, and works for any PDF where labels live in the text layer
// (not just raster images).
async function extractFieldsFromPdfJs(pdfBase64) {
    try {
        let pdfjsLib;
        try { pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js'); }
        catch (e) { pdfjsLib = require('pdfjs-dist'); }
        const pdfData = new Uint8Array(Buffer.from(pdfBase64, 'base64'));
        const pdf = await pdfjsLib.getDocument({ data: pdfData, useSystemFonts: true, isEvalSupported: false }).promise;
        const page = await pdf.getPage(1);
        const viewport = page.getViewport({ scale: 1.0 });
        const textContent = await page.getTextContent();
        const pageWidth = viewport.width;   // points
        const pageHeight = viewport.height;
        const ptToMm = 25.4 / 72;

        const fieldPatterns = {
            name: [/\bname\b/i, /\bstudent\s*name\b/i, /\bfull\s*name\b/i, /\bcandidate\s*name\b/i],
            adm:  [/\badm(?:ission)?\s*(?:no|#|number)?\b/i, /\breg(?:istration)?\s*(?:no|#|number)?\b/i, /\badm(?:ission)?\s*(?:no|#)?\s*:?\s*\S+/i],
            date: [/\bdate\b/i, /\bgraduation\s*date\b/i, /\bissue\s*date\b/i, /\bawarded?\s*(?:on|in|dated?)\b/i],
            docid:[/\bdoc(?:ument)?\s*id\b/i, /\bcert(?:ificate)?\s*(?:no|#|number)\b/i, /\bref(?:erence)?\s*(?:no|#|number)\b/i],
            vcode:[/\bverif(?:y|ication)\s*(?:code|no|#|number)?\b/i, /\bv[\-\s]?code\b/i, /\bverify\b/i],
        };
        const datePatterns = [
            /\b\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}\b/,
            /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{4}\b/i,
            /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b/i,
        ];

        const fields = {};
        for (const item of textContent.items) {
            if (!item.str || !item.str.trim()) continue;
            const text = item.str.trim();
            const tx = item.transform[4];
            const ty = item.transform[5];
            const xMm = tx * ptToMm;
            const yMm = (pageHeight - ty) * ptToMm;

            for (const [field, pats] of Object.entries(fieldPatterns)) {
                if (fields[field]) continue;
                for (const pat of pats) {
                    const m = text.match(pat);
                    if (m) {
                        fields[field] = { x: Math.round(xMm + (m[0].length * 2.5)), y: Math.round(yMm), size: 12 };
                        break;
                    }
                }
            }
            if (!fields.date) {
                for (const dp of datePatterns) {
                    if (dp.test(text)) { fields.date = { x: Math.round(xMm), y: Math.round(yMm), size: 12 }; break; }
                }
            }
        }
        return fields;
    } catch (e) {
        console.warn('pdf.js text extraction failed:', e.message);
        return {};
    }
}

// Helper: Extract field positions from OCR — token/label-aware with confidence scoring.
// Avoids false positives from words that merely contain a label substring (e.g. the
// word "name" inside a long header sentence) by requiring label-like structure:
// a colon, a "No."/number keyword, or a short standalone label at line start.
function extractFieldPositions(analyzeResult) {
    const fields = {};
    const ptToMm = 25.4 / 72;

    // Each field has an exact label set and a regex set. We score matches and keep
    // the highest-confidence one per field to avoid false positives.
    const fieldRules = {
        name: {
            regex: [/^name[\s:]/i, /\bstudent[\s]name/i, /\bfull[\s]name/i, /\bcandidate[\s]name/i],
            exactTokens: ['name', 'fullname', 'studentname', 'candidatename']
        },
        adm: {
            regex: [/\badm(?:ission)?(?:[\s:.-]*)(?:no|#|number|\.)?\s*[:.]?\s*$/i, /\badm(?:ission)?(?:[\s]no|[\s]#|[\s]number|\.)\b/i, /\breg(?:istration)?(?:[\s:.-]*)(?:no|#|number|\.)?\s*[:.]?\s*$/i, /\bregistration\b/i],
            exactTokens: ['admission', 'admissionno', 'admno', 'adm', 'regno', 'registration', 'regno']
        },
        date: {
            regex: [/^\s*(dated?|date|issue\s*date|award\s*date|graduation\s*date|date\s*of|awarded)\s*[:.]?\s*$/i, /date\s*of\s*(?:award|issue|graduation|birth)?\s*[:.]?\s*$/i],
            exactTokens: ['date', 'dated', 'awarddate', 'issuedate', 'graduationdate', 'awarded']
        },
        docid: {
            regex: [/\b(cert|document|certificate|ref|reg|diploma)\s*(?:\.?\s*no|\.?\s*#|\.?\s*number)?\s*[:.]?\s*$/i, /\bcert(?:ificate)?\s*(?:no|#|number)\b/i, /\bdoc(?:ument)?(?:\s*id)?\s*[:.]?\s*$/i, /\bcertificate\s*(?:no|#|number)\b/i],
            exactTokens: ['docid', 'documentid', 'certno', 'certificateno', 'certificatenumber', 'certificate', 'refno']
        },
        vcode: {
            regex: [/\bverif(?:y|ication)?\s*(?:code|no|#|number)?\s*[:.]?\s*$/i, /\bv[\-\s]?code\b/i, /\bverify\s*(?:code)?\b/i],
            exactTokens: ['verify', 'verification', 'vcode', 'verificationcode', 'verifycode']
        }
    };

    const dateValuePatterns = [
        /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{4}\b/i,
        /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd)?,?\s+\d{4}\b/i,
        /\b\d{4}[\-\/]\d{1,2}[\-\/]\d{1,2}\b/,
        // numeric date like 12/03/2024 or 12-03-2024, but NOT inside an alphanumeric ID
        /(?<![A-Za-z0-9])[0-3]?\d[\/\-\.][0-1]?\d[\/\-\.](?:19|20)\d{2}(?![A-Za-z0-9])/,
    ];

    const cleanTokens = s => (s || '').replace(/[^\w\-]/g, ' ').trim().toLowerCase().split(/\s+/).filter(Boolean);

    const bboxOf = pts => {
        if (!Array.isArray(pts) || !pts.length) return null;
        let xs = [], ys = [];
        for (const p of pts) {
            if (typeof p === 'number') {
                if (Number.isFinite(p)) (xs.length <= ys.length ? xs : ys).push(p);
            } else if (Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])) {
                xs.push(p[0]); ys.push(p[1]);
            } else if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
                xs.push(p.x); ys.push(p.y);
            }
        }
        if (!xs.length || xs.length !== ys.length) return null;
        return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
    };

    const mergeBox = (box, wb) => {
        if (!box) return wb;
        if (!wb) return box;
        return { minX: Math.min(box.minX, wb.minX), maxX: Math.max(box.maxX, wb.maxX), minY: Math.min(box.minY, wb.minY), maxY: Math.max(box.maxY, wb.maxY) };
    };

    // Score how label-like a line is for a given field (higher = better).
    // A line is only treated as a real field label if it carries a strong label
    // signal: a trailing colon, a "No./#/Number/ID/Code" keyword. This prevents
    // decorative prose (headers, body text) from false-matching.
    const scoreLine = (content, rule) => {
        const c = content.trim();
        if (!c) return 0;
        let score = 0;
        for (const rx of rule.regex) {
            if (rx.test(c)) { score += 3; break; }
        }
        const toks = cleanTokens(c);
        for (const t of toks) {
            if (rule.exactTokens.includes(t)) { score += 2; break; }
        }
        // Strong label signals: must have a colon OR a No./#/number/id/code keyword
        const hasColon = /[:：]/.test(c);
        const hasNumberKw = /\b(?:no|#|num|number|id|code|cert(?:(?:ificate)?\.?\s*no)?|adm)\b|[:：]/i.test(c);
        if (!hasColon && !hasNumberKw) return 0;
        // Penalise long prose lines that merely contain a keyword (headers, body text)
        if (toks.length > 3) score -= 1;
        // Penalise if it ends with a common non-label word
        const last = toks[toks.length - 1] || '';
        if (['of', 'the', 'and', 'for', 'this', 'is', 'in', 'on', 'with', 'a'].includes(last)) score -= 2;
        return score;
    };

    const processLines = (lines, words, pageW, pageUnits) => {
        const norm = (pageW == null) ? null : Number(pageW);
        const pageWraw = (norm != null && Number.isFinite(norm)) ? norm : null;
        const unitScale = pageUnits === 'pixel' ? (72 / 300) : (pageUnits === 'inch' ? 72 : 1);
        const wordsByLine = new Map();
        for (let i = 0; i < lines.length; i++) {
            const span = lines[i].spans && lines[i].spans[0];
            if (!span) continue;
            const set = [];
            for (const w of words) {
                const ws = w.span || (w.spans && w.spans[0]) || null;
                if (ws && ws.offset >= span.offset && (ws.offset + ws.length) <= (span.offset + span.length)) set.push(w);
            }
            wordsByLine.set(i, set);
        }

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const content = (line.content || line.text || '').trim();
            if (!content) continue;

            for (const [field, rule] of Object.entries(fieldRules)) {
                if (fields[field]) continue;
                const sc = scoreLine(content, rule);
                if (sc <= 0) continue;

                let box = null;
                const mem = wordsByLine.get(i);
                if (mem && mem.length) {
                    for (const w of mem) box = mergeBox(box, bboxOf(w.polygon) || bboxOf(w.boundingBox));
                }
                if (!box) box = bboxOf(line.polygon) || bboxOf(line.boundingBox);
                if (!box) continue;

                const rawX = pageWraw != null ? Math.min(box.maxX + 10, pageWraw) : box.maxX + 10;
                fields[field] = {
                    x: Math.round(rawX * unitScale * ptToMm),
                    y: Math.round(box.minY * unitScale * ptToMm),
                    size: field === 'name' ? 16 : (field === 'docid' || field === 'vcode' ? 8 : 12)
                };
            }

            if (!fields.date) {
                for (const dp of dateValuePatterns) {
                    if (dp.test(content)) {
                        let box = bboxOf(line.polygon) || bboxOf(line.boundingBox);
                        if (box) {
                            fields.date = {
                                x: Math.round((box.maxX + 10) * unitScale * ptToMm),
                                y: Math.round(box.minY * unitScale * ptToMm),
                                size: 12
                            };
                        }
                        break;
                    }
                }
            }

            // ---- Anchor-based detection for decorative templates ----
            // These templates omit literal field labels ("Name:", "Date:") and instead
            // embed example/recipient data. We detect the recipient line (the name) and
            // the document/date values by their structural position.
            const lower = content.toLowerCase();

            // name: the recipient is the text line immediately following a
            // "presented to / awarded to / certify that" line. We place the name
            // field at that following line's location, skipping over ID-ish lines
            // (which are more likely the admission/no) and falling back to one
            // line-height below the anchor phrase when no clean name line exists.
            if (!fields.name && /presented\s*to|awarded\s*to|hereby\s*award|\bcertif(?:y|ies)\s+that|named\s+as/i.test(lower)) {
                const skipIfId = c => /\b[A-Z0-9]{2,}[\/\-]/.test(c);
                let nameLine = null;
                let k = i + 1;
                while (k < lines.length) {
                    const cand = (lines[k].content || lines[k].text || '').trim();
                    if (cand && !skipIfId(cand)) { nameLine = lines[k]; break; }
                    k++;
                }
                const baseLine = nameLine || line;
                let nb = bboxOf(baseLine.polygon) || bboxOf(baseLine.boundingBox);
                let ob = bboxOf(line.polygon) || bboxOf(line.boundingBox);
                if (nb) {
                    let nY = nb.minY;
                    if (!nameLine && ob) nY = ob.minY + 0.42;
                    fields.name = {
                        x: Math.round((nb.minX + 2) * unitScale * ptToMm),
                        y: Math.round(nY * unitScale * ptToMm),
                        size: 16
                    };
                }
            }

            // adm / docid: an ID-looking value (letters+digits with '/' or '-').
            if (!fields.adm && !fields.docid && /\b\d/.test(content) && /[\/\-]/.test(content) && /\b[A-Z0-9]{2,}\//i.test(content)) {
                let box = bboxOf(line.polygon) || bboxOf(line.boundingBox);
                if (box && !fields.adm) {
                    fields.adm = {
                        x: Math.round((box.minX + 2) * unitScale * ptToMm),
                        y: Math.round(box.minY * unitScale * ptToMm),
                        size: 8
                    };
                }
            }
        }
    };

    for (const page of analyzeResult.pages || []) {
        processLines(page.lines || [], page.words || [], page.width, page.units || page.unit);
    }
    for (const r of analyzeResult.readResults || []) {
        processLines(r.lines || [], r.words || [], r.width, r.units || r.unit);
    }

    return fields;
}

    // ---- Optional at-rest encryption for stored credentials ----
// Active only when DATA_ENCRYPTION_KEY is set (32-byte value, hex or base64).
// Sensitive fields are AES-256-GCM encrypted on disk and decrypted on use.
// Without the env var, values are stored as plaintext (fully backward compatible),
// so existing deployments can adopt encryption by adding the var and restarting.
const ENC_KEY = (function () {
    const raw = process.env.DATA_ENCRYPTION_KEY || '';
    if (!raw) return null;
    let b = Buffer.from(raw, 'base64');
    if (b.length !== 32) b = Buffer.from(raw, 'hex');
    if (b.length !== 32) b = crypto.createHash('sha256').update(raw).digest();
    return b;
})();

function encryptSecret(plain) {
    if (!ENC_KEY || plain === undefined || plain === null || plain === '') return plain;
    try {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
        const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        return 'enc:' + iv.toString('base64') + ':' + tag.toString('base64') + ':' + enc.toString('base64');
    } catch { return plain; }
}

function decryptSecret(stored) {
    if (!ENC_KEY || typeof stored !== 'string' || !stored.startsWith('enc:')) return stored;
    try {
        const parts = stored.slice(4).split(':');
        if (parts.length !== 3) return stored;
        const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, Buffer.from(parts[0], 'base64'));
        decipher.setAuthTag(Buffer.from(parts[1], 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(parts[2], 'base64')), decipher.final()]).toString('utf8');
    } catch { return stored; }
}

// Create the owner account (once) and warn about secrets stored in the
// clear. Both run before the server accepts traffic.
try { bootstrapOwner(); } catch (e) { process.stderr.write('OWNER_BOOTSTRAP failed: ' + (e && e.message) + '\n'); }
if (!ENC_KEY) {
    const plain = [];
    for (const rec of (db.settings || [])) {
        const v = rec ? (rec.value || rec) : null;
        if (v && typeof v === 'object' && (v.consumerSecret || v.passkey || v.apiKey)) plain.push(rec.key);
    }
    if (plain.length) {
        process.stderr.write('SECURITY_WARNING: DATA_ENCRYPTION_KEY is not set, so these settings hold secrets in the clear: ' + plain.join(', ') + '\n');
    }
}


function mpesaSettingsPlain() {
    const s = db.mpesaSettings || {};
    return {
        ...s,
        consumerKey: decryptSecret(s.consumerKey),
        consumerSecret: decryptSecret(s.consumerSecret),
        passkey: decryptSecret(s.passkey)
    };
}

// ---- Maintenance mode ----
// When active, non-admin users are shown a maintenance page and all data APIs
// are locked down. Admins can still sign in and work (bypass cookie issued on login).
const maintenanceBypassTokens = new Map(); // token -> { username, expires }

function getMaintenanceSetting() {
    const rec = (db.settings || []).find(s => s.key === 'maintenance');
    const v = rec && rec.value && typeof rec.value === 'object' ? rec.value : { active: false, message: '' };
    return v;
}

// ---- Recurring scheduled maintenance ----
// Recurring schedules are stored as local wall-clock times in an IANA time
// zone. The active/next window is calculated on demand and cached for 30s so
// the per-request maintenance check stays cheap even when recurrence is on.
const MAINT_DEFAULT_TIMEZONE = 'Africa/Nairobi';
const _maintFormatterCache = new Map();
let _maintScheduleCache = { key: '', info: null };

function _maintDtf(tz) {
    let f = _maintFormatterCache.get(tz);
    if (f) return f;
    f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        weekday: 'short', hourCycle: 'h23'
    });
    _maintFormatterCache.set(tz, f);
    return f;
}

function _maintTimezone(v) {
    const raw = v && v.recurTimezone ? String(v.recurTimezone).trim() : '';
    const candidates = [raw, MAINT_DEFAULT_TIMEZONE, 'UTC'];
    for (const tz of candidates) {
        if (!tz) continue;
        try { _maintDtf(tz); return tz; } catch (e) {}
    }
    return 'UTC';
}

function _maintTimeParts(date, tz) {
    const parts = {};
    for (const p of _maintDtf(tz).formatToParts(date)) parts[p.type] = p.value;
    const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
        year: Number(parts.year),
        month: Number(parts.month),
        day: Number(parts.day),
        hour: Number(parts.hour),
        minute: Number(parts.minute),
        second: Number(parts.second),
        weekday: weekdays[parts.weekday]
    };
}

function _maintTimezoneOffsetMs(date, tz) {
    const p = _maintTimeParts(date, tz);
    const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return asUTC - Math.floor(date.getTime() / 1000) * 1000;
}

function _maintZonedTimeToUtc(year, month, day, hour, minute, tz) {
    const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    let ts = guess;
    for (let i = 0; i < 4; i++) {
        const offset = _maintTimezoneOffsetMs(new Date(ts), tz);
        const next = guess - offset;
        if (next === ts) break;
        ts = next;
    }
    return ts;
}

function _maintParseHm(value) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return { h, m: min };
}

function _maintWindowList(v, key) {
    const value = v && v[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') {
        return Object.keys(value).map(k => {
            const item = value[k];
            return Object.assign({ day: Number(k) }, item && typeof item === 'object' ? item : {});
        });
    }
    return [];
}

function _maintWindowsStartingOn(v, parts) {
    const out = [];
    const rec = String(v && v.recurrence || '');
    const add = (w) => {
        const start = _maintParseHm(w && w.start);
        const end = _maintParseHm(w && w.end);
        if (start && end) out.push({ sh: start.h, sm: start.m, eh: end.h, em: end.m });
    };
    if (rec === 'daily') {
        add(v.recurDaily);
    } else if (rec === 'weekly') {
        for (const w of _maintWindowList(v, 'recurWeekly')) {
            if (!w || w.enabled === false || w.enabled === 'false') continue;
            if (Number(w.day) !== parts.weekday) continue;
            add(w);
        }
    } else if (rec === 'monthly') {
        for (const w of _maintWindowList(v, 'recurMonthly')) {
            if (!w || Number(w.day) !== parts.day) continue;
            add(w);
        }
    }
    return out;
}

function _maintRecurringStatus(v, now) {
    const tz = _maintTimezone(v);
    const nowMs = Number(now);
    const nowParts = _maintTimeParts(new Date(nowMs), tz);
    const noon = _maintZonedTimeToUtc(nowParts.year, nowParts.month, nowParts.day, 12, 0, tz);
    const rec = String(v && v.recurrence || '');
    let lastOffset = 2;
    if (rec === 'weekly') lastOffset = 7;
    else if (rec === 'monthly') lastOffset = 62; // covers months that skip day 29/30/31
    let active = null;
    let next = null;
    for (let off = -1; off <= lastOffset; off++) {
        const p = _maintTimeParts(new Date(noon + off * 86400000), tz);
        for (const w of _maintWindowsStartingOn(v, p)) {
            const start = _maintZonedTimeToUtc(p.year, p.month, p.day, w.sh, w.sm, tz);
            let end;
            if (w.eh < w.sh || (w.eh === w.sh && w.em <= w.sm)) {
                const np = _maintTimeParts(new Date(noon + (off + 1) * 86400000), tz);
                end = _maintZonedTimeToUtc(np.year, np.month, np.day, w.eh, w.em, tz);
            } else {
                end = _maintZonedTimeToUtc(p.year, p.month, p.day, w.eh, w.em, tz);
            }
            if (nowMs >= start && nowMs < end) {
                if (!active || start > active.start) active = { start, end };
            } else if (start > nowMs) {
                if (!next || start < next.start) next = { start, end };
            }
        }
    }
    if (active) return { active: true, start: active.start, end: active.end, nextStart: null, nextEnd: null };
    return {
        active: false,
        start: next ? next.start : null,
        end: next ? next.end : null,
        nextStart: next ? next.start : null,
        nextEnd: next ? next.end : null
    };
}

function getMaintenanceScheduleInfo(v, now) {
    const t = now instanceof Date ? now.getTime() : (now != null && Number.isFinite(Number(now)) ? Number(now) : Date.now());
    const rec = String(v && v.recurrence || 'one-time');
    const base = { recurrence: rec, active: false, start: null, end: null, nextStart: null, nextEnd: null };
    if (!v || !v.scheduledEnabled) return base;
    const key = JSON.stringify([
        !!v.scheduledEnabled, v.scheduledStart || '', v.scheduledEnd || '',
        rec, v.recurTimezone || '', v.recurDaily || null, v.recurWeekly || null,
        v.recurMonthly || null, Math.floor(t / 30000)
    ]);
    if (_maintScheduleCache.key === key) return _maintScheduleCache.info;
    let info;
    if (rec === 'daily' || rec === 'weekly' || rec === 'monthly') {
        const r = _maintRecurringStatus(v, t);
        info = { recurrence: rec, active: !!r.active, start: r.start, end: r.end, nextStart: r.nextStart, nextEnd: r.nextEnd };
    } else {
        info = { recurrence: 'one-time', active: false, start: null, end: null, nextStart: null, nextEnd: null };
        const start = v.scheduledStart ? Date.parse(v.scheduledStart) : NaN;
        const savedEnd = v.scheduledEnd ? Date.parse(v.scheduledEnd) : NaN;
        if (isFinite(start)) {
            // Keep the legacy one-time rule: a missing end never activates the
            // window, but the banner still uses a two-hour fallback end.
            info.start = start;
            info.end = isFinite(savedEnd) ? savedEnd : start + 2 * 60 * 60 * 1000;
            info.active = isFinite(savedEnd) && t >= start && t < savedEnd;
            if (start > t) { info.nextStart = start; info.nextEnd = info.end; }
        }
    }
    _maintScheduleCache = { key, info };
    return info;
}

function getSmsApiKey() {
    try {
        const rec = (db.settings || []).find(s => s.key === 'smsApiKey' || s.key === 'sms_api_key');
        if (rec && rec.value) {
            if (typeof rec.value === 'string') return rec.value;
            if (typeof rec.value === 'object') return rec.value.key || rec.value.apiKey || rec.value.value || '';
        }
    } catch (e) {}
    return '';
}

function getModemSmsSettings() {
    try {
        const rec = (db.settings || []).find(s => s.key === 'smsModem');
        if (rec && rec.value && typeof rec.value === 'object') return rec.value;
    } catch (e) {}
    return {};
}

async function sendSmsViaModem(phone, message) {
    try {
        const modem = getModemSmsSettings();
        if (!modem.enabled) return { ok: false, error: 'modem_disabled' };
        const { spawn } = require('child_process');
        const number = String(phone).replace(/[^0-9+]/g, '').replace(/^\+/, '');
        // Try ADB if enabled
        if (modem.method === 'adb' || modem.adbEnabled) {
            try {
                const args = ['shell', 'am', 'start', '-a', 'android.intent.action.SENDTO', '-d', 'smsto:' + number, '--es', 'sms_body', message, '--ez', 'exit_on_sent', 'true'];
                if (modem.adbDevice) args.unshift('-s', modem.adbDevice);
                spawn('adb', args, { timeout: 10000 });
            } catch (e) {}
        }
        try {
            const p = spawn('gammu', ['sendsms', 'TEXT', number, '-text', message], { timeout: 30000 });
            return await new Promise((resolve) => {
                p.on('close', code => {
                    if (code === 0) resolve({ ok: true });
                    else resolve({ ok: false, error: 'gammu_failed' });
                });
                p.on('error', e => resolve({ ok: false, error: e.message }));
            });
        } catch (e) {
            return { ok: false, error: e.message };
        }
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

// Africa's Talking wants an international number. Numbers are commonly stored
// locally (07XXXXXXXX) or with a plus sign, which the provider rejects.
function normalizeSmsPhone(phone) {
    let n = String(phone || '').replace(/[^0-9+]/g, '');
    if (n.startsWith('+')) n = n.slice(1);
    if (/^0[17]\d{8}$/.test(n)) n = '254' + n.slice(1);        // 0712345678 / 0112345678
    else if (/^[17]\d{8}$/.test(n)) n = '254' + n;              // 712345678
    else if (/^2540[17]\d{8}$/.test(n)) n = '254' + n.slice(4); // 2540712345678
    return n;
}

// One message through Africa's Talking. Returns the provider's own verdict so
// the caller can tell the administrator WHY a send failed (bad key, unapproved
// sender ID, no credit, ...) instead of a bare "failed".
async function sendSmsViaAfricasTalking(cfg, phone, message) {
    const to = normalizeSmsPhone(phone);
    if (!to) return { ok: false, error: 'No phone number' };
    const postData = querystring.stringify({
        username: cfg.username,
        to: to,
        message: String(message || ''),
        from: cfg.senderId || ''
    });
    let raw;
    try {
        raw = await new Promise((resolve, reject) => {
            const opts = {
                hostname: 'api.africastalking.com',
                port: 443,
                path: '/version1/messaging',
                method: 'POST',
                headers: {
                    'apiKey': cfg.apiKey,
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Content-Length': Buffer.byteLength(postData),
                    'Accept': 'application/json'
                }
            };
            const req2 = https.request(opts, res2 => {
                let data = '';
                res2.on('data', c => data += c);
                res2.on('end', () => resolve({ httpStatus: res2.statusCode, body: data }));
            });
            req2.on('error', reject);
            req2.write(postData);
            req2.end();
        });
    } catch (e) {
        return { ok: false, error: "Cannot reach Africa's Talking: " + (e.message || e) };
    }
    let result = null;
    try { result = JSON.parse(raw.body); } catch { result = null; }
    const topMessage = (result && (result.errorMessage || (result.SMSMessageData && result.SMSMessageData.Message)))
        || String(raw.body || '').slice(0, 200)
        || ('Africa\'s Talking HTTP ' + raw.httpStatus);
    const rcpt = result && result.SMSMessageData && Array.isArray(result.SMSMessageData.Recipients)
        ? result.SMSMessageData.Recipients[0] : null;
    if (rcpt) {
        const ok = rcpt.status === 'Success' || String(rcpt.statusCode) === '101';
        return {
            ok: ok,
            status: rcpt.status,
            statusCode: rcpt.statusCode,
            number: rcpt.number || to,
            cost: rcpt.cost,
            error: ok ? '' : (rcpt.status || topMessage || 'Rejected by provider')
        };
    }
    return { ok: false, statusCode: raw.httpStatus, error: topMessage };
}

function checkSmsApiKey(req) {
    try {
        const key = getSmsApiKey();
        if (!key) return false;
        const headerKey = req.headers['x-api-key'] || req.headers['x-sms-api-key'];
        if (headerKey && headerKey === key) return true;
        const auth = req.headers['authorization'] || '';
        if (auth.toLowerCase().startsWith('bearer ')) {
            const token = auth.slice(7).trim();
            if (token === key) return true;
        }
        return false;
    } catch (e) { return false; }
}

function isScheduledMaintenanceActive() {
    try {
        return !!getMaintenanceScheduleInfo(getMaintenanceSetting(), Date.now()).active;
    } catch (e) { return false; }
}

// The college's public contact number. One place decides what the login
// screen, the public-contact endpoint and every other surface show, so the
// screens can never disagree with each other.
function getContactPhone() {
    const settings = db.settings || [];
    const branding = settings.find(s => s.key === 'branding');
    const bVal = branding && (branding.value && typeof branding.value === 'object' ? branding.value : branding);
    let raw = bVal && bVal.phone ? String(bVal.phone) : '';
    if (!raw.trim()) {
        const wa = settings.find(s => s.key === 'whatsapp');
        const wVal = wa && (wa.value && typeof wa.value === 'object' ? wa.value : wa);
        raw = wVal && (wVal.adminNumber || wVal.phone) ? String(wVal.adminNumber || wVal.phone) : '';
    }
    return normaliseContactPhone(raw);
}
// 0713824567 -> +254713824567 (same rule the client applies)
function normaliseContactPhone(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const digits = s.replace(/[^0-9]/g, '');
    if (!digits) return '';
    if (s.startsWith('+')) return '+' + digits;
    if (digits.startsWith('254')) return '+' + digits;
    if (digits.startsWith('0')) return '+254' + digits.substring(1);
    return '+' + digits;
}

function isMaintenanceActive() {
    try {
        if (getMaintenanceSetting().active === true) return true;
        if (isScheduledMaintenanceActive()) return true;
    } catch (e) {}
    return false;
}

// ===== Maintenance AI (deterministic diagnostics + trend/baseline engine) =====
// Runs only during scheduled maintenance windows and/or manual admin trigger.
// Performance safeguards: single-run lock, time budget, capped scans, chunk yields,
// safe garbage cleanup only, no request-path blocking.
let _maiRunning = false;
let _maiLastScheduledWindowKey = '';
const MAI_TIME_BUDGET_MS = parseInt(process.env.MAI_TIME_BUDGET_MS || '45000', 10);
const MAI_SCAN_CAP = parseInt(process.env.MAI_SCAN_CAP || '5000', 10);
const MAI_SAMPLE_CAP = parseInt(process.env.MAI_SAMPLE_CAP || '300', 10);

function _maiNow() { return Date.now(); }
function _maiIso(ts) { return new Date(ts || Date.now()).toISOString(); }
async function _maiYield() { await new Promise(r => setImmediate ? setImmediate(r) : setTimeout(r, 0)); }
function _maiBudget(started, extraMs) { return (_maiNow() - started) < (Math.max(5000, (extraMs || MAI_TIME_BUDGET_MS))); }
function _maiNum(v, d) { const n = Number(v); return isFinite(n) ? n : (d || 0); }
function _maiSafeIds(rows, max) {
    const out = []; const seen = new Set();
    for (const r of (rows||[])) {
        const id = r && (r.id || r.key || r.username || r.admissionNumber);
        if (!id) continue; const s = String(id).slice(0, 80);
        if (seen.has(s)) continue; seen.add(s); out.push(s); if (out.length >= (max||10)) break;
    }
    return out;
}
function _maiSettings(key) {
    try { const rec = (db.settings||[]).find(s=>s && s.key===key); return rec && rec.value && typeof rec.value==='object' ? rec.value : (rec?rec.value:null); } catch(e){ return null; }
}
function _maiEnabledForAuto() {
    const v = _maiSettings('maintenanceAI');
    if (v && typeof v === 'object' && v.enabled === false) return false;
    return true; // default enabled
}
function _maiWindowKey(v) {
    const info = getMaintenanceScheduleInfo(v, Date.now());
    if (!info.active || info.start == null || info.end == null) return '';
    return String(info.start) + '|' + String(info.end);
}
function _maiIsInScheduledWindow(v) {
    try {
        return !!getMaintenanceScheduleInfo(v, Date.now()).active;
    } catch(e){ return false; }
}
function _maiEnsureStores() {
    if (!Array.isArray(db.maintenanceReports)) db.maintenanceReports = [];
    if (!Array.isArray(db.maintenanceAIState)) db.maintenanceAIState = [];
}
function _maiGetState() {
    _maiEnsureStores();
    let st = db.maintenanceAIState.find(x=>x && x.key==='main');
    if (!st) { st = { key:'main', version:1, updatedAt:_maiIso(), cycles:0, baselines:{} }; db.maintenanceAIState.push(st); }
    if (!st.baselines || typeof st.baselines!=='object') st.baselines = {};
    return st;
}
function _maiPushFinding(findings, severity, area, message, details) {
    findings.push({ severity, area, message: String(message||'').slice(0,500), details: details || {} });
}
// Read-only center comparison metrics. Uses existing stores only; no DB modifications.
// Single pass over each store so the endpoint stays fast even on large datasets.
function _calculateCenterMetrics() {
    const arr = (k) => (Array.isArray(db[k]) ? db[k] : []);
    const students = arr('students');
    const centers = arr('studyCenters');
    const enrollments = arr('enrollments');
    const grades = arr('grades');
    const attendance = arr('attendance');
    const courses = arr('courses');

    const courseById = new Map();
    for (const c of courses) { if (c && c.id != null) courseById.set(String(c.id), c); }

    const centerMap = new Map();
    for (const c of centers) {
        if (!c || c.id == null) continue;
        const id = String(c.id);
        centerMap.set(id, { id, name: c.name || id, code: c.code || id });
    }

    const stats = new Map();
    const ensureCenter = (id) => {
        if (!centerMap.has(id)) centerMap.set(id, { id, name: id, code: id });
        let s = stats.get(id);
        if (!s) {
            s = { studentCount: 0, enrollCount: 0, completedCount: 0, attPresent: 0, attTotal: 0, gradePass: 0, gradeTotal: 0, courses: new Map() };
            stats.set(id, s);
        }
        return s;
    };

    // Map each student to their center (normalized string keys)
    const studentCenter = new Map();
    for (const s of students) {
        if (!s || s.id == null) continue;
        const rawCenter = (s.studyCenterId != null && s.studyCenterId !== '') ? s.studyCenterId : (s.center != null && s.center !== '' ? s.center : 'unknown');
        const centerId = String(rawCenter);
        studentCenter.set(String(s.id), centerId);
        ensureCenter(centerId).studentCount++;
    }

    // Pass/fail per student+course (prefer pass) and per-center grade pass rate
    const studentCoursePass = new Map();
    for (const g of grades) {
        if (!g || g.studentId == null || g.courseId == null) continue;
        const score = Number(g.score);
        const isPass = Number.isFinite(score) && score >= 50;
        const centerId = studentCenter.get(String(g.studentId));
        if (centerId) {
            const st = ensureCenter(centerId);
            st.gradeTotal++;
            if (isPass) st.gradePass++;
        }
        const key = String(g.studentId) + '|' + String(g.courseId);
        const prev = studentCoursePass.get(key);
        if (prev === undefined || isPass) studentCoursePass.set(key, isPass);
    }

    // Enrollments -> completion rate and per-course pass counts
    for (const e of enrollments) {
        if (!e || e.studentId == null || e.courseId == null) continue;
        const centerId = studentCenter.get(String(e.studentId));
        if (!centerId) continue;
        const st = ensureCenter(centerId);
        st.enrollCount++;
        const courseId = String(e.courseId);
        let cs = st.courses.get(courseId);
        if (!cs) { cs = { total: 0, pass: 0 }; st.courses.set(courseId, cs); }
        cs.total++;
        if (studentCoursePass.get(String(e.studentId) + '|' + courseId) === true) {
            st.completedCount++;
            cs.pass++;
        }
    }

    // Attendance per center
    for (const a of attendance) {
        if (!a || a.studentId == null) continue;
        const centerId = studentCenter.get(String(a.studentId));
        if (!centerId) continue;
        const st = ensureCenter(centerId);
        st.attTotal++;
        const status = String(a.status || '').toLowerCase();
        if (status === 'present' || status === 'late') st.attPresent++;
    }

    const centersOut = [];
    for (const [id, c] of centerMap) {
        const st = stats.get(id) || { studentCount: 0, enrollCount: 0, completedCount: 0, attPresent: 0, attTotal: 0, gradePass: 0, gradeTotal: 0, courses: new Map() };
        const courseCompletionRate = st.enrollCount > 0 ? Math.round((st.completedCount / st.enrollCount) * 100) : 0;
        const attendanceRate = st.attTotal > 0 ? Math.round((st.attPresent / st.attTotal) * 100) : 0;
        const passRate = st.gradeTotal > 0 ? Math.round((st.gradePass / st.gradeTotal) * 100) : 0;
        let topCourse = 'N/A', topRate = -1;
        for (const [courseId, cs] of st.courses) {
            const rate = cs.total > 0 ? cs.pass / cs.total : 0;
            if (rate > topRate) {
                topRate = rate;
                const c2 = courseById.get(courseId);
                topCourse = c2 ? (c2.name || c2.id) : courseId;
            }
        }
        centersOut.push({
            id: c.id, name: c.name, code: c.code,
            studentCount: st.studentCount,
            courseCompletionRate,
            attendanceRate,
            passRate,
            topCourse
        });
    }

    const byCompletion = [...centersOut].sort((a, b) => b.courseCompletionRate - a.courseCompletionRate);
    const byAttendance = [...centersOut].sort((a, b) => b.attendanceRate - a.attendanceRate);
    const byPass = [...centersOut].sort((a, b) => b.passRate - a.passRate);
    const rankings = {
        completion: byCompletion.map(c => ({ id: c.id, name: c.name, value: c.courseCompletionRate })),
        attendance: byAttendance.map(c => ({ id: c.id, name: c.name, value: c.attendanceRate })),
        pass: byPass.map(c => ({ id: c.id, name: c.name, value: c.passRate }))
    };

    return { centers: centersOut, rankings };
}
function _maiRollBaseline(b, key, value) {
    const prev = b[key] && typeof b[key]==='object' ? b[key] : { avg: _maiNum(value), min:_maiNum(value), max:_maiNum(value), n:0 };
    const n = Math.min(9999, (prev.n||0) + 1);
    const avg = prev.n ? (prev.avg * (Math.min(prev.n, 50)) + _maiNum(value)) / (Math.min(prev.n, 50) + 1) : _maiNum(value);
    b[key] = { avg, min: Math.min(prev.min==null?avg:prev.min, _maiNum(value)), max: Math.max(prev.max==null?avg:prev.max, _maiNum(value)), n };
    return b[key];
}
function _maiDelta(b, key, value) {
    const base = b[key]; if (!base || !base.n) return null;
    const avg = _maiNum(base.avg); if (avg === 0) return null;
    return (_maiNum(value) - avg) / Math.max(1, Math.abs(avg));
}

// ===== Maintenance AI: speed / loading performance =========================
// The speed engine is deliberately split into:
//   1. a read-only diagnostic (manual "Run Speed Check"), and
//   2. allowlisted, bounded housekeeping (manual "Speed Up Now" / auto).
// It never edits code, never deletes business records, and never scans the
// whole database. Automatic mode also waits for the live low-load gate (and
// the existing scheduled window when one is configured), so it cannot compete
// with students or exams.
const MAI_SPEED_ACTION_DEFS = Object.freeze({
    prune_expired_sessions: { label: 'Remove expired sessions', auto: true, reversible: false },
    prune_expired_bypass_tokens: { label: 'Remove expired maintenance bypass tokens', auto: true, reversible: false },
    prune_expired_rate_limits: { label: 'Trim expired rate-limit entries', auto: true, reversible: false },
    compact_ai_history: { label: 'Compact Maintenance AI history', auto: true, reversible: true },
    compact_ai_repairs: { label: 'Compact completed repair history', auto: true, reversible: true },
    compact_speed_history: { label: 'Compact speed-run history', auto: true, reversible: true },
    warm_critical_assets: { label: 'Warm compressed loading assets', auto: true, reversible: false }
});
const MAI_SPEED_AI_HISTORY_CAP = 30;
const MAI_SPEED_REPAIR_DONE_CAP = 20;
const MAI_SPEED_HISTORY_CAP = 12;
const MAI_LOW_LOAD_MAX_REQUESTS_PER_MIN = parseInt(process.env.MAI_LOW_LOAD_MAX_REQUESTS_PER_MIN || '20', 10);
const MAI_LOW_LOAD_MAX_IN_FLIGHT = parseInt(process.env.MAI_LOW_LOAD_MAX_IN_FLIGHT || '1', 10);
const MAI_LOW_LOAD_IDLE_MS = parseInt(process.env.MAI_LOW_LOAD_IDLE_MS || '15000', 10);
const MAI_LOW_LOAD_MAX_P95_MS = parseInt(process.env.MAI_LOW_LOAD_MAX_P95_MS || '75', 10);
const MAI_LOW_LOAD_MAX_MEAN_MS = parseInt(process.env.MAI_LOW_LOAD_MAX_MEAN_MS || '30', 10);
const MAI_LOW_LOAD_DB_FLUSH_GAP_MS = parseInt(process.env.MAI_LOW_LOAD_DB_FLUSH_GAP_MS || '5000', 10);
const MAI_LOW_LOAD_STARTUP_GRACE_MS = parseInt(process.env.MAI_LOW_LOAD_STARTUP_GRACE_MS || '300000', 10);
const MAI_LOW_LOAD_COOLDOWN_MS = parseInt(process.env.MAI_LOW_LOAD_COOLDOWN_MS || String(6 * 60 * 60 * 1000), 10);
const MAI_STATIC_WARM_MAX_BYTES = parseInt(process.env.MAI_STATIC_WARM_MAX_BYTES || String(8 * 1024 * 1024), 10);
let _maiSpeedRunning = false;
let _maiLastAutoSpeedWindowKey = '';
let _maiLastLowLoadSpeedAt = 0;

function _maiLowLoadStatus(now) {
    now = now || Date.now();
    const recent = Array.isArray(MAI_PERF.recent) ? MAI_PERF.recent : [];
    let requestsLastMinute = 0;
    let recentMaxMs = 0;
    for (let i = recent.length - 1; i >= 0; i--) {
        const r = recent[i] || {};
        const at = Number(r.at) || 0;
        if (now - at > 60000) break;
        requestsLastMinute++;
        recentMaxMs = Math.max(recentMaxMs, Number(r.ms) || 0);
    }
    const lastFinished = Number(MAI_PERF.lastRequestFinishedAt) || 0;
    const idleForMs = lastFinished ? Math.max(0, now - lastFinished) : 999999;
    const lastFlush = Number(MAI_PERF.lastDbFlushAt) || 0;
    const lastFlushAgoMs = lastFlush ? Math.max(0, now - lastFlush) : 999999;
    const uptimeMs = Math.round(process.uptime() * 1000);
    const el = _maiEventLoopSnapshot() || {};
    const reasons = [];
    if (!MAI_PERF.enabled) reasons.push('telemetry_disabled');
    if (uptimeMs < MAI_LOW_LOAD_STARTUP_GRACE_MS) reasons.push('startup_grace');
    if ((Number(MAI_PERF.inFlight) || 0) > MAI_LOW_LOAD_MAX_IN_FLIGHT) reasons.push('requests_in_flight');
    if (requestsLastMinute > MAI_LOW_LOAD_MAX_REQUESTS_PER_MIN) reasons.push('request_rate');
    if (idleForMs < MAI_LOW_LOAD_IDLE_MS) reasons.push('recent_request');
    if ((Number(el.p95Ms) || 0) > MAI_LOW_LOAD_MAX_P95_MS) reasons.push('event_loop_p95');
    if ((Number(el.meanMs) || 0) > MAI_LOW_LOAD_MAX_MEAN_MS) reasons.push('event_loop_mean');
    if (lastFlushAgoMs < MAI_LOW_LOAD_DB_FLUSH_GAP_MS) reasons.push('recent_db_flush');
    return {
        lowLoad: reasons.length === 0,
        reasons,
        at: new Date(now).toISOString(),
        inFlight: Number(MAI_PERF.inFlight) || 0,
        requestsLastMinute,
        recentMaxMs: Math.round(recentMaxMs * 10) / 10,
        idleForMs,
        eventLoopP95Ms: Number(el.p95Ms) || 0,
        eventLoopMeanMs: Number(el.meanMs) || 0,
        lastDbFlushAgoMs: lastFlushAgoMs,
        uptimeMs,
        thresholds: {
            maxRequestsPerMinute: MAI_LOW_LOAD_MAX_REQUESTS_PER_MIN,
            maxInFlight: MAI_LOW_LOAD_MAX_IN_FLIGHT,
            idleMs: MAI_LOW_LOAD_IDLE_MS,
            maxP95Ms: MAI_LOW_LOAD_MAX_P95_MS,
            maxMeanMs: MAI_LOW_LOAD_MAX_MEAN_MS,
            dbFlushGapMs: MAI_LOW_LOAD_DB_FLUSH_GAP_MS,
            startupGraceMs: MAI_LOW_LOAD_STARTUP_GRACE_MS,
            cooldownMs: MAI_LOW_LOAD_COOLDOWN_MS
        }
    };
}

function _maiCriticalStaticFiles() {
    const out = [];
    for (const dir of ['js', 'css']) {
        const full = path.join(ROOT, dir);
        let entries = [];
        try { entries = fs.readdirSync(full, { withFileTypes: true }); } catch (e) { continue; }
        for (const entry of entries) {
            if (!entry || !entry.isFile()) continue;
            const ext = path.extname(entry.name).toLowerCase();
            if (ext !== '.js' && ext !== '.css') continue;
            const filePath = path.join(full, entry.name);
            try {
                const stat = fs.statSync(filePath);
                if (stat.size > 512) out.push({ filePath, size: stat.size, mtimeMs: stat.mtimeMs });
            } catch (e) {}
        }
    }
    return out;
}
function _maiStaticWarmNeeded() {
    try {
        for (const f of _maiCriticalStaticFiles()) {
            const gzPath = f.filePath + '.gz';
            let gz = null;
            try { gz = fs.statSync(gzPath); } catch (e) {}
            if (!gz || gz.mtimeMs < f.mtimeMs) return true;
            const key = gzPath + '|' + gz.mtimeMs + '|' + gz.size;
            if (!fileCache.has(key)) return true;
        }
        const rec = (db.settings || []).find(s => s && s.key === 'branding');
        const holder = brandingRecordHolder(rec);
        for (const key of PUBLIC_BRANDING_IMAGE_KEYS) {
            const raw = holder && holder[key];
            if (!raw || typeof raw !== 'string') continue;
            const cached = brandingImageCache.get(key);
            if (!cached || cached.hash !== brandingImageVersion(raw)) return true;
        }
    } catch (e) { return true; }
    return false;
}
async function _maiWarmCriticalAssets() {
    const started = Date.now();
    let files = 0, compressed = 0, cached = 0, bytes = 0, skipped = 0, brandingImages = 0;
    for (const f of _maiCriticalStaticFiles()) {
        files++;
        try {
            const gzPath = f.filePath + '.gz';
            let gzStat = null;
            try { gzStat = fs.statSync(gzPath); } catch (e) {}
            if (!gzStat || gzStat.mtimeMs < f.mtimeMs) {
                if (bytes + f.size > MAI_STATIC_WARM_MAX_BYTES) { skipped++; continue; }
                const gz = await new Promise((resolve, reject) => {
                    zlib.gzip(fs.readFileSync(f.filePath), { level: 9 }, (err, out) => err ? reject(err) : resolve(out));
                });
                await fs.promises.writeFile(gzPath, gz);
                gzStat = fs.statSync(gzPath);
                compressed++;
            }
            if (bytes + gzStat.size > MAI_STATIC_WARM_MAX_BYTES) { skipped++; continue; }
            const key = gzPath + '|' + gzStat.mtimeMs + '|' + gzStat.size;
            if (!fileCache.has(key)) {
                const data = await fs.promises.readFile(gzPath);
                cacheFile(key, data);
                cached++;
                bytes += data.length;
            }
        } catch (e) {
            skipped++;
        }
        await _maiYield();
    }
    try {
        const rec = (db.settings || []).find(s => s && s.key === 'branding');
        for (const key of PUBLIC_BRANDING_IMAGE_KEYS) {
            if (brandingImageFromRecord(key, rec)) brandingImages++;
        }
    } catch (e) {}
    return { files, compressed, cached, brandingImages, bytes, skipped, durationMs: Date.now() - started };
}

function _maiSpeedConfig() {
    const v = _maiSettings('maintenanceAI');
    return v && typeof v === 'object' ? v : {};
}
function _maiSpeedAutoEnabled() {
    if (String(process.env.MAI_SPEED_AUTO || '1') === '0') return false;
    if (!_maiEnabledForAuto()) return false;
    return _maiSpeedConfig().speedAutoEnabled !== false;
}
function _maiGetSpeedState(state) {
    const st = state || _maiGetState();
    if (!st.speed || typeof st.speed !== 'object') st.speed = { version: 1, cycles: 0, history: [] };
    if (!Array.isArray(st.speed.history)) st.speed.history = [];
    if (!Object.prototype.hasOwnProperty.call(st.speed, 'lastRollback')) st.speed.lastRollback = null;
    return st.speed;
}
function _maiCountExpiredRateEntries() {
    const now = Date.now();
    let removed = 0;
    const scan = (map, windowMs) => {
        try {
            for (const [, rec] of map) {
                if (!rec || (now - _maiNum(rec.windowStart) > windowMs && (!rec.blockedUntil || rec.blockedUntil < now))) removed++;
            }
        } catch (e) {}
    };
    scan(loginAttempts, LOGIN_WINDOW_MS);
    scan(loginIdAttempts, LOGIN_WINDOW_MS);
    scan(loginCountryHits, 60 * 1000);
    scan(verifyAttempts, LOGIN_WINDOW_MS);
    scan(expensiveApiHits, 5 * 60 * 1000);
    return removed;
}
function _maiPruneExpiredRateEntries() {
    const now = Date.now();
    let removed = 0;
    const prune = (map, windowMs) => {
        try {
            for (const [k, rec] of map) {
                if (!rec || (now - _maiNum(rec.windowStart) > windowMs && (!rec.blockedUntil || rec.blockedUntil < now))) {
                    map.delete(k);
                    removed++;
                }
            }
        } catch (e) {}
    };
    prune(loginAttempts, LOGIN_WINDOW_MS);
    prune(loginIdAttempts, LOGIN_WINDOW_MS);
    prune(loginCountryHits, 60 * 1000);
    prune(verifyAttempts, LOGIN_WINDOW_MS);
    prune(expensiveApiHits, 5 * 60 * 1000);
    return removed;
}
function _maiPruneExpiredSessions() {
    let removed = 0;
    try {
        const now = Date.now();
        for (const [token, s] of sessions) {
            if (!s || !s.expires || s.expires < now) {
                sessions.delete(token);
                removed++;
                if (removed >= 5000) break;
            }
        }
        if (removed) saveSessions();
    } catch (e) {}
    return removed;
}
function _maiPruneExpiredBypassTokens() {
    let removed = 0;
    try {
        const now = Date.now();
        for (const [token, entry] of maintenanceBypassTokens) {
            if (!entry || !entry.expires || entry.expires < now) {
                maintenanceBypassTokens.delete(token);
                removed++;
                if (removed >= 1000) break;
            }
        }
    } catch (e) {}
    return removed;
}
function _maiSpeedPlan(state) {
    const speed = _maiGetSpeedState(state);
    const now = Date.now();
    const plan = { at: now, actions: [], counts: {} };
    let expiredSessions = 0;
    try { for (const [, s] of sessions) if (!s || !s.expires || s.expires < now) expiredSessions++; } catch (e) {}
    plan.counts.expiredSessions = expiredSessions;
    if (expiredSessions) plan.actions.push({ id: 'prune_expired_sessions', count: expiredSessions });
    let expiredBypass = 0;
    try { for (const [, e] of maintenanceBypassTokens) if (!e || !e.expires || e.expires < now) expiredBypass++; } catch (e) {}
    plan.counts.expiredBypassTokens = expiredBypass;
    if (expiredBypass) plan.actions.push({ id: 'prune_expired_bypass_tokens', count: expiredBypass });
    const expiredRateLimits = _maiCountExpiredRateEntries();
    plan.counts.expiredRateLimitEntries = expiredRateLimits;
    if (expiredRateLimits) plan.actions.push({ id: 'prune_expired_rate_limits', count: expiredRateLimits });
    const historyLen = Array.isArray(state.history) ? state.history.length : 0;
    plan.counts.aiHistory = historyLen;
    if (historyLen > MAI_SPEED_AI_HISTORY_CAP) plan.actions.push({ id: 'compact_ai_history', count: historyLen - MAI_SPEED_AI_HISTORY_CAP });
    const repairs = Array.isArray(state.pendingRepairs) ? state.pendingRepairs : [];
    const doneRepairs = repairs.filter(p => p && p.status !== 'pending').length;
    plan.counts.completedRepairs = doneRepairs;
    if (doneRepairs > MAI_SPEED_REPAIR_DONE_CAP) plan.actions.push({ id: 'compact_ai_repairs', count: doneRepairs - MAI_SPEED_REPAIR_DONE_CAP });
    const speedHistory = Array.isArray(speed.history) ? speed.history.length : 0;
    plan.counts.speedHistory = speedHistory;
    if (speedHistory > MAI_SPEED_HISTORY_CAP) plan.actions.push({ id: 'compact_speed_history', count: speedHistory - MAI_SPEED_HISTORY_CAP });
    const warmNeeded = _maiStaticWarmNeeded();
    plan.counts.staticAssetsNeedWarm = warmNeeded;
    if (warmNeeded) plan.actions.push({ id: 'warm_critical_assets', count: 1 });
    return plan;
}
async function _maiApplySpeedPlan(plan, state, opts) {
    const speed = _maiGetSpeedState(state);
    const snapshot = { aiHistory: null, pendingRepairs: null, speedHistory: null };
    if ((plan.actions || []).some(a => a.id === 'compact_ai_history')) {
        try { snapshot.aiHistory = JSON.parse(JSON.stringify(state.history || [])); } catch (e) {}
    }
    if ((plan.actions || []).some(a => a.id === 'compact_ai_repairs')) {
        try { snapshot.pendingRepairs = JSON.parse(JSON.stringify(state.pendingRepairs || [])); } catch (e) {}
    }
    if ((plan.actions || []).some(a => a.id === 'compact_speed_history')) {
        try { snapshot.speedHistory = JSON.parse(JSON.stringify(speed.history || [])); } catch (e) {}
    }
    const applied = [];
    const skipped = [];
    for (const action of (plan.actions || [])) {
        const def = MAI_SPEED_ACTION_DEFS[action.id];
        if (!def) { skipped.push({ id: action.id, reason: 'unknown action' }); continue; }
        if (opts.auto && !def.auto) { skipped.push({ id: action.id, reason: 'manual only' }); continue; }
        try {
            let changed = 0;
            const details = {};
            if (action.id === 'prune_expired_sessions') changed = _maiPruneExpiredSessions();
            else if (action.id === 'prune_expired_bypass_tokens') changed = _maiPruneExpiredBypassTokens();
            else if (action.id === 'prune_expired_rate_limits') changed = _maiPruneExpiredRateEntries();
            else if (action.id === 'compact_ai_history') {
                const before = Array.isArray(state.history) ? state.history.length : 0;
                state.history = (state.history || []).slice(-MAI_SPEED_AI_HISTORY_CAP);
                changed = Math.max(0, before - state.history.length);
            } else if (action.id === 'compact_ai_repairs') {
                const list = Array.isArray(state.pendingRepairs) ? state.pendingRepairs : [];
                const pending = list.filter(p => p && p.status === 'pending');
                const done = list.filter(p => !p || p.status !== 'pending').slice(-MAI_SPEED_REPAIR_DONE_CAP);
                const before = list.length;
                state.pendingRepairs = pending.concat(done);
                changed = Math.max(0, before - state.pendingRepairs.length);
            } else if (action.id === 'compact_speed_history') {
                const before = speed.history.length;
                speed.history = speed.history.slice(-MAI_SPEED_HISTORY_CAP);
                changed = Math.max(0, before - speed.history.length);
            } else if (action.id === 'warm_critical_assets') {
                const warm = await _maiWarmCriticalAssets();
                Object.assign(details, warm);
                changed = warm.compressed + warm.cached + warm.brandingImages;
            }
            applied.push({ id: action.id, label: def.label, changed, reversible: !!def.reversible, details });
        } catch (e) {
            skipped.push({ id: action.id, reason: String(e && e.message || e) });
        }
    }
    const rollback = {
        id: 'MASR-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        createdAt: _maiIso(),
        trigger: opts.trigger || 'manual',
        mode: opts.auto ? 'auto' : 'manual',
        actions: applied.map(a => ({ id: a.id, label: a.label, changed: a.changed, reversible: a.reversible })),
        reversibleActions: applied.filter(a => a.reversible).map(a => a.id),
        irreversibleActions: applied.filter(a => !a.reversible).map(a => a.id),
        snapshot
    };
    return { applied, skipped, rollback };
}
function _maiMergeByKey(current, saved, keyFn, cap) {
    const map = new Map();
    (saved || []).forEach(x => { try { map.set(keyFn(x), x); } catch (e) {} });
    (current || []).forEach(x => { try { map.set(keyFn(x), x); } catch (e) {} });
    const out = Array.from(map.values());
    out.sort((a, b) => {
        const ta = Date.parse(a && (a.at || a.createdAt || a.updatedAt) || '') || 0;
        const tb = Date.parse(b && (b.at || b.createdAt || b.updatedAt) || '') || 0;
        return ta - tb;
    });
    return cap ? out.slice(-cap) : out;
}
function _maiSpeedScore(perf) {
    const el = (perf && perf.eventLoop) || {};
    const db = (perf && perf.db) || {};
    let score = 100;
    score -= Math.min(30, Math.max(0, Math.round((_maiNum(el.maxMs) - 100) / 10)));
    score -= Math.min(25, Math.max(0, Math.round(_maiNum(perf && perf.slowRate))));
    score -= Math.min(20, Math.max(0, Math.round((_maiNum(db.maxFlushMs) - 500) / 50)));
    if (_maiNum(perf && perf.requests) < 5) score = Math.min(score, 85);
    return Math.max(0, Math.min(100, Math.round(score)));
}
function _maiCompactPerf(perf) {
    if (!perf) return null;
    return Object.assign({}, perf, { recent: (perf.recent || []).slice(-20) });
}
async function runMaintenanceSpeedCycle(opts) {
    opts = opts || {};
    if (_maiSpeedRunning) return { ok: false, skipped: true, reason: 'already_running' };
    if (_maiRunning) return { ok: false, skipped: true, reason: 'maintenance_cycle_running' };
    const trigger = opts.trigger || 'manual';
    const auto = !!opts.auto;
    const maint = getMaintenanceSetting();
    const lowLoad = _maiLowLoadStatus();
    if (auto) {
        if (!_maiSpeedAutoEnabled()) return { ok: false, skipped: true, reason: 'auto_disabled', lowLoad };
        // Every automatic run — whether prompted by the scheduled window or
        // the idle watcher — must pass the live low-load gate. A busy site or
        // an active exam never gets background compression/cache work.
        if (!lowLoad.lowLoad) return { ok: false, skipped: true, reason: 'not_low_load', lowLoad };
        const inWindow = _maiIsInScheduledWindow(maint);
        const windowKey = inWindow ? _maiWindowKey(maint) : '';
        const key = windowKey
            ? ('window:' + windowKey)
            : ('low:' + Math.floor(Date.now() / Math.max(60000, MAI_LOW_LOAD_COOLDOWN_MS)));
        if (key === _maiLastAutoSpeedWindowKey) return { ok: false, skipped: true, reason: 'already_ran_this_window', lowLoad };
        _maiLastAutoSpeedWindowKey = key;
    }
    _maiSpeedRunning = true;
    const started = _maiNow();
    try {
        const state = _maiGetState();
        const speed = _maiGetSpeedState(state);
        const before = _perfSnapshot();
        const plan = _maiSpeedPlan(state);
        const apply = opts.apply === true;
        const result = apply ? await _maiApplySpeedPlan(plan, state, { auto, trigger }) : { applied: [], skipped: [], rollback: null };
        const after = _perfSnapshot();
        const findings = [];
        const recommendations = [];
        const el = before.eventLoop || {};
        const db = before.db || {};
        const slowRoutes = (before.routes || []).filter(r => _maiNum(r.maxMs) >= 1000).slice(0, 8);
        if (_maiNum(el.maxMs) >= 1000) {
            _maiPushFinding(findings, 'high', 'speed', 'Event loop delay exceeded 1 second.', { eventLoop: el });
            recommendations.push('Speed: event-loop delay is severe. Review synchronous database/file work and background jobs before the next peak period.');
        } else if (_maiNum(el.maxMs) >= 250) {
            _maiPushFinding(findings, 'warn', 'speed', 'Event loop delay is elevated.', { eventLoop: el });
            recommendations.push('Speed: event-loop delay is elevated. Monitor slow routes and database flush times.');
        }
        if (_maiNum(before.slowRate) >= 5) {
            _maiPushFinding(findings, 'warn', 'speed', 'A high percentage of sampled requests are slow.', { slowRate: before.slowRate, requests: before.requests });
            recommendations.push('Speed: several requests exceeded 1 second. Review the slowest routes below; this is a server-side/API issue, not asset download speed.');
        }
        if (slowRoutes.length) {
            _maiPushFinding(findings, 'warn', 'speed', 'Slow API routes detected.', { routes: slowRoutes });
            recommendations.push('Speed: inspect the slowest routes in this report. Optimise the highest-impact route first; do not run a load test during peak hours.');
        }
        if (_maiNum(db.maxFlushMs) >= 1000) {
            _maiPushFinding(findings, 'warn', 'speed', 'Database flush took more than 1 second.', { db });
            recommendations.push('Speed: database flush time is high. Check which stores changed and whether a large store is being rewritten too often.');
        }
        if (plan.actions.length && !apply) {
            recommendations.push('Speed: safe housekeeping is available (' + plan.actions.map(a => a.id).join(', ') + '). Use Speed Up Now to apply it.');
        }
        if (apply) {
            const changed = result.applied.reduce((n, a) => n + _maiNum(a.changed), 0);
            recommendations.push('Speed-up applied ' + result.applied.length + ' safe action(s), changing ' + changed + ' transient item(s). No business records or code were modified.');
        }
        if (!plan.actions.length && !apply) recommendations.push('Speed: no safe housekeeping action is currently needed. Use the route timings above to target code-level improvements.');
        const report = {
            id: 'MAS-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
            createdAt: _maiIso(),
            trigger,
            mode: auto ? 'auto' : 'manual',
            applied: apply,
            lowLoad,
            durationMs: _maiNow() - started,
            status: 'completed',
            speedScore: _maiSpeedScore(before),
            before: _maiCompactPerf(before),
            after: _maiCompactPerf(after),
            plan: plan.actions,
            appliedActions: result.applied,
            skippedActions: result.skipped,
            findings,
            recommendations,
            rollback: result.rollback ? {
                id: result.rollback.id,
                reversibleActions: result.rollback.reversibleActions,
                irreversibleActions: result.rollback.irreversibleActions
            } : null
        };
        state.updatedAt = report.createdAt;
        speed.cycles = _maiNum(speed.cycles) + 1;
        speed.lastRunAt = report.createdAt;
        speed.lastTrigger = trigger;
        speed.lastStatus = 'completed';
        speed.lastScore = report.speedScore;
        speed.lastLowLoad = lowLoad;
        speed.lastReport = report;
        if (result.rollback) speed.lastRollback = result.rollback;
        speed.history.push({
            at: report.createdAt,
            trigger,
            mode: report.mode,
            score: report.speedScore,
            applied: result.applied.length,
            changed: result.applied.reduce((n, a) => n + _maiNum(a.changed), 0)
        });
        if (speed.history.length > MAI_SPEED_HISTORY_CAP) speed.history = speed.history.slice(-MAI_SPEED_HISTORY_CAP);
        try { if (typeof saveDB === 'function') saveDB(); } catch (e) {}
        try { if (typeof auditLog === 'function') auditLog('maintenance-ai-speed-run', 'maintenance', { id: report.id, trigger, mode: report.mode, score: report.speedScore, applied: result.applied.length, actions: result.applied.map(a => a.id), lowLoad: !!lowLoad.lowLoad }, opts.user || 'system'); } catch (e) {}
        return { ok: true, report };
    } catch (e) {
        const err = { ok: false, error: String(e && e.message || e) };
        try {
            const state = _maiGetState();
            const speed = _maiGetSpeedState(state);
            speed.lastRunAt = _maiIso();
            speed.lastTrigger = trigger;
            speed.lastStatus = 'error';
            speed.lastError = err.error;
            try { if (typeof saveDB === 'function') saveDB(); } catch (e2) {}
        } catch (e2) {}
        return err;
    } finally {
        _maiSpeedRunning = false;
    }
}
function revertMaintenanceSpeedUp(user) {
    try {
        const state = _maiGetState();
        const speed = _maiGetSpeedState(state);
        const rb = speed.lastRollback;
        if (!rb || typeof rb !== 'object') return { ok: false, error: 'No speed-up run is available to revert' };
        const snap = rb.snapshot || {};
        const restored = [];
        const skipped = [];
        if (snap.aiHistory) {
            state.history = _maiMergeByKey(state.history, snap.aiHistory, x => String((x && (x.at || x.trigger || '')) + '|' + JSON.stringify(x || {})), 60);
            restored.push('compact_ai_history');
        }
        if (snap.pendingRepairs) {
            state.pendingRepairs = _maiMergeByKey(state.pendingRepairs, snap.pendingRepairs, x => String(x && x.id || (x && x.type) || ''), 80);
            restored.push('compact_ai_repairs');
        }
        if (snap.speedHistory) {
            speed.history = _maiMergeByKey(speed.history, snap.speedHistory, x => String(x && (x.at || '') + '|' + (x && x.action || x && x.trigger || '')), MAI_SPEED_HISTORY_CAP);
            restored.push('compact_speed_history');
        }
        for (const a of (rb.actions || [])) {
            if (!a.reversible) skipped.push({ id: a.id, label: a.label, reason: 'expired/transient data cannot be restored' });
        }
        speed.lastStatus = 'reverted';
        speed.lastRevertedAt = _maiIso();
        speed.lastRevertResult = { restored, skipped };
        speed.lastRollback = null;
        state.updatedAt = speed.lastRevertedAt;
        speed.history.push({ at: speed.lastRevertedAt, action: 'revert', restored: restored.length, skipped: skipped.length });
        if (speed.history.length > MAI_SPEED_HISTORY_CAP) speed.history = speed.history.slice(-MAI_SPEED_HISTORY_CAP);
        try { if (typeof saveDB === 'function') saveDB(); } catch (e) {}
        try { if (typeof auditLog === 'function') auditLog('maintenance-ai-speed-revert', 'maintenance', { runId: rb.id, restored, skipped: skipped.map(x => x.id), by: user || 'system' }, user || 'system'); } catch (e) {}
        return { ok: true, restored, skipped, runId: rb.id };
    } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
    }
}


function _maiProposalId() { return 'MAIR-' + Date.now() + '-' + Math.random().toString(36).slice(2,7); }
function _maiLearnRepair(state, type, outcome) {
    state.repairLearning = state.repairLearning && typeof state.repairLearning === 'object' ? state.repairLearning : {};
    const k = String(type||'unknown');
    const cur = state.repairLearning[k] || { applied:0, failed:0, rejected:0, lastAt:null };
    if (outcome === 'applied') cur.applied = (cur.applied||0)+1;
    else if (outcome === 'failed') cur.failed = (cur.failed||0)+1;
    else if (outcome === 'rejected') cur.rejected = (cur.rejected||0)+1;
    cur.lastAt = _maiIso();
    state.repairLearning[k] = cur;
}
function _maiQueueRepairs(state, proposals, cycleId) {
    state.pendingRepairs = Array.isArray(state.pendingRepairs) ? state.pendingRepairs : [];
    // dedupe by type+signature for pending items
    const sig = (p)=> [p.type,p.area,JSON.stringify(p.action&&p.action.filter||p.action&&p.action.ids||'')].join('|').slice(0,300);
    const existing = new Set(state.pendingRepairs.filter(p=>p && p.status==='pending').map(sig));
    (proposals||[]).forEach(p => {
        if (!p || existing.has(sig(p))) return;
        state.pendingRepairs.push(Object.assign({ id:_maiProposalId(), createdAt:_maiIso(), cycleId, status:'pending', requiresApproval:true }, p));
        existing.add(sig(p));
    });
    // keep pending manageable + retain recent applied/rejected history
    const pending = state.pendingRepairs.filter(p=>p && p.status==='pending').slice(-30);
    const done = state.pendingRepairs.filter(p=>p && p.status!=='pending').slice(-40);
    state.pendingRepairs = pending.concat(done);
}
function _maiFindRecordsByIds(store, ids) {
    const set = new Set((ids||[]).map(x=>String(x)));
    const arr = Array.isArray(db[store]) ? db[store] : [];
    return arr.filter(r => r && (set.has(String(r.id)) || set.has(String(r.key))));
}
function _maiApplyRepair(proposal, user) {
    if (!proposal || proposal.status !== 'pending') return { ok:false, error:'Repair is not pending' };
    const action = proposal.action || {};
    const result = { ok:true, changed:0, details:{} };
    const _arr = (k)=> Array.isArray(db[k]) ? db[k] : [];
    const sid = (v)=> (v==null||v==='')?'':String(v);
    const studentKeySet = (()=>{ const set=new Set(); _arr('students').forEach(s=>{[s&&s.id,s&&s.admissionNumber,s&&s.phone,s&&s.email,s&&s.username].filter(Boolean).forEach(v=>set.add(sid(v)));}); return set; })();
    const studentExists = (ref)=>{ const k=sid(ref); return !!k && studentKeySet.has(k); };

    if (action.type === 'remove_dangling_student_refs') {
        const stores = Array.isArray(action.stores) ? action.stores : [];
        stores.forEach(store => {
            if (!Array.isArray(db[store])) return;
            const before = db[store].length;
            db[store] = db[store].filter(r => !r || studentExists(r.studentId));
            const removed = Math.max(0, before - db[store].length);
            if (removed) { result.changed += removed; result.details[store]=removed; }
        });
    } else if (action.type === 'relink_unlinked_student_users') {
        const links = Array.isArray(action.links) ? action.links : [];
        const usersArr = Array.isArray(db.users) ? db.users : [];
        const studentsArr = Array.isArray(db.students) ? db.students : [];
        const byUserId = new Map(usersArr.filter(u=>u).map(u=>[String(u.id||u.username), u]));
        const byUsername = new Map(usersArr.filter(u=>u&&u.username).map(u=>[String(u.username).toLowerCase(), u]));
        const byStudentId = new Map(studentsArr.filter(s=>s).map(s=>[String(s.id), s]));
        for (const link of links) {
            const u = (link.userId && byUserId.get(String(link.userId))) || (link.username && byUsername.get(String(link.username).toLowerCase()));
            const st = byStudentId.get(String(link.matchedStudentId||''));
            if (!u || !st) continue;
            // Re-verify: only link if user is a student and target student still exists
            if (String(u.role||'').toLowerCase() !== 'student') continue;
            let changed = false;
            const canonicalId = String(st.id);
            if (String(u.studentId || '') !== canonicalId) { u.studentId = canonicalId; changed = true; }
            if (u.user && typeof u.user === 'object' && String(u.user.studentId || '') !== canonicalId) { u.user.studentId = canonicalId; changed = true; }
            if (!u.admissionNumber && st.admissionNumber) { u.admissionNumber = String(st.admissionNumber); changed = true; }
            if (changed) result.changed++;
        }
        result.details.linkedUsers = result.changed;
    } else if (action.type === 'remove_records_by_ids') {
        const store = action.store;
        if (!Array.isArray(db[store])) return { ok:false, error:'Unknown store' };
        const ids = new Set((action.ids||[]).map(String));
        const before = db[store].length;
        db[store] = db[store].filter(r => !(r && ids.has(String(r.id||r.key))));
        result.changed = Math.max(0, before - db[store].length);
        result.details[store] = result.changed;
    } else {
        return { ok:false, error:'Unsupported repair action' };
    }

    if (result.changed > 0) { try { if (typeof saveDB==='function') saveDB(); } catch(e){} }
    proposal.status = 'applied';
    proposal.approvedBy = user && user.username ? user.username : 'admin';
    proposal.appliedAt = _maiIso();
    proposal.result = result;
    try { if (typeof auditLog==='function') auditLog('maintenance-ai-repair-applied', 'maintenance', { id:proposal.id, type:proposal.type, changed:result.changed, details:result.details, by:proposal.approvedBy }, proposal.approvedBy); } catch(e){}
    return result;
}

async function runMaintenanceAICycle(opts) {
    opts = opts || {};
    if (_maiRunning) return { ok:false, skipped:true, reason:'already_running' };
    _maiRunning = true;
    const started = _maiNow();
    const trigger = opts.trigger || 'manual';
    const findings = [];
    const recommendations = [];
    const metrics = {};
    const cleaned = {};
    let riskScore = 0;
    try {
        _maiEnsureStores();
        const state = _maiGetState();
        const baselines = state.baselines || {};

        // --- Memory/runtime health + safe corrective actions ---
        try {
            const mu = process.memoryUsage();
            metrics.memory = { rss: mu.rss, heapUsed: mu.heapUsed, heapTotal: mu.heapTotal, external: mu.external||0 };
            metrics.uptimeSec = Math.round(process.uptime());
            const heapRatio = mu.heapTotal ? (mu.heapUsed / mu.heapTotal) : 0;
            // Safe in-app memory relief: drop retained expired/transient data references
            const memActions = [];
            try { if (typeof maintenanceBypassTokens !== 'undefined' && maintenanceBypassTokens && maintenanceBypassTokens.clear && maintenanceBypassTokens.size > 500) { /* keep only by not bulk-clearing valid ones; handled in garbage pass */ } } catch(e){}
            // Attempt V8 GC only if Node was started with --expose-gc (safe no-op otherwise)
            if ((heapRatio > 0.88 || (_maiDelta(baselines,'heapUsed', mu.heapUsed) || 0) > 0.35) && typeof global.gc === 'function') {
                try { global.gc(); memActions.push('requested V8 garbage collection (global.gc available)'); } catch(e){}
            }
            if ((heapRatio > 0.88 || (_maiDelta(baselines,'heapUsed', mu.heapUsed) || 0) > 0.35)) {
                // Trim AI state history to keep learning compact (already bounded)
                try { const st0 = _maiGetState(); if (st0 && Array.isArray(st0.history) && st0.history.length > 40) { st0.history = st0.history.slice(-40); memActions.push('compacted AI history'); } } catch(e){}
            }
            const mu2 = (heapRatio > 0.88 || memActions.length) ? process.memoryUsage() : mu;
            metrics.memoryAfter = (mu2 !== mu) ? { rss: mu2.rss, heapUsed: mu2.heapUsed, heapTotal: mu2.heapTotal } : undefined;
            if (memActions.length) cleaned.memoryActions = memActions;
            if (heapRatio > 0.92) {
                riskScore += 15; _maiPushFinding(findings,'warn','memory','Heap usage is high.',{heapUsed:mu.heapUsed,heapTotal:mu.heapTotal,heapRatio,actions:memActions});
                recommendations.push('Memory: heap usage is high. The AI applied safe in-app relief (expired cleanup, optional GC if enabled, compacting AI state). V8 heap cannot be fully forced down from app code; if the trend persists, schedule a restart/maintenance window sooner, review memory growth/leaks, and consider running Node with --expose-gc only in controlled environments.');
            } else if ((_maiDelta(baselines,'heapUsed', mu.heapUsed) || 0) > 0.35) {
                riskScore += 8; _maiPushFinding(findings,'info','memory','Heap usage increased versus baseline.',{delta:_maiDelta(baselines,'heapUsed', mu.heapUsed),actions:memActions});
                recommendations.push('Memory: heap used is above learned baseline. Safe cleanup/compaction was applied; monitor trend and run maintenance sooner if it keeps rising.');
            }
            _maiRollBaseline(baselines,'heapUsed', mu.heapUsed);
            _maiRollBaseline(baselines,'rss', mu.rss);
        } catch(e) { _maiPushFinding(findings,'info','memory','Memory check unavailable.',{error:String(e&&e.message||e)}); }
        await _maiYield(); if (!_maiBudget(started)) { _maiPushFinding(findings,'warn','engine','Time budget reached; partial report generated.',{}); }

        // --- Safe garbage cleanup (expired sessions/tokens) ---
        try {
            const now = _maiNow();
            let sessPruned = 0;
            try {
                for (const [token, s] of sessions) { if (!s || !s.expires || s.expires < now) { sessions.delete(token); sessPruned++; if (sessPruned >= 2000) break; } }
                if (sessPruned) { try { saveSessions(); } catch(e){} }
            } catch(e){}
            let bypassPruned = 0;
            try {
                if (typeof maintenanceBypassTokens !== 'undefined' && maintenanceBypassTokens && typeof maintenanceBypassTokens.forEach === 'function') {
                    for (const [token, entry] of maintenanceBypassTokens) { if (!entry || !entry.expires || entry.expires < now) { maintenanceBypassTokens.delete(token); bypassPruned++; if (bypassPruned >= 1000) break; } }
                }
            } catch(e){}
            cleaned.expiredSessions = sessPruned;
            cleaned.expiredMaintenanceBypassTokens = bypassPruned;
            metrics.sessionsActive = (typeof sessions !== 'undefined' && sessions && sessions.size) ? sessions.size : 0;
            if (sessPruned || bypassPruned) recommendations.push(`Garbage cleanup: removed ${sessPruned} expired session(s) and ${bypassPruned} expired maintenance bypass token(s).`);
        } catch(e) { _maiPushFinding(findings,'info','garbage','Garbage cleanup check failed safely.',{error:String(e&&e.message||e)}); }
        await _maiYield();

        // --- Intrusion/security signals (best-effort from available data) ---
        try {
            const audit = Array.isArray(db.audit) ? db.audit : [];
            const recent = audit.slice(-Math.min(audit.length, MAI_SCAN_CAP));
            let secEvents = 0, loginFails = 0, tamper = 0, adminActions = 0;
            const samples = [];
            for (let i=recent.length-1; i>=0 && i>=recent.length-1000; i--) {
                const a = recent[i]; if (!a) continue;
                const action = String(a.action||a.type||'').toLowerCase();
                const entity = String(a.entity||a.store||'').toLowerCase();
                if (entity === 'security' || /tamper|intrus|forbid|blocked|unauthor/.test(action)) { secEvents++; if (samples.length<5) samples.push({action:a.action,entity:a.entity,at:a.at||a.timestamp}); }
                if (/tamper/.test(action)) tamper++;
                if (/login.*fail|failed.*login|invalid.*password|auth.*fail/.test(action)) loginFails++;
                if (entity === 'security' || /cleanup-confirmed|admin|permission/.test(action)) adminActions++;
            }
            metrics.security = { auditScanned: recent.length, securityEventsRecent: secEvents, loginFailSignals: loginFails, tamperSignals: tamper };
            if (tamper > 0) { riskScore += 30; _maiPushFinding(findings,'high','intrusion','File tamper/security events detected in audit history.',{count:tamper,samples}); recommendations.push('Security: investigate tamper/security audit events immediately and verify system integrity/backups.'); }
            else if (secEvents > 10) { riskScore += 12; _maiPushFinding(findings,'warn','intrusion','Elevated security-related audit activity detected.',{count:secEvents,samples}); recommendations.push('Security: review recent security/audit events for suspicious patterns.'); }
            const users = Array.isArray(db.users) ? db.users : [];
            const admins = users.filter(u => u && (u.role === 'admin' || u.role === 'owner' || u.isOwner === true));
            const defaultish = users.filter(u=>u && u.mustChangePassword===true);
            metrics.accounts = Object.assign(metrics.accounts||{}, { users: users.length, admins: admins.length, mustChangePassword: defaultish.length });
            if (admins.length > 5) { _maiPushFinding(findings,'info','security','High number of admin accounts.',{admins:admins.length}); recommendations.push('Security: review admin accounts and keep least privilege.'); }
            if (defaultish.length > 0) { riskScore += 4; _maiPushFinding(findings,'info','security','Accounts still require password change.',{count:defaultish.length}); recommendations.push('Security: ensure flagged accounts complete password changes.'); }
            _maiRollBaseline(baselines,'securityEvents', secEvents);
        } catch(e) { _maiPushFinding(findings,'info','security','Security check failed safely.',{error:String(e&&e.message||e)}); }
        await _maiYield(); if (!_maiBudget(started)) { _maiPushFinding(findings,'warn','engine','Time budget reached; partial report generated.',{}); }

        // --- Account/linkage integrity (specific + safe auto-correction on scheduled maintenance) ---
        try {
            const _arr = (k) => Array.isArray(db[k]) ? db[k] : [];
            const users = _arr('users');
            const students = _arr('students');
            const courses = _arr('courses');
            const exams = _arr('exams');
            const sid = (v) => (v == null || v === '') ? '' : String(v);
            const studentKeySet = new Set();
            students.forEach(s=>{ [s&&s.id,s&&s.admissionNumber,s&&s.phone,s&&s.email,s&&s.username].filter(Boolean).forEach(v=>studentKeySet.add(sid(v))); });
            const courseIdSet = new Set(courses.map(c=>sid(c&&c.id)).filter(Boolean));
            const examIdSet = new Set(exams.map(e=>sid(e&&e.id)).filter(Boolean));
            const studentExists = (ref) => { const k=sid(ref); return !!k && studentKeySet.has(k); };
            const courseExists = (ref) => { const k=sid(ref); return !k || courseIdSet.has(k); }; // empty course ref not treated as missing
            const examExists = (ref) => { const k=sid(ref); return !k || examIdSet.has(k); };

            // Unlinked student users (specific)
            const unlinkedUsers = [];
            users.filter(u=>u && String(u.role||'').toLowerCase()==='student').forEach(u=>{
                const candidates=[u.studentId,u.username,u.admissionNumber,u.phone,u.email].filter(Boolean).map(sid);
                if (candidates.length && !candidates.some(c=>studentKeySet.has(c))) {
                    unlinkedUsers.push({ username: sid(u.username).slice(0,80), userId: sid(u.id).slice(0,80), tried: candidates.slice(0,4) });
                }
            });

            // Detailed orphan detection (full arrays; safe)
            const scanStore = (store, predicate, mapper, cap) => {
                const arr = _arr(store); const samples=[]; let total=0;
                for (let i=0;i<arr.length;i++) { const r=arr[i]; if (!r) continue; if (predicate(r)) { total++; if (samples.length < (cap||MAI_SAMPLE_CAP)) samples.push(mapper(r)); } }
                return { total, samples };
            };

            const enrollMissingStudent = scanStore('enrollments', e => !studentExists(e.studentId), e => ({ id:sid(e.id), studentId:sid(e.studentId), courseId:sid(e.courseId), status:sid(e.status) }), 12);
            const enrollMissingCourse  = scanStore('enrollments', e => studentExists(e.studentId) && sid(e.courseId) && !courseIdSet.has(sid(e.courseId)), e => ({ id:sid(e.id), studentId:sid(e.studentId), courseId:sid(e.courseId), status:sid(e.status) }), 12);
            const gradesMissingStudent  = scanStore('grades', g => !studentExists(g.studentId), g => ({ id:sid(g.id), studentId:sid(g.studentId), courseId:sid(g.courseId), examId:sid(g.examId) }), 12);
            const gradesMissingCourse   = scanStore('grades', g => studentExists(g.studentId) && sid(g.courseId) && !courseIdSet.has(sid(g.courseId)), g => ({ id:sid(g.id), studentId:sid(g.studentId), courseId:sid(g.courseId), examId:sid(g.examId) }), 12);
            const subsMissingStudent    = scanStore('submissions', s => !studentExists(s.studentId), s => ({ id:sid(s.id), studentId:sid(s.studentId), examId:sid(s.examId), quizId:sid(s.quizId) }), 12);
            const subsMissingExam       = scanStore('submissions', s => studentExists(s.studentId) && sid(s.examId) && !examIdSet.has(sid(s.examId)), s => ({ id:sid(s.id), studentId:sid(s.studentId), examId:sid(s.examId) }), 12);
            const regsMissingStudent    = scanStore('examRegistrations', r => !studentExists(r.studentId), r => ({ id:sid(r.id), studentId:sid(r.studentId), examId:sid(r.examId) }), 12);
            const regsMissingExam       = scanStore('examRegistrations', r => studentExists(r.studentId) && sid(r.examId) && !examIdSet.has(sid(r.examId)), r => ({ id:sid(r.id), studentId:sid(r.studentId), examId:sid(r.examId) }), 12);

            const details = {
                unlinkedStudentUsers: { total: unlinkedUsers.length, samples: unlinkedUsers.slice(0,12), meaning: 'Student login/account could not be matched to a student record by studentId/username/admission/phone/email.' },
                enrollmentsMissingStudent: { total: enrollMissingStudent.total, samples: enrollMissingStudent.samples, meaning: 'Enrollment references a student record that does not exist (dangling).' },
                enrollmentsMissingCourse:  { total: enrollMissingCourse.total, samples: enrollMissingCourse.samples, meaning: 'Enrollment references a course that does not exist (course deleted/unavailable); student still exists.' },
                gradesMissingStudent:      { total: gradesMissingStudent.total, samples: gradesMissingStudent.samples, meaning: 'Grade references a missing student (dangling).' },
                gradesMissingCourse:       { total: gradesMissingCourse.total, samples: gradesMissingCourse.samples, meaning: 'Grade references a missing course (historical risk; not auto-deleted).' },
                submissionsMissingStudent: { total: subsMissingStudent.total, samples: subsMissingStudent.samples, meaning: 'Submission references a missing student (dangling).' },
                submissionsMissingExam:    { total: subsMissingExam.total, samples: subsMissingExam.samples, meaning: 'Submission references a missing/deleted exam (historical; preserved by design, not auto-deleted).' },
                examRegistrationsMissingStudent: { total: regsMissingStudent.total, samples: regsMissingStudent.samples, meaning: 'Exam registration references a missing student (dangling).' },
                examRegistrationsMissingExam:    { total: regsMissingExam.total, samples: regsMissingExam.samples, meaning: 'Exam registration references a missing/deleted exam (historical; preserved by design, not auto-deleted).' },
            };
            metrics.linkages = {
                scanned: { users:users.length, students:students.length, courses:courses.length, exams:exams.length, enrollments:_arr('enrollments').length, grades:_arr('grades').length, submissions:_arr('submissions').length, examRegistrations:_arr('examRegistrations').length },
                totals: Object.fromEntries(Object.entries(details).map(([k,v])=>[k,v.total])),
                details
            };

            const danglingTotal = enrollMissingStudent.total + gradesMissingStudent.total + subsMissingStudent.total + regsMissingStudent.total;
            const historicalMissingRefs = enrollMissingCourse.total + gradesMissingCourse.total + subsMissingExam.total + regsMissingExam.total;
            const issueTotal = unlinkedUsers.length + danglingTotal + historicalMissingRefs;

            // Safe auto-correction ONLY during scheduled maintenance (conservative): remove records whose owning student is missing.
            // Never delete historical records for missing/deleted exams or courses when a student still exists.
            const canAutoFix = (trigger === 'scheduled');
            let fixed = 0;
            const fixSummary = {};
            if (canAutoFix && danglingTotal > 0 && _maiBudget(started)) {
                const before = { enrollments:_arr('enrollments').length, grades:_arr('grades').length, submissions:_arr('submissions').length, examRegistrations:_arr('examRegistrations').length };
                if (enrollMissingStudent.total) db.enrollments = _arr('enrollments').filter(e => !e || studentExists(e.studentId));
                if (gradesMissingStudent.total)  db.grades      = _arr('grades').filter(g => !g || studentExists(g.studentId));
                if (subsMissingStudent.total)    db.submissions = _arr('submissions').filter(s => !s || studentExists(s.studentId));
                if (regsMissingStudent.total)    db.examRegistrations = _arr('examRegistrations').filter(r => !r || studentExists(r.studentId));
                Object.entries(before).forEach(([k,v])=>{ const diff = Math.max(0, v - _arr(k).length); if (diff) { fixSummary[k]=diff; fixed += diff; } });
                if (fixed) {
                    cleaned.orphanLinkageRecordsRemoved = fixed;
                    cleaned.orphanLinkageFixSummary = fixSummary;
                    try { if (typeof saveDB === 'function') saveDB(); } catch(e){}
                    try { if (typeof auditLog === 'function') auditLog('maintenance-ai-linkage-fix', 'maintenance', { fixed, fixSummary, trigger }, opts.user || 'system'); } catch(e){}
                    recommendations.push(`Auto-corrected ${fixed} dangling linkage record(s) during scheduled maintenance (removed records whose student no longer exists): ${Object.entries(fixSummary).map(([k,v])=>`${k}: ${v}`).join(', ')}. Historical exam/course references were preserved.`);
                }
            }

            if (issueTotal) {
                riskScore += Math.min(25, unlinkedUsers.length*2 + Math.min(enrollMissingStudent.total + gradesMissingStudent.total + subsMissingStudent.total + regsMissingStudent.total, 20) + Math.min(historicalMissingRefs, 8));
                _maiPushFinding(findings, (danglingTotal>20 || unlinkedUsers.length>10)?'warn':'info', 'linkages', 'Specific account/data linkage issues detected.', details);
                if (unlinkedUsers.length) recommendations.push(`Linkages: ${unlinkedUsers.length} student account(s) could not be matched to student records. Review account usernames/admission numbers or run Repair Records; do not auto-delete accounts.`);
                if (enrollMissingCourse.total || gradesMissingCourse.total) recommendations.push(`Linkages: ${enrollMissingCourse.total} enrollment(s) and ${gradesMissingCourse.total} grade(s) reference missing courses while the student still exists. Review course IDs/history before manual correction (not auto-deleted).`);
                if (subsMissingExam.total || regsMissingExam.total) recommendations.push(`Linkages: ${subsMissingExam.total} submission(s) and ${regsMissingExam.total} exam registration(s) reference missing/deleted exams. These are preserved intentionally for exam history; no deletion performed.`);
                if (danglingTotal && !(canAutoFix && fixed)) recommendations.push(`Linkages: ${danglingTotal} dangling record(s) reference missing students. ${canAutoFix ? 'Auto-correction was attempted if budget allowed.' : 'These can be auto-corrected during the next scheduled maintenance window (safe cleanup of student-missing records only).'} Manual review: Repair Records / admin data review.`);
            } else {
                recommendations.push('Linkages: no orphaned enrollment/grade/submission/registration/student-account linkage issues detected in this scan.');
            }

            // Repair proposals (admin approval workflow) - AI learns from outcomes over time
            try {
                const proposals = [];
                const affectedStores = [];
                if (enrollMissingStudent.total) affectedStores.push('enrollments');
                if (gradesMissingStudent.total) affectedStores.push('grades');
                if (subsMissingStudent.total) affectedStores.push('submissions');
                if (regsMissingStudent.total) affectedStores.push('examRegistrations');
                if (danglingTotal > 0) {
                    const autoApplied = !!(canAutoFix && fixed);
                    proposals.push({
                        type: 'remove_dangling_student_refs',
                        area: 'linkages',
                        severity: danglingTotal > 20 ? 'medium' : 'low',
                        title: `Remove ${danglingTotal} dangling record(s) referencing missing students`,
                        description: 'Safely removes enrollment/grade/submission/exam-registration records whose studentId no longer matches any student record. Historical records for existing students (including deleted exam/course references) are not affected.',
                        reason: 'Records reference missing students and cannot be usefully linked; removing them improves data integrity.',
                        confidence: 'high',
                        safe: true,
                        status: autoApplied ? 'applied' : 'pending',
                        requiresApproval: !autoApplied,
                        affectedCount: danglingTotal,
                        affectedSamples: details,
                        action: { type: 'remove_dangling_student_refs', stores: affectedStores },
                        appliedAt: autoApplied ? _maiIso() : null,
                        approvedBy: autoApplied ? 'system:scheduled-maintenance' : null,
                        result: autoApplied ? { ok:true, changed: fixed, details: fixSummary } : null
                    });
                    if (autoApplied) _maiLearnRepair(state, 'remove_dangling_student_refs', 'applied');
                }
                if (unlinkedUsers.length > 0) {
                    // Unambiguous auto-relink with approval: only when exactly one student matches by strong identifiers
                    const norm = (v)=>String(v==null?'':v).trim().toLowerCase();
                    const digits = (v)=>String(v==null?'':v).replace(/\D/g,'');
                    const unlinkedObjs = users.filter(u=>u && String(u.role||'').toLowerCase()==='student').filter(u=>{ const candidates=[u.studentId,u.username,u.admissionNumber,u.phone,u.email].filter(Boolean).map(sid); return candidates.length && !candidates.some(c=>studentKeySet.has(c)); });
                    const proposedRelinks = [];
                    const stillManual = [];
                    for (const u of unlinkedObjs) {
                        const matches = [];
                        const addMatch = (st, by) => { if (st && !matches.find(m=>String(m.st.id)===String(st.id))) matches.push({ st, by }); };
                        const uname = sid(u.username); const uadm = sid(u.admissionNumber); const uemail = norm(u.email); const uphone = digits(u.phone);
                        if (uname) students.forEach(st => { if (sid(st.admissionNumber)===uname || sid(st.id)===uname) addMatch(st,'username==admission/id'); });
                        if (uadm) students.forEach(st => { if (sid(st.admissionNumber)===uadm || sid(st.id)===uadm) addMatch(st,'admissionNumber'); });
                        if (uemail && uemail.includes('@')) { const em = students.filter(st => norm(st.email)===uemail); if (em.length===1) addMatch(em[0],'unique email'); }
                        if (uphone && uphone.length >= 9) { const ph = students.filter(st => { const d=digits(st.phone); return d && (d===uphone || d.slice(-9)===uphone.slice(-9)); }); if (ph.length===1) addMatch(ph[0],'unique phone'); }
                        if (matches.length === 1) {
                            const st = matches[0].st;
                            proposedRelinks.push({ userId: sid(u.id), username: uname.slice(0,80), matchedStudentId: sid(st.id), matchedAdmission: sid(st.admissionNumber), matchedName: sid(st.name||st.fullName||'').slice(0,80), matchedBy: matches[0].by });
                        } else {
                            stillManual.push({ username: uname.slice(0,80), userId: sid(u.id).slice(0,80), reason: matches.length > 1 ? 'ambiguous: multiple possible students' : 'no unambiguous match found', tried: [uname,uadm,uemail?'<email>':'',uphone?'<phone>':''].filter(Boolean).slice(0,4) });
                        }
                    }
                    // replace stale pending unlinked-user review proposals from prior cycles
                    try { const stq=_maiGetState(); stq.pendingRepairs=(Array.isArray(stq.pendingRepairs)?stq.pendingRepairs:[]).filter(p=>!(p&&p.status==='pending'&&(p.type==='review_unlinked_student_users'||p.type==='relink_unlinked_student_users'))); } catch(e){}
                    if (proposedRelinks.length > 0) {
                        proposals.push({
                            type: 'relink_unlinked_student_users',
                            area: 'linkages',
                            severity: 'low',
                            title: `Relink ${proposedRelinks.length} student account(s) to unambiguous student records`,
                            description: 'Links student user accounts to uniquely matched student records (by username/admission, or unique email/phone). Preview each mapping before approval. No passwords/roles changed.',
                            reason: 'Deterministic unique match found; applying linkage restores account access to the correct student record.',
                            confidence: 'high',
                            safe: true,
                            requiresApproval: true,
                            affectedCount: proposedRelinks.length,
                            affectedSamples: { proposedRelinks: proposedRelinks.slice(0,20) },
                            action: { type: 'relink_unlinked_student_users', links: proposedRelinks }
                        });
                    }
                    if (stillManual.length > 0) {
                        proposals.push({
                            type: 'review_unlinked_student_users',
                            area: 'linkages',
                            severity: 'low',
                            title: `Review ${stillManual.length} unlinked student account(s) (no unambiguous match)`,
                            description: 'Student login accounts could not be uniquely matched to student records. Review usernames/admission numbers or use Repair Records. Accounts are not auto-modified.',
                            reason: 'No unique deterministic match found; manual identity verification is required.',
                            confidence: 'medium',
                            safe: false,
                            requiresApproval: true,
                            affectedCount: stillManual.length,
                            affectedSamples: { unlinkedStudentUsers: stillManual.slice(0,12) },
                            action: { type: 'manual_review', target: 'student_users' }
                        });
                    }
                }
                if (proposals.length) {
                    const cycleRef = 'cycle-' + _maiIso();
                    _maiQueueRepairs(state, proposals, cycleRef);
                    if (proposals.some(p=>p.status==='pending')) recommendations.push(`Maintenance AI created ${proposals.filter(p=>p.status==='pending').length} repair proposal(s) awaiting admin approval in Settings → Maintenance AI → Repair Proposals.`);
                }
            } catch(e) { /* proposal generation must not fail the cycle */ }

            _maiRollBaseline(baselines,'orphanLinkages', issueTotal);
        } catch(e) { _maiPushFinding(findings,'info','linkages','Linkage check failed safely.',{error:String(e&&e.message||e)}); }
        await _maiYield();

        // --- Auto-Reminder System ---
        // Read-only scans over the stores. Kept strictly linear (and bounded)
        // so a large attendance/student collection can never stall the cycle.
        try {
            const nowMs = _maiNow();
            const dayMs = 24 * 60 * 60 * 1000;

            // Fee payments due within 7 days
            const fees = Array.isArray(db.fees) ? db.fees : [];
            const feeCutoff = nowMs + 7 * dayMs;
            const feeDue = [];
            for (const f of fees) {
                if (!f || !f.dueDate) continue;
                const t = Date.parse(f.dueDate);
                if (Number.isFinite(t) && t >= nowMs && t <= feeCutoff) feeDue.push(f);
            }
            if (feeDue.length > 0) {
                const uniqueStudents = Array.from(new Set(feeDue.map(f => f.studentId).filter(Boolean))).slice(0, 200);
                auditLog('reminder', 'fees', { count: feeDue.length, studentIds: uniqueStudents, dueWithinDays: 7 });
            }

            // Assignment deadlines due within 3 days
            const assignments = Array.isArray(db.assignments) ? db.assignments : [];
            const deadlineCutoff = nowMs + 3 * dayMs;
            const deadlineDue = [];
            for (const a of assignments) {
                if (!a || !a.dueDate) continue;
                const t = Date.parse(a.dueDate);
                if (Number.isFinite(t) && t >= nowMs && t <= deadlineCutoff) deadlineDue.push(a);
            }
            if (deadlineDue.length > 0) {
                const uniqueStudents = Array.from(new Set(deadlineDue.map(a => a.studentId).filter(Boolean))).slice(0, 200);
                auditLog('reminder', 'assignments', { count: deadlineDue.length, studentIds: uniqueStudents, dueWithinDays: 3 });
            }

            // Attendance concern: students with 5+ absences and below 70% attendance.
            // Single pass over the attendance store (no per-record student scans).
            const attendance = Array.isArray(db.attendance) ? db.attendance : [];
            const attStats = new Map();
            for (const a of attendance) {
                if (!a || a.studentId == null) continue;
                const sid = String(a.studentId);
                let st = attStats.get(sid);
                if (!st) { st = { total: 0, present: 0, absent: 0 }; attStats.set(sid, st); }
                st.total++;
                const status = String(a.status || '').toLowerCase();
                if (status === 'present' || status === 'late') st.present++;
                else if (status === 'absent') st.absent++;
            }
            let attendanceConcernCount = 0;
            for (const st of attStats.values()) {
                if (st.absent >= 5 && st.total > 0 && (st.present / st.total) < 0.7) attendanceConcernCount++;
            }
            if (attendanceConcernCount > 0) {
                auditLog('reminder', 'attendance', { count: attendanceConcernCount, thresholdAbsences: 5, action: 'attendance follow-up recommended' });
            }

            // Course completions awaiting certificate generation (> 14 days old)
            const courseCompletions = Array.isArray(db.courseCompletions) ? db.courseCompletions : [];
            let certAlertCount = 0;
            for (const c of courseCompletions) {
                if (!c || !c.completedAt) continue;
                const t = Date.parse(c.completedAt);
                if (Number.isFinite(t) && (nowMs - t) >= 14 * dayMs) certAlertCount++;
            }
            if (certAlertCount > 0) {
                auditLog('reminder', 'courseCompletions', { count: certAlertCount, awaitingCertificateDays: 14 });
            }
        } catch (e) { /* reminders must not fail the maintenance AI cycle */ }
        await _maiYield();

        // --- Speed/DB size signals (lightweight, no load tests) ---
        try {
            const t0 = _maiNow();
            // lightweight in-memory probes only
            const counts = {};
            ['users','students','courses','exams','quizzes','submissions','grades','enrollments','audit','messages'].forEach(k=>{ try { counts[k]=Array.isArray(db[k])?db[k].length:0; } catch(e){} });
            metrics.dbCounts = counts;
            metrics.probeMs = _maiNow()-t0;
            if ((counts.audit||0) > 50000) recommendations.push('Performance/storage: audit log is large; consider archival/rotation policy if growth continues (no business data deleted).');
            if ((counts.submissions||0) > 50000 || (counts.messages||0) > 50000) { riskScore += 4; recommendations.push('Performance: large data collections detected; monitor query/backup performance and consider indexing/archival strategies.'); }
            _maiRollBaseline(baselines,'probeMs', metrics.probeMs);
        } catch(e) { _maiPushFinding(findings,'info','speed','Speed/size check failed safely.',{error:String(e&&e.message||e)}); }

        // --- Final recommendations / run-sooner decision ---
        const baselineCycles = _maiNum(state.cycles, 0);
        const prevRisk = _maiNum(state.lastRiskScore, 0);
        riskScore = Math.max(0, Math.min(100, Math.round(riskScore)));
        const riskDelta = riskScore - prevRisk;
        let runSooner = null;
        if (riskScore >= 60) { runSooner = { recommended:true, urgency:'high', reason:'Risk score is high; run the next maintenance cycle sooner and review findings.' }; recommendations.push('Scheduling: run maintenance sooner than planned (high risk signals).'); }
        else if (riskScore >= 35 || riskDelta >= 20) { runSooner = { recommended:true, urgency:'medium', reason:'Risk increased or moderate issues detected; consider an earlier maintenance window.' }; recommendations.push('Scheduling: consider running maintenance earlier than planned.'); }
        else { runSooner = { recommended:false, urgency:'low', reason:'No strong trend indicates earlier maintenance is needed.' }; }

        // Learning state update (baselines/history)
        state.cycles = baselineCycles + 1;
        state.updatedAt = _maiIso();
        state.lastRunAt = state.updatedAt;
        state.lastTrigger = trigger;
        state.lastRiskScore = riskScore;
        state.lastRunSooner = runSooner;
        state.baselines = baselines;
        // keep small history
        state.history = Array.isArray(state.history) ? state.history : [];
        state.history.push({ at: state.updatedAt, trigger, riskScore, findings: findings.length, cleaned: cleaned.expiredSessions||0 });
        if (state.history.length > 60) state.history = state.history.slice(-60);

        const prevReportCount = Array.isArray(db.maintenanceReports) ? db.maintenanceReports.length : 0;
        if (prevReportCount > 0) cleaned.previousReportsCompacted = prevReportCount; // older reports' key signals are already in AI baselines/history
        const report = {
            id: 'MAI-' + Date.now() + '-' + Math.random().toString(36).slice(2,7),
            createdAt: state.updatedAt,
            trigger,
            durationMs: _maiNow() - started,
            status: 'completed',
            config: { autoEnabled: _maiEnabledForAuto(), timeBudgetMs: MAI_TIME_BUDGET_MS, scanCap: MAI_SCAN_CAP },
            summary: { riskScore, previousRiskScore: prevRisk, findings: findings.length, recommendations: recommendations.length, runSooner },
            metrics,
            cleaned,
            findings,
            recommendations,
            learning: { cycle: state.cycles, baselineKeys: Object.keys(baselines||{}).slice(0,30), retainedHistory: (state.history||[]).length }
        };
        // Keep only the latest full report for admin review; older cycle data is retained in AI state (baselines/history).
        db.maintenanceReports = [report];
        try { if (typeof saveDB === 'function') saveDB(); } catch(e){ try { if (typeof broadcastEvent === 'function') broadcastEvent('db-change', { store:'maintenanceReports' }); } catch(e2){} }
        try { if (typeof auditLog === 'function') auditLog('maintenance-ai-cycle', 'maintenanceReports', { id: report.id, trigger, riskScore, findings: findings.length, compacted: prevReportCount }, opts.user || 'system'); } catch(e){}
        return { ok:true, report };
    } catch (e) {
        const err = { ok:false, error: String(e && e.message || e) };
        try { _maiEnsureStores(); db.maintenanceReports.push({ id:'MAI-ERR-'+Date.now(), createdAt:_maiIso(), trigger, status:'error', error: err.error, findings, recommendations, metrics }); if (typeof saveDB==='function') saveDB(); } catch(e2){}
        return err;
    } finally {
        _maiRunning = false;
    }
}

async function _maiMaybeRunScheduled() {
    try {
        if (_maiRunning) return;
        const v = getMaintenanceSetting();
        if (!v || v.scheduledEnabled !== true) return;
        if (!_maiIsInScheduledWindow(v)) return;
        if (!_maiEnabledForAuto()) return;
        const key = _maiWindowKey(v);
        if (!key || key === _maiLastScheduledWindowKey) return;
        // Ensure we run once per scheduled window
        _maiLastScheduledWindowKey = key;
        setImmediate(() => {
            Promise.resolve(runMaintenanceAICycle({ trigger: 'scheduled' }))
                .catch(()=>{})
                .then(() => {
                    // Auto speed-up runs after the full cycle, still only inside
                    // the scheduled window and after the cycle lock has cleared.
                    Promise.resolve(runMaintenanceSpeedCycle({ trigger: 'scheduled', apply: true, auto: true })).catch(()=>{});
                });
        });
    } catch(e){}
}
// Idle watcher: the same safe speed actions are also allowed outside a formal
// maintenance window, but only after the site has been quiet for a while. The
// check itself is a few integer reads; the work runs on setImmediate.
async function _maiMaybeRunLowLoadSpeed() {
    try {
        if (_maiRunning || _maiSpeedRunning) return;
        if (!_maiSpeedAutoEnabled()) return;
        const low = _maiLowLoadStatus();
        if (!low.lowLoad) return;
        const now = Date.now();
        if (_maiLastLowLoadSpeedAt && now - _maiLastLowLoadSpeedAt < MAI_LOW_LOAD_COOLDOWN_MS) return;
        _maiLastLowLoadSpeedAt = now;
        setImmediate(() => {
            Promise.resolve(runMaintenanceSpeedCycle({ trigger: 'low-load', apply: true, auto: true })).catch(() => {});
        });
    } catch (e) {}
}

// Cheap scheduler: checks every 60s; no heavy work on tick.
try { if (!global.__maiScheduler) { global.__maiScheduler = setInterval(_maiMaybeRunScheduled, 60000); } } catch(e){ try { setInterval(_maiMaybeRunScheduled, 60000); } catch(e2){} }
try { if (!global.__maiLowLoadScheduler) { global.__maiLowLoadScheduler = setInterval(_maiMaybeRunLowLoadSpeed, 60000); } } catch(e){ try { setInterval(_maiMaybeRunLowLoadSpeed, 60000); } catch(e2){} }


function parseCookies(req) {
    const out = {};
    const header = req.headers['cookie'] || '';
    header.split(';').forEach(part => {
        const idx = part.indexOf('=');
        if (idx === -1) return;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) { try { out[k] = decodeURIComponent(v); } catch { out[k] = v; } }
    });
    return out;
}

function issueMaintenanceBypass(username) {
    const token = crypto.randomBytes(24).toString('hex');
    maintenanceBypassTokens.set(token, { username, expires: Date.now() + 12 * 3600 * 1000 });
    return token;
}

function hasMaintenanceBypass(req) {
    const token = parseCookies(req).mt_bypass;
    if (!token) return false;
    const entry = maintenanceBypassTokens.get(token);
    if (!entry || entry.expires < Date.now()) {
        maintenanceBypassTokens.delete(token);
        return false;
    }
    const user = findUserByUsername(entry.username);
    return !!(user && hasAdminPrivileges(user) && (!user.status || user.status === 'active'));
}

function isAdminRequest(req) {
    const user = getRequestUser(req);
    return hasAdminPrivileges(user);
}

function maintenanceBlocked(res) {
    return json(res, 503, { error: 'The system is currently under maintenance. Please check back later.' });
}

function getNetworkIPs() {
    const ifs = os.networkInterfaces();
    const ips = [];
    const ignoreRx = /loopback|virtualbox|vmware|hyper.v|vEthernet|bluetooth|docker|vpn|tap|tun|tailscale|zerotier|isatap|teredo|pseudo|miniport|Virtual/i;
    for (const name in ifs) {
        if (ignoreRx.test(name)) continue;
        for (const iface of ifs[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                ips.push({ name, address: iface.address });
            }
        }
    }
    ips.sort((a, b) => {
        const aScore = wifiPriority(a.name);
        const bScore = wifiPriority(b.name);
        return aScore - bScore;
    });
    return ips;
}

function wifiPriority(name) {
    const clean = name.replace(/[^a-z0-9]/ig, '').toLowerCase();
    if (/wifi|wireless|wlan/.test(clean)) return 0;
    if (/eth|ethernet|enp|enx|eno|usb|pci/.test(clean)) return 1;
    return 2;
}

function buildUrls(ip) {
    const urls = [];
    if (_httpsPort) urls.push(`https://${ip}:${_httpsPort}`);
    urls.push(`http://${ip}:${PORT}`);
    if (_httpsPort) urls.push(`https://${ip}:${_httpsPort}/connect.html`);
    urls.push(`http://${ip}:${PORT}/connect.html`);
    return urls;
}

const _mpesaTokenCache = new Map(); // key -> { token, expires }
const _mpesaTokenInFlight = new Map(); // key -> Promise so concurrent pushes share one fetch
async function mpesaToken(env, key, secret) {
    const cacheKey = env + '|' + key;
    const cached = _mpesaTokenCache.get(cacheKey);
    if (cached && cached.expires > Date.now() + 60000) return cached.token;
    if (_mpesaTokenInFlight.has(cacheKey)) return _mpesaTokenInFlight.get(cacheKey);
    const isSandbox = env === 'sandbox';
    const baseURL = isSandbox ? 'https://sandbox.safaricom.co.ke' : 'https://api.safaricom.co.ke';
    const auth = Buffer.from(key + ':' + secret).toString('base64');
    const fetching = new Promise((resolve, reject) => {
        const u = new URL(baseURL + '/oauth/v1/generate?grant_type=client_credentials');
        const opts = {
            hostname: u.hostname,
            path: u.pathname + u.search,
            method: 'GET',
            headers: { 'Authorization': 'Basic ' + auth, 'User-Agent': 'NET-Kenya-CMS/1.0', 'Accept': 'application/json' }
        };
        const req = https.request(opts, res => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                try {
                    const j = JSON.parse(data);
                    if (!j.access_token) return reject('Token rejected (HTTP ' + res.statusCode + '): ' + String(data).slice(0, 120));
                    const ttl = (parseInt(j.expires_in) || 3600) * 1000;
                    _mpesaTokenCache.set(cacheKey, { token: j.access_token, expires: Date.now() + ttl });
                    _mpesaTokenInFlight.delete(cacheKey);
                    resolve(j.access_token);
                } catch {
                    const title = (String(data).match(/<title[^>]*>([^<]*)/i) || [])[1] || 'no-title';
                    try { process.stderr.write('DARAJA_BLOCKED status=' + res.statusCode + ' server=' + (res.headers.server || '?') + ' via=' + (res.headers.via || '?') + ' title=' + title + ' url=' + u.hostname + '\n'); } catch {}
                    _mpesaTokenInFlight.delete(cacheKey);
                    reject('Token fetch failed (HTTP ' + res.statusCode + ' from ' + (res.headers.server || 'unknown') + ' via ' + (res.headers.via || 'unknown') + ' title=' + title + '). Safaricom is blocking the server network — see Railway logs DARAJA_BLOCKED.');
                }
            });
        });
        req.on('error', reject);
        req.end();
    });
    _mpesaTokenInFlight.set(cacheKey, fetching);
    try { return await fetching; } finally { _mpesaTokenInFlight.delete(cacheKey); }
}

async function mpesaRequest(path, payload, env, key, secret) {
    const token = await mpesaToken(env, key, secret);
    const isSandbox = env === 'sandbox';
    const baseURL = isSandbox ? 'https://sandbox.safaricom.co.ke' : 'https://api.safaricom.co.ke';
    return new Promise((resolve, reject) => {
        const u = new URL(baseURL + path);
        const body = JSON.stringify(payload);
        const opts = {
            hostname: u.hostname,
            path: u.pathname,
            method: 'POST',
            headers: {
                'Authorization': 'Bearer ' + token,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
                'User-Agent': 'NET-Kenya-CMS/1.0',
                'Accept': 'application/json'
            }
        };
        const req = https.request(opts, res => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); } catch { resolve({ raw: data }); }
            });
        });
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}

function timestamp() {
    const d = new Date();
    return d.getFullYear().toString() +
        String(d.getMonth() + 1).padStart(2, '0') +
        String(d.getDate()).padStart(2, '0') +
        String(d.getHours()).padStart(2, '0') +
        String(d.getMinutes()).padStart(2, '0') +
        String(d.getSeconds()).padStart(2, '0');
}

function handleAPI(req, res) {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = urlObj.pathname;
    const parts = path.split('/').filter(Boolean);

    if (parts[0] !== 'api') return false;

    // Cap CPU/disk/external-cost endpoints before any route work is done.
    // The limiter is keyed by session user, or by IP for public endpoints.
    if (parts[1] && EXPENSIVE_API_LIMITS[parts[1]] && expensiveApiBlocked(req, parts[1])) {
        return json(res, 429, { error: 'Too many requests. Please slow down and try again shortly.' });
    }

    // GET /api/health
    if (parts.length === 2 && parts[1] === 'health') {
        const s = db.mpesaSettings || {};
        const mpesaConfigured = !!(s.shortcode && s.consumerKey && s.consumerSecret && s.passkey);
        // The health probe is public (Railway healthcheck + the client's
        // "server reachable" check), so it only ever carries the liveness
        // facts. Stream diagnostics are for signed-in staff only.
        const payload = {
            status: 'ok',
            uptime: process.uptime(),
            mpesaConfigured
        };
        const hUser = getRequestUser(req);
        if (hUser) {
            // `sse`/`lastBroadcast` are diagnostics for the live-update stream.
            payload.sse = sseClients.length;
            payload.sseWritable = sseClients.filter(c => c.res && !c.res.writableEnded && !c.res.destroyed).length;
            payload.lastBroadcast = __lastBroadcast;
        }
        return json(res, 200, payload);
    }

    // GET /api/session — session health: who the server thinks you are.
    // 200 { authenticated, user } or 401. Lets the client detect dead sessions
    // (restart/expired) and force a clean re-login instead of failing writes.
    // Returns only the caller's own identity. Strictly read-only.
    if (parts.length === 2 && parts[1] === 'session' && req.method === 'GET') {
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        return json(res, 200, { authenticated: true, user: {
            username: su.username, role: su.role, isOwner: !!su.isOwner, country: (su.user && su.user.country) || '',
            accountType: (su.user && su.user.accountType) || 'student',
            alumniId: (su.user && su.user.alumniId) || '',
            studentId: (su.user && su.user.studentId) || ''
        } });
    }

    // POST /api/logout — revoke THIS browser tab's session token server-side.
    // Without this a signed-out device would keep its slot in the single-device
    // rule until the 12h session expired, locking the student out elsewhere.
    // The token is accepted from the Authorization header/cookie or the body,
    // so a beacon that cannot set headers still works.
    if (parts.length === 2 && parts[1] === 'logout' && req.method === 'POST') {
        let body = '';
        req.on('data', c => { body += c; if (body.length > 4096) body = body.slice(0, 4096); });
        req.on('end', () => {
            try {
                let token = requestToken(req);
                if (!token) { try { const p = JSON.parse(body || '{}'); if (p && p.token) token = String(p.token); } catch (e) {} }
                const su = token ? sessionUserForToken(token) : null;
                if (token && sessions.delete(token)) { try { saveSessions(); } catch (e) {} }
                if (su) { try { auditLog('logout', 'user', { username: su.username }, su.username); } catch (e) {} }
                json(res, 200, { ok: true });
            } catch (e) { json(res, 200, { ok: true }); }
        });
        return true;
    }

    // GET /api/branding/image/:key — public, cacheable login/header logo.
    // The record still stores the image as a data URL (documents and Settings
    // need that), but the page only references this content-addressed URL.
    if (parts.length === 4 && parts[1] === 'branding' && parts[2] === 'image' && req.method === 'GET') {
        let key = '';
        try { key = decodeURIComponent(parts[3] || ''); } catch (e) {}
        // A .png suffix keeps the URL inside Cloudflare's default cacheable
        // extension set while the content type still comes from the data URL.
        if (/\.png$/i.test(key)) key = key.slice(0, -4);
        const rec = (db.settings || []).find(s => s && s.key === 'branding');
        const image = brandingImageFromRecord(key, rec);
        if (!image) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
            return res.end('404 Not Found');
        }
        res.writeHead(200, {
            'Content-Type': image.mime,
            'Content-Length': image.buf.length,
            'Cache-Control': 'public, max-age=31536000, immutable',
            'CDN-Cache-Control': 'public, max-age=31536000, immutable',
            'ETag': '"' + image.hash + '"',
            'X-Content-Type-Options': 'nosniff'
        });
        return res.end(image.buf);
    }

    // GET /api/events â€” SSE stream for real-time updates (authenticated only)
    if (parts.length === 2 && parts[1] === 'events' && req.method === 'GET') {
        const qUser = sessionUserForToken(urlObj.searchParams.get('token'));
        const hUser = qUser ? null : getSessionUser(req);
        if (!qUser && !hUser) return json(res, 401, { error: 'Not authenticated' });
        const sseHeaders = {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
        };
        if (res.__corsOrigin) { sseHeaders['Access-Control-Allow-Origin'] = res.__corsOrigin; sseHeaders['Vary'] = 'Origin'; }
        res.writeHead(200, sseHeaders);
        res.write('\n');
        // Register the client IMMEDIATELY, using only values already resolved
        // above. This line used to read `user` — a name that does not exist in
        // this scope — so it threw a ReferenceError *after* the 200 headers had
        // already been sent. The throw was swallowed by the outer handler, the
        // browser saw a healthy open stream, and sseClients stayed permanently
        // empty: every broadcastEvent() delivered to 0 clients, so live updates
        // never arrived anywhere in the app. qUser/hUser are the session objects
        // ({ username, role, user }) that broadcastPrivateChange() filters on.
        const client = { res, id: Date.now(), user: qUser || hUser || null };
        sseClients.push(client);
        process.stderr.write('[sse] client registered: ' + (client.user && client.user.username || 'anon') + ' total=' + sseClients.length + '\n');
        const keepalive = setInterval(() => {
            if (!res.writableEnded) res.write(': keepalive\n\n');
            else clearInterval(keepalive);
        }, 15000);
        // Deregister on the RESPONSE closing, never on `req`. On current Node the
        // request stream for a bodyless GET completes immediately, so `req`'s
        // close event fires right away and used to remove this client from
        // sseClients milliseconds after it was added. The stream stayed open in
        // the browser while every broadcastEvent() found an empty list, so live
        // updates silently never arrived.
        res.on('close', () => {
            clearInterval(keepalive);
            const idx = sseClients.indexOf(client);
            if (idx >= 0) sseClients.splice(idx, 1);
        });
        return true;
    }

    // Maintenance AI (admin only): reports, state, config, manual run, repair proposals
    if (parts[1] === 'maintenance' && (parts[2] === 'reports' || parts[2] === 'ai-state' || parts[2] === 'run-check' || parts[2] === 'ai-config' || parts[2] === 'repairs' || parts[2] === 'speed-check' || parts[2] === 'speed-up' || parts[2] === 'speed-revert')) {
        try { console.log('[MAI] hit', req.method, path, 'parts2=', parts[2], 'ct=', req.headers['content-type']||''); } catch(e){}
        if (req.method === 'OPTIONS') return json(res, 200, { ok: true });
        try {
            const maiUser = getRequestUser(req);
            if (!maiUser || !hasAdminPrivileges(maiUser)) { try{console.log('[MAI] 403', maiUser&&maiUser.role, maiUser&&maiUser.username);}catch(e){} return json(res, 403, { error: 'Admin access required', _mai:'v2' }); }
            if (req.method === 'GET' && parts[2] === 'reports') {
                _maiEnsureStores();
                const limit = Math.max(1, Math.min(50, parseInt(urlObj.searchParams.get('limit')||'20', 10) || 20));
                const full = urlObj.searchParams.get('full') === '1' && urlObj.searchParams.get('id');
                if (full) {
                    const r = (db.maintenanceReports||[]).find(x=>x && String(x.id)===String(urlObj.searchParams.get('id')));
                    return json(res, 200, r || null);
                }
                const list = (db.maintenanceReports||[]).slice(-limit).reverse().map(r=>({
                    id:r.id, createdAt:r.createdAt, trigger:r.trigger, status:r.status, durationMs:r.durationMs,
                    summary:r.summary, findingsCount:(r.findings||[]).length, recommendationsCount:(r.recommendations||[]).length, cleaned:r.cleaned
                }));
                return json(res, 200, { reports: list, autoEnabled: _maiEnabledForAuto(), running: !!_maiRunning });
            }
            if (req.method === 'GET' && parts[2] === 'ai-state') {
                const st = _maiGetState();
                const sp = _maiGetSpeedState(st);
                const maint = getMaintenanceSetting();
                return json(res, 200, {
                    autoEnabled: _maiEnabledForAuto(),
                    running: !!_maiRunning,
                    state: { cycles:st.cycles, updatedAt:st.updatedAt, lastRunAt:st.lastRunAt, lastTrigger:st.lastTrigger, lastRiskScore:st.lastRiskScore, lastRunSooner:st.lastRunSooner, history:(st.history||[]).slice(-20), baselines: st.baselines },
                    speed: {
                        autoEnabled: _maiSpeedAutoEnabled(),
                        configAutoEnabled: _maiSpeedConfig().speedAutoEnabled !== false,
                        autoWindowOnly: false,
                        autoLowLoad: true,
                        lowLoad: _maiLowLoadStatus(),
                        inScheduledWindow: _maiIsInScheduledWindow(maint),
                        scheduledWindowKey: _maiWindowKey(maint) || null,
                        running: !!_maiSpeedRunning,
                        cycles: _maiNum(sp.cycles),
                        lastRunAt: sp.lastRunAt || null,
                        lastTrigger: sp.lastTrigger || null,
                        lastStatus: sp.lastStatus || null,
                        lastScore: sp.lastScore == null ? null : _maiNum(sp.lastScore),
                        lastError: sp.lastError || null,
                        lastReport: sp.lastReport || null,
                        canRevert: !!sp.lastRollback,
                        lastRollback: sp.lastRollback ? {
                            id: sp.lastRollback.id,
                            createdAt: sp.lastRollback.createdAt,
                            trigger: sp.lastRollback.trigger,
                            mode: sp.lastRollback.mode,
                            actions: sp.lastRollback.actions || [],
                            reversibleActions: sp.lastRollback.reversibleActions || [],
                            irreversibleActions: sp.lastRollback.irreversibleActions || []
                        } : null,
                        lastRevertedAt: sp.lastRevertedAt || null,
                        lastRevertResult: sp.lastRevertResult || null,
                        history: (sp.history || []).slice(-MAI_SPEED_HISTORY_CAP)
                    }
                });
            }
            if (req.method === 'POST' && parts[2] === 'run-check') {
                // manual run allowed for admin even if auto disabled
                if (_maiRunning) return json(res, 409, { error: 'Maintenance AI cycle is already running' });
                const userName = (maiUser && maiUser.username) || 'admin';
                setImmediate(() => { Promise.resolve(runMaintenanceAICycle({ trigger:'manual', user: userName })).catch(()=>{}); });
                return json(res, 202, { ok:true, started:true, message:'Maintenance AI cycle started' });
            }
            if (req.method === 'POST' && (parts[2] === 'speed-check' || parts[2] === 'speed-up')) {
                if (_maiRunning) return json(res, 409, { error: 'Maintenance AI cycle is already running' });
                if (_maiSpeedRunning) return json(res, 409, { error: 'A speed check or speed-up is already running' });
                const apply = parts[2] === 'speed-up';
                const userName = (maiUser && maiUser.username) || 'admin';
                setImmediate(() => {
                    Promise.resolve(runMaintenanceSpeedCycle({ trigger:'manual', apply, user:userName })).catch(()=>{});
                });
                return json(res, 202, {
                    ok: true,
                    started: true,
                    apply,
                    message: apply ? 'Safe speed-up started' : 'Speed check started'
                });
            }
            if (req.method === 'POST' && parts[2] === 'speed-revert') {
                const result = revertMaintenanceSpeedUp((maiUser && maiUser.username) || 'admin');
                if (!result.ok) return json(res, 409, result);
                return json(res, 200, result);
            }
            if (req.method === 'POST' && parts[2] === 'ai-config') {
                const qEnabled = urlObj.searchParams.get('enabled');
                const qSpeedAuto = urlObj.searchParams.get('speedAuto');
                const boolVal = (v) => !(v === false || v === 'false' || v === 0 || v === '0');
                const applyConfig = (enabledVal, speedVal) => {
                    if (!Array.isArray(db.settings)) db.settings = [];
                    let rec = db.settings.find(s=>s && s.key==='maintenanceAI');
                    const current = rec && rec.value && typeof rec.value === 'object' ? rec.value : {};
                    const value = Object.assign({}, current);
                    if (enabledVal !== undefined && enabledVal !== null) value.enabled = boolVal(enabledVal);
                    else if (typeof value.enabled !== 'boolean') value.enabled = true;
                    if (speedVal !== undefined && speedVal !== null) value.speedAutoEnabled = boolVal(speedVal);
                    else if (typeof value.speedAutoEnabled !== 'boolean') value.speedAutoEnabled = true;
                    if (rec) { rec.value = value; rec.updatedAt = _maiIso(); rec.updatedBy = maiUser.username; }
                    else db.settings.push({ key:'maintenanceAI', value, updatedAt:_maiIso(), updatedBy: maiUser.username });
                    try { if (typeof saveDB === 'function') saveDB(); } catch(e){}
                    try { if (typeof auditLog === 'function') auditLog('maintenance-ai-config', 'settings', { enabled: value.enabled !== false, speedAutoEnabled: value.speedAutoEnabled !== false }, maiUser.username); } catch(e){}
                    return json(res, 200, { ok:true, enabled: value.enabled !== false, speedAutoEnabled: value.speedAutoEnabled !== false });
                };
                // If body stream is already consumed/ended, use query fallback
                if (req.readableEnded) {
                    if (qEnabled != null || qSpeedAuto != null) return applyConfig(qEnabled, qSpeedAuto);
                    return json(res, 400, { error: 'Missing config body', hint: 'Send JSON {"enabled":true|false,"speedAutoEnabled":true|false} or ?enabled=1|0&speedAuto=1|0' });
                }
                let body = '';
                let done = false;
                const finish = () => {
                    if (done) return; done = true;
                    try {
                        let parsed = {};
                        const raw = String(body || '').trim();
                        if (raw) {
                            try { parsed = JSON.parse(raw); } catch(e) { if (qEnabled != null || qSpeedAuto != null) return applyConfig(qEnabled, qSpeedAuto); return json(res, 400, { error: 'Invalid JSON body' }); }
                        } else if (qEnabled != null || qSpeedAuto != null) {
                            return applyConfig(qEnabled, qSpeedAuto);
                        }
                        const hasEnabled = parsed && Object.prototype.hasOwnProperty.call(parsed, 'enabled');
                        const hasSpeed = parsed && (Object.prototype.hasOwnProperty.call(parsed, 'speedAutoEnabled') || Object.prototype.hasOwnProperty.call(parsed, 'speedAuto'));
                        if (hasEnabled || hasSpeed) {
                            const speed = hasSpeed ? (Object.prototype.hasOwnProperty.call(parsed, 'speedAutoEnabled') ? parsed.speedAutoEnabled : parsed.speedAuto) : undefined;
                            return applyConfig(hasEnabled ? parsed.enabled : undefined, speed);
                        }
                        if (qEnabled != null || qSpeedAuto != null) return applyConfig(qEnabled, qSpeedAuto);
                        return applyConfig(true, undefined);
                    } catch(e) { return json(res, 400, { error: 'Could not save config', detail: String(e && e.message || e) }); }
                };
                req.on('data', c => { body += (typeof c === 'string' ? c : c.toString('utf8')); if (body.length > 20000) { try { req.destroy(); } catch(e){} } });
                req.on('end', finish);
                req.on('error', () => { if (qEnabled != null || qSpeedAuto != null) return applyConfig(qEnabled, qSpeedAuto); return json(res, 400, { error: 'Invalid request body' }); });
                // fallback for edge cases where end doesn't fire
                setTimeout(() => { if (!done) finish(); }, 1500);
                return true;
            }
            if (parts[2] === 'repairs') {
                const st = _maiGetState();
                const repairs = Array.isArray(st.pendingRepairs) ? st.pendingRepairs : [];
                if (req.method === 'GET') {
                    const status = urlObj.searchParams.get('status') || 'pending';
                    const list = (status === 'all' ? repairs : repairs.filter(r=>r && (status==='history' ? r.status!=='pending' : r.status===status))).slice().reverse().slice(0, 60);
                    return json(res, 200, { repairs: list, learning: st.repairLearning || {}, pendingCount: repairs.filter(r=>r&&r.status==='pending').length });
                }
                if (req.method === 'POST') {
                    const id = parts[3] ? String(parts[3]) : (urlObj.searchParams.get('id')||'');
                    const act = parts[4] || urlObj.searchParams.get('action') || '';
                    if (!id) return json(res, 400, { error: 'Repair id required' });
                    const proposal = repairs.find(r=>r && String(r.id)===String(id));
                    if (!proposal) return json(res, 404, { error: 'Repair proposal not found' });
                    if (act === 'reject') {
                        if (proposal.status !== 'pending') return json(res, 409, { error: 'Repair is not pending' });
                        proposal.status = 'rejected'; proposal.rejectedBy = maiUser.username; proposal.rejectedAt = _maiIso();
                        _maiLearnRepair(st, proposal.type, 'rejected');
                        try { if (typeof saveDB==='function') saveDB(); } catch(e){}
                        try { if (typeof auditLog==='function') auditLog('maintenance-ai-repair-rejected','maintenance',{id:proposal.id,type:proposal.type,by:maiUser.username},maiUser.username); } catch(e){}
                        return json(res, 200, { ok:true, proposal });
                    }
                    if (act === 'approve' || act === 'apply') {
                        if (proposal.status !== 'pending') return json(res, 409, { error: 'Repair is not pending' });
                        if (proposal.action && proposal.action.type === 'manual_review') return json(res, 400, { error: 'This item requires manual review, not automatic application.' });
                        const applied = _maiApplyRepair(proposal, maiUser);
                        if (!applied.ok) { proposal.status = 'failed'; proposal.error = applied.error; _maiLearnRepair(st, proposal.type, 'failed'); try{if(typeof saveDB==='function')saveDB();}catch(e){} return json(res, 400, applied); }
                        _maiLearnRepair(st, proposal.type, 'applied');
                        try { if (typeof saveDB==='function') saveDB(); } catch(e){}
                        return json(res, 200, { ok:true, applied, proposal });
                    }
                    return json(res, 400, { error: 'Unknown repair action (use approve/apply or reject)' });
                }
            }
            return json(res, 405, { error: 'Method not allowed' });
        } catch (e) {
            return json(res, 500, { error: 'Maintenance AI endpoint error', detail: String(e && e.message || e) });
        }
    }

    // GET /api/maintenance-status — public maintenance flag (login screen polling/SSE fallback)
    if (parts.length === 2 && parts[1] === 'maintenance-status' && req.method === 'GET') {
        const m = getMaintenanceSetting();
        const info = getMaintenanceScheduleInfo(m, Date.now());
        const scheduledActive = !!info.active;
        const active = isMaintenanceActive();
        return json(res, 200, {
            active: active,
            scheduledEnabled: !!m.scheduledEnabled,
            scheduledStart: info.start ? new Date(info.start).toISOString() : null,
            scheduledEnd: info.end ? new Date(info.end).toISOString() : null,
            scheduledActive: scheduledActive,
            recurrence: info.recurrence || 'one-time',
            timezone: m.recurTimezone || null,
            message: m.message || '',
            scheduledMessage: m.scheduledMessage || ''
        });
    }
    // GET /api/version — public build version (clients poll this to auto-reload on deploy)
    if (parts.length === 2 && parts[1] === 'version' && req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        return json(res, 200, { version: BUILD_VERSION });
    }

    // GET /api/analytics/center-comparison — center comparison analytics (admin/owner only)
    if (parts[1] === 'analytics' && parts[2] === 'center-comparison' && req.method === 'GET') {
        try {
            const adminUser = getRequestUser(req);
            if (!adminUser || (adminUser.role !== 'admin' && adminUser.role !== 'owner')) {
                return json(res, 403, { error: 'Admin access required' });
            }

            // Calculate center metrics from existing stores (read-only, no DB modifications)
            const centers = _calculateCenterMetrics();

            // Format response - only aggregated data, no individual student identifiers
            const result = {
                ok: true,
                centers: centers.centers,
                rankings: centers.rankings,
                generatedAt: _maiIso()
            };

            return json(res, 200, result);
        } catch(e) {
            return json(res, 500, { error: 'Center comparison analytics error', detail: String(e && e.message || e) });
        }
    }

    // Country self-service (coordinator-only, scoped to their OWN country):
    //   GET /api/country/:name/self  — branding + postal identity for the country
    //   PUT /api/country/:name/self  — update ONLY postalAddress + phone of the
    //                                  country's own record. Never touches the
    //                                  global settings fence, other countries,
    //                                  branding keys, or any other store.
    if (parts.length === 4 && parts[1] === 'country' && parts[3] === 'self') {
        const name = decodeURIComponent(parts[2]);
        const user = getRequestUser(req);
        if (!name) return json(res, 400, { error: 'Country name required' });
        if (req.method === 'GET') {
            // Any authenticated user may read their own country's brand identity
            // (cosmetic — same content anonymous visitors already see on the
            // login page brand name). Non-admins may only read their OWN country.
            if (!user) return json(res, 403, { error: 'Not authenticated' });
            const countriesSetting = (db.settings || []).find(s => s.key === 'countries');
            const countries = countriesSetting ? (countriesSetting.value || countriesSetting) : [];
            const entry = (Array.isArray(countries) ? countries : []).find(c => c && c.name === name) || null;
            if (!entry) return json(res, 404, { error: 'Country not found' });
            if (!hasAdminPrivileges(user) && !(user.role === 'coordinator' && countryScopeOf(user) === name)) {
                return json(res, 403, { error: 'You may only read your own country' });
            }
            return json(res, 200, { brandName: entry.brandName || name, initials: entry.initials || '', phone: entry.phone || '', postalAddress: entry.postalAddress || '', currencyCode: entry.currencyCode || '', currencySymbol: entry.currencySymbol || '', currencyDecimals: entry.currencyDecimals != null ? entry.currencyDecimals : 2 });
        }
        if (req.method === 'PUT') {
            // Strict: coordinators may edit ONLY their own country's postal
            // identity. Admins may edit any. No other fields are ever accepted.
            if (!user) return json(res, 403, { error: 'Not authenticated' });
            const isOwn = hasAdminPrivileges(user) || (user.role === 'coordinator' && countryScopeOf(user) === name);
            if (!isOwn) return json(res, 403, { error: 'You may only update your own country' });
            let body = '';
            req.on('data', c => body += c);
            req.on('end', () => {
                try {
                    const parsed = JSON.parse(body);
                    const postalAddress = parsed && typeof parsed.postalAddress === 'string' ? parsed.postalAddress.trim().slice(0, 500) : undefined;
                    const phone = parsed && typeof parsed.phone === 'string' ? parsed.phone.trim().slice(0, 50) : undefined;
                    const currencyCode = parsed && typeof parsed.currencyCode === 'string' ? parsed.currencyCode.trim().toUpperCase().slice(0, 5) : undefined;
                    const currencySymbol = parsed && typeof parsed.currencySymbol === 'string' ? parsed.currencySymbol.trim().slice(0, 10) : undefined;
                    let currencyDecimals = undefined;
                    if (parsed && parsed.currencyDecimals !== undefined) {
                        const decimals = parseInt(parsed.currencyDecimals);
                        currencyDecimals = isFinite(decimals) ? Math.max(0, Math.min(4, decimals)) : 2;
                    }
                    if (postalAddress === undefined && phone === undefined && currencyCode === undefined && currencySymbol === undefined && currencyDecimals === undefined) {
                        return json(res, 400, { error: 'Nothing to update (postalAddress, phone, currencyCode, currencySymbol, currencyDecimals)' });
                    }
                    const countriesSetting = (db.settings || []).find(s => s.key === 'countries');
                    const countries = countriesSetting ? (countriesSetting.value || countriesSetting) : [];
                    const entry = (Array.isArray(countries) ? countries : []).find(c => c && c.name === name);
                    if (!entry) return json(res, 404, { error: 'Country not found' });
                    if (postalAddress !== undefined) entry.postalAddress = postalAddress;
                    if (phone !== undefined) entry.phone = phone;
                    if (currencyCode !== undefined) entry.currencyCode = currencyCode;
                    if (currencySymbol !== undefined) entry.currencySymbol = currencySymbol;
                    if (currencyDecimals !== undefined) entry.currencyDecimals = currencyDecimals;
                    auditLog('updated', 'country-self', { name, fields: Object.keys(parsed).filter(k => k === 'postalAddress' || k === 'phone' || k === 'currencyCode' || k === 'currencySymbol' || k === 'currencyDecimals') });
                    saveDB();
                    broadcastEvent('db-change', { store: 'settings' });
                    return json(res, 200, { ok: true, postalAddress: entry.postalAddress, phone: entry.phone, currencyCode: entry.currencyCode, currencySymbol: entry.currencySymbol, currencyDecimals: entry.currencyDecimals });
                } catch (e) { json(res, 400, { error: 'Invalid JSON' }); }
            });
            return true;
        }
        return json(res, 405, { error: 'Method not allowed' });
    }

    // GET /api/countries — public list of configured countries (no auth)
    if (parts.length === 2 && parts[1] === 'countries' && req.method === 'GET') {
        const countriesSetting = (db.settings || []).find(s => s.key === 'countries');
        const countries = countriesSetting ? (countriesSetting.value || countriesSetting) : [];
        return json(res, 200, { countries: Array.isArray(countries) ? countries : [] });
    }

    // GET /api/countries/curated — the public registration form's curated list
    // of English-speaking African countries (name + code). Read-only and
    // unauthenticated: it is the same public information the country list
    // already exposes to the login screen.
    if (parts.length === 3 && parts[1] === 'countries' && parts[2] === 'curated' && req.method === 'GET') {
        return json(res, 200, { countries: AFRICA_ENGLISH_COUNTRIES });
    }

    // POST /api/countries — add a country (admin only)
    if (parts.length === 2 && parts[1] === 'countries' && req.method === 'POST') {
        const user = getRequestUser(req);
        if (!user || !hasAdminPrivileges(user)) return json(res, 403, { error: 'Admin only' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const { name, code, brandName, initials, phone, postalAddress, currencyCode, currencySymbol, currencyDecimals } = JSON.parse(body);
                if (!name) return json(res, 400, { error: 'Country name required' });
                const countriesSetting = (db.settings || []).find(s => s.key === 'countries');
                const countries = countriesSetting ? (countriesSetting.value || countriesSetting) : [];
                if (countries.find(c => c.name === name || c.code === code)) return json(res, 400, { error: 'Country already exists' });
                const decimals = parseInt(currencyDecimals);
                const entry = { name, code: code || name.toUpperCase().replace(/\s+/g, '-'), brandName: brandName || name, initials: initials || name.substring(0, 2).toUpperCase(), phone: phone || '', postalAddress: postalAddress || '', currencyCode: (currencyCode || '').trim().toUpperCase(), currencySymbol: (currencySymbol || '').trim(), currencyDecimals: isFinite(decimals) ? Math.max(0, Math.min(4, decimals)) : 2 };
                db.settings = db.settings || [];
                if (!countriesSetting) {
                    db.settings.push({ key: 'countries', value: [entry] });
                } else {
                    countriesSetting.value = [...countries, entry];
                }
                auditLog('created', 'country', { name }); saveDB();
                json(res, 200, { ok: true, country: entry });
            } catch (e) { json(res, 400, { error: 'Invalid JSON' }); }
        });
        return true;
    }

    // DELETE /api/countries/:name — remove a country (admin only)
    if (parts.length >= 3 && parts[1] === 'countries' && req.method === 'DELETE') {
        const user = getRequestUser(req);
        if (!canDeleteData(user)) return json(res, 403, { error: 'Only the owner or an administrator can delete data' });
        const name = decodeURIComponent(parts[2]);
        const countriesSetting = (db.settings || []).find(s => s.key === 'countries');
        if (countriesSetting) {
            const countries = countriesSetting.value || [];
            if (!countries.find(c => c.name === name)) return json(res, 404, { error: 'Country not found' });
            countriesSetting.value = countries.filter(c => c.name !== name);
            auditLog('deleted', 'country', { name }); saveDB();
        }
        return json(res, 200, { ok: true });
    }

    // PUT /api/countries/:name — update an existing country (admin only).
    // Accepts optional brandName, initials, phone, postalAddress, and per-country
    // currency settings (currencyCode, currencySymbol, currencyDecimals).
    if (parts.length >= 3 && parts[1] === 'countries' && req.method === 'PUT') {
        const user = getRequestUser(req);
        if (!user || !hasAdminPrivileges(user)) return json(res, 403, { error: 'Admin only' });
        const name = decodeURIComponent(parts[2]);
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const parsed = JSON.parse(body);
                const countriesSetting = (db.settings || []).find(s => s.key === 'countries');
                const countries = countriesSetting ? (countriesSetting.value || countriesSetting) : [];
                const entry = (Array.isArray(countries) ? countries : []).find(c => c && c.name === name);
                if (!entry) return json(res, 404, { error: 'Country not found' });
                if (parsed.brandName !== undefined) entry.brandName = String(parsed.brandName).trim().slice(0, 120) || entry.brandName;
                if (parsed.initials !== undefined) entry.initials = String(parsed.initials).trim().toUpperCase().slice(0, 4);
                if (parsed.phone !== undefined) entry.phone = String(parsed.phone).trim().slice(0, 50);
                if (parsed.postalAddress !== undefined) entry.postalAddress = String(parsed.postalAddress).trim().slice(0, 500);
                if (parsed.currencyCode !== undefined) entry.currencyCode = String(parsed.currencyCode).trim().toUpperCase().slice(0, 5);
                if (parsed.currencySymbol !== undefined) entry.currencySymbol = String(parsed.currencySymbol).trim().slice(0, 10);
                if (parsed.currencyDecimals !== undefined) {
                    const decimals = parseInt(parsed.currencyDecimals);
                    entry.currencyDecimals = isFinite(decimals) ? Math.max(0, Math.min(4, decimals)) : 2;
                }
                auditLog('updated', 'country', { name }); saveDB();
                json(res, 200, { ok: true, country: entry });
            } catch (e) { json(res, 400, { error: 'Invalid JSON' }); }
        });
        return true;
    }

    // POST /api/adopt — adopt an otherwise-unresolvable record into a country.
    // Admin only. Every student must fit in a country, region and study center;
    // untagged rows are hidden from every country coordinator until adopted.
    // For STUDENTS the adoption picks the country's study center (a supplied
    // studyCenterId wins, else the first center whose country resolves to the
    // target), stamps country+regionId+studyCenterId, and REGENERATES the
    // admission number in that country's format: NF/{CENTERCODE}/{MM}-{YY}/{SEQ}
    // using the country-wide roll so the new number never collides. For any
    // other store it simply stamps `country` on the record so it resolves.
    if (parts.length === 2 && parts[1] === 'adopt' && req.method === 'POST') {
        const user = getRequestUser(req);
        if (!user || !hasAdminPrivileges(user)) return json(res, 403, { error: 'Admin only' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const { store, id, country, studyCenterId } = JSON.parse(body);
                if (!store || !id) return json(res, 400, { error: 'store and id required' });
                if (!country) return json(res, 400, { error: 'country required' });
                if (!Array.isArray(db[store])) return json(res, 404, { error: 'Unknown store' });
                const countryExists = ((db.settings || []).find(s => s.key === 'countries') || { value: [] }).value || [];
                if (!(Array.isArray(countryExists) ? countryExists : []).some(c => c && c.name === country)) {
                    return json(res, 400, { error: 'Country not configured: ' + country });
                }
                const rec = db[store].find(r => r && String(r.id) === String(id));
                if (!rec) return json(res, 404, { error: 'Record not found' });
                const idx = db[store].findIndex(r => r && String(r.id) === String(id));
                if (store === 'students') {
                    // Pick the study center for the target country.
                    let center = null;
                    if (studyCenterId) center = (db.studyCenters || []).find(c => c && String(c.id) === String(studyCenterId)) || null;
                    if (center && (center.country || ((center.regionId && (db.regions || []).find(r2 => r2.id === center.regionId) || {}).country)) !== country) center = null;
                    if (!center) {
                        const idx2 = buildCountryIndex();
                        center = (db.studyCenters || []).find(c => c && String(idx2.centerCountry[c.id] || c.country || '') === country) || null;
                    }
                    const centerCode = center && center.code ? String(center.code).trim().replace(/\//g,'') : (center && center.name ? (String(center.name).toUpperCase().replace(/[^A-Z0-9]/g,' ').trim().split(/\s+/).filter(Boolean).slice(0,2).map((p,i)=>p[0]).join('').substring(0,4) || 'CTR') : 'CTR');
                    const branding = (db.settings || []).find(s => s.key === 'branding');
                    const instituteCode = branding && branding.initials ? branding.initials : 'NF';
                    const prevCountry = rec.country || (rec.studyCenterId && buildCountryIndex().centerCountry[rec.studyCenterId]) || '';
                    // Country-wide sequence, mirrors the public signup path.
                    const counterKey = 'admissionLastSeqByCountry';
                    let counterRec = (db.settings || []).find(s => s.key === counterKey);
                    const cObj = counterRec && counterRec.value && typeof counterRec.value === 'object' ? counterRec.value : {};
                    let admSeq = typeof cObj[country] === 'number' ? cObj[country] : 0;
                    let maxSeq = 0;
                    (db.students || []).forEach(s => {
                        if (!s) return;
                        const sc = s.studyCenterId ? (db.studyCenters || []).find(c2 => c2 && String(c2.id) === String(s.studyCenterId)) : null;
                        const sCountry = s.country || (sc && sc.country) || '';
                        if (sCountry !== country) return;
                        if (s.admissionNumber && typeof s.admissionNumber === 'string') {
                            const segs = s.admissionNumber.split('/');
                            const n = parseInt(segs[segs.length - 1], 10);
                            if (!isNaN(n) && n > maxSeq) maxSeq = n;
                        }
                    });
                    const nextSeq = Math.max(admSeq, maxSeq) + 1;
                    cObj[country] = nextSeq;
                    if (!counterRec) {
                        db.settings = db.settings || [];
                        db.settings.push({ key: counterKey, value: cObj });
                    } else {
                        counterRec.value = cObj;
                    }
                    const year = new Date().getFullYear().toString().slice(-2);
                    const month = String(new Date().getMonth() + 1).padStart(2, '0');
                    const seqStr = String(nextSeq).padStart(3, '0');
                    const admissionNumber = `${instituteCode}/${centerCode}/${month}-${year}/${seqStr}`;
                    const updated = Object.assign({}, rec, {
                        country,
                        studyCenterId: center ? center.id : (rec.studyCenterId || ''),
                        regionId: center && center.regionId ? center.regionId : (rec.regionId || ''),
                        admissionNumber,
                        updatedAt: new Date().toISOString()
                    });
                    db[store][idx] = updated;
                    auditLog('adopted', 'student', { id, country, studyCenterId: updated.studyCenterId, admissionNumber, prevCountry });
                    invalidateCountryIndex();
                    saveDB();
                    broadcastLearnerChange('students', [updated], { unresolvedToAll: false });
                    return json(res, 200, { ok: true, admissionNumber, studyCenterId: updated.studyCenterId, country });
                }
                // Generic non-student adoption: just stamp the country so the
                // record resolves into that country's scope.
                const updated = Object.assign({}, rec, { country, updatedAt: new Date().toISOString() });
                db[store][idx] = updated;
                auditLog('adopted', store, { id, country });
                invalidateCountryIndex();
                saveDB();
                broadcastStoreSignal(store, [updated], { unresolvedToAll: store !== 'students' });
                return json(res, 200, { ok: true, country });
            } catch (e) { json(res, 400, { error: 'Invalid request: ' + (e && e.message) }); }
        });
        return true;
    }

    // GET /api/login-country?input=... — smart-filter helper for the login screen.
    // Returns ONLY { country: <name> | null }: the configured country bound to this
    // login identifier, if any. Unknown identifiers, unbound accounts and admin
    // accounts are indistinguishable (all null), so it cannot enumerate accounts.
    // Strictly read-only: never writes, never creates sessions, never audits.
    if (parts.length === 2 && parts[1] === 'login-country' && req.method === 'GET') {
        if (loginRateBlocked(req)) return json(res, 429, { error: 'Too many attempts. Please try again later.' });
        const lip = clientIp(req);
        const nowLc = Date.now();
        let recLc = loginCountryHits.get(lip);
        if (!recLc || nowLc - recLc.windowStart > 60000) recLc = { count: 0, windowStart: nowLc };
        recLc.count++;
        loginCountryHits.set(lip, recLc);
        if (recLc.count > LOGIN_COUNTRY_MAX) return json(res, 429, { error: 'Too many attempts. Please try again later.' });
        const q = (urlObj.searchParams.get('input') || '').trim();
        let found = null;
        if (q) {
            const users = db.users || [];
            const students = db.students || [];
            const qLower = q.toLowerCase();
            found = users.find(u => u.username === q) || users.find(u => String(u.username || '').toLowerCase() === qLower);
            if (!found) found = users.find(u => u.studentId === q);
            if (!found) {
                const st = students.find(s => s.phone === q && s.status !== 'pending');
                if (st) found = users.find(u => u.studentId === st.id || u.username === st.id || u.username === st.admissionNumber || u.username === st.phone || u.username === st.email);
            }
            if (!found) {
                const st = students.find(s => (s.admissionNumber === q || s.id === q) && s.status !== 'pending');
                if (st) found = users.find(u => u.studentId === st.id || u.username === st.id || u.username === st.admissionNumber || u.username === st.phone || u.username === st.email);
            }
            if (!found) {
                const st = students.find(s => s.phone === q || s.admissionNumber === q || s.id === q);
                if (st) found = users.find(u => u.role === 'student' && u.name && st.name && u.name.toLowerCase() === st.name.toLowerCase());
            }
        }
        const csSetting = (db.settings || []).find(s => s.key === 'countries');
        const csList = csSetting ? (csSetting.value || csSetting) : [];
        const csNames = (Array.isArray(csList) ? csList : []).map(c => (typeof c === 'string' ? c : c && c.name)).filter(Boolean);
        const bound = found && found.country ? String(found.country) : null;
        return json(res, 200, { country: (bound && csNames.includes(bound)) ? bound : null });
    }

    // GET /api/maintenance-events — public SSE stream for maintenance on/off (no auth)
    if (parts.length === 2 && parts[1] === 'maintenance-events' && req.method === 'GET') {
        const maintHeaders = {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
        };
        if (res.__corsOrigin) { maintHeaders['Access-Control-Allow-Origin'] = res.__corsOrigin; maintHeaders['Vary'] = 'Origin'; }
        res.writeHead(200, maintHeaders);
        res.write('\n');
        const client = { res, id: Date.now() };
        maintClients.push(client);
        try { client.res.write(`event: maintenance\ndata: ${JSON.stringify({ active: isMaintenanceActive() })}\n\n`); } catch {}
        const keepalive = setInterval(() => {
            if (!res.writableEnded) res.write(': keepalive\n\n');
            else clearInterval(keepalive);
        }, 15000);
        // Same reasoning as /api/events above: use `res`, not `req`, so the
        // client stays subscribed for the life of the open stream.
        res.on('close', () => {
            clearInterval(keepalive);
            const idx = maintClients.indexOf(client);
            if (idx >= 0) maintClients.splice(idx, 1);
        });
        return true;
    }

    // GET /api/network  — list available network interfaces
    if (parts.length === 2 && parts[1] === 'network' && req.method === 'GET') {
        // Staff only: this exposes the container's internal IP and port, which
        // is useless on a hosted deployment and only useful to an attacker.
        const netUser = getRequestUser(req);
        if (!netUser) return json(res, 401, { error: 'Not authenticated' });
        if (netUser.role === 'student') return json(res, 403, { error: 'Not permitted' });
        const ifaces = os.networkInterfaces();
        const list = [];
        for (const name of Object.keys(ifaces)) {
            for (const iface of ifaces[name]) {
                if (iface.family === 'IPv4' && !iface.internal) {
                    list.push({ name, address: iface.address, netmask: iface.netmask });
                }
            }
        }
        return json(res, 200, { interfaces: list, port: PORT, uptime: process.uptime() });
    }

    // GET /api/network-info â€” get IPs and URLs for device connection
    if (parts.length === 2 && parts[1] === 'network-info' && req.method === 'GET') {
        const niUser = getRequestUser(req);
        if (!niUser) return json(res, 401, { error: 'Not authenticated' });
        if (niUser.role === 'student') return json(res, 403, { error: 'Not permitted' });
        const ips = getNetworkIPs();
        const urls = ips.flatMap(ip => buildUrls(ip.address));
        console.log('network-info request, ips:', ips);
        return json(res, 200, { port: PORT, httpsPort: _httpsPort, ips, urls, hostname: os.hostname() });
    }

    // GET /api/qr?url=... â€” generate QR code for the given URL
    if (parts.length === 2 && parts[1] === 'qr' && req.method === 'GET') {
        const qrUrl = urlObj.searchParams.get('url') || (_httpsPort ? `https://127.0.0.1:${_httpsPort}` : `http://127.0.0.1:${PORT}`);
        try {
            QRCode.toBuffer(qrUrl, { width: 400, margin: 2, color: { dark: '#000000', light: '#ffffff' } }, (err, buf) => {
                if (err) return json(res, 500, { error: err.message });
                res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
                res.end(buf);
            });
        } catch (e) {
            QRCode.toString(qrUrl, { type: 'svg' }, (err, svg) => {
                if (err) return json(res, 500, { error: err.message });
                res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
                res.end(svg);
            });
        }
        return true;
    }

    // POST /api/admin/align-student — repair/link a student's records (admin/owner only)
    if (parts.length === 3 && parts[1] === 'admin' && parts[2] === 'align-student' && req.method === 'POST') {
        const authUser = getRequestUser(req);
        if (!authUser || !hasAdminPrivileges(authUser)) return json(res, 403, { error: 'Administrator access required' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const parsed = JSON.parse(body || '{}');
                const admissionNumber = String(parsed.admissionNumber || '').trim();
                const canonicalStudentId = String(parsed.canonicalStudentId || '').trim();
                const courseIds = Array.isArray(parsed.courseIds) ? parsed.courseIds.map(String) : [];
                const linkUsername = String(parsed.linkUsername || '').trim();
                if (!admissionNumber && !canonicalStudentId) return json(res, 400, { error: 'admissionNumber or canonicalStudentId is required' });

                const students = db.students || [];
                const users = db.users || [];
                const enrollments = db.enrollments || [];
                const norm = (v) => String(v || '').trim().toLowerCase();
                let student = null;
                if (canonicalStudentId) student = students.find(s => String(s.id) === canonicalStudentId);
                if (!student && admissionNumber) student = students.find(s => norm(s.admissionNumber) === norm(admissionNumber) || String(s.admissionNumber || '') === admissionNumber);
                if (!student) return json(res, 404, { error: 'Student record not found' });
                const canonicalId = String(student.id);
                const adm = String(student.admissionNumber || admissionNumber || '');

                // Collect identifiers that belong to this student
                const idSet = new Set([canonicalId]);
                if (adm) idSet.add(adm);
                for (const u of users) {
                    if (u && (String(u.studentId) === canonicalId || String((u.user && u.user.studentId) || '') === canonicalId || norm(u.username) === norm(adm) || (linkUsername && norm(u.username) === norm(linkUsername)))) {
                        if (u.studentId) idSet.add(String(u.studentId));
                        if (u.user && u.user.studentId) idSet.add(String(u.user.studentId));
                        if (u.username) idSet.add(String(u.username));
                    }
                }

                // Link user account(s) to canonical student
                let usersLinked = 0;
                for (const u of users) {
                    if (!u) continue;
                    const matches = String(u.studentId) === canonicalId
                        || String((u.user && u.user.studentId) || '') === canonicalId
                        || (adm && norm(u.username) === norm(adm))
                        || (student.phone && String(u.username) === String(student.phone))
                        || (student.email && norm(u.username) === norm(student.email))
                        || (linkUsername && norm(u.username) === norm(linkUsername));
                    if (matches) {
                        let changed = false;
                        if (String(u.studentId || '') !== canonicalId) { u.studentId = canonicalId; changed = true; }
                        if (u.user && typeof u.user === 'object' && String(u.user.studentId || '') !== canonicalId) { u.user.studentId = canonicalId; changed = true; }
                        if (u.role === 'student' && !u.name && student.name) { u.name = student.name; changed = true; }
                        if (changed) usersLinked++;
                    }
                }

                // Normalize enrollments: reassign any enrollment belonging to this student's IDs to canonical ID
                let enrollmentsUpdated = 0;
                for (const e of enrollments) {
                    if (!e) continue;
                    if (idSet.has(String(e.studentId))) {
                        if (String(e.studentId) !== canonicalId) { e.studentId = canonicalId; enrollmentsUpdated++; }
                    }
                }

                // Ensure enrollments exist for specified courses
                let enrollmentsCreated = 0;
                for (const cid of courseIds) {
                    if (!cid) continue;
                    const exists = enrollments.some(e => e && String(e.studentId) === canonicalId && String(e.courseId) === String(cid));
                    if (!exists) {
                        const rec = { id: `ENR-${canonicalId}-${cid}-${Date.now()}`, studentId: canonicalId, courseId: String(cid), enrolledAt: new Date().toISOString(), status: 'active', alignedByRepair: true };
                        db.enrollments.push(rec);
                        enrollmentsCreated++;
                    }
                }

                // Also normalize grades/submissions references? (helps transcript/visibility in some paths)
                let gradesUpdated = 0;
                for (const g of (db.grades || [])) {
                    if (g && idSet.has(String(g.studentId)) && String(g.studentId) !== canonicalId) { g.studentId = canonicalId; gradesUpdated++; }
                }
                let submissionsUpdated = 0;
                for (const s of (db.submissions || [])) {
                    if (s && idSet.has(String(s.studentId)) && String(s.studentId) !== canonicalId) { s.studentId = canonicalId; submissionsUpdated++; }
                }

                const touchedStores = new Set();
                if (usersLinked) touchedStores.add('users');
                if (enrollmentsUpdated || enrollmentsCreated) touchedStores.add('enrollments');
                if (gradesUpdated) touchedStores.add('grades');
                if (submissionsUpdated) touchedStores.add('submissions');
                if (touchedStores.size) {
                    broadcastEvent('db-change', { stores: Array.from(touchedStores) });
                    saveDB();
                }
                auditLog('aligned', 'student-records', { canonicalStudentId: canonicalId, admissionNumber: adm, usersLinked, enrollmentsUpdated, enrollmentsCreated, gradesUpdated, submissionsUpdated, courseIds }, authUser.username);
                return json(res, 200, { ok: true, canonicalStudentId: canonicalId, admissionNumber: adm, studentName: student.name, usersLinked, enrollmentsUpdated, enrollmentsCreated, gradesUpdated, submissionsUpdated });
            } catch (e) {
                return json(res, 500, { error: e.message || 'Repair failed' });
            }
        });
        return true;
    }

    // GET /api/backup â€” download full database JSON (admin only)
    if (parts.length === 2 && parts[1] === 'backup') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
        const authUser = getRequestUser(req);
        if (!authUser || !hasAdminPrivileges(authUser)) return json(res, 403, { error: 'Administrator access required' });
        // The runtime caches are not part of the data, so they stay out of the
        // download as well.
        const backup = JSON.stringify(persistableDB());
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        auditLog('backup-download', 'database', { bytes: backup.length }, authUser.username);
        res.writeHead(200, {
            'Content-Type': 'application/json',
            'Content-Disposition': `attachment; filename="backup-${ts}.json"`,
            'Content-Length': Buffer.byteLength(backup)
        });
        return res.end(backup);
    }

    // POST /api/ai/detect-fields — Multi-pass field detection: PDF.js → Azure prebuilt-read
    if (parts.length >= 2 && parts[1] === 'ai' && parts[2] === 'detect-fields' && req.method === 'POST') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const user = getRequestUser(req);
        if (!user || !hasAdminPrivileges(user)) return json(res, 403, { error: 'Admin only' });

        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
            try {
                const { pdfBase64 } = JSON.parse(body);
                if (!pdfBase64) return json(res, 400, { error: 'pdfBase64 required' });

                // Pass 1: PDF.js text extraction (free, instant)
                let fields = await extractFieldsFromPdfJs(pdfBase64);
                let method = 'pdfjs';
                let confidence = Object.keys(fields).length >= 3 ? 'high' : 'low';

                // Pass 2: Azure OCR if PDF.js didn't find enough fields
                const endpoint = process.env.AZURE_FORM_RECOGNIZER_ENDPOINT;
                const key = process.env.AZURE_FORM_RECOGNIZER_KEY;
                // Use prebuilt-read (better for OCR) instead of prebuilt-layout
                const modelId = process.env.AZURE_DIPLOMA_DETECT_MODEL || 'prebuilt-read';

                if (Object.keys(fields).length < 3 && endpoint && key) {
                    try {
                        const pdfBuffer = Buffer.from(pdfBase64, 'base64');
                        const analyzeUrl = `${endpoint}/formrecognizer/documentModels/${modelId}:analyze?api-version=2023-07-31`;
                        const analyzeRes = await fetch(analyzeUrl, {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/pdf',
                                'Ocp-Apim-Subscription-Key': key
                            },
                            body: pdfBuffer
                        });

                        if (analyzeRes.ok) {
                            const operationLocation = analyzeRes.headers.get('operation-location');
                            if (operationLocation) {
                                // Poll for results (with timeout)
                                let result;
                                for (let i = 0; i < 20; i++) {
                                    await new Promise(r => setTimeout(r, 800));
                                    const pollRes = await fetch(operationLocation, {
                                        headers: { 'Ocp-Apim-Subscription-Key': key }
                                    });
                                    const pollData = await pollRes.json();
                                    if (pollData.status === 'succeeded') { result = pollData; break; }
                                    if (pollData.status === 'failed') break;
                                }

                                if (result && result.analyzeResult) {
                                    const azureFields = extractFieldPositions(result.analyzeResult);
                                    delete global.__lastAzure;
                                    for (const [k, v] of Object.entries(azureFields)) {
                                        if (!fields[k]) fields[k] = v;
                                    }
                                    method = Object.keys(fields).length > Object.keys(azureFields).length ? 'pdfjs+azure' : 'azure';
                                    confidence = Object.keys(fields).length >= 3 ? 'high' : 'medium';
                                }
                            }
                        }
                    } catch (azureErr) {
                        console.warn('Azure OCR failed, using PDF.js results:', azureErr.message);
                    }
                }

                // Log detection for debugging
                console.log(`Field detection: method=${method}, fields=${Object.keys(fields).length}, confidence=${confidence}`);
                console.log('Detected fields:', JSON.stringify(fields));

                return json(res, 200, { fields, method, confidence });

            } catch (e) {
                console.error('AI detect-fields error:', e);
                return json(res, 500, { error: e.message });
            }
        });
        return true;
    }

    // POST /api/restore â€” upload full database JSON (replaces all data) (admin only)
    if (parts.length === 2 && parts[1] === 'restore' && req.method === 'POST') {
        const authUser = getRequestUser(req);
        if (!authUser || !hasAdminPrivileges(authUser)) return json(res, 403, { error: 'Administrator access required' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const data = JSON.parse(body);
                if (!data || typeof data !== 'object') return json(res, 400, { error: 'Invalid backup file' });
                purgeRuntimeCaches(data);
                const count = Object.keys(data).length;
                db = data;
                invalidateSettingsCache();
                invalidateCountryIndex();
                saveDB();
                auditLog('restore', 'database', { stores: count }, authUser.username);
                console.log('Database restored â€”', count, 'stores');
                broadcastEvent('db-restored', { stores: count });
                json(res, 200, { ok: true, stores: count });
            } catch { json(res, 400, { error: 'Invalid JSON in backup file' }); }
        });
        return true;
    }

    // Owner-only certificate document archive / restore.
    // All three require the owner account (not just admin), are audited, and
    // never touch the login, exam, session, or WhatsApp paths.

    // GET /api/certificates/archive/meta — preview of what would be archived
    if (parts.length === 4 && parts[1] === 'certificates' && parts[2] === 'archive' && parts[3] === 'meta' && req.method === 'GET') {
        const authUser = getRequestUser(req);
        if (!authUser || !isOwnerUser(authUser)) return json(res, 403, { error: 'Owner access required' });
        const files = listCertDocFiles();
        const total = files.reduce((a, f) => a + f.size, 0);
        return json(res, 200, {
            ok: true, fileCount: files.length, totalBytes: total,
            generatedAt: new Date().toISOString(), generatedBy: authUser.username,
            files: files.map(f => ({ filename: f.filename, key: f.key, mime: f.mime, size: f.size }))
        });
    }

    // GET /api/certificates/archive — stream every certificate document as
    // base64 NDJSON, for download and off-volume storage (e.g. Pinnacle).
    if (parts.length === 3 && parts[1] === 'certificates' && parts[2] === 'archive' && req.method === 'GET') {
        const authUser = getRequestUser(req);
        if (!authUser || !isOwnerUser(authUser)) return json(res, 403, { error: 'Owner access required' });
        const files = listCertDocFiles();
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const downloadName = `certificates-archive-${ts}.ndjson`;
        res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Content-Disposition': `attachment; filename="${downloadName}"`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
        });
        let fileCount = 0, totalBytes = 0;
        res.write(JSON.stringify({ type: 'header', version: 1, generatedAt: new Date().toISOString(), generatedBy: authUser.username, fileCount: files.length }) + '\n');
        const certIndex = buildCertDocIndex();
        for (const f of files) {
            try {
                const buf = fs.readFileSync(f.path);
                const sha = crypto.createHash('sha256').update(buf).digest('hex');
                const cert = certIndex.get(f.key) || null;
                const line = {
                    type: 'certificate', filename: f.filename, key: f.key, mime: f.mime,
                    size: f.size, sha256: sha, base64: buf.toString('base64'),
                    cert: cert ? {
                        id: cert.id, docId: cert.docId, studentId: cert.studentId, studentName: cert.studentName,
                        type: cert.type, docTitle: cert.docTitle, generatedAt: cert.generatedAt, vCode: cert.vCode,
                        contentPath: cert.contentPath
                    } : null
                };
                res.write(JSON.stringify(line) + '\n');
                fileCount++; totalBytes += f.size;
            } catch (e) {
                res.write(JSON.stringify({ type: 'error', filename: f.filename, error: String(e.message || e) }) + '\n');
            }
        }
        res.write(JSON.stringify({ type: 'footer', fileCount, totalBytes, generatedAt: new Date().toISOString() }) + '\n');
        res.end();
        auditLog('certificates-archive', 'certificates', { fileCount, totalBytes }, authUser.username);
        return true;
    }

    // POST /api/certificates/restore — write certificate document files back
    // from a previously downloaded archive NDJSON body, and reattach them to
    // their DB records. Certificates only - nothing else is touched.
    if (parts.length === 3 && parts[1] === 'certificates' && parts[2] === 'restore' && req.method === 'POST') {
        const authUser = getRequestUser(req);
        if (!authUser || !isOwnerUser(authUser)) return json(res, 403, { error: 'Owner access required' });
        let body = '';
        req.on('data', c => { body += c; if (body.length > 600 * 1024 * 1024) { try { req.socket.destroy(); } catch {} } });
        req.on('end', () => {
            let restored = 0, skipped = 0;
            const errors = [];
            try {
                const lines = body.split('\n').filter(l => l.trim());
                const certIndex = buildCertDocIndex();
                ensureDocStore();
                try { fs.mkdirSync(DOC_VOLUME_DIR, { recursive: true }); } catch {}
                const storeDirty = {};
                function touchStore(name) { storeDirty[name] = true; }
                for (let i = 0; i < lines.length; i++) {
                    let rec;
                    try { rec = JSON.parse(lines[i]); } catch { skipped++; continue; }
                    if (rec.type !== 'certificate' || !rec.filename || !rec.base64 || !rec.sha256) { skipped++; continue; }
                    const key = certKeyFromFilename(rec.filename);
                    if (!key) { skipped++; continue; }
                    let buf;
                    try { buf = Buffer.from(rec.base64, 'base64'); } catch { errors.push({ file: rec.filename, error: 'invalid base64' }); skipped++; continue; }
                    if (crypto.createHash('sha256').update(buf).digest('hex') !== rec.sha256) { errors.push({ file: rec.filename, error: 'sha256 mismatch' }); skipped++; continue; }
                    try {
                        const dest = rec.filename.startsWith('cert-html-') ? htmlContentPath(key) : docPath(key);
                        fs.writeFileSync(dest, buf);
                        try { syncDocFileToVolume(rec.filename); } catch {}
                        // Reattach to the matching DB record, stripping inline
                        // content now that the authoritative bytes are on disk.
                        const cert = certIndex.get(key);
                        if (cert) {
                            const toStore = Object.assign({}, cert);
                            toStore.contentArchived = key;
                            toStore.contentPath = '/api/doc-content/' + encodeURIComponent(key);
                            delete toStore.content;
                            const targetStores = ['certificates', 'idCards', 'idcards'];
                            for (const sname of targetStores) {
                                const store = db[sname];
                                if (!Array.isArray(store)) continue;
                                const idx = store.findIndex(x => x && (
                                    String(x.id || '') === key ||
                                    String(x.docId || '') === key ||
                                    String(x.vCode || '') === key ||
                                    String(x.contentArchived || '') === key
                                ));
                                if (idx >= 0) { store[idx] = toStore; touchStore(sname); break; }
                            }
                        }
                        restored++;
                    } catch (e) { errors.push({ file: rec.filename, error: String(e.message || e) }); skipped++; continue; }
                }
                for (const sname of Object.keys(storeDirty)) markStoreDirty(sname);
                saveDB();
                auditLog('certificates-restore', 'certificates', { restored, skipped, errors: errors.length }, authUser.username);
                return json(res, 200, { ok: true, restored, skipped, errors });
            } catch (e) {
                return json(res, 500, { error: e.message || 'restore failed' });
            }
        });
        return true;
    }

    // POST /api/voucher/pdf - render voucher HTML to a real, downloadable PDF.
    // The client renders the voucher (branding, signatures, chosen template)
    // and posts the markup here; Puppeteer converts it with the selected paper
    // size (A6 / A5 / A4) and the response is an attachment, not a print dialog.
    if (parts.length === 3 && parts[1] === 'voucher' && parts[2] === 'pdf' && req.method === 'POST') {
        const authUser = getRequestUser(req);
        if (!authUser) return json(res, 401, { error: 'Not authenticated' });
        let body = '';
        req.on('data', c => { body += c; if (body.length > 12 * 1024 * 1024) { try { req.socket.destroy(); } catch {} } });
        req.on('end', async () => {
            let parsed;
            try { parsed = JSON.parse(body); } catch { return json(res, 400, { error: 'Invalid body' }); }
            const html = parsed && typeof parsed.html === 'string' ? parsed.html : '';
            if (!html.trim()) return json(res, 400, { error: 'Missing voucher HTML' });
            const wanted = String((parsed && parsed.paperSize) || 'A6').toUpperCase();
            const format = wanted === 'A5' ? 'A5' : wanted === 'A4' ? 'A4' : 'A6';
            const voucherNo = String((parsed && parsed.voucherNo) || 'voucher').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'voucher';
            const margin = format === 'A6' ? '5mm' : format === 'A5' ? '7mm' : '10mm';
            try {
                const puppeteer = require('puppeteer-core');
                const browser = await puppeteer.launch({
                    headless: 'new',
                    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
                    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
                });
                try {
                    const page = await browser.newPage();
                    const doc = '<!DOCTYPE html><html><head><meta charset="UTF-8"><style>'
                        + '@page{size:' + format + ';margin:' + margin + ';}'
                        + 'html,body{margin:0;padding:0;background:#fff;}'
                        + '*{print-color-adjust:exact!important;-webkit-print-color-adjust:exact!important;}'
                        + 'img{max-width:100%;}'
                        + '</style></head><body>' + html + '</body></html>';
                    await page.setContent(doc, { waitUntil: 'networkidle0', timeout: 60000 });
                    const pdf = await page.pdf({ format, printBackground: true, preferCSSPageSize: true });
                    res.writeHead(200, {
                        'Content-Type': 'application/pdf',
                        'Content-Length': pdf.length,
                        'Content-Disposition': 'attachment; filename="voucher-' + voucherNo + '.pdf"',
                        'X-Content-Type-Options': 'nosniff',
                        'Cache-Control': 'no-store'
                    });
                    res.end(pdf);
                    try { auditLog('voucher-pdf-download', 'expense', { voucherNo, format, bytes: pdf.length }, authUser.username); } catch (e) {}
                } finally { await browser.close(); }
            } catch (e) {
                console.error('voucher pdf error:', e && e.message);
                return json(res, 500, { error: 'Could not generate PDF: ' + (e && e.message ? e.message : 'unknown error') });
            }
            return true;
        });
        return true;
    }

// GET /api/db-size â€” report database stats
    if (parts.length === 2 && parts[1] === 'db-size' && req.method === 'GET') {
        const authUser = getRequestUser(req);
        if (!authUser) return json(res, 401, { error: 'Not authenticated' });
        const stats = {};
        let total = 0;
        for (const key of Object.keys(db)) {
            if (Array.isArray(db[key])) {
                stats[key] = db[key].length;
                total += db[key].length;
            } else if (db[key] && typeof db[key] === 'object') {
                stats[key] = Object.keys(db[key]).length;
                total += Object.keys(db[key]).length;
            }
        }
        const size = (() => { try { return fs.statSync(DB_FILE).size; } catch { return 0; } })();
        const backupCount = (() => { try { return fs.readdirSync(DB_BACKUP_DIR).filter(f => f.startsWith('server-data.') && f.endsWith('.json')).length; } catch { return 0; } })();
        const hasBackup = fs.existsSync(DB_BACKUP);
        return json(res, 200, { stores: stats, totalRecords: total, fileSize: size, backupCount, hasBackup });
    }

// Document delivery for issued certificates.
//   GET /api/certificate/:id/pdf[?v=CODE] -> the real PDF bytes
//   GET /api/certificate/:id[?v=CODE]     -> a small student download page
// `:id` accepts either the record id (CERT-...) or the printed Document ID
// (DIP-/CMP-/TRX-...). Generated diploma/completion PDFs are externalised to
// disk at boot, so `content` is usually empty — the stored PDF is served
// directly and Puppeteer is only used for HTML-bodied letters.
// Access: a public request must present the document's verification code (?v=),
// which is the same secret printed on the document. Staff who can already read
// the certificates store do not need it. Without either, the page explains how
// to get the code instead of leaking the document.
    if (parts.length >= 3 && parts[0] === 'api' && parts[1] === 'certificate' && req.method === 'GET') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const certId = decodeURIComponent(parts[2]);
        const wantPdf = parts.length >= 4 && parts[3] === 'pdf';
        const cert = (db.certificates || []).find(c => c && (String(c.id) === certId || String(c.docId || '') === certId));
        if (!cert) return json(res, 404, { error: 'Certificate not found' });
        const code = String(urlObj.searchParams.get('v') || urlObj.searchParams.get('code') || '').trim();
        const hasCode = !!cert.vCode && code && String(cert.vCode).toUpperCase() === code.toUpperCase();
        const authUser = getRequestUser(req);
        const isStaff = !!authUser && canAccessStore(authUser, 'certificates', 'GET');
        const branding = (db.settings || []).find(s => s.key === 'branding');
        const schoolName = (branding && branding.schoolName) || 'Net Foundation';
        const escHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
        const titleOf = (c) => ({ diploma: 'Diploma Certificate', completion: 'Completion Certificate', transcript: 'Official Transcript', 'final-transcript': 'Final Academic Transcript', admission: 'Admission Letter', enrollment: 'Enrollment Letter', recommendation: 'Recommendation Letter', 'fee-statement': 'Fee Statement' }[c.type] || c.docTitle || 'Document');
        const pdfFile = docPathByKey(cert.id);
        const hasPdf = !!(pdfFile && fs.existsSync(pdfFile));

        // ---- raw PDF
        if (wantPdf) {
            if (!hasCode && !isStaff) return json(res, 403, { error: 'This document link is missing its verification code.' });
            if (hasPdf) {
                try {
                    const buf = fs.readFileSync(pdfFile);
                    res.writeHead(200, {
                        'Content-Type': 'application/pdf',
                        'Content-Length': buf.length,
                        'Content-Disposition': 'inline; filename="' + docSafeKey(cert.docId || cert.id) + '.pdf"',
                        'X-Content-Type-Options': 'nosniff',
                        'Cache-Control': 'private, no-store'
                    });
                    res.end(buf);
                } catch (e) { json(res, 500, { error: 'Could not read the stored document' }); }
                return true;
            }
            // HTML-bodied letter: render it (or serve the HTML when Puppeteer is unavailable).
            const html = (maybeReinjectArchived(cert).content) || '';
            if (!html) return json(res, 404, { error: 'No document content stored for this record' });
            (async () => {
                try {
                    const puppeteer = require('puppeteer-core');
                    const browser = await puppeteer.launch({ headless: 'new', executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium', args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
                    const page = await browser.newPage();
                    await page.setContent(`<!DOCTYPE html><html><head><meta charset="UTF-8"><style>@page{size:A4;margin:12mm}body{font-family:Georgia,serif;margin:0;background:#fff;color:#111}</style></head><body>${html}</body></html>`, { waitUntil: 'networkidle0', timeout: 60000 });
                    const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true });
                    await browser.close();
                    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdfBuffer.length, 'Content-Disposition': 'inline; filename="' + docSafeKey(cert.docId || cert.id) + '.pdf"' });
                    res.end(pdfBuffer);
                } catch (e) {
                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end(html);
                }
            })();
            return true;
        }

        // ---- landing page
        const stu = (db.students || []).find(s => s && String(s.id) === String(cert.studentId));
        const alumni = !stu ? (db.alumni || []).find(a => a && String(a.id) === String(cert.studentId)) : null;
        const person = stu || alumni;
        const verified = hasCode || isStaff;
        const page = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(titleOf(cert))} — ${escHtml(schoolName)}</title>
<style>body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#e2e8f0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
.card{background:#fff;color:#0f172a;border-radius:16px;padding:28px;max-width:520px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,.45)}
h1{font-size:20px;margin:0 0 4px}.sub{color:#64748b;font-size:13px;margin-bottom:18px}
.ok{background:#ecfdf5;border:1px solid #6ee7b7;color:#065f46;border-radius:10px;padding:10px 14px;font-weight:700;font-size:14px;margin-bottom:18px}
.warn{background:#fef2f2;border:1px solid #fecaca;color:#991b1b;border-radius:10px;padding:10px 14px;font-weight:600;font-size:14px;margin-bottom:18px}
dl{display:grid;grid-template-columns:auto 1fr;gap:8px 16px;font-size:14px;margin:0 0 22px}dt{color:#64748b}dd{margin:0;font-weight:600;word-break:break-word}
.btn{display:block;text-align:center;background:#1e3c72;color:#fff;text-decoration:none;padding:13px 18px;border-radius:10px;font-weight:700;font-size:15px}
.btn.sec{background:#0f766e;margin-top:10px}.muted{color:#64748b;font-size:12px;margin-top:16px;text-align:center}</style></head><body><div class="card">
<h1>${escHtml(titleOf(cert))}</h1><div class="sub">${escHtml(schoolName)}</div>
${verified ? '<div class="ok">✓ This document is authentic</div>' : '<div class="warn">This link is missing its verification code — ask the office for the full link from your message.</div>'}
<dl><dt>Student</dt><dd>${escHtml((cert.studentName || (person && (person.name || person.fullName))) || '—')}</dd>
<dt>Admission No.</dt><dd>${escHtml((cert.admission || (person && (person.admissionNumber || person.admissionNo))) || '—')}</dd>
<dt>Document ID</dt><dd>${escHtml(cert.docId || '—')}</dd>
<dt>Issued</dt><dd>${escHtml(cert.generatedAt ? new Date(cert.generatedAt).toDateString() : '—')}</dd></dl>
${verified && hasPdf ? `<a class="btn" href="/api/certificate/${encodeURIComponent(cert.id)}/pdf${hasCode ? '?v=' + encodeURIComponent(cert.vCode) : ''}" download>⬇ Download PDF</a>` : ''}
${verified ? `<a class="btn sec" href="/#verify">✓ Verify this document</a>` : ''}
<div class="muted">Keep this link private — it opens this specific document.</div>
</div></body></html>`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(page);
        return true;
    }

    // GET /api/backups â€” list available timestamped backups (admin only)
    if (parts.length === 2 && parts[1] === 'backups' && req.method === 'GET') {
        const authUser = getRequestUser(req);
        if (!authUser || !hasAdminPrivileges(authUser)) return json(res, 403, { error: 'Administrator access required' });
        try {
            ensureBackupDir();
            const files = fs.readdirSync(DB_BACKUP_DIR)
                .filter(f => f.startsWith('server-data.') && f.endsWith('.json'))
                .sort()
                .reverse()
                .map(f => {
                    const p = path.join(DB_BACKUP_DIR, f);
                    try {
                        const s = fs.statSync(p);
                        const data = readJSON(p);
                        const records = data && typeof data === 'object' && !Array.isArray(data)
                            ? Object.keys(data).reduce((sum, k) => sum + (Array.isArray(data[k]) ? data[k].length : 0), 0)
                            : 0;
                        return { name: f, size: s.size, date: s.mtime.toISOString(), records };
                    } catch { return null; }
                })
                .filter(Boolean);
            return json(res, 200, { backups: files });
        } catch { return json(res, 200, { backups: [] }); }
    }

    // POST /api/restore-from-backup â€” restore from a named timestamped backup (admin only)
    if (parts.length === 3 && parts[1] === 'restore-from-backup' && req.method === 'POST') {
        const authUser = getRequestUser(req);
        if (!authUser || !hasAdminPrivileges(authUser)) return json(res, 403, { error: 'Administrator access required' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const { name } = JSON.parse(body);
                if (!name) return json(res, 400, { error: 'Missing backup name' });
                const backupPath = path.join(DB_BACKUP_DIR, name);
                if (!fs.existsSync(backupPath)) return json(res, 404, { error: 'Backup not found' });
                const data = readJSON(backupPath);
                if (!data || typeof data !== 'object') return json(res, 400, { error: 'Corrupted backup file' });
                // Also ensure main backup is updated
                try { fs.writeFileSync(DB_BACKUP, JSON.stringify(data), 'utf8'); } catch {}
                db = wrapDBObject(data);
                invalidateSettingsCache();
                invalidateLookupCaches();
                if (DB_STORAGE_MODE === 'files') {
                    // A restore replaces EVERYTHING: mark all stores dirty and
                    // drop the log archives, so nothing older survives.
                    Object.keys(db).forEach(k => markStoreDirty(k));
                    Object.keys(LOG_STORES).forEach(k => clearLogArchive(k));
                    flushStores(true);
                } else {
                    saveDB();
                }
                auditLog('restore-from-backup', 'database', { name }, authUser.username);
                console.log('Database restored from backup:', name);
                broadcastEvent('db-restored', { stores: Object.keys(data).length });
                json(res, 200, { ok: true, stores: Object.keys(data).length });
            } catch { json(res, 400, { error: 'Restore failed' }); }
        });
        return true;
    }

    // POST /api/login â€” server-side login (single round trip)
    if (parts.length === 2 && parts[1] === 'login' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                if (loginRateBlocked(req)) {
                    return json(res, 429, { error: 'Too many failed attempts. Please try again in 15 minutes.' });
                }
const parsedBody = JSON.parse(body);
let { input, password, country } = parsedBody;
                // Stable per-browser id (localStorage) used by the student
                // single-device rule. Sent as a header on API calls and in the
                // login body; either is accepted.
                const deviceId = String((req.headers['x-device-id'] || (parsedBody && parsedBody.deviceId) || '')).trim().slice(0, 64);
                if (country === undefined || country === null || country === 'undefined' || country === 'null') country = '';
                // Login attempts are already visible in Railway HTTP logs and
                // the audit store. The synchronous stderr write is optional
                // debug noise, not part of a fast login response.
                if (process.env.LOGIN_DEBUG) {
                    process.stderr.write('LOGIN_TRY input=' + String(input).slice(0, 40) + ' country=' + String(country).slice(0, 20) + ' ip=' + (req.socket && req.socket.remoteAddress || '') + ' maint=' + isMaintenanceActive() + '\n');
                }
                if (!input || !password) return json(res, 400, { error: 'Enter username and password' });
                if (loginRateBlocked(req, input)) {
                    return json(res, 429, { error: 'Too many failed attempts. Please try again in 15 minutes.' });
                }
                const countriesSetting = settingRecord('countries');
                const countriesList = countriesSetting ? (countriesSetting.value || countriesSetting) : [];
                // Country validation is done AFTER user lookup so admin can bypass (see below)

                const hash = pw => crypto.createHash('sha256').update(pw, 'utf8').digest('hex');
                const userForStudent = (student) => {
                    if (!student) return null;
                    return findUsersByStudentId(student.id)[0]
                        || findUserByUsername(student.id)
                        || findUserByUsername(student.admissionNumber)
                        || findUserByUsername(student.phone)
                        || findUserByUsername(student.email)
                        || null;
                };

                // Lookup user by username, studentId, phone, email, or admission number
                // (usernames match case-insensitively — "John" and "john" are the same account)
                const inputLower = String(input).toLowerCase();
                let user = findUserByUsername(input, { ci: true });
                if (!user) user = findUsersByStudentId(input)[0] || null;
                if (!user) {
                    const student = findStudentByPhone(input, { excludePending: true });
                    if (student) user = userForStudent(student);
                }
                if (!user) {
                    const student = findStudentByLoginKeys(
                        [{ type: 'admission', value: input }, { type: 'id', value: input }],
                        s => s.status !== 'pending'
                    );
                    if (student) user = userForStudent(student);
                }
                if (!user) {
                    const student = findStudentByLoginKeys(
                        [{ type: 'phone', value: input }, { type: 'admission', value: input }, { type: 'id', value: input }]
                    );
                    if (student) user = (db.users || []).find(u => u.role === 'student' && u.name && student.name && u.name.toLowerCase() === student.name.toLowerCase()) || null;
                }
                if (!user) {
                    const candidate = findStudentByLoginKeys(
                        [{ type: 'phone', value: input }, { type: 'admission', value: input }, { type: 'id', value: input }],
                        s => LOGIN_STUDENT_STATUSES.has(String(s.status || '').toLowerCase()) && !!s.phone && !!s.admissionNumber
                    );
                    if (candidate) {
                        const pwHash = hash(candidate.admissionNumber);
                        if (pwHash === hash(password) || candidate.admissionNumber === password) {
user = { username: candidate.phone, password: hashPassword(candidate.admissionNumber), name: candidate.name, role: 'student', status: 'active', studentId: candidate.id, createdAt: new Date().toISOString() };
                            db.users.push(user);
                            saveDB();
                        }
                    }
                }

                if (!user) { loginRateFail(req, input); auditLog('login-failed', 'user', { username: input }, 'anonymous'); recordLoginEvent(req, { username: input, outcome: 'failed', reason: 'no-account', deviceId }); return json(res, 401, { error: 'Invalid username or password' }); }

                // The owner is authorised as an admin; the stored record keeps role 'owner'.
                // Recognise the owner by role, flag, or configured username, so a
                // promoted/legacy record can never sign in with fewer rights.
                user = asAuthorisedUser(user);
                const storedUser = findUserByUsername(user.username) || user;

                let pwMatch = verifyPassword(password, user.password) || user.password === password;

                if (!pwMatch && user.role === 'student') {
                    let s = findStudentById(user.studentId)
                        || findStudentByPhone(user.username)
                        || findStudentByEmail(user.username);
                    if (!s && user.name) {
                        const sameName = _studentIndex().byNameLower.get(String(user.name).trim().toLowerCase()) || [];
                        s = sameName.find(x => x && x.name === user.name) || null;
                    }
                    if (s && s.admissionNumber) pwMatch = verifyPassword(s.admissionNumber, user.password) || s.admissionNumber === password;
                }

                if (!pwMatch) { process.stderr.write('LOGIN_FAIL_PW input=' + String(input).slice(0, 40) + '\n'); loginRateFail(req, input); auditLog('login-failed', 'user', { username: input }, 'anonymous'); recordLoginEvent(req, { username: input, outcome: 'failed', reason: 'bad-password', deviceId }); return json(res, 401, { error: 'Invalid username or password' }); }

                // Lifelong learners keep their original student id as the link
                // to academic history, but the login is marked as alumni so the
                // hub and course catalogue use alumni rules. No student row,
                // admission number or registration is created here.
                if (user.role === 'student') markAlumniAccount(user, storedUser);

                // Upgrade a legacy digest to PBKDF2 the first time the owner signs in.
                if (!String(storedUser.password || '').startsWith('pbkdf2$')) {
                    storedUser.password = hashPassword(password);
                    saveDB();
                }
                if (user.status === 'locked') {
                    return json(res, 403, { error: 'Account locked due to inactivity. Contact administration to reactivate.' });
                }
                if (user.status === 'inactive') return json(res, 403, { error: 'Account is inactive. Contact administration.' });
                if (user.status === 'pending') return json(res, 403, { error: 'Account pending approval. Please wait for admin confirmation.' });

                // Maintenance mode: only admins can sign in
                if (isMaintenanceActive() && !hasAdminPrivileges(user)) {
                    return json(res, 503, { error: 'The system is currently under maintenance. Please check back later.' });
                }

                // Country validation: main admin (role === 'admin') is GLOBAL and never needs a country.
                // All other roles must select a valid country if countries are configured.
                // countriesList holds entry OBJECTS {name,code,...} — compare against names.
                // (Array.includes(country) against objects would reject every login.)
                        const countryNames = (Array.isArray(countriesList) ? countriesList : []).map(c => (typeof c === 'string' ? c : c && c.name)).filter(Boolean);
                        const countryNamesLower = countryNames.map(c => String(c).toLowerCase());
                        let countryLower = country ? String(country).toLowerCase() : '';
                        // Verbose login dump was written to stderr on every successful
                // student sign-in. That is a synchronous log write on the login
                // hot path; keep it available for debugging but off by default
                // (LOGIN_DEBUG=1) now that HTTP logs carry status and duration.
                if (process.env.LOGIN_DEBUG) {
                    try { process.stderr.write('LOGIN_DUMP input=' + String(input).slice(0, 30) + ' country=' + JSON.stringify(country) + ' countryLen=' + String(country || '').length + ' names=' + JSON.stringify(countryNames) + ' role=' + (user.role || '?') + ' ip=' + (req.socket && req.socket.remoteAddress || '') + ' maint=' + isMaintenanceActive() + '\n'); } catch {}
                }
                        if (!hasAdminPrivileges(user)) {
                            if (countryNames.length > 0) {
                                if (!country || !countryNamesLower.includes(countryLower)) {
                                    // If still missing, try to default to first configured country for compatibility
                                    if (countryNames.length > 0) {
                                        country = countryNames[0];
                                        countryLower = String(country).toLowerCase();
                                    } else {
                                        auditLog('login-country-rejected', 'user', { username: user.username, country: country || null, valid: countryNames }, 'anonymous');
                                        return json(res, 400, { error: 'Please select a valid country' });
                                    }
                                } else {
                                    const idxn = countryNamesLower.indexOf(countryLower);
                                    if (idxn >= 0) country = countryNames[idxn];
                                }
                            }
                        }

                // ---- Student single-device lock ------------------------------
                // One account on one device at a time, and one account per
                // device, so a student's credentials cannot be handed around.
                // Runs only for students, and only once the password is known
                // good. Sessions without a device id (pre-rollout) are ignored.
                if (user.role === 'student' && deviceId) {
                    const lock = deviceLockConfig();
                    if (lock.enabled) {
                        const conflicts = deviceLockConflicts(user.username, deviceId, lock.idleMs);
                        const accountHit = conflicts.accountElsewhere.length > 0;
                        const deviceHit = conflicts.deviceElsewhere.length > 0;
                        if (accountHit || deviceHit) {
                            const scope = accountHit ? 'account' : 'device';
                            const msg = accountHit
                                ? 'This account is already signed in on another device. Please sign out there first, then sign in here.'
                                : 'This device is already signed in with another student account. Please sign out on this device first, then sign in here.';
                            if (lock.mode === 'force') {
                                // Release the other device(s) first, then let
                                // this one in. Tell them so their tab clears at
                                // once instead of on the next request.
                                const otherUsers = new Set();
                                for (const t of conflicts.deviceElsewhere) { const s = sessions.get(t); if (s) otherUsers.add(s.username); }
                                const removed = revokeSessionTokens(conflicts.accountElsewhere.concat(conflicts.deviceElsewhere));
                                if (conflicts.accountElsewhere.length) pushSessionRevoked(user.username);
                                for (const u of otherUsers) pushSessionRevoked(u);
                                auditLog('login-device-replaced', 'user', { username: user.username, deviceId: deviceId.slice(0, 12), scope, removed }, user.username);
                                recordLoginEvent(req, { username: user.username, role: user.role, outcome: 'success', reason: 'replaced-' + scope, deviceId });
                            } else {
                                auditLog('login-blocked', 'user', { username: user.username, deviceId: deviceId.slice(0, 12), scope }, user.username);
                                recordLoginEvent(req, { username: user.username, role: user.role, outcome: 'blocked', reason: scope, deviceId });
                                return json(res, 409, { error: msg, code: 'SESSION_CONFLICT', scope });
                            }
                        }
                    }
                }

                user.lastLogin = new Date().toISOString();
                storedUser.lastLogin = user.lastLogin;
                // Main admin stays global — never set/overwrite country. Others get country from login.
                if (!hasAdminPrivileges(user) && country) {
                    if (!user.country) user.country = country;
                    if (user.country !== country) user.country = country;
                }
                saveDB(); // debounced, non-blocking — never hold up the login response with a 9MB rewrite

                // Ensure studentId is present for student users
                if (user.role === 'student' && !user.studentId) {
                    const student = findStudentByPhone(user.username)
                        || findStudentById(user.username)
                        || findStudentByEmail(user.username);
                    if (student) user.studentId = student.id;
                }

                // Strip password before sending to client
                const safeUser = { ...user };
                delete safeUser.password;
                delete safeUser.warned1;
                delete safeUser.warned2;

                // Owner and admin both have full privileges, so both can sign in
                // and keep working while maintenance mode is active. The bypass
                // cookie lets them refresh / reload the app past the maintenance
                // page and call data APIs.
                if (user.role === 'admin' || user.role === 'owner' || user.isOwner === true) safeUser.mt_bypass = issueMaintenanceBypass(user.username);

                // Server-verified session token for ALL authenticated API calls.
                safeUser.session_token = issueSession(user.username, { deviceId, ip: clientIp(req), country: requestCountryCode(req) });

                loginRateSuccess(req, input);
                auditLog('login', 'user', { username: user.username, role: user.role }, user.username);
                recordLoginEvent(req, { username: user.username, role: user.role, outcome: 'success', deviceId });

                // Include the live terms version so the client can decide whether
                // the terms modal is needed without downloading the full (1+ MB)
                // branding record on every sign-in.
                const _brandingSetting = settingRecord('branding');
                const _brandingHolder = _brandingSetting && _brandingSetting.value && typeof _brandingSetting.value === 'object' ? _brandingSetting.value : _brandingSetting;
                const _liveTermsVersion = _brandingHolder && _brandingHolder.termsContent ? (_brandingHolder.termsVersion || 1) : 0;

                json(res, 200, { user: safeUser, termsVersion: _liveTermsVersion });
            } catch (e) { process.stderr.write('LOGIN_ERROR: ' + (e && e.stack || e) + '\n'); json(res, 500, { error: 'Login failed' }); }
        });
        return true;
    }

    // POST /api/hash â€” SHA-256 hashing (for phones where crypto.subtle is unavailable)
    if (parts.length === 2 && parts[1] === 'hash' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const parsed = JSON.parse(body);
                // "password" is the original field name; "value" is accepted as
                // well so that any string can be hashed (document hashes).
                const input = parsed && parsed.value !== undefined ? parsed.value : (parsed ? parsed.password : undefined);
                if (input === undefined || input === null) return json(res, 400, { error: 'Missing password' });
                const hash = crypto.createHash('sha256').update(String(input), 'utf8').digest('hex');
                json(res, 200, { hash });
            } catch { json(res, 400, { error: 'Invalid JSON' }); }
        });
        return true;
    }

    // GET /api/fee-gate — read effective fee-gate config (admin: full; coordinator: own region only)
    if (parts.length === 2 && parts[1] === 'fee-gate' && req.method === 'GET') {
        const fgUser = getRequestUser(req);
        if (!fgUser) return json(res, 401, { error: 'Not authenticated' });
        const rec = (db.settings || []).find(s => s.key === 'feeGate');
        const cfg = rec ? (rec.value || rec) : { enabled: false };
        if (hasAdminPrivileges(fgUser)) return json(res, 200, { ok: true, config: cfg });
        if (fgUser.role === 'coordinator') {
            const rid = fgUser.user.regionId || '';
            const regions = (cfg && cfg.regions) || {};
            return json(res, 200, { ok: true, mode: cfg.mode || 'global', regionId: rid, region: regions[rid] || null, global: { enabled: !!(cfg && cfg.enabled), amount: (cfg && cfg.amount) || 0, day: (cfg && cfg.day) ?? 1, time: (cfg && cfg.time) || '12:00', tabs: (cfg && cfg.tabs) || {} } });
        }
        return json(res, 403, { error: 'Forbidden' });
    }

    // PUT /api/fee-gate — save fee-gate config (admin: full; coordinator: own region only)
    if (parts.length === 2 && parts[1] === 'fee-gate' && req.method === 'PUT') {
        const fgUser = getRequestUser(req);
        if (!fgUser) return json(res, 401, { error: 'Not authenticated' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const data = JSON.parse(body);
                let rec = (db.settings || []).find(s => s.key === 'feeGate');
                if (!rec) { rec = { key: 'feeGate' }; db.settings.push(rec); }
                const cur = rec.value || rec;
                const cleanTabs = (t) => {
                    const known = ['courses', 'exams', 'quizzes', 'discussions', 'live', 'notes'];
                    const out = {};
                    known.forEach(k => { out[k] = !(t && t[k] === false); });
                    return out;
                };
                const cleanRegion = (r) => ({
                    enabled: !!r.enabled,
                    amount: Math.max(0, Number(r.amount) || 0),
                    day: [0, 1, 2, 3, 4, 5, 6].includes(Number(r.day)) ? Number(r.day) : 1,
                    time: /^\d{2}:\d{2}$/.test(String(r.time || '')) ? String(r.time) : '12:00',
                    tabs: cleanTabs(r.tabs),
                    scope: ['all', 'selected', 'except'].includes(r.scope) ? r.scope : 'all',
                    overrides: (r.overrides && typeof r.overrides === 'object') ? r.overrides : {}
                });
                if (hasAdminPrivileges(fgUser)) {
                    const next = { key: 'feeGate' };
                    if (data && typeof data === 'object' && ('enabled' in data || 'amount' in data || 'tabs' in data) && !data.regions && data.mode === undefined) {
                        Object.assign(next, cur, cleanRegion({ ...cur, ...data }), { key: 'feeGate' });
                        delete next.regions;
                    } else {
                        next.enabled = !!data.enabled;
                        next.amount = Math.max(0, Number(data.amount) || 0);
                        next.day = [0, 1, 2, 3, 4, 5, 6].includes(Number(data.day)) ? Number(data.day) : 1;
                        next.time = /^\d{2}:\d{2}$/.test(String(data.time || '')) ? String(data.time) : '12:00';
                        next.tabs = cleanTabs(data.tabs);
                        next.scope = ['all', 'selected', 'except'].includes(data.scope) ? data.scope : 'all';
                        next.overrides = (data.overrides && typeof data.overrides === 'object') ? data.overrides : {};
                        next.mode = data.mode === 'per-region' ? 'per-region' : 'global';
                        next.regions = {};
                        Object.entries((data.regions && typeof data.regions === 'object') ? data.regions : {}).forEach(([rid, r]) => { next.regions[String(rid)] = cleanRegion(r || {}); });
                    }
                    rec.value = next;
                    saveDB();
                    auditLog('fee-gate', 'settings', { by: fgUser.username }, fgUser.username);
                    broadcastEvent('db-change', { store: 'settings' });
                    return json(res, 200, { ok: true });
                }
                if (fgUser.role === 'coordinator') {
                    const rid = fgUser.user.regionId || '';
                    if (!rid) return json(res, 403, { error: 'No region assigned' });
                    const regions = (cur.regions && typeof cur.regions === 'object') ? { ...cur.regions } : {};
                    regions[rid] = cleanRegion(data || {});
                    const next = { ...cur, regions, mode: 'per-region', key: 'feeGate' };
                    rec.value = next;
                    saveDB();
                    auditLog('fee-gate-region', 'settings', { region: rid, by: fgUser.username }, fgUser.username);
                    broadcastEvent('db-change', { store: 'settings' });
                    return json(res, 200, { ok: true, regionId: rid });
                }
                return json(res, 403, { error: 'Forbidden' });
            } catch (e) { return json(res, 400, { error: 'Invalid request' }); }
        });
        return true;
    }

    // GET /api/lesson-pacing — per-course pace configuration for the caller's
    // scope. Admins see everything; country coordinators see their country and
    // its regions/centers/students; regional coordinators see their region,
    // its centers/students, plus the country course defaults they inherit.
    if (parts.length === 2 && parts[1] === 'lesson-pacing' && req.method === 'GET') {
        const lpUser = getRequestUser(req);
        if (!lpUser) return json(res, 401, { error: 'Not authenticated' });
        const role = pacingRoleOf(lpUser);
        if (!role) return json(res, 403, { error: 'Forbidden' });
        const scopeInfo = pacingScopeInfo(lpUser, role);
        const cfg = dripEngine.dripPaceConfig(db);
        const courses = (db.courses || []).filter(Boolean).map(c => ({
            id: String(c.id),
            code: c.code || '',
            name: c.name || '',
            order: c.order == null ? null : c.order,
            dripDaysBetween: c.dripDaysBetween == null || c.dripDaysBetween === '' ? null : c.dripDaysBetween,
            dripPaceUnit: c.dripPaceUnit === 'hours' ? 'hours' : 'days',
            defaultPace: dripEngine.dripCoursePace(c)
        })).sort((a, b) => {
            const ao = a.order == null ? 9999 : Number(a.order);
            const bo = b.order == null ? 9999 : Number(b.order);
            return ao - bo || String(a.code).localeCompare(String(b.code));
        });
        return json(res, 200, {
            ok: true,
            role: role,
            scope: scopeInfo,
            config: pacingFilterConfig(cfg, role, scopeInfo),
            options: pacingOptionsFor(role, scopeInfo),
            courses: courses
        });
    }

    // PUT /api/lesson-pacing — set or clear one course pace at one scope.
    // Body: { scope, scopeId?, courseId, value?, unit?, clear? }
    // `scope: course` edits the admin-owned course default. Coordinators may
    // never write the course default or another country's records.
    if (parts.length === 2 && parts[1] === 'lesson-pacing' && req.method === 'PUT') {
        const lpUser = getRequestUser(req);
        if (!lpUser) return json(res, 401, { error: 'Not authenticated' });
        const role = pacingRoleOf(lpUser);
        if (!role) return json(res, 403, { error: 'Forbidden' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const data = JSON.parse(body || '{}');
                const scope = String(data.scope || '');
                const courseId = String(data.courseId || '').trim();
                if (!courseId) return json(res, 400, { error: 'courseId required' });
                const course = (db.courses || []).find(c => c && String(c.id) === courseId);
                if (!course) return json(res, 404, { error: 'Course not found' });
                const clearing = !!data.clear || data.value === null || data.value === undefined || String(data.value).trim() === '';

                if (scope === 'course') {
                    if (!hasAdminPrivileges(lpUser)) return json(res, 403, { error: 'Only an administrator can change the course default' });
                    let pace = null;
                    if (!clearing) {
                        pace = dripEngine.dripNormalizePace(data.value, data.unit);
                        if (!pace) return json(res, 400, { error: 'Pace must be between 0 and 60 days (or 1,440 hours)' });
                    }
                    if (pace) {
                        course.dripDaysBetween = pace.ms / 86400000;
                        course.dripPaceUnit = pace.unit;
                    } else {
                        course.dripDaysBetween = null;
                        course.dripPaceUnit = null;
                    }
                    course.updatedAt = new Date().toISOString();
                    saveDB();
                    try { broadcastEvent('db-change', { store: 'courses' }); } catch (e) {}
                    auditLog('lesson-pacing-course', 'course', { courseId: courseId, value: pace ? pace.value : null, unit: pace ? pace.unit : null }, lpUser.username);
                    return json(res, 200, { ok: true, scope: 'course', courseId: courseId, pace: pace });
                }

                if (!['country', 'region', 'center', 'student'].includes(scope)) {
                    return json(res, 400, { error: 'Unknown pacing scope' });
                }
                const canonical = pacingCanonicalScope(scope, data.scopeId);
                if (!canonical) return json(res, 404, { error: 'Pacing scope record not found' });
                if (!pacingCanEdit(lpUser, role, scope, canonical)) return json(res, 403, { error: 'Outside your pacing scope' });
                let pace = null;
                if (!clearing) {
                    pace = dripEngine.dripNormalizePace(data.value, data.unit);
                    if (!pace) return json(res, 400, { error: 'Pace must be between 0 and 60 days (or 1,440 hours)' });
                }
                const level = scope === 'country' ? 'countries' : scope === 'region' ? 'regions' : scope === 'center' ? 'centers' : 'students';
                const cfg = dripEngine.dripPaceConfig(db);
                if (clearing) {
                    if (cfg[level][canonical.id]) {
                        delete cfg[level][canonical.id][courseId];
                        if (!Object.keys(cfg[level][canonical.id]).length) delete cfg[level][canonical.id];
                    }
                } else {
                    cfg[level][canonical.id] = cfg[level][canonical.id] || {};
                    cfg[level][canonical.id][courseId] = { value: pace.value, unit: pace.unit };
                }
                pacingSaveConfig(cfg, lpUser);
                auditLog('lesson-pacing', 'settings', { scope: scope, scopeId: canonical.id, courseId: courseId, value: pace ? pace.value : null, unit: pace ? pace.unit : null, clear: clearing }, lpUser.username);
                return json(res, 200, { ok: true, scope: scope, scopeId: canonical.id, courseId: courseId, pace: pace });
            } catch (e) {
                return json(res, 400, { error: 'Invalid request' });
            }
        });
        return true;
    }

    // POST /api/change-password — self-service password change (any authenticated user, own account only)
    if (parts.length === 2 && parts[1] === 'change-password' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const authUser = getRequestUser(req);
                if (!authUser || !authUser.user) return json(res, 401, { error: 'Not authenticated' });
                const { currentPw, newPw } = JSON.parse(body);
                if (!currentPw || !newPw) return json(res, 400, { error: 'Enter current and new password' });
                if (String(newPw).length < 8) return json(res, 400, { error: 'New password must be at least 8 characters' });
                const user = (db.users || []).find(u => u.username === authUser.username);
                if (!user) return json(res, 404, { error: 'Account not found' });
                const okCurrent = verifyPassword(currentPw, user.password) || user.password === currentPw;
                if (!okCurrent) return json(res, 403, { error: 'Current password is incorrect' });
                if (currentPw === newPw) return json(res, 400, { error: 'New password must differ from current' });
                user.password = hashPassword(newPw);
                delete user.mustChangePassword;
                saveDB();
                const revoked = revokeUserSessions(user.username, requestToken(req));
                auditLog('change-password', 'user', { username: user.username, revoked }, user.username);
                return json(res, 200, { ok: true, revoked });
            } catch { return json(res, 400, { error: 'Invalid request' }); }
        });
        return true;
    }

    // ---- Owner-only security actions -------------------------------------
    // The owner (the author of the system) is the only account that can run
    // these. They exist because the whole database was once downloadable by
    // anyone, which also exposed the live session tokens.
    if (parts.length === 3 && parts[1] === 'owner' && parts[2] === 'revoke-sessions' && req.method === 'POST') {
        const authUser = getRequestUser(req);
        if (!isOwnerUser(authUser)) return json(res, 403, { error: 'Only the owner can do this' });
        let count = 0;
        try {
            count = sessions.size;
            sessions.clear();
            for (const f of [SESSION_FILE, '/data/sessions.json']) {
                try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
            }
            auditLog('revoke-sessions', 'security', { revoked: count }, authUser.username);
            return json(res, 200, { ok: true, revoked: count, message: count + ' session(s) revoked. Everyone must sign in again.' });
        } catch (e) {
            return json(res, 500, { error: e.message || 'Could not revoke sessions' });
        }
    }
    if (parts.length === 3 && parts[1] === 'owner' && parts[2] === 'require-password-reset' && req.method === 'POST') {
        const authUser = getRequestUser(req);
        if (!isOwnerUser(authUser)) return json(res, 403, { error: 'Only the owner can do this' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const parsed = JSON.parse(body || '{}');
                const scope = String(parsed.scope || 'students');
                const only = String(parsed.username || '').trim();
                const users = db.users || [];
                const flagged = [];
                for (const u of users) {
                    if (scope === 'students' && u.role !== 'student') continue;
                    if (scope === 'staff' && u.role === 'student') continue;
                    if (only && String(u.username || '').toLowerCase() !== only.toLowerCase()) continue;
                    u.mustChangePassword = true;
                    flagged.push(u);
                }
                saveDB();
                // A flagged account may have a stolen session: end it now, so
                // the next sign-in is forced through the new password. The
                // owner's own session is kept (the owner is never locked out
                // of the screen they are using).
                let revoked = 0;
                for (const u of flagged) {
                    if (isOwnerUser(u)) continue;
                    revoked += revokeUserSessions(u.username, '');
                }
                auditLog('require-password-reset', 'user', { scope, only, count: flagged.length, revoked }, authUser.username);
                return json(res, 200, { ok: true, count: flagged.length, revoked });
            } catch { return json(res, 400, { error: 'Invalid request' }); }
        });
        return true;
    }
    if (parts.length === 3 && parts[1] === 'owner' && parts[2] === 'login-rate' && req.method === 'GET') {
        const authUser = getRequestUser(req);
        if (!authUser || !hasAdminPrivileges(authUser)) return json(res, 403, { error: 'Admin access required' });
        const now = Date.now();
        const ips = [];
        for (const [ip, rec] of loginAttempts.entries()) {
            if (rec.blockedUntil && rec.blockedUntil <= now && (now - (rec.windowStart || 0) > LOGIN_WINDOW_MS)) continue;
            ips.push({ ip, count: rec.count || 0, blockedUntil: rec.blockedUntil || 0, blocked: !!(rec.blockedUntil && rec.blockedUntil > now) });
        }
        const identifiers = [];
        for (const [key, rec] of loginIdAttempts.entries()) {
            if (rec.blockedUntil && rec.blockedUntil <= now && (now - (rec.windowStart || 0) > LOGIN_WINDOW_MS)) continue;
            const [ip, ...rest] = String(key).split('::');
            identifiers.push({ ip, identifier: rest.join('::'), count: rec.count || 0, blockedUntil: rec.blockedUntil || 0, blocked: !!(rec.blockedUntil && rec.blockedUntil > now) });
        }
        return json(res, 200, { ok: true, now, limits: { LOGIN_MAX_ATTEMPTS, LOGIN_ID_MAX_ATTEMPTS, LOGIN_WINDOW_MS, LOGIN_BLOCK_MS }, ips, identifiers });
    }
    if (parts.length === 4 && parts[1] === 'owner' && parts[2] === 'login-rate' && parts[3] === 'reset' && req.method === 'POST') {
        const authUser = getRequestUser(req);
        if (!authUser || !hasAdminPrivileges(authUser)) return json(res, 403, { error: 'Admin access required' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const parsed = JSON.parse(body || '{}');
                const ip = String(parsed.ip || '').trim();
                const identifier = String(parsed.identifier || parsed.username || '').trim().toLowerCase();
                const all = !!parsed.all || (!ip && !identifier);
                let cleared = 0;
                if (all) {
                    cleared = loginAttempts.size + loginIdAttempts.size;
                    loginAttempts.clear();
                    loginIdAttempts.clear();
                } else {
                    if (ip) { if (loginAttempts.delete(ip)) cleared++; }
                    if (ip && identifier) {
                        const k = `${ip}::${identifier.slice(0,120)}`;
                        if (loginIdAttempts.delete(k)) cleared++;
                    } else if (ip) {
                        for (const key of [...loginIdAttempts.keys()]) {
                            if (String(key).startsWith(ip + '::')) { loginIdAttempts.delete(key); cleared++; }
                        }
                    } else if (identifier) {
                        for (const key of [...loginIdAttempts.keys()]) {
                            if (String(key).endsWith('::' + identifier.slice(0,120))) { loginIdAttempts.delete(key); cleared++; }
                        }
                    }
                }
                auditLog('login-rate-reset', 'security', { ip: ip || null, identifier: identifier || null, all, cleared }, authUser.username);
                return json(res, 200, { ok: true, cleared });
            } catch { return json(res, 400, { error: 'Invalid request' }); }
        });
        return true;
    }

    if (parts.length === 3 && parts[1] === 'owner' && parts[2] === 'encrypt-secrets' && req.method === 'POST') {
        const authUser = getRequestUser(req);
        if (!isOwnerUser(authUser)) return json(res, 403, { error: 'Only the owner can do this' });
        if (!ENC_KEY) return json(res, 400, { error: 'Set DATA_ENCRYPTION_KEY in the environment first, then run this.' });
        let changed = 0;
        const SECRET_RE = /^(consumerKey|consumerSecret|passkey|apiKey|secret|password|token|passcode|pin)$/i;
        const walk = (o) => {
            if (!o || typeof o !== 'object') return;
            for (const k of Object.keys(o)) {
                const v = o[k];
                if (typeof v === 'string' && SECRET_RE.test(k) && v && !v.startsWith('enc:')) {
                    o[k] = encryptSecret(v);
                    changed++;
                } else if (v && typeof v === 'object') walk(v);
            }
        };
        for (const rec of (db.settings || [])) {
            if (!rec) continue;
            const v = rec.value || rec;
            if (v && typeof v === 'object') walk(v);
        }
        saveDB();
        auditLog('encrypt-secrets', 'settings', { changed }, authUser.username);
        return json(res, 200, { ok: true, changed });
    }
    // POST /api/reset-password — decentralized, country-aware password reset.
    //   - Overall admin: may reset ANY user's password (coordinator or student).
    //   - Country coordinator: may reset their OWN password, and the password of
    //     any STUDENT who resolves to their own country (student.country, or via
    //     study center -> region). Students of other countries are rejected.
    //   - Body: { username, newPassword }  OR  { username, resetToAdmission: true }
    //     (resetToAdmission sets the student's password to their admission number).
    // The users store itself stays write-blocked for non-admins; this is the
    // only sanctioned path, so decentralization never widens the attack surface.
    if (parts.length === 2 && parts[1] === 'reset-password' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const authUser = getRequestUser(req);
                if (!authUser || !authUser.user) return json(res, 401, { error: 'Not authenticated' });
                const parsed = JSON.parse(body);
                const username = parsed && parsed.username ? String(parsed.username).trim() : '';
                const newPassword = parsed && parsed.newPassword ? String(parsed.newPassword) : '';
                const resetToAdmission = !!(parsed && parsed.resetToAdmission);
                if (!username) return json(res, 400, { error: 'Enter the account username' });
                if (!resetToAdmission && newPassword.length < 8) return json(res, 400, { error: 'New password must be at least 8 characters' });
                const isAdmin = hasAdminPrivileges(authUser);
                const scope = countryScopeOf(authUser);
                if (!isAdmin && !scope) return json(res, 403, { error: 'Only admins and country administrators may reset passwords' });
                let target = (db.users || []).find(u => u.username === username || u.studentId === username || u.phone === username);
                if (!target) {
                    // The learner's account was never created (a registration or
                    // approval that did not complete). Create it now so the
                    // reset succeeds and the student can sign in afterwards.
                    const st = (db.students || []).find(s => s && (String(s.phone) === username || String(s.admissionNumber) === username || String(s.id) === username));
                    const stStatus = st ? String(st.status || '').toLowerCase() : '';
                    if (st && st.phone && st.admissionNumber && !st.testAccount && LOGIN_STUDENT_STATUSES.has(stStatus)) {
                        if (!isAdmin) {
                            const tCountry = recordCountryOf('students', st);
                            if (tCountry !== scope) return json(res, 403, { error: 'You may only reset passwords for students of your own country' });
                        }
                        target = ensureStudentLoginAccount(st);
                        if (!target) {
                            target = { username: String(st.phone).trim(), password: '', name: st.name || '', role: 'student', status: 'active', studentId: st.id, createdAt: new Date().toISOString() };
                            db.users.push(target);
                        }
                    }
                }
                if (!target) return json(res, 404, { error: 'Account not found' });
                // The main admin account is the recovery key to the whole CMS.
                // Only the owner may reset it; other admins keep their existing
                // powers over ordinary accounts.
                if (isPrimaryAdminUsername(target.username) && !isOwnerUser(authUser)) {
                    return json(res, 403, { error: 'Only the owner can reset the admin password' });
                }
                if (!isAdmin && target.username !== authUser.username) {
                    // Coordinator resetting someone else: they may ONLY reset a
                    // student of their OWN country, and only via country-scoping.
                    if (target.role !== 'student') return json(res, 403, { error: 'You may only reset passwords for students of your country' });
                    const student = (db.students || []).find(s => String(s.id) === String(target.studentId) || s.phone === target.username || s.email === target.username || (s.admissionNumber && s.admissionNumber === target.username));
                    const tCountry = recordCountryOf('students', student || {});
                    if (tCountry !== scope) return json(res, 403, { error: 'You may only reset passwords for students of your own country' });
                }
                let finalPw = newPassword;
                if (resetToAdmission) {
                    const student = (db.students || []).find(s => String(s.id) === String(target.studentId) || s.phone === target.username || s.email === target.username || (s.admissionNumber && s.admissionNumber === target.username));
                    if (!student || !student.admissionNumber) return json(res, 400, { error: 'Student has no admission number to reset to' });
                    finalPw = String(student.admissionNumber);
                }
                target.password = hashPassword(finalPw);
                delete target.mustChangePassword;
                target.status = 'active';
                saveDB();
                // A reset is how a compromised account is recovered, so every
                // existing session for it ends. A user changing their OWN
                // password keeps the session they are using.
                const self = String(target.username).toLowerCase() === String(authUser.username).toLowerCase();
                const revoked = revokeUserSessions(target.username, self ? requestToken(req) : '');
                auditLog('reset-password', 'user', { username: target.username, method: resetToAdmission ? 'to-admission' : 'custom', revoked, owner: isOwnerUser(authUser) }, authUser.username);
                return json(res, 200, { ok: true, resetToAdmission, revoked });
            } catch { return json(res, 400, { error: 'Invalid request' }); }
        });
        return true;
    }

    // POST /api/terms-accept — any authenticated user records their OWN
    // acceptance of the current Terms & Conditions. The server stamps only
    // termsAccepted/termsAcceptedAt/termsVersion on the caller's own user
    // record — no generic users-store write is ever exposed to non-admins.
    // The version stored is the one the gates compute client-side
    // (termsContent ? (termsVersion || 1) : 0), so a mismatch after a fresh
    // browser / device is impossible once accepted at the current version.
    if (parts.length === 2 && parts[1] === 'terms-accept' && req.method === 'POST') {
        try {
            const authUser = getRequestUser(req);
            if (!authUser || !authUser.user) return json(res, 401, { error: 'Not authenticated' });
            const rec = (db.settings || []).find(s => s.key === 'branding');
            const branding = rec ? (rec.value || rec) : null;
            const termsVersion = branding && branding.termsContent ? (branding.termsVersion || 1) : 0;
            const userRec = (db.users || []).find(u => String(u.username) === String(authUser.username));
            if (!userRec) return json(res, 404, { error: 'Account not found' });
            userRec.termsAccepted = true;
            userRec.termsAcceptedAt = new Date().toISOString();
            userRec.termsVersion = termsVersion;
            saveDB();
            auditLog('terms-accepted', 'user', { username: userRec.username, termsVersion }, userRec.username);
            return json(res, 200, { ok: true, termsVersion });
        } catch { return json(res, 400, { error: 'Invalid request' }); }
    }

    // POST /api/student/lang — the caller's OWN content-language preference
    // (en / sw) for notes, lessons and videos. Like /api/terms-accept this
    // stamps ONE field on the caller's own login record, so no generic
    // users-store write is ever reachable from the browser. The value comes
    // back in the login response, so the choice follows the learner to
    // another device without an extra request.
    if (parts.length === 3 && parts[1] === 'student' && parts[2] === 'lang' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const authUser = getRequestUser(req);
                if (!authUser || !authUser.user) return json(res, 401, { error: 'Not authenticated' });
                let parsed = {};
                try { parsed = JSON.parse(body || '{}') || {}; } catch (e) { parsed = {}; }
                const lang = String(parsed.lang || parsed.langPref || '').toLowerCase() === 'sw' ? 'sw' : 'en';
                const userRec = (db.users || []).find(u => String(u.username) === String(authUser.username));
                if (!userRec) return json(res, 404, { error: 'Account not found' });
                userRec.langPref = lang;
                saveDB();
                return json(res, 200, { ok: true, langPref: lang });
            } catch (e) { return json(res, 400, { error: 'Invalid request' }); }
        });
        return true;
    }

    // GET /api/public-contact — admin phone for login screen (public, no secrets)
    if (parts.length === 2 && parts[1] === 'public-contact' && req.method === 'GET') {
        try {
            return json(res, 200, { phone: getContactPhone() });
        } catch { return json(res, 200, { phone: '' }); }
    }

    // Google Translate HTML-escapes its output (&amp;, &#39;, &quot; ...). Convert
// those back to real characters so the Swahili reads naturally in the UI.
function decodeHtmlEntities(s) {
    return String(s == null ? '' : s)
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&');
}

// GET /api/translate — lightweight provider self-test (also used to confirm
    // the route is reachable without spending a translation call).
    if (parts.length === 2 && parts[1] === 'translate' && req.method === 'GET') {
        const s = db.settings ? (db.settings.find(x => x && x.key === 'translation') || {}) : {};
        const v = s.value && typeof s.value === 'object' ? s.value : s;
        const out = { ok: true, provider: v.provider || 'mymemory', libreUrlConfigured: !!(v.libreUrl || process.env.LIBRETRANSLATE_URL), googleKeyConfigured: !!(v.googleApiKey || process.env.TRANSLATE_API_KEY) };
        // For a signed-in staff member, also run a tiny LIVE probe so the
        // administrator can see whether the provider is really reachable from
        // this server (the free provider sometimes refuses a hosting IP). The
        // probe is only run for staff, so it cannot be used to burn the quota.
        req._asyncApi = true;
        (async () => {
            try {
                const who = getRequestUser(req);
                if (who && who.user && who.role !== 'student') {
                    const probeUrl = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent('Hello') + '&langpair=en|sw';
                    try {
                        const pr = await fetch(probeUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NETFoundation/1.0)' }, signal: AbortSignal.timeout(15000) });
                        const pj = await pr.json().catch(() => null);
                        const pt = pj && pj.responseData && pj.responseData.translatedText;
                        out.live = pt ? String(pt).slice(0, 40) : '';
                        out.liveOk = !!pt;
                        if (!pt) out.liveError = 'provider answered without a translation: ' + String(pj && (pj.responseDetails || pj.quotaFinished || 'unknown')).slice(0, 120);
                    } catch (pe) {
                        out.liveOk = false;
                        out.liveError = 'cannot reach the provider: ' + String(pe && (pe.message || pe)).slice(0, 120);
                    }
                }
            } catch (e) {}
            json(res, 200, out);
        })();
        return;
    }

    // Free fallback: Google's unofficial GTX endpoint needs no key and is not
    // subject to MyMemory's daily quota. It is undocumented and may be blocked
    // by some hosting IPs, so it is only used when the primary provider fails.
    async function translateWithGoogleUnofficial(texts, target) {
        const want = target === 'en' ? 'en' : 'sw';
        const sl = want === 'sw' ? 'en' : 'sw';
        const out = [];
        for (const t of texts) {
            const s = String(t == null ? '' : t);
            if (!s.trim()) { out.push(''); continue; }
            const chunks = [];
            let rest = s;
            while (rest.length > 3000) {
                let cut = rest.lastIndexOf(' ', 3000);
                if (cut < 1500) cut = 3000;
                chunks.push(rest.slice(0, cut));
                rest = rest.slice(cut).replace(/^[ \t]+/, '');
            }
            if (rest) chunks.push(rest);
            let combined = '';
            for (const c of chunks) {
                const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' + sl + '&tl=' + want + '&dt=t&q=' + encodeURIComponent(c);
                const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(25000) });
                if (!r.ok) throw new Error('google-free http ' + r.status);
                const data = await r.json();
                const piece = (Array.isArray(data) && Array.isArray(data[0])) ? data[0].map(x => (x && x[0]) || '').join('') : '';
                if (!piece.trim()) throw new Error('google-free empty');
                combined += (combined ? ' ' : '') + piece.trim();
                await new Promise(r => setTimeout(r, 200));
            }
            out.push(combined);
        }
        return { ok: true, translations: out, failedChunks: 0, totalChunks: texts.length };
    }

    // Shared translation helper. The interactive endpoint and the bulk
    // "translate every note" job both use it, so both speak to the same
    // provider with the same chunking rules.
    // Returns { ok, translations, error, message, failedChunks, totalChunks }.
    async function translateTextListServer(texts, target, opts) {
        const conf = opts || {};
        const wantConcurrency = Math.max(1, Math.min(6, Number(conf.concurrency) || 4));
        const wantDelayMs = Math.max(0, Math.min(10000, Number(conf.delayMs) || 0));
        const wantRetries = Math.max(0, Math.min(6, conf.retries === undefined ? 1 : Number(conf.retries)));
        const deadline = Number(conf.deadline) || 0;
        const setting = db.settings ? (db.settings.find(s => s && s.key === 'translation') || {}) : {};
        const trVal = setting && (setting.value && typeof setting.value === 'object') ? setting.value : setting;
        const key = (trVal && trVal.googleApiKey) || process.env.TRANSLATE_API_KEY || '';
        const provider = String((trVal && trVal.provider) || process.env.TRANSLATE_PROVIDER || 'free').toLowerCase();
        const want = target === 'en' ? 'en' : 'sw';
        const list = (texts || []).map(t => String(t == null ? '' : t));
        if (!list.some(t => t.trim())) return { ok: true, translations: list.map(() => ''), failedChunks: 0, totalChunks: 0 };
        if (provider === 'google' && key) {
            try {
                const r = await fetch('https://translation.googleapis.com/language/translate/v2?key=' + encodeURIComponent(key), {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ q: list, target: want, source: want === 'sw' ? 'en' : 'sw', format: 'text' }),
                    signal: AbortSignal.timeout(25000)
                });
                if (!r.ok) return { ok: false, error: 'upstream_error', message: 'Google rejected the request (http ' + r.status + ').' };
                const out = await r.json();
                const data = (out && out.data && out.data.translations) || [];
                return { ok: true, translations: data.map(d => decodeHtmlEntities(String(d.translatedText || ''))), failedChunks: 0, totalChunks: list.length };
            } catch (e) {
                return { ok: false, error: 'network_error', message: 'Could not reach Google Translate: ' + String(e && e.message || e).slice(0, 120) };
            }
        }
        // Free providers: try the keyless Google endpoint first (it is not
        // subject to MyMemory's daily quota and is the default), then fall
        // back to MyMemory.
        let lastError = '';
        let freeErr = '';
        try {
            const fb = await translateWithGoogleUnofficial(list, want);
            if (fb && fb.ok) return fb;
            freeErr = (fb && (fb.message || fb.error)) || 'no result';
        } catch (fe) {
            freeErr = String(fe && (fe.message || fe)).slice(0, 160);
        }
        if (freeErr) lastError = (lastError ? lastError + ' | ' : '') + 'google-free: ' + freeErr;
        try {
            const pair = want === 'sw' ? 'en|sw' : 'sw|en';
            const MEM_CHUNK = 450;
            const chunkText = (txt) => {
                const s = String(txt == null ? '' : txt);
                if (!s.trim()) return [''];
                if (s.length <= MEM_CHUNK) return [s];
                const out = [];
                let rest = s;
                while (rest.length > MEM_CHUNK) {
                    let cut = rest.lastIndexOf(' ', MEM_CHUNK);
                    if (cut < MEM_CHUNK * 0.5) cut = rest.lastIndexOf('\n', MEM_CHUNK);
                    if (cut < MEM_CHUNK * 0.5) cut = MEM_CHUNK;
                    out.push(rest.slice(0, cut));
                    rest = rest.slice(cut).replace(/^[ \t]+/, '');
                }
                if (rest) out.push(rest);
                return out;
            };
            const chunks = [];
            const owners = [];
            list.forEach((t, i) => { chunkText(t).forEach(c => { chunks.push(c); owners.push(i); }); });
            const pieces = new Array(chunks.length).fill('');
            const myMemoryEmail = (trVal && trVal.contactEmail) || process.env.TRANSLATE_CONTACT_EMAIL || 'translation@netfoundation.ke';
            let quotaHit = false;
            let failed = 0;
            let cursor = 0;
            const fetchChunk = async (one) => {
                const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(one)}&langpair=${pair}&de=${encodeURIComponent(myMemoryEmail)}`;
                const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NETFoundation/1.0)' }, signal: AbortSignal.timeout(30000) });
                if (!r.ok) {
                    const err = new Error('provider answered http ' + r.status);
                    err.status = r.status;
                    throw err;
                }
                const out = await r.json();
                if (out && out.quotaFinished) { const e = new Error('quota'); e.quota = true; throw e; }
                const t = out && out.responseData && out.responseData.translatedText;
                const clean = t ? decodeHtmlEntities(String(t)).trim() : '';
                if (!clean) throw new Error('provider returned no translation');
                if (/MYMEMORY WARNING|INVALID|PLEASE SELECT|NO QUOTA|LIMIT/i.test(clean)) throw new Error(clean.slice(0, 90));
                return clean;
            };
            const worker = async () => {
                while (cursor < chunks.length && !quotaHit && (!deadline || Date.now() < deadline)) {
                    const k = cursor++;
                    const one = chunks[k];
                    if (!one.trim()) continue;
                    let lastChunkErr = '';
                    for (let attempt = 0; attempt <= wantRetries && !quotaHit; attempt++) {
                        try {
                            if (wantDelayMs) await new Promise(r => setTimeout(r, wantDelayMs));
                            pieces[k] = await fetchChunk(one);
                            lastChunkErr = '';
                            break;
                        } catch (e) {
                            lastChunkErr = String(e && (e.message || e)).slice(0, 160);
                            if (e && e.quota) { quotaHit = true; break; }
                            if (attempt < wantRetries) {
                                // 429 is the provider's rate limit: back off further
                                // instead of burning the remaining chunks on it.
                                const wait = (e && e.status === 429) ? (4000 * (attempt + 1)) : (700 * (attempt + 1));
                                await new Promise(r => setTimeout(r, wait));
                            }
                        }
                    }
                    if (lastChunkErr && !quotaHit) { failed++; lastError = lastChunkErr; }
                }
            };
            await Promise.all(Array.from({ length: Math.min(wantConcurrency, Math.max(1, chunks.length)) }, () => worker()));
            const missing = chunks.reduce((n, c, k) => n + ((c.trim() && !pieces[k]) ? 1 : 0), 0);
            if (quotaHit || missing) {
                // Try the keyless Google endpoint before giving up — it is
                // not subject to MyMemory's daily quota and often works from
                // hosting IPs that MyMemory has blocked.
                let fbErr = '';
                try {
                    const fb = await translateWithGoogleUnofficial(list, want);
                    if (fb && fb.ok) return fb;
                    fbErr = (fb && (fb.message || fb.error)) || 'no result';
                } catch (fe) {
                    fbErr = String(fe && (fe.message || fe)).slice(0, 160);
                }
                // Surface the fallback failure so the admin can see WHY neither
                // provider worked (blocked IP, captcha, etc.).
                lastError = (lastError ? lastError + ' | ' : '') + 'google-free: ' + (fbErr || 'failed');
            }
            if (quotaHit) return { ok: false, error: 'quota', message: 'The free translation service reached its daily limit. Try again later or add a Google key in Settings → Translation Provider.', failedChunks: failed, totalChunks: chunks.length };
            const missing2 = chunks.reduce((n, c, k) => n + ((c.trim() && !pieces[k]) ? 1 : 0), 0);
            if (missing2) {
                const outOfTime = deadline && Date.now() >= deadline && cursor < chunks.length;
                return { ok: false, error: outOfTime ? 'deadline' : 'partial', message: missing2 + ' of ' + chunks.length + ' part(s) could not be translated' + (lastError ? ' (' + lastError + ')' : ''), failedChunks: missing2, totalChunks: chunks.length, translations: [] };
            }
            const result = new Array(list.length).fill('');
            owners.forEach((owner, k) => { if (pieces[k]) result[owner] += (result[owner] ? ' ' : '') + pieces[k]; });
            return { ok: true, translations: result, failedChunks: 0, totalChunks: chunks.length };
        } catch (e) {
            try {
                const fb = await translateWithGoogleUnofficial(list, want);
                if (fb && fb.ok) return fb;
            } catch (fe) {}
            return { ok: false, error: 'upstream_error', message: 'No translation provider is available right now: ' + String(e && e.message || e).slice(0, 120) };
        }
    }

    // POST /api/notes/translate-all — administrator batch job.
    // Fills titleSw / contentSw for notes that have no Kiswahili copy yet.
    // It only ADDS fields; the English master, ids and every other column are
    // left untouched. Runs in time-boxed batches so a long library can be
    // translated across several calls without hitting the proxy timeout.
    if (parts.length === 3 && parts[1] === 'notes' && parts[2] === 'translate-all' && req.method === 'POST') {
        req._asyncApi = true;
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
            try {
                const u = getRequestUser(req);
                if (!u || !hasAdminPrivileges(u)) {
                    return json(res, 403, { ok: false, error: 'Only an administrator can run the bulk translation.' });
                }
                let p = {};
                try { p = JSON.parse(body || '{}') || {}; } catch { p = {}; }
                const overwrite = p.overwrite === true;
                const maxMs = Math.max(15000, Math.min(110000, Number(p.maxMs) || 55000));
                const limit = Math.max(1, Math.min(25, Number(p.limit) || 10));
                const onlyIds = Array.isArray(p.ids) && p.ids.length ? new Set(p.ids.map(String)) : null;
                const notes = db.notes || [];
                const pending = (n) => n && (!onlyIds || onlyIds.has(String(n.id))) && (overwrite || !String(n.contentSw || '').trim()) && String(n.content || '').trim();
                const targets = notes.filter(pending);
                const started = Date.now();
                const done = [];
                const failed = [];
                let quota = false;
                let lastError = '';
                for (const n of targets) {
                    if (done.length >= limit || Date.now() - started > maxMs) break;
                    const tr = await translateTextListServer([n.title || '', n.content || ''], 'sw', {
                        // One chunk at a time with a pause: the free provider
                        // answers 429 when several long notes are pushed at once.
                        concurrency: 1,
                        delayMs: Math.max(0, Math.min(5000, Number(p.paceMs) || 700)),
                        retries: 4,
                        // Let the current note finish, then stop before the proxy
                        // timeout instead of being cut off mid-request.
                        deadline: started + maxMs + 20000
                    });
                    if (!tr.ok) {
                        if (tr.error === 'quota') { quota = true; lastError = tr.message || ''; break; }
                        failed.push({ id: n.id, error: tr.message || tr.error || 'failed' });
                        if (tr.error === 'deadline' || Date.now() - started > maxMs) break;
                        continue;
                    }
                    const titleSw = String((tr.translations && tr.translations[0]) || '').trim();
                    const contentSw = String((tr.translations && tr.translations[1]) || '').trim();
                    if (titleSw) n.titleSw = titleSw;
                    if (contentSw) n.contentSw = contentSw;
                    n.translatedAt = new Date().toISOString();
                    done.push(n.id);
                    // Keep the lesson title in sync so the hub heading is Kiswahili too.
                    try {
                        if (n.lessonId && titleSw) {
                            const lesson = (db.lessons || []).find(l => String(l.id) === String(n.lessonId));
                            if (lesson && lesson.title && !lesson.titleSw) {
                                // Translate the lesson title via the same helper.
                                const lr = await translateTextListServer([lesson.title], 'sw');
                                if (lr.ok && lr.translations && lr.translations[0]) {
                                    lesson.titleSw = lr.translations[0];
                                }
                            }
                        }
                    } catch (e) {}
                    try { saveDB(); } catch {}
                }
                if (done.length) {
                    try { broadcastEvent('db-change', { store: 'notes' }); } catch {}
                    try { auditLog('bulk-translated', 'note', { count: done.length, quota: !!quota }, u.username); } catch {}
                }
                return json(res, 200, {
                    ok: true,
                    translated: done.length,
                    ids: done,
                    failed,
                    quota,
                    message: lastError,
                    remaining: notes.filter(pending).length
                });
            } catch (e) {
                return json(res, 500, { ok: false, error: String(e && e.message || e) });
            }
        });
        return;
    }

    // POST /api/translate — Swahili translation for the question bank.
    //
    // Uses the Google Cloud Translation v2 API. The key is read from the
    // TRANSLATE_API_KEY environment variable and is NEVER sent to the browser:
    // the client posts English text here and receives Swahili back.
    //
    // With no key configured the endpoint returns 501 with a clear reason, so
    // the UI can fall back to the English text instead of failing silently.
    if (parts.length === 2 && parts[1] === 'translate' && req.method === 'POST') {
        // This route answers from an async provider call. Mark the request so the
        // static /api fall-through at the end of the listener cannot answer first.
        req._asyncApi = true;
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
            const translateUser = getRequestUser(req);
            if (!translateUser || translateUser.role === 'student') {
                return json(res, 403, { ok: false, error: 'Only staff can translate questions.' });
            }
            let parsed;
            try { parsed = JSON.parse(body); } catch { return json(res, 400, { ok: false, error: 'Invalid body' }); }
            // Accept a single string or an array of strings.
            const items = Array.isArray(parsed.texts) ? parsed.texts : [parsed.text];
            const texts = items.map(t => String(t == null ? '' : t)).filter(t => t.trim());
            if (!texts.length) return json(res, 200, { ok: true, translations: [] });
            if (texts.length > 60) return json(res, 400, { ok: false, error: 'Too many strings in one request (max 60).' });
            const target = parsed.target === 'en' ? 'en' : 'sw';
            // Use the shared helper (MyMemory + keyless Google fallback) so the
            // interactive button and the bulk job speak to the same providers.
            // Return 200 even on provider failure: Cloudflare replaces origin
            // 5xx responses with its own "error code: 502" page, which would
            // hide the real reason from the browser.
            const tr = await translateTextListServer(texts, target, { concurrency: 1, delayMs: 400, retries: 2 });
            if (!tr.ok) {
                return json(res, 200, { ok: false, error: tr.error || 'error', reason: tr.error || 'error', message: tr.message || '' });
            }
            return json(res, 200, { ok: true, provider: 'mymemory', translations: tr.translations });
        });
        return;
    }

    // POST /api/analytics/event — privacy-safe anonymous usage event
    if (parts.length === 3 && parts[1] === 'analytics' && parts[2] === 'event' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const event = JSON.parse(body || '{}') || {};
                const user = getRequestUser(req);
                const ua = String(req.headers['user-agent'] || '');
                function classifyBrowser() {
                    if (/Edg\//i.test(ua)) return 'Edge';
                    if (/Chrome\//i.test(ua) && !/Edg|OPR|Brave/i.test(ua)) return 'Chrome';
                    if (/Firefox\//i.test(ua)) return 'Firefox';
                    if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) return 'Safari';
                    if (/OPR\//i.test(ua)) return 'Opera';
                    return 'Unknown';
                }
                function classifyOS() {
                    if (/Windows/i.test(ua)) return 'Windows';
                    if (/Android/i.test(ua)) return 'Android';
                    if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
                    if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS';
                    if (/Linux/i.test(ua)) return 'Linux';
                    return 'Unknown';
                }
                const device = /Mobi|Android/i.test(ua) ? (/iPad|Tablet/i.test(ua) ? 'Tablet' : 'Mobile') : 'Desktop';
                const edgeCountry = String(req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'] || req.headers['x-country-code'] || '').toUpperCase().slice(0, 2);
                const ipCountry = (edgeCountry && edgeCountry !== 'XX') ? edgeCountry : '';
                const country = user && user.user && user.user.country ? canonicalCountryName(user.user.country).slice(0, 80) : (countryDisplayName(ipCountry) || ipCountry || 'Unknown');
                const role = user && user.role ? String(user.role) : 'public';
                const rec = {
                    id: 'AE-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
                    at: new Date().toISOString(),
                    event: String(event.event || event.type || 'page').slice(0, 60),
                    path: String(event.path || event.screen || '/').slice(0, 120),
                    referrer: String(event.referrer || req.headers.referer || '').slice(0, 140),
                    source: String(event.source || '').slice(0, 80),
                    country,
                    ipCountry,
                    ip: clientIp(req),
                    role,
                    browser: classifyBrowser(),
                    os: classifyOS(),
                    device,
                    authenticated: !!user
                };
                if (!db.analyticsEvents) db.analyticsEvents = [];
                db.analyticsEvents.push(rec);
                if (db.analyticsEvents.length > 50000) db.analyticsEvents = db.analyticsEvents.slice(-50000);
                saveDB();
                return json(res, 200, { ok: true });
            } catch (e) {
                return json(res, 400, { ok: false, error: 'Invalid analytics event' });
            }
        });
        return true;
    }

    // GET /api/media — list media uploads (student sees their own; admins see all)
    if (parts.length === 2 && parts[1] === 'media' && req.method === 'GET') {
        const authUser = getRequestUser(req);
        if (!authUser) return json(res, 401, { error: 'Not authenticated' });
        const rows = (db.mediaUploads || []).slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        const filtered = authUser.role === 'student'
            ? rows.filter(r => r && r.uploaderUsername === authUser.username)
            : rows;
        return json(res, 200, { media: filtered.slice(-200) });
    }

    // DELETE /api/media/:id — remove a media upload
    if (parts.length === 3 && parts[1] === 'media' && req.method === 'DELETE') {
        const authUser = getRequestUser(req);
        if (!canDeleteData(authUser)) return json(res, 403, { error: 'Only the owner or an administrator can delete data' });
        const id = decodeURIComponent(parts[2] || '');
        const before = (db.mediaUploads || []).length;
        db.mediaUploads = (db.mediaUploads || []).filter(r => r && String(r.id) !== id);
        if (before === (db.mediaUploads || []).length) return json(res, 404, { error: 'Media not found' });
        saveDB();
        return json(res, 200, { ok: true });
    }

    // PATCH /api/media/:id — move an upload to another study center in its region
    if (parts.length === 3 && parts[1] === 'media' && req.method === 'PATCH') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const authUser = getRequestUser(req);
                if (!authUser || !['admin', 'assistant', 'coordinator'].includes(authUser.role)) return json(res, 403, { error: 'Admin access required' });
                const id = decodeURIComponent(parts[2] || '');
                const p = JSON.parse(body || '{}');
                const rec = (db.mediaUploads || []).find(r => r && String(r.id) === id);
                if (!rec) return json(res, 404, { error: 'Media not found' });
                rec.studyCenterId = p.studyCenterId || rec.studyCenterId;
                rec.studyCenterName = p.studyCenterName || rec.studyCenterName;
                rec.updatedAt = new Date().toISOString();
                saveDB();
                return json(res, 200, { ok: true, media: rec });
            } catch (e) {
                return json(res, 400, { error: 'Invalid update' });
            }
        });
        return true;
    }

    // POST /api/media — upload a compressed photo or short video as base64
    if (parts.length === 2 && parts[1] === 'media' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const authUser = getRequestUser(req);
                if (!authUser) return json(res, 401, { error: 'Not authenticated' });
                const p = JSON.parse(body || '{}');
                if (!p.dataUrl || typeof p.dataUrl !== 'string') return json(res, 400, { error: 'Missing file data' });
                const isImage = p.dataUrl.startsWith('data:image/');
                const isVideo = p.dataUrl.startsWith('data:video/');
                if (!isImage && !isVideo) return json(res, 400, { error: 'Only image or video data URLs are accepted' });
                const approxBytes = Math.floor((p.dataUrl.length - (p.dataUrl.indexOf(',') + 1)) * 0.75);
                if (approxBytes > 8 * 1024 * 1024) return json(res, 413, { error: 'File too large' });
                const su = authUser.user || {};
                const student = authUser.role === 'student' ? ((db.students || []).find(s => s.id === su.studentId || String(s.phone || '').replace(/[^0-9]/g, '') === String(authUser.username || '').replace(/[^0-9]/g, '') || String(s.phone || '') === authUser.username) || {}) : {};
                const studentRegion = (db.regions || []).find(r => r && r.id === (student.regionId || su.regionId || ''));
                const studentCenter = (db.studyCenters || []).find(c => c && c.id === (student.studyCenterId || su.studyCenterId || su.campusId || ''));
                const rec = {
                    id: 'MED-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
                    uploaderUsername: authUser.username,
                    uploaderRole: authUser.role,
                    uploaderName: su.name || su.fullName || authUser.username || '',
                    studentId: su.studentId || '',
                    country: student.country || su.country || '',
                    regionId: student.regionId || su.regionId || '',
                    regionName: studentRegion ? (studentRegion.name || studentRegion.id) : '',
                    studyCenterId: student.studyCenterId || su.studyCenterId || su.campusId || '',
                    studyCenterName: studentCenter ? (studentCenter.name || studentCenter.id) : '',
                    type: isImage ? 'image' : 'video',
                    dataUrl: p.dataUrl,
                    title: String(p.title || '').slice(0, 120),
                    notes: String(p.notes || '').slice(0, 300),
                    createdAt: new Date().toISOString()
                };
                if (!db.mediaUploads) db.mediaUploads = [];
                db.mediaUploads.push(rec);
                if (db.mediaUploads.length > 2000) db.mediaUploads = db.mediaUploads.slice(-2000);
                saveDB();
                return json(res, 200, { ok: true, media: rec });
            } catch (e) {
                return json(res, 400, { error: 'Invalid upload' });
            }
        });
        return true;
    }

    // POST /api/verify — public guest document verification (rate-limited, minimal fields only)
    if (parts.length === 2 && parts[1] === 'verify' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                if (verifyRateBlocked(req)) {
                    return json(res, 429, { error: 'Too many verification attempts. Please try again in 15 minutes.' });
                }
                const { docId, vCode } = JSON.parse(body);
                if (!docId || !vCode) return json(res, 400, { ok: false, error: 'Enter the Document ID and Verification Code.' });
                const did = String(docId).trim();
                const vc = String(vCode).trim();
                let record = (db.transcriptVerifications || []).find(r => String(r.docId) === did) || null;
                let isTranscript = !!record;
                if (!record) {
                    record = (db.certificates || []).find(c => String(c.docId) === did || String(c.id) === did) || null;
                    isTranscript = false;
                }
                if (!record) { verifyRateFail(req); return json(res, 200, { ok: false, reason: 'not-found', docId: did }); }
                if (String(record.vCode) !== vc) { verifyRateFail(req); return json(res, 200, { ok: false, reason: 'mismatch', docId: did }); }
                verifyRateSuccess(req);
                // Resolve the live student record first: certificate rows carry
                // studentName but NO admission number, so the student table is
                // the source of truth for name/admission/program/center.
                let stu = null;
                try {
                    const sid = record.studentId || '';
                    if (sid) {
                        stu = (db.students || []).find(s => String(s.id) === String(sid)) || null;
                        if (!stu) stu = (db.alumni || []).find(a => String(a.studentId) === String(sid)) || null;
                    }
                } catch {}
                let studyCenter = '';
                let studyCountry = '';
                try {
                    const cid = stu ? (stu.studyCenterId || '') : '';
                    if (cid) {
                        const center = (db.studyCenters || []).find(c => String(c.id) === String(cid));
                        studyCenter = center ? (center.name || '') : String(cid);
                        studyCountry = center ? String(center.country || '') : '';
                    }
                } catch {}
                const country = String(stu && stu.country ? stu.country : (studyCountry || record.country || ''));
                let institutionName = '';
                try {
                    if (country) {
                        const countriesSetting = (db.settings || []).find(s => s.key === 'countries');
                        const countries = countriesSetting ? (countriesSetting.value || countriesSetting) : [];
                        const entry = (Array.isArray(countries) ? countries : []).find(c => c && String(c.name) === String(country));
                        if (entry && entry.brandName) institutionName = String(entry.brandName);
                    }
                } catch {}
                return json(res, 200, { ok: true, isTranscript,
                    studentName: (stu && stu.name) || record.studentName || record.name || '',
                    admission: (stu && (stu.admissionNumber || stu.id)) || record.admission || record.admissionNumber || '',
                    program: (stu && stu.program) || record.program || '',
                    studyCenter,
                    country,
                    institutionName,
                    docId: record.docId || did,
                    docTitle: record.docTitle || (isTranscript ? 'Official Transcript' : (record.type ? ({ diploma: 'Diploma Certificate', completion: 'Completion Certificate', transcript: 'Official Transcript', admission: 'Admission Letter', enrollment: 'Enrollment Letter', recommendation: 'Recommendation Letter', 'fee-statement': 'Fee Statement' }[record.type] || (String(record.type)[0].toUpperCase() + String(record.type).slice(1))) : 'Certificate')),
                    generatedAt: record.generatedAt || record.createdAt || '',
                    issueDate: record.issueDate || '',
                    issueDateFormatted: record.issueDateFormatted || '',
                    revoked: record.docStatus === 'revoked',
                    revokedBy: record.revokedBy || '',
                    revokedAt: record.revokedAt || '',
                    revokeReason: record.revokeReason || '',
                    cgpa: (typeof record.cgpa === 'number' ? record.cgpa : undefined),
                    classification: record.classification || '',
                    courseHash: record.courseHash || ''
                });
            } catch { return json(res, 400, { ok: false, error: 'Invalid request' }); }
        });
        return true;
    }

    // POST /api/heartbeat — client sends username every 30s (session-verified)
    if (parts.length === 2 && parts[1] === 'heartbeat' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const authUser = getRequestUser(req);
                if (!authUser) return json(res, 401, { error: 'Not authenticated' });
                const { username } = JSON.parse(body);
                if (!username || username !== authUser.username) return json(res, 401, { error: 'Not authenticated' });
                const u = authUser.user || {};
                onlineUsers.set(username, { name: u.name || username, role: u.role || 'unknown', lastSeen: Date.now(), ip: req.connection.remoteAddress || req.socket.remoteAddress });
                json(res, 200, { ok: true, online: onlineUsers.size });
            } catch { json(res, 400, { error: 'Invalid' }); }
        });
        return true;
    }

    // GET /api/jitsi-token â€” mint a JaaS JWT for the current user (moderator for staff).
    // Only active when JWT_APP_ID, JWT_API_KEY_ID, JWT_PRIVATE_KEY and JITSI_BASE_URL are
    // configured; otherwise the client falls back to the legacy password-based room URL.
    if (parts.length === 2 && parts[1] === 'jitsi-token' && req.method === 'GET') {
        const authUser = getRequestUser(req);
        const user = authUser && authUser.user;
        if (!user) return json(res, 401, { error: 'Not authenticated' });
        if (!jitsiJwtEnabled()) {
            return json(res, 200, { jwtEnabled: false, token: '', base: '' });
        }
        let privileged = isPrivilegedRole(user.role);
        const meetingId = urlObj.searchParams.get('meeting') || '';
        if (meetingId) {
            const mtg = (db.meetings || []).find(m => String(m.id) === String(meetingId));
            if (!mtg) return json(res, 404, { error: 'Meeting not found' });
            if (!meetingVisibleTo(user, mtg)) return json(res, 403, { error: 'Not invited to this meeting' });
            const mods = Array.isArray(mtg.moderatorRoles) ? mtg.moderatorRoles : [];
            privileged = mods.includes(user.role);
        }
        const token = buildJitsiJwt(user, privileged);
        return json(res, 200, { jwtEnabled: true, token, base: JITSI_BASE_URL, appId: JWT_APP_ID, moderator: privileged });
    }

    // GET /api/online â€” returns list of users active in last 90s (authenticated only)
    if (parts.length === 2 && parts[1] === 'online' && req.method === 'GET') {
        const authUser = getRequestUser(req);
        if (!authUser) return json(res, 401, { error: 'Not authenticated' });
        cleanOnlineUsers();
        const list = [];
        for (const [username, data] of onlineUsers) {
            list.push({ username, name: data.name, role: data.role, lastSeen: data.lastSeen });
        }
        list.sort((a, b) => b.lastSeen - a.lastSeen);
        return json(res, 200, { count: list.length, users: list });
    }

    // POST /api/mpesa/settings (admin only)
    if (parts.length >= 3 && parts[1] === 'mpesa' && parts[2] === 'settings' && req.method === 'POST') {
        const authUser = getRequestUser(req);
        if (!authUser || !hasAdminPrivileges(authUser)) return json(res, 403, { error: 'Administrator access required' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const data = JSON.parse(body);
                const stored = { ...data };
                if (data.consumerKey) stored.consumerKey = encryptSecret(data.consumerKey);
                if (data.consumerSecret) stored.consumerSecret = encryptSecret(data.consumerSecret);
                if (data.passkey) stored.passkey = encryptSecret(data.passkey);
                db.mpesaSettings = stored;
                saveDB();
                auditLog('mpesa-settings', 'mpesa', { saved: true }, authUser.username);
                broadcastEvent('db-change', { store: 'mpesaSettings' });
                json(res, 200, { success: true });
            } catch { json(res, 400, { error: 'Invalid JSON' }); }
        });
        return true;
    }

    // GET /api/mpesa/settings (admin only)
    if (parts.length >= 3 && parts[1] === 'mpesa' && parts[2] === 'settings' && req.method === 'GET') {
        const authUser = getRequestUser(req);
        if (!authUser || !hasAdminPrivileges(authUser)) return json(res, 403, { error: 'Administrator access required' });
        json(res, 200, mpesaSettingsPlain());
        return true;
    }

    // POST /api/mpesa/stkpush (authenticated; students may only pay for themselves)
    if (parts.length >= 3 && parts[1] === 'mpesa' && parts[2] === 'stkpush' && req.method === 'POST') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const stkUser = getRequestUser(req);
        if (!stkUser) return json(res, 401, { error: 'Not authenticated' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
            try {
                const data = JSON.parse(body);
                const s = mpesaSettingsPlain();
                if (!s.shortcode || !s.consumerKey || !s.consumerSecret || !s.passkey) {
                    return json(res, 400, { error: 'M-Pesa not configured. Save settings first.' });
                }
                // Normalize payer number: 07.. / +254.. / 254.. -> 254..
                // May differ from the registered number (parent/guardian paying).
                let digits = String(data.phone || '').replace(/[^0-9]/g, '');
                if (/^0/.test(digits)) digits = '254' + digits.substring(1);
                if (!/^254[17]\d{8}$/.test(digits)) {
                    return json(res, 400, { error: 'Enter a valid Safaricom number (e.g. 0712 345 678).' });
                }
                const amount = Math.round(Number(data.amount));
                if (!amount || amount < 1) return json(res, 400, { error: 'Enter an amount of at least KES 1.' });
                if (amount > 500000) return json(res, 400, { error: 'Amount too large for a single STK push.' });
                const payAccount = data.account === 'graduation' ? 'graduation' : 'tuition';
                let studentId = String(data.studentId || '');
                if (stkUser.role === 'student') {
                    const ownId = String((stkUser.user || {}).studentId || stkUser.username || '');
                    const stu = (db.students || []).find(x => String(x.id) === ownId || String(x.phone) === String(stkUser.username));
                    studentId = stu ? stu.id : ownId;
                }
                if (!studentId) return json(res, 400, { error: 'Missing student.' });
                // Cap at the remaining balance for the selected account. Tuition
                // honors the fee ceiling + waivers; graduation honors its own
                // amount/ceiling and never waivers. Rejects overpaying pushes.
                try {
                    const rules = (() => { try { const r = (db.settings || []).find(s => s.key === 'feeRules'); return (r && r.value) || {}; } catch { return {}; } })();
                    const num = (v) => { const n = Number(v); return n > 0 ? n : 0; };
                    if (payAccount === 'graduation') {
                        const stuG = (db.students || []).find(x => String(x.id) === String(studentId)) || null;
                        const gf = (stuG && stuG.gradSponsored) ? 0 : (num(rules.graduationCeiling) > 0 ? Math.min(num(rules.graduationFee), num(rules.graduationCeiling)) : num(rules.graduationFee));
                        const gpaid = (db.payments || []).filter(p => String(p.studentId) === String(studentId) && p.account === 'graduation').reduce((s, p) => s + (Number(p.amount) || 0), 0);
                        const grem = Math.max(0, gf - gpaid);
                        if (grem <= 0) return json(res, 400, { error: 'Graduation fee fully paid. Nothing due.' });
                        if (amount > grem) return json(res, 400, { error: 'Amount exceeds the remaining graduation balance of KES ' + Math.round(grem) + '.' });
                    } else {
                        const stuRec = (db.students || []).find(x => String(x.id) === String(studentId)) || null;
                        let courseFee = Number(stuRec && stuRec.feeAmount) || 0;
                        if (!(courseFee > 0) && stuRec && stuRec.program) {
                            const acad = (db.settings || []).find(s => s.key === 'academic');
                            const av = acad ? (acad.value || acad) : null;
                            if (av && av.programFees && Number(av.programFees[stuRec.program]) > 0) courseFee = Number(av.programFees[stuRec.program]);
                        }
                        if (num(rules.ceiling) > 0) courseFee = Math.min(courseFee, num(rules.ceiling));
                        if (courseFee > 0) {
                            const paidSoFar = (db.payments || []).filter(p => String(p.studentId) === String(studentId) && (!p.account || p.account === 'tuition')).reduce((s, p) => s + (Number(p.amount) || 0), 0)
                                + (db.waivers || []).filter(w => String(w.studentId) === String(studentId)).reduce((s, w) => s + (Number(w.amount) || 0), 0);
                            const remaining = Math.max(0, courseFee - paidSoFar);
                            if (remaining <= 0) return json(res, 400, { error: 'Program fee fully paid. Nothing due.' });
                            if (amount > remaining) return json(res, 400, { error: 'Amount exceeds your remaining program balance of KES ' + Math.round(remaining) + '.' });
                        }
                    }
                } catch (capErr) { console.error('mpesa cap check failed:', capErr); }
                const ts = timestamp();
                const pw = Buffer.from(s.shortcode + s.passkey + ts).toString('base64');
                const txnType = s.transactionType === 'till' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline';
                const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
                const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0] || 'https';
                const callbackUrl = (host.startsWith('localhost') ? 'http://' + host : proto + '://' + host) + '/api/mpesa/callback';
                const payload = {
                    BusinessShortCode: s.shortcode,
                    Password: pw,
                    Timestamp: ts,
                    TransactionType: txnType,
                    Amount: amount,
                    PartyA: digits,
                    PartyB: s.shortcode,
                    PhoneNumber: digits,
                    CallBackURL: callbackUrl,
                    AccountReference: String(data.reference || studentId).slice(0, 12),
                    TransactionDesc: String(data.description || 'Fee Payment').slice(0, 20)
                };
                const result = await mpesaRequest('/mpesa/stkpush/v1/processrequest', payload, s.environment, s.consumerKey, s.consumerSecret);
                if (result && result.CheckoutRequestID) {
                    if (!Array.isArray(db.mpesaTransactions)) db.mpesaTransactions = [];
                    db.mpesaTransactions.push({ id: 'STK-' + Date.now(), checkoutRequestId: result.CheckoutRequestID, merchantRequestId: result.MerchantRequestID || '', studentId, amount, phone: digits, status: 'pending', account: payAccount, initiatedBy: stkUser.username, createdAt: new Date().toISOString() });
                    saveDB();
                    broadcastEvent('db-change', { store: 'mpesaTransactions' });
                }
                json(res, 200, result);
            } catch (e) { json(res, 500, { error: e.message || e }); }
        });
        return true;
    }

    // POST /api/mpesa/callback — Safaricom result callback (public; no auth by design)
    if (parts.length >= 3 && parts[1] === 'mpesa' && parts[2] === 'callback' && req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const data = JSON.parse(body);
                const cb = data.Body && data.Body.stkCallback;
                if (!cb) return json(res, 200, { ResultCode: 1, ResultDesc: 'Ignored' });
                const checkoutId = cb.CheckoutRequestID || '';
                const txn = (db.mpesaTransactions || []).find(t => t.checkoutRequestId === checkoutId);
                if (cb.ResultCode === 0) {
                    const items = (((cb.CallbackMetadata || {}).Item) || []);
                    const val = (n) => { const it = items.find(i => i.Name === n); return it ? it.Value : null; };
                    const mpesaReceipt = val('MpesaReceiptNumber') || '';
                    const amountPaid = Number(val('Amount')) || (txn ? txn.amount : 0);
                    const payerPhone = String(val('PhoneNumber') || (txn ? txn.phone : ''));
                    const studentId = txn ? txn.studentId : '';
                    if (txn) { txn.status = 'complete'; txn.mpesaReceipt = mpesaReceipt; txn.completedAt = new Date().toISOString(); }
                    if (studentId && amountPaid > 0) {
                        const exists = (db.payments || []).some(p => (p.mpesaCheckout && p.mpesaCheckout === checkoutId) || (p.reference === mpesaReceipt && mpesaReceipt));
                        if (!exists) {
                            const d = new Date();
                            const ym = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0');
                            const prefix = 'RCT-' + ym + '-';
                            const seq = (db.payments || []).filter(p => p.receiptNo && String(p.receiptNo).startsWith(prefix)).length + 1;
                            const receiptNo = prefix + String(seq).padStart(4, '0');
                            if (!Array.isArray(db.payments)) db.payments = [];
                            const _pStu = (db.students || []).find(x => String(x.id) === String(studentId));
                            db.payments.push({ id: 'PMT-' + Date.now().toString(36).toUpperCase(), studentId, amount: amountPaid, account: (txn && txn.account) || 'tuition', method: 'M-Pesa STK', reference: mpesaReceipt, mpesaCheckout: checkoutId, notes: 'Paid via ' + payerPhone, receiptNo, date: d.toISOString().split('T')[0], createdAt: d.toISOString(), country: (_pStu && _pStu.country) || '' });
                            broadcastLearnerChange('payments', [{ studentId: studentId }]);
                        }
                    }
                    saveDB();
                    auditLog('mpesa-payment', 'payment', { checkoutId, receipt: mpesaReceipt, amount: amountPaid }, 'mpesa-callback');
                } else if (txn) {
                    txn.status = 'failed';
                    txn.failReason = cb.ResultDesc || 'cancelled';
                    saveDB();
                }
                return json(res, 200, { ResultCode: 0, ResultDesc: 'Accepted' });
            } catch (e) { return json(res, 200, { ResultCode: 1, ResultDesc: 'Error' }); }
        });
        return true;
    }

    // POST /api/mpesa/query
    if (parts.length >= 3 && parts[1] === 'mpesa' && parts[2] === 'query' && req.method === 'POST') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        if (!getRequestUser(req)) return json(res, 401, { error: 'Not authenticated' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
            try {
                const data = JSON.parse(body);
                const s = mpesaSettingsPlain();
                if (!s.shortcode || !s.consumerKey || !s.consumerSecret || !s.passkey) {
                    return json(res, 400, { error: 'M-Pesa not configured.' });
                }
                const ts = timestamp();
                const pw = Buffer.from(s.shortcode + s.passkey + ts).toString('base64');
                const payload = {
                    BusinessShortCode: s.shortcode,
                    Password: pw,
                    Timestamp: ts,
                    CheckoutRequestID: data.checkoutRequestId
                };
                const result = await mpesaRequest('/mpesa/stkpushquery/v1/query', payload, s.environment, s.consumerKey, s.consumerSecret);
                // Reconcile: if Daraja confirms success but the callback never
                // arrived (blocked/slow), record the payment here so the
                // student balance reflects it. Idempotent via checkout id.
                try {
                    const rc = result && (result.ResultCode === 0 || result.ResultCode === '0');
                    const cid = String(data.checkoutRequestId || '');
                    const txn = cid ? (db.mpesaTransactions || []).find(t => t.checkoutRequestId === cid) : null;
                    if (rc && txn && txn.status !== 'complete' && txn.studentId && txn.amount > 0) {
                        const dup = (db.payments || []).some(p => (p.mpesaCheckout && p.mpesaCheckout === cid) || (txn.mpesaReceipt && p.reference === txn.mpesaReceipt));
                        if (!dup) {
                            const d = new Date();
                            const ym = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0');
                            const prefix = 'RCT-' + ym + '-';
                            const seq = (db.payments || []).filter(p => p.receiptNo && String(p.receiptNo).startsWith(prefix)).length + 1;
                            if (!Array.isArray(db.payments)) db.payments = [];
                            const _pStu2 = (db.students || []).find(x => String(x.id) === String(txn.studentId));
                            db.payments.push({ id: 'PMT-' + Date.now().toString(36).toUpperCase(), studentId: txn.studentId, amount: txn.amount, account: txn.account || 'tuition', method: 'M-Pesa STK', reference: txn.mpesaReceipt || cid, mpesaCheckout: cid, notes: 'Paid via ' + (txn.phone || '') + ' (confirmed by query)', receiptNo: prefix + String(seq).padStart(4, '0'), date: d.toISOString().split('T')[0], createdAt: d.toISOString(), country: (_pStu2 && _pStu2.country) || '' });
                            txn.status = 'complete';
                            txn.completedAt = d.toISOString();
                            txn.completedVia = 'query';
                            broadcastLearnerChange('payments', [{ studentId: txn.studentId }]);
                            saveDB();
                            auditLog('mpesa-payment', 'payment', { checkoutId: cid, amount: txn.amount, via: 'query' }, 'mpesa-query');
                        }
                    }
                } catch (recErr) { console.error('mpesa query reconcile failed:', recErr); }
                json(res, 200, result);
            } catch (e) { json(res, 500, { error: e.message || e }); }
        });
        return true;
    }


    // -----------------------------------------------------------
    // WhatsApp Cloud API — status / broadcast / template submit
    // -----------------------------------------------------------
    // Sender identity lives in settings key \`whatsappCloud\`, never in code.
    // The access token is encrypted at rest (AES-256-GCM) like M-Pesa/SMS keys.
    // These routes are inert until an admin saves the credentials; the browser
    // keeps using the free wa.me flow until then.
    function waCloudSettings() {
        const rec = (db.settings || []).find(x => x.key === 'whatsappCloud');
        const v = rec ? (rec.value || {}) : {};
        return {
            phoneNumberId: String(v.phoneNumberId || '').trim(),
            wabaId: String(v.wabaId || '').trim(),
            accessToken: decryptSecret(v.accessToken),
            templateLanguage: String(v.templateLanguage || 'en').trim() || 'en',
            senderNumber: String(v.senderNumber || '').trim(),
            apiVersion: String(v.apiVersion || 'v21.0').trim() || 'v21.0'
        };
    }
    function waCloudReady(c) { return c && c.phoneNumberId && c.wabaId && c.accessToken; }
    function waGraphPost(c, path, body) {
        return new Promise((resolve, reject) => {
            const data = JSON.stringify(body);
            const opts = {
                hostname: 'graph.facebook.com', port: 443,
                path: '/' + c.apiVersion + path, method: 'POST',
                headers: {
                    'Authorization': 'Bearer ' + c.accessToken,
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(data)
                }
            };
            const rq = https.request(opts, rs => {
                let out = '';
                rs.on('data', ch => out += ch);
                rs.on('end', () => { try { resolve(JSON.parse(out)); } catch { resolve({ _raw: out }); } });
            });
            rq.on('error', reject);
            rq.write(data);
            rq.end();
        });
    }
    // {{name}} -> {{1}}, {{2}}... in order of first appearance, plus the
    // variable list the caller must supply in that same order.
    function waNumberBody(body) {
        const seen = [], re = /\\{\\{(\\w+)\\}\\}/g;
        let m; while ((m = re.exec(String(body)))) if (!seen.includes(m[1])) seen.push(m[1]);
        let out = String(body);
        seen.forEach((v, i) => { out = out.split('{{' + v + '}}').join('{{' + (i + 1) + '}}'); });
        return { numbered: out, vars: seen };
    }
    // Resolve one {{variable}} for one recipient using live records.
    function waResolveVar(name, st, ctx) {
        const p = ctx.payments || [];
        const tuition = p.filter(x => String(x.studentId) === String(st.id) && (!x.account || x.account === 'tuition'))
            .reduce((a, b) => a + (Number(b.amount) || 0), 0);
        const fee = Number(st.feeAmount || 0);
        switch (name) {
            case 'name': return st.name || '';
            case 'balance': return String(Math.max(0, fee - tuition));
            case 'school': return ctx.schoolName || 'College';
            case 'admissionNumber':
            case 'admission': return st.admissionNumber || st.id || '';
            case 'username':
            case 'login':
            case 'phone': return st.phone || '';
            case 'program': return st.program || 'program';
            case 'year': return st.year || '1';
            case 'portal': return 'www.nefoundation.ke';
            case 'date': return new Date().toISOString().split('T')[0];
            default: return '';
        }
    }

    // GET /api/whatsapp-cloud/status — never returns the token itself.
    if (parts.length === 3 && parts[1] === 'whatsapp-cloud' && parts[2] === 'status' && req.method === 'GET') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        if (su.role === 'student') return json(res, 403, { error: 'Not available to students' });
        const c = waCloudSettings();
        return json(res, 200, {
            configured: waCloudReady(c),
            senderNumber: c.senderNumber || c.phoneNumberId,
            templateLanguage: c.templateLanguage,
            phoneNumberId: c.phoneNumberId,
            wabaId: c.wabaId,
            apiVersion: c.apiVersion
        });
    }

    // POST /api/whatsapp-cloud/send — send one template message.
    if (parts.length === 3 && parts[1] === 'whatsapp-cloud' && parts[2] === 'send' && req.method === 'POST') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        if (!canAccessStore(su, 'whatsappLog', 'POST')) return json(res, 403, { error: 'Insufficient permissions' });
        let body = '';
        req.on('data', ch => body += ch);
        req.on('end', async () => {
            try {
                const c = waCloudSettings();
                if (!waCloudReady(c)) return json(res, 400, { configured: false, error: 'WhatsApp Cloud API is not configured.' });
                const d = JSON.parse(body);
                const to = String(d.to || '').replace(/[^0-9]/g, '');
                if (!to) return json(res, 400, { error: 'Recipient number required' });
                if (to.startsWith('0')) to = '254' + to.substring(1);
                const payload = {
                    messaging_product: 'whatsapp',
                    recipient_type: 'individual',
                    to: to,
                    type: 'text',
                    text: { preview_url: false, body: String(d.message || '') }
                };
                if (d.templateName) {
                    const bd = waNumberBody(d.templateBody || '');
                    payload.type = 'template';
                    delete payload.text;
                    payload.template = {
                        name: String(d.templateName),
                        language: { code: c.templateLanguage },
                        components: (bd.vars || []).length ? [{
                            type: 'body',
                            parameters: (d.variables || []).map(v => ({ type: 'text', text: String(v == null ? '' : v) }))
                        }] : []
                    };
                }
                const r = await waGraphPost(c, '/' + c.phoneNumberId + '/messages', payload);
                const ok = !!(r && r.messages && r.messages[0] && r.messages[0].id);
                if (su.user) {
                    db.whatsappLog = db.whatsappLog || [];
                    db.whatsappLog.push({
                        id: 'WA-' + Date.now(), phone: to, name: d.name || '',
                        message: String(d.message || '').substring(0, 200),
                        date: new Date().toISOString().split('T')[0],
                        time: new Date().toLocaleTimeString(), template: d.templateName || '',
                        status: ok ? 'sent' : 'failed',
                        sentBy: su.username, createdAt: new Date().toISOString(),
                        country: su.user.country
                    });
                    saveDB();
                }
                if (!ok) return json(res, 502, { error: (r && (r.error && r.error.message)) || 'WhatsApp rejected the message' });
                return json(res, 200, { id: r.messages[0].id });
            } catch (e) { json(res, 500, { error: e.message || e }); }
        });
        return true;
    }


    // GET /api/whatsapp-cloud/templates — status of registered templates
    if (parts.length === 3 && parts[1] === 'whatsapp-cloud' && parts[2] === 'templates' && req.method === 'GET') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        if (su.role === 'student') return json(res, 403, { error: 'Not available to students' });
        (async () => {
            try {
                const c = waCloudSettings();
                if (!waCloudReady(c)) return json(res, 200, { configured: false, templates: [] });
                const out = await new Promise((resolve, reject) => {
                    const opts = {
                        hostname: 'graph.facebook.com', port: 443,
                        path: '/' + c.apiVersion + '/' + c.wabaId + '/message_templates?limit=100',
                        method: 'GET',
                        headers: { 'Authorization': 'Bearer ' + c.accessToken }
                    };
                    const rq = https.request(opts, rs => {
                        let d = ''; rs.on('data', ch => d += ch);
                        rs.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve({ _raw: d }); } });
                    });
                    rq.on('error', reject);
                    rq.end();
                });
                if (!out || !Array.isArray(out.data)) {
                    return json(res, 200, { configured: true, templates: [], error: (out && out.error && out.error.message) || 'Could not read templates' });
                }
                return json(res, 200, {
                    configured: true, templates: out.data.map(t => ({ name: t.name, status: t.status, category: t.category, language: t.language })),
                    error: null
                });
            } catch (e) { return json(res, 200, { configured: true, templates: [], error: e.message || String(e) }); }
        })();
        return true;
    }

    if (parts.length === 3 && parts[1] === 'whatsapp-cloud' && parts[2] === 'templates' && req.method === 'POST') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        if (!canAccessStore(su, 'whatsappTemplates', 'POST')) return json(res, 403, { error: 'Insufficient permissions' });
        let body = '';
        req.on('data', ch => body += ch);
        req.on('end', async () => {
            try {
                const c = waCloudSettings();
                if (!waCloudReady(c)) return json(res, 400, { configured: false, error: 'WhatsApp Cloud API is not configured.' });
                const d = JSON.parse(body);
                const bd = waNumberBody(d.body || '');
                const payload = {
                    name: String(d.name || '').toLowerCase().replace(/[^a-z0-9_]/g, '_'),
                    language: c.templateLanguage,
                    category: String(d.category || 'UTILITY').toUpperCase(),
                    components: [
                        { type: 'BODY', text: bd.numbered, example: bd.vars.length ? { body_text: [bd.vars.map(() => 'sample')] } : undefined }
                    ]
                };
                if (d.footer) payload.components.push({ type: 'FOOTER', text: String(d.footer).slice(0, 60) });
                const r = await waGraphPost(c, '/' + c.wabaId + '/message_templates', payload);
                if (!r || !r.id) return json(res, 502, { error: (r && r.error && r.error.message) || 'Meta rejected the template' });
                auditLog('whatsapp-template-submit', 'whatsappTemplates', { name: payload.name, id: r.id }, su.username);
                return json(res, 200, { id: r.id, status: r.status || 'PENDING' });
            } catch (e) { json(res, 500, { error: e.message || e }); }
        });
        return true;
    }

    // POST /api/whatsapp-cloud/send-certificate — send a certificate PDF to a
    // student's WhatsApp number via Cloud API (document message). Meta fetches the
    // PDF from the public, verification-code-protected certificate URL.
    if (parts.length === 3 && parts[1] === 'whatsapp-cloud' && parts[2] === 'send-certificate' && req.method === 'POST') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        if (!canAccessStore(su, 'whatsappLog', 'POST')) return json(res, 403, { error: 'Insufficient permissions' });
        let body = '';
        req.on('data', ch => body += ch);
        req.on('end', async () => {
            try {
                const c = waCloudSettings();
                if (!waCloudReady(c)) return json(res, 400, { configured: false, error: 'WhatsApp Cloud API is not configured.' });
                const d = JSON.parse(body);
                const certId = String((d && (d.certId || d.id || d.docId)) || '').trim();
                if (!certId) return json(res, 400, { error: 'Certificate ID required' });
                const cert = (db.certificates || []).find(x => x && (String(x.id) === certId || String(x.docId || '') === certId));
                if (!cert) return json(res, 404, { error: 'Certificate not found' });
                if (!cert.vCode) return json(res, 400, { error: 'This document has no verification code; regenerate or reissue it before sending.' });
                let person = (db.students || []).find(s => s && String(s.id) === String(cert.studentId)) || null;
                if (!person) person = (db.alumni || []).find(a => a && String(a.id) === String(cert.studentId)) || null;
                const rawPhone = String((person && (person.phone || person.phoneNumber || person.whatsapp || person.whatsApp)) || d.to || '').trim();
                let to = rawPhone.replace(/[^0-9]/g, '');
                if (to.startsWith('0')) to = '254' + to.substring(1);
                if (!to) return json(res, 400, { error: 'No phone number on file for this student' });
                const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
                if (!host) return json(res, 400, { error: 'Could not determine server address for the document link' });
                const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
                const proto = xfProto || ((req.socket && req.socket.encrypted) ? 'https' : (/localhost|127\.0\.0\.1/i.test(host) ? 'http' : 'https'));
                const base = proto + '://' + host;
                const pdfUrl = base + '/api/certificate/' + encodeURIComponent(cert.docId || cert.id) + '/pdf?v=' + encodeURIComponent(cert.vCode);
                const typeLabels = { 'diploma': 'Diploma Certificate', 'admission': 'Admission Letter', 'completion': 'Completion Certificate', 'enrollment': 'Enrollment Letter', 'recommendation': 'Recommendation Letter', 'fee-statement': 'Fee Statement', 'transcript': 'Official Transcript', 'final-transcript': 'Final Academic Transcript' };
                const docType = cert.docTitle || typeLabels[cert.type] || 'Document';
                const name = cert.studentName || (person && (person.name || person.fullName)) || 'Student';
                const filename = String((cert.docId || cert.id || 'document')).replace(/[^A-Za-z0-9._-]+/g, '_') + '.pdf';
                let caption = String(d.caption || (docType + ' - ' + name + (cert.docId ? ' (ID: ' + cert.docId + ')' : ''))).replace(/[\r\n]+/g, ' ').trim();
                if (caption.length > 1024) caption = caption.slice(0, 1021) + '...';
                const payload = {
                    messaging_product: 'whatsapp',
                    recipient_type: 'individual',
                    to: to,
                    type: 'document',
                    document: { link: pdfUrl, filename: filename, caption: caption }
                };
                const r = await waGraphPost(c, '/' + c.phoneNumberId + '/messages', payload);
                const ok = !!(r && r.messages && r.messages[0] && r.messages[0].id);
                if (su.user) {
                    db.whatsappLog = db.whatsappLog || [];
                    db.whatsappLog.push({
                        id: 'WA-' + Date.now(), phone: to, name: name,
                        message: caption.substring(0, 200),
                        date: new Date().toISOString().split('T')[0],
                        time: new Date().toLocaleTimeString(), template: '',
                        status: ok ? 'sent' : 'failed',
                        sentBy: su.username, createdAt: new Date().toISOString(),
                        country: su.user.country,
                        type: 'document', certId: cert.id, docId: cert.docId
                    });
                    saveDB();
                }
                if (!ok) return json(res, 502, { error: (r && (r.error && r.error.message)) || 'WhatsApp rejected the document message' });
                try { auditLog('sent', 'document-whatsapp-cloud', { id: cert.id, docId: cert.docId, to: to }, su.username); } catch (e) {}
                return json(res, 200, { id: r.messages[0].id, to: to, name: name, configured: true });
            } catch (e) { json(res, 500, { error: e.message || e }); }
        });
        return true;
    }


// POST /api/send-sms â€” send bulk SMS via Africa's Talking
    // -----------------------------------------------------------
    // Automatic WhatsApp sender — status / pairing code / queue / unpair
    // -----------------------------------------------------------

    // -----------------------------------------------------------
    // GET /api/report — institutional report (scope x period x window)
    // scope: country | region | center   (id = the entity id)
    // period: monthly | quarterly | biannual | annual
    // start/end: YYYY-MM-DD window; vision: optional free-text plan
    // type: summary | detailed  (controls how much the client renders)
    // -----------------------------------------------------------
    if (parts.length === 3 && parts[1] === 'report' && parts[2] === 'data' && req.method === 'GET') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        if (su.role === 'student') return json(res, 403, { error: 'Not available to students' });
        try {
            const u = new URL(req.url, 'http://localhost');
            const get = k => (u.searchParams.get(k) || '').trim();
            let rep;
            try {
                rep = require('./report-engine').generateReport(db, {
                    scope: get('scope') || 'country',
                    id: get('id'),
                    period: get('period') || 'annual',
                    start: get('start'),
                    end: get('end'),
                    vision: get('vision')
                });
            } catch (e) { return json(res, 500, { error: 'Report failed: ' + (e.message || e) }); }
            rep.requestedBy = su.username;
            return json(res, 200, rep);
        } catch (e) { return json(res, 500, { error: e.message || e }); }
    }

    // POST /api/report/scope-options — entities the admin may report on,
    // already filtered to what this user is allowed to see.
    if (parts.length === 3 && parts[1] === 'report' && parts[2] === 'scope-options' && req.method === 'GET') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        if (su.role === 'student') return json(res, 403, { error: 'Not available to students' });
        const countries = ((db.settings || []).find(x => x.key === 'countries') || { value: [] }).value || [];
        let centers = db.studyCenters || [], regions = db.regions || [];
        const vsu = su.user || {};
        if (vsu.country) { centers = centers.filter(c => String(c.country) === String(vsu.country)); regions = regions.filter(r => String(r.country) === String(vsu.country)); }
        if (vsu.regionId) { centers = centers.filter(c => String(c.regionId) === String(vsu.regionId)); }
        return json(res, 200, {
            countries: countries.map(c => ({ id: c.code, name: c.brandName || c.name })),
            regions: regions.map(r => ({ id: r.id, name: r.name })),
            centers: centers.map(c => ({ id: c.id, name: c.name, regionId: c.regionId, country: c.country }))
        });
    }

    // GET /api/wa-auto/status — engine state for the pairing card.
    if (parts.length === 3 && parts[1] === 'wa-auto' && parts[2] === 'status' && req.method === 'GET') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        if (su.role === 'student') return json(res, 403, { error: 'Not available to students' });
        return json(res, 200, waAuto().status());
    }
    // GET /api/wa-auto/qr — fresh pairing code as a data URL, only while unpaired.
    if (parts.length === 3 && parts[1] === 'wa-auto' && parts[2] === 'qr' && req.method === 'GET') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        if (su.role === 'student') return json(res, 403, { error: 'Not available to students' });
        waAuto().qrDataUrl().then(function (q) {
            if (!q) return json(res, 404, { error: 'No pairing code right now - already paired or engine starting' });
            return json(res, 200, { qr: q });
        }).catch(function (e) { json(res, 500, { error: e.message || e }); });
        return true;
    }
    // POST /api/wa-auto/enqueue — queue resolved messages for automatic sending.
    if (parts.length === 3 && parts[1] === 'wa-auto' && parts[2] === 'enqueue' && req.method === 'POST') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        if (!canAccessStore(su, 'whatsappLog', 'POST')) return json(res, 403, { error: 'Insufficient permissions' });
        let body = '';
        req.on('data', function (ch) { body += ch; });
        req.on('end', async function () {
            try {
                const d = JSON.parse(body);
                const r = waAuto().enqueue(d.jobs, su.username, { label: d.label, template: d.template });
                return json(res, 200, { queued: r.queued, runId: r.runId, pending: waAuto().pendingCount() });
            } catch (e) { json(res, 500, { error: e.message || e }); }
        });
        return true;
    }
    // POST /api/wa-auto/logout — unpair this server from WhatsApp.
    if (parts.length === 3 && parts[1] === 'wa-auto' && parts[2] === 'logout' && req.method === 'POST') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        if (!canAccessStore(su, 'whatsappLog', 'POST')) return json(res, 403, { error: 'Insufficient permissions' });
        waAuto().logout().then(function () {
            auditLog('whatsapp-auto-logout', 'whatsappOutbox', {}, su.username);
            return json(res, 200, { ok: true });
        }).catch(function (e) { json(res, 500, { error: e.message || e }); });
        return true;
    }
    // GET /api/whatsapp-activity/recent — one small call powers the whole
    // WhatsApp screen: newest runs, newest log lines (slim), queue depth and
    // store totals. Reading this instead of the full stores is what keeps bulk
    // feedback light no matter how many thousands of messages have been sent.
    if (parts.length === 3 && parts[1] === 'whatsapp-activity' && parts[2] === 'recent' && req.method === 'GET') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const su = getRequestUser(req);
        if (!su) return json(res, 401, { error: 'Not authenticated' });
        if (su.role === 'student') return json(res, 403, { error: 'Not available to students' });
        const slimLog = function (e) {
            return {
                id: e.id, phone: e.phone, name: e.name,
                message: String(e.message || '').substring(0, 120),
                date: e.date, time: e.time, template: e.template,
                status: e.status || 'sent', sentBy: e.sentBy || ''
            };
        };
        const slimRun = function (r) {
            return {
                id: r.id, label: r.label, template: r.template, channel: r.channel,
                total: r.total, sent: r.sent, failed: r.failed,
                by: r.by, startedAt: r.startedAt, completedAt: r.completedAt, status: r.status
            };
        };
        let runs = [], log = [], outbox = [];
        try { runs = filterStoreForUser(su, 'whatsappRuns', db.whatsappRuns || []); } catch (e) { runs = []; }
        try { log = filterStoreForUser(su, 'whatsappLog', db.whatsappLog || []); } catch (e) { log = []; }
        try { outbox = filterStoreForUser(su, 'whatsappOutbox', db.whatsappOutbox || []); } catch (e) { outbox = []; }
        runs.sort(function (a, b) { return String(a.startedAt) < String(b.startedAt) ? 1 : -1; });
        log.sort(function (a, b) { return String(a.createdAt) < String(b.createdAt) ? 1 : -1; });
        const pending = outbox.filter(function (j) { return j && (j.status === 'queued' || j.status === 'sending'); }).length;
        return json(res, 200, {
            runs: runs.slice(0, 20).map(slimRun),
            log: log.slice(0, 60).map(slimLog),
            pending: pending,
            totals: { runs: runs.length, log: log.length, outbox: outbox.length }
        });
    }
    // POST /api/v1/sms/send or /api/external/sms/send - API key auth for external SMS
    if ((parts.length === 4 && parts[1] === 'api' && parts[2] === 'v1' && parts[3] === 'sms' && req.method === 'POST') ||
        (parts.length === 4 && parts[1] === 'api' && parts[2] === 'external' && parts[3] === 'sms' && req.method === 'POST') ||
        (parts.length === 4 && parts[1] === 'api' && parts[2] === 'sms' && parts[3] === 'external' && req.method === 'POST') ||
        (parts.length === 3 && parts[1] === 'api' && parts[2] === 'sms-send' && req.method === 'POST')) {
        if (isMaintenanceActive()) {
            // allow API key auth even during maintenance? but be strict
        }
        if (!checkSmsApiKey(req)) {
            return json(res, 401, { error: 'Invalid or missing API key. Provide X-API-Key or Authorization: Bearer <key>' });
        }
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
            try {
                const data = JSON.parse(body || '{}');
                let recipients = [];
                if (Array.isArray(data.recipients)) {
                    recipients = data.recipients.map(r => ({ phone: r.phone || r.to || r.number, message: r.message || r.text || data.message || '' }));
                } else if (data.to || data.phone || data.number) {
                    recipients = [{ phone: data.to || data.phone || data.number, message: data.message || data.text || '' }];
                } else if (Array.isArray(data.to)) {
                    recipients = data.to.map((p, i) => ({ phone: p, message: Array.isArray(data.message) ? (data.message[i] || data.message[0] || '') : (data.message || data.text || '') }));
                }
                recipients = recipients.filter(r => r.phone && r.message);
                if (!recipients.length) return json(res, 400, { error: 'No valid recipients or message provided' });
                const smsSettings = db.settings && db.settings.find(s => s.key === 'smsSettings');
                if (!smsSettings || !smsSettings.value) return json(res, 400, { error: 'SMS not configured. Save settings first.' });
                const cfg = { ...smsSettings.value, apiKey: decryptSecret(smsSettings.value.apiKey) };
                if (!cfg.apiKey || !cfg.username) return json(res, 400, { error: 'SMS API key or username missing.' });
                if (!db.smsLog) db.smsLog = [];
                let sent = 0, failed = 0;
                const results = [];
                const errorSamples = [];
                async function sendOne(phone, message) {
                    if (!phone || !message) return { ok: false, error: 'Missing phone or message' };
                    try {
                        const modem = getModemSmsSettings();
                        if (modem && modem.enabled) {
                            const mres = await sendSmsViaModem(phone, message);
                            if (mres && mres.ok) return { ok: true, via: 'modem' };
                        }
                        const r = await sendSmsViaAfricasTalking(cfg, phone, message);
                        if (r.ok) return { ok: true, via: 'africastalking' };
                        return { ok: false, error: r.error || 'Rejected by provider' };
                    } catch (e) { return { ok: false, error: e.message || String(e) }; }
                }
                for (let i = 0; i < recipients.length; i += 10) {
                    const wave = recipients.slice(i, i + 10).map(({ phone, message }) => sendOne(phone, message));
                    const waveResults = await Promise.all(wave);
                    waveResults.forEach(r => {
                        results.push(r);
                        if (r.ok) sent++;
                        else {
                            failed++;
                            const m = String(r.error || '').trim();
                            if (m && !errorSamples.includes(m) && errorSamples.length < 5) errorSamples.push(m);
                        }
                    });
                }
                const logEntries = recipients.map((r, idx) => {
                    const res1 = results[idx];
                    const entry = { name: r.name || '', phone: r.phone, message: r.message, source: 'api', status: res1 && res1.ok ? 'sent' : 'failed' };
                    if (res1 && !res1.ok && res1.error) entry.error = res1.error;
                    return entry;
                });
                for (const entry of logEntries) { entry.createdAt = new Date().toISOString(); db.smsLog.push(entry); }
                saveDB();
                try { broadcastEvent('db-change', { store: 'smsLog' }); } catch (e) {}
                const payload = { success: sent > 0, sent, failed, total: recipients.length, errors: errorSamples };
                if (sent === 0 && errorSamples.length) payload.error = errorSamples[0];
                return json(res, 200, payload);
            } catch (e) { return json(res, 500, { error: e.message || e }); }
        });
        return true;
    }

    // POST /api/send-sms - send bulk SMS via Africa's Talking
    if (parts.length === 2 && parts[1] === 'send-sms' && req.method === 'POST') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const smsUser = getRequestUser(req);
        if (!smsUser) return json(res, 401, { error: 'Not authenticated' });
        if (!canAccessStore(smsUser, 'sms', 'POST')) return json(res, 403, { error: 'Insufficient permissions to send SMS' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
            try {
                const { recipients, logEntries } = JSON.parse(body);
                const smsSettings = db.settings && db.settings.find(s => s.key === 'smsSettings');
                if (!smsSettings || !smsSettings.value) return json(res, 400, { error: 'SMS not configured. Save settings first.' });
                const cfg = { ...smsSettings.value, apiKey: decryptSecret(smsSettings.value.apiKey) };
                if (!cfg.apiKey || !cfg.username) return json(res, 400, { error: 'SMS API key or username missing.' });

                if (!db.smsLog) db.smsLog = [];
                let sent = 0, failed = 0;
                const results = [];
                const errorSamples = [];
                const noteError = (msg) => {
                    const m = String(msg || '').trim();
                    if (m && !errorSamples.includes(m) && errorSamples.length < 5) errorSamples.push(m);
                };

                // Send in waves of 10 so a big recipient list doesn't stall the event loop, and
                // never block the response, but keep ordering of the totals exact.
                async function sendOne(phone, message) {
                    if (!phone || !message) return { ok: false, error: 'Missing phone or message' };
                    try {
                        const modem = getModemSmsSettings();
                        if (modem && modem.enabled) {
                            const mres = await sendSmsViaModem(phone, message);
                            if (mres && mres.ok) return { ok: true, via: 'modem' };
                        }
                        const r = await sendSmsViaAfricasTalking(cfg, phone, message);
                        if (r.ok) return { ok: true, via: 'africastalking' };
                        return { ok: false, error: r.error || 'Rejected by provider' };
                    } catch (e) { return { ok: false, error: e.message || String(e) }; }
                }
                for (let i = 0; i < recipients.length; i += 10) {
                    const wave = recipients.slice(i, i + 10).map(({ phone, message }) => sendOne(phone, message));
                    const waveResults = await Promise.all(wave);
                    waveResults.forEach(r => {
                        results.push(r);
                        if (r.ok) sent++; else { failed++; noteError(r.error); }
                    });
                }

                // Save log entries, each with the true provider outcome.
                if (logEntries && logEntries.length) {
                    logEntries.forEach((entry, idx) => {
                        const r = results[idx];
                        entry.createdAt = new Date().toISOString();
                        entry.status = r && r.ok ? 'sent' : 'failed';
                        if (r && !r.ok && r.error) entry.error = r.error;
                        db.smsLog.push(entry);
                    });
                }
                saveDB();
                broadcastEvent('db-change', { store: 'smsLog' });
                const payload = { sent, failed, total: recipients.length, errors: errorSamples };
                if (sent === 0 && errorSamples.length) payload.error = errorSamples[0];
                json(res, 200, payload);
            } catch (e) { json(res, 500, { error: e.message || e }); }
        });
        return true;
    }

    // -----------------------------------------------------------
    // Public signup endpoint â€” /api/signup  (POST)
    // -----------------------------------------------------------
    if (parts.length === 2 && parts[1] === 'signup' && req.method === 'POST') {
        if (isMaintenanceActive()) return maintenanceBlocked(res);
        try {
            let body = '';
            req.on('data', chunk => body += chunk);
            req.on('end', () => {
                try {
                    const data = JSON.parse(body);
                    const { name, email, phone, program: prog, country, studyCenterId, regionId } = data;
                    if (!name || !phone || !prog) return json(res, 400, { error: 'Name, phone, and program are required' });
                    let postedCountry = typeof country === 'string' ? country.trim().slice(0, 120) : '';
                    // A registrant may pick a curated English-speaking African
                    // country that is not configured yet: add it (and only a
                    // curated one) so it exists everywhere, then use its
                    // canonical configured name. A country that is neither
                    // curated nor configured is left exactly as before.
                    const curatedCountry = findCuratedCountry(postedCountry);
                    if (curatedCountry) postedCountry = ensureCuratedCountry(curatedCountry) || curatedCountry.name;
                    // Check duplicate phone
                    if (!db.students) db.students = [];
                    const existing = db.students.find(s => s.phone && s.phone.replace(/[^0-9]/g,'') === phone.replace(/[^0-9]/g,'') && s.status !== 'rejected');
                    if (existing) return json(res, 409, { error: 'Phone already registered' });
                    // Generate admission number using the COUNTRY-WIDE sequence.
                    // First segment is ALWAYS the global institute code ("NF");
                    // the middle is the study-center code, which carries the
                    // country identity (e.g. "UNSC"); sequence rolls across all
                    // centers of one country and is stored per country.
                    const center = studyCenterId ? db.studyCenters?.find(c => c.id === studyCenterId) : null;
                    const centerCode = center && center.code ? String(center.code).trim().replace(/\//g,'') : (center && center.name ? (String(center.name).toUpperCase().replace(/[^A-Z0-9]/g,' ').trim().split(/\s+/).filter(Boolean).slice(0,2).map(p=>p[0]).join('').substring(0,4) || 'CTR') : 'CTR');
                    // The signup request carries the country explicitly (login-screen
                    // country dropdown); it must agree with the selected center/region.
                    const derivedCountry = (center && center.country) || (regionId ? (db.regions || []).find(r => r.id === regionId)?.country : '') || '';
                    if (center && center.country && postedCountry && String(center.country) !== postedCountry) {
                        return json(res, 400, { error: 'Selected study center is not in the chosen country' });
                    }
                    const centerCountry = postedCountry || derivedCountry;
                    const branding = db.settings ? db.settings.find(s => s.key === 'branding') : null;
                    const instituteCode = branding && branding.initials ? branding.initials : 'NF';
                    const counterKey = centerCountry ? 'admissionLastSeqByCountry' : 'admissionLastSeq';
                    const counterRec = db.settings ? db.settings.find(s => s.key === counterKey) : null;
                    let admSeq = 0;
                    if (centerCountry) {
                        const cObj = counterRec && counterRec.value && typeof counterRec.value === 'object' ? counterRec.value : {};
                        if (typeof cObj[centerCountry] === 'number') admSeq = cObj[centerCountry];
                    } else if (counterRec && typeof counterRec.value === 'number') {
                        admSeq = counterRec.value;
                    }
                    // Max seq among existing students of THIS country only
                    // (untagged students never count toward a country roll).
                    let maxSeq = 0;
                    db.students.forEach(s => {
                        if (centerCountry) {
                            const sCenter = s.studyCenterId ? db.studyCenters?.find(c => c.id === s.studyCenterId) : null;
                            const sCountry = s.country || (sCenter && sCenter.country) || '';
                            if (sCountry !== centerCountry) return;
                        }
                        if (s.admissionNumber && typeof s.admissionNumber === 'string') {
                            const parts2 = s.admissionNumber.split('/');
                            const last = parts2[parts2.length - 1];
                            const n = parseInt(last, 10);
                            if (!isNaN(n) && n > maxSeq) maxSeq = n;
                        }
                    });
                    const nextSeq = Math.max(admSeq, maxSeq) + 1;
                    // Save sequence
                    if (!db.settings) db.settings = [];
                    if (centerCountry) {
                        const idx2 = db.settings.findIndex(s => s.key === counterKey);
                        const cObj = idx2 >= 0 && db.settings[idx2].value && typeof db.settings[idx2].value === 'object' ? db.settings[idx2].value : {};
                        cObj[centerCountry] = nextSeq;
                        if (idx2 >= 0) db.settings[idx2] = { key: counterKey, value: cObj };
                        else db.settings.push({ key: counterKey, value: cObj });
                    } else {
                        const idx3 = db.settings.findIndex(s => s.key === counterKey);
                        if (idx3 >= 0) db.settings[idx3] = { key: counterKey, value: nextSeq };
                        else db.settings.push({ key: counterKey, value: nextSeq });
                    }
                    // Build admission number
                    const year = new Date().getFullYear().toString().slice(-2);
                    const month = String(new Date().getMonth() + 1).padStart(2, '0');
                    const seqStr = String(nextSeq).padStart(3, '0');
                    const admissionNumber = `${instituteCode}/${centerCode}/${month}-${year}/${seqStr}`;
                    const studentId = 'STU-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
                    const student = {
                        id: studentId, name, email, phone, program: prog, studyCenterId: studyCenterId || '', regionId: regionId || '',
                        admissionNumber, country: centerCountry, status: 'pending', year: 1, feeAmount: 0,
                        enrollDate: '', createdAt: new Date().toISOString(),
                        registrationRequestedAt: new Date().toISOString(), source: 'public-signup'
                    };
                    db.students.push(student);
                    saveDB();
                    broadcastLearnerChange('students', [student], { unresolvedToAll: false });
                    // Create admin alert
                    if (!db.alerts) db.alerts = [];
                    db.alerts.push({
                        id: 'ALERT-' + Date.now(), type: 'warning', severity: 'info',
                        title: 'New Registration Request',
                        message: `${name} has requested registration. Phone: ${phone}, Program: ${prog}. Admission#: ${admissionNumber}. Please review and approve or reject.`,
                        createdAt: new Date().toISOString(), read: false
                    });
                    saveDB();
                    broadcastEvent('db-change', { store: 'alerts' });
                    json(res, 200, { success: true, student, admissionNumber });
                } catch (e) { json(res, 400, { error: 'Invalid request body: ' + e.message }); }
            });
        } catch (e) { json(res, 500, { error: e.message || e }); }
        return true;
    }

    // Lesson drip engine â€” POST /api/drip/sync
    // action state | read | video | evaluate | manual. Server-authoritative: recomputes
    // completions (read seconds + lesson video watched >= 90% of its duration + linked-
    // quiz best >= 50), enforces the drip chain with per-course pacing
    // (course.dripDaysBetween; 0 = instant; default 3.5d) and the weekly fee gate,
    // then persists the authoritive unlock/completion records. Students act on their
    // own record only; staff may name any learner.
    if (parts.length === 3 && parts[1] === 'drip' && parts[2] === 'sync' && req.method === 'POST') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const user = getRequestUser(req);
        if (!user) return json(res, 401, { error: 'Unauthorized' });
        let raw = '';
        req.on('data', c => raw += c);
        req.on('end', () => {
            try {
                const parsed = JSON.parse(raw || '{}');
                const action = parsed.action || 'state';
                let sid = null;
                if (user.role === 'student') {
                    const su = user.user || {};
                    const own = String(su.studentId || user.username || '');
                    if (parsed.studentId && String(parsed.studentId) !== own) return json(res, 403, { error: 'Students may only manage their own drip state' });
                    sid = own;
                } else {
                    if (!parsed.studentId) return json(res, 400, { error: 'studentId required for staff requests' });
                    sid = String(parsed.studentId);
                }
                if (!sid) return json(res, 400, { error: 'Student not identified' });
                // A student cannot use the drip engine to read or advance a
                // lesson in a course the sequence gate has locked. Staff are
                // unaffected (they may preview/manage any course).
                if (user.role === 'student') {
                    let gateCourseId = parsed.courseId ? String(parsed.courseId) : '';
                    if (!gateCourseId && parsed.lessonId) {
                        const gl = (db.lessons || []).find(l => l && String(l.id) === String(parsed.lessonId));
                        gateCourseId = gl ? String(gl.courseId || '') : '';
                    }
                    if (gateCourseId) {
                        const gateSid = serverStudentId(user) || sid;
                        const gateAccess = courseGate.courseAccess(db, gateSid, gateCourseId);
                        if (!gateAccess.ok) {
                            return json(res, 403, { error: courseGate.lockedMessage(gateAccess), code: 'course_locked' });
                        }
                    }
                }
                db.lessonUnlocks = db.lessonUnlocks || [];
                db.lessonCompletions = db.lessonCompletions || [];
                const E = dripEngine;
                const persist = (stores) => {
                    (Array.isArray(stores) ? stores : [stores]).forEach(s => {
                        try { broadcastLearnerChange(s, [{ studentId: sid }]); } catch (e) {}
                    });
                    courseGate.invalidate();
                    saveDB();
                };
                let result = { ok: true, action };
                if (action === 'state') {
                    const sweep = E.dripSweep(db, sid, parsed.courseId ? String(parsed.courseId) : null);
                    if (sweep.changed) persist(['lessonUnlocks', 'lessonCompletions']);
                    const maps = E.dripMapsFor(db, sid);
                    result.unlocks = maps.unlocks;
                    result.completions = maps.completions;
                    result.paces = maps.paces;
                    result.fee = sweep.fee;
                    if (parsed.courseId) result.next = E.dripNextInfo(db, sid, String(parsed.courseId), null);
                } else if (action === 'read') {
                    if (!parsed.lessonId) return json(res, 400, { error: 'lessonId required' });
                    const lesson = (db.lessons || []).find(l => String(l.id) === String(parsed.lessonId));
                    if (!lesson) return json(res, 404, { error: 'Lesson not found' });
                    const add = Math.max(0, Math.min(86400, parseInt(parsed.readSecs, 10) || 0));
                    const reqSecs = E.dripReadEstimateSecs(E.dripLessonContent(db, lesson));
                    let comp = db.lessonCompletions.find(r => String(r.studentId) === String(sid) && String(r.lessonId) === String(lesson.id));
                    if (!comp) {
                        comp = { id: E.dripRecId('LC', sid, lesson.id), studentId: String(sid), lessonId: String(lesson.id), courseId: String(lesson.courseId || ''), readSecs: 0 };
                        db.lessonCompletions.push(comp);
                    }
                    if (parsed.reset === true) {
                        comp.readSecs = 0; comp.readDoneAt = null; comp.quizPassedAt = null; comp.quizBest = undefined; comp.completedAt = null;
                    } else {
                        comp.readSecs = Math.min((comp.readSecs || 0) + add, 86400);
                    }
                    comp.requiredSecs = reqSecs;
                    // Re-evaluate authoritatively so read time alone can complete a
                    // lesson (reading is tracked for EVERY lesson now, not just
                    // sequenced ones) and the chain can advance without waiting for
                    // a separate client 'evaluate' round trip.
                    const evaled = E.dripEvalCompletion(db, sid, lesson);
                    const sweepR = E.dripSweep(db, sid, String(lesson.courseId || ''));
                    if (sweepR.changed) persist(['lessonCompletions', 'lessonUnlocks']); else persist('lessonCompletions');
                    result.completion = evaled;
                    result.justCompleted = !!evaled.justCompleted;
                    result.videoRequired = !!evaled.videoRequired;
                    if (sweepR.changed) {
                        const maps = E.dripMapsFor(db, sid);
                        result.unlocks = maps.unlocks;
                        result.completions = maps.completions;
                        result.paces = maps.paces;
                    }
                } else if (action === 'video') {
                    // Watched-video seconds for one lesson. The client only credits
                    // FORWARD playback, and the server re-checks the duration ratio,
                    // so dragging the scrubber to the end does not complete a lesson.
                    if (!parsed.lessonId) return json(res, 400, { error: 'lessonId required' });
                    const lesson = (db.lessons || []).find(l => String(l.id) === String(parsed.lessonId));
                    if (!lesson) return json(res, 404, { error: 'Lesson not found' });
                    // Videos are tracked individually so Video 2 only opens
                    // after Video 1 has been watched.
                    const videos = E.dripLessonVideos(lesson);
                    const wanted = String(parsed.videoId || '');
                    const target = videos.find(v => String(v.id) === wanted) || videos[0];
                    if (!target || !E.dripVideoTrackable(target.url)) return json(res, 400, { error: 'This lesson has no trackable video' });
                    // The flow starts with the notes: never credit a video
                    // before the learner has spent the required reading time.
                    if (E.dripModeOfLesson(lesson) === 'drip' && E.dripLessonHasMedia(db, lesson) && !E.dripLessonReadDone(db, sid, lesson)) {
                        return json(res, 409, { error: 'Read the lesson notes first before watching the video.', code: 'read_required' });
                    }
                    // Never credit a video that is still locked behind the previous one.
                    const statesNow = E.dripVideoStates(lesson, db.lessonCompletions.find(r => String(r.studentId) === String(sid) && String(r.lessonId) === String(lesson.id)));
                    const targetState = statesNow.find(x => String(x.id) === String(target.id));
                    if (targetState && targetState.state === 'locked') return json(res, 409, { error: 'Finish the previous video first', videos: statesNow });
                    const add = Math.max(0, Math.min(86400, Math.round(Number(parsed.addSecs) || 0)));
                    const dur = Math.max(0, Math.min(60 * 60 * 12, Math.round(Number(parsed.durationSecs) || 0)));
                    let comp = db.lessonCompletions.find(r => String(r.studentId) === String(sid) && String(r.lessonId) === String(lesson.id));
                    if (!comp) {
                        comp = { id: E.dripRecId('LC', sid, lesson.id), studentId: String(sid), lessonId: String(lesson.id), courseId: String(lesson.courseId || ''), readSecs: 0 };
                        db.lessonCompletions.push(comp);
                    }
                    if (parsed.reset === true) {
                        comp.videoSecs = 0; comp.videoDoneAt = null;
                    } else {
                        // Cap credited seconds at the real duration (plus a small
                        // tolerance for player rounding) so a looping embed cannot
                        // bank unlimited credit.
                        const ceiling = dur > 0 ? dur * 1.25 : 86400;
                        // Credit accumulates: take the seconds already banked for
                        // THIS video, add the forward playback reported by the
                        // player, then cap at the real duration.
                        const banked = (comp.videoProgress && comp.videoProgress[target.id] && Number(comp.videoProgress[target.id].secs)) || (target.id === 'V1' ? Number(comp.videoSecs) || 0 : 0);
                        const total = Math.min(banked + add, ceiling);
                        E.dripRecordVideoProgress(comp, target.id, total, dur);
                        // Keep the legacy lesson-level fields in step so older
                        // screens keep reporting the same progress.
                        if (target.id === 'V1') comp.videoSecs = total;
                    }
                    if (dur > 0) comp.videoDurationSecs = dur;
                    const evaled = E.dripEvalCompletion(db, sid, lesson);
                    const sweepV = E.dripSweep(db, sid, String(lesson.courseId || ''));
                    if (sweepV.changed) persist(['lessonCompletions', 'lessonUnlocks']); else persist('lessonCompletions');
                    result.completion = evaled;
                    result.videoDone = !!evaled.videoDoneAt;
                    const videoStatesAfter = evaled.videoStates || E.dripVideoStates(lesson, evaled);
                    const targetStateAfter = videoStatesAfter.find(x => String(x.id) === String(target.id));
                    result.currentVideoDone = !!(targetStateAfter && targetStateAfter.done);
                    result.videos = videoStatesAfter;
                    result.justCompleted = !!evaled.justCompleted;
                    result.requiredRatio = E.DRIP_VIDEO_RATIO;
                    if (dur > 0) result.videoPct = Math.min(100, Math.round(((evaled.videoSecs || 0) / dur) * 100));
                    const maps = E.dripMapsFor(db, sid);
                    result.unlocks = maps.unlocks;
                    result.completions = maps.completions;
                    result.paces = maps.paces;
                } else if (action === 'evaluate') {
                    if (!parsed.lessonId) return json(res, 400, { error: 'lessonId required' });
                    const lesson = (db.lessons || []).find(l => String(l.id) === String(parsed.lessonId));
                    if (!lesson) return json(res, 404, { error: 'Lesson not found' });
                    const comp = E.dripEvalCompletion(db, sid, lesson);
                    const sweep = E.dripSweep(db, sid, String(lesson.courseId || ''));
                    if (sweep.changed) persist(['lessonUnlocks']);
                    persist('lessonCompletions');
                    result.completion = comp;
                    result.justCompleted = !!comp.justCompleted;
                    result.videoRequired = !!comp.videoRequired;
                    result.videoDone = !!comp.videoDoneAt;
                    result.videos = comp.videoStates || E.dripVideoStates(lesson, comp);
                    result.quiz = E.dripQuizBestForLesson(db, sid, lesson.id);
                    result.next = E.dripNextInfo(db, sid, String(lesson.courseId || ''), lesson.id);
                    result.fee = sweep.fee;
                    const maps = E.dripMapsFor(db, sid);
                    result.unlocks = maps.unlocks;
                    result.completions = maps.completions;
                    result.paces = maps.paces;
                } else if (action === 'manual') {
                    // Staff-only, except the learner's own choice to continue past a
                    // lesson quiz they have not passed.
                    const learnerOps = { 'quiz-overlook': true };
                    if (user.role === 'student' && !learnerOps[String(parsed.op)]) return json(res, 403, { error: 'Only staff can manage learner drip states' });
                    if (!parsed.lessonId || !parsed.op) return json(res, 400, { error: 'lessonId and op required' });
                    const lesson = (db.lessons || []).find(l => String(l.id) === String(parsed.lessonId));
                    if (!lesson) return json(res, 404, { error: 'Lesson not found' });
                    if (parsed.op === 'unlock') {
                        if (!db.lessonUnlocks.some(r => String(r.studentId) === String(sid) && String(r.lessonId) === String(lesson.id))) {
                            db.lessonUnlocks.push({ id: E.dripRecId('LU', sid, lesson.id), studentId: String(sid), lessonId: String(lesson.id), courseId: String(lesson.courseId || ''), unlockedAt: new Date().toISOString(), by: 'manual' });
                        }
                        persist('lessonUnlocks');
                    } else if (parsed.op === 'complete') {
                        const comp = E.dripEvalCompletion(db, sid, lesson);
                        const now = new Date().toISOString();
                        comp.readDoneAt = comp.readDoneAt || now; comp.quizPassedAt = comp.quizPassedAt || now; comp.completedAt = comp.completedAt || now;
                        if (E.dripVideoRequired(lesson)) comp.videoDoneAt = comp.videoDoneAt || now;
                        comp.manualBy = 'staff';
                        const sweep = E.dripSweep(db, sid, String(lesson.courseId || ''));
                        if (sweep.changed) persist(['lessonUnlocks', 'lessonCompletions']); else persist('lessonCompletions');
                        result.completion = comp;
                    } else if (parsed.op === 'repeat') {
                        const comp = E.dripEvalCompletion(db, sid, lesson, { resetForRepeat: true });
                        persist('lessonCompletions');
                        result.completion = comp;
                    } else if (parsed.op === 'reset') {
                        db.lessonCompletions = db.lessonCompletions.filter(r => !(String(r.studentId) === String(sid) && String(r.lessonId) === String(lesson.id)));
                        db.lessonUnlocks = db.lessonUnlocks.filter(r => !(String(r.studentId) === String(sid) && String(r.lessonId) === String(lesson.id)));
                        persist(['lessonCompletions', 'lessonUnlocks']);
                    } else if (parsed.op === 'quiz-overlook') {
                        // A learner who failed this lesson's quiz can choose to
                        // continue anyway. Recorded on the completion row so the
                        // attempt is auditable and the next lesson can open.
                        if (!parsed.allow && user.role === 'student') {
                            return json(res, 403, { error: 'Overlooking a lesson quiz requires your choice to be recorded' });
                        }
                        let comp = E.dripEvalCompletion(db, sid, lesson);
                        const q = E.dripQuizBestForLesson(db, sid, lesson.id);
                        if (q.passed) return json(res, 400, { error: 'This quiz is already passed' });
                        // Stamp the skip BEFORE re-evaluating so completion (and
                        // therefore the next lesson / pacing anchor) is updated.
                        comp.quizSkippedAt = new Date().toISOString();
                        comp.quizOverlookedBy = 'student';
                        comp.quizAttemptsAtSkip = q.attemptsUsed || 0;
                        comp = E.dripEvalCompletion(db, sid, lesson);
                        const sweep2 = E.dripSweep(db, sid, String(lesson.courseId || ''));
                        if (sweep2.changed) persist(['lessonCompletions', 'lessonUnlocks']); else persist('lessonCompletions');
                        result.completion = comp;
                        result.justCompleted = !!comp.justCompleted;
                        result.quiz = E.dripQuizBestForLesson(db, sid, lesson.id);
                        result.next = E.dripNextInfo(db, sid, String(lesson.courseId || ''), lesson.id);
                        auditLog('overlooked-quiz', 'lessonCompletions', { lessonId: lesson.id, attempts: q.attemptsUsed }, user && user.username);
                    } else if (parsed.op === 'quiz-retry') {
                        // Granting a further attempt after the retries ran out.
                        if (user.role === 'student') return json(res, 403, { error: 'Only staff can grant extra attempts' });
                        const comp2 = E.dripEvalCompletion(db, sid, lesson);
                        comp2.quizSkippedAt = null;
                        comp2.extraAttemptsGranted = (comp2.extraAttemptsGranted || 0) + 1;
                        persist('lessonCompletions');
                        result.completion = comp2;
                    } else {
                        return json(res, 400, { error: 'Unknown op' });
                    }
                    const maps = E.dripMapsFor(db, sid);
                    result.unlocks = maps.unlocks;
                    result.completions = maps.completions;
                    result.paces = maps.paces;
                } else {
                    return json(res, 400, { error: 'Unknown action' });
                }
                json(res, 200, result);
            } catch (e) {
                console.error('drip sync error:', e && e.message);
                json(res, 500, { error: e.message || 'Drip sync failed' });
            }
        });
        return true;
    }

    // Temperament Survey (Lesson 7) — GET/POST /api/temperament-survey
    // The 80 questions, Table 1 key and Table 2 conversion live in
    // temperament-survey.js. Scoring is always server-authoritative; results
    // are stored on the learner's existing lessonCompletions row (no new store).
    if (parts.length === 2 && parts[1] === 'temperament-survey' && (req.method === 'GET' || req.method === 'POST')) {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const user = getRequestUser(req);
        if (!user) return json(res, 401, { error: 'Unauthorized' });
        const E = dripEngine;
        const T = temperament;
        const findSurveyLesson = (id) => (db.lessons || []).find(l => l && String(l.id) === String(id) && T.isSurveyLesson(l));
        const studentLessonAccess = (lesson, sid) => {
            if (!lesson) return { ok: false, error: 'Lesson not found', status: 404 };
            if (user.role !== 'student') return { ok: true };
            if (lesson.published === false) return { ok: false, error: 'This lesson is not available yet.', status: 403, code: 'lesson_locked' };
            const cid = String(lesson.courseId || '');
            if (cid) {
                const ga = courseGate.courseAccess(db, sid, cid);
                if (!ga.ok) return { ok: false, error: courseGate.lockedMessage(ga), status: 403, code: 'course_locked' };
            }
            const mode = E.dripModeOfLesson(lesson);
            if (mode === 'date' && lesson.publishAt && new Date(lesson.publishAt).getTime() > Date.now()) {
                return { ok: false, error: 'This lesson is not available yet.', status: 403, code: 'lesson_locked' };
            }
            if (mode === 'drip') {
                const unlocked = (db.lessonUnlocks || []).some(r => r && String(r.studentId) === String(sid) && String(r.lessonId) === String(lesson.id));
                const compNow = (db.lessonCompletions || []).find(r => r && String(r.studentId) === String(sid) && String(r.lessonId) === String(lesson.id));
                if (!unlocked && !(compNow && compNow.completedAt)) {
                    return { ok: false, error: 'This lesson is locked. Complete the earlier steps first.', status: 403, code: 'lesson_locked' };
                }
            }
            return { ok: true };
        };
        const resultPayload = (comp) => {
            if (!comp || !comp.temperamentResult) return null;
            const out = T.decorateResult(Object.assign({}, comp.temperamentResult, {
                completedAt: comp.temperamentResult.completedAt || comp.temperamentCompletedAt || null
            }));
            if (out && !out.completedAt) out.completedAt = comp.temperamentCompletedAt || null;
            return out;
        };
        if (req.method === 'GET') {
            const lessonId = urlObj.searchParams.get('lessonId') || '';
            if (!lessonId) return json(res, 400, { error: 'lessonId required' });
            const lesson = findSurveyLesson(lessonId);
            if (!lesson) return json(res, 404, { error: 'Temperament survey not found for this lesson' });
            const sid = user.role === 'student' ? (serverStudentId(user) || '') : '';
            if (user.role === 'student') {
                if (!sid) return json(res, 403, { error: 'Student not identified' });
                const access = studentLessonAccess(lesson, sid);
                if (!access.ok) return json(res, access.status || 403, { error: access.error, code: access.code || undefined });
            }
            let result = null, completedAt = null;
            if (sid) {
                const comp = (db.lessonCompletions || []).find(r => r && String(r.studentId) === String(sid) && String(r.lessonId) === String(lesson.id));
                if (comp && comp.temperamentResult) {
                    result = resultPayload(comp);
                    completedAt = comp.temperamentCompletedAt || (result && result.completedAt) || null;
                    if (result) result.completedAt = completedAt;
                }
            }
            return json(res, 200, {
                ok: true,
                lessonId: String(lesson.id),
                config: T.publicConfig(lesson),
                questions: T.publicQuestions(),
                options: ['YES', 'NO'],
                result,
                completedAt
            });
        }
        // POST /api/temperament-survey — learner submits all 80 answers.
        let raw = '';
        let tooBig = false;
        req.on('data', c => { raw += c; if (raw.length > 100000) tooBig = true; });
        req.on('end', () => {
            try {
                if (tooBig) return json(res, 413, { error: 'Survey submission too large' });
                if (user.role !== 'student') return json(res, 403, { error: 'Only learners can submit the temperament survey' });
                const sid = serverStudentId(user) || '';
                if (!sid) return json(res, 403, { error: 'Student not identified' });
                let parsed;
                try { parsed = JSON.parse(raw || '{}'); } catch (e) { return json(res, 400, { error: 'Invalid request body' }); }
                const lessonId = parsed.lessonId != null ? String(parsed.lessonId) : '';
                if (!lessonId) return json(res, 400, { error: 'lessonId required' });
                const lesson = findSurveyLesson(lessonId);
                if (!lesson) return json(res, 404, { error: 'Temperament survey not found for this lesson' });
                const access = studentLessonAccess(lesson, sid);
                if (!access.ok) return json(res, access.status || 403, { error: access.error, code: access.code || undefined });
                const check = T.validateAnswers(parsed.answers);
                if (!check.ok) {
                    const remaining = check.missing.length + check.invalid.length;
                    return json(res, 400, {
                        error: 'Please answer all 80 questions with YES or NO. ' + remaining + ' question' + (remaining === 1 ? '' : 's') + ' still need' + (remaining === 1 ? 's' : '') + ' an answer.',
                        code: 'incomplete_answers',
                        missing: check.missing,
                        invalid: check.invalid
                    });
                }
                const scored = T.scoreTemperament(check.answers);
                const now = new Date().toISOString();
                db.lessonCompletions = db.lessonCompletions || [];
                db.lessonUnlocks = db.lessonUnlocks || [];
                let comp = db.lessonCompletions.find(r => r && String(r.studentId) === String(sid) && String(r.lessonId) === String(lesson.id));
                if (!comp) {
                    comp = { id: E.dripRecId('LC', sid, lesson.id), studentId: String(sid), lessonId: String(lesson.id), courseId: String(lesson.courseId || ''), readSecs: 0 };
                    db.lessonCompletions.push(comp);
                }
                const prevCompletedAt = comp.completedAt || null;
                comp.temperamentResult = {
                    version: T.VERSION,
                    completedAt: now,
                    answers: check.answers,
                    raw: scored.raw,
                    percent: scored.percent,
                    ranked: scored.ranked,
                    blend: scored.blend,
                    primary: scored.primary,
                    secondary: scored.secondary,
                    gap: scored.gap,
                    isBlended: scored.isBlended,
                    balanced: scored.balanced
                };
                comp.temperamentCompletedAt = now;
                // Re-evaluate authoritatively (the survey is now required for this
                // lesson) and sweep the drip chain so the next lesson can unlock.
                const evaled = E.dripEvalCompletion(db, sid, lesson);
                if (!evaled.completedAt && prevCompletedAt) evaled.completedAt = prevCompletedAt;
                const sweep = E.dripSweep(db, sid, String(lesson.courseId || ''));
                try { broadcastLearnerChange('lessonCompletions', [{ studentId: sid }]); } catch (e) {}
                if (sweep.changed) { try { broadcastLearnerChange('lessonUnlocks', [{ studentId: sid }]); } catch (e) {} }
                try { courseGate.invalidate(); } catch (e) {}
                saveDB();
                const maps = E.dripMapsFor(db, sid);
                const result = resultPayload(evaled);
                json(res, 200, {
                    ok: true,
                    result,
                    completion: evaled,
                    justCompleted: !!evaled.justCompleted || (!prevCompletedAt && !!evaled.completedAt),
                    unlocks: maps.unlocks,
                    completions: maps.completions,
                    paces: maps.paces,
                    fee: sweep.fee,
                    next: E.dripNextInfo(db, sid, String(lesson.courseId || ''), lesson.id)
                });
            } catch (e) {
                console.error('temperament survey error:', e && e.message);
                json(res, 500, { error: 'Unable to save survey result' });
            }
        });
        return true;
    }

    // Externalized document content â€” /api/doc-content/:key
    // GET  -> returns the raw PDF bytes for a stored document
    // PUT  -> stores base64 JSON body as the doc's file (certificate write path)
    if (parts[1] === 'doc-content' && req.method === 'GET' && parts.length === 3) {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const user = getRequestUser(req);
        if (!canAccessStore(user, 'certificates', 'GET')) return json(res, 403, { error: 'Forbidden' });
        const key = parts[2];
        const file = docPath(key);
        if (!fs.existsSync(file)) return json(res, 404, { error: 'Not found' });
        try {
            const buf = fs.readFileSync(file);
            res.writeHead(200, {
                'Content-Type': 'application/pdf',
                'Content-Length': buf.length,
                'Content-Disposition': 'inline; filename="' + docSafeKey(key) + '.pdf"',
                'X-Content-Type-Options': 'nosniff',
                'Cache-Control': 'no-store'
            });
            res.end(buf);
        } catch (e) { json(res, 500, { error: e.message || e }); }
        return true;
    }
    if (parts[1] === 'doc-content' && req.method === 'PUT' && parts.length === 3) {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const user = getRequestUser(req);
        if (!canAccessStore(user, 'certificates', 'PUT')) return json(res, 403, { error: 'Forbidden' });
        const key = parts[2];
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const parsed = JSON.parse(body);
                const b64 = (parsed && parsed.base64) ? String(parsed.base64) : '';
                if (!b64) return json(res, 400, { error: 'Missing base64' });
                ensureDocStore();
                const buf = Buffer.from(b64, 'base64');
                fs.writeFileSync(docPath(key), buf);
                json(res, 200, { ok: true, contentPath: '/api/doc-content/' + encodeURIComponent(key) });
            } catch (e) { json(res, 400, { error: 'Invalid body: ' + e.message }); }
        });
        return true;
    }
    if (parts[1] === 'doc-content' && req.method === 'DELETE' && parts.length === 3) {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const user = getRequestUser(req);
        if (!canDeleteData(user)) return json(res, 403, { error: 'Only the owner or an administrator can delete data' });
        const file = docPath(parts[2]);
        try { if (fs.existsSync(file)) fs.unlinkSync(file); json(res, 200, { ok: true }); }
        catch (e) { json(res, 500, { error: e.message || e }); }
        return true;
    }

    // Raw PDF template stream — bypasses the settings JSON/base64 pipeline so the
    // generator always loads the authoritative bytes from disk (docs/settings-<key>-template.pdf).
    if (parts.length === 3 && parts[1] === 'settings-template' && req.method === 'GET') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const key = parts[2];
        if (!SETTINGS_BLOBS[key]) return json(res, 404, { error: 'Unknown template' });
        const user = getRequestUser(req);
        if (!canAccessStore(user, 'certificates', 'GET')) return json(res, 403, { error: 'Forbidden' });
        const tplType = key === 'completionPdfConfig' ? 'completion' : key === 'diplomaPdfConfig' ? 'diploma' : null;
        if (tplType && !docTypeEnabledFor(user, tplType)) {
            return json(res, 403, { error: 'Generate ' + tplType + ' is disabled for your country by the administrator' });
        }
        const file = settingsBlobPath(key);
        if (!fs.existsSync(file)) return json(res, 404, { error: 'No template stored. Upload a PDF template in Settings.' });
        try {
            const buf = fs.readFileSync(file);
            res.writeHead(200, {
                'Content-Type': 'application/pdf',
                'Content-Length': buf.length,
                'Content-Disposition': 'inline; filename="template.pdf"',
                'X-Content-Type-Options': 'nosniff',
                'Cache-Control': 'no-store'
            });
            res.end(buf);
        } catch (e) { json(res, 500, { error: e.message || e }); }
        return true;
    }

    // -----------------------------------------------------------
    // Security & cleanup endpoints â€” /api/security/*
    // (admin only)
    // -----------------------------------------------------------
    if (parts.length >= 2 && parts[1] === 'security') {
        const secUser = getRequestUser(req);
        if (!secUser || (!hasAdminPrivileges(secUser) && secUser.role !== 'assistant')) return json(res, 403, { error: 'Admin only' });
        if (secUser.role === 'assistant' && parts[2] !== 'status') return json(res, 403, { error: 'Admin only' });
        if (parts.length === 2 || parts[2] === 'status') {
            const blocked = [];
            SECURE.blockedFiles.forEach(p => blocked.push(relTracked(p)));
            const secAudit = (db.audit || []).filter(a => String(a.action || '').indexOf('tamper') !== -1 || String(a.entity || '') === 'security').slice(-15);
            return json(res, 200, {
                ok: true,
                baseline: SECURE.manifest ? { createdAt: SECURE.manifest.createdAt, updatedAt: SECURE.manifest.updatedAt, files: Object.keys(SECURE.manifest.files).length } : null,
                lastCheck: SECURE.lastCheck,
                blockedFiles: blocked,
                candidates: collectCleanupCandidates(),
                candidatesAt: SECURE.candidatesAt,
                recentSecurityAudit: secAudit
            });
        }
        if (parts[2] === 'check' && req.method === 'POST') {
            runIntegrityCheck();
            return json(res, 200, { ok: true, lastCheck: SECURE.lastCheck, blockedFiles: Array.from(SECURE.blockedFiles).map(relTracked) });
        }
        if (parts[2] === 'rebaseline' && req.method === 'POST') {
            createIntegrityBaseline();
            auditLog('rebaselined', 'security', { files: Object.keys(SECURE.manifest.files).length }, secUser.username);
            return json(res, 200, { ok: true, message: 'Baseline updated — all served code files are now trusted.' });
        }
        if (parts[2] === 'cleanup' && req.method === 'POST') {
            let body = '';
            req.on('data', c => body += c);
            req.on('end', () => {
                try {
                    const parsed = JSON.parse(body) || {};
                    const confirmations = Array.isArray(parsed.confirmations) ? parsed.confirmations : [];
                    const results = applyCleanupConfirmations(confirmations);
                    json(res, 200, results);
                } catch (e) { json(res, 400, { error: 'Invalid JSON' }); }
            });
            return true;
        }
        return json(res, 404, { error: 'Unknown security action' });
    }

    // -----------------------------------------------------------
    // Generic DB CRUD endpoints â€” /api/db/:store[/:key]
    // -----------------------------------------------------------
    // GET /api/db/batch?stores=users,students,courses  â€” batch fetch multiple stores
    if (parts.length >= 3 && parts[1] === 'db' && parts[2] === 'batch' && req.method === 'GET') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const user = getRequestUser(req);
        const names = (urlObj.searchParams.get('stores') || '').split(',').filter(Boolean);
        const result = {};
        let gateLookup = null;
        let learnerCtx = null;
        for (const name of names) {
            if (!db[name]) db[name] = [];
            if (!canAccessStore(user, name, 'GET')) { result[name] = []; continue; }
            // Exams and quizzes share one learner context per batch instead of
            // re-scanning submissions/registrations twice for the same request.
            let rows;
            if (user && user.role === 'student' && (name === 'exams' || name === 'quizzes')) {
                if (!learnerCtx) learnerCtx = learnerAssessmentContext(user);
                rows = filterStoreForUser(user, name, db[name], { learnerCtx });
            } else {
                rows = filterStoreForUser(user, name, db[name]);
            }
            if (user && user.role === 'student' && COURSE_GATED_READ_STORES.has(name)) {
                if (!gateLookup) gateLookup = courseGateLookup();
                rows = filterCourseLockedRows(user, name, rows, gateLookup);
            }
            const previewB = (user && hasAdminPrivileges(user)) ? (urlObj.searchParams.get('preview') || '') : '';
            if (previewB) {
                try { console.log('[preview] admin ' + user.username + ' viewing as ' + previewB + ' store=' + name); } catch {}
                rows = filterStoreForUser({ role: 'coordinator', username: user.username, user: { role: 'coordinator', country: previewB } }, name, rows);
            }
            if (name === 'settings' && !hasAdminPrivileges(user)) {
                rows = rows.filter(r => r && r.key !== 'smsSettings');
            }
            rows = backfillCertIdentifiers(name, rows);
            rows = externalizeStoreRecords(name, rows);
            if (name === 'settings') rows = rows.map(injectSettingsBlobs);
            if (name === 'settings' && !hasAdminPrivileges(user)) {
                rows = rows.map(r => (r && r.key === 'mpesa') ? { key: 'mpesa', payButtonEnabled: !!((r.value || r).payButtonEnabled) } : r);
            }
            if (name === 'settings' && user && user.role === 'student') {
                rows = studentSettingsView(user, rows);
            }
            // Anonymous callers only ever see the public slice of these stores.
            if (!user) {
                if (name === 'settings') rows = publicSettingsView(rows);
                else if (name === 'studyCenters') rows = rows.map(r => projectRecord(r, PUBLIC_CENTER_FIELDS));
                else if (name === 'regions') rows = rows.map(r => projectRecord(r, PUBLIC_REGION_FIELDS));
            }
            if (user && user.role === 'student' && name === 'lessons') {
                rows = rows.map(r => projectRecord(r, STUDENT_LESSON_FIELDS));
            } else if (user && user.role === 'student' && name === 'notes') {
                rows = rows.map(r => projectRecord(r, STUDENT_NOTE_FIELDS));
            }
            result[name] = rows;
        }
return json(res, 200, result);
    }

    // POST /api/db/batch — upsert many records in ONE request: one broadcast, one debounced
    // save. Used by attendance save (was N sequential PUTs + N broadcasts per student).
    if (parts.length === 3 && parts[1] === 'db' && parts[2] === 'batch' && req.method === 'POST') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const user = getRequestUser(req);
        if (!user) return json(res, 401, { error: 'Not authenticated' });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
            try {
                const parsed = JSON.parse(body);
                const store = parsed.store;
                const records = parsed.records;
                if (!store || !Array.isArray(records)) return json(res, 400, { error: 'Expected { store, records[] }' });
                if (!canAccessStore(user, store, 'PUT')) return json(res, 403, { error: 'Insufficient permissions for this resource' });
                // Official/final transcript records are issued ONLY by the owner
                // or the overall administrator. Coordinators/assistants can still
                // generate their other letters/certificates.
                if (store === 'transcriptVerifications' && !isOwnerOrAdminUser(user)) {
                    return json(res, 403, { error: 'Only the owner or an administrator can write transcript verification records' });
                }
                const KEY_PATHS = { settings: 'key', counters: 'key', users: 'username', transcriptVerifications: 'docId', manuals: 'id' };
                const keyPath = KEY_PATHS[store] || 'id';
                if (!db[store]) db[store] = [];
                const result = { ok: 0, errors: [] };
                const isDocStore = store === 'certificates' || store === 'idCards' || store === 'idcards';
                // One key -> array-index lookup for the whole batch instead of
                // running find() + findIndex() per record (O(n²) on big stores).
                const _batchSig = (v) => typeof v + ':' + String(v);
                const _batchIndex = new Map();
                for (let _bi = 0; _bi < db[store].length; _bi++) {
                    const _bx = db[store][_bi];
                    if (!_bx || _bx[keyPath] === undefined || _bx[keyPath] === null) continue;
                    const _bs = _batchSig(_bx[keyPath]);
                    if (!_batchIndex.has(_bs)) _batchIndex.set(_bs, _bi);
                }
                const _batchTouched = [];
                for (const rec of records) {
                    if (!rec || typeof rec !== 'object') { result.errors.push({ error: 'Not an object' }); continue; }
                    if (store === 'certificates' && (rec.type === 'transcript' || rec.type === 'final-transcript') && !isOwnerOrAdminUser(user)) {
                        result.errors.push({ error: 'Only the owner or an administrator can generate official/final transcripts' });
                        continue;
                    }
                    if ((store === 'alumniEnrollments' || store === 'enrollments') && user && user.role === 'student' && (store === 'alumniEnrollments' || isAlumniAccount(user))) {
                        result.errors.push({ error: store === 'alumniEnrollments' ? 'Use single-record alumni enrollment' : 'Alumni course access is managed through alumni enrolment' });
                        continue;
                    }
                    if (store === 'settings') {
                        const extErr = externalizeSettingsRecord(rec);
                        if (extErr) { result.errors.push({ error: extErr }); continue; }
                    }
                    let r = rec;
                    if (isDocStore) {
                        r = archiveHtmlContent(externalizeCertificate(rec).record);
                    }
                    if (isDocStore && (r.type === 'diploma' || r.type === 'completion') && !docTypeEnabledFor(user, r.type)) {
                        result.errors.push({ error: 'Generate ' + r.type + ' is disabled for your country by the administrator' });
                        continue;
                    }
                    sanitizeBodyFields(r, 20000, isDocStore ? ['content'] : (store === 'settings' ? brandingImageKeys(rec) : null));
                    const pk = r[keyPath];
                    if (pk === undefined || pk === null) { result.errors.push({ error: 'Missing key field "' + keyPath + '"' }); continue; }
                    // Batch writes must obey the same per-settings-key rules as
                    // PUT/POST /api/db/settings/:key. Otherwise an overall admin
                    // could silently overwrite the owner's tab map or another
                    // privileged key by routing it through /api/db/batch.
                    if (store === 'settings') {
                        if (r.key === 'maintenance' && !hasAdminPrivileges(user)) { result.errors.push({ key: pk, error: 'Only administrators can change maintenance mode' }); continue; }
                        if (r.key === 'sessionSecurity' && !isOwnerOrAdminUser(user)) { result.errors.push({ key: pk, error: 'Only administrators can change session security' }); continue; }
                        if (r.key === 'assistantAccess' && !hasAdminPrivileges(user)) { result.errors.push({ key: pk, error: 'Only administrators can change assistant access' }); continue; }
                        if ((r.key === 'diplomaPdfConfig' || r.key === 'completionPdfConfig') && !hasAdminPrivileges(user)) { result.errors.push({ key: pk, error: 'Only the owner or an administrator can change official document templates and signatures' }); continue; }
                        if (r.key === 'adminAccess' && !isOwnerUser(user)) { result.errors.push({ key: pk, error: 'Only the owner can change which tabs the administrator may open' }); continue; }
                        if (r.key === 'owner' && !isOwnerUser(user)) { result.errors.push({ key: pk, error: 'Only the owner can change the owner account' }); continue; }
                    }
                    const _bsB = _batchSig(pk);
                    const _bIdx = _batchIndex.has(_bsB) ? _batchIndex.get(_bsB) : -1;
                    const _exB = _bIdx >= 0 ? db[store][_bIdx] : null;
                    preserveDocIdentity(store, r, _exB);
                    const _scB = scopeWrite(user, store, r, _exB);
                    if (_scB) { result.errors.push({ error: _scB }); continue; }
                    if (store === 'alumniEnrollments' && user && user.role === 'student') {
                        const alumniBatchErr = studentAlumniEnrollmentError(user, r, _exB);
                        if (alumniBatchErr) { result.errors.push({ error: alumniBatchErr }); continue; }
                    }
                    const _gateB = courseGateWriteDenied(user, store, r);
                    if (_gateB) { result.errors.push({ key: pk, error: _gateB, code: 'course_locked' }); continue; }
                    const idx = _bIdx;
                    if (idx >= 0) db[store][idx] = r;
                    else {
                        db[store].push(r);
                        _batchIndex.set(_bsB, db[store].length - 1);
                    }
                    _batchTouched.push(r);
                    if (store === 'settings' && r && r.key === 'contentGate') {
                        auditContentGateChange(_exB, r, user);
                    } else if (MUTATION_AUDIT_STORES.has(store)) {
                        try {
                            auditLog(idx >= 0 ? 'update' : 'create', store,
                                auditRecordSummary(store, r), (user && user.username) || 'anonymous');
                        } catch (e) {}
                    }
                    result.ok++;
                }
                if (result.ok) {
                    if (COURSE_GATE_INVALIDATE_STORES.has(store)) courseGate.invalidate();
                    if (store === 'students' || store === 'studyCenters' || store === 'regions') invalidateCountryIndex();
                    if (store === 'settings') invalidateSettingsCache();
                    broadcastStoreSignal(store, _batchTouched, { unresolvedToAll: store !== 'students' });
                    saveDB();
                }
                return json(res, 200, result);
            } catch (e) { return json(res, 400, { error: 'Invalid JSON' }); }
        });
        return true;
    }

    // DELETE /api/db/settings/prune-audit?keep=N  â€” admin only prune audit log
    if (parts.length >= 3 && parts[1] === 'db' && parts[2] === 'settings' && parts[3] === 'prune-audit' && req.method === 'DELETE') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const user = getRequestUser(req);
        if (!canDeleteData(user)) return json(res, 403, { error: 'Only the owner or an administrator can delete data' });
        const keepCount = parseInt(urlObj.searchParams.get('keep')) || 0;
        if (keepCount > 0) {
            db.audit = db.audit.slice(-keepCount);
        } else {
            db.audit = [];
        }
        // Pruning is an explicit instruction, so the archive goes with it.
        clearLogArchive('audit');
        saveDB();
        broadcastEvent('db-change', { store: 'audit' });
        return json(res, 200, { ok: true, remaining: db.audit.length });
    }

    // DELETE /api/db/settings/prune-login-events?days=D&keep=N   (or &clear=1)
    // Admin only. Cleans the RAW sign-in log (window + archive); the compact
    // daily summary is always kept.
    if (parts.length >= 3 && parts[1] === 'db' && parts[2] === 'settings' && parts[3] === 'prune-login-events' && req.method === 'DELETE') {
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);
        const user = getRequestUser(req);
        if (!canDeleteData(user)) return json(res, 403, { error: 'Only the owner or an administrator can delete data' });
        const result = pruneLoginEvents({
            clearAll: urlObj.searchParams.get('clear') === '1',
            days: parseInt(urlObj.searchParams.get('days')) || 0,
            keep: parseInt(urlObj.searchParams.get('keep')) || 0
        });
        auditLog('login-log-clean', 'system', result, (user && user.username) || 'admin');
        return json(res, 200, Object.assign({ ok: true }, result));
    }

    if (parts.length >= 2 && parts[1] === 'db') {
        const store = decodeURIComponent(parts[2]);
        const key = parts[3] ? decodeURIComponent(parts[3]) : null;

        // Maintenance mode: only admins can touch data
        if (isMaintenanceActive() && !isAdminRequest(req)) return maintenanceBlocked(res);

        // Authorization check
        const user = getRequestUser(req);
        // Global deletion rule: no role other than the owner/admin may remove
        // any record (lessons, students, courses, or any other store), even if
        // a store-level rule would otherwise allow that role to write.
        // A student may still drop (delete) their OWN enrollment record — that
        // is self-service on their own record, not administrative deletion of
        // another's data. Ownership is re-verified server-side below. Everything
        // else (store clears, lessons, students, courses, other people's data)
        // stays owner/admin only.
        if (req.method === 'DELETE' && !canDeleteData(user)) {
            const selfDrop = store === 'enrollments' && !!key && user && user.role === 'student';
            if (!selfDrop) {
                return json(res, 403, { error: 'Only the owner or an administrator can delete data' });
            }
        }
        // Students may NOT write users — EXCEPT their own terms-acceptance record,
        // which is read by the Terms modal at login. The PUT handler below still
        // verifies ownership and limits the mutated fields.
        const studentSelfTerms = req.method === 'PUT' && store === 'users' && user && user.role === 'student';
        // Branding is public/cosmetic (school name, logo, terms) and is already
        // injected into every served HTML page for ANONYMOUS visitors (see the
        // branding injection in serveIndex). Therefore any authenticated user —
        // including a coordinator — may always READ the branding key; it contains
        // nothing sensitive and mirrors what anonymous visitors already get.
        // The academic key (program names + fees) is likewise read-only operational
        // config that coordinators need to open the Add Student / Quick Enroll
        // forms (program feeds + fee auto-fill); it is never granted for writes.
        // The PDF generator configs (diploma/completion template + field layout) and
        // the per-country documentGenFlags toggles are readable by anyone who can
        // access the certificates store (coordinators generate these documents
        // themselves). Per-country OFF flags are enforced server-side on writes.
        const certCapableRead = !!user && canAccessStore(user, 'certificates', 'GET');
        // A role's own tab-access map must always be readable by that role.
        // Otherwise switching OFF the assistant's Settings tab would stop the
        // assistant from loading assistantAccess at all, and every hidden tab
        // would silently reappear in their sidebar.
        const assistantAccess = user && user.role === 'assistant' ? settingValue('assistantAccess') : null;
        const ownAccessRead = req.method === 'GET' && store === 'settings' && !!user && (
            (user.role === 'assistant' && key === 'assistantAccess') ||
            // The Audit screen needs its prune defaults even when the
            // assistant's Settings tab is switched off.
            (user.role === 'assistant' && key === 'audit' && assistantAccess && assistantAccess.audit !== false) ||
            (hasAdminPrivileges(user) && !isOwnerUser(user) && key === 'adminAccess')
        );
        const settingsReadExempt = req.method === 'GET' && store === 'settings' && (
            key === 'branding' || key === 'academic' ||
            (key === 'announcementBanner' && user && user.role === 'student') || ownAccessRead ||
            (certCapableRead && (key === 'completionPdfConfig' || key === 'diplomaPdfConfig' || key === 'documentGenFlags'))
        );
        if (!studentSelfTerms && !settingsReadExempt && !canAccessStore(user, store, req.method)) {
            return json(res, 403, { error: 'Insufficient permissions for this resource' });
        }

        // KeyPath mapping (default = 'id')
        const KEY_PATHS = {
            settings: 'key',
            counters: 'key',
            users: 'username',
            transcriptVerifications: 'docId',
            manuals: 'id'
        };
        const keyPath = KEY_PATHS[store] || 'id';

        // Ensure the store array exists in the DB
        if (!db[store]) db[store] = [];

        // Stores whose records may be pushed over the live stream to EVERY signed-in
// browser so screens can update without refetching. Only non-personal teaching
// content belongs here. Stores holding personal or secret data (users incl.
// password hashes/session tokens, students, messages, whatsappLog, smsLog,
// payments, grades, certificates, idCards, attendance, enrollments,
// examRegistrations, retakeRequests) are deliberately EXCLUDED and keep the
// signal-only broadcast, so no record can ever leak to the wrong person.
const LIVE_PUSH_STORES = new Set([
    'exams', 'quizzes', 'lessons', 'notes', 'courses',
    'questionBank', 'studyCenters', 'regions', 'announcements',
    'categories', 'programs', 'manuals'
]);

// Helper to save DB after mutations â€” broadcast FIRST so clients get instant notification
        function mutate(record, action) {
            // The sequence gate caches per-student status for a few seconds.
            // Drop it immediately on any write that can change the answer.
            if (COURSE_GATE_INVALIDATE_STORES.has(store)) courseGate.invalidate();
            // Invalidate derived-country index whenever its inputs change so
            // new students/centers/regions are resolvable immediately.
            if (store === 'students' || store === 'studyCenters' || store === 'regions') {
                invalidateCountryIndex();
            }
            if (store === 'settings') {
                invalidateSettingsCache();
                // Which tabs the owner grants the overall admin is a security
                // decision: every change is written to the audit trail.
                if (record && record.key === 'adminAccess') {
                    const acc = record.value !== undefined ? record.value : record;
                    const off = Object.keys(acc || {}).filter(k => k !== 'key' && k !== 'value' && acc[k] === false);
                    auditLog(action === 'delete' ? 'access-cleared' : 'access-change', 'adminAccess',
                        { disabledTabs: off, role: 'admin' }, user && user.username);
                }
            }
            if (record && record._cleared) record = null;            // whole-store clear: signal only
            // Generic create/update audit for high-risk stores. Deletes have
            // their own entry; contentGate/adminAccess have richer, dedicated
            // entries and must not be duplicated here.
            if (record && action !== 'delete' && MUTATION_AUDIT_STORES.has(store)) {
                const skipDetailed = store === 'settings' && record.key && (record.key === 'contentGate' || record.key === 'adminAccess');
                if (!skipDetailed) {
                    try {
                        auditLog(action === 'insert' ? 'create' : 'update', store,
                            auditRecordSummary(store, record), (user && user.username) || 'anonymous');
                    } catch (e) {}
                }
            }
            if (record && LIVE_PUSH_STORES.has(store)) {
                broadcastStoreChange(store, record, action || (record._deleted ? 'delete' : 'upsert'));
            } else if (record && LEARNER_TARGETED_STORES.has(store)) {
                broadcastLearnerChange(store, [record], { unresolvedToAll: store !== 'students' });
            } else {
                broadcastEvent('db-change', { store });
            }
            saveDB();
        }

        // GET /api/db/:store   â€” return all records (with optional ?index=&value= filter, ?page=&limit=)
        if (req.method === 'GET' && !key) {
            let results = db[store] || [];

            // The alerts store grows continuously. The dashboard only shows the
            // newest ones, so cap the RESPONSE - the full history stays on disk.
            if (store === 'alerts' && results.length > 500) {
                results = results.slice().sort((x, y) => String(y.createdAt || '').localeCompare(String(x.createdAt || ''))).slice(0, 500);
            }
            
            // The audit trail also grows without bound. Show the newest entries;
            // the full history stays on disk and the prune endpoint still works.
            if (store === 'audit' && results.length > 800) {
                results = results.slice().sort((x, y) => String(y.timestamp || y.date || '').localeCompare(String(x.timestamp || x.date || ''))).slice(0, 800);
            }
            // Students only see their own student/user records (including
            // their own payments, handled by filterStoreForUser so the batch
            // endpoint enforces the exact same rule).
            results = filterStoreForUser(user, store, results);
            // Locked course material is hidden from students even if they call
            // the API directly (the browser guard is only a convenience).
            if (user && user.role === 'student' && COURSE_GATED_READ_STORES.has(store)) {
                results = filterCourseLockedRows(user, store, results);
            }
            // Overall-admin deep dive: ?preview=<country> re-scopes this read
            // exactly as that country's coordinator sees it. Admin only, read-only,
            // console-logged; it can only narrow, never widen.
            const previewA = (user && hasAdminPrivileges(user)) ? (urlObj.searchParams.get('preview') || '') : '';
            if (previewA) {
                try { console.log('[preview] admin ' + user.username + ' viewing as ' + previewA + ' store=' + store); } catch {}
                results = filterStoreForUser({ role: 'coordinator', username: user.username, user: { role: 'coordinator', country: previewA } }, store, results);
            }

            // Non-admins must not read credential-bearing settings records
            if (store === 'settings' && !hasAdminPrivileges(user)) {
                results = results.filter(r => r && r.key !== 'smsSettings');
            }
            // For a country-scoped viewer (or admin previewing a country), the
            // branding record they receive is the country's own identity merged
            // over the global branding (brandName, initials, phone, postal).
            if (store === 'settings') {
                const effUser = previewA ? { role: 'coordinator', username: user.username, user: { role: 'coordinator', country: previewA } } : user;
                results = results.map(r => (r && r.key === 'branding') ? applyCountryBranding(effUser, r) : r);
            }
            
            const indexParam = urlObj.searchParams.get('index');
            const valueParam = urlObj.searchParams.get('value');
            if (indexParam && valueParam !== null) {
                results = results.filter(r => String(r[indexParam]) === valueParam);
            }
            const page = parseInt(urlObj.searchParams.get('page')) || 0;
            const limit = parseInt(urlObj.searchParams.get('limit')) || 0;
            results = backfillCertIdentifiers(store, results);
            results = externalizeStoreRecords(store, results);
            if (store === 'settings') results = results.map(injectSettingsBlobs);
            if (store === 'settings' && !hasAdminPrivileges(user)) {
                results = results.map(r => (r && r.key === 'mpesa') ? { key: 'mpesa', payButtonEnabled: !!((r.value || r).payButtonEnabled) } : r);
            }
            if (store === 'settings' && user && user.role === 'student') {
                results = studentSettingsView(user, results);
            }
            // Anonymous callers only ever see the public slice of these stores.
            if (!user) {
                if (store === 'settings') results = publicSettingsView(results);
                else if (store === 'studyCenters') results = results.map(r => projectRecord(r, PUBLIC_CENTER_FIELDS));
                else if (store === 'regions') results = results.map(r => projectRecord(r, PUBLIC_REGION_FIELDS));
            }
            if (limit > 0 && page > 0) {
                const start = (page - 1) * limit;
                const total = results.length;
                results = results.slice(start, start + limit);
                return json(res, 200, { data: results, page, limit, total, pages: Math.ceil(total / limit) });
            }
            return json(res, 200, results);
        }

        // GET /api/db/:store/:key  â€” return single record or null
        if (req.method === 'GET' && key) {
            let item = db[store].find(r => String(r[keyPath]) === key) || null;
            // Anonymous callers may only read the public settings keys. Every
            // other settings record (M-Pesa/SMS credentials, WhatsApp sender,
            // fee rules, admission sequence, PDF templates, ...) is staff-only.
            if (!user && store === 'settings' && !PUBLIC_SETTING_KEYS.has(key)) {
                return json(res, 401, { error: 'Not authenticated' });
            }
            const previewC = (user && hasAdminPrivileges(user)) ? (urlObj.searchParams.get('preview') || '') : '';
            if (previewC) { try { console.log('[preview] admin ' + user.username + ' viewing as ' + previewC + ' store=' + store); } catch {} }
            if (item && (!hasAdminPrivileges(user) || previewC)) {
                const effUser = previewC ? { role: 'coordinator', username: user.username, user: { role: 'coordinator', country: previewC } } : user;
                const filtered = filterStoreForUser(effUser, store, [item]);
                item = filtered.length ? filtered[0] : null;
            }
            // A single locked lesson/quiz/exam/note is not readable by a student
            // even when the id was obtained from another screen.
            const _gateRead = courseGateReadDenied(user, store, item);
            if (_gateRead) return json(res, 403, { error: _gateRead, code: 'course_locked' });
            if (item && store === 'settings' && key === 'smsSettings' && !hasAdminPrivileges(user)) {
                item = null;
            }
            if (item) {
                if (store === 'settings' && key === 'branding') {
                    const effUser = previewC ? { role: 'coordinator', username: user.username, user: { role: 'coordinator', country: previewC } } : user;
                    item = applyCountryBranding(effUser, item);
                }
                const list = externalizeStoreRecords(store, [item]);
                item = list[0] || null;
                if (store === 'settings') item = injectSettingsBlobs(item);
                // Anonymous callers never receive the signature images, the
                // college stamp or the tax PIN from the branding record.
                if (!user && store === 'settings' && item) item = stripPrivateBranding(item);
                if (item && store === 'settings' && key === 'mpesa' && !hasAdminPrivileges(user)) {
                    item = { key: 'mpesa', payButtonEnabled: !!((item.value || item).payButtonEnabled) };
                }
                // Light branding: the login/header only needs identity, theme and
                // logo URLs. Seals/signatures/partner logos are for documents and
                // Settings, which still request the full record. Replacing the
                // inline base64 logos here keeps the login payload tiny; the
                // browser fetches each logo once from the immutable image URL.
                if (item && store === 'settings' && key === 'branding' && urlObj.searchParams.get('light') === '1') {
                    item = lightBrandingView(item);
                }
                // Learners get a narrowed settings view: no credentials, no
                // other students' overrides, no private branding assets.
                if (item && store === 'settings' && user && user.role === 'student') {
                    const visible = studentSettingsView(user, [item]);
                    if (!visible.length) return json(res, 403, { error: 'Not permitted' });
                    item = visible[0];
                }
                // Anonymous light branding is public and changes only when an
                // admin saves the brand. Let the browser and Cloudflare reuse it
                // for a short window instead of making every login page load hit
                // the origin. Signed-in requests are NOT marked public: their
                // branding can carry a country overlay (name, initials, phone),
                // so a shared edge cache could show one country's brand to
                // another country's user.
                if (!user && item && store === 'settings' && key === 'branding' && urlObj.searchParams.get('light') === '1') {
                    res.__etag = '"' + crypto.createHash('sha1').update(JSON.stringify(item)).digest('hex').slice(0, 24) + '"';
                    res.__cacheControl = 'public, max-age=60, stale-while-revalidate=60';
                    res.__cdnCacheControl = 'public, max-age=60, stale-while-revalidate=60';
                }
            }
            return json(res, 200, item);
        }

        // PUT /api/db/:store  â€” upsert (create or replace)
        if (req.method === 'PUT') {
            let body = '';
            req.on('data', c => body += c);
            req.on('end', () => {
                try {
const parsed = JSON.parse(body);
                    const value = parsed.value || parsed;
                    if (!value || typeof value !== 'object') return json(res, 400, { error: 'Invalid body' });
                    // PDF templates are externalized to disk BEFORE the generic 20k
                    // field cap would truncate their base64 (this silently corrupted
                    // every stored template and made generation fail).
                    if (store === 'settings') {
                        const extErr = externalizeSettingsRecord(value);
                        if (extErr) return json(res, 400, { error: extErr });
                    }
                    // Document records get their PDF content parked on disk and their
                    // long HTML content archived to disk (re-injected on read) so the
                    // field cap NEVER truncates a generated letter mid-image-tag.
                    if (store === 'transcriptVerifications' && !isOwnerOrAdminUser(user)) {
                        return json(res, 403, { error: 'Only the owner or an administrator can write transcript verification records' });
                    }
                    const isDocStore = store === 'certificates' || store === 'idCards' || store === 'idcards';
                    let toStore = value;
                    if (isDocStore) {
                        toStore = archiveHtmlContent(externalizeCertificate(value).record);
                    }
                    if (isDocStore && (toStore.type === 'transcript' || toStore.type === 'final-transcript') && !isOwnerOrAdminUser(user)) {
                        return json(res, 403, { error: 'Only the owner or an administrator can generate official/final transcripts' });
                    }
                    if (isDocStore && (toStore.type === 'diploma' || toStore.type === 'completion') && !docTypeEnabledFor(user, toStore.type)) {
                        return json(res, 403, { error: 'Generate ' + toStore.type + ' is disabled for your country by the administrator' });
                    }
                    const preserveFields = isDocStore ? ['content'] : (store === 'settings' ? brandingImageKeys(value) : null);
                    // Study notes and lesson text are the teaching content itself,
                    // and real notes run past 20 000 characters. A 20k slice would
                    // silently cut the end off an English master (or its Swahili
                    // translation) on every edit, so teaching stores get a much
                    // higher ceiling than ordinary text fields.
                    const bodyCap = (store === 'notes' || store === 'lessons') ? 400000 : 20000;
                    sanitizeBodyFields(toStore, bodyCap, preserveFields);
                    if (store === 'settings' && value.key === 'maintenance' && !hasAdminPrivileges(user)) {
                        return json(res, 403, { error: 'Only administrators can change maintenance mode' });
                    }
                    if (store === 'settings' && value.key === 'sessionSecurity' && !isOwnerOrAdminUser(user)) {
                        return json(res, 403, { error: 'Only administrators can change session security' });
                    }
                    if (store === 'settings' && value.key === 'assistantAccess' && !hasAdminPrivileges(user)) {
                        return json(res, 403, { error: 'Only administrators can change assistant access' });
                    }
                    if (store === 'settings' && (value.key === 'diplomaPdfConfig' || value.key === 'completionPdfConfig') && !hasAdminPrivileges(user)) {
                        return json(res, 403, { error: 'Only the owner or an administrator can change official document templates and signatures' });
                    }
                    if (store === 'settings' && value.key === 'adminAccess' && !isOwnerUser(user)) {
                        return json(res, 403, { error: 'Only the owner can change which tabs the administrator may open' });
                    }
                    if (store === 'settings' && value.key === 'owner' && !isOwnerUser(user)) {
                        return json(res, 403, { error: 'Only the owner can change the owner account' });
                    }
                    // One attempt has ONE grade record. If the browser sends a
                    // fresh id for an attempt that already has one, the existing
                    // record is reused - otherwise a retry would leave two
                    // grades for the same paper.
                    if (store === 'grades' && user && user.role === 'student' && toStore.quizId) {
                        try {
                            const priorRec = (db.grades || []).find(x => x && String(x.studentId) === String(toStore.studentId) && String(x.quizId) === String(toStore.quizId));
                            if (priorRec && priorRec.id && String(priorRec.id) !== String(toStore.id)) toStore.id = priorRec.id;
                        } catch {}
                    }
                    if (store === 'alumniEnrollments' && user && user.role === 'student') {
                        const prior = (db.alumniEnrollments || []).find(x => x && String(x.id) === String(toStore.id)) || null;
                        const alumniErr = studentAlumniEnrollmentError(user, toStore, prior);
                        if (alumniErr) return json(res, 403, { error: alumniErr });
                    }
                    if (store === 'enrollments' && user && user.role === 'student' && isAlumniAccount(user)) {
                        return json(res, 403, { error: 'Alumni course access is managed through alumni enrolment' });
                    }
                    // Students may only update their OWN login record, and only
                    // these self-service fields. The generic path REPLACES the
                    // record it is given, so a partial body from a learner would
                    // otherwise strip the password, the role and the student
                    // link - the account could then never sign in again.
                    if (store === 'users' && user && user.role === 'student') {
                        if (String(toStore[keyPath]) !== String(user.username)) return json(res, 403, { error: 'Students may only update their own account' });
                        const existingUser = (db[store] || []).find(r => r[keyPath] === toStore[keyPath]);
                        if (!existingUser) return json(res, 404, { error: 'Account not found' });
                        const selfServiceKeys = ['username', 'termsAccepted', 'termsAcceptedAt', 'termsVersion', 'langPref'];
                        for (const k of selfServiceKeys) {
                            if (k in toStore) existingUser[k] = toStore[k];
                        }
                        if ('langPref' in toStore) existingUser.langPref = (String(toStore.langPref).toLowerCase() === 'sw') ? 'sw' : 'en';
                        mutate(existingUser);
                        return json(res, 200, { ok: true, key: existingUser[keyPath] });
                    }
                    const pk = toStore[keyPath];
                    if (pk === undefined || pk === null) {
                        console.log('PUT ' + store + ' FAILED - missing ' + keyPath + ' bodyKeys:', Object.keys(toStore));
                        return json(res, 400, { error: `Record missing key field "${keyPath}"` });
                    }
                    const _exPut = db[store].find(r => r[keyPath] === pk) || null;
                    preserveDocIdentity(store, toStore, _exPut);
                    const _scPut = scopeWrite(user, store, toStore, _exPut);
                    if (_scPut) return json(res, 403, { error: _scPut });
                    // A student cannot create/continue work in a course the
                    // sequence gate (or an explicit override) has locked.
                    const _gatePut = courseGateWriteDenied(user, store, toStore, null);
                    if (_gatePut) return json(res, 403, { error: _gatePut, code: 'course_locked' });
                    const _scopeGuardPut = studentScopedAssessmentError(user, store, toStore);
                    if (_scopeGuardPut) return json(res, 403, { error: _scopeGuardPut });
                    // A student may only record a grade that the SERVER scored.
                    // The submitted answers are re-marked here against the answer
                    // key, so a tampered client cannot award itself marks.
                    // A submitted paper must fall inside its scheduled window.
                    let subMark = null;
                    if (store === 'submissions') {
                        const target = (db.exams || []).find(e => e && (String(e.id) === String(toStore.quizId) || String(e.id) === String(toStore.examId)))
                            || (db.quizzes || []).find(q => q && String(q.id) === String(toStore.quizId));
                        if (target) {
                            const w = assessmentWindowServer(target, user);
                            if (w.closed) {
                                console.warn('[assessment-window] closed', target.id, w.closesAtISO, w.timeZone);
                                return json(res, 403, { error: 'This assessment closed on ' + w.closesAt + (w.closesAtISO ? ' at ' + w.closesAtISO.slice(11, 16) : '') + ' and can no longer be submitted.' });
                            }
                            if (w.notYetOpen && user && user.role === 'student') {
                                console.warn('[assessment-window] not yet open', target.id, w.opensAtISO, w.timeZone);
                                return json(res, 403, { error: 'This assessment opens on ' + w.opensAtISO.slice(0, 10) + ' at ' + w.opensAtISO.slice(11, 16) + '.' });
                            }
                        }
                        // A learner's own paper is marked HERE, not in the browser:
                        // the server re-marks the answers against the answer key,
                        // writes the authoritative score onto the submission and
                        // creates the grade record, so a submitted exam reaches
                        // the transcript in ONE write (a lost second write can no
                        // longer leave the score out of the results).
                        if (user && user.role === 'student') {
                            const sid = serverStudentId(user);
                            if (!sid) {
                                return json(res, 403, { error: 'Your session is not linked to a student record - please sign in again' });
                            }
                            // The server owns the identity of the paper.
                            toStore.studentId = sid;
                            const quizId = String(toStore.quizId || toStore.examId || '');
                            const assessment = (db.quizzes || []).find(q => q && String(q.id) === quizId)
                                || (db.exams || []).find(e => e && String(e.id) === quizId);
                            // Re-sending the SAME paper is always allowed (that is
                            // a retry after a dropped connection); a NEW attempt is
                            // capped by the assessment's retake allowance.
                            const samePaper = (db.submissions || []).find(x => x && String(x.id) === String(toStore.id));
                            const myAttempts = (db.submissions || []).filter(x => x && String(x.quizId || x.examId || '') === quizId && String(x.studentId || '') === sid);
                            if (!samePaper && assessment) {
                                const allowed = Math.max(1, Number(assessment.maxRetakes || 1));
                                if (myAttempts.length >= allowed) {
                                    return json(res, 409, { error: 'You have already used all ' + allowed + ' attempt' + (allowed === 1 ? '' : 's') + ' for this assessment.' });
                                }
                            }
                            // In-course drip rule (server is the authority): a lesson
                            // quiz is the LAST step of its lesson, so the learner
                            // must have read the notes and watched the video
                            // before the paper is accepted.
                            if (assessment && assessment.lessonId) {
                                try {
                                    const dLesson = (db.lessons || []).find(l => l && String(l.id) === String(assessment.lessonId));
                                    if (dLesson && dripEngine.dripModeOfLesson(dLesson) === 'drip' && !dripEngine.dripLessonMediaDone(db, sid, dLesson)) {
                                        console.warn('[drip-quiz] lesson media not finished', assessment.id, dLesson.id, sid);
                                        return json(res, 403, { error: 'Finish this lesson first: read the notes and watch the video, then take the quiz.' });
                                    }
                                } catch (e) { console.error('drip quiz gate error:', e && e.message); }
                            }
                            const marked = scoreSubmissionOnServer(toStore);
                            if (marked) {
                                const band = gradeBandForScore(marked.score);
                                const passMark = Number(assessment && assessment.passMark != null ? assessment.passMark : 50);
                                toStore.score = marked.score;
                                toStore.pointsEarned = marked.pointsEarned;
                                toStore.totalPoints = marked.totalPoints;
                                toStore.grade = band.grade;
                                toStore.gpa = band.gpa;
                                toStore.status = marked.score >= passMark ? 'pass' : 'fail';
                                toStore.scoredBy = 'server';
                                subMark = { marked: marked, band: band, assessment: assessment, scoredBy: 'server' };
                            } else {
                                // The server could not mark this paper: a written
                                // answer is marked by staff, and a question that
                                // no longer exists cannot be marked at all.
                                // NO marks are awarded here - the paper goes to
                                // review and the score the browser claimed is
                                // dropped, so a tampered client cannot mark
                                // itself.
                                toStore.status = 'pending_review';
                                toStore.needsReview = true;
                                delete toStore.score;
                                delete toStore.grade;
                                delete toStore.gpa;
                                delete toStore.pointsEarned;
                                delete toStore.totalPoints;
                                delete toStore.scoredBy;
                            }
                        } else if (user) {
                            // Staff write: a reviewer marking a paper. The marks
                            // are the reviewer's, the letter and the grade
                            // record are the server's.
                            const a2 = (db.quizzes || []).find(q => q && String(q.id) === String(toStore.quizId))
                                || (db.exams || []).find(e => e && String(e.id) === String(toStore.quizId));
                            const reviewScore = Number(toStore.score);
                            const reviewDone = toStore.needsReview === false && Number.isFinite(reviewScore)
                                && !!toStore.studentId && !!a2;
                            if (reviewDone) {
                                const band = gradeBandForScore(reviewScore);
                                const passMark = Number(a2.passMark != null ? a2.passMark : 50);
                                toStore.grade = band.grade;
                                toStore.gpa = band.gpa;
                                toStore.status = reviewScore >= passMark ? 'pass' : 'fail';
                                toStore.needsReview = false;
                                subMark = { marked: { score: reviewScore }, band: band, assessment: a2, scoredBy: 'staff' };
                            } else if (toStore.needsReview === true) {
                                // Still waiting for a reviewer: no letter and no
                                // marks on the paper.
                                toStore.status = 'pending_review';
                                delete toStore.grade;
                                delete toStore.gpa;
                            }
                        }
                    }
                    if (store === 'grades' && user && user.role === 'student') {
                        // The session may not carry studentId, so resolve it from
                        // the users record before comparing.
                        const myAliases = studentAliases(user);
                        const claimed = String(toStore.studentId || '');
                        if (!myAliases.size || !myAliases.has(claimed)) {
                            return json(res, 403, { error: 'You can only record your own grade' });
                        }
                        if (toStore.submissionId === undefined || toStore.submissionId === null || toStore.submissionId === '') {
                            return json(res, 400, { error: 'A grade must reference the submission it was scored from' });
                        }
                        const sub = (db.submissions || []).find(x => x && String(x.id) === String(toStore.submissionId));
                        const owns = sub && Array.from(myAliases).some(a => String(sub.studentId) === a);
                        if (!owns) {
                            return json(res, 403, { error: 'That submission is not yours' });
                        }
                        if (sub.needsReview || (Array.isArray(sub.answers) && sub.answers.some(a => a && a.type === 'essay'))) {
                            return json(res, 400, { error: 'Written answers are marked by staff, not automatically' });
                        }
                        const marked = scoreSubmissionOnServer(sub);
                        if (marked === null) {
                            return json(res, 400, { error: 'This attempt cannot be scored automatically' });
                        }
                        toStore.score = marked.score;
                        toStore.pointsEarned = marked.pointsEarned;
                        toStore.totalPoints = marked.totalPoints;
                        const quizRec = (db.quizzes || []).find(q => q && String(q.id) === String(sub.quizId))
                            || (db.exams || []).find(e => e && String(e.id) === String(sub.quizId));
                        const passMark = Number((quizRec && quizRec.passMark) != null ? quizRec.passMark : 50);
                        toStore.status = marked.score >= passMark ? 'pass' : 'fail';
                        const band = gradeBandForScore(marked.score);
                        toStore.grade = band.grade;
                        toStore.gpa = band.gpa;
                        toStore.scoredBy = 'server';
                        // The server owns the score, so it also owns the grade
                        // record: upsert into the grades store so every marked
                        // attempt is reflected in the learner's transcript.
                        try {
                            const gRec = (db.exams || []).find(e => e && String(e.id) === String(toStore.quizId))
                                || (db.quizzes || []).find(q => q && String(q.id) === String(toStore.quizId));
                            const gRes = upsertGradeFromSubmission(Object.assign({}, sub || toStore, { id: sub ? sub.id : toStore.submissionId }), marked, band, gRec);
                            try {
                                if (gRec && gRec.courseId) syncCourseGradeFromAssessments(toStore.studentId, gRec.courseId, gRec.semester || toStore.semester);
                                else if (gRes && gRes.courseId) syncCourseGradeFromAssessments(toStore.studentId, gRes.courseId, toStore.semester);
                            } catch (se) { console.error('auto-sync course grade failed:', se.message); }
                        } catch (ge) { console.error('server grade upsert failed:', ge.message); }
                    }
                    if (store === 'grades') {
                        // The SERVER owns the letter. The score is the fact; the
                        // letter and the grade points follow the institution's
                        // ACTIVE scale. A browser that still carries an old
                        // grading table can never store a letter that
                        // disagrees with the scale the transcripts are printed
                        // from. The score itself is never touched.
                        const score = Number(toStore.score);
                        if (Number.isFinite(score) && score >= 0 && score <= 100) {
                            const band = gradeBandForScore(score);
                            toStore.grade = band.grade;
                            toStore.gpa = band.gpa;
                        }
                        // Ensure course-level grades are properly tagged for transcript
                        try {
                            if (toStore.courseId && (toStore.weighted === true || /^GRD-/.test(String(toStore.id || '')))) {
                                // Mark as course level for transcript
                                toStore.weighted = true;
                            }
                        } catch (e) {}
                    }
                    if (store === 'studyCenters') {
                        const _dupCode = studyCenterCodeConflict(toStore);
                        if (_dupCode) return json(res, 400, { error: 'Center code already in use: ' + _dupCode });
                    }
                    // Every student must fit in a country, region and study
                    // center. When a student is written with a study center that
                    // resolves to a country, stamp that country + its region onto
                    // the record even when the caller omitted them — a student
                    // may NEVER silently remain in the untagged/admin-only pool.
                    if (store === 'students') {
                        const idxC = buildCountryIndex();
                        const centerC = toStore.studyCenterId ? (db.studyCenters || []).find(c2 => c2 && String(c2.id) === String(toStore.studyCenterId)) : null;
                        const countryC = (centerC && idxC.centerCountry[centerC.id]) || '';
                        if (countryC) {
                            if (!toStore.country) toStore.country = countryC;
                            if (!toStore.regionId && centerC && centerC.regionId) toStore.regionId = centerC.regionId;
                        }
                    }
                    const idx = db[store].findIndex(r => r[keyPath] === pk);
                    if (idx >= 0) db[store][idx] = toStore;
                    else db[store].push(toStore);
                    mutate(toStore, idx >= 0 ? 'update' : 'insert');
                    // Registration/approval must yield a working login. The
                    // server (not the browser) is the authority here, so a
                    // student written as active always gets their account.
                    if (store === 'students') {
                        try { ensureStudentLoginAccount(toStore); } catch (e) { console.error('student account provisioning failed:', e && e.message); }
                    }
                    if (store === 'settings' && toStore.key === 'contentGate') {
                        auditContentGateChange(_exPut, toStore, user);
                    }
                    if (store === 'settings' && toStore.key === 'maintenance') {
                        try { broadcastMaintenance(!!((toStore.value || toStore).active)); } catch {}
                    }
                    // Attendance and course weightage are course-result inputs,
                    // so refresh any automatic result that already exists.
                    if (store === 'attendance' && toStore.studentId && toStore.courseId) {
                        try { syncExistingCourseGradesFor(String(toStore.studentId), String(toStore.courseId)); } catch (e) { console.error('attendance course-grade refresh failed:', e.message); }
                    }
                    if (store === 'courses' && toStore.id) {
                        try { syncExistingCourseGradesForCourse(String(toStore.id)); } catch (e) { console.error('course-weight course-grade refresh failed:', e.message); }
                    }
                    // A marked paper also creates its grade record here, so the
                    // exam is on the transcript after this single write.
                    let gradeId = null, gradeCreated = false;
                    if (store === 'submissions' && subMark) {
                        try {
                            const g = upsertGradeFromSubmission(toStore, subMark.marked, subMark.band, subMark.assessment, subMark.scoredBy);
                            if (g) { gradeId = g.id; gradeCreated = g.created; }
                            // Auto-sync course-level grade to transcript
                            try {
                                if (subMark.assessment && subMark.assessment.courseId) {
                                    syncCourseGradeFromAssessments(toStore.studentId, subMark.assessment.courseId, subMark.assessment.semester || toStore.semester);
                                } else if (g && g.courseId) {
                                    syncCourseGradeFromAssessments(toStore.studentId, g.courseId, g.semester || toStore.semester);
                                }
                            } catch (se) { console.error('auto-sync course grade failed:', se.message); }
                        } catch (ge) { console.error('server grade upsert failed:', ge.message); }
                    }
                    json(res, 200, { ok: true, key: pk, gradeId: gradeId, gradeCreated: gradeCreated });
                } catch (e) {
                    // Do not let a server-side failure look like malformed JSON:
                    // log the real cause while keeping the learner-facing reply
                    // short and free of internal details.
                    console.error('PUT ' + store + ' failed:', e && (e.stack || e.message || e));
                    json(res, 400, { error: 'Invalid JSON' });
                }
            });
            return true;
        }

        // POST /api/db/:store  â€” add only (error if key exists)
        if (req.method === 'POST') {
            let body = '';
            req.on('data', c => body += c);
            req.on('end', () => {
                try {
                    const parsed = JSON.parse(body);
                    const value = parsed.value || parsed;
                    if (!value || typeof value !== 'object') return json(res, 400, { error: 'Invalid body' });
if (store === 'settings') {
                        const extErr = externalizeSettingsRecord(value);
                        if (extErr) return json(res, 400, { error: extErr });
                    }
const isDocStore = store === 'certificates' || store === 'idCards' || store === 'idcards';
                    let toStore = value;
                    if (isDocStore) {
                        toStore = archiveHtmlContent(externalizeCertificate(value).record);
                    }
                    if (isDocStore && (toStore.type === 'diploma' || toStore.type === 'completion') && !docTypeEnabledFor(user, toStore.type)) {
                        return json(res, 403, { error: 'Generate ' + toStore.type + ' is disabled for your country by the administrator' });
                    }
                    const preserveFields = isDocStore ? ['content'] : (store === 'settings' ? brandingImageKeys(value) : null);
                    if (store === 'settings' && value.key === 'maintenance' && !hasAdminPrivileges(user)) {
                        return json(res, 403, { error: 'Only administrators can change maintenance mode' });
                    }
if (store === 'settings' && value.key === 'sessionSecurity' && !isOwnerOrAdminUser(user)) {
                        return json(res, 403, { error: 'Only administrators can change session security' });
                    }
if (store === 'settings' && value.key === 'assistantAccess' && !hasAdminPrivileges(user)) {
                        return json(res, 403, { error: 'Only administrators can change assistant access' });
                    }
                    if (store === 'settings' && (value.key === 'diplomaPdfConfig' || value.key === 'completionPdfConfig') && !hasAdminPrivileges(user)) {
                        return json(res, 403, { error: 'Only the owner or an administrator can change official document templates and signatures' });
                    }
                    if (store === 'settings' && value.key === 'adminAccess' && !isOwnerUser(user)) {
                        return json(res, 403, { error: 'Only the owner can change which tabs the administrator may open' });
                    }
                    if (store === 'settings' && value.key === 'owner' && !isOwnerUser(user)) {
                        return json(res, 403, { error: 'Only the owner can change the owner account' });
                    }
                    // Students updating only their own terms acceptance (allowed past the gate above)
                    if (store === 'users' && user && user.role === 'student') {
                        if (String(toStore[keyPath]) !== String(user.username)) return json(res, 403, { error: 'Students may only update their own account' });
                        const existing = (db[store] || []).find(r => r[keyPath] === toStore[keyPath]);
                        if (!existing) return json(res, 404, { error: 'Account not found' });
                        const termsKeys = ['username', 'termsAccepted', 'termsAcceptedAt', 'termsVersion'];
                        for (const k of termsKeys) {
                            if (k in toStore) existing[k] = toStore[k];
                        }
                        mutate(existing);
                        return json(res, 200, { ok: true, key: existing[keyPath] });
                    }
                    const pk = toStore[keyPath];
                    if (pk === undefined || pk === null) return json(res, 400, { error: `Record missing key field "${keyPath}"` });
                    const exists = db[store].some(r => r[keyPath] === pk);
                    if (exists) return json(res, 409, { error: `Record with ${keyPath}="${pk}" already exists` });
                    const _scAdd = scopeWrite(user, store, toStore, null);
                    if (_scAdd) return json(res, 403, { error: _scAdd });
                    const _gateAdd = courseGateWriteDenied(user, store, toStore, null);
                    if (_gateAdd) return json(res, 403, { error: _gateAdd, code: 'course_locked' });
                    const _scopeGuardAdd = studentScopedAssessmentError(user, store, toStore);
                    if (_scopeGuardAdd) return json(res, 403, { error: _scopeGuardAdd });
                    preserveDocIdentity(store, toStore, null);
                    if (store === 'studyCenters') {
                        const _dupCode = studyCenterCodeConflict(toStore);
                        if (_dupCode) return json(res, 400, { error: 'Center code already in use: ' + _dupCode });
                    }
                    db[store].push(toStore);
                    if (store === 'submissions' && toStore && !((toStore.answers || []).some(a => a && a.type === 'essay'))) {
                        const _marked = scoreSubmissionOnServer(toStore);
                        if (_marked) {
                            toStore.score = _marked.score;
                            toStore.pointsEarned = _marked.pointsEarned;
                            toStore.totalPoints = _marked.totalPoints;
                            const _qrec = (db.quizzes || []).find(q => q && String(q.id) === String(toStore.quizId))
                                || (db.exams || []).find(e => e && String(e.id) === String(toStore.quizId));
                            const _pm = Number((_qrec && _qrec.passMark) != null ? _qrec.passMark : 50);
                            toStore.status = _marked.score >= _pm ? 'pass' : 'fail';
                            const _band = gradeBandForScore(_marked.score);
                            toStore.grade = _band.grade;
                            toStore.gpa = _band.gpa;
                            toStore.scoredBy = 'server';
                            try {
                                const _gCourse = _qrec ? String(_qrec.courseId) : String(toStore.courseId || '');
                                const _gExisting = (db.grades || []).find(x => x && String(x.studentId) === String(toStore.studentId) && String(x.quizId) === String(toStore.quizId));
                                const _gId = _gExisting ? _gExisting.id : 'GRADE-' + Date.now().toString(36).toUpperCase();
                                const _gEntry = {
                                    id: _gId,
                                    studentId: toStore.studentId,
                                    submissionId: toStore.id,
                                    courseId: _gCourse,
                                    score: _marked.score,
                                    grade: _band.grade,
                                    gpa: _band.gpa,
                                    type: (_qrec && _qrec.assessmentType) || 'exam',
                                    quizId: String(toStore.quizId),
                                    gradedAt: new Date().toISOString(),
                                    scoredBy: 'server'
                                };
                                const _gi = (db.grades || []).findIndex(x => x && x.id === _gId);
                                if (_gi >= 0) db.grades[_gi] = _gEntry; else db.grades.push(_gEntry);
                            } catch (ge) { console.error('server grade upsert failed:', ge.message); }
                        }
                    }
                    mutate(toStore, 'insert');
                    if (store === 'students') {
                        try { ensureStudentLoginAccount(toStore); } catch (e) { console.error('student account provisioning failed:', e && e.message); }
                    }
                    if (store === 'settings' && toStore.key === 'contentGate') {
                        auditContentGateChange(null, toStore, user);
                    }
                    if (store === 'settings' && toStore.key === 'maintenance') {
                        try { broadcastMaintenance(!!((toStore.value || toStore).active)); } catch {}
                    }
                    json(res, 200, { ok: true, key: pk });
                } catch (e) { json(res, 400, { error: 'Invalid JSON' }); }
            });
            return true;
        }

        // DELETE /api/db/:store  â€” clear entire store
        if (req.method === 'DELETE' && !key) {
            if (!canDeleteData(user)) return json(res, 403, { error: 'Only the owner or an administrator can delete data' });
            if (store === 'settings' && !isOwnerUser(user)) return json(res, 403, { error: 'Only the owner can clear settings' });
            const before = db[store].length;
            db[store] = [];
            if (isLogStore(store)) clearLogArchive(store);
            mutate({ _cleared: true });
            auditLog('clear-store', store, { records: before }, user && user.username);
            return json(res, 200, { ok: true });
        }

        // DELETE /api/db/:store/:key  â€” remove single record
        if (req.method === 'DELETE' && key) {
            if (store === 'settings' && (key === 'adminAccess' || key === 'owner') && !isOwnerUser(user)) {
                return json(res, 403, { error: key === 'adminAccess' ? 'Only the owner can change which tabs the administrator may open' : 'Only the owner can change the owner account' });
            }
            const idx = db[store].findIndex(r => String(r[keyPath]) === key);
            const doomed = idx >= 0 ? db[store][idx] : null;
            if (doomed && (store === 'transcriptVerifications' || (store === 'certificates' && (doomed.type === 'transcript' || doomed.type === 'final-transcript'))) && !isOwnerOrAdminUser(user)) {
                return json(res, 403, { error: 'Only the owner or an administrator can delete official/final transcript records' });
            }
            if (store === 'alumniEnrollments' && user && user.role === 'student' && doomed) {
                const alumniDelErr = studentAlumniGrantDeleteError(user, doomed);
                if (alumniDelErr) return json(res, 403, { error: alumniDelErr });
            }
            if (store === 'enrollments' && user && user.role === 'student' && isAlumniAccount(user)) {
                return json(res, 403, { error: 'Alumni academic records cannot be removed here' });
            }
            // A student may drop only their OWN enrollment — never another
            // student's record. Resolve the session's student id server-side;
            // never trust the client's claimed identity.
            if (store === 'enrollments' && user && user.role === 'student' && doomed) {
                const sid = serverStudentId(user);
                const aliases = studentAliases(user);
                const recSid = String(doomed.studentId || '');
                if (!sid || (recSid !== sid && !aliases.has(recSid))) {
                    return json(res, 403, { error: 'You may only drop your own enrollment' });
                }
            }
            const _scDel = scopeWrite(user, store, doomed, doomed);
            if (_scDel) return json(res, 403, { error: _scDel });
            if (idx >= 0) {
                db[store].splice(idx, 1);
                // A log store is append-only, so a deletion is recorded as a
                // tombstone; otherwise the record would come back on restart.
                if (isLogStore(store) && doomed) tombstoneLogArchive(store, doomed);
            }
            // Removing a paper can make its course result incomplete. Refresh
            // the course-level mark from the submissions that remain; if this
            // engine wrote the result, remove it rather than leaving a stale
            // transcript entry for a component that no longer exists.
            if (doomed && store === 'submissions') {
                try {
                    const assessmentId = String(doomed.quizId || doomed.examId || '');
                    const assessment = (db.exams || []).find(a => a && String(a.id) === assessmentId)
                        || (db.quizzes || []).find(a => a && String(a.id) === assessmentId);
                    if (assessment && assessment.courseId) {
                        const semester = Number(doomed.semester != null ? doomed.semester
                            : (assessment.semester != null ? assessment.semester : 1)) || 1;
                        syncCourseGradeFromAssessments(String(doomed.studentId || ''), String(assessment.courseId), semester, { removeIfIncomplete: true });
                    }
                } catch (e) { console.error('submission course-grade refresh failed:', e.message); }
            }
            if (doomed && store === 'attendance' && doomed.studentId && doomed.courseId) {
                try { syncExistingCourseGradesFor(String(doomed.studentId), String(doomed.courseId)); } catch (e) { console.error('attendance course-grade refresh failed:', e.message); }
            }
            // Remove orphaned doc files for deleted certificates/idCards (docs + volume).
            if (doomed && (store === 'certificates' || store === 'idCards' || store === 'idcards')) {
                try {
                    const delPaths = [docPathByKey(doomed.id || doomed.docId || doomed.vCode || key), docVolPathByKey(doomed.id || doomed.docId || doomed.vCode || key)];
                    for (const f of delPaths) {
                        try { if (typeof f === 'string' && f && fs.existsSync(f)) { fs.unlinkSync(f); } } catch {}
                    }
                } catch (e) { console.error('DEL-CLEAN err:', e && e.message); }
            }
            // Deleting a lesson must take its drip records with it. Left
            // behind, the orphan unlock/completion rows make the drip chain
            // believe a learner progressed past a lesson that no longer exists,
            // which unlocks a later lesson out of sequence (a learner then sees
            // e.g. "Lesson 5 - VIDEO 1" sitting in the place of "Lesson 2").
            if (doomed && store === 'lessons') {
                try {
                    const lid = String(doomed.id || key || '');
                    const beforeU = (db.lessonUnlocks || []).length;
                    const beforeC = (db.lessonCompletions || []).length;
                    db.lessonUnlocks = (db.lessonUnlocks || []).filter(r => !r || String(r.lessonId) !== lid);
                    db.lessonCompletions = (db.lessonCompletions || []).filter(r => !r || String(r.lessonId) !== lid);
                    const removedU = beforeU - db.lessonUnlocks.length;
                    const removedC = beforeC - db.lessonCompletions.length;
                    if (removedU || removedC) {
                        auditLog('delete', 'lessons', { key: lid, dripUnlocksRemoved: removedU, dripCompletionsRemoved: removedC }, user && user.username);
                    }
                } catch (e) { console.error('lesson drip cleanup failed:', e && e.message); }
            }
            mutate({
                [keyPath]: key, _deleted: true,
                studentId: doomed && doomed.studentId,
                studentPhone: doomed && doomed.studentPhone,
                username: doomed && doomed.username,
                userId: doomed && doomed.userId
            }, 'delete');
            auditLog('delete', store, { key }, user && user.username);
            return json(res, 200, { ok: true, deleted: idx >= 0 });
        }

        return json(res, 405, { error: 'Method not allowed' });
    }

    // Discussion API endpoints
if (parts[1] === 'discussions') {
        const courseId = parts[2];
        const dUser = getRequestUser(req);

        // Auth guard: no anonymous read/write on discussions, ever.
        if (!dUser) return json(res, 401, { error: 'Not authenticated' });
        if (dUser.role !== 'student' && !canAccessStore(dUser, 'discussions', req.method)) {
            return json(res, 403, { error: 'Insufficient permissions' });
        }
        const isModerator = ['admin', 'lecturer', 'registrar', 'coordinator', 'assistant'].includes(dUser.role);
        const dUid = dUser.user.studentId || dUser.username;

        // GET /api/discussions/:courseId â€” get messages for a course (students: course-enrollment required)
        if (parts.length === 3 && req.method === 'GET') {
            if (dUser.role === 'student') {
                const enrolled = (db.enrollments || []).some(e => String(e.courseId) === String(courseId) && String(e.studentId) === String(dUid));
                if (!enrolled) return json(res, 403, { error: 'Enrollment required to view this discussion' });
            }
            const discussions = db.discussions || [];
            return json(res, 200, { messages: discussions.filter(d => d.courseId === courseId) });
        }

        // POST /api/discussions/:courseId â€” post a new message (identity from the session, never the body)
        if (parts.length === 3 && req.method === 'POST') {
            let body = '';
            req.on('data', c => body += c);
            req.on('end', () => {
                try {
                    const { content } = JSON.parse(body);
                    const text = String(content || '').trim();
                    if (!text) return json(res, 400, { error: 'Message content required' });
                    const discussions = db.discussions || [];
                    const message = {
                        id: 'DISC-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9),
                        courseId,
                        userId: dUid,
                        userName: dUser.user.name || dUser.username,
                        userRole: dUser.role,
                        content: text.slice(0, 5000),
                        pinned: false,
                        locked: false,
                        likes: [],
                        replies: [],
                        timestamp: new Date().toISOString()
                    };
                    discussions.push(message);
                    db.discussions = discussions;
                    saveDB();
                    broadcastEvent('discussion-new', message);
                    json(res, 200, { ok: true, message });
                } catch (e) { json(res, 400, { error: 'Invalid JSON' }); }
            });
            return true;
        }

        // PUT /api/discussions/:courseId/:messageId â€” moderate (staff only, role from session) or reply/like
        if (parts.length === 4 && req.method === 'PUT') {
            const messageId = parts[3];
            let body = '';
            req.on('data', c => body += c);
            req.on('end', () => {
                try {
                    const parsed = JSON.parse(body);
                    const { action, content } = parsed;
                    if (!['pin', 'lock', 'unpin', 'unlock', 'delete', 'reply', 'like'].includes(action)) return json(res, 400, { error: 'Invalid action' });
                    if (action === 'delete' && !canDeleteData(dUser)) return json(res, 403, { error: 'Only the owner or an administrator can delete data' });
                    if (!isModerator && !['reply', 'like'].includes(action)) return json(res, 403, { error: 'Insufficient permissions' });
                    const discussions = db.discussions || [];
                    const idx = discussions.findIndex(d => d.id === messageId && d.courseId === courseId);
                    if (idx === -1) return json(res, 404, { error: 'Message not found' });
                    if (!discussions[idx].likes) discussions[idx].likes = [];
                    if (!discussions[idx].replies) discussions[idx].replies = [];
                    if (action === 'delete') {
                        discussions.splice(idx, 1);
                    } else if (action === 'pin') {
                        discussions[idx].pinned = true;
                    } else if (action === 'unpin') {
                        discussions[idx].pinned = false;
                    } else if (action === 'lock') {
                        discussions[idx].locked = true;
                    } else if (action === 'unlock') {
                        discussions[idx].locked = false;
                    } else if (action === 'reply') {
                        const text = String(content || '').trim();
                        if (!text) return json(res, 400, { error: 'Reply content required' });
                        discussions[idx].replies.push({
                            id: 'REP-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9),
                            messageId,
                            userId: dUid,
                            userName: dUser.user.name || dUser.username,
                            userRole: dUser.role,
                            content: text.slice(0, 5000),
                            timestamp: new Date().toISOString()
                        });
                    } else if (action === 'like') {
                        const likeIdx = discussions[idx].likes.indexOf(dUid);
                        if (likeIdx >= 0) discussions[idx].likes.splice(likeIdx, 1);
                        else discussions[idx].likes.push(dUid);
                    }
                    db.discussions = discussions;
                    saveDB();
                    broadcastEvent('discussion-update', { courseId, messageId, action });
                    json(res, 200, { ok: true });
                } catch (e) { json(res, 400, { error: 'Invalid JSON' }); }
            });
            return true;
        }
    }

    return false;
}

const server = http.createServer((req, res) => {
    // In-memory timing only. This listener runs after the response is finished,
    // so it cannot delay the request and never writes to the database.
    const _perfStarted = process.hrtime.bigint();
    const _perfRoute = _perfRouteName(req.method, req.url);
    // Long-lived SSE connections are deliberately excluded: a single idle
    // student tab must not make Maintenance AI believe the site is busy.
    const _perfTrackInFlight = MAI_PERF.enabled && !/^\/api\/events(?:[?#]|$)/.test(req.url || '');
    if (_perfTrackInFlight) {
        MAI_PERF.inFlight++;
        MAI_PERF.lastRequestAt = Date.now();
    }
    let _perfDone = false;
    const _perfEnd = () => {
        if (_perfDone) return;
        _perfDone = true;
        if (_perfTrackInFlight) MAI_PERF.inFlight = Math.max(0, MAI_PERF.inFlight - 1);
    };
    res.on('finish', () => {
        _perfEnd();
        let _perfBytes = 0;
        try { _perfBytes = Number(res.getHeader('Content-Length')) || 0; } catch (e) {}
        _perfRecordRequest(req, _perfStarted, res.statusCode, _perfRoute, _perfBytes);
    });
    res.on('close', _perfEnd);
    // Security headers applied to every response (harmless over plain HTTP,
    // honored over HTTPS). CSP keeps the app functional (inline styles/handlers,
    // same-origin + https) while blocking cross-origin script injection.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; font-src 'self' data: https:; connect-src 'self' https: http://localhost:8080 ws: wss:; media-src 'self' blob: https:; frame-src 'self' https: blob:; object-src 'self' blob:; worker-src 'self' blob:;");
    // The one CORS decision for this request; every response helper reuses it.
    res.__corsOrigin = allowedOrigin(req);

    if (req.method === 'OPTIONS') {
        const preflight = {
            'Access-Control-Allow-Methods': 'POST, GET, PUT, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            'Access-Control-Max-Age': '600'
        };
        if (res.__corsOrigin) {
            preflight['Access-Control-Allow-Origin'] = res.__corsOrigin;
            preflight['Vary'] = 'Origin';
        }
        res.writeHead(204, preflight);
        return res.end();
    }

    if (handleAPI(req, res)) return;

    let url = req.url.split('?')[0];
    // Cache-busting: serve versioned paths like /css/main.132.css as /css/main.css
    url = url.replace(/\.\d+\.(css|js)$/i, '.$1');

    if (url === '/api/qr') {
        const searchParams = new URL(req.url, 'http://localhost').searchParams;
        const size = Math.min(parseInt(searchParams.get('size')) || 200, 400);
        const urlParam = searchParams.get('url');
        let qrUrl;
        if (urlParam) {
            qrUrl = urlParam;
        } else {
            const ips = getNetworkIPs();
            if (!ips.length) {
                res.writeHead(503, { 'Content-Type': 'text/plain' });
                return res.end('No network found');
            }
            const primaryIP = ips[0];
            qrUrl = _httpsPort ? `https://${primaryIP.address}:${_httpsPort}` : `http://${primaryIP.address}:${PORT}`;
            console.log('QR code using IP:', primaryIP.address, primaryIP.name, 'from', ips.length, 'interfaces');
        }
        QRCode.toBuffer(qrUrl, { width: size, margin: 2, errorCorrectionLevel: 'M' }, (err, png) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                return res.end('QR generation failed');
            }
            res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length });
            return res.end(png);
        });
        return;
    }


    if (url === '/') url = '/index.html';

    // Maintenance mode: show the maintenance page to everyone except admins (bypass cookie)
    if (isMaintenanceActive() && !hasMaintenanceBypass(req) && (url === '/index.html' || url === '/student-manual.html' || url === '/coordinator-manual.html' || url === '/admin-manual.html' || url === '/assistant-admin-manual.html' || url === '/staff-manual.html')) {
        url = '/maintenance.html';
    }

    // In pkg mode, check for external files first (allows hot-updating HTML/JS/CSS)
    let filePath;
    if (process.pkg && ROOT !== DATA_ROOT) {
        const externalPath = path.join(DATA_ROOT, url);
        if (fs.existsSync(externalPath)) {
            filePath = externalPath;
        } else {
            filePath = path.join(ROOT, url);
        }
    } else {
        filePath = path.join(ROOT, url);
    }

if (!filePath.startsWith(ROOT) && !filePath.startsWith(DATA_ROOT)) {
        res.writeHead(403);
        return res.end('Forbidden');
    }

    // The externalised document store (issued certificate PDFs, blank
    // diploma/completion templates) lives INSIDE the web root, so without this
    // guard every issued document and the blank templates are world-readable
    // and the ids are guessable from their timestamp. Documents are served only
    // through the authenticated /api/doc-content route or the code-gated
    // /api/certificate/:id route.
    if (url === '/docs' || url.indexOf('/docs/') === 0) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end('404 Not Found');
    }

    // Integrity watchdog: refuse to serve files that were modified while the
    // server was running (tamper detection). Admin must rebaseline or restore.
    if (SECURE.blockedFiles.size && SECURE.blockedFiles.has(path.resolve(filePath))) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end('403 Forbidden — This file is blocked by security integrity checks. Contact the administrator to rebaseline or restore it.');
    }

    // Inject branding into index.html and manual pages at serve-time. The
    // rendered result is cached in memory and keyed by the template mtime plus
    // every dynamic value it contains, so a branding or maintenance change is
    // reflected on the next request while repeat visits do no template work.
    if (filePath.endsWith('index.html') || filePath.endsWith('student-manual.html') || filePath.endsWith('coordinator-manual.html') || filePath.endsWith('admin-manual.html') || filePath.endsWith('assistant-admin-manual.html') || filePath.endsWith('staff-manual.html') || filePath.endsWith('maintenance.html')) {
        const branding = db.settings ? db.settings.find(s => s.key === 'branding') : null;
        const schoolName = branding && branding.schoolName ? branding.schoolName : 'NET Foundation Kenya';
        const initials = branding && branding.initials ? branding.initials : 'NET';
        const headerLogoData = publicBrandingImageUrl('logo', branding);
        const loginLogoData = publicBrandingImageUrl('receiptLogo', branding) || headerLogoData;
        const logoData = headerLogoData;
        let logoCss = '';
        if (headerLogoData || loginLogoData) {
            logoCss = '<style>';
            if (loginLogoData) logoCss += '#login-logo{background:transparent url(\'' + loginLogoData + '\') no-repeat center / cover !important;text-indent:-9999px!important;background-color:transparent!important}';
            if (headerLogoData) logoCss += '#header-logo-img{display:block}#header-logo-placeholder{display:none}.terms-logo{background:transparent url(\'' + headerLogoData + '\') no-repeat center / cover}';
            logoCss += '</style>';
        }
        const maintSetting = getMaintenanceSetting();
        const maintMsg = maintSetting.message && String(maintSetting.message).trim()
            ? String(maintSetting.message).trim()
            : 'We are carrying out scheduled maintenance and improvements. The system will be back shortly. Thank you for your patience.';
        // The contact number is part of the branding configuration, so it is
        // rendered into the login screen with the rest of the branding. The
        // page therefore shows the number immediately, even if the client
        // cannot reach /api/public-contact.
        const contactPhone = getContactPhone();
        const contactPhoneHtml = contactPhone
            ? '\uD83D\uDCDE <a href="tel:' + contactPhone + '" style="color:var(--accent);font-weight:600;text-decoration:none;">' + contactPhone.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</a>'
            : '';
        let templateStat = null;
        try { templateStat = fs.statSync(filePath); } catch (e) {}
        const cacheKey = [
            path.resolve(filePath),
            templateStat ? templateStat.mtimeMs : 0,
            templateStat ? templateStat.size : 0,
            schoolName, initials, headerLogoData, loginLogoData,
            maintSetting.enabled ? '1' : '0', maintMsg, contactPhone
        ].join('\u0001');
        const cached = renderedPageCache.get(filePath);
        if (cached && cached.key === cacheKey) return sendInjectedPage(res, req, cached.html, cached.etag, cached);
        fs.readFile(filePath, 'utf8', (err, html) => {
            if (err) {
                res.writeHead(500);
                return res.end('Server error');
            }
            html = html.replace(/\{\{CONTACT_PHONE_STYLE\}\}/g, contactPhone
                ? 'display:block;text-align:center;margin-top:10px;font-size:13px;'
                : 'display:none;text-align:center;margin-top:10px;font-size:13px;')
                       .replace(/\{\{CONTACT_PHONE\}\}/g, () => contactPhoneHtml)
                       .replace(/\{\{SCHOOL_NAME\}\}/g, schoolName)
                       .replace(/\{\{INITIALS\}\}/g, initials)
                       .replace(/\{\{LOGO_CSS\}\}/g, logoCss)
                       .replace(/\{\{LOGO_DATA\}\}/g, logoData)
                       .replace(/\{\{LOGO_VISIBLE\}\}/g, logoData ? 'block' : 'none')
                       .replace(/\{\{INITIALS_VISIBLE\}\}/g, logoData ? 'none' : 'block')
                       .replace(/\{\{MAINTENANCE_MESSAGE\}\}/g, maintMsg.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
            const etag = pageCacheEtag(cacheKey + '\u0002' + html.length);
            // Maintenance pages must never be left at the edge after the admin
            // turns maintenance off. A bypassing admin also gets no-store.
            const entry = {
                key: cacheKey,
                etag,
                html,
                noStore: !!maintSetting.enabled || filePath.endsWith('maintenance.html')
            };
            if (renderedPageCache.size >= PAGE_CACHE_MAX_ENTRIES) renderedPageCache.clear();
            renderedPageCache.set(filePath, entry);
            return sendInjectedPage(res, req, html, etag, entry);
        });
        return;
    }

    // API paths must never fall through to static file serving. Several routes
    // (e.g. POST /api/translate) answer from inside an async provider callback,
    // so the static handler used to race them and its 404 HTML page won before
    // the real JSON arrived. Anything unmatched under /api/ returns JSON 404.
    if (/^\/api(\/|$)/.test(url)) {
        if (res.headersSent || req._asyncApi) return;
        return json(res, 404, { ok: false, error: 'not_found', path: url });
    }

    // Only the files on the static allowlist are downloadable. The app
    // directory also holds the server source, the live database, dependency
    // manifests and the deployment config - none of those may be served.
    // An unknown path answers 404 exactly as if the file did not exist.
    if (!isPublicStaticAsset(url)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end('404 Not Found');
    }

    serveCachedFile(res, filePath, url, req);
});

// WebSocket server for discussions
wss = new WebSocket.Server({ server });
wss.on('connection', (ws, req) => {
    let currentCourseId = null;
    let currentUser = null;

    ws.on('message', (data) => {
        try {
            const msg = JSON.parse(data.toString());
            switch (msg.type) {
                case 'join':
                    currentCourseId = msg.courseId;
                    currentUser = msg.user;
                    if (!wsClients.has(currentCourseId)) wsClients.set(currentCourseId, new Set());
                    wsClients.get(currentCourseId).add({ ws, userId: currentUser.id, userName: currentUser.name, userRole: currentUser.role });
                    break;
                case 'message':
                    if (currentCourseId && wsClients.has(currentCourseId)) {
                        const broadcast = {
                            type: 'message',
                            id: 'DISC-' + Date.now() + '-' + Math.random().toString(36).substr(2, 9),
                            courseId: currentCourseId,
                            userId: currentUser.id,
                            userName: currentUser.name,
                            userRole: currentUser.role,
                            content: msg.content,
                            timestamp: new Date().toISOString()
                        };
                        wsClients.get(currentCourseId).forEach(client => {
                            if (client.ws.readyState === WebSocket.OPEN) {
                                client.ws.send(JSON.stringify(broadcast));
                            }
                        });
                    }
                    break;
                case 'pin':
                case 'lock':
                case 'delete':
                    if (currentUser && (hasAdminPrivileges(currentUser) || currentUser.role === 'lecturer' || currentUser.role === 'registrar')) {
                        broadcastDiscussionEvent(currentCourseId, msg.type, msg.messageId);
                    }
                    break;
            }
        } catch (e) {
            console.error('WS message error:', e);
        }
    });

    ws.on('close', () => {
        if (currentCourseId && wsClients.has(currentCourseId)) {
            const clients = wsClients.get(currentCourseId);
            for (const client of clients) {
                if (client.ws === ws) {
                    clients.delete(client);
                    break;
                }
            }
            if (clients.size === 0) wsClients.delete(currentCourseId);
        }
    });
});

function broadcastDiscussionEvent(courseId, eventType, messageId) {
    if (!courseId || !wsClients.has(courseId)) return;
    const event = { type: eventType, messageId, timestamp: new Date().toISOString() };
    wsClients.get(courseId).forEach(client => {
        if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(JSON.stringify(event));
        }
    });
}

// Automatic WhatsApp sender ("linked device"). Lazy-loaded so the server always
// boots even if the engine library is unavailable; inert until paired.
let _waAuto = null;
function waAuto() {
    if (!_waAuto) {
        try {
            const mk = require('./wa-auto');
            _waAuto = mk({ getDb: function () { return db; }, saveDB: function () { saveDB(); }, broadcastEvent: broadcastEvent, auditLog: auditLog, DATA_ROOT: DATA_ROOT });
        } catch (e) {
            _waAuto = { _dead: true, status: function () { return { supported: false, bootError: e.message, connected: false, phone: '', hasQr: false, queue: 0, lastError: '', senderNumber: '', lastSentAt: '' }; }, boot: async function () {}, enqueue: function () { return 0; }, logout: async function () {}, qrDataUrl: async function () { return ''; }, pendingCount: function () { return 0; } };
        }
    }
    return _waAuto;
}
try { waAuto().boot(); } catch (e) { console.error('wa-auto boot failed:', e.message); }

server.keepAliveTimeout = 30000;
server.headersTimeout = 31000;
server.listen(PORT, '0.0.0.0', () => {
    const local = `http://127.0.0.1:${PORT}`;
    const ips = getNetworkIPs();
    const urls = ips.flatMap(ip => buildUrls(ip.address));
    const primaryUrl = urls.length > 0 ? urls[0] : local;

    console.log('');
    console.log('  â•”â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•—');
    console.log('  â•‘      College Management System Server           â•‘');
    console.log('  â• â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•£');
    console.log(`  â•‘  HTTP:   ${local.padEnd(43)}â•‘`);
    if (_httpsPort) console.log(`  â•‘  HTTPS:  https://127.0.0.1:${String(_httpsPort).padEnd(28)}â•‘`);
    urls.forEach(u => {
        const isHttps = u.startsWith('https');
        const isConnect = u.includes('connect.html');
        let label;
        if (isConnect && isHttps) label = '  â•‘  Sec-C:';
        else if (isConnect) label = '  â•‘  Connect:';
        else if (isHttps) label = '  â•‘  SecNet:';
        else label = '  â•‘  Network:';
        const display = isHttps ? u : u;
        console.log(`${label} ${display.padEnd(43)}â•‘`);
    });
    console.log('  â• â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•£');
    console.log('  â•‘  Scan QR from connect.html for mobile access    â•‘');
    console.log(`  â•‘  Primary: ${(primaryUrl).padEnd(46)}â•‘`);
    console.log('  â• â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•£');
    console.log('  â•‘  M-Pesa API: /api/mpesa/*                      â•‘');
    console.log('  â•‘  Press Ctrl+C to stop the server               â•‘');
    console.log('  â•šâ•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•');
    console.log('');
    // Start auto-updater
    try {
        require('./updater');
    } catch (e) {
        console.log('[Updater] Not started:', e.message);
    }
    // Start HTTPS server (optional, non-blocking)
    try {
        const { createHttpsServer } = require('./server-https');
        createHttpsServer(server).then(srv => {
            if (srv) {
                _httpsPort = srv.address().port;
                // Refresh banner with HTTPS info
                const httpsLocal = `https://127.0.0.1:${_httpsPort}`;
                const ips2 = getNetworkIPs();
                const urls2 = ips2.flatMap(ip => buildUrls(ip.address));
                const primary2 = urls2.length > 0 ? urls2[0] : httpsLocal;
                console.log('  â•”â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•—');
                console.log('  â•‘      HTTPS Enabled â€” Certificates Active       â•‘');
                console.log('  â• â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•£');
                console.log(`  â•‘  Local:   ${httpsLocal.padEnd(43)}â•‘`);
                urls2.filter(u => u.startsWith('https')).forEach(u => {
                    const label = u.includes('connect.html') ? '  â•‘  Sec-C:' : '  â•‘  SecNet:';
                    console.log(`${label} ${u.padEnd(43)}â•‘`);
                });
                console.log(`  â•‘  QR:     ${primary2.padEnd(43)}â•‘`);
                console.log('  â•šâ•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•');
                console.log('');
            }
        }).catch(() => {});
    } catch (e) {
        console.log('[HTTPS] Not started:', e.message);
    }
    // Visitor-log retention: apply the saved policy once shortly after boot,
    // then daily. Delayed so it never slows startup or the first requests.
    setTimeout(() => { runLoginLogRetention(); }, 60 * 1000);
    const _loginRetentionTimer = setInterval(() => { runLoginLogRetention(); }, 24 * 3600 * 1000);
    if (_loginRetentionTimer && _loginRetentionTimer.unref) _loginRetentionTimer.unref();
    // auto-open browser after 1.5s
    setTimeout(() => {
        try {
            const { spawn } = require('child_process');
            if (process.platform === 'win32') {
                spawn('cmd', ['/c', 'start', '', local], { detached: true, stdio: 'ignore' }).unref();
            } else if (process.platform === 'darwin') {
                spawn('open', [local], { detached: true, stdio: 'ignore' }).unref();
            } else {
                spawn('xdg-open', [local], { detached: true, stdio: 'ignore' }).unref();
            }
        } catch (e) { /* non-critical */ }
    }, 1500);
});



