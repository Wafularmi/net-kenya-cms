let studentHubCache = null;
let _hubActiveTab = 'overview';
let _hubModalOpen = false;
let _hubRenderedTabs = {};
let _hubRefreshPending = new Set();
let _hubRefreshTimer = null;
let _hubRefreshInFlight = false;
let _hubRefreshAgain = false;
let _hubRefreshFailures = 0;
let _hubLiveListenersBound = false;
const _hubValidTabs = ['overview', 'courses', 'exams', 'quizzes', 'notes', 'live', 'discussions', 'media', 'music'];
function _hubRememberActiveTab(tab) {
    try {
        if (_hubValidTabs.includes(tab)) sessionStorage.setItem('lastTab:student-hub', tab);
    } catch {}
}
function _examOpen(exam) {
    try {
        if (!exam) return false;
        const value = exam.openWindow;
        if (value === true || value === 'true' || value === 1 || value === '1') return true;
        if (typeof assessmentWindow !== 'function') return false;
        const win = assessmentWindow(exam);
        return !!win && !win.closed && !win.notYetOpen;
    } catch { return false; }
}

// defensive: prevent ReferenceError from stale scopes
var examRegIds = (typeof examRegIds!=='undefined'&&examRegIds)?examRegIds:new Set();

function safeGetLocal(key, defaultValue) {
    try {
        const val = localStorage.getItem(key);
        return val ? JSON.parse(val) : defaultValue;
    } catch {
        return defaultValue;
    }
}
function safeSetLocal(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

// ---- Alumni learning helpers ------------------------------------------------
// A course opts in explicitly. Courses created before alumni access existed
// have no settings block and stay closed until an administrator enables them.
function _hubAlumniAccess(course) {
    const a = course && course.alumniAccess && typeof course.alumniAccess === 'object' ? course.alumniAccess : null;
    const enabled = !!(a ? a.enabled !== false : (course && course.alumniEnabled === true));
    const rawDays = a ? Number(a.accessDays) : 365;
    return {
        enabled,
        mode: a && a.mode === 'invite' ? 'invite' : 'open',
        accessDays: Number.isFinite(rawDays) && rawDays > 0 ? Math.min(3650, Math.round(rawDays)) : 365,
        certificate: a ? a.certificate !== false : true,
        certificateFee: Math.max(0, Number(a && a.certificateFee) || 0)
    };
}
function _hubAlumniGrantActive(grant, now) {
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
function _hubLearnerIds(me) {
    const currentUser = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
    const alumni = me && me._alumniRecord;
    return new Set([
        me && me.id, me && me.studentId, me && me.admissionNumber, me && me.phone, me && me.email,
        me && me.username, alumni && alumni.id, alumni && alumni.studentId,
        currentUser.studentId, currentUser.alumniId, currentUser.username
    ].filter(v => v !== undefined && v !== null && String(v).trim() !== '').map(String));
}
function _hubMyAlumniGrants(me, data) {
    if (!me || !data) return [];
    const ids = _hubLearnerIds(me);
    return (data.alumniEnrollments || []).filter(g => g && ids.has(String(g.studentId)));
}
function _hubGrantForCourse(me, data, courseId) {
    const rows = _hubMyAlumniGrants(me, data).filter(g => String(g.courseId) === String(courseId));
    return rows.sort((a, b) => String(b.updatedAt || b.acceptedAt || b.invitedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.acceptedAt || a.invitedAt || a.createdAt || '')))[0] || null;
}
function _hubGrantAsEnrollment(grant) {
    return {
        id: 'ALUMNI-' + String(grant.id || (grant.courseId + '-' + grant.studentId)),
        courseId: grant.courseId,
        studentId: grant.studentId,
        enrolledAt: grant.acceptedAt || grant.enrolledAt || grant.createdAt || '',
        expiresAt: grant.expiresAt || '',
        _alumniGrant: true,
        _grantId: grant.id
    };
}
function _hubEffectiveEnrollments(me, data) {
    const rows = [...((data && data.enrollments) || [])];
    if (!me || !data) return rows;
    const courseOpenToAlumni = courseId => {
        const course = (data.courses || []).find(c => String(c.id) === String(courseId));
        return !!(course && _hubAlumniAccess(course).enabled);
    };
    _hubMyAlumniGrants(me, data)
        .filter(g => _hubAlumniGrantActive(g) && courseOpenToAlumni(g.courseId))
        .forEach(g => {
            if (!rows.some(e => String(e.studentId) === String(g.studentId) && String(e.courseId) === String(g.courseId))) {
                rows.push(_hubGrantAsEnrollment(g));
            }
        });
    return rows;
}
function _hubIsAlumni(me, currentUser) {
    currentUser = currentUser || JSON.parse(sessionStorage.getItem('currentUser') || '{}');
    return !!(me && (me._isAlumni || me.accountType === 'alumni')) ||
        !!(currentUser && (currentUser.accountType === 'alumni' || currentUser.alumniId));
}
// TOT-prefixed courses are the final practicum. They are locked for every
// learner until they have finished the programme and graduated, independently
// of the Content Gating master switch. Administrators can still release one
// learner via a per-student contentGate override ('unlocked' or 'exempt').
function _hubIsTotCourse(course) {
    return !!(course && /^TOT/i.test(String(course.code || '').trim()));
}
function _hubIsGraduated(me, data) {
    if (_hubIsAlumni(me)) return true;
    const student = me && (me._studentRecord || me);
    const status = String((student && student.status) || '').toLowerCase();
    if (status === 'graduated' || status === 'alumni') return true;
    const ids = new Set([
        me && me.id, me && me.studentId,
        me && me._alumniRecord && me._alumniRecord.id,
        me && me._alumniRecord && me._alumniRecord.studentId
    ].filter(Boolean).map(String));
    return ((data && data.alumni) || []).some(a => a && (
        ids.has(String(a.studentId || '')) || ids.has(String(a.id || ''))
    ));
}

let _hubLoadingPromise = null;

function _hubIsSlowNetwork() {
    try {
        const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
        if (!conn) return false;
        if (conn.saveData) return true;
        const et = String(conn.effectiveType || '').toLowerCase();
        if (et.includes('2g') || et.includes('slow-2g')) return true;
        return false;
    } catch (e) { return false; }
}

function _hubCacheKey() {
    try {
        const u = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
        const id = u.studentId || u.username || u.id || 'anon';
        return 'shub_cache_v4_' + id;
    } catch (e) { return 'shub_cache_v3_anon'; }
}

function _hubLoadFromLS() {
    try {
        const raw = localStorage.getItem(_hubCacheKey());
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || !parsed.loadedAt) return null;
        return parsed;
    } catch (e) { return null; }
}

function _hubSaveToLS(data) {
    try {
        if (!data) return;
        const slim = {
            students: data.students,
            courses: data.courses,
            enrollments: data.enrollments,
            alumniEnrollments: data.alumniEnrollments,
            exams: data.exams,
            examRegistrations: data.examRegistrations,
            quizzes: data.quizzes,
            lessons: data.lessons,
            notes: data.notes,
            quizRegistrations: data.quizRegistrations,
            alumni: data.alumni,
            courseCompletions: data.courseCompletions,
            lessonCompletions: data.lessonCompletions,
            meetings: data.meetings,
            waivers: data.waivers,
            events: data.events,
            studyCenters: data.studyCenters,
            attendance: data.attendance,
            payments: data.payments,
            submissions: data.submissions,
            grades: data.grades,
            retakeRequests: data.retakeRequests,
            seating: data.seating,
            feeAgreements: data.feeAgreements,
            loadedAt: data.loadedAt
        };
        localStorage.setItem(_hubCacheKey(), JSON.stringify(slim));
    } catch (e) {}
}

// Everything the Overview needs is fetched in the SAME batch as the rest of
// the Hub, instead of a second request that made the first paint wait for two
// full round trips. These are all filtered to the learner's own rows server-side.
const HUB_OVERVIEW_STORES = ['attendance', 'payments', 'submissions', 'grades', 'feeAgreements'];
const HUB_FAST_STORES = ['students','courses','enrollments','alumniEnrollments','exams','examRegistrations','quizzes','lessons','notes','quizRegistrations','alumni','courseCompletions','lessonCompletions','meetings','waivers','events','retakeRequests','seating','studyCenters', ...HUB_OVERVIEW_STORES];
const HUB_FULL_SLOW_STORES = ['students','courses','enrollments','alumniEnrollments','exams','examRegistrations','quizzes','lessons','notes','quizRegistrations','courseCompletions','lessonCompletions','meetings','waivers','events','retakeRequests','seating','studyCenters', ...HUB_OVERVIEW_STORES];
const HUB_TINY_SLOW_STORES = ['students','courses','enrollments','lessons','notes','courseCompletions','lessonCompletions'];
function _hubMergeBatchPreservingMissing(batch) {
    if (!batch || !studentHubCache) return batch;
    ['attendance','payments','retakeRequests','seating','submissions','grades','feeAgreements'].forEach(k => {
        if (!Array.isArray(batch[k]) && studentHubCache[k] !== undefined) batch[k] = studentHubCache[k];
    });
    return batch;
}
async function loadStudentHubData(force) {
    const slow = _hubIsSlowNetwork();
    const ttl = slow ? 600000 : 90000;
    if (!force && studentHubCache && Date.now() - studentHubCache.loadedAt < ttl) return studentHubCache;
    if (!force && !_hubLoadingPromise) {
        const ls = _hubLoadFromLS();
        if (ls && Date.now() - ls.loadedAt < ttl) {
            studentHubCache = { ...studentHubCache, ...ls, loadedAt: ls.loadedAt };
            if (!studentHubCache._lessonCoverIdx && typeof buildLessonCoverIndex === 'function') {
                try { studentHubCache._lessonCoverIdx = buildLessonCoverIndex(studentHubCache.lessons || [], studentHubCache.lessonCompletions || []); } catch (e) {}
            }
            _hubLoadingPromise = (async () => {
                try {
                    // On a slow link show the cached Hub first and refresh only the
                    // light stores; otherwise refresh everything in one batch.
                    const core = slow ? HUB_TINY_SLOW_STORES : HUB_FAST_STORES;
                    const batch = await dbGetBatch(core);
                    _hubMergeBatchPreservingMissing(batch);
                    studentHubCache = { ...studentHubCache, ...batch, loadedAt: Date.now() };
                    try { if (typeof buildLessonCoverIndex === 'function') studentHubCache._lessonCoverIdx = buildLessonCoverIndex(studentHubCache.lessons || [], studentHubCache.lessonCompletions || []); } catch (e) {}
                    _hubSaveToLS(studentHubCache);
                } catch (e) {}
                finally { _hubLoadingPromise = null; }
            })();
            return studentHubCache;
        }
    }
    if (_hubLoadingPromise && !force) return _hubLoadingPromise;
    _hubLoadingPromise = (async () => {
        try {
            const core = slow ? HUB_FULL_SLOW_STORES : HUB_FAST_STORES;
            const batch = await dbGetBatch(core);
            _hubMergeBatchPreservingMissing(batch);
            studentHubCache = { ...batch, loadedAt: Date.now() };
            try { if (typeof buildLessonCoverIndex === 'function') studentHubCache._lessonCoverIdx = buildLessonCoverIndex(studentHubCache.lessons || [], studentHubCache.lessonCompletions || []); } catch (e) {}
            _hubSaveToLS(studentHubCache);
            return studentHubCache;
        } finally {
            _hubLoadingPromise = null;
        }
    })();
    return _hubLoadingPromise;
}

function invalidateStudentHubCache() { studentHubCache = null; _hubComputedCache = null; }
let _hubContentGateCache = null;
let _hubContentGateAt = 0;
async function hubContentGate() {
    if (_hubContentGateCache && Date.now() - _hubContentGateAt < 60000) return _hubContentGateCache;
    try { const r = await dbGet('settings', 'contentGate'); _hubContentGateCache = (r && (r.value || r)) || null; }
    catch { _hubContentGateCache = null; }
    _hubContentGateAt = Date.now();
    return _hubContentGateCache;
}
// Returns { gated, allowed:Set(courseIds), locked:Set(enrolled locked ids), statuses }
// Enforces transcript/program-order course sequence: a course is accessible only after
// previous courses are completed (combination via studentCourseStatuses/isCourseCovered),
// or when admin/owner applies a manual per-student course override (unlocked). Drip-per-
// lesson rules still apply within an unlocked course. Current students are enforced unless
// an explicit override is already applied.
async function hubCourseAccess(me, data) {
    const openAll = () => ({
        gated: false,
        allowed: new Set(((data && data.courses) || []).map(c => c.id)),
        locked: new Set(),
        reasons: {},
        statuses: {},
        totAllowed: new Set(((data && data.courses) || []).filter(_hubIsTotCourse).map(c => c.id))
    });
    const finish = (res) => { window._hubCourseAccess = res; return res; };
    if (!me || !data) return finish(openAll());
    _hubSeedCenterRegions(data);
    const courses = data.courses || [];
    // Alumni are graduates and keep lifelong access. Never gate them.
    if (_hubIsAlumni(me)) return finish(openAll());
    // Unregistered students have no enrolment sequence to gate against, so they
    // see the whole published catalogue (courses, exams, quizzes) like everyone
    // else — except TOT courses, which are locked until graduation.
    const _hubLearnerIds = new Set([me.id, me.studentId, me.admissionNumber, me.phone, me.email, me.username].filter(v => v !== undefined && v !== null && String(v).trim() !== '').map(String));
    const _hubEnr = (data.enrollments || []).filter(e => _hubLearnerIds.has(String(e.studentId)));
    const enrolledIds = new Set(_hubEnr.map(e => String(e.courseId)));
    const graduated = _hubIsGraduated(me, data);
    const totCourses = courses.filter(_hubIsTotCourse);
    const hasTot = totCourses.length > 0;

    // Read overrides even while the master switch is OFF: per-student TOT
    // unlocks must keep working when Content Gating is disabled.
    const gate = await hubContentGate();
    const migrateLocks = (o) => {
        const m = { ...((o && o.locks) || {}) };
        ((o && o.unlocked) || []).forEach(id => { if (!m[id]) m[id] = 'unlocked'; });
        return m;
    };
    const sOv = gate && gate.students ? (gate.students[me.id] || null) : null;
    const exempt = !!(sOv && sOv.exempt);
    const studentLocks = exempt ? {} : migrateLocks(sOv);
    let eff = { enabled: !!(gate && gate.enabled), locks: gate ? migrateLocks(gate) : {} };
    if (me.studyCenterId) {
        if (!_hubCenterRegionCache && !Array.isArray(data.studyCenters)) {
            try {
                const centers = await dbGetAll('studyCenters').catch(()=>[]);
                _hubCenterRegionCache = {};
                (centers || []).forEach(c => { if (c && c.id) _hubCenterRegionCache[c.id] = c.regionId || ''; });
            } catch {}
        }
        if (gate && gate.mode === 'per-center' && gate.centers && gate.centers[me.studyCenterId]) {
            const rc = gate.centers[me.studyCenterId];
            if (!rc.enabled) { eff = { enabled: false, locks: {} }; }
            else eff = { enabled: true, locks: migrateLocks(rc) };
        } else if (gate && gate.mode === 'per-region' && _hubCenterRegionCache) {
            const rid = _hubCenterRegionCache[me.studyCenterId] || '';
            const rr = rid && gate.regions ? gate.regions[rid] : null;
            if (rr) {
                if (!rr.enabled) eff = { enabled: false, locks: {} };
                else eff = { enabled: true, locks: migrateLocks(rr) };
            }
        }
    }
    eff = { enabled: !!eff.enabled, locks: { ...eff.locks } };
    Object.entries(studentLocks).forEach(([cid, st]) => { eff.locks[cid] = st; });
    const locks = eff.locks || {};
    const totUnlocked = c => exempt || graduated || locks[String(c.id)] === 'unlocked' || locks[c.id] === 'unlocked';
    const totLocked = c => _hubIsTotCourse(c) && !totUnlocked(c);
    const hasLockedTot = totCourses.some(totLocked);
    // Nothing to enforce: gate off and no locked TOT course.
    if (!eff.enabled && !hasLockedTot) return finish(openAll());
    const sequenceOn = !!eff.enabled && _hubEnr.length > 0;
    const needStatuses = sequenceOn || hasLockedTot;
    // Ensure data needed for completion/sequence (combination)
    if (needStatuses && (!data.grades || !data.submissions || !data.lessonCompletions || !data.courseCompletions)) {
        try { await _hubLoadTabData('overview'); await dbGetBatch(['courseCompletions','lessonCompletions','submissions','grades']).then(x=>Object.assign(studentHubCache||{},x,data)); } catch {}
    }
    const dataForStatus = Object.assign({}, data, studentHubCache || {});
    const statuses = needStatuses && (typeof studentCourseStatuses === 'function')
        ? studentCourseStatuses(me.id, dataForStatus.courses || [], dataForStatus)
        : {};
    const allowed = new Set();
    const locked = new Set();
    const reasons = {};
    const totAllowed = new Set();
    courses.forEach(c => {
        const cid = String(c.id);
        const enrolled = enrolledIds.has(cid);
        // TOT graduation rule: applies even when the sequence gate is off.
        if (_hubIsTotCourse(c)) {
            const st = statuses[cid] || statuses[c.id] || 'current';
            if (st === 'covered' || !totLocked(c)) { allowed.add(cid); totAllowed.add(cid); return; }
            if (enrolled || !sequenceOn) { locked.add(cid); reasons[cid] = locks[cid] === 'locked' ? 'manual' : 'tot'; }
            return;
        }
        if (!sequenceOn) { allowed.add(cid); return; }
        const st = statuses[cid] || statuses[c.id] || 'current';
        const lockState = locks[cid] || 'auto'; // course override (admin/owner): unlocked/locked/auto
        if (st === 'covered') { allowed.add(cid); return; }
        if (lockState === 'unlocked') { allowed.add(cid); return; } // manual override; drip-per-lesson still applies within
        if (lockState === 'locked') { if (enrolled) { locked.add(cid); reasons[cid] = 'manual'; } return; }
        // Sequence enforcement (transcript order): only accessible if previous completed => status current.
        // No access to first/any lesson until course is accessible (current/covered) or overridden.
        if (st === 'current') { allowed.add(cid); return; }
        if (enrolled) { locked.add(cid); reasons[cid] = 'sequence'; }
        else { allowed.add(cid); } // not enrolled: catalog visibility handled elsewhere
    });
    return finish({ gated: true, allowed, locked, reasons, statuses, totAllowed });
}
let _hubFeeGateCache = null;
let _hubFeeGateAt = 0;
let _hubFeeGatePromise = null;
let _hubCenterRegionCache = null;
function _hubSeedCenterRegions(data) {
    const centers = data && Array.isArray(data.studyCenters) ? data.studyCenters : null;
    if (!centers) return _hubCenterRegionCache;
    if (!_hubCenterRegionCache) _hubCenterRegionCache = {};
    centers.forEach(c => { if (c && c.id) _hubCenterRegionCache[c.id] = c.regionId || ''; });
    return _hubCenterRegionCache;
}
async function hubFeeGateConfig() {
    if (_hubFeeGateCache && Date.now() - _hubFeeGateAt < 60000) return _hubFeeGateCache;
    if (_hubFeeGatePromise) return _hubFeeGatePromise;
    const p = (async () => {
        try { const r = await dbGet('settings', 'feeGate'); _hubFeeGateCache = (r && (r.value || r)) || null; }
        catch { _hubFeeGateCache = null; }
        try {
            // The Hub batch already carries studyCenters and seeds the map; only
            // fall back to a direct read when a per-region fee gate needs it and
            // no Hub batch has supplied the centers yet.
            if (!_hubCenterRegionCache && _hubFeeGateCache && _hubFeeGateCache.mode === 'per-region') {
                const centers = await dbGetAll('studyCenters');
                _hubCenterRegionCache = {};
                (centers || []).forEach(c => { if (c && c.id) _hubCenterRegionCache[c.id] = c.regionId || ''; });
            }
        } catch {}
        _hubFeeGateAt = Date.now();
        return _hubFeeGateCache;
    })();
    _hubFeeGatePromise = p;
    try { return await p; }
    finally { if (_hubFeeGatePromise === p) _hubFeeGatePromise = null; }
}
function hubEffectiveGate(me, gate) {
    if (!gate || typeof gate !== 'object') return null;
    if (gate.mode === 'per-region' && me && me.studyCenterId && _hubCenterRegionCache) {
        const rid = _hubCenterRegionCache[me.studyCenterId] || '';
        const rc = rid && gate.regions ? gate.regions[rid] : null;
        if (rc && rc.enabled) {
            return { enabled: true, amount: rc.amount || gate.amount || 0, day: (rc.day ?? gate.day ?? 1), time: rc.time || gate.time || '12:00', tabs: { ...(gate.tabs || {}), ...(rc.tabs || {}) }, scope: rc.scope || 'all', overrides: rc.overrides || {} };
        }
    }
    return gate;
}
function hubWeekStart(fromDate) {
    const d = fromDate ? new Date(fromDate) : new Date();
    const dow = (d.getDay() + 6) % 7;
    const s = new Date(d);
    s.setHours(0, 0, 0, 0);
    s.setDate(d.getDate() - dow);
    const iso = s.getFullYear() + '-' + String(s.getMonth() + 1).padStart(2, '0') + '-' + String(s.getDate()).padStart(2, '0');
    return { start: s, iso };
}
function hubStudentAnchor(me) {
    const raw = (me && (me.enrollDate || me.registrationRequestedAt || me.createdAt)) || null;
    const m = raw ? hubWeekStart(raw) : hubWeekStart();
    return m.start;
}
let _hubAgreementsCache = null;
let _hubAgreementsAt = 0;
function _hubFindAgreement(list, me) {
    const today = new Date().toISOString().split('T')[0];
    return (list || []).find(a => a && String(a.studentId) === String(me.id) && a.status === 'approved' && String(a.dueDate || '') >= today) || null;
}
async function hubMyAgreement(me, data) {
    // The Hub batch already returns this learner's own fee agreements.
    if (data && Array.isArray(data.feeAgreements)) return _hubFindAgreement(data.feeAgreements, me);
    if (_hubAgreementsCache && Date.now() - _hubAgreementsAt < 60000) return _hubFindAgreement(_hubAgreementsCache, me);
    try {
        const all = await dbGetAll('feeAgreements');
        _hubAgreementsCache = all || [];
        _hubAgreementsAt = Date.now();
    } catch { _hubAgreementsCache = []; }
    return _hubFindAgreement(_hubAgreementsCache, me);
}
async function hubFeeLockInfo(me, data) {
    const none = { locked: false, target: 0, paid: 0, gated: [], grace: false, dueText: '', totalFee: 0, totalPaid: 0, programBalance: 0, weekPaid: 0, weeksElapsed: 1, weeksAhead: 0, agreement: null };
    if (!me) return none;
    // Alumni audit courses are free; course certificates/fees are handled by
    // the alumni course settings, never by the live tuition gate.
    if (_hubIsAlumni(me)) return none;
    _hubSeedCenterRegions(data);
    const rawGate = await hubFeeGateConfig();
    const gate = hubEffectiveGate(me, rawGate);
    if (!gate || !gate.enabled || !(gate.amount > 0)) return none;
    const ov = (gate.overrides && gate.overrides[me.id]) || {};
    if (ov.exempt) return none;
    const scope = gate.scope || 'all';
    if (scope === 'selected' && !ov.picked) return none;
    if (scope === 'except' && ov.picked) return none;
    const target = (ov.amount > 0 ? ov.amount : gate.amount) || 0;
    if (!(target > 0)) return none;
    if (!data.payments) {
        try { const extra = await dbGetBatch(['payments']); Object.assign(studentHubCache || {}, extra); data = studentHubCache || data; } catch {}
    }
    // Week 1 = the student's own enrollment week (mid-term joiners start at join week).
    const anchor = hubStudentAnchor(me);
    const weeksElapsed = Math.max(1, Math.floor((Date.now() - anchor.getTime()) / (7 * 86400000)) + 1);
    const cumulativeTarget = weeksElapsed * target;
    const _isTuit = (typeof isTuitionPayment === 'function') ? isTuitionPayment : (() => true);
    const mine = (data.payments || []).filter(p => p.studentId === me.id && _isTuit(p));
    const totalPaid = mine.reduce((s, p) => s + (Number(p.amount) || 0), 0) + hubWaivedTotal(me.id, data);
    const { start, iso } = hubWeekStart();
    const weekPaid = mine.filter(p => String(p.date || '') >= iso).reduce((s, p) => s + (Number(p.amount) || 0), 0);
    let totalFee = 0;
    try { totalFee = (typeof getCachedStudentFee === 'function') ? (getCachedStudentFee(me) || 0) : (me.feeAmount || 0); } catch { totalFee = me.feeAmount || 0; }
    const programBalance = Math.max(0, (totalFee || 0) - totalPaid);
    const weeksAhead = Math.max(0, Math.floor(totalPaid / target) - weeksElapsed);
    const dayOff = ((parseInt(gate.day ?? 1) + 6) % 7);
    const [hh, mm] = String(gate.time || '12:00').split(':').map(Number);
    const deadline = new Date(start);
    deadline.setDate(start.getDate() + dayOff);
    deadline.setHours(hh || 0, mm || 0, 0, 0);
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const dueText = dayNames[deadline.getDay()] + ' ' + String(deadline.getHours()).padStart(2, '0') + ':' + String(deadline.getMinutes()).padStart(2, '0');
    const gated = Object.entries(gate.tabs || {}).filter(([, on]) => on !== false).map(([t]) => t);
    // Overflow: cumulative paid vs cumulative target — advance lump sums cover future weeks.
    const met = totalPaid >= cumulativeTarget;
    const base = { target, paid: weekPaid, totalFee, totalPaid, programBalance, weekPaid, weeksElapsed, weeksAhead, cumulativeTarget, gated, dueText, deadlineMs: deadline.getTime(), dayOff, dhh: hh || 0, dmm: mm || 0, agreement: null };
    // Valid fee agreement overrides the lock (installments / deferral until agreed date).
    try {
        const agr = await hubMyAgreement(me, data);
        if (agr) return { ...base, locked: false, grace: false, agreement: agr };
    } catch {}
    if (Date.now() < deadline.getTime()) return { ...base, locked: false, grace: true };
    return { ...base, locked: !met, grace: false };
}
function hubTopUpInfo(lock) {
    if (!lock || !(lock.target > 0)) return null;
    const target = lock.target;
    const totalPaid = lock.totalPaid || 0;
    const anchor = hubStudentAnchor(_hubGetMe() || {});
    const weeksCovered = Math.floor(totalPaid / target);
    const coveredUntil = new Date(anchor.getTime() + weeksCovered * 7 * 86400000);
    const topUpDate = new Date(coveredUntil.getTime());
    topUpDate.setDate(coveredUntil.getDate() + (lock.dayOff || 0));
    topUpDate.setHours(lock.dhh || 0, lock.dmm || 0, 0, 0);
    const fmtD = (d) => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    const fmtDT = (d) => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) + ', ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const topUp = Math.max(0, (lock.cumulativeTarget || target) - totalPaid);
    const ranOut = coveredUntil.getTime() < Date.now();
    return { coveredUntil, fmtD, fmtDT, topUp, topUpDate, ranOut };
}
function hubLockedPanel(lock, tabLabel) {
    const due = Math.max(0, (lock.cumulativeTarget || lock.target || 0) - (lock.totalPaid || 0));
    const ti = hubTopUpInfo(lock);
    const coverLine = ti ? (ti.ranOut ? `<br>Your payments ran out on <b>${ti.fmtD(ti.coveredUntil)}</b> — top up <b>KES ${ti.topUp} now</b> to unlock instantly.` : `<br>Covered until <b>${ti.fmtD(ti.coveredUntil)}</b> — top up <b>KES ${ti.topUp}</b> before <b>${ti.fmtDT(ti.topUpDate)}</b> to stay unlocked.`) : '';
    return `<div class="card" style="text-align:center;padding:48px 24px;border-top:3px solid var(--danger);">
        <div style="font-size:44px;margin-bottom:10px;">🔒</div>
        <h3 style="margin:0 0 8px;">${esc(tabLabel)} Locked</h3>
        <p style="color:var(--text-muted);font-size:13px;max-width:420px;margin:0 auto 6px;">Weekly fee target not met. Pay <b>KES ${due}</b> more (week ${lock.weeksElapsed || 1}, target KES ${lock.target}/week, paid KES ${lock.totalPaid || 0} so far, due ${esc(lock.dueText || '')}) to unlock. Overpayments overflow to coming weeks.${coverLine}</p>
        ${window._hubMpesaOn ? `<button class="btn btn-success" style="margin-top:12px;" onclick="showMpesaPayModal('${(_hubGetMe() || {}).id || ''}')">💰 Pay Now via M-Pesa</button>` : `<div style="font-size:12px;color:var(--text-muted);margin-top:12px;">Contact the finance office to clear this.</div>`}
    </div>`;
}

let _hubComputed = null;
let _hubComputedCache = null;
let _hubRenderSeq = 0;

// The Hub must never sit on a spinner forever. A slow/failed batch is retried
// by dbGetBatch itself; this is the final safety net, with a visible Retry.
function _hubWithTimeout(promise, ms) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new Error('Student Hub load timed out');
            err.code = 'HUB_LOAD_TIMEOUT';
            reject(err);
        }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => {
        try { if (timer) clearTimeout(timer); } catch (e) {}
    });
}

function _hubStartupShell(currentUser) {
    const name = esc(String((currentUser && (currentUser.name || currentUser.username)) || 'Student'));
    const sid = esc(String((currentUser && (currentUser.studentId || currentUser.username)) || ''));
    return `
        <div style="background:linear-gradient(135deg,#1e3c72 0%,#2a5298 50%,#3a6ab8 100%);color:#fff;padding:28px 24px;border-radius:14px;margin-bottom:20px;box-shadow:0 6px 20px rgba(30,60,114,0.25);">
            <div style="font-size:13px;opacity:0.85;margin-bottom:4px;">Welcome back,</div>
            <h1 style="margin:0 0 6px 0;font-size:26px;font-weight:700;">${name}</h1>
            <div style="font-size:13px;opacity:0.9;">${sid}</div>
        </div>
        <div class="card" style="text-align:center;padding:48px 24px;">
            <div style="width:36px;height:36px;border:4px solid #e2e8f0;border-top-color:var(--accent,#2563eb);border-radius:50%;animation:hub-load-spin 0.8s linear infinite;margin:0 auto 14px;"></div>
            <div style="font-size:14px;color:#475569;font-weight:500;">Loading your courses and exams…</div>
            <div style="font-size:12px;color:var(--text-muted);margin-top:6px;">This usually takes a few seconds.</div>
            <button class="btn btn-outline btn-sm" onclick="invalidateStudentHubCache&&invalidateStudentHubCache();renderStudentHub(true)" style="margin-top:16px;">Retry</button>
        </div>
        <style>@keyframes hub-load-spin{to{transform:rotate(360deg)}}</style>`;
}

async function _hubLoadTabData(tab) {
    if (!studentHubCache && typeof _hubData !== 'undefined' && _hubData) studentHubCache = _hubData;
    if (!studentHubCache) return;
    const needed = [];
    if (tab === 'overview' || !tab) { if (!studentHubCache.attendance) needed.push('attendance'); if (!studentHubCache.payments) needed.push('payments'); if (!studentHubCache.feeAgreements) needed.push('feeAgreements'); }
    if (tab === 'exams') { if (!studentHubCache.retakeRequests) needed.push('retakeRequests'); if (!studentHubCache.seating) needed.push('seating'); if (!studentHubCache.exams) needed.push('exams'); if (!studentHubCache.examRegistrations) needed.push('examRegistrations'); }
    if (tab === 'quizzes' || tab === 'overview' || !tab) { if (!studentHubCache.submissions) needed.push('submissions'); if (!studentHubCache.grades) needed.push('grades'); if (!studentHubCache.quizRegistrations) needed.push('quizRegistrations'); }
    // The initial batch deliberately carries note metadata only. When the
    // learner opens Notes, fetch the bodies once so search and reading work as
    // before, without slowing the first Hub paint.
    const needsFullNotes = tab === 'notes' && !studentHubCache._hubNotesFull;
    if (needed.length) {
        let extra = null;
        try { extra = await dbGetBatch(needed); } catch (e) { extra = {}; }
        if (extra && typeof extra === 'object') Object.assign(studentHubCache, extra);
    }
    if (needsFullNotes) {
        try {
            const fullNotes = await dbGetAll('notes');
            if (Array.isArray(fullNotes)) {
                studentHubCache.notes = fullNotes;
                studentHubCache._hubNotesFull = true;
                studentHubCache.loadedAt = Date.now();
            }
        } catch (e) {}
    }
}

function hubSkeleton() {
    return `<div style="pointer-events:none;">
        <div style="background:linear-gradient(135deg,#1e3c72,#2a5298);height:110px;border-radius:14px;margin-bottom:16px;position:relative;overflow:hidden;"><div style="position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,0.08),transparent);animation:hub-shimmer 1.5s infinite;"></div></div>
        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:16px;">${'<div style="height:70px;background:var(--bg-input);border-radius:8px;overflow:hidden;"><div style="width:100%;height:100%;background:linear-gradient(90deg,transparent,rgba(255,255,255,0.06),transparent);animation:hub-shimmer 1.5s infinite;"></div></div>'.repeat(4)}</div>
        <div style="height:40px;background:var(--bg-input);border-radius:8px;margin-bottom:16px;overflow:hidden;"><div style="width:100%;height:100%;background:linear-gradient(90deg,transparent,rgba(255,255,255,0.06),transparent);animation:hub-shimmer 1.5s infinite;"></div></div>
        <div style="height:120px;background:var(--bg-input);border-radius:8px;overflow:hidden;"><div style="width:100%;height:100%;background:linear-gradient(90deg,transparent,rgba(255,255,255,0.06),transparent);animation:hub-shimmer 1.5s infinite;"></div></div>
    </div><style>@keyframes hub-shimmer{0%{transform:translateX(-100%)}100%{transform:translateX(100%)}}</style>`;
}
function hubFmtCountdown(ms){
    if(ms<=0) return '00:00:00';
    const s=Math.floor(ms/1000); const h=String(Math.floor(s/3600)).padStart(2,'0'); const m=String(Math.floor((s%3600)/60)).padStart(2,'0'); const sec=String(s%60).padStart(2,'0');
    return `${h}:${m}:${sec}`;
}
let _hubCountdownTimer=null;
function hubStartCountdowns(){
    if(_hubCountdownTimer) clearInterval(_hubCountdownTimer);
    _hubCountdownTimer=setInterval(()=>{
        document.querySelectorAll('[data-countdown]').forEach(el=>{
            const target=parseInt(el.getAttribute('data-countdown')||'0',10);
            if(!target) return;
            const diff=target-Date.now();
            if(diff>0){
                el.textContent='Starts in '+hubFmtCountdown(diff);
                el.style.color='';
            }else{
                const elapsed=Math.abs(diff);
                // For live, show elapsed; for upcoming show "Started"
                if(el.getAttribute('data-mode')==='live'){
                    el.textContent='● Live • '+hubFmtCountdown(elapsed)+' elapsed';
                    el.style.color='#fff';
                }else{
                    el.textContent='● Live now';
                }
            }
        });
    },1000);
}
function hubLiveBanner(c) {
    try {
        const halls = (c.data.meetings || c.data.halls || []).filter(h => h && h.kind === 'hall');
        const liveHall = halls.find(h=>h.status==='live');
        const upcomingHall = halls.filter(h=>h.status!=='live'&&h.scheduled).sort((a,b)=>String(a.scheduled).localeCompare(String(b.scheduled)))[0];
        const vcLessons = (c.myLessons || []).filter(l => l && l.virtualEnabled && l.virtualRoom);
        // Heuristic: a VC lesson is "live" if it has a scheduled time within +/- 2 hours of now and is virtualEnabled
        const now = Date.now();
        const liveLesson = vcLessons.find(l => {
            if (!l.virtualScheduled) return true; // if no schedule but enabled, treat as live when hall-like
            const t = new Date(String(l.virtualScheduled).replace(' ','T')).getTime();
            return !isNaN(t) && Math.abs(now - t) < 2*3600*1000;
        }) || (vcLessons.length ? vcLessons[0] : null);
        const banners = [];
        if (liveHall) {
            const raw = liveHall.updatedAt || liveHall.createdAt || liveHall.scheduled || '';
            const target = raw ? new Date(String(raw).replace(' ','T')).getTime() : Date.now();
            banners.push(`<div id="hub-live-banner-hall" style="background:linear-gradient(135deg,#16a34a,#22c55e);color:#fff;padding:14px 18px;border-radius:12px;margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;box-shadow:0 4px 14px rgba(22,163,74,0.35);border:1px solid rgba(255,255,255,0.25);">
                <div style="display:flex;align-items:center;gap:12px;min-width:0;">
                    <span style="width:12px;height:12px;background:#fff;border-radius:50%;animation:hub-pulse 1.4s infinite;flex-shrink:0;box-shadow:0 0 0 6px rgba(255,255,255,0.25);"></span>
                    <div style="min-width:0;">
                        <div style="font-weight:800;font-size:13px;line-height:1.2;letter-spacing:0.3px;opacity:0.95;">HALL MEETING</div>
                        <div style="font-weight:800;font-size:14px;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">🔴 LIVE NOW: ${esc(liveHall.title || 'Virtual Hall')}</div>
                        <div style="font-size:12px;opacity:0.95;margin-top:2px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;"><span data-countdown="${target}" data-mode="live" style="font-weight:700;background:rgba(255,255,255,0.2);padding:2px 8px;border-radius:6px;">● Live • 00:00:00 elapsed</span><span>Started at ${raw ? esc(String(raw).slice(0,16).replace('T',' ')) : 'just now'} • Countdown from creation</span></div>
                    </div>
                </div>
                <button class="btn" style="background:#fff;color:#15803d;font-weight:800;padding:8px 18px;border-radius:8px;flex-shrink:0;box-shadow:0 2px 6px rgba(0,0,0,0.15);" onclick="hubJoinHall('${liveHall.id}')">🚀 Join Hall</button>
            </div>`);
        }
        if (liveLesson) {
            const course = (c.myCourses || []).find(cc => cc.id === liveLesson.courseId);
            const lessonTitle = locTitle(liveLesson).text || liveLesson.topic || 'Live Class';
            const lessonTarget = liveLesson.virtualScheduled ? new Date(String(liveLesson.virtualScheduled).replace(' ','T')).getTime() : Date.now();
            banners.push(`<div id="hub-live-banner-class" style="background:linear-gradient(135deg,#2563eb,#3b82f6);color:#fff;padding:14px 18px;border-radius:12px;margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;box-shadow:0 4px 14px rgba(37,99,235,0.35);border:1px solid rgba(255,255,255,0.25);">
                <div style="display:flex;align-items:center;gap:12px;min-width:0;">
                    <span style="width:12px;height:12px;background:#fff;border-radius:50%;animation:hub-pulse 1.4s infinite;flex-shrink:0;box-shadow:0 0 0 6px rgba(255,255,255,0.25);"></span>
                    <div style="min-width:0;">
                        <div style="font-weight:800;font-size:11px;letter-spacing:0.8px;opacity:0.9;">LIVE CLASS</div>
                        <div style="font-weight:800;font-size:14px;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">📚 ${esc(lessonTitle)} ${course ? '· ' + esc(course.name) : ''}</div>
                        <div style="font-size:12px;opacity:0.92;margin-top:2px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;"><span data-countdown="${lessonTarget}" data-mode="live" style="font-weight:700;background:rgba(255,255,255,0.2);padding:2px 8px;border-radius:6px;">● Live • 00:00:00 elapsed</span><span>${liveLesson.virtualScheduled ? esc(String(liveLesson.virtualScheduled).slice(0,16).replace('T',' ')) : 'Virtual classroom is open'}</span></div>
                    </div>
                </div>
                <button class="btn" style="background:#fff;color:#1d4ed8;font-weight:800;padding:8px 18px;border-radius:8px;flex-shrink:0;box-shadow:0 2px 6px rgba(0,0,0,0.15);" onclick="switchHubTab('live')">🎥 Join Class</button>
            </div>`);
        }
        if (banners.length) {
            setTimeout(hubStartCountdowns, 50);
            return banners.join('');
        }
        // No live but has scheduled halls - show subtle upcoming banner with countdown
        const upcoming = (c.data.meetings || []).filter(h => h && h.kind === 'hall' && h.status !== 'live' && h.scheduled).sort((a,b)=>String(a.scheduled).localeCompare(String(b.scheduled)))[0];
        if (upcoming) {
            const upTarget = new Date(String(upcoming.scheduled).replace(' ','T')).getTime();
            setTimeout(hubStartCountdowns, 50);
            return `<div id="hub-live-banner" style="background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;padding:12px 16px;border-radius:10px;margin-bottom:18px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
                <div style="font-size:13px;font-weight:600;display:flex;gap:8px;align-items:center;flex-wrap:wrap;"><span>🎥 Next Hall Meeting: <b>${esc(upcoming.title || 'Virtual Hall')}</b> — ${esc(String(upcoming.scheduled).slice(0,16).replace('T',' '))}</span><span data-countdown="${upTarget}" style="font-weight:800;background:#166534;color:#fff;padding:3px 10px;border-radius:6px;">Starts in 00:00:00</span></div>
                <button class="btn btn-outline btn-sm" onclick="switchHubTab('live')">View</button>
            </div>`;
        }
    } catch {}
    return '';
}

function _hubExamScopeAllowed(e, me, data) {
    if (!e || !me) return false;
    const currentUser = (function () { try { return JSON.parse(sessionStorage.getItem('currentUser') || '{}'); } catch (err) { return {}; } })();
    const alumniRecord = me._alumniRecord || {};
    const ids = new Set([me.id, me.studentId, me.admissionNumber, me.phone, me.email,
        currentUser.username, currentUser.studentId, currentUser.alumniId,
        alumniRecord.id, alumniRecord.studentId].filter(Boolean).map(String));
    const ov = (e.centerAccessOverrides && typeof e.centerAccessOverrides === 'object') ? e.centerAccessOverrides : {};
    if (Array.from(ids).some(id => ov[id] === true)) return true;
    const regs = (data && data.examRegistrations) || [];
    if (regs.some(r => r && ids.has(String(r.studentId)) && String(r.examId) === String(e.id))) return true;
    const subs = (data && data.submissions) || [];
    const linked = [String(e.id), e.linkedQuizId ? String(e.linkedQuizId) : ''].filter(Boolean);
    if (subs.some(s => s && ids.has(String(s.studentId)) && (linked.includes(String(s.quizId)) || linked.includes(String(s.examId))))) return true;
    const retakes = (data && data.retakeRequests) || [];
    if (retakes.some(r => r && ids.has(String(r.studentId)) && r.status !== 'rejected' && (String(r.examId) === String(e.id) || String(r.supplementaryExamId) === String(e.id)))) return true;
    const myCenterId = String(me.studyCenterId || '');
    let myRegionId = String(me.regionId || '');
    if (!myRegionId && myCenterId) {
        const centers = (data && (data.studyCenters || data.centers)) || [];
        const c = centers.find(x => x && String(x.id) === myCenterId);
        if (c) myRegionId = String(c.regionId || '');
        else if (typeof _hubCenterRegionCache !== 'undefined' && _hubCenterRegionCache && _hubCenterRegionCache[myCenterId]) myRegionId = String(_hubCenterRegionCache[myCenterId] || '');
    }
    const myCountry = String(me.country || '');
    if (e.country && myCountry && String(e.country) !== myCountry) return false;
    if (e.studyCenterId && String(e.studyCenterId) !== myCenterId) return false;
    const regionIds = new Set();
    if (e.regionId) regionIds.add(String(e.regionId));
    if (Array.isArray(e.regionIds)) e.regionIds.forEach(r => { if (r) regionIds.add(String(r)); });
    if (regionIds.size && myRegionId && !regionIds.has(myRegionId)) return false;
    const mode = String(e.centerScopeMode || 'all').toLowerCase();
    const scopeIds = Array.isArray(e.centerScopeIds) ? e.centerScopeIds.map(String).filter(Boolean) : [];
    if (scopeIds.length) {
        if (mode === 'include' && (!myCenterId || !scopeIds.includes(myCenterId))) return false;
        if (mode === 'exclude' && myCenterId && scopeIds.includes(myCenterId)) return false;
    }
    return true;
}
function _hubBuildComputed(data, me) {
    const studentId = me.id;
    const currentUser = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
    const alumniRecord = me._alumniRecord || {};
    const allStudentIds = new Set([studentId, currentUser.username, currentUser.studentId, currentUser.alumniId,
        me.id, me.admissionNumber, me.phone, me.email, alumniRecord.id, alumniRecord.studentId].filter(Boolean));
    const isAlumni = _hubIsAlumni(me, currentUser);
    const effectiveEnrollments = _hubEffectiveEnrollments(me, data);
    const enrolledIds = new Set(effectiveEnrollments.filter(e => allStudentIds.has(String(e.studentId))).map(e => e.courseId));
    // Students with no enrolments still need to see available courses, exams and
    // quizzes for the whole published catalogue, so the Hub never shows all zeros.
    if (enrolledIds.size === 0) (data.courses || []).filter(c => c.published !== false).forEach(c => enrolledIds.add(c.id));
    let myCourses = (data.courses || []).filter(c => enrolledIds.has(c.id));
    if (typeof sortCoursesByTranscriptOrder === 'function') myCourses = sortCoursesByTranscriptOrder(myCourses);
    let availableCourses = (data.courses || []).filter(c => {
        if (c.published === false || enrolledIds.has(c.id)) return false;
        // Alumni see only courses deliberately opened to alumni. This is the
        // lifelong-learning catalogue, not the active-student enrolment list.
        // An invitation-only course is invisible until that alumnus is invited.
        if (isAlumni) {
            const access = _hubAlumniAccess(c) || {};
            if (!access.enabled) return false;
            if ((access && access.mode) === 'invite') {
                const grant = _hubGrantForCourse(me, data, c.id);
                const status = String((grant && grant.status) || '').toLowerCase();
                if (!['invited', 'active'].includes(status)) return false;
            }
            return true;
        }
        return true;
    });
    if (typeof sortCoursesByTranscriptOrder === 'function') availableCourses = sortCoursesByTranscriptOrder(availableCourses);
    const myRegExamIds = new Set((data.examRegistrations || []).filter(r => allStudentIds.has(r.studentId)).map(r => String(r.examId))); var examRegIds = myRegExamIds;
    const mySuppRelevantIds = new Set();
    (data.retakeRequests || []).forEach(r => {
        if (!allStudentIds.has(r.studentId) || r.status === 'rejected') return;
        if (r.supplementaryExamId) mySuppRelevantIds.add(String(r.supplementaryExamId));
        if (r.examId) mySuppRelevantIds.add(String(r.examId));
    });
    myRegExamIds.forEach(id => mySuppRelevantIds.add(id));
    const approvedSuppIds = new Set((data.retakeRequests || []).filter(r => allStudentIds.has(r.studentId) && r.status === 'approved' && r.supplementaryExamId).map(r => String(r.supplementaryExamId)));
    const mySubs = (data.submissions || []).filter(s => allStudentIds.has(s.studentId));
    const hasExamInteraction = (e) => {
        if (myRegExamIds.has(String(e.id))) return true;
        const ids = [String(e.id), e.linkedQuizId ? String(e.linkedQuizId) : ''].filter(Boolean);
        return mySubs.some(s => ids.includes(String(s.quizId)) || ids.includes(String(s.examId)));
    };
    const allCourseExams = (data.exams || []).filter(e => {
        if (!e) return false;
        // The server has already scoped published exams to the learner's active
        // courses, country, region and study centre. Do not repeat an enrolment
        // requirement here: many imported students have no enrolment row, and
        // every learner must still see the full published exam catalogue.
        // Like Quizzes tab: keep cards/information even after exam is unpublished, if student has interaction.
        if (e.published === false && !hasExamInteraction(e)) return false;
        // Published exams are already scoped by the server to the learner's
        // region and study centre. Mirror the same rules client-side (including
        // owner/admin centre include/exclude lists) so live updates and cached
        // rows never leak an out-of-scope exam; existing registrations,
        // submissions, retakes and per-student overrides keep their access.
        if (!_hubExamScopeAllowed(e, me, data)) return false;
        if (e.type === 'supplementary') return myRegExamIds.has(String(e.id)) || mySuppRelevantIds.has(String(e.id));
        return true;
    });
    // Keep cards/information for deleted exams (registrations/submissions remain)
    const knownExamIds = new Set((data.exams || []).map(e => String(e.id)));
    const placeholderExams = [];
    (data.examRegistrations || []).filter(r => allStudentIds.has(r.studentId) && !knownExamIds.has(String(r.examId))).forEach(r => {
        if (allCourseExams.some(e => String(e.id) === String(r.examId)) || placeholderExams.some(p => String(p.id) === String(r.examId))) return;
        placeholderExams.push({ id: String(r.examId), courseId: '', title: 'Exam (record unavailable)', date: (r.registeredAt || '').slice(0,10), time: '', venue: '--', type: 'midterm', published: false, _deletedPlaceholder: true, openWindow: false, questionIds: [], passMark: 50 });
    });
    mySubs.forEach(s => {
        const qid = String(s.quizId || s.examId || '');
        if (!qid || knownExamIds.has(qid) || allCourseExams.some(e => String(e.id) === qid) || placeholderExams.some(p => String(p.id) === qid)) return;
        if (/^EXM[-_]/i.test(qid) || myRegExamIds.has(qid)) placeholderExams.push({ id: qid, courseId: '', title: 'Exam (record unavailable)', date: (s.submittedAt || s.createdAt || '').slice(0,10) || '', time: '', venue: '--', type: 'midterm', published: false, _deletedPlaceholder: true, openWindow: false, questionIds: [], passMark: 50 });
    });
    const myRegisteredExams = allCourseExams.filter(e => myRegExamIds.has(String(e.id))).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const today = new Date().toISOString().split('T')[0];
    const _winOf = a => (typeof assessmentWindow === 'function' ? assessmentWindow(a) : { closesAt: '', closed: false, notYetOpen: false, opensAt: '' });
    const _stillVisible = e => !_winOf(e).closed;
    const _isCurrentOrUpcoming = e => {
        if (!e) return false;
        if (_stillVisible(e)) return true; // open window / not yet closed
        if (!e.date) return true;
        return String(e.date) >= today;
    };
    // Deleted/missing exam records: do not list under Exams, but keep grade/submission history.
    const upcomingRegisteredExams = myRegisteredExams.filter(_isCurrentOrUpcoming);
    const pastRegisteredExams = myRegisteredExams.filter(e => !_isCurrentOrUpcoming(e));
    const _deletedTakenExamIds = new Set(placeholderExams.filter(function(p){ return mySubs.some(function(s){ var q=String(s.quizId||s.examId||''); return q===String(p.id); }) || myRegExamIds.has(String(p.id)); }).map(function(p){ return String(p.id); }));
    let availableExams = allCourseExams.filter(e => !myRegExamIds.has(String(e.id))).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const missedDroppedIds = new Set((data.retakeRequests || []).filter(r => allStudentIds.has(r.studentId) && r.status === 'dropped').map(r => r.examId));
    // Drip: courses with incomplete drip lessons hide upcoming exam registration until lessons complete.
    const dripIncompleteCourseIds = new Set();
    try {
        (data.lessons || []).forEach(l => {
            if ((typeof lessonMode === 'function' ? lessonMode(l) : 'immediate') === 'drip' && l.published !== false && enrolledIds.has(l.courseId)) {
                const c = (typeof _dripC !== 'undefined' && _dripC) ? _dripC[l.id] : null;
                if (!c || !c.completedAt) dripIncompleteCourseIds.add(l.courseId);
            }
        });
    } catch {}
    const _isExamTyped = a => String((a && (a.assessmentType || a.type)) || '').toLowerCase() === 'exam';
    const activeQuizzes = (data.quizzes || []).filter(q => !_isExamTyped(q) && q.published !== false && (!q.lessonId || hubLessonVisibleById(q.lessonId, data)));
    // Exams filed in the quizzes store still belong on the Exams tab.
    const examTypedQuizzes = (data.quizzes || []).filter(q => _isExamTyped(q) && q.published !== false);
    if (examTypedQuizzes.length && Array.isArray(availableExams)) {
        examTypedQuizzes.forEach(q => { if (!examRegIds.has(q.id) && !availableExams.some(e => String(e.id) === String(q.id))) availableExams.push(Object.assign({}, q, { date: q.date || '', type: q.type || q.assessmentType || 'final' })); });
    }
    availableExams = availableExams.filter(e => {
        if (!e) return false;
        if (e.published === false) return false;
        const exType = String(e.type || e.assessmentType || '').toLowerCase();
        if (exType === 'supplementary') {
            if (!approvedSuppIds.has(String(e.id))) return false;
            if (me.studyCenterId && e.studyCenterId && e.studyCenterId !== me.studyCenterId) return false;
            return true;
        }
        if (me.studyCenterId && e.studyCenterId && e.studyCenterId !== me.studyCenterId) return false;
        return true;
    });
    availableExams = availableExams.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    // An exam is still "available" while its window is open, even if its
    // scheduled date has passed — otherwise an ongoing exam wrongly lands in
    // "Missed" and students can only request instead of register/take.
    const upcomingAvailableExams = availableExams.filter(e => !e.date || e.date >= today || _examOpen(e)).map(e => (e._hubDripLocked = e.ungated !== true && dripIncompleteCourseIds.has(e.courseId), e));
    // A paper past its closing date is gone, not merely past.
    const pastAvailableExams = availableExams.filter(e => !!e.date && e.date < today && !_examOpen(e) && !missedDroppedIds.has(e.id));
    const allGrades = (data.grades || []).filter(g => allStudentIds.has(g.studentId));
    const allSubs = (data.submissions || []).filter(s => allStudentIds.has(s.studentId));
    const submittedQuizIds = new Set(allSubs.map(s => s.quizId));
    const pendingQuizzes = activeQuizzes.filter(q => !submittedQuizIds.has(q.id));
    const completedQuizzes = activeQuizzes.filter(q => submittedQuizIds.has(q.id));
    const gradeKeys = new Set(allGrades.map(g => (g.quizId || '') + '|' + (g.examId || '')));
    const _regExamIdsAll = new Set((data.examRegistrations||[]).filter(function(r){ return allStudentIds.has(r.studentId); }).map(function(r){ return String(r.examId); }));
    const _isExamScore = function(exam, examId, quizId){
        if (exam) return true;
        var eid = String(examId||''), qid = String(quizId||'');
        if (eid) return true;
        if (qid && _regExamIdsAll.has(qid)) return true;
        if (/^EXM[-_]/i.test(qid)) return true;
        return false;
    };
    const allScores = allGrades.map(g => {
        const exam = g.examId ? (data.exams || []).find(e => e.id === g.examId) : (g.quizId ? (data.exams||[]).find(e=>String(e.id)===String(g.quizId)) : null);
        const quiz = !exam ? (data.quizzes || []).find(q => q.id === g.quizId) : null;
        const obj = exam || quiz;
        const course = (data.courses || []).find(c => c.id === g.courseId);
        const sub = allSubs.find(s => s.quizId === g.quizId || (g.examId && s.examId === g.examId));
        var isExam = _isExamScore(exam, g.examId, g.quizId);
        return { submission: sub || { score: g.score, grade: g.grade, submittedAt: g.gradedAt, pointsEarned: g.pointsEarned != null ? g.pointsEarned : sub?.pointsEarned, totalPoints: g.totalPoints != null ? g.totalPoints : sub?.totalPoints }, assessment: obj || { title: (isExam ? ('Exam: ' + (g.examId||g.quizId||g.courseId)) : (g.courseId||g.quizId)), courseId: g.courseId, passMark: 50 }, course, grade: g, isExam: isExam };
    });
    allSubs.forEach(s => {
        const key = (s.quizId || '') + '|' + (s.examId || '');
        if (gradeKeys.has(key)) return;
        const exam = s.examId ? (data.exams || []).find(e => e.id === s.examId) : (s.quizId ? (data.exams||[]).find(e=>String(e.id)===String(s.quizId)) : null);
        const quiz = !exam ? (data.quizzes || []).find(q => q.id === s.quizId) : null;
        const obj = exam || quiz;
        const course = (data.courses || []).find(c => c.id === (obj?.courseId || quiz?.courseId || s.courseId));
        const gradeEntry = allGrades.find(g => g.quizId === s.quizId || (s.examId && g.examId === s.examId));
        var isExam = _isExamScore(exam, s.examId, s.quizId);
        allScores.push({
            submission: s,
            assessment: obj || { title: (isExam ? ('Exam: ' + (s.examId||s.quizId||'Record unavailable')) : (s.quizId||'Assessment')), courseId: obj?.courseId || s.courseId || '', passMark: 50 },
            course,
            grade: gradeEntry || { score: s.score, grade: s.grade, gpa: 0, gradedAt: s.submittedAt },
            isExam: isExam
        });
    });
    allScores.sort((a, b) => (b.submission?.submittedAt || b.grade?.gradedAt || '').localeCompare(a.submission?.submittedAt || a.grade?.gradedAt || ''));
    const myLessons = (data.lessons || []).filter(l => enrolledIds.has(l.courseId) && (typeof lessonVisible === 'function' ? lessonVisible(l) : l.published !== false));
    const myNotes = (data.notes || []).filter(n => enrolledIds.has(n.courseId));
    const _courseName = cid => (data.courses || []).find(c => String(c.id) === String(cid))?.name || '';
    const todoItems = [
        // A newly published exam must reach the learner straight away, even
        // before they register for it.
        ...upcomingAvailableExams.filter(e => {
            const exType = String(e.type || e.assessmentType || '').toLowerCase();
            if (exType === 'supplementary') return approvedSuppIds.has(String(e.id));
            return true;
        }).map(e => ({ type: 'exam-new', id: e.id, title: e.title || 'New exam posted', courseId: e.courseId, courseName: _courseName(e.courseId), date: e.date || '', time: e.time || '', venue: e.venue || '' })),
        ...upcomingRegisteredExams.filter(e => {
            const exType = String(e.type || e.assessmentType || '').toLowerCase();
            if (exType === 'supplementary') return approvedSuppIds.has(String(e.id));
            return true;
        }).map(e => ({ type: 'exam', id: e.id, title: e.title || 'Exam', courseId: e.courseId, courseName: _courseName(e.courseId), date: e.date || '' })),
        ...pendingQuizzes.map(q => ({ type: 'quiz', id: q.id, title: q.title, courseId: q.courseId, courseName: _courseName(q.courseId), date: q.dueDate || '' }))
    ].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const _openExams = upcomingRegisteredExams.filter(_stillVisible).filter(e => {
        const exType = String(e.type || e.assessmentType || '').toLowerCase();
        if (exType === 'supplementary') return approvedSuppIds.has(String(e.id));
        return true;
    });
    const _closedExams = upcomingRegisteredExams.filter(e => !_stillVisible(e));
    const myUpcomingExams = [..._openExams, ...upcomingAvailableExams.filter(e => {
        const exType = String(e.type || e.assessmentType || '').toLowerCase();
        if (exType === 'supplementary') return approvedSuppIds.has(String(e.id));
        return true;
    }).filter(e => _stillVisible(e) && !_openExams.some(r => String(r.id) === String(e.id)))];
    return { me, data, studentId, isAlumni, effectiveEnrollments, enrolledIds, myCourses, availableCourses, examRegIds, myRegisteredExams, availableExams, myUpcomingExams, upcomingRegisteredExams, pastRegisteredExams, upcomingAvailableExams, pastAvailableExams, pendingQuizzes, completedQuizzes, allScores, myLessons, myNotes, todoItems };
}



function esc(s) { return escapeHtml(s == null ? '' : String(s)); }

function hubLessonVisibleById(lid, data) {
    try {
        const l = (data.lessons || []).find(x => String(x.id) === String(lid));
        if (!l) return true;
        if (typeof lessonVisible === 'function') return lessonVisible(l);
        return l.published !== false;
    } catch { return true; }
}
function _hubFeeSnapshotOk() {
    try {
        if (typeof _dripFee !== 'undefined' && _dripFee && typeof _dripFee.ok === 'boolean') return _dripFee.ok;
        if (window._hubFeeLock) return !window._hubFeeLock.locked;
    } catch {}
    return true;
}
function hubDripPace(course) {
    const id = course && course.id != null ? String(course.id) : '';
    const p = id && typeof _dripPaces !== 'undefined' && _dripPaces ? _dripPaces[id] : null;
    if (p && p.ms != null) return p;
    let days = 3.5;
    let explicit = false;
    if (course && course.dripDaysBetween != null && course.dripDaysBetween !== '') {
        const n = parseFloat(course.dripDaysBetween);
        if (Number.isFinite(n) && n >= 0) { days = n; explicit = true; }
    }
    const unit = explicit && course && course.dripPaceUnit === 'hours' ? 'hours' : 'days';
    const value = unit === 'hours' ? days * 24 : days;
    return { value: Number(value.toFixed(4)), unit: unit, ms: Math.round(days * 86400000), source: explicit ? 'course' : 'default' };
}
function hubDripPaceLabel(course) {
    const pace = hubDripPace(course);
    if (!pace || pace.ms === 0) return 'instant';
    const unit = pace.unit === 'hours' ? 'hour' : 'day';
    const n = Number((Number(pace.value != null ? pace.value : (pace.unit === 'hours' ? pace.ms / 3600000 : pace.ms / 86400000))).toFixed(2));
    return n + ' ' + unit + (n === 1 ? '' : 's');
}
// Parts of the SAME lesson unit (title prefix "Lesson N") unlock back-to-back
// instantly; the pause sits BETWEEN lesson units only.
function hubDripGroupKey(l) {
    // Same tolerance as the server: a hand-typed typo in a lesson title must
    // not split a lesson from its VIDEO parts (which would gate the video
    // behind the multi-day course pace).
    try {
        const raw = String((l && l.title) || '').trim();
        const m = /^le[a-z]*son\s*(\d+)/i.exec(raw) || /(\d+)/.exec(raw);
        if (m) return 'lesson' + Number(m[1]);
        return raw.toLowerCase();
    } catch (e) { return 'T' + String((l && l.id) || ''); }
}
function hubDripSameUnit(a, b) {
    return hubDripGroupKey(a) === hubDripGroupKey(b);
}
function hubLessonDripState(l, dripIndex) {
    // Already finished = never locked, whatever the chain says.
    try {
        const _cc = (typeof _dripC !== 'undefined' && _dripC) ? _dripC[l.id] : null;
        if (_cc && _cc.completedAt) return { state: 'done', reason: 'completed' };
    } catch (e) {}
    if (typeof lessonMode !== 'function' || lessonMode(l) !== 'drip') return null;
    const u = (typeof _dripU !== 'undefined' && _dripU) ? _dripU[l.id] : null;
    const cc = (typeof _dripC !== 'undefined' && _dripC) ? _dripC[l.id] : null;
    if (cc && cc.completedAt) return { state: 'done', reason: '' };
    if (u && u.unlockedAt) return { state: 'open', reason: '' };
    if (dripIndex === 0) return { state: 'locked', reason: _hubFeeSnapshotOk() === false ? 'fees' : 'pending' };
    return { state: 'locked', reason: 'prev' };
}
// The learner's position in a course's lesson sequence.
// RULE OF THUMB (in-course drip): a learner works ONE step at a time and may
// never skip ahead. Lessons run in order - notes -> video -> quiz -> the next
// lesson - so only the first unfinished drip lesson is the current step.
// Everything after it stays locked until it is finished. Lessons that are not
// drip-sequenced (immediate / date release) are always open.
function hubDripCourseState(course, allLessons) {
    const list = (allLessons || [])
        .filter(l => l && String(l.courseId) === String(course.id) && l.published !== false)
        .sort((a, b) => (a.order || 0) - (b.order || 0));
    const states = {};
    let currentId = null;
    list.forEach(l => {
        const isDrip = typeof lessonMode === 'function' ? lessonMode(l) === 'drip' : false;
        const cc = (typeof _dripC !== 'undefined' && _dripC) ? _dripC[String(l.id)] : null;
        const unlocked = !!(typeof _dripU !== 'undefined' && _dripU && _dripU[String(l.id)]);
        if (!isDrip) { states[String(l.id)] = 'free'; return; }
        const done = !!(cc && cc.completedAt);
        let st;
        if (done) st = 'done';
        else if (currentId) st = 'waiting';
        else if (unlocked) { st = 'current'; currentId = String(l.id); }
        else st = 'locked';
        states[String(l.id)] = st;
    });
    return { list, states, currentId };
}
// Has the learner read the notes and watched the videos of this lesson? Only
// then does the lesson's quiz become the next step they may take.
function hubLessonMediaDone(lesson) {
    if (!lesson) return false;
    if (typeof lessonMode === 'function' && lessonMode(lesson) !== 'drip') return true;
    const cc = (typeof _dripC !== 'undefined' && _dripC) ? _dripC[String(lesson.id)] : null;
    if (!cc) return false;
    const readDone = !!cc.readDoneAt;
    if (!readDone) return false;
    const states = hubVideoStates(lesson, cc);
    const req = states.filter(v => v.required !== false);
    if (!req.length) return true;
    return req.every(v => v.done);
}
function hubDripRoadmap(course, allLessons) {
    if (typeof lessonMode !== 'function') return '';
    const list = (allLessons || []).filter(l => String(l.courseId) === String(course.id) && lessonMode(l) === 'drip' && l.published !== false).sort((a, b) => (a.order || 0) - (b.order || 0));
    if (!list.length) return '';
    let done = 0, open = 0, blocked = 0, blockedFirst = null, blockedState = null;
    list.forEach((l, i) => { const st = hubLessonDripState(l, i); if (st.state === 'done') done++; else if (st.state === 'open') open++; else { blocked++; if (!blockedFirst) { blockedFirst = l; blockedState = st; } } });
    const paceLabel = hubDripPaceLabel(course);
    const chip = (l, i) => {
        const st = hubLessonDripState(l, i);
        const color = st.state === 'done' ? 'var(--success)' : st.state === 'open' ? 'var(--accent)' : 'var(--text-muted)';
        const tip = st.state === 'done' ? 'Completed' : st.state === 'open' ? 'Open now - ready to start' : (st.reason === 'fees' ? 'Locked - weekly fee target pending' : st.reason === 'pending' ? 'Unlocking...' : 'Locked - finish the previous lesson first');
        return '<div title="' + tip + '" style="width:22px;height:22px;border-radius:50%;background:' + color + ';color:#fff;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center;">' + (i + 1) + '</div>';
    };
    let nextHtml = '';
    if (blockedFirst && blockedState) {
        let sameUnitText = false;
        if (blockedState.reason === 'prev') {
            const bi = list.findIndex(x => x.id === blockedFirst.id);
            const prevAr = bi > 0 ? list[bi - 1] : null;
            sameUnitText = !!prevAr && hubDripSameUnit(prevAr, blockedFirst);
        }
        const reasonTxt = blockedState.reason === 'fees' ? 'Your weekly fee target is not met yet. Clear the target to unlock the next lesson.' : blockedState.reason === 'pending' ? 'Unlocks as soon as the system processes your enrolment.' : (sameUnitText ? 'Finish the previous part of this lesson (notes or video) and the next one unlocks instantly — only a pause between different lessons.' : ('Complete the previous lesson to unlock this one.' + (paceLabel === 'instant' ? ' This course unlocks lessons instantly after the previous one is done.' : ' Pacing: one new lesson every ' + paceLabel + ' after the previous is done.')));
        nextHtml = '<div style="margin-top:10px;padding:10px 12px;background:rgba(245,245,245,0.6);border-radius:8px;font-size:12px;">' +
            '<b>Next up: ' + esc(locTitle(blockedFirst).text) + '</b>' +
            '<div style="margin-top:4px;opacity:.85;">' + reasonTxt + '</div></div>';
    }
    return '<div class="hub-drip-roadmap" style="border:1px solid var(--border);border-radius:10px;padding:12px 14px;margin-bottom:12px;background:var(--bg-card);">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">' +
            '<div style="font-size:13px;font-weight:700;">Lesson Roadmap</div>' +
            '<div style="font-size:12px;opacity:.8;">' + done + '/' + list.length + ' complete' + (blocked ? ' · ' + blocked + ' ahead' : '') + (list.length ? ' · pace: ' + paceLabel : '') + '</div>' +
        '</div>' +
        '<div style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap;">' + list.map((l, i) => chip(l, i)).join('') + '</div>' +
        '<div style="display:flex;gap:10px;margin-top:8px;font-size:11px;opacity:.8;flex-wrap:wrap;">' +
            '<span><span style="color:var(--success);">●</span> Done</span>' +
            '<span><span style="color:var(--accent);">●</span> Available now</span>' +
            '<span><span style="color:var(--text-muted);">●</span> Locked</span>' +
        '</div>' + nextHtml + '</div>';
}
function estimateReadTime(text) {
    if (!text) return 1;
    return Math.max(1, Math.ceil(text.split(/\s+/).filter(Boolean).length / 200));
}

async function renderStudentHub(force) {
    const currentUser = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
    const content = document.getElementById('student-hub-content');
    if (!content) return;
    if (!currentUser || currentUser.role !== 'student') {
        content.innerHTML = '<div style="text-align:center;padding:60px;color:var(--text-muted);"><h3>Student Hub</h3><p>This area is for students only.</p></div>';
        return;
    }
    const _renderSeq = ++_hubRenderSeq;
    try {
        const savedTab = sessionStorage.getItem('lastTab:student-hub');
        if (savedTab && _hubValidTabs.includes(savedTab)) _hubActiveTab = savedTab;
    } catch {}
    if (!_hubValidTabs.includes(_hubActiveTab)) _hubActiveTab = 'overview';
    _hubRenderedTabs = {};

    const hasCache = !force && studentHubCache && Date.now() - studentHubCache.loadedAt < 60000;

    if (!hasCache) content.innerHTML = _hubStartupShell(currentUser);

    const _withTimeout = (p, ms, label) => Promise.race([p, new Promise((_,rej)=>setTimeout(()=>rej(new Error((label||'Loading')+' timed out after '+Math.round(ms/1000)+'s. Slow connection or server busy.')), ms))]);
    try {
        // Reactivated accounts must not reuse a stale cache from before reactivation.
        try {
            const cu = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
            if (cu.reactivatedAt && (Date.now() - new Date(cu.reactivatedAt).getTime()) < 24 * 3600 * 1000) {
                invalidateStudentHubCache();
                force = true;
            }
        } catch (e) {}
        // These tiny settings calls do not depend on the Hub data, so start
        // them alongside the main batch instead of after it. In-flight dedupe
        // inside each function keeps them to one request per minute.
        const _preMpesaTask = (typeof hubMpesaEnabled === 'function') ? hubMpesaEnabled().catch(() => false) : Promise.resolve(false);
        const _preFeeGateTask = (typeof hubFeeGateConfig === 'function') ? hubFeeGateConfig().catch(() => null) : Promise.resolve(null);
        const data = await _hubWithTimeout(loadStudentHubData(force), 20000);
        if (_renderSeq !== _hubRenderSeq) return;
        if (!studentHubCache) studentHubCache = data;
        let me = _hubFindStudent(data.students || [], currentUser, data.alumni || []);
        if (!me) {
            // Emergency fallback: targeted lookups for accounts not present in the batch
            // (e.g., scoped responses or ID-format mismatches).
            try {
                const candidates = [currentUser.studentId, currentUser.id, currentUser.alumniId, currentUser.username,
                    currentUser.username ? 'STU-' + currentUser.username : null,
                    currentUser.studentId ? 'STU-' + currentUser.studentId : null]
                    .filter((v, i, a) => v && a.indexOf(v) === i).map(String);
                for (const store of ['students', 'alumni']) {
                    if (me) break;
                    for (const key of candidates) {
                        try {
                            const rec = await dbGet(store, key);
                            if (rec) {
                                if (store === 'students') { data.students = data.students || []; if (!data.students.find(s => s && String(s.id) === String(rec.id))) data.students.push(rec); }
                                else { data.alumni = data.alumni || []; if (!data.alumni.find(a => a && String(a.id) === String(rec.id))) data.alumni.push(rec); }
                                me = _hubFindStudent(data.students || [], currentUser, data.alumni || []);
                                if (me) break;
                            }
                        } catch (e) {}
                    }
                }
                if (me && studentHubCache) { studentHubCache.students = data.students; studentHubCache.alumni = data.alumni; }
            } catch (e) { console.warn('Hub profile fallback lookup failed:', e); }
        }
        if (_renderSeq !== _hubRenderSeq) return;
        if (!me) {
            console.warn('Profile not found debug:', { currentUser, studentsCount: (data.students||[]).length, alumniCount: (data.alumni||[]).length, studentIds: (data.students||[]).slice(0,3).map(s=>({id:s.id, adm:s.admissionNumber, phone:s.phone, email:s.email, name:s.name})) });
            content.innerHTML = '<div style="text-align:center;padding:60px;color:var(--text-muted);"><h3>Profile not found</h3><p>Please contact the administrator to link your account (' + esc(String(currentUser.username || currentUser.studentId || '')) + ').</p><button class="btn btn-outline btn-sm" onclick="invalidateStudentHubCache&&invalidateStudentHubCache();renderStudentHub(true)" style="margin-top:12px;">Retry</button></div>'; return; }

        _hubStudent = me;
        _hubData = data;
        const _isAlumniHub = _hubIsAlumni(me, currentUser);
        // Adopt the language the learner chose on another device: it is stored
        // on their own login record (langPref), so the notes, lessons and
        // videos follow them. Only applied when this device has no choice of
        // its own.
        try {
            if (!localStorage.getItem('appLanguage')) {
                const _cu = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
                const _pref = (_cu && _cu.langPref) || (me && me.langPref);
                if (_pref) localStorage.setItem('appLanguage', _pref === 'sw' ? 'sw' : 'en');
            }
        } catch (e) {}
        try {
            const titleEl = document.getElementById('student-hub-title');
            if (titleEl) titleEl.textContent = _isAlumniHub ? '🎓 Alumni Learning' : '🎓 My Student Hub';
            const navText = document.querySelector('.nav-tab[data-screen="student-hub"] .nav-text');
            if (navText && _isAlumniHub) navText.textContent = '🎓 Alumni Learning';
        } catch {}
        // Seed the center -> region map from the batch we already fetched so
        // fee-gate and course-gate checks never need another studyCenters call.
        _hubSeedCenterRegions(data);
        // Drip, tab data, M-Pesa and the fee gate are independent. Start them
        // together; the overview stores are already in the main batch, so the
        // tab task normally has nothing left to fetch. loadDripMaps shares the
        // navigation's in-flight state sweep instead of sending a second one.
        const _hubMpesaTask = _preMpesaTask;
        const _hubFeeTask = (async () => { await _preFeeGateTask; return hubFeeLockInfo(me, data); })().catch(() => ({ locked: false }));
        const _hubDripTask = (async () => {
            try {
                if (typeof loadDripMaps === 'function' && me && me.id) await loadDripMaps(me.id);
            } catch (e) {}
        })();
        const _hubTabTask = _hubLoadTabData('overview').catch(() => {});
        // Never let one stalled secondary request hold the whole Hub on its
        // spinner. The main batch is still protected by the 20s load timeout.
        await Promise.allSettled([
            _withTimeout(_hubDripTask, 5000, 'Lesson unlocks'),
            _withTimeout(_hubTabTask, 10000, 'Overview')
        ]);
        if (_renderSeq !== _hubRenderSeq) return;
        const _dripN = (typeof _dripU !== 'undefined' && _dripU) ? Object.keys(_dripU).length : -1;
        if (_hubComputedCache && _hubComputedCache.dataVersion === studentHubCache?.loadedAt && _hubComputedCache.meId === me.id && _hubComputedCache.dripN === _dripN) {
            _hubComputed = _hubComputedCache.computed;
        } else {
            _hubComputed = _hubBuildComputed(data, me);
            _hubComputedCache = { computed: _hubComputed, dataVersion: studentHubCache?.loadedAt, meId: me.id, dripN: _dripN };
        }
        if (Object.keys(_hubLastRetakeStatuses).length === 0) {
            (data.retakeRequests || []).filter(r => r.studentId === me.id).forEach(r => { _hubLastRetakeStatuses[r.id] = r.status; });
        }
        _hubRenderedTabs = {};
        try { window._hubCourseAccess = null; } catch {}
        const _mpesaFeeResults = await Promise.allSettled([
            _withTimeout(_hubMpesaTask, 5000, 'M-Pesa'),
            _withTimeout(_hubFeeTask, 5000, 'Fee status')
        ]);
        if (_renderSeq !== _hubRenderSeq) return;
        window._hubMpesaOn = _mpesaFeeResults[0].status === 'fulfilled' ? _mpesaFeeResults[0].value : false;
        const _prevFeeLock = window._hubFeeLock;
        const _nextFeeLock = (_mpesaFeeResults[1].status === 'fulfilled' && _mpesaFeeResults[1].value) ? _mpesaFeeResults[1].value : { locked: false };
        window._hubFeeLock = _nextFeeLock;
        if (_prevFeeLock && _prevFeeLock.locked && !_nextFeeLock.locked && _nextFeeLock.target > 0) {
            if (typeof showToast === 'function') showToast('✅ Weekly target met — your tabs are unlocked!', { type: 'success', duration: 4000 });
        }

        if (_renderSeq !== _hubRenderSeq) return;
        const c = _hubComputed || {};
        try {
                content.innerHTML = `
            <div style="background:linear-gradient(135deg,#1e3c72 0%,#2a5298 50%,#3a6ab8 100%);color:#fff;padding:28px 24px;border-radius:14px;margin-bottom:20px;box-shadow:0 6px 20px rgba(30,60,114,0.25);position:relative;overflow:hidden;">
                <div style="position:absolute;top:-40px;right:-40px;width:160px;height:160px;background:rgba(255,255,255,0.06);border-radius:50%;"></div>
                <div style="position:absolute;bottom:-60px;right:60px;width:120px;height:120px;background:rgba(255,255,255,0.04);border-radius:50%;"></div>
                <div style="position:relative;z-index:1;">
                    <div style="font-size:13px;opacity:0.85;margin-bottom:4px;">${_isAlumniHub ? 'Welcome back, alumnus' : 'Welcome back,'}</div>
                    <h1 style="margin:0 0 6px 0;font-size:26px;font-weight:700;">${esc(me.name)} ${_isAlumniHub ? '<span style="font-size:11px;font-weight:700;vertical-align:middle;margin-left:8px;padding:4px 10px;border-radius:12px;background:rgba(255,255,255,0.2);border:1px solid rgba(255,255,255,0.35);letter-spacing:.5px;">🎓 ALUMNI</span>' : ''}</h1>
                    <div style="font-size:13px;opacity:0.9;">${_isAlumniHub ? `Alumni ID ${esc(me.admissionNumber || me.id || '')} · ${esc(me.program || 'Lifelong learner')}${me.gradYear || me.alumniSince ? ' · Class of ' + esc(me.gradYear || me.alumniSince) : ''}` : `${esc(me.admissionNumber || '')} · ${esc(me.program || 'No program assigned')}${me.year ? ' · Year ' + me.year : ''}`}</div>
                </div>
                <div id="hub-live-pill" style="position:absolute;top:14px;right:14px;display:flex;align-items:center;gap:6px;padding:6px 12px;background:rgba(255,255,255,0.95);border:1px solid rgba(255,255,255,0.5);border-radius:20px;font-size:12px;font-weight:600;color:#1e3c72;z-index:2;box-shadow:0 2px 6px rgba(0,0,0,0.15);">
                    <span id="hub-live-dot" style="width:8px;height:8px;border-radius:50%;background:#4ade80;box-shadow:0 0 0 0 rgba(74,222,128,0.7);animation:hub-pulse 2s infinite;flex-shrink:0;"></span>
                    <span id="hub-live-text">Live</span>
                </div>
            </div>
            ${(typeof hubLiveBanner==='function'?(()=>{try{return hubLiveBanner(c)}catch(e){return ''}})():'')}

            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:20px;">
                <div class="stat-card" style="cursor:pointer;" onclick="switchHubTab('courses')"><div class="stat-label">${_isAlumniHub ? '🎓 Alumni Courses' : '📚 Enrolled Courses'}</div><div class="stat-value" style="color:var(--success);">${c.myCourses.length}</div></div>
                <div class="stat-card" style="cursor:pointer;" onclick="switchHubTab('exams')"><div class="stat-label">📝 My Exams</div><div class="stat-value" style="color:var(--accent);">${c.myUpcomingExams.length}</div>${c.upcomingAvailableExams.length ? `<div style="font-size:10px;color:var(--warning);margin-top:2px;">${c.upcomingAvailableExams.length} to register</div>` : ''}</div>
                <div class="stat-card" style="cursor:pointer;" onclick="switchHubTab('quizzes')"><div class="stat-label">📋 Pending Quizzes</div><div class="stat-value" style="color:var(--warning);">${c.pendingQuizzes.length}</div></div>
                <div class="stat-card" style="cursor:pointer;" onclick="switchHubTab('notes')"><div class="stat-label">📄 Study Notes</div><div class="stat-value">${c.myNotes.length}</div></div>
                <div class="stat-card" style="cursor:pointer;" onclick="switchHubTab('live')"><div class="stat-label">🎥 Live Classes</div><div class="stat-value" style="color:var(--danger);">${c.myLessons.filter(l => l.virtualEnabled && l.virtualRoom).length}</div></div>
            </div>

            <div style="display:flex;gap:4px;margin-bottom:16px;border-bottom:2px solid var(--border);overflow-x:auto;align-items:center;">
                <button class="hub-tab active" data-tab="overview" onclick="switchHubTab('overview',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid var(--accent);color:var(--accent);font-weight:600;cursor:pointer;white-space:nowrap;font-size:13px;">Overview</button>
                <button class="hub-tab" data-tab="courses" onclick="switchHubTab('courses',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid transparent;color:var(--text-muted);font-weight:600;cursor:pointer;white-space:nowrap;font-size:13px;">📚 Courses</button>
                <button class="hub-tab" data-tab="exams" onclick="switchHubTab('exams',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid transparent;color:var(--text-muted);font-weight:600;cursor:pointer;white-space:nowrap;font-size:13px;">📝 Exams</button>
                <button class="hub-tab" data-tab="quizzes" onclick="switchHubTab('quizzes',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid transparent;color:var(--text-muted);font-weight:600;cursor:pointer;white-space:nowrap;font-size:13px;">📋 Quizzes</button>
                <button class="hub-tab" data-tab="notes" onclick="switchHubTab('notes',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid transparent;color:var(--text-muted);font-weight:600;cursor:pointer;white-space:nowrap;font-size:13px;">📄 Notes</button>
                <button class="hub-tab" data-tab="live" onclick="switchHubTab('live',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid transparent;color:var(--text-muted);font-weight:600;cursor:pointer;white-space:nowrap;font-size:13px;">🎥 Live Classes</button>
                <button class="hub-tab" data-tab="discussions" onclick="switchHubTab('discussions',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid transparent;color:var(--text-muted);font-weight:600;cursor:pointer;white-space:nowrap;font-size:13px;">💬 Discussions</button>
                <button class="hub-tab" data-tab="media" onclick="switchHubTab('media',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid transparent;color:var(--text-muted);font-weight:600;cursor:pointer;white-space:nowrap;font-size:13px;">📸 Media</button>
                <div title="Lugha / Language" style="margin-left:auto;display:flex;gap:4px;padding:4px 0 4px 12px;flex-shrink:0;align-items:center;">
                    <button type="button" class="btn btn-sm ${appLang() === 'en' ? 'btn-primary' : 'btn-outline'}" onclick="hubSetLang('en')" style="font-size:11px;font-weight:700;">EN</button>
                    <button type="button" class="btn btn-sm ${appLang() === 'sw' ? 'btn-primary' : 'btn-outline'}" onclick="hubSetLang('sw')" style="font-size:11px;font-weight:700;">SW</button>
                </div>
            </div>

            <div id="hub-tab-overview">${renderHubOverview(c.me, c.myCourses, c.myUpcomingExams, c.pendingQuizzes, c.completedQuizzes, c.data, c.todoItems, c.upcomingRegisteredExams, c.upcomingAvailableExams)}</div>
            <div id="hub-tab-courses" style="display:none;"></div>
            <div id="hub-tab-exams" style="display:none;"></div>
            <div id="hub-tab-quizzes" style="display:none;"></div>
            <div id="hub-tab-notes" style="display:none;"></div>
            <div id="hub-tab-live" style="display:none;"></div>
            <div id="hub-tab-discussions" style="display:none;"><div class="card"><p style="color:var(--text-muted);text-align:center;padding:40px;">Loading discussions...</p></div></div>
            <div id="hub-tab-media" style="display:none;"></div>
            <div id="hub-tab-music" style="display:none;"></div>
        `;
        _hubRenderedTabs.overview = true;
        if (_hubActiveTab !== 'overview') {
            const _restoreTab = _hubActiveTab;
            setTimeout(() => {
                try {
                    if (_hubActiveTab !== _restoreTab) return;
                    const btn = document.querySelector(`.hub-tab[data-tab="${_restoreTab}"]`);
                    switchHubTab(_restoreTab, btn || null);
                } catch (e) { console.warn('Hub tab restore failed', e); }
            }, 0);
        }
        } catch (renderErr) {
            console.error('Student Hub render error:', renderErr);
            if (c && c.me) {
                content.innerHTML = '<div style="padding:16px;"><div class="card" style="border-left:4px solid var(--danger);"><b>Dashboard partially unavailable</b><div style="font-size:12px;color:var(--text-muted);margin-top:6px;">Please refresh. If this continues, contact support.</div></div><div style="display:flex;gap:4px;margin:12px 0;border-bottom:2px solid var(--border);overflow-x:auto;"><button class="hub-tab active" data-tab="overview" onclick="switchHubTab(\'overview\',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid var(--accent);color:var(--accent);font-weight:600;cursor:pointer;">Overview</button><button class="hub-tab" data-tab="courses" onclick="switchHubTab(\'courses\',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid transparent;color:var(--text-muted);font-weight:600;cursor:pointer;">📚 Courses</button><button class="hub-tab" data-tab="exams" onclick="switchHubTab(\'exams\',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid transparent;color:var(--text-muted);font-weight:600;cursor:pointer;">📝 Exams</button><button class="hub-tab" data-tab="quizzes" onclick="switchHubTab(\'quizzes\',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid transparent;color:var(--text-muted);font-weight:600;cursor:pointer;">📋 Quizzes</button><button class="hub-tab" data-tab="notes" onclick="switchHubTab(\'notes\',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid transparent;color:var(--text-muted);font-weight:600;cursor:pointer;">📄 Notes</button><button class="hub-tab" data-tab="live" onclick="switchHubTab(\'live\',this)" style="padding:10px 18px;border:none;background:none;border-bottom:3px solid transparent;color:var(--text-muted);font-weight:600;cursor:pointer;">🎥 Live</button></div><div id="hub-tab-overview"></div><div id="hub-tab-courses" style="display:none;"></div><div id="hub-tab-exams" style="display:none;"></div><div id="hub-tab-quizzes" style="display:none;"></div><div id="hub-tab-notes" style="display:none;"></div><div id="hub-tab-live" style="display:none;"></div><div id="hub-tab-discussions" style="display:none;"></div><div id="hub-tab-media" style="display:none;"></div><div id="hub-tab-music" style="display:none;"></div></div>';
                _hubRenderedTabs = { overview: true };
            } else { throw renderErr; }
        }

        setTimeout(() => { _hubLastUpdate = Date.now(); _updateHubRefreshButton(); }, 0);
    } catch (err) {
        console.error('Student Hub error:', err);
        if (_renderSeq !== _hubRenderSeq) return;
        if (err && err.code === 'HUB_LOAD_TIMEOUT') {
            content.innerHTML = '<div style="text-align:center;padding:40px;color:var(--text-muted);"><h3 style="margin-bottom:6px;">Student Hub is taking longer than usual</h3><p>Please retry — your account and records are safe.</p><button class="btn btn-primary btn-sm" onclick="invalidateStudentHubCache&&invalidateStudentHubCache();renderStudentHub(true)" style="margin-top:12px;">Retry</button></div>';
            return;
        }
        try {
            const fb = await _hubWithTimeout(loadStudentHubData(), 15000);
            if (_renderSeq !== _hubRenderSeq) return;
            const me = _hubFindStudent(fb.students || [], currentUser, fb.alumni || []);
            const allStudentIds = new Set([currentUser.id, currentUser.studentId, currentUser.username, currentUser.alumniId, me && me.id, me && me.studentId, me && me.admissionNumber, me && me.phone, me && me.email].filter(Boolean).map(String));
            const enrolledIds = new Set((fb.enrollments || []).filter(e => String(e.studentId) === String(me?.id || '')).map(e => e.courseId));
            if (enrolledIds.size === 0) (fb.courses || []).filter(c => c.published !== false).forEach(c => enrolledIds.add(c.id));
            const examRegIds = new Set((fb.examRegistrations || []).filter(r => String(r.studentId) === String(me?.id || '')).map(r => r.examId));
            const upcomingExams = (fb.exams || []).filter(e => {
                if (!e || e.published === false) return false;
                if (!_hubExamScopeAllowed(e, me, fb)) return false;
                const exType = String(e.type || e.assessmentType || '').toLowerCase();
                if (exType === 'supplementary') {
                    const appr = new Set((fb.retakeRequests||[]).filter(r => allStudentIds.has(String(r.studentId)) && r.status === 'approved').map(r => String(r.supplementaryExamId) || String(r.examId)));
                    if (!appr.has(String(e.id))) return false;
                    if (!(e.openWindow || (e.date && e.time))) {
                        try { const w = (typeof assessmentWindow === 'function' ? assessmentWindow(e) : null); if (w && w.closed) return false; } catch {}
                        return true;
                    }
                    return true;
                }
                if (e.openWindow || (e.date && e.time)) {
                    return true;
                }
                try { const w = (typeof assessmentWindow === 'function' ? assessmentWindow(e) : null); if (w && w.closed) return false; } catch {}
                return true;
            }).sort((a, b) => (a.date || '').localeCompare(b.date || '')).slice(0, 10);
            const courses = (fb.courses || []);
            content.innerHTML = `
                <div style="background:linear-gradient(135deg,#1e3c72,#2a5298);color:#fff;padding:24px;border-radius:12px;margin-bottom:16px;"><h2 style="margin:0 0 4px 0;">${me ? esc(me.name) : 'Student'}</h2><div style="font-size:13px;opacity:0.9;">${me ? esc(me.admissionNumber || '') : ''}</div></div>
                <h3 style="color:var(--accent);margin-bottom:12px;">📝 Upcoming Exams</h3>
                ${upcomingExams.length ? upcomingExams.map(e => { const course = courses.find(c => c.id === e.courseId); const r = examRegIds.has(e.id); return `<div class="card" style="margin-bottom:8px;border-left:4px solid ${r ? 'var(--success)' : 'var(--warning)'};"><div style="font-weight:700;">${esc(e.title || course?.code || 'Exam')}</div><div style="font-size:12px;color:var(--text-muted);margin-top:4px;">${course ? esc(course.name) : ''} — ${formatDate(e.date)} ${esc(e.time || '')}</div><span class="badge badge-${r ? 'success' : 'warning'}" style="margin-top:4px;">${r ? '✓ Registered' : 'Not registered'}</span></div>`; }).join('') : '<div style="color:var(--text-muted);padding:20px;text-align:center;">No upcoming exams.</div>'}`;
        } catch (fbErr) {
            content.innerHTML = '<div style="text-align:center;padding:40px;color:var(--danger);"><h3 style="margin:0 0 8px 0;">Student Hub could not load</h3><div style="font-size:13px;color:var(--text-muted);margin-bottom:12px;">' + (typeof esc==='function'?esc(String(err&&err.message||err||'')):String(err&&err.message||err||'')) + '</div><button class="btn btn-primary btn-sm" onclick="invalidateStudentHubCache();renderStudentHub()">Retry</button></div>';
        }
    }
}

// Switch the learner's content language (notes, lesson titles, videos).
// setAppLang() stores the choice on the device AND on the learner's record, so
// it follows them to another device.
function hubSetLang(lang) {
    try { if (typeof setAppLang === 'function') setAppLang(lang === 'sw' ? 'sw' : 'en'); } catch (e) {}
    try { renderStudentHub(); } catch (e) {}
}
async function switchHubTab(tab, btn) {
    _hubActiveTab = tab;
    _hubRememberActiveTab(tab);
    document.querySelectorAll('.hub-tab').forEach(t => {
        t.classList.remove('active');
        t.style.borderBottomColor = 'transparent';
        t.style.color = 'var(--text-muted)';
    });
    if (btn) {
        btn.classList.add('active');
        btn.style.borderBottomColor = 'var(--accent)';
        btn.style.color = 'var(--accent)';
    } else {
        const target = document.querySelector(`.hub-tab[data-tab="${tab}"]`);
        if (target) { target.classList.add('active'); target.style.borderBottomColor = 'var(--accent)'; target.style.color = 'var(--accent)'; }
    }
    document.querySelectorAll('[id^="hub-tab-"]').forEach(el => el.style.display = 'none');
    const container = document.getElementById('hub-tab-' + tab);
    const tabLabels = { courses: 'Courses', exams: 'Exams', quizzes: 'Quizzes', notes: 'Notes', live: 'Live Classes', discussions: 'Discussions' };
    if (tabLabels[tab]) {
        try {
            const me0 = _hubGetMe();
            const lock0 = await hubFeeLockInfo(me0, studentHubCache || {});
            window._hubFeeLock = lock0;
            if (lock0.locked && lock0.gated.includes(tab)) {
                container.innerHTML = hubLockedPanel(lock0, tabLabels[tab]);
                _hubRenderedTabs[tab] = true;
                container.style.display = 'block';
                return;
            }
        } catch {}
    }
    if (!_hubRenderedTabs[tab]) {
        let c = _hubComputed;
        if (!c) {
            try { const me = _hubGetMe(); if (me && studentHubCache) { c = _hubBuildComputed(studentHubCache, me); _hubComputed = c; _hubComputedCache = { computed: c, dataVersion: studentHubCache.loadedAt, meId: me.id }; } } catch(e){}
        }
        if (!c) { container.innerHTML = '<div style="color:var(--text-muted);padding:20px;text-align:center;">Loading... <button class="btn btn-outline btn-sm" onclick="invalidateStudentHubCache();renderStudentHub()">Retry</button></div>'; _hubRenderedTabs[tab]=true; container.style.display='block'; return; }
        if (tab !== 'overview') await _hubLoadTabData(tab);
        if (tab !== 'overview' && studentHubCache && studentHubCache.loadedAt !== c.data?.loadedAt) {
            try {
                const me = _hubGetMe();
                if (me) { c = _hubBuildComputed(studentHubCache, me); _hubComputed = c; _hubComputedCache = { computed: c, dataVersion: studentHubCache.loadedAt, meId: me.id }; }
            } catch (e) { console.warn('hub recompute failed', e); c = c || _hubComputed || {}; }
        }
        // Content gate: filter to allowed courses (covered + current + unlocked)
        let rc = c;
        let lockedIds = (window._hubCourseAccess && window._hubCourseAccess.locked) || new Set();
        try {
            const access = await hubCourseAccess(_hubGetMe(), studentHubCache || {});
            lockedIds = access.locked || new Set();
            if (access.gated) {
                const ok = access.allowed || new Set();
                const regIds = (c.examRegIds instanceof Set) ? c.examRegIds : new Set(c.examRegIds || []);
                const _openNow = e => { try { const w = (typeof assessmentWindow === 'function' ? assessmentWindow(e) : null); return !!w && !w.closed && !w.notYetOpen; } catch { return false; } };
                rc = { ...c,
                    myLessons: (c.myLessons || []).filter(l => ok.has(l.courseId)),
                    myNotes: (c.myNotes || []).filter(n => ok.has(n.courseId)),
                    pendingQuizzes: (c.pendingQuizzes || []).filter(q => ok.has(q.courseId)),
                    completedQuizzes: (c.completedQuizzes || []).filter(q => ok.has(q.courseId)),
                    upcomingRegisteredExams: (c.upcomingRegisteredExams || []).filter(e => ok.has(e.courseId) || regIds.has(e.id) || _openNow(e) || e.ungated === true || e._deletedPlaceholder || e.published === false || !e.courseId),
                    pastRegisteredExams: (c.pastRegisteredExams || []).filter(e => ok.has(e.courseId) || regIds.has(e.id) || _openNow(e) || e.ungated === true || e._deletedPlaceholder || e.published === false || !e.courseId),
                    upcomingAvailableExams: (c.upcomingAvailableExams || []).filter(e => ok.has(e.courseId) || regIds.has(e.id) || _openNow(e) || e.ungated === true || e._deletedPlaceholder || e.published === false || !e.courseId),
                    pastAvailableExams: (c.pastAvailableExams || []).filter(e => ok.has(e.courseId) || regIds.has(e.id) || _openNow(e) || e.ungated === true || e._deletedPlaceholder || e.published === false || !e.courseId)
                };
            }
        } catch {}
        try {
            const _rc = rc || _hubComputed || {};
            const _me = _rc.me || _hubGetMe() || _hubStudent || {};
            const _data = _rc.data || studentHubCache || {};
            if (tab === 'courses') container.innerHTML = renderHubCourses(_me, _rc.myCourses || [], _rc.availableCourses || [], _data, lockedIds || new Set());
            else if (tab === 'exams') container.innerHTML = renderHubExams(_me, _rc.upcomingRegisteredExams || [], _rc.pastRegisteredExams || [], _rc.upcomingAvailableExams || [], _rc.pastAvailableExams || [], _data);
            else if (tab === 'quizzes') { container.innerHTML = renderHubQuizzes(_me, _rc.pendingQuizzes || [], _rc.completedQuizzes || [], _data, _rc.allScores || []); if (!container.dataset.hubQuizBound) { container.dataset.hubQuizBound = '1'; container.addEventListener('click', function(e) { const btn = e.target.closest('[data-action]'); if (!btn) return; const qid = btn.dataset.quizId; const action = btn.dataset.action; if (action === 'register') hubRegisterQuiz(qid); else if (action === 'drop') hubDropQuiz(qid); else if (action === 'take') hubGoToQuiz(qid); }); } }
            else if (tab === 'notes') container.innerHTML = renderHubNotes(_me, _rc.myCourses || [], _rc.myLessons || [], _rc.myNotes || [], _data);
            else if (tab === 'media') container.innerHTML = renderHubMedia(_me, studentHubCache || _data || {});
            else if (tab === 'music') { renderHubMusic(_me, _data || studentHubCache || {}); }
            else if (tab === 'live') container.innerHTML = renderHubLiveClasses(_me, _rc.myCourses || [], _rc.myLessons || [], (_data.meetings || (studentHubCache && studentHubCache.meetings) || []));
            else if (tab === 'discussions') { delete _hubRenderedTabs.discussions; container.style.display = 'block'; renderHubDiscussions(_me, _data); return; }
        } catch (e) { console.error('Hub tab render failed', tab, e); container.innerHTML = '<div style="color:var(--text-muted);padding:20px;text-align:center;">Unable to load this section. <span style="font-size:11px;">(' + esc(String(e && e.message || e || 'error')) + ')</span> <button class="btn btn-outline btn-sm" onclick="delete _hubRenderedTabs[\''+tab+'\'];switchHubTab(\''+tab+'\')" style="margin-left:8px;">Retry</button></div>'; }
        _hubRenderedTabs[tab] = true;
    }
    container.style.display = 'block';
    if (tab === 'notes') renderHubNotesSearch();
}

function renderHubOverview(me, myCourses, myExams, pendingQuizzes, completedQuizzes, data, todoItems, registeredExams, availableOnlyExams) {
    const isAlumni = _hubIsAlumni(me);
    const mySubmissions = (data.submissions || []).filter(s => s.studentId === me.id);
    const _isTuit2 = (typeof isTuitionPayment === 'function') ? isTuitionPayment : (() => true);
    const myPayments = (data.payments || []).filter(p => p.studentId === me.id && _isTuit2(p));
    const totalPaid = myPayments.reduce((s, p) => s + (p.amount || 0), 0) + hubWaivedTotal(me.id, data);
    const myAttendance = (data.attendance || []).filter(a => a.studentId === me.id);
    const attended = myAttendance.filter(a => a.status === 'present' || a.status === 'late').length;
    const attendancePct = myAttendance.length ? Math.round((attended / myAttendance.length) * 100) : 0;
    const todayText = new Date().toISOString().split('T')[0];
    const upcomingEvents = (data.events || []).filter(ev => ev && ev.date && String(ev.date) >= todayText).sort((a,b) => String(a.date).localeCompare(String(b.date))).slice(0,5);

    return `
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px;">
            <div class="card" style="border-top:3px solid var(--success);">
                <h3 style="color:var(--accent);margin-bottom:12px;display:flex;align-items:center;gap:8px;">📚 Recent Courses</h3>
                ${myCourses.length ? myCourses.slice(0, 4).map(c => `
                    <div class="event-item" style="padding:8px 0;">
                        <span><b>${esc(c.code)}</b> — ${esc(c.name)}</span>
                    </div>
                `).join('') : '<div style="color:var(--text-muted);padding:12px;text-align:center;">No courses yet. <a href="#" onclick="switchHubTab(\'courses\', document.querySelector(\'.hub-tab[data-tab=courses]\'));return false;" style="color:var(--accent);">Enroll now →</a></div>'}
            </div>

            <div class="card" style="border-top:3px solid var(--accent);">
                <h3 style="color:var(--accent);margin-bottom:12px;display:flex;align-items:center;gap:8px;">📝 Upcoming Exams</h3>
                ${myExams.length ? myExams.slice(0, 4).map(e => {
                    const course = myCourses.find(c => c.id === e.courseId);
                    const isRegistered = !!(registeredExams || []).some(r => String(r.id) === String(e.id));
                    return `<div class="event-item" style="padding:8px 0;border-left:3px solid ${isRegistered ? 'var(--success)' : 'var(--warning)'};padding-left:8px;">
                        <div><b>${esc(e.title || course?.code || 'Exam')}</b>${isRegistered ? '' : ' <span class="badge badge-warning" style="font-size:9px;">NEW</span>'}</div>
                        <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${course ? esc(course.name) : ''} · ${formatDate(e.date)} ${esc(e.time || '')}</div>
                        <div style="font-size:10px;margin-top:2px;color:${isRegistered ? 'var(--success)' : 'var(--warning)'};font-weight:600;">${isRegistered ? '✓ Registered' : 'Tap Exams to register'}</div>
                    </div>`;
                }).join('') : '<div style="color:var(--text-muted);padding:12px;text-align:center;">No exams posted yet. <a href="#" onclick="switchHubTab(\'exams\', document.querySelector(\'.hub-tab[data-tab=exams]\'));return false;" style="color:var(--accent);">See exams →</a></div>'}
            </div>

            <div class="card" style="border-top:3px solid var(--accent);">
                <h3 style="color:var(--accent);margin-bottom:12px;display:flex;align-items:center;gap:8px;">📅 Academic Calendar</h3>
                ${upcomingEvents.length ? upcomingEvents.map(ev => `
                    <div class="event-item" style="padding:8px 0;">
                        <div><b>${esc(ev.title || 'Event')}</b></div>
                        <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${formatDate(ev.date)}${ev.type ? ' · ' + esc(ev.type) : ''}${ev.description ? ' · ' + esc(ev.description).substring(0,40) + ((ev.description||'').length > 40 ? '...' : '') : ''}</div>
                    </div>
                `).join('') : '<div style="color:var(--text-muted);padding:12px;text-align:center;">No upcoming events.</div>'}
                <button class="btn btn-outline btn-sm" style="margin-top:10px;width:100%;" onclick="openStudentCalendar()">📅 Open Calendar</button>
            </div>

            <div class="card" style="border-top:3px solid var(--warning);">
                <h3 style="color:var(--accent);margin-bottom:12px;display:flex;align-items:center;gap:8px;">📋 To Do</h3>
                ${todoItems.length ? todoItems.slice(0, 5).map(item => `
                    <div class="event-item" style="padding:8px 0;${item.type === 'exam-new' ? 'border-left:3px solid var(--warning);padding-left:8px;' : ''}">
                        <div><b>${esc(item.title)}</b> <span style="font-size:10px;color:${item.type === 'exam-new' ? '#fff' : 'var(--text-muted)'};background:${item.type === 'exam-new' ? 'var(--warning)' : 'var(--bg-input)'};padding:1px 6px;border-radius:4px;">${item.type === 'quiz' ? 'Quiz' : (item.type === 'exam-new' ? 'New exam' : 'Exam')}</span></div>
                        <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${esc(item.courseName)}${item.date ? ' · ' + formatDate(item.date) : ''}${item.time ? ' at ' + esc(item.time) : ''}</div>
                        ${item.type === 'exam-new' ? '<div style="font-size:10px;margin-top:2px;color:var(--warning);font-weight:600;">Posted — register on the Exams tab</div>' : ''}
                    </div>
                `).join('') : '<div style="color:var(--text-muted);padding:12px;text-align:center;">🎉 Nothing pending!</div>'}
            </div>

            <div class="card" style="border-top:3px solid var(--info);">
                <h3 style="color:var(--accent);margin-bottom:12px;display:flex;align-items:center;gap:8px;">📊 My Stats</h3>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                    ${isAlumni ? `<div style="text-align:center;padding:8px;background:var(--bg-input);border-radius:6px;">
                        <div style="font-size:20px;font-weight:700;color:var(--accent);">🎓</div>
                        <div style="font-size:10px;color:var(--text-muted);">Alumni Learner</div>
                    </div>` : `<div style="text-align:center;padding:8px;background:var(--bg-input);border-radius:6px;">
                        <div style="font-size:20px;font-weight:700;color:${attendancePct >= 75 ? 'var(--success)' : 'var(--danger)'};">${attendancePct}%</div>
                        <div style="font-size:10px;color:var(--text-muted);">Attendance</div>
                    </div>`}
                    <div style="text-align:center;padding:8px;background:var(--bg-input);border-radius:6px;">
                        <div style="font-size:20px;font-weight:700;color:var(--success);">${completedQuizzes.length}</div>
                        <div style="font-size:10px;color:var(--text-muted);">Quizzes Done</div>
                    </div>
                    <div style="text-align:center;padding:8px;background:var(--bg-input);border-radius:6px;">
                        <div style="font-size:20px;font-weight:700;color:var(--accent);">${myCourses.length}</div>
                        <div style="font-size:10px;color:var(--text-muted);">Courses</div>
                    </div>
                    <div style="text-align:center;padding:8px;background:var(--bg-input);border-radius:6px;">
                        <div style="font-size:20px;font-weight:700;color:var(--warning);">${todoItems.length}</div>
                        <div style="font-size:10px;color:var(--text-muted);">To Do</div>
                    </div>
                </div>
            </div>

            <div class="card" style="border-top:3px solid var(--success);">
                <h3 style="color:var(--accent);margin-bottom:12px;display:flex;align-items:center;gap:8px;">${isAlumni ? '🎓 Alumni Benefits' : '💰 Fees'}</h3>
                ${isAlumni ? `<div style="font-size:13px;line-height:1.7;">
                    <div style="display:flex;gap:8px;align-items:flex-start;padding:5px 0;"><span>✅</span><div><b>Free course audit</b><div style="font-size:11px;color:var(--text-muted);">Revisit and continue learning without tuition or a new admission.</div></div></div>
                    <div style="display:flex;gap:8px;align-items:flex-start;padding:5px 0;"><span>📜</span><div><b>Course certificate</b><div style="font-size:11px;color:var(--text-muted);">Available after the course assessment where the course offers one.</div></div></div>
                    <div style="display:flex;gap:8px;align-items:flex-start;padding:5px 0;"><span>📚</span><div><b>Continuing-education record</b><div style="font-size:11px;color:var(--text-muted);">Every completed alumni course is added to your lifelong learning record.</div></div></div>
                    <div style="display:flex;gap:8px;align-items:flex-start;padding:5px 0;"><span>🕒</span><div><b>Self-paced access</b><div style="font-size:11px;color:var(--text-muted);">Your access window is shown on each course. Optional cohorts may be offered later.</div></div></div>
                </div>` : (() => {
                    const L = window._hubFeeLock;
                    const fmt = (n) => (typeof formatCurrency === 'function' ? formatCurrency(n) : n);
                    const fee = (L && L.totalFee) || hubFeeBalance(me, totalPaid) + totalPaid || 0;
                    const paid = (L && L.totalPaid != null) ? L.totalPaid : totalPaid;
                    const progBal = Math.max(0, fee - paid);
                    const weekDue = L && L.target ? Math.max(0, L.target - (L.weekPaid || 0)) : 0;
                    let status = '';
                    if (L && L.agreement) status = `<div style="font-size:12px;color:var(--info);font-weight:700;margin-top:6px;">📝 Access on agreement until <b>${esc(L.agreement.dueDate || '')}</b>${L.agreement.type === 'installment' && L.agreement.weeklyAmount ? ` (${L.agreement.weeklyAmount}/week)` : ''}</div>`;
                    if (L && L.target) {
                        const ti = hubTopUpInfo(L);
                        const coverTxt = ti ? (ti.ranOut ? ` · ran out <b>${ti.fmtD(ti.coveredUntil)}</b> — top up now` : ` · covered until <b>${ti.fmtD(ti.coveredUntil)}</b>`) : '';
                        if (L.locked) status = `<div style="font-size:12px;color:var(--danger);font-weight:700;margin-top:6px;">🔒 Tabs locked — pay KES ${Math.max(0, (L.cumulativeTarget || L.target) - (L.totalPaid || 0))} more (due ${esc(L.dueText || '')})${coverTxt}</div>`;
                        else if (L.grace) status = `<div style="font-size:12px;color:var(--warning);margin-top:6px;">⏳ Weekly target KES ${L.target} due ${esc(L.dueText || '')} (this week KES ${L.weekPaid || 0})${L.weeksAhead > 0 ? ' · ' + L.weeksAhead + ' week(s) prepaid' : ''}${coverTxt}</div>`;
                        else status = `<div style="font-size:12px;color:var(--success);margin-top:6px;">✅ Weekly target met (week ${L.weeksElapsed || 1})${L.weeksAhead > 0 ? ' · ' + L.weeksAhead + ' week(s) prepaid' : ''}${coverTxt}</div>`;
                    }
                    const waiverTotal = hubWaivedTotal(me.id, data) || 0;
                    const weekCovered = L && L.target ? ((L.weekPaid || 0) >= L.target || Math.max(0, (L.cumulativeTarget || L.target) - (L.totalPaid || 0)) <= 0) : false;
                    const waiverLine = waiverTotal > 0 ? `<div style="font-size:12px;color:var(--info);margin-top:4px;">🎁 Fee waiver applied: ${fmt(waiverTotal)} (counted toward your fees/weekly targets)</div>` : '';
                    const weekRow = L && L.target ? `<div style="display:flex;justify-content:space-between;font-size:13px;padding:4px 0;"><span style="color:var(--text-muted);">This week (target KES ${L.target})</span><b>${weekCovered ? '<span style="color:var(--success);">✓ covered' + (waiverTotal ? ' (incl. waiver)' : '') + '</span>' : 'KES ' + (L.weekPaid || 0) + ' · bal KES ' + weekDue}</b></div>` : '';
                    const paidLabel = waiverTotal > 0 ? 'Paid so far (incl. waiver)' : 'Paid so far';
                    return `
                    <div style="display:flex;justify-content:space-between;font-size:13px;padding:4px 0;"><span style="color:var(--text-muted);">Total fee required</span><b>${fmt(fee)}</b></div>
                    <div style="display:flex;justify-content:space-between;font-size:13px;padding:4px 0;"><span style="color:var(--text-muted);">${paidLabel}</span><b style="color:var(--success);">${fmt(paid)}</b></div>
                    <div style="display:flex;justify-content:space-between;font-size:13px;padding:4px 0;"><span style="color:var(--text-muted);">Total program balance</span><b style="color:${progBal > 0 ? 'var(--danger)' : 'var(--success)'};">${fmt(progBal)}</b></div>
                    ${weekRow}
                    ${waiverLine}
                    ${status}`;
                })()}
                ${isAlumni ? `<div style="font-size:11px;color:var(--text-muted);margin-top:10px;text-align:center;">Audit is free. Certificate and assessment fees are shown on each course.</div>` : (window._hubMpesaOn ? `<button class="btn btn-success btn-sm" style="width:100%;margin-top:10px;" onclick="showMpesaPayModal('${me.id}')">💰 Pay Fees via M-Pesa</button>` : `<div style="font-size:11px;color:var(--text-muted);margin-top:10px;text-align:center;">Online payments coming soon — contact the finance office.</div>`)}
            </div>
        </div>
    `;
}
let _hubMpesaOnCache = null;
let _hubMpesaOnAt = 0;
let _hubMpesaPromise = null;
let _hubNotesPreselect = null;
async function hubMpesaEnabled() {
    if (_hubMpesaOnCache !== null && Date.now() - _hubMpesaOnAt < 60000) return _hubMpesaOnCache;
    if (_hubMpesaPromise) return _hubMpesaPromise;
    const p = (async () => {
        try {
            const r = await dbGet('settings', 'mpesa');
            const v = r ? (r.value || r) : null;
            _hubMpesaOnCache = !!(v && v.payButtonEnabled);
        } catch { _hubMpesaOnCache = false; }
        _hubMpesaOnAt = Date.now();
        return _hubMpesaOnCache;
    })();
    _hubMpesaPromise = p;
    try { return await p; }
    finally { if (_hubMpesaPromise === p) _hubMpesaPromise = null; }
}
function hubWaivedTotal(sid, data) {
    try { return ((data && data.waivers) || []).filter(w => String(w.studentId) === String(sid)).reduce((s, w) => s + (Number(w.amount) || 0), 0); }
    catch { return 0; }
}
function hubFeeBalance(me, totalPaid) {
    try {
        const fee = (typeof getCachedStudentFee === 'function') ? getCachedStudentFee(me) : (me.feeAmount || 0);
        const waived = hubWaivedTotal(me && me.id, studentHubCache || {});
        return Math.max(0, (fee || 0) - (totalPaid || 0) - waived);
    } catch { return 0; }
}
function normalizeMpesaPhone(input) {
    let digits = String(input || '').replace(/[^0-9]/g, '');
    if (/^0/.test(digits)) digits = '254' + digits.substring(1);
    if (!/^254[17]\d{8}$/.test(digits)) return null;
    return digits;
}
async function showMpesaPayModal(studentId) {
    const data = studentHubCache || await loadStudentHubData();
    const me = _hubGetMe();
    const sid = studentId || (me && me.id) || '';
    const stu = (data.students || []).find(s => s.id === sid) || me || {};
    const _isTuit3 = (typeof isTuitionPayment === 'function') ? isTuitionPayment : (() => true);
    const _allMine = (data.payments || []).filter(p => p.studentId === sid);
    const myPayments = _allMine.filter(_isTuit3);
    const totalPaid = myPayments.reduce((s, p) => s + (p.amount || 0), 0) + hubWaivedTotal(sid, data);
    const balance = hubFeeBalance(stu, myPayments.reduce((s, p) => s + (p.amount || 0), 0));
    let totalFee = 0;
    try { totalFee = (typeof getCachedStudentFee === 'function') ? (getCachedStudentFee(stu) || 0) : (stu.feeAmount || 0); } catch { totalFee = stu.feeAmount || 0; }
    const maxPay = totalFee > 0 ? Math.max(0, totalFee - totalPaid) : 500000;
    try { if (typeof loadFeeRules === 'function') await loadFeeRules(); } catch {}
    const gFee = (typeof getGraduationFee === 'function') ? (getGraduationFee(stu) || 0) : 0;
    const gPaid = (typeof gradPaid === 'function') ? gradPaid(_allMine, sid) : 0;
    const gBal = Math.max(0, gFee - gPaid);
    const showGrad = (gFee > 0 || gPaid > 0);
    const fmt = (typeof formatCurrency === 'function') ? formatCurrency : ((v) => v);
    const content = `
        ${showGrad ? `<div class="form-group"><label>Account</label><select id="mpesa-account" onchange="updateMpesaAccount()" style="width:100%;"><option value="tuition">Tuition Fees${balance > 0 ? ' (bal ' + fmt(balance) + ')' : ' (cleared)'}</option><option value="graduation">🎓 Graduation Fee${gBal > 0 ? ' (bal ' + fmt(gBal) + ')' : ' (cleared)'}</option></select></div>` : ''}
        <div class="form-group"><label>Amount (KES)${balance > 0 ? ' <span style="font-size:11px;color:var(--text-muted);">Balance: ' + fmt(balance) + '</span>' : ''}${totalFee > 0 ? ' <span style="font-size:11px;color:var(--text-muted);">· you can pay up to ' + fmt(maxPay) + ' (total fee ' + fmt(totalFee) + ')</span>' : ''}</label><input type="number" id="mpesa-amount" min="1" max="${Math.max(1, Math.round(maxPay))}" value="${balance > 0 ? Math.min(balance, maxPay) : ''}" placeholder="e.g. 1000" style="width:100%;"></div>
        <input type="hidden" id="mpesa-max" value="${Math.round(maxPay)}">
        <input type="hidden" id="mpesa-balance" value="${balance > 0 ? balance : 0}">
        <input type="hidden" id="mpesa-tbal" value="${balance > 0 ? balance : 0}">
        <input type="hidden" id="mpesa-tmax" value="${Math.round(maxPay)}">
        <input type="hidden" id="mpesa-gbal" value="${gBal}">
        <input type="hidden" id="mpesa-gmax" value="${Math.round(gBal)}">
        <div class="form-group"><label>M-Pesa Number to Prompt</label><input type="tel" id="mpesa-phone" value="${esc(stu.phone || '')}" placeholder="0712 345 678" style="width:100%;"><div style="font-size:11px;color:var(--text-muted);margin-top:4px;">Enter the M-Pesa number to prompt — can differ from your registered number.</div></div>
        <div id="mpesa-status" style="font-size:12px;margin-top:4px;"></div>`;
    showModal('💰 Pay Fees via M-Pesa', content, `<button class="btn btn-success" onclick="submitMpesaStk('${sid}')">Send Prompt</button>`);
    setTimeout(() => { try { document.getElementById('mpesa-amount')?.focus(); } catch {} }, 100);
}
function updateMpesaAccount() {
    try {
        const modalRoot = document.getElementById('modal-content') || document;
        const acc = (modalRoot.querySelector('#mpesa-account') || {}).value || 'tuition';
        const pre = acc === 'graduation' ? 'g' : 't';
        const bal = parseFloat(((modalRoot.querySelector('#mpesa-' + pre + 'bal') || {}).value) || '0');
        const max = parseFloat(((modalRoot.querySelector('#mpesa-' + pre + 'max') || {}).value) || '0');
        const balEl = modalRoot.querySelector('#mpesa-balance') || document.getElementById('mpesa-balance');
        const maxEl = modalRoot.querySelector('#mpesa-max') || document.getElementById('mpesa-max');
        const amtEl = modalRoot.querySelector('#mpesa-amount') || document.getElementById('mpesa-amount');
        if (balEl) balEl.value = bal;
        if (maxEl) maxEl.value = max;
        if (amtEl) { amtEl.value = bal > 0 ? Math.min(bal, max) : ''; amtEl.max = Math.max(1, Math.round(max)); }
    } catch {}
}
async function submitMpesaStk(studentId) {
    const modalRoot = document.getElementById('modal-content') || document;
    const amtEl = modalRoot.querySelector('#mpesa-amount') || document.getElementById('mpesa-amount');
    const balEl = modalRoot.querySelector('#mpesa-balance') || document.getElementById('mpesa-balance');
    let amount = parseFloat(String(amtEl?.value ?? '').replace(/[^0-9.]/g, ''));
    const balanceFallback = parseFloat(balEl?.value || '0');
    if ((!amount || amount < 1) && balanceFallback > 0) amount = balanceFallback;
    const maxEl = modalRoot.querySelector('#mpesa-max') || document.getElementById('mpesa-max');
    const maxPay = parseFloat(maxEl?.value || '0');
    if (maxPay > 0 && amount > maxPay) { if (status) { status.textContent = 'That exceeds your remaining program balance (' + maxPay + '). Lower the amount.'; status.style.color = 'var(--danger)'; } return; }
    const phoneRaw = (modalRoot.querySelector('#mpesa-phone') || document.getElementById('mpesa-phone'))?.value || '';
    const status = modalRoot.querySelector('#mpesa-status') || document.getElementById('mpesa-status');
    const phone = normalizeMpesaPhone(phoneRaw);
    if (!amount || amount < 1) { if (status) { status.textContent = 'Enter an amount of at least KES 1.'; status.style.color = 'var(--danger)'; } return; }
    if (!phone) { if (status) { status.textContent = 'Enter a valid Safaricom number (e.g. 0712 345 678).'; status.style.color = 'var(--danger)'; } return; }
    if (status) { status.textContent = 'Sending M-Pesa prompt to ' + phone + '...'; status.style.color = 'var(--accent)'; }
    try {
        const accEl = modalRoot.querySelector('#mpesa-account') || document.getElementById('mpesa-account');
        const account = (accEl && accEl.value === 'graduation') ? 'graduation' : 'tuition';
        const res = await fetch('/api/mpesa/stkpush', { method: 'POST', headers: getAuthHeaders(), body: JSON.stringify({ studentId, amount: Math.round(amount), phone, reference: studentId, description: account === 'graduation' ? 'Graduation Fee' : 'Fee Payment', account }) });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'STK push failed');
        if (!data.CheckoutRequestID) throw new Error(data.ResponseDescription || data.errorMessage || 'STK push rejected');
        if (status) { status.textContent = 'Prompt sent! Enter M-Pesa PIN on ' + phone + ' to complete...'; status.style.color = 'var(--warning)'; }
        const checkoutId = data.CheckoutRequestID;
        for (let i = 0; i < 12; i++) {
            await new Promise(r => setTimeout(r, 5000));
            try {
                const q = await fetch('/api/mpesa/query', { method: 'POST', headers: getAuthHeaders(), body: JSON.stringify({ checkoutRequestId: checkoutId }) });
                const qr = await q.json();
                if (qr && (qr.ResultCode === 0 || qr.ResultCode === '0')) {
                    if (status) { status.textContent = '✅ Payment confirmed! Receipt on its way.'; status.style.color = 'var(--success)'; }
                    showToast('✅ M-Pesa payment confirmed!');
                    invalidateStudentHubCache();
                    setTimeout(() => { closeModal(); renderStudentHub(); }, 1500);
                    return;
                }
                if (qr && qr.ResultCode !== undefined && String(qr.ResultCode) !== '1032' && String(qr.ResultCode) !== '1037') {
                    throw new Error(qr.ResultDesc || 'Payment not completed');
                }
            } catch (qe) {
                if (qe && /not completed|cancelled|failed/i.test(qe.message || '')) throw qe;
            }
        }
        if (status) { status.textContent = 'Still processing — your balance will update automatically once confirmed.'; status.style.color = 'var(--text-muted)'; }
    } catch (e) {
        if (status) { status.textContent = e.message; status.style.color = 'var(--danger)'; }
    }
}

// Course coverage for the signed-in student. Mirrors the admin Coverage tab:
// manual override from courseCompletions first, then the automatic rules
// (all lessons done, passing grade, passed submission).
function _hubStudentIds(me) {
    return [me && me.id, me && me.studentId, me && me.admissionNumber, me && me.username]
        .filter(v => v !== undefined && v !== null && String(v).trim() !== '')
        .map(String);
}
function _hubCoveredIds(me, data) {
    const out = new Set();
    if (!me || !data) return out;
    const ids = _hubStudentIds(me);
    if (!ids.length) return out;
    (data.courseCompletions || []).forEach(c => {
        if (!c || c.covered === false) return;
        if (ids.includes(String(c.studentId)) && c.courseId != null) out.add(String(c.courseId));
    });
    (data.courses || []).forEach(c => {
        if (!c || c.id == null) return;
        for (const sid of ids) {
            try { if (typeof isCourseCovered === 'function' && isCourseCovered(sid, c.id, data)) { out.add(String(c.id)); return; } }
            catch (e) {}
        }
    });
    return out;
}
// Called when an admin marks a course covered from the Coverage tab.
function refreshHubCoverage() {
    if (typeof invalidateStudentHubCache !== 'function') return;
    invalidateStudentHubCache();
    try { delete _hubRenderedTabs.courses; } catch (e) {}
    try {
        const el = document.getElementById('hub-tab-courses');
        if (el && el.style.display !== 'none') switchHubTab('courses');
    } catch (e) {}
}
window.refreshHubCoverage = refreshHubCoverage;

function renderHubCourses(me, myCourses, availableCourses, data, lockedIds) {
    const locked = lockedIds instanceof Set ? lockedIds : new Set(lockedIds || []);
    const coveredIds = _hubCoveredIds(me, data);
    const isAlumni = _hubIsAlumni(me);
    const grantFor = cid => _hubGrantForCourse(me, data, cid);
    const expiryText = g => {
        if (!g || !g.expiresAt || !_hubAlumniGrantActive(g)) return '';
        try { return `Access until ${formatDate(String(g.expiresAt).slice(0, 10))}`; } catch { return 'Access window active'; }
    };
    const certificateText = access => {
        if (!access.certificate) return 'Continuing-education record available on completion';
        return access.certificateFee > 0
            ? `Course certificate: KES ${access.certificateFee.toLocaleString()} after assessment`
            : 'Course certificate and continuing-education record on completion';
    };
    const totAllowed = (window._hubCourseAccess && window._hubCourseAccess.totAllowed) || new Set();
    return `
        <div style="margin-bottom:24px;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
                <h3 style="color:var(--accent);margin:0;">${isAlumni ? '🎓 My Alumni Courses' : '📚 My Enrolled Courses'} <span style="color:var(--text-muted);font-weight:400;font-size:13px;">(${myCourses.length})</span></h3>
                ${isAlumni ? '<span style="font-size:11px;color:var(--text-muted);">Self-paced · free audit</span>' : ''}
            </div>
            ${myCourses.length ? `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px;">${myCourses.map(c => {
                const isLocked = locked.has(c.id);
                const isCovered = coveredIds.has(String(c.id));
                const coveredCount = myCourses.filter(x => coveredIds.has(String(x.id))).length;
                const reason = (window._hubCourseAccess && window._hubCourseAccess.reasons && window._hubCourseAccess.reasons[c.id]) || 'sequence';
                const reasonTxt = reason === 'manual' ? 'Locked by administrator' : (reason === 'tot' ? 'Locked — available after all courses and graduation' : 'Locked — complete earlier courses first');
                const borderColor = isCovered ? 'var(--success)' : (isLocked ? 'var(--text-muted)' : 'var(--accent)');
                const grant = isAlumni ? grantFor(c.id) : null;
                const access = isAlumni ? _hubAlumniAccess(c) : null;
                const expiry = isAlumni ? expiryText(grant) : '';
                const alumniLine = !isAlumni ? '' : (grant
                    ? (expiry || 'Alumni access active')
                    : 'Original programme course · academic record kept');
                return `
                <div class="card" title="${isCovered ? 'Course covered' : (isLocked ? esc(reasonTxt) : '')}" style="border-left:4px solid ${borderColor};transition:box-shadow 0.2s;${isCovered ? 'background:var(--bg-input);' : ''}" onmouseover="this.style.boxShadow='0 4px 12px rgba(0,0,0,0.08)'" onmouseout="this.style.boxShadow=''">
                    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                        <div style="font-weight:700;font-size:15px;color:var(--text);">${isLocked && !isCovered ? '🔒 ' : ''}${esc(c.code)}</div>
                        ${isCovered ? `<span style="flex-shrink:0;background:var(--success);color:#fff;font-size:10px;font-weight:700;padding:3px 8px;border-radius:10px;letter-spacing:.3px;">✅ COVERED</span>` : (isAlumni ? '<span style="flex-shrink:0;background:#f0f4ff;color:var(--accent);font-size:10px;font-weight:700;padding:3px 8px;border-radius:10px;">ALUMNI</span>' : '')}
                    </div>
                    <div style="color:var(--text);font-size:13px;margin-top:4px;font-weight:500;">${esc(c.name)}</div>
                    ${isCovered ? `<div style="margin-top:8px;font-size:12px;color:var(--success);font-weight:600;">Course covered — ${coveredCount} of ${myCourses.length} completed.</div>` : ''}
                    ${isAlumni ? `<div style="margin-top:8px;font-size:12px;color:var(--accent);font-weight:600;">${esc(alumniLine)}</div>${grant ? `<div style="margin-top:4px;font-size:11px;color:var(--text-muted);line-height:1.45;">${esc(certificateText(access))}</div>` : ''}` : ''}
                    ${isLocked && !isCovered ? `<div style="margin-top:8px;font-size:12px;color:var(--warning);">${esc(reasonTxt)}.</div>` : (c.description ? `<div style="margin-top:8px;font-size:12px;color:var(--text-muted);line-height:1.5;">${esc(c.description.substring(0, 120))}${c.description.length > 120 ? '...' : ''}</div>` : '')}
                    <div style="margin-top:12px;display:flex;gap:6px;flex-wrap:wrap;">
                        ${isLocked && !isCovered ? '' : `<button class="btn btn-outline btn-sm" onclick="_hubNotesPreselect='${c.id}';switchHubTab('notes', document.querySelector('.hub-tab[data-tab=notes]'))">📄 View Notes</button>`}
                        ${!isAlumni || grant ? `<button class="btn btn-outline btn-sm" onclick="hubDropCourse('${c.id}','${esc(me.name)}')" style="color:var(--danger);border-color:var(--danger);">${isAlumni ? 'Leave' : 'Drop'}</button>` : ''}
                    </div>
                </div>`;
            }).join('')}</div>` : `<div class="card" style="text-align:center;padding:40px;color:var(--text-muted);"><div style="font-size:40px;margin-bottom:8px;">${isAlumni ? '🎓' : '📚'}</div><div>${isAlumni ? 'You have not joined an alumni course yet.' : "You haven't enrolled in any courses yet."}</div><div style="font-size:12px;margin-top:8px;">${isAlumni ? 'Choose from the alumni catalogue below — auditing is free.' : 'Browse available courses below to get started.'}</div></div>`}
        </div>

        <div>
            <h3 style="color:var(--accent);margin-bottom:12px;">${isAlumni ? '🎓 Alumni Course Catalogue' : '➕ Available Courses'} <span style="color:var(--text-muted);font-weight:400;font-size:13px;">(${availableCourses.length})</span></h3>
            ${isAlumni ? '<div style="font-size:12px;color:var(--text-muted);margin:-4px 0 12px;">Open to all alumni · learn at your own pace · certificate and CE record after assessment.</div>' : ''}
            ${availableCourses.length ? `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px;">${availableCourses.map(c => {
                const access = isAlumni ? _hubAlumniAccess(c) : null;
                const grant = isAlumni ? grantFor(c.id) : null;
                const grantStatus = String((grant && grant.status) || '').toLowerCase();
                const invited = grantStatus === 'invited';
                const totLock = _hubIsTotCourse(c) && !totAllowed.has(c.id);
                const expiredInvite = isAlumni && (access && access.mode) === 'invite' && grantStatus === 'active' && !_hubAlumniGrantActive(grant);
                const badge = expiredInvite ? 'INVITATION EXPIRED' : (invited ? 'INVITED' : ((access && access.mode) === 'invite' ? 'INVITATION ONLY' : 'OPEN TO ALUMNI'));
                return `
                <div class="card" style="border-left:4px solid ${invited ? 'var(--success)' : 'var(--accent)'};">
                    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                        <div style="font-weight:700;font-size:15px;">${esc(c.code)}</div>
                        ${isAlumni ? `<span style="flex-shrink:0;background:${expiredInvite ? 'var(--warning)' : (invited ? 'var(--success)' : '#f0f4ff')};color:${expiredInvite ? '#fff' : (invited ? '#fff' : 'var(--accent)')};font-size:10px;font-weight:700;padding:3px 8px;border-radius:10px;">${badge}</span>` : ''}
                    </div>
                    <div style="color:var(--text);font-size:13px;margin-top:4px;font-weight:500;">${esc(c.name)}</div>
                    ${c.description ? `<div style="margin-top:8px;font-size:12px;color:var(--text-muted);line-height:1.5;">${esc(c.description.substring(0, 120))}${c.description.length > 120 ? '...' : ''}</div>` : ''}
                    ${isAlumni ? `<div style="margin-top:8px;font-size:11px;color:var(--text-muted);">${access.accessDays}-day access window · ${esc(certificateText(access))}</div>` : ''}
                    <div style="margin-top:12px;">
                        ${totLock
                            ? `<button class="btn btn-outline btn-sm" disabled style="opacity:.65;cursor:not-allowed;">🔒 Available after graduation</button><div style="font-size:10px;color:var(--text-muted);margin-top:5px;">Unlocks after you finish all programme courses and graduate.</div>`
                            : (expiredInvite
                                ? `<button class="btn btn-outline btn-sm" disabled style="opacity:.65;cursor:not-allowed;">Invitation expired</button><div style="font-size:10px;color:var(--text-muted);margin-top:5px;">Ask the alumni office to invite you again.</div>`
                                : `<button class="btn ${invited ? 'btn-success' : 'btn-primary'} btn-sm" onclick="hubEnrollCourse('${c.id}','${esc(me.name)}')">${invited ? '✅ Accept Invitation' : (isAlumni ? '🎓 Start Free Audit' : '➕ Enroll Now')}</button>`)}
                    </div>
                </div>`;
            }).join('')}</div>` : `<div class="card" style="text-align:center;padding:40px;color:var(--text-muted);">${isAlumni ? 'No alumni courses are open right now. Please check back later.' : 'No more courses available for enrollment.'}</div>`}
        </div>
    `;
}

function _hubFindStudent(students, currentUser, alumniList) {
    if (!students && !alumniList) return null;
    if (!currentUser) return null;
    const uid = String(currentUser.username || '').trim();
    const sid = String(currentUser.studentId || '').trim();
    const cid = String(currentUser.id || '').trim();
    const requestedAlumniId = String(currentUser.alumniId || '').trim();
    const accountIsAlumni = currentUser.accountType === 'alumni' || !!requestedAlumniId;
    const uidDigits = uid.replace(/[^0-9]/g, '').slice(-9);
    const sidDigits = sid.replace(/[^0-9]/g, '').slice(-9);
    const cidDigits = cid.replace(/[^0-9]/g, '').slice(-9);
    const nameLower = String(currentUser.name || '').trim().toLowerCase();
    const ids = [uid, sid, cid].filter(Boolean);
    const idsLower = ids.map(v => v.toLowerCase());
    const check = (s) => {
        if (!s) return false;
        const sId = s.id != null ? String(s.id) : '';
        const sIdLower = sId.toLowerCase();
        const sAdm = s.admissionNumber != null ? String(s.admissionNumber) : '';
        const sAdmLower = sAdm.toLowerCase();
        const sStu = s.studentId != null ? String(s.studentId) : '';
        if (requestedAlumniId && sId === requestedAlumniId) return true;
        if (sId && ids.some(v => sId === v || sIdLower === v.toLowerCase() || sId === 'STU-' + v)) return true;
        if (sAdm && ids.some(v => sAdm === v || sAdmLower === v.toLowerCase())) return true;
        if (sStu && ids.some(v => sStu === v)) return true;
        const sPhone = s.phone != null ? String(s.phone) : '';
        const sPhoneDigits = sPhone.replace(/[^0-9]/g, '').slice(-9);
        if (sPhoneDigits && (sPhoneDigits === uidDigits || sPhoneDigits === sidDigits || sPhoneDigits === cidDigits)) return true;
        if (sPhone && ids.includes(sPhone)) return true;
        const sEmail = s.email != null ? String(s.email).toLowerCase() : '';
        if (sEmail && (idsLower.includes(sEmail) || (s.username && sEmail === String(s.username).toLowerCase()))) return true;
        if (s.username && idsLower.includes(String(s.username).toLowerCase())) return true;
        if (nameLower && s.name && String(s.name).trim().toLowerCase() === nameLower) return true;
        return false;
    };
    const findStudentForAlumni = (alumni) => {
        const linkedId = String((alumni && alumni.studentId) || sid || '');
        if (!linkedId) return null;
        return (students || []).find(s => s && (
            String(s.id) === linkedId ||
            String(s.id) === 'STU-' + linkedId ||
            (alumni && alumni.admissionNumber && String(s.admissionNumber) === String(alumni.admissionNumber)) ||
            (linkedId === sid && check(s))
        )) || null;
    };
    const normalizeAlumni = (alumni, student) => {
        const merged = { ...(student || {}), ...(alumni || {}) };
        merged.id = (student && student.id) || (alumni && (alumni.studentId || alumni.id)) || sid;
        merged.studentId = merged.id;
        merged.accountType = 'alumni';
        merged._isAlumni = true;
        merged._alumniRecord = alumni || null;
        merged._studentRecord = student || null;
        // Older alumni records can carry blank fields that overwrite a complete
        // academic row during the merge. Fill identity fields from whichever
        // side actually has them.
        if (!merged.admissionNumber) merged.admissionNumber = (student && student.admissionNumber) || (alumni && alumni.admissionNumber) || '';
        if (!merged.program) merged.program = (student && student.program) || (alumni && alumni.program) || '';
        if (!merged.studyCenterId) merged.studyCenterId = (student && student.studyCenterId) || (alumni && alumni.studyCenterId) || '';
        if (!merged.regionId) merged.regionId = (student && student.regionId) || (alumni && alumni.regionId) || '';
        if (!merged.country) merged.country = (student && student.country) || (alumni && alumni.country) || '';
        return merged;
    };
    const studentRecord = (students || []).find(check) || null;
    const studentIsArchived = !!(studentRecord && String(studentRecord.status || '').toLowerCase() === 'alumni');

    // An alumni session must resolve the alumni identity first. A still-present
    // students-store row is only academic history and must not switch the hub
    // back to active-student rules.
    if (accountIsAlumni) {
        const alumni = (alumniList || []).find(check) || null;
        if (alumni) return normalizeAlumni(alumni, findStudentForAlumni(alumni) || studentRecord);
        if (studentRecord && (studentIsArchived || (sid && String(studentRecord.id) === sid))) {
            return normalizeAlumni(null, studentRecord);
        }
    }

    if (studentRecord) {
        if (studentIsArchived) {
            const alumni = (alumniList || []).find(a => a && (
                (a.studentId && String(a.studentId) === String(studentRecord.id)) ||
                check(a)
            )) || null;
            return normalizeAlumni(alumni, studentRecord);
        }
        // Ensure reactivated/previously locked accounts are not treated as archived
        return studentRecord;
    }

    // No students-store row: a linked/legacy alumnus is a full lifelong learner.
    const alumni = (alumniList || []).find(check) || null;
    if (alumni) return normalizeAlumni(alumni, findStudentForAlumni(alumni));
    // Targeted fallback: never leave a logged-in student without a profile, so
    // the Hub (and its exams) still render. Use the session identity as the
    // student id; exams that are open-ended are visible to everyone anyway.
    const fallbackId = sid || uid || (currentUser && currentUser.studentId) || (currentUser && currentUser.username) || 'anon';
    if (fallbackId && fallbackId !== 'anon') {
        return { id: fallbackId, studentId: fallbackId, name: (currentUser && currentUser.name) || fallbackId, status: 'active', studyCenterId: '', program: '', year: 1, admissionNumber: (currentUser && currentUser.studentId) || '', phone: '', email: '', _fallback: true };
    }
    return null;
}
function _hubGetMe() {
    const currentUser = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
    const data = studentHubCache;
    if (!data) return null;
    return _hubFindStudent(data.students || [], currentUser, data.alumni || []);
}

function _hubCachePush(store, record) {
    if (!studentHubCache || !studentHubCache[store]) return;
    const idx = studentHubCache[store].findIndex(r => r.id === record.id);
    if (idx >= 0) studentHubCache[store][idx] = record;
    else studentHubCache[store].push(record);
    // Invalidate the derived/computed cache: the in-memory data changed but
    // studentHubCache.loadedAt did not, so renderStudentHub would otherwise
    // keep reusing a stale myCourses/availableCourses snapshot.
    _hubComputedCache = null;
    _hubComputed = null;
}

function _hubCacheRemove(store, id) {
    if (!studentHubCache || !studentHubCache[store]) return;
    studentHubCache[store] = studentHubCache[store].filter(r => r.id !== id);
    _hubComputedCache = null;
    _hubComputed = null;
}

async function hubEnrollCourse(courseId, studentName) {
    try {
        const data = studentHubCache || await loadStudentHubData();
        const me = _hubGetMe();
        if (!me) return showToast('Student profile not found', { type: 'danger' });

        if (_hubIsAlumni(me)) {
            const course = (data.courses || []).find(c => String(c.id) === String(courseId));
            if (!course) return showToast('Course not found', { type: 'danger' });
            const access = _hubAlumniAccess(course);
            if (!access.enabled) return showToast('This course is not open to alumni', { type: 'danger' });
            const grant = _hubGrantForCourse(me, data, courseId);
            const status = String((grant && grant.status) || '').toLowerCase();
            if (_hubAlumniGrantActive(grant)) return showToast('Already enrolled in this course');
            if ((access && access.mode) === 'invite' && status === 'active') {
                return showToast('Your invitation has expired — ask the alumni office to invite you again', { type: 'danger', duration: 7000 });
            }
            if ((access && access.mode) === 'invite' && status !== 'invited') {
                return showToast('This course is invitation-only', { type: 'danger' });
            }
            const invited = status === 'invited';
            const ok = await showConfirm(
                invited ? 'Accept Alumni Invitation' : 'Join Alumni Course',
                invited
                    ? `Accept your invitation to ${course.name}? Your access will run for ${access.accessDays} days.`
                    : `Start learning ${course.name} as an alumnus? Auditing is free for ${access.accessDays} days.`
            );
            if (!ok) return;
            const now = new Date();
            const nowIso = now.toISOString();
            const currentEnd = grant && grant.expiresAt ? Date.parse(String(grant.expiresAt)) : NaN;
            const expiresAt = Number.isFinite(currentEnd) && currentEnd > now.getTime()
                ? new Date(currentEnd).toISOString()
                : new Date(now.getTime() + access.accessDays * 86400000).toISOString();
            const record = {
                ...(grant || {}),
                // Keep an existing grant id (administrators may have created it
                // with a custom id); the server refuses to move a grant, so a
                // new id would create a duplicate instead of accepting it.
                id: (grant && grant.id) || `AENR-${courseId}-${me.id}`,
                courseId,
                studentId: me.id,
                accountType: 'alumni',
                status: 'active',
                accessDays: access.accessDays,
                invitedAt: (grant && grant.invitedAt) || '',
                invitedBy: (grant && grant.invitedBy) || '',
                acceptedAt: (grant && grant.acceptedAt) || nowIso,
                enrolledAt: (grant && grant.enrolledAt) || nowIso,
                startsAt: nowIso,
                expiresAt,
                country: me.country || (grant && grant.country) || '',
                studyCenterId: me.studyCenterId || (grant && grant.studyCenterId) || '',
                regionId: me.regionId || (grant && grant.regionId) || '',
                updatedAt: nowIso
            };
            await dbPut('alumniEnrollments', record);
            _hubCachePush('alumniEnrollments', record);
            _hubCachePush('enrollments', _hubGrantAsEnrollment(record));
            showToast(invited ? '✅ Invitation accepted — welcome back!' : '✅ Alumni access started — enjoy the course!');
            logAudit(invited ? 'accepted' : 'created', 'alumni-enrollment', { studentId: me.id, courseId });
            renderStudentHub();
            return;
        }

        if (!await showConfirm('Enroll in Course', `Enroll ${studentName} in this course?`)) return;
        const _enrollCourse = (data.courses || []).find(c => String(c.id) === String(courseId));
        if (_enrollCourse && _hubIsTotCourse(_enrollCourse) && !_hubIsGraduated(me, data)) {
            const gate = await hubContentGate();
            const sOv = gate && gate.students ? (gate.students[me.id] || null) : null;
            const lockMap = { ...((sOv && sOv.locks) || {}) };
            ((sOv && sOv.unlocked) || []).forEach(id => { if (!lockMap[id]) lockMap[id] = 'unlocked'; });
            const unlocked = !!(sOv && sOv.exempt) || lockMap[String(courseId)] === 'unlocked' || lockMap[courseId] === 'unlocked';
            if (!unlocked) return showToast('🔒 TOT courses unlock after you finish all programme courses and graduate. Ask an admin/owner for early access.', { type: 'warning', duration: 7000 });
        }
        if ((data.enrollments || []).find(e => e.studentId === me.id && e.courseId === courseId)) return showToast('Already enrolled');
        const record = { id: `ENR-${courseId}-${me.id}`, courseId, studentId: me.id, enrolledAt: new Date().toISOString() };
        await dbPut('enrollments', record);
        _hubCachePush('enrollments', record);
        showToast('✅ Enrolled!');
        logAudit('created', 'enrollment', { studentId: me.id, courseId });
        renderStudentHub();
    } catch (e) {
        console.error('hubEnrollCourse error:', e);
        showToast('Enroll failed: ' + (e.message || 'Server denied'), { type: 'danger', duration: 6000 });
    }
}

async function hubDropCourse(courseId, studentName) {
    try {
        const data = studentHubCache || await loadStudentHubData();
        const me = _hubGetMe();
        if (!me) return showToast('Student profile not found', { type: 'danger' });

        const currentUser = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
        const alumniRecord = me._alumniRecord || {};
        const myIds = new Set([me.id, me.admissionNumber, me.phone, me.email, currentUser.username, currentUser.studentId, currentUser.alumniId, alumniRecord.id, alumniRecord.studentId].filter(Boolean).map(String));
        const courseIdStr = String(courseId);
        if (_hubIsAlumni(me)) {
            const grant = _hubGrantForCourse(me, data, courseId);
            if (grant) {
                const invited = String(grant.status || '').toLowerCase() === 'invited';
                const ok = await showConfirm(
                    invited ? 'Decline Invitation' : 'Leave Alumni Course',
                    invited
                        ? 'Decline this course invitation? You can ask the alumni office to invite you again.'
                        : 'Leave this alumni course? Your learning access will be removed, but your academic history is kept.'
                );
                if (!ok) return;
                await dbDelete('alumniEnrollments', grant.id);
                _hubCacheRemove('alumniEnrollments', grant.id);
                _hubCacheRemove('enrollments', 'ALUMNI-' + String(grant.id));
                try { invalidateStudentHubCache(); } catch (e) {}
                try { localStorage.removeItem(_hubCacheKey()); } catch (e) {}
                studentHubCache = null;
                showToast(invited ? 'Invitation declined' : 'You have left the alumni course');
                logAudit(invited ? 'declined' : 'deleted', 'alumni-enrollment', { studentId: me.id, courseId });
                await renderStudentHub(true);
                return;
            }
            // No alumni grant for this course: allow dropping a regular enrollment if present
            let freshEnrollments = [];
            try { freshEnrollments = await dbGetAll('enrollments') || []; } catch (e) { freshEnrollments = data.enrollments || []; }
            const hasRegular = (freshEnrollments || []).some(e => myIds.has(String(e.studentId)) && String(e.courseId) === courseIdStr);
            if (!hasRegular) {
                return showToast('This course is part of your academic record and cannot be removed here.', { type: 'warning', duration: 6000 });
            }
            // fall through to regular enrollment drop
        }

        if (!await showConfirm('Drop Course', `Drop this course for ${studentName}?`)) return;
        // Resolve course identifiers for flexible matching
        const course = (data.courses || []).find(c => String(c.id) === courseIdStr || String(c.code || '').toUpperCase() === courseIdStr.toUpperCase() || String(c.name || '').toUpperCase() === courseIdStr.toUpperCase());
        const courseIds = new Set([courseIdStr, course && course.id, course && course.code, course && course.name].filter(Boolean).map(v => String(v).trim()));
        const norm = v => String(v == null ? '' : v).trim().toUpperCase().replace(/\s+/g, ' ');
        const myIdNorms = new Set([...myIds].map(norm));
        // Fetch fresh enrollments to find all matching records (avoid stale cache)
        let freshEnrollments = [];
        try { freshEnrollments = await dbGetAll('enrollments') || []; } catch (e) { freshEnrollments = data.enrollments || []; }
        const courseMatch = (e) => {
            const ec = String(e && e.courseId != null ? e.courseId : '').trim();
            if (courseIds.has(ec)) return true;
            const ecNorm = norm(ec);
            for (const id of courseIds) { if (norm(id) === ecNorm) return true; }
            if (course && course.code && norm(e && e.courseCode) === norm(course.code)) return true;
            return false;
        };
        const studentMatch = (e) => {
            const sid = String(e && e.studentId != null ? e.studentId : '').trim();
            if (myIds.has(sid)) return true;
            if (myIdNorms.has(norm(sid))) return true;
            return false;
        };
        let matches = (freshEnrollments || []).filter(e => studentMatch(e) && courseMatch(e));
        // Extra fallback: if this course appears in the student's enrolled list, try to find enrollment by course only among plausible records
        // (kept conservative - only when exactly one student-like match context; not used to avoid deleting others' records)
        let deletedCount = 0;
        if (matches.length) {
            for (const enr of matches) {
                try {
                    const res = await dbDelete('enrollments', enr.id);
                    if (res && res.deleted !== false) deletedCount++;
                    else if (res && res.deleted === false) { /* not found */ }
                    else deletedCount++;
                } catch (e) { console.warn('drop enrollment delete failed', enr && enr.id, e); }
            }
        } else {
            // Try all possible ID formats
            const candidates = [me.id, me.admissionNumber].filter(Boolean).flatMap(id => [`ENR-${courseId}-${id}`, `ENR-${courseIdStr}-${String(id)}`].concat(course && course.code ? [`ENR-${course.code}-${id}`, `ENR-${course.code}-${String(id).replace(/\//g,'-')}`] : []));
            for (const fid of [...new Set(candidates)]) {
                try {
                    const res = await dbDelete('enrollments', fid);
                    if (res && res.deleted) deletedCount++;
                } catch (e) {}
            }
        }
        if (!deletedCount) {
            // Verify whether it's still enrolled (could be from another source)
            try { invalidateStudentHubCache(); } catch (e) {}
            try { localStorage.removeItem(_hubCacheKey()); } catch (e) {}
            studentHubCache = null;
            await renderStudentHub(true);
            showToast('Could not drop this course. It may be locked by your academic record or permissions. Please refresh and try again.', { type: 'warning', duration: 6000 });
            return;
        }
        // Force a fresh data load (bypass cache) so the dropped course
        // actually disappears from "My Courses" and moves to "Available".
        try { invalidateStudentHubCache(); } catch (e) {}
        try { localStorage.removeItem(_hubCacheKey()); } catch (e) {}
        studentHubCache = null;
        showToast('Course dropped');
        logAudit('deleted', 'enrollment', { studentId: me.id, courseId });
        await renderStudentHub(true);
    } catch (e) {
        console.error('hubDropCourse error:', e);
        showToast('Drop failed: ' + (e.message || 'Server denied'), { type: 'danger', duration: 6000 });
    }
}

function _hubExamStatus(exam) {
    const openWindow = exam && (exam.openWindow === true || exam.openWindow === 'true' || exam.openWindow === 1 || exam.openWindow === '1');
    if (openWindow) return { status: 'active', label: 'Open-ended — Take Now', color: 'var(--success)' };
    if (typeof assessmentWindow === 'function') {
        try {
            const w = assessmentWindow(exam);
            if (w && w.openWindow) return { status: 'active', label: 'Open-ended — Take Now', color: 'var(--success)' };
            if (w && w.closed) return { status: 'ended', label: 'Exam ended', color: 'var(--text-muted)' };
            if (w && w.notYetOpen) return { status: 'upcoming', label: 'Opens ' + (w.opensAt || '') + (w.startTime ? ' at ' + w.startTime : ''), color: 'var(--accent)' };
            if (w && !w.closed && !w.notYetOpen) return { status: 'active', label: 'In Progress — Take Now!', color: 'var(--success)' };
        } catch (e) {}
    }
    if (!exam || !exam.date) return { status: 'upcoming', label: 'No date set', color: 'var(--text-muted)' };
    const now = new Date();
    let examStart = null, examEnd = null;
    if (exam.time) {
        const parts = exam.time.replace(/\s/g, '').split('-');
        const [sh, sm] = (parts[0] || '00:00').split(':').map(Number);
        examStart = new Date(exam.date);
        examStart.setHours(sh || 0, sm || 0, 0, 0);
        if (parts[1]) {
            const [eh, em] = parts[1].split(':').map(Number);
            examEnd = new Date(exam.date);
            examEnd.setHours(eh || 23, em || 59, 999);
        } else {
            const dur = (exam.duration || 180) * 60000;
            examEnd = new Date(examStart.getTime() + dur);
        }
    } else {
        const dur = (exam.duration || 180) * 60000;
        examStart = new Date(exam.date);
        examStart.setHours(9, 0, 0, 0);
        examEnd = new Date(examStart.getTime() + dur);
    }
    const msUntil = examStart - now;
    const msAfter = examEnd ? (now - examEnd) : -1;
    if (msAfter > 0) return { status: 'ended', label: 'Exam ended', color: 'var(--text-muted)', examStart, examEnd };
    if (examStart && examEnd && msUntil <= 0 && msAfter <= 0) return { status: 'active', label: 'In Progress — Take Now!', color: 'var(--success)', examStart, examEnd };
    const mins = Math.floor(msUntil / 60000);
    if (mins <= 30) return { status: 'soon', label: `Starts in ${mins} min`, color: 'var(--warning)', examStart, examEnd };
    if (mins <= 1440) return { status: 'today', label: `Starts in ${Math.floor(mins / 60)}h ${mins % 60}m`, color: 'var(--accent)', examStart, examEnd };
    const days = Math.ceil(msUntil / 86400000);
    return { status: 'upcoming', label: `${days} day${days !== 1 ? 's' : ''} away`, color: days <= 7 ? 'var(--danger)' : days <= 30 ? 'var(--warning)' : 'var(--text-muted)', examStart, examEnd };
}

function renderHubExams(me, upcomingRegisteredExams, pastRegisteredExams, upcomingAvailableExams, pastAvailableExams, data) {
    data = data || {};
    me = me || {};
    upcomingRegisteredExams = Array.isArray(upcomingRegisteredExams) ? upcomingRegisteredExams : [];
    pastRegisteredExams = Array.isArray(pastRegisteredExams) ? pastRegisteredExams : [];
    upcomingAvailableExams = Array.isArray(upcomingAvailableExams) ? upcomingAvailableExams : [];
    pastAvailableExams = Array.isArray(pastAvailableExams) ? pastAvailableExams : [];
    let myCourses = (data.courses || []);
    if (typeof sortCoursesByTranscriptOrder === 'function') myCourses = sortCoursesByTranscriptOrder(myCourses);
    const myIds = new Set([me.id, me.admissionNumber, me.phone, me.email].filter(Boolean).map(String));
    const _allIds = typeof _hubLearnerIds === 'function' ? _hubLearnerIds(me) : myIds;
    const examRegIds = new Set((data.examRegistrations || []).filter(r => _allIds.has(String(r.studentId))).map(r => r.examId));
    const mySubmissions = (data.submissions || []).filter(s => myIds.has(String(s.studentId)));
    const myGrades = (data.grades || []).filter(g => myIds.has(String(g.studentId)));
    const myRetakeRequests = (data.retakeRequests || []).filter(r => myIds.has(String(r.studentId)));
    const droppedExamIds = new Set(myRetakeRequests.filter(r => r.status === 'dropped').map(r => String(r.examId)));
    const droppedExams = (data.exams || []).filter(e => droppedExamIds.has(String(e.id))).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const myCourseIds = new Set(myCourses.map(c => String(c.id)));
    const myRegExamIdSet = new Set((data.examRegistrations||[]).filter(function(r){ return myIds.has(String(r.studentId)); }).map(function(r){ return String(r.examId); }));
    const knownExamIdSet = new Set((data.exams||[]).map(function(e){ return String(e.id); }));
    const myExamIds = new Set((data.exams || []).filter(e => myCourseIds.has(String(e.courseId)) && e.published !== false).map(e => String(e.id)));
    const quizToExam = {};
    (data.exams || []).forEach(e => { if (e.linkedQuizId) quizToExam[String(e.linkedQuizId)] = String(e.id); });
    const _looksLikeExamId = function(id){ return /^EXM[-_]/i.test(String(id||'')); };
    const resolveExam = (x) => {
        if (!x) return null;
        var xid = x.examId ? String(x.examId) : '';
        var qid = x.quizId ? String(x.quizId) : '';
        if (xid && (myExamIds.has(xid) || myRegExamIdSet.has(xid) || (!knownExamIdSet.has(xid) && _looksLikeExamId(xid)))) return xid;
        if (qid && (myExamIds.has(qid) || myRegExamIdSet.has(qid))) return qid;
        if (qid && quizToExam[qid] && myExamIds.has(quizToExam[qid])) return quizToExam[qid];
        // Deleted/missing exam record: keep grade/history if it was taken (EXM id or exam registration evidence)
        if (qid && !knownExamIdSet.has(qid) && (_looksLikeExamId(qid) || myRegExamIdSet.has(qid))) return qid;
        if (xid && !knownExamIdSet.has(xid) && myRegExamIdSet.has(xid)) return xid;
        return null;
    };
    const examLinkedSubs = mySubmissions.filter(s => resolveExam(s));
    const examLinkedGrades = myGrades.filter(g => resolveExam(g));
    const approvedSuppIds = new Set(myRetakeRequests.filter(r => r.status === 'approved' && r.supplementaryExamId).map(r => r.supplementaryExamId));
    // Supplementary exams must remain visible to the targeted student. Only the
    // original exam that an approved supplementary replaces is hidden from the
    // "Upcoming Registered" list (its retake is settled).
    const approvedOrigExamIds = new Set(myRetakeRequests.filter(r => r.status === 'approved' && r.supplementaryExamId).map(r => r.examId));
    const displayUpcomingReg = upcomingRegisteredExams.filter(e => !approvedOrigExamIds.has(e.id));
    const pendingReqExamIds = new Set(myRetakeRequests.filter(r => r.status === 'pending').map(r => r.examId));
    const allRegistered = [...upcomingRegisteredExams, ...pastRegisteredExams];
    const passedCount = allRegistered.filter(e => { const s = mySubmissions.find(x => x.quizId === e.id || (e.linkedQuizId && x.quizId === e.linkedQuizId)); return s && s.status === 'pass'; }).length;
    const scoredSubs = allRegistered.map(e => mySubmissions.find(x => x.quizId === e.id || (e.linkedQuizId && x.quizId === e.linkedQuizId))).filter(Boolean);
    // Evidence beyond registrations: exam-linked submissions/grades (direct
    // gradebook entries, or exams taken through a linked quiz) count too, so
    // admin-visible scores always surface here. One value per exam assessment
    // (a grade never double-counts its own submission).
    const scoreKey = (x) => {
        const eid = resolveExam(x);
        if (!eid) return null;
        const ex = (data.exams || []).find(e => String(e.id) === eid);
        return eid + '|' + String(x.quizId || (ex && ex.linkedQuizId) || x.examId || '');
    };
    const seenKeys = new Set();
    scoredSubs.forEach(s => { const k = scoreKey(s); if (k) seenKeys.add(k); });
    let extraPass = 0;
    const considerExtra = (x, isGrade) => {
        const k = scoreKey(x);
        if (!k || seenKeys.has(k)) return;
        seenKeys.add(k);
        if (isGrade) {
            scoredSubs.push({ score: (typeof x.score === 'number' ? x.score : 0) });
            if (x.status === 'pass' || (typeof x.score === 'number' && x.score >= 50)) extraPass++;
        } else {
            scoredSubs.push(x);
            if (x.status === 'pass') extraPass++;
        }
    };
    examLinkedSubs.forEach(s => considerExtra(s, false));
    examLinkedGrades.forEach(g => considerExtra(g, true));
    const passedTotal = passedCount + extraPass;
    const avgScore = scoredSubs.length ? Math.round(scoredSubs.reduce((s, x) => s + (x.score || 0), 0) / scoredSubs.length) : 0;
    const activeFilter = window._hubExamFilter || 'all';

    function filterExams(exams) {
        if (activeFilter === 'all') return exams;
        return exams.filter(e => e.type === activeFilter);
    }

    function groupByCourse(exams) {
        const m = {};
        exams.forEach(e => { const c = e.courseId || '_'; if (!m[c]) m[c] = []; m[c].push(e); });
        return m;
    }

    function examCard(e, isRegistered, extra) {
        const course = myCourses.find(c => c.id === e.courseId);
        const exam = _hubExamStatus(e);
        const mySub = isRegistered ? mySubmissions.find(s => s.quizId === e.id || (e.linkedQuizId && s.quizId === e.linkedQuizId)) : null;
        const passed = mySub && mySub.status === 'pass';
        const typeIcon = e.type === 'final' ? '📄' : e.type === 'supplementary' ? '🔄' : '📝';
        const typeLabel = e.type === 'final' ? 'Final' : e.type === 'supplementary' ? 'Supplementary' : 'Midterm';
        const pendingRequest = myRetakeRequests.find(r => r.examId === e.id && r.status === 'pending');
        const approvedRequest = myRetakeRequests.find(r => r.examId === e.id && r.status === 'approved');
        const rejectedRequest = myRetakeRequests.find(r => r.examId === e.id && r.status === 'rejected');
        const suppExamId = approvedRequest?.supplementaryExamId;
        const hasActiveSupp = suppExamId && !passed;
        const canRequestRetake = exam.status === 'ended' && (!mySub || (mySub && !passed));
        const typeColors = { midterm: '#3b82f6', final: '#8b5cf6', supplementary: '#f59e0b' };
        const typeBg = typeColors[e.type] || '#64748b';
        let actionBtn = '';
        let scorePill = '';
        let dropBtn = '';

        if (hasActiveSupp) {
            const suppExam = (data.exams || []).find(ex => ex.id === suppExamId);
            const suppDate = suppExam ? formatDate(suppExam.date) + ' ' + esc(suppExam.time || '') : '';
            const suppInfo = suppDate ? `<div style="font-size:10px;color:var(--text-muted);margin-top:3px;">📅 ${suppDate}</div>` : '';
            actionBtn = `<button class="btn btn-success btn-sm" onclick="startExam('${suppExamId}')" style="font-size:12px;padding:7px 14px;font-weight:600;">🔄 Take Supplementary</button>${suppInfo}`;
        } else if (pendingRequest) {
            actionBtn = `<span class="badge badge-warning" style="font-size:10px;padding:4px 8px;">⏳ Request Pending</span>`;
        } else if (rejectedRequest) {
            actionBtn = `<span class="badge badge-danger" style="font-size:10px;padding:4px 8px;">❌ Re-take Rejected${rejectedRequest.adminNote ? ': ' + esc(rejectedRequest.adminNote) : ''}</span>`;
        } else if (isRegistered && canRequestRetake) {
            actionBtn = `<button class="btn btn-outline btn-sm" onclick="hubRequestRetake('${e.id}')" style="font-size:11px;border-color:var(--warning);color:var(--warning);padding:5px 10px;">📋 Request Re-take</button>`;
        } else if (isRegistered && mySub) {
            const passedIcon = passed ? '✅' : '❌';
            actionBtn = `<span class="badge badge-${passed ? 'success' : 'danger'}" style="font-size:11px;padding:5px 10px;">${passedIcon} ${passed ? 'Passed' : 'Failed'} — ${mySub.score || 0}%</span>`;
            scorePill = `<div style="margin-top:5px;"><span style="display:inline-flex;align-items:center;gap:4px;font-size:11px;"><span style="display:inline-block;width:50px;height:5px;background:var(--bg-input);border-radius:3px;overflow:hidden;"><span style="display:block;height:100%;width:${Math.min(mySub.score || 0, 100)}%;background:${passed ? 'var(--success)' : 'var(--danger)'};border-radius:3px;"></span></span><span style="font-weight:600;color:${passed ? 'var(--success)' : 'var(--danger)'};">${mySub.score || 0}%</span></span></div>`;
        } else if (isRegistered && (e._deletedPlaceholder || e.published === false)) {
            actionBtn = `<span style="font-size:11px;color:var(--text-muted);">${e._deletedPlaceholder ? 'Exam record unavailable' : 'Exam unavailable'}</span>`;
        } else if (isRegistered) {
            const _w = (typeof assessmentWindow === 'function' ? assessmentWindow(e) : { notYetOpen: false, opensAt: '' });
            actionBtn = _w.notYetOpen
                ? `<span class="badge badge-info" style="font-size:10px;padding:4px 8px;">🔒 Opens ${esc(_w.opensAt)}${_w.startTime ? ' at ' + esc(_w.startTime) : ''}</span>`
                : `<button class="btn btn-primary btn-sm" onclick="startExam('${e.id}')" style="font-size:11px;padding:6px 14px;">${typeIcon} Take Exam</button>`;
        } else if (!isRegistered && e.date < (extra?.today || new Date().toISOString().split('T')[0]) && !pendingReqExamIds.has(e.id) && !e._deletedPlaceholder && e.published !== false) {
            actionBtn = `<div style="display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end;"><button class="btn btn-primary btn-sm" onclick="hubRegisterExam('${e.id}','${esc(me.name)}')" style="font-size:11px;padding:6px 14px;">Register</button><button class="btn btn-outline btn-sm" onclick="hubRequestMissedExam('${e.id}')" style="font-size:11px;border-color:var(--warning);color:var(--warning);padding:5px 10px;">📋 Request Exam</button><button class="btn btn-outline btn-sm" onclick="hubDropMissedExam('${e.id}','${esc(me.name)}')" style="font-size:11px;border-color:var(--danger);color:var(--danger);padding:5px 10px;">🗑️ Drop</button></div>`;
        } else if (!isRegistered) {
            actionBtn = (e._deletedPlaceholder || e.published === false)
                ? `<span style="font-size:11px;color:var(--text-muted);">Exam unavailable</span>`
                : (e._hubDripLocked
                    ? `<div style="text-align:right;"><span class="badge badge-warning" style="font-size:11px;padding:5px 10px;">🔒 Complete lessons to register</span></div>`
                    : `<button class="btn btn-primary btn-sm" onclick="hubRegisterExam('${e.id}','${esc(me.name)}')" style="font-size:11px;padding:6px 14px;">Register</button>`);
        }

        if (isRegistered && !mySub && !hasActiveSupp && !e._deletedPlaceholder && e.published !== false) {
            dropBtn = `<button class="btn btn-outline btn-sm" onclick="hubDropExam('${e.id}','${esc(me.name)}')" style="color:var(--danger);border-color:var(--danger);font-size:10px;padding:4px 8px;">Drop</button>`;
        }

        return `<div style="display:flex;justify-content:space-between;align-items:start;gap:10px;padding:10px 0;border-bottom:1px solid var(--border);">
            <div style="flex:1;min-width:0;">
                <div style="display:flex;align-items:center;gap:6px;margin-bottom:3px;flex-wrap:wrap;">
                    <span style="background:${typeBg};color:#fff;font-size:9px;padding:2px 8px;border-radius:10px;font-weight:600;white-space:nowrap;">${typeIcon} ${typeLabel}</span>
                    <span style="font-weight:600;font-size:14px;color:var(--text);">${esc(e.title || course?.code || 'Exam')}</span>
                    ${e._deletedPlaceholder ? '<span class="badge badge-secondary" style="font-size:9px;">Record unavailable</span>' : (e.published === false ? '<span class="badge badge-secondary" style="font-size:9px;">Unpublished</span>' : '')}
                </div>
                ${course ? `<div style="font-size:12px;color:var(--text-muted);margin-bottom:4px;">${esc(course.name)}</div>` : ''}
                <div style="display:flex;gap:8px;font-size:11px;color:var(--text-muted);flex-wrap:wrap;">
                    <span>📅 ${formatDate(e.date)}</span>
                    <span>🕐 ${esc(e.time || 'TBA')}</span>
                    <span>📍 ${esc(e.venue || 'TBA')}</span>
                    ${e.duration ? `<span>⏱ ${e.duration} min</span>` : ''}
                </div>
                <div style="margin-top:4px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span style="font-size:11px;color:${exam.color};font-weight:500;">${exam.label}</span>
                    ${scorePill}
                </div>
            </div>
            <div style="text-align:right;display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex-shrink:0;">
                ${actionBtn}
                ${dropBtn}
            </div>
        </div>`;
    }

    function renderCategory(title, icon, exams, isRegistered, extra) {
        const filtered = filterExams(exams);
        if (!filtered.length) return '';
        const grouped = groupByCourse(filtered);
        let html = '';
        myCourses.filter(c => grouped[c.id]).forEach(course => {
            const cExams = grouped[course.id];
            html += `<div style="margin-bottom:10px;border:1px solid var(--border);border-radius:10px;overflow:hidden;">
                <div style="background:linear-gradient(135deg,var(--accent),#1a3a6b);color:#fff;padding:9px 14px;display:flex;justify-content:space-between;align-items:center;">
                    <div><span style="font-weight:700;font-size:13px;">${esc(course.code || course.name)}</span>${course.name && course.code ? ` <span style="font-size:11px;opacity:0.85;">${esc(course.name)}</span>` : ''}</div>
                    <span style="font-size:10px;background:rgba(255,255,255,0.2);padding:2px 10px;border-radius:10px;">${cExams.length} exam${cExams.length !== 1 ? 's' : ''}</span>
                </div>
                <div style="padding:0 12px;">${cExams.map(e => examCard(e, isRegistered, extra)).join('')}</div>
            </div>`;
        });
        const uncat = Object.keys(grouped).filter(cid => !myCourses.find(c => c.id === cid));
        uncat.forEach(cid => {
            html += `<div style="margin-bottom:10px;border:1px solid var(--border);border-radius:10px;overflow:hidden;">
                <div style="background:linear-gradient(135deg,var(--accent),#1a3a6b);color:#fff;padding:9px 14px;font-size:13px;font-weight:600;">${esc(cid)}</div>
                <div style="padding:0 12px;">${grouped[cid].map(e => examCard(e, isRegistered, extra)).join('')}</div>
            </div>`;
        });
        if (!html) return '';
        return `<div style="margin-bottom:24px;">
            <h3 style="color:var(--accent);margin-bottom:12px;display:flex;align-items:center;gap:8px;">${icon} <span>${title}</span> <span style="color:var(--text-muted);font-weight:400;font-size:13px;">(${filtered.length})</span></h3>
            ${extra?.showHint ? `<div style="font-size:11px;color:var(--text-muted);margin-bottom:8px;">${extra.hint}</div>` : ''}
            ${html}
        </div>`;
    }

    return `
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin-bottom:18px;">
            <div class="card" style="text-align:center;padding:10px;border-top:3px solid var(--accent);cursor:pointer;" onclick="window._hubExamFilter='all';_hubRenderedTabs.exams=false;switchHubTab('exams')">
                <div style="font-size:20px;font-weight:800;color:var(--accent);">${allRegistered.length}</div>
                <div style="font-size:10px;color:var(--text-muted);margin-top:2px;">Registered</div>
            </div>
            <div class="card" style="text-align:center;padding:10px;border-top:3px solid var(--success);">
                <div style="font-size:20px;font-weight:800;color:var(--success);">${passedTotal}</div>
                <div style="font-size:10px;color:var(--text-muted);margin-top:2px;">Passed</div>
            </div>
            <div class="card" style="text-align:center;padding:10px;border-top:3px solid var(--info);">
                <div style="font-size:20px;font-weight:800;color:var(--info);">${avgScore}%</div>
                <div style="font-size:10px;color:var(--text-muted);margin-top:2px;">Average</div>
            </div>
            <div class="card" style="text-align:center;padding:10px;border-top:3px solid var(--warning);cursor:pointer;" onclick="document.getElementById('hub-retake-section')?.scrollIntoView({behavior:'smooth'})">
                <div style="font-size:20px;font-weight:800;color:var(--warning);">${myRetakeRequests.length}</div>
                <div style="font-size:10px;color:var(--text-muted);margin-top:2px;">Retakes</div>
            </div>
        </div>

        <div style="display:flex;gap:6px;margin-bottom:16px;flex-wrap:wrap;">
            <button class="btn btn-sm ${activeFilter === 'all' ? 'btn-primary' : 'btn-outline'}" onclick="window._hubExamFilter='all';_hubRenderedTabs.exams=false;switchHubTab('exams')" style="font-size:11px;padding:5px 12px;">All</button>
            <button class="btn btn-sm ${activeFilter === 'midterm' ? 'btn-primary' : 'btn-outline'}" onclick="window._hubExamFilter='midterm';_hubRenderedTabs.exams=false;switchHubTab('exams')" style="font-size:11px;padding:5px 12px;">📝 Midterms</button>
            <button class="btn btn-sm ${activeFilter === 'final' ? 'btn-primary' : 'btn-outline'}" onclick="window._hubExamFilter='final';_hubRenderedTabs.exams=false;switchHubTab('exams')" style="font-size:11px;padding:5px 12px;">📄 Finals</button>
            <button class="btn btn-sm ${activeFilter === 'supplementary' ? 'btn-primary' : 'btn-outline'}" onclick="window._hubExamFilter='supplementary';_hubRenderedTabs.exams=false;switchHubTab('exams')" style="font-size:11px;padding:5px 12px;">🔄 Supplementary</button>
        </div>

        ${renderCategory('Upcoming Registered', '📝', displayUpcomingReg, true)}
        ${renderCategory('Past Registered', '📋', pastRegisteredExams, true)}
        ${renderCategory('Available for Registration', '➕', upcomingAvailableExams, false)}
        ${renderCategory('Missed Exams', '⚠️', pastAvailableExams, false, { today: new Date().toISOString().split('T')[0], showHint: true, hint: 'Missed an exam or registered late? Click "Request Exam" to ask for a supplementary session.' })}
        ${(() => { const still = droppedExams.filter(e => !examLinkedSubs.some(x => String(resolveExam(x)) === String(e.id)) && !examRegIds.has(String(e.id))); return still.length ? renderCategory('Dropped Exams', '🗑️', still, false, { today: new Date().toISOString().split('T')[0], showHint: true, hint: 'These exams were hidden from your missed list. Use Register or Request Exam here to re-activate them later.' }) : ''; })()}

        ${renderHubRetakeRequests(myRetakeRequests).replace('<div style="margin-top:24px;">', '<div id="hub-retake-section" style="margin-top:24px;">')}
    `;
}

async function hubRegisterExam(examId, studentName) {
    try {
        if (!await showConfirm('Register for Exam', `Register ${studentName} for this exam?`)) return;
        const data = await loadStudentHubData();
        const me = _hubGetMe();
        if (!me) { console.warn('hubRegisterExam: _hubGetMe returned null'); return showToast('Could not identify your profile', { type: 'danger' }); }
        if ((data.examRegistrations || []).find(r => r.studentId === me.id && r.examId === examId)) return showToast('Already registered');
        const exam = (data.exams || []).find(e => String(e.id) === String(examId));
        // Course-sequence gate (outer): previous course completion or admin/owner override required. Drip-per-lesson still applies within.
        if (exam && exam.courseId && exam.ungated !== true) {
            try { const access = await hubCourseAccess(me, data); if (access && access.locked && access.locked.has(String(exam.courseId))) { const reason = access.reasons && access.reasons[String(exam.courseId)]; return showToast(reason==='manual' ? '🔒 This course is locked by an administrator.' : '🔒 Complete the previous course(s) first to register for this exam. Ask an admin/owner for a course override if needed.', { type:'warning', duration:6000 }); } } catch(e){}
        }
        // Drip: exam opens only when every drip lesson in its course is complete.
        try {
            if (exam && typeof dripExamOpen === 'function') {
                await loadDripMaps(me.id);
                const gate = await dripExamOpen(me.id, exam);
                if (!gate.open) return showToast(`🔗 Exam locked — complete ${gate.remaining} more lesson${gate.remaining !== 1 ? 's' : ''} first${gate.next ? ` (next: ${gate.next.title})` : ''}.`, { type: 'warning', duration: 5000 });
            }
        } catch {}
        const allSeats = (data.seating || []).filter(s => s.examId === examId);
        const maxSeat = allSeats.reduce((m, s) => Math.max(m, s.seatNumber || 0), 0);
        const regRecord = { id: `EXREG-${examId}-${me.id}`, examId, studentId: me.id, registeredAt: new Date().toISOString() };
        const seatRecord = { id: `SEAT-${examId}-${me.id}`, examId, studentId: me.id, seatNumber: maxSeat + 1, createdAt: new Date().toISOString() };
        await Promise.all([dbPut('examRegistrations', regRecord), dbPut('seating', seatRecord)]);
        _hubCachePush('examRegistrations', regRecord);
        _hubCachePush('seating', seatRecord);
        showToast('✅ Registered!');
        logAudit('created', 'examRegistration', { studentId: me.id, examId });
        renderStudentHub();
    } catch (e) {
        console.error('hubRegisterExam error:', e);
        showToast('Error: ' + e.message, { type: 'danger', duration: 6000 });
    }
}

async function hubDropExam(examId, studentName) {
    try {
        if (!await showConfirm('Drop Exam', `Drop this exam for ${studentName}?`)) return;
        const data = await loadStudentHubData();
        const me = _hubGetMe();
        if (!me) { console.warn('hubDropExam: _hubGetMe returned null'); return showToast('Could not identify your profile', { type: 'danger' }); }
        const reg = (data.examRegistrations || []).find(r => r.studentId === me.id && r.examId === examId);
        if (reg) { await dbDelete('examRegistrations', reg.id); _hubCacheRemove('examRegistrations', reg.id); }
        showToast('Exam dropped');
        logAudit('deleted', 'examRegistration', { studentId: me.id, examId });
        renderStudentHub();
    } catch (e) {
        console.error('hubDropExam error:', e);
        showToast('Error: ' + e.message, { type: 'danger', duration: 6000 });
    }
}

async function hubDropMissedExam(examId, studentName) {
    try {
        if (!await showConfirm('Drop Missed Exam', `Drop this missed exam for ${studentName}? It will be hidden from the missed list but can still be requested later.`)) return;
        const data = await loadStudentHubData();
        const me = _hubGetMe();
        if (!me) return showToast('Could not identify your profile', { type: 'danger' });
        const existingPending = (data.retakeRequests || []).find(r => r.studentId === me.id && r.examId === examId && r.status === 'pending');
        const rec = {
            id: existingPending ? existingPending.id : `RET-${examId}-${me.id}`,
            examId, studentId: me.id,
            reason: existingPending ? (existingPending.reason || '') : '',
            status: 'dropped',
            requestType: 'missed',
            createdAt: existingPending ? existingPending.createdAt : new Date().toISOString(),
            droppedAt: new Date().toISOString()
        };
        await dbPut('retakeRequests', rec);
        _hubCachePush('retakeRequests', rec);
        showToast('Dropped from Missed Exams');
        logAudit('dropped', 'missedExam', { studentId: me.id, examId });
        renderStudentHub();
    } catch (e) {
        console.error('hubDropMissedExam error:', e);
        showToast('Error: ' + e.message, { type: 'danger', duration: 6000 });
    }
}

async function hubRegisterQuiz(quizId) {
    try {
        console.log('hubRegisterQuiz called with:', quizId);
        if (!await showConfirm('Register for Quiz', 'Register for this quiz?')) return;
        const data = await loadStudentHubData();
        const me = _hubGetMe();
        if (!me) { console.warn('_hubGetMe returned null', { students: data?.students?.length, cache: !!studentHubCache }); return showToast('Could not identify your profile', { type: 'danger' }); }
        if ((data.quizRegistrations || []).find(r => r.studentId === me.id && r.quizId === quizId)) return showToast('Already registered');
        // Drip: lesson-linked quiz opens only with its lesson.
        try {
            const quiz = (data.quizzes || []).find(q => String(q.id) === String(quizId));
            if (quiz && quiz.lessonId && !hubLessonVisibleById(quiz.lessonId, data)) return showToast('🔗 This quiz opens with its lesson — complete the previous lesson first.', { type: 'warning', duration: 5000 });
            // In-course drip: the quiz is the LAST step of the lesson.
            if (quiz && quiz.lessonId) {
                const lz = (data.lessons || []).find(l => String(l.id) === String(quiz.lessonId));
                if (lz && !hubLessonMediaDone(lz)) return showToast('🔒 Read the lesson notes and watch the video first — then take this quiz.', { type: 'warning', duration: 6000 });
            }
        } catch {}
        const regRecord = { id: 'QREG-' + Date.now(), quizId, studentId: me.id, seat: '', createdAt: new Date().toISOString() };
        await dbPut('quizRegistrations', regRecord);
        _hubCachePush('quizRegistrations', regRecord);
        showToast('✅ Registered for quiz!');
        logAudit('created', 'quizRegistration', { studentId: me.id, quizId });
        renderStudentHub();
    } catch (e) {
        console.error('hubRegisterQuiz error:', e);
        showToast('Error: ' + e.message, { type: 'danger', duration: 6000 });
    }
}

async function hubDropQuiz(quizId) {
    try {
        console.log('hubDropQuiz called with:', quizId);
        if (!await showConfirm('Drop Quiz', 'Drop this quiz registration?')) return;
        const data = await loadStudentHubData();
        const me = _hubGetMe();
        if (!me) { console.warn('_hubGetMe returned null'); return showToast('Could not identify your profile', { type: 'danger' }); }
        const reg = (data.quizRegistrations || []).find(r => r.studentId === me.id && r.quizId === quizId);
        if (reg) { await dbDelete('quizRegistrations', reg.id); _hubCacheRemove('quizRegistrations', reg.id); }
        showToast('Quiz registration dropped');
        logAudit('deleted', 'quizRegistration', { studentId: me.id, quizId });
        renderStudentHub();
    } catch (e) {
        console.error('hubDropQuiz error:', e);
        showToast('Error: ' + e.message, { type: 'danger', duration: 6000 });
    }
}

async function hubRequestMissedExam(examId) {
    const data = await loadStudentHubData();
    const me = _hubGetMe();
    if (!me) return showToast('Could not identify your student profile', { type: 'danger' });
    const exam = (data.exams || []).find(e => e.id === examId);
    if (!exam) return showToast('Exam not found', { type: 'danger' });
    const course = (data.courses || []).find(c => c.id === exam.courseId);
    const existing = (data.retakeRequests || []).find(r => r.studentId === me.id && r.examId === examId && r.status === 'pending');
    if (existing) return showToast('You already have a pending request for this exam', { type: 'warning' });
    const content = `
        <div style="margin-bottom:16px;">
            <div style="padding:12px;background:var(--bg-input);border-radius:8px;margin-bottom:16px;">
                <div style="font-weight:600;font-size:14px;margin-bottom:4px;">📝 ${esc(exam.title || course?.code || 'Exam')}</div>
                <div style="font-size:12px;color:var(--text-muted);">${formatDate(exam.date)} ${esc(exam.time || '')} · ${course ? esc(course.name) : ''}</div>
            </div>
            <div class="form-group">
                <label>Reason *</label>
                <textarea id="missed-reason" rows="4" placeholder="Explain why you missed the exam or registered late..." style="width:100%;padding:10px;border:1px solid var(--border);border-radius:8px;background:var(--bg-input);color:var(--text);font-size:13px;resize:vertical;"></textarea>
            </div>
        </div>
    `;
    showModal('Request Exam', content, `<button class="btn btn-primary" onclick="hubSubmitMissedRequest('${examId}')">Submit Request</button>`);
}

async function hubSubmitMissedRequest(examId) {
    const reason = document.getElementById('missed-reason')?.value.trim();
    if (!reason) return showToast('Please provide a reason', { type: 'danger' });
    const data = await loadStudentHubData();
    const me = _hubGetMe();
    if (!me) return showToast('Could not identify your student profile', { type: 'danger' });
    const existing = (data.retakeRequests || []).find(r => r.studentId === me.id && r.examId === examId && r.status === 'pending');
    if (existing) return showToast('You already have a pending request for this exam', { type: 'warning' });
    const record = { id: `RET-${examId}-${me.id}`, examId, studentId: me.id, reason, status: 'pending', requestType: 'missed', createdAt: new Date().toISOString() };
    await dbPut('retakeRequests', record);
    _hubCachePush('retakeRequests', record);
    closeModal();
    showToast('✅ Request submitted. Awaiting admin approval.');
    logAudit('created', 'retakeRequest', { studentId: me.id, examId, requestType: 'missed' });
    renderStudentHub();
}

function hubRequestRetake(examId) {
    const data = studentHubCache;
    const exam = (data?.exams || []).find(e => e.id === examId);
    const course = exam ? (data?.courses || []).find(c => c.id === exam.courseId) : null;
    const examTitle = exam?.title || course?.code || 'Exam';
    const content = `
        <div style="margin-bottom:16px;">
            <div style="padding:12px;background:var(--bg-input);border-radius:8px;margin-bottom:16px;">
                <div style="font-weight:600;font-size:14px;margin-bottom:4px;">📝 ${esc(examTitle)}</div>
                <div style="font-size:12px;color:var(--text-muted);">Your request will be sent to the admin for approval. If approved, a supplementary exam will be scheduled.</div>
            </div>
            <div class="form-group">
                <label>Reason for re-take request *</label>
                <textarea id="retake-reason" rows="4" placeholder="Explain why you missed the exam..." style="width:100%;padding:10px;border:1px solid var(--border);border-radius:8px;background:var(--bg-input);color:var(--text);font-size:13px;resize:vertical;"></textarea>
            </div>
        </div>
    `;
    showModal('Request Re-take', content, `<button class="btn btn-primary" onclick="hubSubmitRetakeRequest('${examId}')">Submit Request</button>`);
}

async function hubSubmitRetakeRequest(examId) {
    const reason = document.getElementById('retake-reason')?.value.trim();
    if (!reason) return showToast('Please provide a reason', { type: 'danger' });
    const data = studentHubCache || await loadStudentHubData();
    const currentUser = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
    const me = (data.students || []).find(s => s.id === currentUser.studentId || s.id === currentUser.username || s.email === currentUser.username || s.phone === currentUser.username);
    if (!me) { console.error('hubSubmitRetakeRequest: student not found', currentUser); return showToast('Could not identify student', { type: 'danger' }); }
    const existing = (data.retakeRequests || []).find(r => r.studentId === me.id && r.examId === examId && r.status === 'pending');
    if (existing) return showToast('You already have a pending request for this exam', { type: 'warning' });
    const record = {
        id: `RET-${examId}-${me.id}`,
        examId,
        studentId: me.id,
        reason,
        status: 'pending',
        createdAt: new Date().toISOString()
    };
    console.log('hubSubmitRetakeRequest: saving', record);
    try {
        await dbPut('retakeRequests', record);
    } catch(e) { console.error('hubSubmitRetakeRequest: dbPut failed', e); return showToast('Failed to submit request: ' + e.message, { type: 'danger' }); }
    _hubCachePush('retakeRequests', record);
    _hubLastRetakeStatuses[record.id] = 'pending';
    closeModal();
    showToast('✅ Request submitted!');
    logAudit('created', 'retakeRequest', { studentId: me.id, examId });
    renderStudentHub();
}

function renderHubRetakeRequests(data) {
    if (!data || !data.length) return '';
    const _d = _hubComputed?.data || {};
    const _subs = _d.submissions || [];
    const _quizzes = _d.quizzes || [];
    const _exams = _d.exams || [];
    // An APPROVED request is settled the moment staff approve it - the outcome is
    // already reflected in the exam itself (registered, dropped or sat), so the
    // badge is trail-only and is removed. Pending and Rejected stay, because the
    // student still has to act on those.
    const _settled = r => {
        const st = String(r.status || '').toLowerCase();
        if (st === 'approved' || st === 'dropped' || st === 'declined') return true;
        // A request whose exam has already been sat is finished too.
        const target = String(r.supplementaryExamId || r.examId || '');
        if (!target) return false;
        return _subs.some(s => String(s.quizId) === target || String(s.examId) === target);
    };
    const visible = data.filter(r => !_settled(r));
    if (!visible.length) return '';
    return `
        <div style="margin-top:24px;">
            <h3 style="color:var(--accent);margin-bottom:12px;">📋 Retake Requests <span style="color:var(--text-muted);font-weight:400;font-size:13px;">(${visible.length})</span></h3>
            ${visible.map(r => {
                const exam = _hubComputed?.data?.exams?.find(e => e.id === r.examId);
                const statusColors = { pending: 'var(--warning)', approved: 'var(--success)', rejected: 'var(--danger)' };
                const statusLabels = { pending: '⏳ Pending', approved: '✅ Approved', rejected: '❌ Rejected' };
                return `<div class="card" style="margin-bottom:10px;border-left:4px solid ${statusColors[r.status] || 'var(--text-muted)'};">
                    <div style="display:flex;justify-content:space-between;align-items:start;gap:12px;">
                        <div style="flex:1;">
                            <div style="font-weight:700;font-size:14px;">${esc(exam?.title || exam?.courseId || 'Exam')}</div>
                            <div style="font-size:12px;color:var(--text-muted);margin-top:4px;">${esc(r.reason.substring(0, 100))}${r.reason.length > 100 ? '...' : ''}</div>
                            <div style="font-size:11px;color:var(--text-muted);margin-top:4px;">Submitted: ${formatDate(r.createdAt)}</div>
                            ${r.adminNote ? `<div style="font-size:11px;color:var(--accent);margin-top:4px;">Admin: ${esc(r.adminNote)}</div>` : ''}
                        </div>
                        <span class="badge" style="background:${statusColors[r.status]};color:#fff;font-size:11px;padding:4px 10px;">${statusLabels[r.status] || r.status}</span>
                    </div>
                </div>`;
            }).join('')}
        </div>
    `;
}

function renderHubQuizzes(me, pendingQuizzes, completedQuizzes, data, allScores) {
    let myCourses = (data.courses || []);
    if (typeof sortCoursesByTranscriptOrder === 'function') myCourses = sortCoursesByTranscriptOrder(myCourses);
    const mySubmissions = (data.submissions || []).filter(s => s.studentId === me.id);
    const myQuizRegs = (data.quizRegistrations || []).filter(r => r.studentId === me.id);
    const registeredQuizIds = new Set(myQuizRegs.map(r => r.quizId));
    const submittedQuizIds = new Set(mySubmissions.map(s => s.quizId));
    const allActiveQuizzes = (data.quizzes || []).filter(q => q.published !== false && myCourses.some(c => c.id === q.courseId) && (!q.lessonId || hubLessonVisibleById(q.lessonId, data)));
    const quizScores = allScores.filter(s => !s.isExam);
    const examScores = allScores.filter(s => s.isExam);
    const totalScores = allScores.length;
    const passedCount = allScores.filter(s => {
        const passMark = s.assessment?.passMark || 50;
        return (s.grade?.score || s.submission?.score || 0) >= passMark;
    }).length;
    const failedCount = totalScores - passedCount;
    const avgScore = totalScores > 0 ? Math.round(allScores.reduce((sum, s) => sum + (s.grade?.score || s.submission?.score || 0), 0) / totalScores) : 0;

    const typeColors = { exam: '#8b5cf6', cat: '#f59e0b', quiz: '#3b82f6' };
    const typeLabels = { exam: '📄 Exam', cat: '📋 CAT', quiz: '🧠 Quiz' };

    function quizCard(q) {
        const course = myCourses.find(c => c.id === q.courseId);
        const isRegistered = registeredQuizIds.has(q.id);
        const typeLabel = typeLabels[q.assessmentType] || '🧠 Quiz';
        const typeColor = typeColors[q.assessmentType] || '#64748b';
        const isComplete = submittedQuizIds.has(q.id);
        const mySub = isComplete ? mySubmissions.find(s => s.quizId === q.id) : null;
        // In-course drip: a lesson quiz is the LAST step of its lesson, so it
        // stays locked until the notes are read and the video is watched.
        const qLesson = q.lessonId ? (data.lessons || []).find(l => String(l.id) === String(q.lessonId)) : null;
        const mediaDone = !q.lessonId || hubLessonMediaDone(qLesson);
        const qLockTxt = qLesson ? (mediaDone ? '' : '🔒 Read the notes and watch the video first') : '';
        if (isComplete) {
            const passed = mySub && mySub.status === 'pass';
            return `<div style="display:flex;justify-content:space-between;align-items:start;gap:10px;padding:10px 0;border-bottom:1px solid var(--border);">
                <div style="flex:1;min-width:0;">
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                        <span style="background:${typeColor};color:#fff;font-size:9px;padding:2px 8px;border-radius:10px;font-weight:600;">${typeLabel}</span>
                        <span style="font-weight:600;font-size:14px;">${esc(q.title)}</span>
                    </div>
                    ${course ? `<div style="font-size:12px;color:var(--text-muted);margin-top:2px;">${esc(course.name)}</div>` : ''}
                </div>
                <div style="text-align:right;flex-shrink:0;">
                    <span class="badge badge-${passed ? 'success' : 'danger'}" style="font-size:11px;padding:5px 10px;">${passed ? '✅ Passed' : '❌ Failed'} — ${mySub.score || 0}%</span>
                </div>
            </div>`;
        }
        const canDrop = isRegistered && !submittedQuizIds.has(q.id);
        return `<div style="display:flex;justify-content:space-between;align-items:start;gap:10px;padding:10px 0;border-bottom:1px solid var(--border);">
            <div style="flex:1;min-width:0;">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <span style="background:${typeColor};color:#fff;font-size:9px;padding:2px 8px;border-radius:10px;font-weight:600;">${typeLabel}</span>
                    <span style="font-weight:600;font-size:14px;">${esc(q.title)}</span>
                    ${isRegistered ? '<span class="badge badge-success" style="font-size:9px;">Registered</span>' : ''}
                </div>
                ${course ? `<div style="font-size:12px;color:var(--text-muted);margin-top:2px;">${esc(course.name)}</div>` : ''}
                ${q.dueDate ? `<div style="font-size:11px;color:var(--warning);margin-top:4px;">⏰ Due: ${formatDate(q.dueDate)}</div>` : ''}
                ${qLockTxt ? `<div style="font-size:11px;color:var(--text-muted);margin-top:4px;">${esc(qLockTxt)}</div>` : ''}
            </div>
            <div style="text-align:right;display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex-shrink:0;">
                ${!mediaDone
                    ? `<button class="btn btn-outline btn-sm" disabled style="font-size:11px;padding:5px 12px;opacity:.65;cursor:not-allowed;">🔒 Locked</button>`
                    : (isRegistered ? `<button class="btn btn-primary btn-sm" data-quiz-id="${esc(q.id)}" data-action="take" style="font-size:11px;padding:5px 12px;">Take Quiz →</button>` : `<button class="btn btn-outline btn-sm" data-quiz-id="${esc(q.id)}" data-action="register" style="font-size:11px;padding:5px 12px;">Register</button>`)}
                ${canDrop ? `<button class="btn btn-outline btn-sm" data-quiz-id="${esc(q.id)}" data-action="drop" style="color:var(--danger);border-color:var(--danger);font-size:10px;padding:3px 8px;">Drop</button>` : ''}
            </div>
        </div>`;
    }

    function renderQuizSection(title, icon, quizzes) {
        if (!quizzes.length) return '';
        const grouped = {};
        quizzes.forEach(q => { const c = q.courseId || '_'; if (!grouped[c]) grouped[c] = []; grouped[c].push(q); });
        let html = '';
        myCourses.filter(c => grouped[c.id]).forEach(course => {
            html += `<div style="margin-bottom:10px;border:1px solid var(--border);border-radius:10px;overflow:hidden;">
                <div style="background:linear-gradient(135deg,var(--accent),#1a3a6b);color:#fff;padding:9px 14px;display:flex;justify-content:space-between;align-items:center;">
                    <div><span style="font-weight:700;font-size:13px;">${esc(course.code || course.name)}</span>${course.name && course.code ? ` <span style="font-size:11px;opacity:0.85;">${esc(course.name)}</span>` : ''}</div>
                    <span style="font-size:10px;background:rgba(255,255,255,0.2);padding:2px 10px;border-radius:10px;">${grouped[course.id].length}</span>
                </div>
                <div style="padding:0 12px;">${grouped[course.id].map(quizCard).join('')}</div>
            </div>`;
        });
        Object.keys(grouped).filter(cid => !myCourses.find(c => c.id === cid)).forEach(cid => {
            html += `<div style="margin-bottom:10px;border:1px solid var(--border);border-radius:10px;overflow:hidden;">
                <div style="background:linear-gradient(135deg,var(--accent),#1a3a6b);color:#fff;padding:9px 14px;font-size:13px;font-weight:600;">${esc(cid)}</div>
                <div style="padding:0 12px;">${grouped[cid].map(quizCard).join('')}</div>
            </div>`;
        });
        if (!html) return '';
        return `<div style="margin-bottom:24px;">
            <h3 style="color:var(--accent);margin-bottom:12px;display:flex;align-items:center;gap:8px;">${icon} <span>${title}</span> <span style="color:var(--text-muted);font-weight:400;font-size:13px;">(${quizzes.length})</span></h3>
            ${html}
        </div>`;
    }

    const notRegistered = allActiveQuizzes.filter(q => !registeredQuizIds.has(q.id) && !submittedQuizIds.has(q.id));
    const registeredNotSubmitted = allActiveQuizzes.filter(q => registeredQuizIds.has(q.id) && !submittedQuizIds.has(q.id));

    return `
        ${renderQuizSection('Registered Quizzes', '📋', registeredNotSubmitted)}
        ${renderQuizSection('Available Quizzes', '➕', notRegistered)}
        ${renderQuizSection('Completed Quizzes', '✅', completedQuizzes)}

        <div style="margin-bottom:24px;">
            <h3 style="color:var(--accent);margin-bottom:16px;">📊 Your Grades</h3>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin-bottom:20px;">
                <div class="card" style="text-align:center;padding:16px;border-top:3px solid var(--accent);">
                    <div style="font-size:28px;font-weight:800;color:var(--accent);">${totalScores}</div>
                    <div style="font-size:12px;color:var(--text-muted);margin-top:4px;">Total Scores</div>
                </div>
                <div class="card" style="text-align:center;padding:16px;border-top:3px solid var(--success);">
                    <div style="font-size:28px;font-weight:800;color:var(--success);">${passedCount}</div>
                    <div style="font-size:12px;color:var(--text-muted);margin-top:4px;">Passed</div>
                </div>
                <div class="card" style="text-align:center;padding:16px;border-top:3px solid var(--danger);">
                    <div style="font-size:28px;font-weight:800;color:var(--danger);">${failedCount}</div>
                    <div style="font-size:12px;color:var(--text-muted);margin-top:4px;">Failed</div>
                </div>
                <div class="card" style="text-align:center;padding:16px;border-top:3px solid var(--info);">
                    <div style="font-size:28px;font-weight:800;color:var(--info);">${avgScore}%</div>
                    <div style="font-size:12px;color:var(--text-muted);margin-top:4px;">Average</div>
                </div>
            </div>

            <div style="display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap;">
                <button class="btn btn-sm ${!window._hubScoreFilter || window._hubScoreFilter === 'all' ? 'btn-primary' : 'btn-outline'}" onclick="window._hubScoreFilter='all';_hubRenderTab('quizzes')">All (${totalScores})</button>
                <button class="btn btn-sm ${window._hubScoreFilter === 'quiz' ? 'btn-primary' : 'btn-outline'}" onclick="window._hubScoreFilter='quiz';_hubRenderTab('quizzes')">Quizzes (${quizScores.length})</button>
                <button class="btn btn-sm ${window._hubScoreFilter === 'exam' ? 'btn-primary' : 'btn-outline'}" onclick="window._hubScoreFilter='exam';_hubRenderTab('quizzes')">Exams (${examScores.length})</button>
            </div>

            ${allScores.length ? `
            <div class="card" style="overflow-x:auto;padding:0;">
                <table style="width:100%;border-collapse:collapse;font-size:13px;">
                    <thead>
                        <tr style="background:var(--bg-input);border-bottom:2px solid var(--border);">
                            <th style="padding:10px 12px;text-align:left;font-weight:600;">#</th>
                            <th style="padding:10px 12px;text-align:left;font-weight:600;">Assessment</th>
                            <th style="padding:10px 12px;text-align:left;font-weight:600;">Course</th>
                            <th style="padding:10px 12px;text-align:left;font-weight:600;">Type</th>
                            <th style="padding:10px 12px;text-align:center;font-weight:600;">Score</th>
                            <th style="padding:10px 12px;text-align:center;font-weight:600;">Grade</th>
                            <th style="padding:10px 12px;text-align:center;font-weight:600;">Points</th>
                            <th style="padding:10px 12px;text-align:center;font-weight:600;">Pass Mark</th>
                            <th style="padding:10px 12px;text-align:center;font-weight:600;">Status</th>
                            <th style="padding:10px 12px;text-align:center;font-weight:600;">Date</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${allScores.filter(s => {
                            if (window._hubScoreFilter === 'quiz') return !s.isExam;
                            if (window._hubScoreFilter === 'exam') return s.isExam;
                            return true;
                        }).map((s, idx) => {
                            const { grade: g, assessment: obj, course, isExam } = s;
                            const pct = g.score || 0;
                            const passMark = obj.passMark || 50;
                            const passed = pct >= passMark;
                            const gradeLabel = g.grade || '--';
                            const typeLabel = isExam ? (obj.type === 'supplementary' ? 'Supplementary' : obj.type === 'final' ? 'Final Exam' : obj.type === 'midterm' ? 'Midterm' : 'Exam') : (obj.assessmentType === 'cat' ? 'CAT' : obj.assessmentType === 'exam' ? 'Exam Quiz' : 'Quiz');
                            const typeBadge = isExam ? 'badge-danger' : 'badge-info';
                            const rowBg = idx % 2 === 1 ? 'background:var(--bg-input);' : '';
                            return `<tr style="${rowBg}border-bottom:1px solid var(--border);">
                                <td style="padding:10px 12px;color:var(--text-muted);">${idx + 1}</td>
                                <td style="padding:10px 12px;font-weight:600;">${esc(obj.title || 'Untitled')}</td>
                                <td style="padding:10px 12px;">${course ? esc(course.code || course.name) : '--'}</td>
                                <td style="padding:10px 12px;"><span class="badge ${typeBadge}" style="font-size:10px;">${typeLabel}</span></td>
                                <td style="padding:10px 12px;text-align:center;font-weight:700;color:${passed ? 'var(--success)' : 'var(--danger)'};">${pct}%</td>
                                <td style="padding:10px 12px;text-align:center;font-weight:600;">${gradeLabel}</td>
                                <td style="padding:10px 12px;text-align:center;">${parseFloat(g.gpa || 0).toFixed(2)}</td>
                                <td style="padding:10px 12px;text-align:center;">${passMark}%</td>
                                <td style="padding:10px 12px;text-align:center;"><span class="badge badge-${passed ? 'success' : 'danger'}" style="font-size:10px;">${passed ? 'Pass' : 'Fail'}</span></td>
                                <td style="padding:10px 12px;text-align:center;font-size:11px;color:var(--text-muted);">${formatDate(g.gradedAt)}</td>
                            </tr>`;
                        }).join('')}
                    </tbody>
                </table>
            </div>
            ` : '<div class="card" style="text-align:center;padding:40px;color:var(--text-muted);"><div style="font-size:40px;margin-bottom:8px;">📝</div><div>No scores yet</div><div style="font-size:12px;margin-top:8px;">Complete quizzes and exams to see your grades here.</div></div>'}
        </div>
    `;
}

function _hubRenderTab(tab) {
    const c = _hubComputed;
    if (!c) return;
    const el = document.getElementById('hub-tab-' + tab);
    if (!el) return;
    if (tab === 'quizzes') { el.innerHTML = renderHubQuizzes(c.me, c.pendingQuizzes, c.completedQuizzes, c.data, c.allScores); if (!el.dataset.hubQuizBound) { el.dataset.hubQuizBound = '1'; el.addEventListener('click', function(e) { const btn = e.target.closest('[data-action]'); if (!btn) return; const qid = btn.dataset.quizId; const action = btn.dataset.action; if (action === 'register') hubRegisterQuiz(qid); else if (action === 'drop') hubDropQuiz(qid); else if (action === 'take') hubGoToQuiz(qid); }); } }
    else if (tab === 'exams') el.innerHTML = renderHubExams(c.me, c.upcomingRegisteredExams, c.pastRegisteredExams, c.upcomingAvailableExams, c.pastAvailableExams, c.data);
    else if (tab === 'courses') el.innerHTML = renderHubCourses(c.me, c.myCourses, c.availableCourses, c.data, (window._hubCourseAccess && window._hubCourseAccess.locked) || new Set());
    else if (tab === 'notes') el.innerHTML = renderHubNotes(c.me, c.myCourses, c.myLessons, c.myNotes, c.data);
    else if (tab === 'discussions') renderHubDiscussions(c.me, c.data);
}
async function renderHubDiscussions(me, data) {
    const container = document.getElementById('hub-tab-discussions');
    if (!container) return;
    if (!me || !data) {
        container.innerHTML = '<div style="text-align:center;padding:40px;color:var(--text-muted);"><div style="font-size:40px;margin-bottom:8px;">💬</div><div>No discussions available.</div></div>';
        return;
    }
    const currentUser = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
    const userId = currentUser.studentId || currentUser.username;
    const gateAccess = window._hubCourseAccess;
    const myCourses = (data.courses || []).filter(c => (data.enrollments || []).find(e => e.studentId === me.id && e.courseId === c.id) && (!gateAccess || !gateAccess.gated || gateAccess.allowed.has(c.id)));

    let html = '<div style="margin-bottom:16px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;"><select id="hub-disc-course" class="filter-select" style="flex:1;min-width:200px;max-width:400px;" onchange="renderHubDiscussions(_hubGetMe(),_hubData)"><option value="">All My Courses</option>' + myCourses.map(c => '<option value="' + esc(c.id) + '">' + esc(c.code) + ' — ' + esc(c.name) + '</option>').join('') + '</select>';
    html += '<button class="btn btn-primary btn-sm" onclick="' + (myCourses.length ? 'var e=document.getElementById(\'hub-disc-course\');showNewDiscussionModal(e?e.value:\'\')' : 'showToast(\'You are not enrolled in any courses yet\',{type:\'warning\'})') + '">+ New Discussion</button></div>';

    if (!myCourses.length) {
        html += '<div style="text-align:center;padding:40px;color:var(--text-muted);"><div style="font-size:40px;margin-bottom:8px;">📚</div><div>Enroll in courses first to start or join discussions.</div><button class="btn btn-primary" style="margin-top:12px;" onclick="switchHubTab(\'courses\',document.querySelector(\'.hub-tab[data-tab=courses]\'))">Browse Courses</button></div>';
        container.innerHTML = html;
        return;
    }

    try {
        const selected = document.getElementById('hub-disc-course')?.value || '';
        const courseIds = selected ? [selected] : myCourses.map(c => c.id);
        const results = await Promise.all(courseIds.map(cid =>
            fetch('/api/discussions/' + encodeURIComponent(cid)).then(r => r.ok ? r.json() : Promise.reject('HTTP ' + r.status)).then(d => (d.messages || []).map(m => ({ ...m, courseId: cid }))).catch(() => [])
        ));
        const allMessages = results.flat().sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || new Date(b.timestamp) - new Date(a.timestamp));

        if (!allMessages.length) {
            html += '<div style="text-align:center;padding:40px;color:var(--text-muted);"><div style="font-size:40px;margin-bottom:8px;">💬</div><div>No discussions yet in your courses.</div></div>';
        } else {
            html += '<div style="display:flex;flex-direction:column;gap:10px;">';
            allMessages.forEach(m => {
                const course = data.courses.find(c => c.id === m.courseId);
                const courseLabel = course ? esc(course.code) : '';
                const date = new Date(m.timestamp).toLocaleString();
                const likes = m.likes || [];
                const replies = m.replies || [];
                const liked = likes.includes(userId);
                const replyFormId = 'hub-reply-form-' + m.id;
                const repliesId = 'hub-replies-' + m.id;

                html += '<div class="card" style="display:grid;grid-template-columns:1fr 1fr;gap:12px;border-left:4px solid ' + (m.pinned ? 'var(--accent)' : m.locked ? 'var(--danger)' : 'var(--border)') + ';font-size:13px;">' +
                    '<div>' +
                        (m.pinned ? '<span style="font-size:10px;background:var(--accent);color:#fff;padding:1px 6px;border-radius:3px;font-weight:600;">📌 Pinned</span>' : '') +
                        '<div style="font-weight:600;font-size:13px;">' + esc(m.userName) + ' <span style="font-weight:400;font-size:11px;color:var(--text-muted);">(' + esc(m.userRole) + ') · ' + courseLabel + '</span></div>' +
                        '<div style="margin-top:6px;line-height:1.5;white-space:pre-wrap;">' + esc(m.content) + '</div>' +
                        '<div style="margin-top:4px;font-size:10px;color:var(--text-muted);">' + date + '</div>' +
                        '<div style="display:flex;gap:10px;margin-top:8px;padding-top:6px;border-top:1px solid var(--border);align-items:center;">' +
                            '<button class="btn btn-sm ' + (liked ? 'btn-primary' : 'btn-outline') + '" onclick="hubToggleLike(\'' + m.id + '\',\'' + m.courseId + '\')" style="font-size:10px;padding:3px 8px;">' +
                                '👍 <span id="hub-like-count-' + m.id + '">' + likes.length + '</span>' +
                            '</button>' +
                            (!m.locked ? '<button class="btn btn-sm btn-outline" onclick="hubShowReplyForm(\'' + m.id + '\')" style="font-size:10px;padding:3px 8px;">💬 Reply</button>' : '') +
                            '<span style="font-size:10px;color:var(--text-muted);">' + replies.length + ' ' + (replies.length === 1 ? 'reply' : 'replies') + '</span>' +
                        '</div>' +
                    '</div>' +
                    '<div style="border-left:1px solid var(--border);padding-left:12px;">' +
                        '<div id="' + repliesId + '">' +
                            replies.map(function(r) {
                                return '<div style="padding:5px 0;border-bottom:1px solid var(--bg);font-size:12px;">' +
                                    '<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">' +
                                        '<span style="font-weight:600;">' + esc(r.userName) + '</span>' +
                                        '<span class="badge badge-info" style="font-size:8px;">' + esc(r.userRole) + '</span>' +
                                        '<span style="font-size:9px;color:var(--text-muted);">' + new Date(r.timestamp).toLocaleString() + '</span>' +
                                    '</div>' +
                                    '<div style="margin-top:2px;line-height:1.5;white-space:pre-wrap;">' + esc(r.content) + '</div>' +
                                '</div>';
                            }).join('') +
                            '<div id="' + replyFormId + '" style="display:none;margin-top:6px;">' +
                                '<textarea rows="2" placeholder="Write a reply..." style="width:100%;padding:8px;border:1px solid var(--border);border-radius:6px;background:var(--bg-input);color:var(--text);font-size:12px;resize:vertical;box-sizing:border-box;"></textarea>' +
                                '<div style="display:flex;gap:6px;margin-top:5px;">' +
                                    '<button class="btn btn-primary btn-sm" onclick="hubSubmitReply(\'' + m.id + '\',\'' + m.courseId + '\')" style="font-size:10px;padding:3px 10px;">Post Reply</button>' +
                                    '<button class="btn btn-sm btn-outline" onclick="hubHideReplyForm(\'' + m.id + '\')" style="font-size:10px;padding:3px 10px;">Cancel</button>' +
                                '</div>' +
                            '</div>' +
                        '</div>' +
                    '</div>' +
                '</div>';
            });
            html += '</div>';
        }
    } catch (e) {
        console.error('renderHubDiscussions error:', e);
        html += '<div style="color:var(--danger);padding:20px;text-align:center;">Error loading discussions.</div>';
    }

    container.innerHTML = html;
}

function hubShowReplyForm(messageId) {
    const form = document.getElementById('hub-reply-form-' + messageId);
    if (form) form.style.display = 'block';
}

function hubHideReplyForm(messageId) {
    const form = document.getElementById('hub-reply-form-' + messageId);
    if (form) {
        form.style.display = 'none';
        const ta = form.querySelector('textarea');
        if (ta) ta.value = '';
    }
}

async function hubSubmitReply(messageId, courseId) {
    const form = document.getElementById('hub-reply-form-' + messageId);
    if (!form) return;
    const ta = form.querySelector('textarea');
    const content = ta?.value.trim();
    if (!content) return showToast('Reply cannot be empty!', { type: 'danger' });

    const currentUser = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
    const userName = currentUser.name || currentUser.username || 'Unknown';
    const userId = currentUser.studentId || currentUser.username;
    const userRole = currentUser.role || 'student';

    try {
        await fetch('/api/discussions/' + encodeURIComponent(courseId) + '/' + messageId, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'reply', userId, userName, userRole, content })
        });
        showToast('Reply posted!');
        renderHubDiscussions(_hubGetMe(), _hubData);
    } catch (err) {
        showToast('Failed to reply: ' + err.message, { type: 'danger' });
    }
}

async function hubToggleLike(messageId, courseId) {
    const currentUser = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
    const userId = currentUser.studentId || currentUser.username;
    if (!userId) return showToast('Could not identify user', { type: 'danger' });

    try {
        await fetch('/api/discussions/' + encodeURIComponent(courseId) + '/' + messageId, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'like', userId, userRole: currentUser.role })
        });
        renderHubDiscussions(_hubGetMe(), _hubData);
    } catch (err) {
        showToast('Failed: ' + err.message, { type: 'danger' });
    }
}

function hubGoToQuiz(quizId) {
    if (typeof startQuiz === 'function') {
        startQuiz(quizId);
    } else {
        showScreen('quizzes');
        setTimeout(() => {
            const quizEl = document.querySelector(`[data-quiz-id="${quizId}"]`) || document.querySelector(`[onclick*="${quizId}"]`);
            if (quizEl) quizEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 500);
    }
}

function hubVcJoinable(lesson) {
    if (typeof vcJoinEnabled === 'function') return vcJoinEnabled(lesson);
    if (!lesson || !lesson.virtualEnabled || !lesson.virtualRoom) return false;
    if (!lesson.virtualScheduled) return true;
    const start = new Date(String(lesson.virtualScheduled).replace(' ', 'T'));
    if (isNaN(start.getTime())) return true;
    return Date.now() >= (start.getTime() - 10 * 60 * 1000);
}

function hubVcCountdown(startMs) {
    const diff = startMs - Date.now();
    if (diff <= 0) return 'now';
    const mins = Math.floor(diff / 60000);
    if (mins < 60) return mins + 'm';
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return hrs + 'h' + (rem ? ' ' + rem + 'm' : '');
}

function renderHubLiveClasses(me, myCourses, myLessons, halls) {
    const vcLessons = (myLessons || []).filter(l => l && l.virtualEnabled && l.virtualRoom);
    const hallList = (halls || []).filter(h => h && h.kind === 'hall');
    const hallHtml = hallList.length ? `<div style="margin-bottom:18px;"><h3 style="color:var(--accent);margin:0 0 4px 0;">🎓 Virtual Hall</h3><div style="font-size:12px;color:var(--text-muted);margin-bottom:8px;">Large gatherings for your region & center. Join muted; raise your hand to speak.</div>` + hallList.map(h => {
        const live = h.status === 'live';
        const sched = h.scheduled ? String(h.scheduled).replace('T', ' ').slice(0, 16) : '';
        return `<div class="card" style="border-left:4px solid ${live ? 'var(--danger)' : 'var(--accent)'};margin-bottom:10px;padding:14px;background:linear-gradient(135deg,rgba(37,99,235,0.06),rgba(245,158,11,0.06));">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
                <div>
                    <div style="font-weight:700;font-size:15px;">🎓 ${esc(h.title || 'Virtual Hall')}${live ? ' <span class="badge badge-danger">🔴 LIVE NOW</span>' : ''}</div>
                    ${sched ? `<div style="font-size:12px;color:var(--text-muted);margin-top:2px;">📅 ${esc(sched)}</div>` : ''}
                </div>
                <div>${live ? `<button class="btn btn-success" style="padding:8px 18px;font-weight:600;" onclick="hubJoinHall('${h.id}')">🚀 Join Hall</button>` : '<span style="font-size:11px;color:var(--text-muted);">Waiting for host to start…</span>'}</div>
            </div>
        </div>`;
    }).join('') + `</div>` : '';
    if (!vcLessons.length && !hallList.length) {
        return '<div class="card" style="text-align:center;padding:60px;color:var(--text-muted);"><div style="font-size:48px;margin-bottom:12px;">🎥</div><h3 style="margin-bottom:8px;">No Live Classes Yet</h3><p>Virtual classrooms for your courses will appear here.<br>Ask your lecturers or the admin when a live session is scheduled.</p></div>';
    }
    const rows = vcLessons.map(l => {
        const course = myCourses.find(c => c.id === l.courseId);
        const sched = String(l.virtualScheduled || '');
        const vcDate = sched ? (sched.indexOf(' ') !== -1 ? sched.split(' ')[0] : (sched.split('T')[0] || '')) : '';
        const vcTime = sched ? (sched.indexOf(' ') !== -1 ? sched.split(' ')[1] : (sched.split('T')[1] || '')).slice(0, 5) : '';
        const startMs = vcDate && vcTime ? new Date(vcDate.replace(/-/g, '/') + ' ' + vcTime).getTime() : NaN;
        const joinable = hubVcJoinable(l);
        const trainer = l.virtualTrainer ? (' · ' + esc(l.virtualTrainer)) : '';
        const schedLine = vcDate ? (formatDate(vcDate) + (vcTime ? ' at ' + vcTime : '')) : 'Anytime';
        const statusBadge = joinable
            ? '<span class="badge badge-success" style="white-space:nowrap;">🟢 Live Now</span>'
            : (!isNaN(startMs) ? '<span class="badge badge-warning" style="white-space:nowrap;">Starts in ' + hubVcCountdown(startMs) + '</span>' : '<span class="badge badge-info" style="white-space:nowrap;">Scheduled</span>');
        const joinBtn = joinable
            ? '<button class="btn btn-success" style="padding:8px 18px;font-weight:600;" onclick="joinLiveLesson(\'' + l.id + '\')">🚀 Join Live Class</button>'
            : '<span style="font-size:11px;color:var(--text-muted);">Join opens 10 minutes before start time</span>';
        return `
            <div class="card" style="border-left:4px solid ${joinable ? 'var(--success)' : 'var(--accent)'};margin-bottom:10px;padding:14px;">
                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
                    <div>
                        <div style="font-weight:700;font-size:14px;">🎥 ${esc(l.title || 'Live Class')}${trainer}</div>
                        <div style="font-size:12px;color:var(--text-muted);margin-top:2px;">${course ? esc(course.code) + ' — ' + esc(course.name) : ''} · 📅 ${esc(schedLine)}</div>
                    </div>
                    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">${statusBadge}${joinBtn}</div>
                </div>
            </div>`;
    }).join('');
    return hallHtml + '<div style="margin-bottom:14px;"><h3 style="color:var(--accent);margin:0 0 4px 0;">🎥 Live Classes</h3><div style="font-size:12px;color:var(--text-muted);">Your scheduled virtual classrooms. The join button appears 10 minutes before the start time.</div></div>' + rows;
}
async function openStudentCalendar() {
    try {
        const data = studentHubCache || {};
        const events = (data.events || []).filter(e => e && e.date).sort((a, b) => String(a.date).localeCompare(String(b.date)));
        const byDate = {};
        events.forEach(e => { byDate[e.date] = byDate[e.date] || []; byDate[e.date].push(e); });
        const now = new Date();
        let year = now.getFullYear(), month = now.getMonth();
        const monthNames = ['January','February','March','April','May','June','July','August','September','October','November','December'];
        const first = new Date(year, month, 1).getDay();
        const days = new Date(year, month + 1, 0).getDate();
        let cells = '';
        for (let i = 0; i < first; i++) cells += '<td style="background:var(--bg-input);height:56px;"></td>';
        for (let d = 1; d <= days; d++) {
            const dateKey = year + '-' + String(month + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0');
            const dayEvents = byDate[dateKey] || [];
            cells += `<td style="vertical-align:top;padding:4px;border:1px solid var(--border);background:${dayEvents.length ? 'var(--accent-bg, rgba(37,99,235,0.08))' : 'var(--bg-card)'};min-width:60px;"><b>${d}</b>${dayEvents.length ? dayEvents.map(e => `<div style="font-size:10px;color:var(--accent);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">• ${esc(e.title || 'Event')}</div>`).join('') : ''}</td>`;
            if ((first + d) % 7 === 0) cells += '</tr><tr>';
        }
        const html = `<table class="data-table" style="font-size:11px;width:100%;border-collapse:collapse;"><thead><tr><th>Sun</th><th>Mon</th><th>Tue</th><th>Wed</th><th>Thu</th><th>Fri</th><th>Sat</th></tr></thead><tbody><tr>${cells}</tr></tbody></table>`;
        const eventList = events.filter(e => String(e.date).slice(0,7) === year + '-' + String(month + 1).padStart(2,'0')).map(e => `<div style="font-size:12px;margin:4px 0;">📅 <b>${esc(e.title || 'Event')}</b> — ${formatDate(e.date)}${e.type ? ' · ' + esc(e.type) : ''}${e.description ? ' · ' + esc(e.description) : ''}</div>`).join('');
        showModal('📅 Academic Calendar — ' + monthNames[month] + ' ' + year, `<div style="max-height:260px;overflow-y:auto;margin-bottom:12px;">${eventList || '<p style="color:var(--text-muted);text-align:center;">No scheduled events for this month.</p>'}</div>` + html, `<button class="btn btn-outline" onclick="closeModal()">Close</button>`);
    } catch (e) { showToast('Could not open calendar', { type: 'danger' }); }
}

async function hubJoinHall(id) {
    try {
        const all = (studentHubCache && studentHubCache.meetings) || await dbGetAll('meetings');
        const m = (all || []).find(x => String(x.id) === String(id));
        if (!m) return showToast('Hall not found', { type: 'danger' });
        if (typeof joinMeeting === 'function') return joinMeeting(id);
        const me = _hubGetMe();
        let tk = { token: '', base: '', appId: '' };
        try { tk = await fetchJitsiToken(m.room, true, m.id); } catch {}
        const url = getJitsiUrl({ virtualRoom: m.room, virtualPassword: m.password }, { moderator: false, user: { displayName: (me && me.name) || '' }, token: tk.token, jitsiBase: tk.base, appId: tk.appId });
        showModal('🎓 ' + (m.title || 'Virtual Hall'), `<div style="text-align:center;"><iframe src="${url}" allow="camera; microphone; fullscreen; display-capture" style="width:100%;height:70vh;border:1px solid var(--border);border-radius:8px;"></iframe></div>`, `<button class="btn btn-outline" onclick="window.open('${url}','_blank')">Open in new tab</button>`);
    } catch (e) { showToast('Could not join hall', { type: 'danger' }); }
}

async function deleteMediaUpload(id) {
    if (!await showConfirm('Delete Upload', 'Delete this uploaded photo/video permanently?')) return;
    try {
        const r = await fetch('/api/media/' + encodeURIComponent(id), { method: 'DELETE', headers: getAuthHeaders() });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) return showToast(data.error || 'Delete failed', { type: 'danger' });
        showToast('Upload deleted.', { type: 'success' });
        renderMediaGallery();
    } catch (e) { showToast('Delete failed: ' + e.message, { type: 'danger' }); }
}
async function showMoveMediaModal(uploadId) {
    try {
        const headers = getAuthHeaders();
        const mediaRes = await fetch('/api/media', { headers });
        const media = (await mediaRes.json()).media || [];
        const upload = media.find(m => String(m.id) === String(uploadId));
        if (!upload) return showToast('Upload not found.', { type: 'danger' });
        const centers = await (await fetch('/api/db/studyCenters', { headers })).json();
        const regions = await (await fetch('/api/db/regions', { headers })).json();
        const regionId = upload.regionId || upload.studyCenterId && (centers.find(c => c.id === upload.studyCenterId)?.regionId || '') || '';
        const region = regions.find(r => String(r.id) === String(regionId));
        const regionName = region ? (region.name || region.id) : (upload.regionName || 'Same region');
        const same = centers.filter(c => String(c.regionId) === String(regionId));
        const list = same.length ? same : centers;
        const opts = list.map(c => `<option value="${c.id}" data-name="${escapeHtml(c.name || c.id)}" ${String(c.id) === String(upload.studyCenterId) ? 'selected' : ''}>${escapeHtml(c.name || c.id)} ${c.code ? '(' + escapeHtml(c.code) + ')' : ''}</option>`).join('');
        showModal('Move Upload', `<div style="font-size:13px;color:var(--text-muted);margin-bottom:8px;">Current center: <b>${escapeHtml(upload.studyCenterName || upload.studyCenterId || 'Unknown')}</b></div><div style="font-size:13px;color:var(--text-muted);margin-bottom:12px;">Same region: <b>${escapeHtml(regionName)}</b></div><div class="form-group"><label>Move to study center</label><select id="move-center" style="width:100%;">${opts}</select></div>`, `<button class="btn btn-primary" onclick="moveMediaUpload()">Move</button>`);
        window._moveMediaId = uploadId;
    } catch (e) {
        showToast('Could not load centers to move.', { type: 'danger' });
    }
}
async function moveMediaUpload() {
    try {
        const select = document.getElementById('move-center');
        const centerId = select ? select.value : '';
        const centerName = select && select.selectedOptions && select.selectedOptions[0] ? select.selectedOptions[0].dataset.name || select.selectedOptions[0].textContent : '';
        if (!centerId || !window._moveMediaId) return;
        const r = await fetch('/api/media/' + encodeURIComponent(window._moveMediaId), { method: 'PATCH', headers: getAuthHeaders(), body: JSON.stringify({ studyCenterId: centerId, studyCenterName: centerName }) });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) return showToast(data.error || 'Move failed', { type: 'danger' });
        showToast('Moved to ' + centerName, { type: 'success' });
        closeModal();
        renderMediaGallery();
    } catch (e) { showToast('Move failed: ' + e.message, { type: 'danger' }); }
}

async function renderMediaGallery() {
    const el = document.getElementById('media-gallery');
    if (!el) return;
    el.innerHTML = `<p style="color:var(--text-muted);text-align:center;padding:40px;">Loading media uploads...</p>`;
    try {
        const r = await fetch('/api/media', { headers: getAuthHeaders() });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.error || 'Failed to load media');
        const media = data.media || [];
        if (!media.length) { el.innerHTML = '<div class="card"><p style="color:var(--text-muted);text-align:center;padding:40px;">No media uploads yet.</p></div>'; return; }
        const groups = {};
        media.forEach(m => {
            const country = m.country || 'Unknown';
            const region = m.regionName || m.regionId || 'Unknown';
            const center = m.studyCenterName || m.studyCenterId || 'Unknown';
            const day = m.createdAt ? m.createdAt.slice(0, 10) : 'No date';
            groups[country] = groups[country] || {};
            groups[country][region] = groups[country][region] || {};
            groups[country][region][center] = groups[country][region][center] || {};
            groups[country][region][center][day] = groups[country][region][center][day] || [];
            groups[country][region][center][day].push(m);
        });
        let html = '';
        for (const [country, regions] of Object.entries(groups)) {
            html += `<div class="card" style="margin-bottom:14px;"><h3>🌍 ${escapeHtml(country)}</h3>`;
            for (const [region, centers] of Object.entries(regions)) {
                html += `<div style="font-weight:700;color:var(--text-muted);margin:10px 0 6px;">📍 ${escapeHtml(region)}</div>`;
                for (const [center, days] of Object.entries(centers)) {
                    html += `<div style="font-weight:600;margin:8px 0 4px;">🏫 ${escapeHtml(center)}</div>`;
                    for (const [day, items] of Object.entries(days)) {
                        html += `<div style="font-size:12px;color:var(--text-muted);margin:8px 0;">${escapeHtml(day)}</div><div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:10px;">`;
                        items.forEach(m => {
                            html += m.type === 'image'
                                ? `<div style="margin-bottom:4px;"><a href="${m.dataUrl}" target="_blank" title="${escapeHtml(m.uploaderName)}"><img src="${m.dataUrl}" alt="upload" style="width:100%;height:140px;object-fit:cover;border-radius:8px;border:1px solid var(--border);"></a><a href="${m.dataUrl}" download="${escapeHtml(m.id || 'media')}.JPG" style="display:block;font-size:12px;color:var(--accent);margin-top:4px;text-align:center;">⬇️ Download</a></div>`
                                : `<div style="background:var(--bg-input);border-radius:8px;padding:8px;"><video src="${m.dataUrl}" controls preload="metadata" style="width:100%;max-height:140px;border-radius:6px;background:#000;"></video><a href="${m.dataUrl}" download="${escapeHtml(m.id || 'media')}.MP4" style="display:block;font-size:12px;color:var(--accent);margin-top:4px;text-align:center;">⬇️ Download</a></div>`;
                            html += `<div style="display:flex;gap:6px;justify-content:center;margin-top:4px;"><a href="#" onclick="deleteMediaUpload('${m.id}');return false;" style="color:var(--danger);font-size:12px;text-decoration:none;">Delete</a><span style="color:var(--border);font-size:12px;">|</span><a href="#" onclick="showMoveMediaModal('${m.id}');return false;" style="font-size:12px;text-decoration:none;">Move</a></div>`;
                        });
                        html += `</div>`;
                    }
                }
            }
            html += `</div>`;
        }
        el.innerHTML = html || '<p style="color:var(--text-muted);text-align:center;padding:40px;">No media uploads yet.</p>';
    } catch (e) {
        el.innerHTML = `<p style="color:var(--danger);text-align:center;padding:40px;">${escapeHtml(e.message)}</p>`;
    }
}

function renderHubMedia(me, data) {
    const uploads = (studentHubCache && studentHubCache.mediaUploads ? studentHubCache.mediaUploads : []).filter(m => m && String(m.uploaderUsername || '') === String(((JSON.parse(sessionStorage.getItem('currentUser')||'{}')||{}).username) || '')).slice(-12);
    return `
        <div class="card">
            <h3>📸 Photo / Short Video Upload</h3>
            <div id="media-help-banner" style="background:linear-gradient(135deg,#1e3c72,#2a5298);color:#fff;padding:12px 14px;border-radius:12px;margin:10px 0;display:flex;gap:12px;align-items:center;justify-content:space-between;box-shadow:0 4px 10px rgba(30,60,114,0.25);">
                <div style="line-height:1.45;">
                    <div style="font-weight:700;margin-bottom:4px;">How to add a photo</div>
                    <div>Tap <b>Choose File</b> to select a photo, or tap <b>Open Camera</b> to take and upload a photo directly.</div>
                </div>
                <button class="btn btn-sm" style="background:#fff;color:#1e3c72;font-weight:800;white-space:nowrap;" onclick="document.getElementById('media-help-banner').style.display='none';">Got it</button>
            </div>
            <p style="font-size:12px;color:var(--text-muted);">The upload is tagged automatically with your account's country, region, study center, and date.</p>
            <div class="form-group">
                <label>Title (optional)</label>
                <input id="media-title" type="text" placeholder="e.g. Sunday service" style="width:100%;">
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin:12px 0;">
                <label class="btn btn-primary" style="cursor:pointer;">📷 Open Camera<input type="file" id="media-camera-file" accept="image/*" capture="environment" style="display:none" onchange="useCameraCapture(this)"></label>
                <label class="btn btn-outline" style="cursor:pointer;">📁 Choose File<input type="file" id="media-file" accept="image/*,video/*" style="display:none" onchange="previewMediaUpload()"></label>
                <button class="btn btn-outline" onclick="clearMediaPreview()">Clear</button>
            </div>
            <div id="media-preview" style="display:none;margin-top:10px;"></div>
            <button class="btn btn-success" id="media-upload-btn" onclick="submitMediaUpload()" disabled>Upload</button>
        </div>
        <div class="card" style="margin-top:14px;">
            <h3>My Recent Uploads</h3>
            <div id="media-my-list" style="font-size:12px;color:var(--text-muted);">No uploads in this session yet. Your recent uploads will appear here after refresh.</div>
        </div>`;
}

function useCameraCapture(sourceInput) {
    const target = document.getElementById('media-file');
    if (sourceInput && sourceInput.files && sourceInput.files[0]) {
        const dt = new DataTransfer();
        dt.items.add(sourceInput.files[0]);
        if (target) { target.files = dt.files; previewMediaUpload(); }
    }
}
async function previewMediaUpload() {
    const file = document.getElementById('media-file')?.files?.[0];
    const preview = document.getElementById('media-preview');
    const btn = document.getElementById('media-upload-btn');
    window._mediaUploadData = null;
    if (!file || !preview) return;
    if (file.size > 8 * 1024 * 1024) return showToast('File too large. Please use an image under 8MB or a short video under 8MB.', { type: 'warning' });
    let dataUrl = null;
    if (file.type.startsWith('image/')) {
        try {
            dataUrl = await new Promise((resolve, reject) => {
                const img = new Image();
                img.onload = () => {
                    const maxSize = 1400;
                    let w = img.naturalWidth;
                    let h = img.naturalHeight;
                    if (w > maxSize || h > maxSize) {
                        const scale = Math.min(maxSize / w, maxSize / h);
                        w = Math.round(w * scale);
                        h = Math.round(h * scale);
                    }
                    const canvas = document.createElement('canvas');
                    canvas.width = w;
                    canvas.height = h;
                    const ctx = canvas.getContext('2d');
                    // Mild enhancement: auto brighten/contrast/saturation before upload,
                    // then re-encode as JPEG to save space.
                    ctx.filter = 'brightness(1.06) contrast(1.08) saturate(1.06)';
                    ctx.drawImage(img, 0, 0, w, h);
                    resolve(canvas.toDataURL('image/jpeg', 0.82));
                };
                img.onerror = reject;
                img.src = URL.createObjectURL(file);
            });
        } catch (e) {
            console.warn('image enhance failed, using original', e);
        }
    }
    if (!dataUrl) {
        dataUrl = await new Promise(resolve => { const reader = new FileReader(); reader.onload = e => resolve(e.target.result); reader.readAsDataURL(file); });
    }
    preview.style.display = 'block';
    preview.innerHTML = file.type.startsWith('video/')
        ? `<video src="${dataUrl}" controls style="max-width:100%;max-height:320px;border-radius:8px;background:#000;"></video>`
        : `<img src="${dataUrl}" alt="Preview" style="max-width:100%;max-height:320px;border-radius:8px;border:1px solid var(--border);">`;
    window._mediaUploadData = dataUrl;
    if (btn) btn.disabled = false;
}
function hubLessonFlowOrder(lesson, data) {
    try {
        if (!lesson) return [];
        const quizzes = (data.quizzes || []).filter(q => String(q.lessonId) === String(lesson.id) && q.published !== false).sort((a,b)=>{
            const ao = Number(a.flowOrder)||0, bo = Number(b.flowOrder)||0;
            if (ao!==bo && (ao!==0||bo!==0)) return ao-bo;
            return String(a.title||'').localeCompare(String(b.title||''));
        });
        const items = [];
        items.push({ type: 'notes', order: 0, title: 'Lesson Notes' });
        // One step per video SLOT (an English and a Swahili version of the same
        // slot are one step for the learner).
        hubLessonVideos(lesson).forEach((v, i) => { items.push({ type: 'video', order: 1 + i, title: v.title || ('Video ' + (i + 1)), id: v.id }); });
        quizzes.forEach((q,qi)=>{ items.push({ type: 'quiz', order: 100 + (Number(q.flowOrder)||qi), title: q.title || 'Lesson Quiz', quizId: q.id }); });
        if (hubSurveyConfig(lesson)) items.push({ type: 'survey', order: 1000, title: 'Temperament Survey' });
        items.sort((a,b)=>(a.order-b.order));
        return items;
    } catch(e){ return []; }
}
// The lesson flow strip: Notes -> Video 1 -> ... -> Quiz. Only the next
// unfinished step is open, so a learner can never skip the notes or jump to a
// video/quiz that comes later in the lesson.
function hubLessonFlowHtml(lesson, comp, data) {
    const items = hubLessonFlowOrder(lesson, data);
    if (!items.length) return '';
    const readDone = !!(comp && (comp.readDoneAt || comp.completedAt));
    const vStates = hubVideoStates(lesson, comp);
    const quizDone = !!(comp && (comp.quizPassedAt || comp.quizSkippedAt || (comp.quizBest != null && comp.quizBest >= 50)));
    const mediaDone = hubLessonMediaDone(lesson);
    const surveyDone = hubSurveyDone(comp);
    const hasQuizzes = items.some(it => it.type === 'quiz');
    let current = true;   // the first unfinished step is the only open one
    const rows = items.map(it => {
        let done = false, locked = false, label = it.title;
        if (it.type === 'notes') done = readDone;
        else if (it.type === 'video') {
            const vs = vStates.find(v => v.id === it.id) || vStates[0];
            done = !!(vs && vs.done);
            if (vs && vs.state === 'locked') locked = true;
        } else if (it.type === 'quiz') {
            done = quizDone;
            if (!mediaDone) locked = true;
        } else if (it.type === 'survey') {
            done = surveyDone;
            if (!readDone || !mediaDone || (hasQuizzes && !quizDone)) locked = true;
        }
        const isCurrent = !done && !locked && current;
        if (isCurrent) current = false;
        const icon = done ? '✅' : (isCurrent ? (it.type === 'survey' ? '📝' : '▶') : '🔒');
        const stateTxt = done ?
            (typeof appLang === 'function' && appLang() === 'sw' ? 'Imesimamisha' : 'Done')
            : (isCurrent ?
                (typeof appLang === 'function' && appLang() === 'sw' ? 'Inafunguliwa sasa' : 'Open now')
                : (locked ?
                    (typeof appLang === 'function' && appLang() === 'sw' ? 'Iliifungiwa — fungua hatua iliyopanda' : 'Locked — finish the step above first')
                    : (typeof appLang === 'function' && appLang() === 'sw' ? 'Iliifungiwa' : 'Locked')));
        const color = done ? 'var(--success)' : (isCurrent ? 'var(--accent)' : 'var(--text-muted)');
        const action = (it.type === 'quiz' && isCurrent)
            ? ` <button class="btn btn-primary btn-sm" onclick="event.stopPropagation();hubGoToQuiz('${esc(it.quizId)}')" style="padding:3px 10px;font-size:11px;">${typeof appLang === 'function' && appLang() === 'sw' ? 'Piga Msaada' : 'Take Quiz'}</button>`
            : ((it.type === 'survey' && (isCurrent || done))
                ? ` <button class="btn btn-primary btn-sm" onclick="event.stopPropagation();hubSurveyStartFromFlow()" style="padding:3px 10px;font-size:11px;">${surveyDone ? (typeof appLang === 'function' && appLang() === 'sw' ? 'Tazama Matokeo' : 'View Results') : (typeof appLang === 'function' && appLang() === 'sw' ? 'Anza Mchakato' : 'Start Survey')}</button>`
                : '');
        return `<div style="display:flex;align-items:center;gap:8px;padding:7px 10px;border:1px solid ${isCurrent ? 'var(--accent)' : 'var(--border)'};border-radius:8px;background:${isCurrent ? 'var(--bg-input)' : 'transparent'};">
            <span style="font-size:14px;">${icon}</span>
            <span style="font-weight:600;font-size:12px;flex:1;">${esc(label)}</span>
            <span style="font-size:10px;color:${color};font-weight:700;">${stateTxt}</span>${action}
        </div>`;
    }).join('');
    return `<div id="hub-lesson-flow" style="margin-bottom:14px;">
        <div style="font-size:11px;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:6px;">${typeof appLang === 'function' && appLang() === 'sw' ? 'Mchakato wa Somo — fungua hatua kwa msingi' : 'Lesson flow — work through the steps in order'}</div>
        <div style="display:flex;flex-direction:column;gap:6px;">${rows}</div>
    </div>`;
}
// ---- Temperament Survey (Lesson 7) ---------------------------------------
// Learner UI for the 80-question Yes/No survey. Questions, scoring and the
// summary are supplied by the server; this layer only collects answers in the
// admin-chosen layout (one-per-screen, paged, or all on one page) and renders
// the returned profile.
function hubSurveyConfig(lesson) {
    try {
        const s = lesson && lesson.survey;
        if (!s || s.enabled !== true) return null;
        if (s.type && s.type !== 'temperament') return null;
        const layout = ['single', 'paged', 'all'].indexOf(s.layout) >= 0 ? s.layout : 'single';
        const ps = parseInt(s.pageSize, 10);
        const pageSize = Number.isFinite(ps) ? Math.max(2, Math.min(20, ps)) : 10;
        return { type: 'temperament', layout: layout, pageSize: pageSize };
    } catch (e) { return null; }
}
function hubSurveyDone(comp) {
    return !!(comp && comp.temperamentResult && (comp.temperamentCompletedAt || comp.temperamentResult.completedAt));
}
function hubSurveyStepLocked(lesson, comp, data, dripMode) {
    if (!dripMode) return false;
    try {
        const readDone = !!(comp && (comp.readDoneAt || comp.completedAt));
        const mediaDone = (typeof hubLessonMediaDone === 'function') ? hubLessonMediaDone(lesson) : true;
        const quizzes = ((data && data.quizzes) || []).filter(q => q && String(q.lessonId) === String(lesson.id) && q.published !== false);
        const quizDone = !!(comp && (comp.quizPassedAt || comp.quizSkippedAt || (comp.quizBest != null && comp.quizBest >= 50)));
        return !readDone || !mediaDone || (quizzes.length > 0 && !quizDone);
    } catch (e) { return false; }
}
function hubSurveyPct(p) {
    const n = Number(p) || 0;
    return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
}
function hubSurveyFmtDate(iso) {
    try {
        const d = new Date(iso);
        if (!isNaN(d.getTime())) return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    } catch (e) {}
    return '';
}
function _hubSurveyMeId() {
    try {
        const u = JSON.parse(sessionStorage.getItem('currentUser') || '{}') || {};
        return String(u.studentId || u.username || '');
    } catch (e) { return ''; }
}
function _hubSurveyDraftKey(lessonId) {
    return 'hub-temperament-draft:' + _hubSurveyMeId() + ':' + String(lessonId);
}
function _hubSurveyLoadDraft(lessonId) {
    return safeGetLocal(_hubSurveyDraftKey(lessonId), null);
}
function _hubSurveySaveDraft(st) {
    if (!st) return;
    try { safeSetLocal(_hubSurveyDraftKey(st.lessonId), { answers: st.answers || {}, savedAt: Date.now() }); } catch (e) {}
}
function _hubSurveyClearDraft(lessonId) {
    try { localStorage.removeItem(_hubSurveyDraftKey(lessonId)); } catch (e) {}
}
function hubSurveyDraftCount(st) {
    try {
        const a = (st && st.answers) || {};
        let n = 0;
        for (const k of Object.keys(a)) if (a[k] === 'YES' || a[k] === 'NO') n++;
        return n;
    } catch (e) { return 0; }
}
function hubSurveyChoiceButtons(qid, selected, compact) {
    const yes = selected === 'YES';
    const no = selected === 'NO';
    const base = compact
        ? 'flex:0 0 auto;min-width:66px;padding:8px 12px;border-radius:8px;font-weight:800;font-size:12px;cursor:pointer;'
        : 'flex:1;min-width:120px;padding:13px 18px;border-radius:10px;font-weight:800;font-size:14px;cursor:pointer;';
    const yesStyle = base + 'border:2px solid ' + (yes ? 'var(--success)' : 'var(--border)') + ';background:' + (yes ? 'var(--success)' : 'var(--bg-input)') + ';color:' + (yes ? '#fff' : 'var(--text)') + ';';
    const noStyle = base + 'border:2px solid ' + (no ? '#dc2626' : 'var(--border)') + ';background:' + (no ? '#dc2626' : 'var(--bg-input)') + ';color:' + (no ? '#fff' : 'var(--text)') + ';';
    return `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <button type="button" onclick="hubSurveyAnswer(${Number(qid)}, 'YES')" style="${yesStyle}">✓ YES</button>
        <button type="button" onclick="hubSurveyAnswer(${Number(qid)}, 'NO')" style="${noStyle}">✗ NO</button>
    </div>`;
}
function hubSurveyIntroHtml(st, lang) {
    const cfg = st.cfg || {};
    const isSw = lang === 'sw';
    const layoutText = isSw
        ? (cfg.layout === 'single'
            ? 'Kila swali kwenye ukurasa'
            : (cfg.layout === 'all' ? 'Maswali yote kwenye ukurasa moja' : 'Kila ukurasa na maswali ' + cfg.pageSize))
        : (cfg.layout === 'single'
            ? 'One question per screen'
            : (cfg.layout === 'all' ? 'All 80 questions on one page' : 'Several questions per page (' + cfg.pageSize + ' per page)'));
    const draftN = hubSurveyDraftCount(st);
    const instructions = (st.config && st.config.instructions) || (isSw
        ? 'Jibu kila swali kwa juu au la juu kama unavyo kawaida (si jinsi unavyotaka kuwa). Kuna maswali 80. Ukipanua, profaili yako ya tabia itahesabiwa.'
        : 'Answer each question honestly with Yes or No based on how you usually are (not how you wish to be). There are 80 questions. When you finish, your temperament profile will be calculated automatically.');
    const tile = (icon, title, sub) => `<div style="padding:9px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg);"><div style="font-size:16px;">${icon}</div><div style="font-weight:700;font-size:12px;margin-top:2px;">${esc(title)}</div><div style="font-size:10px;color:var(--text-muted);margin-top:1px;">${esc(sub)}</div></div>`;
    const startBtnLabel = isSw ? 'Anza Mchakato →' : 'Start Survey →';
    const resumeBtnLabel = isSw ? 'Endesha Tena →' : 'Resume Survey →';
    const restartBtnLabel = isSw ? 'Anza Mwanzo' : 'Start Over';
    const savedDraftLabel = isSw ? 'Una mchanganyiko uliopangwa — <b>' : 'You have a saved draft — <b>';
    const savedDraftSuffix = isSw ? '<b> yaliyojibiwa.</b></div>' : '<b> answered.</b></div>';
    const resultSavedLabel = isSw ? 'Matokeo yako yamesimamishwa kwa faragha na uwezekano wa kuwa na mafanikio.' : 'Your result is saved privately with your lesson progress and you can view it again here later.';
    const headerLabel = isSw ? 'Somo 7 · Mchakato wa Tabia' : 'Lesson 7 · Temperament Survey';
    const headingLabel = isSw ? 'Jua tabia yako ya tabia' : 'Discover your temperament blend';
    return `<div style="border:1px solid var(--border);border-radius:12px;padding:18px;background:var(--bg-input);">
        <div style="font-size:10px;font-weight:800;letter-spacing:1px;color:var(--accent);text-transform:uppercase;">${esc(headerLabel)}</div>
        <h3 style="margin:6px 0 6px;font-size:22px;color:var(--text);">${esc(headingLabel)}</h3>
        <p style="margin:0 0 14px;font-size:13px;line-height:1.7;color:var(--text-muted);">${esc(instructions)}</p>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin-bottom:14px;">
            ${tile('📝', isSw ? 'Maswali 80' : '80 questions', isSw ? 'Majibu yote lazima' : 'All answers required')}
            ${tile('✓✗', isSw ? 'NDIO au LA' : 'Yes or No', isSw ? 'Hakuna sahihi au batili' : 'No right or wrong answers')}
            ${tile('⏱', isSw ? 'Dakika 10–15' : '10–15 minutes', isSw ? 'Chukua muda wako' : 'Take your time')}
            ${tile('✨', isSw ? 'Profaili ya Haraka' : 'Instant profile', isSw ? 'Asilimia + msaada' : 'Percentages + guidance')}
        </div>
        <!-- Prominent full-width start button — impossible to miss on mobile, no hunting -->
        ${draftN > 0 ? `<div style="margin-bottom:10px;"><div style="font-size:12px;color:var(--text-muted);margin-bottom:6px;">${esc(savedDraftLabel)}${draftN} of ${st.questions.length || 80}${esc(savedDraftSuffix)}<div style="display:flex;gap:8px;margin-top:9px;flex-wrap:wrap;"><button type="button" class="btn btn-primary" onclick="hubSurveyStart()" style="width:100%;font-size:16px;padding:14px 22px;background:var(--accent);color:#fff;border:none;border-radius:10px;font-weight:800;box-shadow:0 2px 10px rgba(0,0,0,0.15);">${esc(resumeBtnLabel)}</button> <button type="button" class="btn btn-outline" onclick="hubSurveyRestartDraft()" style="width:100%;font-size:14px;padding:12px 22px;margin-top:8px;border-radius:10px;">${esc(restartBtnLabel)}</button></div></div>` : `<button type="button" class="btn btn-primary" onclick="hubSurveyStart()" style="width:100%;font-size:16px;padding:16px 22px;margin-bottom:14px;background:var(--accent);color:#fff;border:none;border-radius:10px;font-weight:800;box-shadow:0 2px 10px rgba(0,0,0,0.15);">${esc(startBtnLabel)}</button>`}
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:14px;line-height:1.6;">Display: <b>${esc(layoutText)}</b> · Answer as you usually are most of the time, not as you wish you were.</div>
        <div style="font-size:11px;color:var(--text-muted);margin-top:12px;line-height:1.5;">${esc(resultSavedLabel)}</div>
    </div>`;
}

function hubSurveyLockedHtml() {
    return `<div style="border:1px dashed var(--border);border-radius:12px;padding:18px;background:var(--bg-input);">
        <div style="font-size:28px;">🔒</div>
        <div style="font-weight:700;margin:6px 0;font-size:14px;">Temperament Survey locked</div>
        <div style="font-size:12px;color:var(--text-muted);line-height:1.6;">Complete the earlier lesson steps first — the notes, lesson videos and quiz. The survey opens automatically once those steps are done.</div>
    </div>`;
}
function hubSurveyTakeHtml(st, lang) {
    const total = st.questions.length || 80;
    const answered = hubSurveyDraftCount(st);
    const pct = total ? Math.round(answered / total * 100) : 0;
    const cfg = st.cfg || {};
    const isSw = lang === 'sw';
    if (st.submitting) {
        return `<div style="border:1px solid var(--border);border-radius:12px;padding:18px;background:var(--bg-input);">
            <div style="padding:32px 14px;text-align:center;">
                <div style="font-size:30px;">⏳</div>
                <div style="font-weight:700;margin-top:8px;">${isSw ? 'Inateguleza majibu yako…' : 'Scoring your answers…'}</div>
                <div style="font-size:12px;color:var(--text-muted);margin-top:4px;">${isSw ? 'Inateguleza asilimia za tabia na muhtasari wako binafsi.' : 'Preparing your temperament percentages and personal summary.'}</div>
            </div>
        </div>`;
    }
    let bodyHtml = '', locationLabel = '';
    if (cfg.layout === 'all') {
        locationLabel = isSw ? 'Maswali yote kwenye ukurasa moja' : 'All questions on one page';
        const rows = st.questions.map(q => {
            const sel = st.answers[String(q.id)] || '';
            return `<div id="hub-survey-q-${esc(q.id)}" style="display:flex;gap:10px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid var(--border);">
                <div style="flex:1;min-width:240px;font-size:13px;line-height:1.6;color:var(--text);"><b style="color:var(--accent);">${esc(q.number)}.</b> ${esc(q.text)}</div>
                <div style="flex:0 0 auto;">${hubSurveyChoiceButtons(q.id, sel, true)}</div>
            </div>`;
        }).join('');
        bodyHtml = `<div style="max-height:560px;overflow-y:auto;padding:0 4px 0 0;">${rows}</div>
            <div style="display:flex;justify-content:flex-end;margin-top:12px;"><button type="button" class="btn btn-success" onclick="hubSurveySubmit()">${isSw ? 'Pigia Mchakato' : 'Submit Survey'}</button></div>`;
    } else if (cfg.layout === 'paged') {
        const pageSize = Math.max(2, Math.min(20, parseInt(cfg.pageSize, 10) || 10));
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        st.page = Math.max(0, Math.min(totalPages - 1, st.page || 0));
        const start = st.page * pageSize;
        const items = st.questions.slice(start, start + pageSize);
        const end = start + items.length;
        locationLabel = `Page ${st.page + 1} of ${totalPages} \u00b7 Questions ${start + 1}\u2013${end} of ${total}`;
        const rows = items.map(q => {
            const sel = st.answers[String(q.id)] || '';
            return `<div id="hub-survey-q-${esc(q.id)}" style="padding:11px 0;border-bottom:1px solid var(--border);">
                <div style="display:flex;gap:10px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;">
                    <div style="flex:1;min-width:230px;font-size:13.5px;line-height:1.6;color:var(--text);"><b style="color:var(--accent);">${esc(q.number)}.</b> ${esc(q.text)}</div>
                    <div style="flex:0 0 auto;">${hubSurveyChoiceButtons(q.id, sel, true)}</div>
                </div>
            </div>`;
        }).join('');
        bodyHtml = `<div>${rows}</div>
            <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap;margin-top:12px;">
                <button type="button" class="btn btn-outline" onclick="hubSurveyPagedNav(-1)" ${st.page <= 0 ? 'disabled' : ''}>${isSw ? '\u2190 Ukurasa iliyopita' : '\u2190 Previous Page'}</button>
                ${st.page < totalPages - 1
                    ? `<button type="button" class="btn btn-primary" onclick="hubSurveyPagedNav(1)">${isSw ? 'Ukurasa uja \u2192' : 'Next Page \u2192'}</button>`
                    : `<button type="button" class="btn btn-success" onclick="hubSurveySubmit()">${isSw ? 'Mwisho na Pigia Mchakato' : 'Finish & Submit Survey'}</button>`}
            </div>`;
    } else {
        locationLabel = isSw ? `Swali ${st.index + 1} of ${total}` : `Question ${st.index + 1} of ${total}`;
        const q = st.questions[st.index] || { id: '', number: st.index + 1, text: '' };
        const sel = st.answers[String(q.id)] || '';
        bodyHtml = `<div id="hub-survey-q-${esc(q.id)}" style="border:1px solid var(--border);border-radius:12px;padding:18px;background:var(--bg);margin-bottom:12px;">
                <div style="font-size:11px;font-weight:800;color:var(--accent);text-transform:uppercase;letter-spacing:.6px;">${isSw ? 'Swali' : 'Question'} ${esc(q.number)} of ${total}</div>
                <div style="font-size:17px;line-height:1.65;margin:10px 0 18px;color:var(--text);">${esc(q.text)}</div>
                ${hubSurveyChoiceButtons(q.id, sel, false)}
                <div style="font-size:11px;color:var(--text-muted);margin-top:12px;">${isSw ? 'Jibu lako litasimamishwa kwa mafanikio wakati unapanga.' : 'Your answer is saved automatically as you go.'}</div>
            </div>
            <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap;">
                <button type="button" class="btn btn-outline" onclick="hubSurveySingleNav(-1)" ${st.index <= 0 ? 'disabled' : ''}>${isSw ? '\u2190 Iliyopita' : '\u2190 Previous'}</button>
                <span style="font-size:11px;color:var(--text-muted);">${answered} of ${total} answered</span>
                ${st.index < total - 1
                    ? `<button type="button" class="btn btn-primary" onclick="hubSurveySingleNav(1)">${isSw ? 'Baadaye \u2192' : 'Next \u2192'}</button>`
                    : `<button type="button" class="btn btn-success" onclick="hubSurveySubmit()">${isSw ? 'Mwisho na Pigia Mchakato' : 'Finish & Submit Survey'}</button>`}
            </div>`;
    }
    return `<div style="border:1px solid var(--border);border-radius:12px;padding:16px;background:var(--bg-input);">
        <div style="display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:8px;">
            <div><div style="font-size:10px;font-weight:800;letter-spacing:1px;color:var(--accent);text-transform:uppercase;">${isSw ? 'Mchakato wa Tabia' : 'Temperament Survey'}</div><div style="font-size:12px;color:var(--text-muted);margin-top:2px;">${esc(locationLabel)}</div></div>
            <div style="font-size:12px;font-weight:700;color:var(--text);">${answered} / ${total} answered${answered === total ? ' \u2713' : ''}</div>
        </div>
        <div style="height:8px;background:var(--bg);border-radius:4px;overflow:hidden;margin-bottom:14px;"><div style="height:100%;width:${pct}%;background:linear-gradient(90deg,var(--accent),var(--success));transition:width .25s;"></div></div>
        ${bodyHtml}
    </div>`;
}
function _hubSurveyLearnerName() {
    try {
        const cu = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
        return String(cu && (cu.name || cu.username || cu.studentId || cu.id || 'Learner')).trim() || 'Learner';
    } catch (e) { return 'Learner'; }
}
function hubSurveyResultHtml(st, lang) {
    const r = st.result || {};
    const I = r.interpretation || {};
    const learner = _hubSurveyLearnerName();
    const isSw = lang === 'sw';
    const colors = { choleric: '#dc2626', sanguine: '#d97706', melancholic: '#6d28d9', phlegmatic: '#0f766e' };
    const cards = (Array.isArray(I.cards) && I.cards.length)
        ? I.cards
        : (Array.isArray(r.ranked) ? r.ranked.map(x => ({ key: x.name, name: x.name, raw: x.raw, percent: x.percent, title: '' })) : []);
    const cardsHtml = cards.map((c, idx) => {
        const key = String(c.key || '').toLowerCase();
        const color = colors[key] || 'var(--accent)';
        const p = Number(c.percent) || 0;
        const tag = idx === 0 ? (r.balanced ? 'BALANCED LEAD' : 'PRIMARY') : ((r.isBlended && idx === 1) ? 'SECONDARY' : '');
        return `<div style="border:1px solid ${idx === 0 ? color : 'var(--border)'};border-radius:10px;padding:11px 12px;background:var(--bg);">
            <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;">
                <div><div style="font-weight:800;font-size:13px;color:var(--text);">${esc(c.name || key)}${tag ? ` <span style="font-size:8px;font-weight:800;letter-spacing:.4px;color:${color};border:1px solid ${color};border-radius:4px;padding:1px 4px;vertical-align:middle;">${tag}</span>` : ''}</div>${c.title ? `<div style="font-size:10px;color:var(--text-muted);margin-top:1px;">${esc(c.title)}</div>` : ''}</div>
                <div style="font-size:20px;font-weight:800;color:${color};">${esc(hubSurveyPct(p))}%</div>
            </div>
            <div style="height:7px;background:var(--bg-input);border-radius:4px;overflow:hidden;margin:8px 0 5px;"><div style="height:100%;width:${Math.max(0, Math.min(100, p))}%;background:${color};border-radius:4px;"></div></div>
            <div style="font-size:10.5px;color:var(--text-muted);">Raw score: <b>${esc(c.raw != null ? c.raw : '')}</b> · Table 2 score: <b>${esc(hubSurveyPct(p))}%</b></div>
        </div>`;
    }).join('');
    const list = (arr) => (Array.isArray(arr) ? arr : []).map(x => `<li style="margin:4px 0;">${esc(x)}</li>`).join('');
    const section = (icon, title, text) => text ? `<div style="border:1px solid var(--border);border-radius:9px;padding:12px;background:var(--bg);">
        <div style="font-weight:800;font-size:12px;color:var(--accent);text-transform:uppercase;letter-spacing:.4px;">${icon} ${esc(title)}</div>
        <div style="font-size:13px;line-height:1.75;color:var(--text);margin-top:6px;">${esc(text)}</div>
    </div>` : '';
    const completed = hubSurveyFmtDate(st.completedAt || r.completedAt);
    return `<div style="border:1px solid var(--border);border-radius:12px;padding:18px;background:var(--bg-input);">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap;">
            <div style="font-size:10px;font-weight:800;letter-spacing:1px;color:var(--accent);text-transform:uppercase;">${isSw ? 'Profiles yako ya Tabia' : 'Your Temperament Profile'}</div>
            ${completed ? `<div style="font-size:10px;color:var(--text-muted);">${isSw ? 'Imekamilika' : 'Completed'} ${esc(completed)}</div>` : ''}
        </div>
        <h3 style="margin:6px 0 3px;font-size:23px;color:var(--text);line-height:1.25;">${esc(I.profileName || (isSw ? 'Mlinganyo wako wa Tabia' : 'Your Temperament Blend'))} <span style="font-size:12px;font-weight:600;color:var(--text-muted);">— ${esc(learner)}</span></h3>
        <div style="font-size:12.5px;color:var(--accent);font-weight:700;">${esc(I.subtitle || '')}</div>
        <p style="font-size:13.5px;line-height:1.75;color:var(--text);margin:10px 0 14px;">${esc(I.summary || '')}</p>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px;margin-bottom:8px;">${cardsHtml}</div>
        <div style="font-size:10.5px;color:var(--text-muted);line-height:1.5;margin-bottom:14px;">${esc(I.percentNote || '')}</div>
        ${Array.isArray(I.strengths) && I.strengths.length ? `<div style="border:1px solid var(--border);border-radius:9px;padding:12px;background:var(--bg);margin-bottom:10px;"><div style="font-weight:800;font-size:12px;color:var(--accent);text-transform:uppercase;letter-spacing:.4px;">⭐ ${isSw ? learner + ' Maendeleo' : esc(learner) + 's Strengths'}</div><ul style="margin:7px 0 0;padding-left:20px;font-size:13px;line-height:1.65;color:var(--text);">${list(I.strengths)}</ul></div>` : ''}
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;margin-bottom:10px;">
            ${section('💼', isSw ? 'Kwenye Kazi' : 'At Work', I.work)}
            ${section('🏠', isSw ? 'Familia na Mapenzi' : 'In Family & Relationships', I.family)}
            ${section('🚀', isSw ? 'Biashara' : 'In Business', I.business)}
            ${section('🪞', isSw ? 'Uzoefu wa Maana' : 'Self-Awareness', I.selfAwareness)}
        </div>
        ${section('🌱', isSw ? 'Maeneo ya Kuzuka' : 'Your Growth Edge', I.growth)}
        ${I.encouragement ? `<div style="margin:10px 0;padding:13px 14px;border-left:4px solid var(--accent);border-radius:8px;background:var(--bg);font-size:13.5px;line-height:1.7;font-style:italic;color:var(--text);"><b style="font-style:normal;">🌟 ${isSw ? 'Ustawi wa ' + learner : 'Encouragement for ' + learner}:</b> ${esc(I.encouragement)}</div>` : ''}
        ${Array.isArray(I.reflectionPrompts) && I.reflectionPrompts.length ? `<div style="border:1px solid var(--border);border-radius:9px;padding:12px;background:var(--bg);margin-bottom:10px;"><div style="font-weight:800;font-size:12px;color:var(--accent);text-transform:uppercase;letter-spacing:.4px;">💭 ${isSw ? 'Swali la Kufikiria' : 'Questions for Reflection'}</div><ul style="margin:7px 0 0;padding-left:20px;font-size:13px;line-height:1.65;color:var(--text);">${list(I.reflectionPrompts)}</ul></div>` : ''}
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;">
            <button type="button" class="btn btn-outline" onclick="hubSurveyRetake()">↻ ${isSw ? 'Taja Mchakato' : 'Retake Survey'}</button>
        </div>
        <div style="font-size:10.5px;color:var(--text-muted);margin-top:12px;line-height:1.5;">This survey is a self-reflection tool, not a clinical or psychological diagnosis. Your official percentages come from the survey's Table 2 conversion and are not expected to add up to 100%.</div>
    </div>`;
}
function hubSurveyRender() {
    const st = window._hubSurvey;
    const panel = document.getElementById('hub-survey-panel');
    if (!st || !panel) return;
    if (st.mode === 'result' && st.result) { panel.innerHTML = hubSurveyResultHtml(st, st.lang || 'en'); return; }
    if (st.mode !== 'take' && hubSurveyStepLocked(st.lesson, st.comp, st.data, st.dripMode) && !st.result) { panel.innerHTML = hubSurveyLockedHtml(); return; }
    if (st.mode === 'take') { panel.innerHTML = hubSurveyTakeHtml(st, st.lang || 'en'); return; }
    panel.innerHTML = hubSurveyIntroHtml(st, st.lang || 'en');
}
async function hubSurveyMount(lessonId, courseId, lesson, comp, dripMode, data) {
    const panel = document.getElementById('hub-survey-panel');
    if (!panel) return;
    const cfg = hubSurveyConfig(lesson);
    if (!cfg) { panel.innerHTML = ''; return; }
    panel.setAttribute('data-lesson-id', String(lessonId));
    let st = window._hubSurvey;
    if (st && String(st.lessonId) === String(lessonId) && Array.isArray(st.questions) && st.questions.length) {
        st.courseId = courseId; st.cfg = cfg; st.lesson = lesson; st.comp = comp; st.dripMode = !!dripMode; st.data = data;
        if (st.mode === 'take') { hubSurveyRender(); return; }
    }
    panel.innerHTML = '<div style="padding:18px;border:1px solid var(--border);border-radius:10px;background:var(--bg-input);text-align:center;color:var(--text-muted);font-size:13px;">Loading Temperament Survey…</div>';
    try {
        const headers = (typeof getAuthHeaders === 'function') ? getAuthHeaders() : {};
        const lang = (typeof appLang === 'function' ? appLang() : 'en') || 'en';
        const res = await fetch('/api/temperament-survey?lessonId=' + encodeURIComponent(lessonId) + '&lang=' + encodeURIComponent(lang), { headers: headers });
        const pay = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(pay.error || 'Unable to load the survey');
        const existing = pay.result || null;
        const draft = existing ? null : _hubSurveyLoadDraft(lessonId);
        st = {
            lessonId: String(lessonId), courseId: courseId, lesson: lesson, cfg: cfg,
            config: pay.config || cfg, questions: pay.questions || [],
            answers: (draft && draft.answers && typeof draft.answers === 'object') ? Object.assign({}, draft.answers) : {},
            index: 0, page: 0, mode: existing ? 'result' : 'intro', result: existing,
            completedAt: pay.completedAt || (existing && existing.completedAt) || null,
            dripMode: !!dripMode, comp: comp, data: data, submitting: false, _advTimer: null,
            lang: pay.lang || lang
        };
        if (draft && draft.answers) {
            if (cfg.layout === 'single') {
                const idx = st.questions.findIndex(q => !(st.answers[String(q.id)] === 'YES' || st.answers[String(q.id)] === 'NO'));
                st.index = idx >= 0 ? idx : 0;
            } else if (cfg.layout === 'paged') {
                const first = st.questions.findIndex(q => !(st.answers[String(q.id)] === 'YES' || st.answers[String(q.id)] === 'NO'));
                st.page = first >= 0 ? Math.floor(first / cfg.pageSize) : 0;
            }
        }
        window._hubSurvey = st;
        hubSurveyRender();
    } catch (e) {
        panel.innerHTML = `<div style="padding:18px;border:1px solid var(--border);border-radius:10px;background:var(--bg-input);font-size:13px;color:var(--text-muted);">⚠ ${esc((e && e.message) ? e.message : 'Unable to load the survey')} <button class="btn btn-outline btn-sm" style="margin-left:8px;" onclick="closeModal();viewHubLessonNote('${esc(lessonId)}','${esc(courseId)}')">Retry</button></div>`;
    }
}
function hubSurveyStart() {
    const st = window._hubSurvey;
    if (!st) return;
    try {
        if (st.mode !== 'result' && hubSurveyStepLocked(st.lesson, st.comp, st.data, st.dripMode)) { hubSurveyRender(); return; }
        st.mode = 'take'; st.submitting = false; hubSurveyRender();
        const p = document.getElementById('hub-survey-panel');
        if (p && p.scrollIntoView) { try { p.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {} }
    } catch (e) {
        console.error('hubSurveyStart error:', e);
        st.mode = 'intro';
        try { hubSurveyRender(); } catch (e2) {}
        showToast('Unable to open the Temperament Survey: ' + ((e && e.message) ? e.message : e), { type: 'danger' });
    }
}
function hubSurveyStartFromFlow() {
    const st = window._hubSurvey;
    if (!st) return;
    // If a result already exists, show it; otherwise start (or resume) the survey.
    if (st.mode === 'result' && st.result) { hubSurveyRender(); return; }
    hubSurveyStart();
    const p = document.getElementById('hub-survey-panel');
    if (p && p.scrollIntoView) { try { p.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {} }
}
function hubSurveyRestartDraft() {
    const st = window._hubSurvey;
    if (!st) return;
    st.answers = {}; st.index = 0; st.page = 0; st.mode = 'take'; st.submitting = false;
    _hubSurveyClearDraft(st.lessonId);
    hubSurveySaveDraft();
    hubSurveyRender();
}
function hubSurveySaveDraft() {
    const st = window._hubSurvey;
    if (st && st.mode === 'take') _hubSurveySaveDraft(st);
}
function hubSurveyAnswer(qid, val) {
    const st = window._hubSurvey;
    if (!st || st.submitting || st.mode !== 'take') return;
    const id = String(qid);
    st.answers[id] = (val === 'YES') ? 'YES' : 'NO';
    _hubSurveySaveDraft(st);
    const layout = st.cfg && st.cfg.layout ? st.cfg.layout : 'single';
    const panel = document.getElementById('hub-survey-panel');
    const body = panel && panel.closest ? panel.closest('.modal-body') : null;
    const scrollTop = body ? body.scrollTop : 0;
    if (layout === 'single') {
        const idx = st.questions.findIndex(q => String(q.id) === id);
        if (idx >= 0) st.index = idx;
        try { clearTimeout(st._advTimer); } catch (e) {}
        if (st.index < st.questions.length - 1) {
            st._advTimer = setTimeout(() => {
                const cur = window._hubSurvey;
                if (!cur || cur !== st || cur.mode !== 'take' || cur.cfg.layout !== 'single') return;
                if (String(cur.questions[cur.index] && cur.questions[cur.index].id) !== id) return;
                cur.index = Math.min(cur.questions.length - 1, cur.index + 1);
                hubSurveyRender();
            }, 180);
            hubSurveyRender();
        } else {
            hubSurveyRender();
        }
    } else {
        hubSurveyRender();
        if (body) body.scrollTop = scrollTop;
    }
}
function hubSurveySingleNav(delta) {
    const st = window._hubSurvey;
    if (!st || st.submitting) return;
    try { clearTimeout(st._advTimer); } catch (e) {}
    const total = st.questions.length || 0;
    st.index = Math.max(0, Math.min(Math.max(0, total - 1), (st.index || 0) + Number(delta || 0)));
    hubSurveyRender();
}
function hubSurveyPagedNav(delta) {
    const st = window._hubSurvey;
    if (!st || st.submitting) return;
    const pageSize = Math.max(2, Math.min(20, parseInt(st.cfg && st.cfg.pageSize, 10) || 10));
    const totalPages = Math.max(1, Math.ceil((st.questions.length || 0) / pageSize));
    st.page = Math.max(0, Math.min(totalPages - 1, (st.page || 0) + Number(delta || 0)));
    hubSurveyRender();
    const p = document.getElementById('hub-survey-panel');
    if (p && p.scrollIntoView) { try { p.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {} }
}
async function hubSurveySubmit() {
    const st = window._hubSurvey;
    if (!st || st.submitting || st.mode !== 'take') return;
    const missing = st.questions.filter(q => !(st.answers[String(q.id)] === 'YES' || st.answers[String(q.id)] === 'NO')).map(q => q.id);
    if (missing.length) {
        const firstId = missing[0];
        const firstQ = st.questions.find(q => String(q.id) === String(firstId));
        const idx = st.questions.findIndex(q => String(q.id) === String(firstId));
        if (st.cfg.layout === 'single') { st.index = idx >= 0 ? idx : 0; hubSurveyRender(); }
        else if (st.cfg.layout === 'paged') {
            const pageSize = Math.max(2, Math.min(20, parseInt(st.cfg.pageSize, 10) || 10));
            st.page = Math.floor((idx >= 0 ? idx : 0) / pageSize); hubSurveyRender();
        }
        showToast('Please answer all 80 questions — ' + missing.length + ' still remaining. Next unanswered: Question ' + ((firstQ && firstQ.number) || firstId) + '.', { type: 'warning', duration: 5000 });
        setTimeout(() => {
            try {
                const el = document.getElementById('hub-survey-q-' + firstId);
                if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            } catch (e) {}
        }, 60);
        return;
    }
    st.submitting = true; hubSurveyRender();
    try {
        const headers = (typeof getAuthHeaders === 'function') ? Object.assign({}, getAuthHeaders(), { 'Content-Type': 'application/json' }) : { 'Content-Type': 'application/json' };
        const res = await fetch('/api/temperament-survey', { method: 'POST', headers: headers, body: JSON.stringify({ lessonId: st.lessonId, answers: st.answers }) });
        const pay = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(pay.error || 'Unable to submit the survey');
        st.submitting = false;
        st.result = pay.result || null;
        st.completedAt = (pay.result && pay.result.completedAt) || new Date().toISOString();
        st.mode = 'result';
        _hubSurveyClearDraft(st.lessonId);
        if (pay.completion) {
            st.comp = pay.completion;
            if (st.data) {
                st.data.lessonCompletions = st.data.lessonCompletions || [];
                const i = st.data.lessonCompletions.findIndex(r => r && String(r.studentId) === String(pay.completion.studentId) && String(r.lessonId) === String(st.lessonId));
                if (i >= 0) st.data.lessonCompletions[i] = pay.completion; else st.data.lessonCompletions.push(pay.completion);
            }
        }
        try { if (typeof dripApplyMaps === 'function') dripApplyMaps(pay); } catch (e) {}
        try {
            const flowEl = document.getElementById('hub-lesson-flow');
            if (flowEl && st.comp) flowEl.outerHTML = hubLessonFlowHtml(st.lesson, st.comp, st.data || {});
        } catch (e) {}
        hubSurveyRender();
        showToast(pay.justCompleted ? '✓ Survey complete — your temperament profile is ready!' : '✓ Survey submitted — your temperament profile is ready!', { type: 'success', duration: 5000 });
        try {
            const p = document.getElementById('hub-survey-panel');
            if (p && p.scrollIntoView) p.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch (e) {}
    } catch (e) {
        st.submitting = false; hubSurveyRender();
        showToast((e && e.message) ? e.message : 'Unable to submit the survey', { type: 'danger', duration: 5000 });
    }
}
async function hubSurveyRetake() {
    const st = window._hubSurvey;
    if (!st) return;
    const msg = 'Retake the Temperament Survey? Your current result will be replaced when you submit your new answers.';
    let ok = true;
    try {
        if (typeof showConfirm === 'function') ok = await showConfirm('Retake Survey', msg);
        else if (typeof window.confirm === 'function') ok = window.confirm(msg);
    } catch (e) { ok = false; }
    if (!ok) return;
    try { clearTimeout(st._advTimer); } catch (e) {}
    st.result = null; st.completedAt = null; st.mode = 'intro'; st.answers = {}; st.index = 0; st.page = 0; st.submitting = false;
    _hubSurveyClearDraft(st.lessonId);
    hubSurveyRender();
}

function clearMediaPreview() {
    try { document.getElementById('media-file').value = ''; } catch {}
    const p = document.getElementById('media-preview'); if (p) { p.style.display = 'none'; p.innerHTML = ''; }
    const b = document.getElementById('media-upload-btn'); if (b) b.disabled = true;
    window._mediaUploadData = null;
}
async function submitMediaUpload() {
    try {
        if (!window._mediaUploadData) return showToast('Choose a file first.', { type: 'warning' });
        const title = document.getElementById('media-title')?.value.trim() || '';
        const r = await fetch('/api/media', { method: 'POST', headers: getAuthHeaders(), body: JSON.stringify({ dataUrl: window._mediaUploadData, title }) });
        const res = await r.json().catch(() => ({}));
        if (!r.ok) return showToast(res.error || 'Upload failed', { type: 'danger' });
        showToast('Media uploaded.', { type: 'success' });
        clearMediaPreview();
        const list = document.getElementById('media-my-list'); if (list) list.innerHTML = 'Your last uploaded file is saved. Open the Media tab again after refresh to see all saved records.';
        switchHubTab('media', document.querySelector('.hub-tab[data-tab=media]'));
    } catch (e) {
        console.error('media upload failed:', e);
        showToast('Upload failed: ' + (e && e.message ? e.message : e), { type: 'danger' });
    }
}

// ---- Lesson drip: ordered videos + lesson-quiz retry ---------------------
// A lesson's ordered list of videos. Lessons keep working with the single
// `videoUrl` they already have; staff can add more and they are served in the
// order shown. Each video gets a stable id so watch progress can be tracked
// per video rather than per lesson.
//
// A video may be tagged with a language. The English and Swahili versions of
// the SAME slot are ONE step for the learner: the slot's canonical id (the
// first variant's id) is what watch progress is recorded against, so watching
// either language completes the step and switching language never restarts it.
// lessonVideoSlots() lives in bundle.js (loaded first); it mirrors
// dripLessonVideos() on the server.
function hubLessonVideos(lesson, lang) {
    if (typeof lessonVideoSlots === 'function') return lessonVideoSlots(lesson, lang);
    return [];
}
function hubTrackableVideo(url) {
    const s = String(url || '').trim();
    if (!s) return false;
    return /vimeo\.com\/(?:video\/|channels\/[^\/]+\/)?\d+/i.test(s)
        || /youtube\.com\/(?:watch\?|embed\/|shorts\/)|youtu\.be\//i.test(s)
        || /\.(mp4|webm|ogg|mov|m4v)(\?.*)?$/i.test(s);
}
function hubVideoStates(lesson, comp, lang) {
    const progress = (comp && comp.videoProgress && typeof comp.videoProgress === 'object') ? comp.videoProgress : {};
    const list = hubLessonVideos(lesson, lang);
    const states = [];
    let prevDone = true;
    list.forEach(v => {
        const trackable = hubTrackableVideo(v.url);
        const p = progress[v.id] || {};
        const legacy = (v.id === 'V1') || Object.keys(progress).length === 0;
        const dur = Number(p.durationSecs) || (legacy ? Number(comp && comp.videoDurationSecs) || 0 : 0);
        const seen = Number(p.secs) || (legacy ? Number(comp && comp.videoSecs) || 0 : 0);
        const done = !trackable ? true : (!!p.doneAt || !!(legacy && comp && comp.videoDoneAt) || (dur > 0 && seen > 0 && seen >= dur * 0.9));
        states.push({ id: v.id, slot: v.slot, title: v.title, url: v.url, index: v.index, lang: v.lang, fallback: v.fallback, done, trackable, pct: dur > 0 ? Math.min(100, Math.round((seen / dur) * 100)) : (done ? 100 : 0), state: done ? 'done' : (prevDone ? 'open' : 'locked') });
        prevDone = done;
    });
    return states;
}
// Render the lesson's videos in order; only the current one gets a player.
function hubLessonVideosHtml(lesson, comp, opts) {
    const lang = (opts && opts.lang) || appLang();
    const states = hubVideoStates(lesson, comp, lang);
    if (!states.length) return '';
    const langNote = (v) => (v.fallback && v.lang === 'en')
        ? '<div style="font-size:10px;color:var(--text-muted);margin-top:2px;">Kiswahili version not available yet — showing English.</div>' : '';
    const rows = states.map(v => {
        if (v.state === 'open' && v.trackable) {
            return `<div style="border:1px solid var(--border);border-radius:12px;padding:14px;margin-bottom:12px;background:var(--bg-input);">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;">
                    <div style="font-weight:700;">🎬 ${esc(v.title || 'Video ' + v.index)}</div>
                    <span style="font-size:11px;color:var(--text-muted);">${v.pct > 0 ? v.pct + '% watched' : 'Watch to continue'}</span>
                </div>
                ${langNote(v)}
                <div style="max-width:720px;margin:0 auto;" data-hub-video-slot="${esc(v.id)}">${typeof embedVideo === 'function' ? embedVideo(v.url, { track: true }) : ''}</div>
            </div>`;
        }
        if (v.state === 'open') {
            return `<div style="border:1px solid var(--border);border-radius:12px;padding:14px;margin-bottom:12px;">
                <div style="font-weight:700;margin-bottom:8px;">🎬 ${esc(v.title || 'Video ' + v.index)}</div>
                ${langNote(v)}
                <a href="${esc(v.url)}" target="_blank" rel="noopener" class="btn btn-outline btn-sm">Open video link</a>
                <span style="font-size:11px;color:var(--text-muted);margin-left:8px;">Mark it watched from your lesson list once done.</span>
            </div>`;
        }
        if (v.state === 'done') {
            return `<div data-hub-done-video="1" data-video-url="${encodeURIComponent(v.url)}" style="display:flex;align-items:center;gap:8px;padding:10px 12px;margin-bottom:8px;border:1px solid var(--border);border-radius:10px;background:var(--bg-input);">
                <span style="color:var(--success);font-weight:700;">✓</span>
                <span style="font-weight:600;font-size:13px;">${esc(v.title || 'Video ' + v.index)}</span>
                <span style="font-size:11px;color:var(--success);margin-left:auto;">Watched</span>
                <button class="btn btn-outline btn-sm" onclick="hubReplayLessonVideo(this)" style="padding:3px 10px;font-size:11px;">▶ Rewatch</button>
            </div><div class="hub-replay-slot" style="margin:-2px 0 10px;"></div>`;
        }
        const prevTitle = (states[v.index - 2] && states[v.index - 2].title) || 'the previous video';
        return `<div style="display:flex;align-items:center;gap:8px;padding:12px;margin-bottom:8px;border:1px dashed var(--border);border-radius:10px;">
            <span style="font-size:16px;">🔒</span>
            <span style="font-weight:600;font-size:13px;color:var(--text-muted);">${esc(v.title || 'Video ' + v.index)}</span>
            <span style="font-size:11px;color:var(--text-muted);margin-left:auto;">Finish ${esc(prevTitle)} first</span>
        </div>`;
    }).join('');
    return `<div style="margin-bottom:18px;">${rows}</div>`;
}
function hubReplayLessonVideo(btn) {
    try {
        const row = btn && btn.closest ? btn.closest('[data-hub-done-video]') : null;
        if (!row) return;
        const slot = row.nextElementSibling && row.nextElementSibling.classList && row.nextElementSibling.classList.contains('hub-replay-slot') ? row.nextElementSibling : null;
        const url = decodeURIComponent(row.getAttribute('data-video-url') || '');
        if (!slot || !url || typeof embedVideo !== 'function') return;
        if (slot.innerHTML.trim()) {
            slot.innerHTML = '';
            btn.textContent = '▶ Rewatch';
        } else {
            slot.innerHTML = embedVideo(url, { track: false });
            btn.textContent = 'Close';
        }
    } catch (e) {}
}
// Failed lesson quiz: tell the learner how many attempts are left, offer the
// same quiz again, and let them continue anyway if they choose.
function hubLessonQuizAlertHtml(lesson, comp, data) {
    if (!comp) return '';
    const state = comp.quizState;
    if (!state || state === 'passed' || state === 'none') return '';
    const quizzes = (data.quizzes || []).filter(q => String(q.lessonId) === String(lesson.id) && q.published !== false);
    if (!quizzes.length) return '';
    const quiz = quizzes[0];
    const retries = Number(comp.quizRetriesLeft != null ? comp.quizRetriesLeft : 2);
    const used = Number(comp.quizAttemptsUsed || 0);
    if (state === 'overlooked') {
        return `<div style="border:1px solid var(--border);border-left:4px solid var(--warning,#f59e0b);border-radius:10px;padding:12px 14px;margin-bottom:14px;background:var(--bg-input);">
            <div style="font-weight:700;color:var(--warning,#f59e0b);">Quiz continued without a pass</div>
            <div style="font-size:12px;color:var(--text-muted);margin-top:4px;">You used ${used} attempt${used === 1 ? '' : 's'} and chose to continue. This lesson is complete; the next lesson follows after the scheduled break (if any).</div>
        </div>`;
    }
    const canRetry = state === 'retry' && retries > 0;
    return `<div style="border:1px solid #fca5a5;border-left:4px solid var(--danger,#dc2626);border-radius:10px;padding:14px;margin-bottom:14px;background:#fff5f5;">
        <div style="font-weight:700;color:var(--danger,#dc2626);">⚠️ You have not passed this lesson's Quiz yet</div>
        <div style="font-size:13px;margin-top:6px;line-height:1.5;">Your best score is <b>${comp.quizBest != null ? Math.round(comp.quizBest) + '%' : 'not recorded'}</b> (pass mark ${quiz.passMark || 50}%).
        ${canRetry ? `You have <b>${retries} attempt${retries === 1 ? '' : 's'}</b> remaining — the same questions are available again.` : 'You have used all your attempts.'}</div>
        <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;">
            ${canRetry ? `<button class="btn btn-primary btn-sm" onclick="hubRetryLessonQuiz('${esc(quiz.id)}')">🔁 Retry the Quiz (${retries} left)</button>` : ''}
            <button class="btn btn-outline btn-sm" onclick="hubOverlookLessonQuiz('${esc(String(lesson.id))}')">Continue to the next lesson anyway</button>
        </div>
    </div>`;
}
async function hubOverlookLessonQuiz(lessonId) {
    const u = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
    const sid = u.studentId || u.username;
    const ok = await showConfirm('Continue without passing?',
        'You can still retry this quiz later from the lesson. This lesson will be marked complete and your next lesson will unlock after the scheduled break (if any). Continue?');
    if (!ok) return;
    try {
        const data = await dripApi({ action: 'manual', studentId: sid, lessonId: String(lessonId), op: 'quiz-overlook', allow: true });
        if (data && data.completion) { _dripC[String(lessonId)] = data.completion; }
        if (Array.isArray(data && data.unlocks)) { _dripU = {}; data.unlocks.forEach(r => { if (r && r.lessonId) _dripU[r.lessonId] = r; }); }
        if (Array.isArray(data && data.completions)) { _dripC = {}; data.completions.forEach(r => { if (r && r.lessonId) _dripC[r.lessonId] = r; }); }
        closeModal();
        const nx = data && data.next;
        let msg = 'Continuing — this lesson is complete.';
        if (nx && nx.reason === 'pace' && nx.opensAtMs) msg += ' Your next lesson opens in ' + (typeof dripRemainingText === 'function' ? dripRemainingText(nx.opensAtMs - Date.now()) : 'a while') + '.';
        else if (nx && nx.reason === 'fees') msg += ' Clear the weekly fee target to unlock your next lesson.';
        else if (nx && nx.reason === 'open') msg += ' Your next lesson is now open.';
        else msg += ' Check your lesson list for the next step.';
        showToast(msg, { type: 'success' });
        invalidateStudentHubCache();
        const el = document.querySelector('.hub-tab.active');
        switchHubTab(_hubActiveTab || 'overview', el);
    } catch (e) { showToast('Could not continue just now: ' + (e && e.message), { type: 'danger' }); }
}
function hubRetryLessonQuiz(quizId) {
    try { closeModal(); } catch (e) {}
    if (typeof hubGoToQuiz === 'function') hubGoToQuiz(quizId);
    else location.hash = '#quiz-' + quizId;
}

function renderHubNotes(me, myCourses, myLessons, myNotes, data) {
    if (!myCourses.length) {
        return '<div class="card" style="text-align:center;padding:60px;color:var(--text-muted);"><div style="font-size:48px;margin-bottom:12px;">📄</div><h3 style="margin-bottom:8px;">No Notes Available</h3><p>Enroll in courses to access study notes.</p></div>';
    }
    const readLessons = safeGetLocal('read-lessons-' + me.id, {});
    const notesFilterKey = 'hub-notes-filter-' + me.id;
    const savedFilter = safeGetLocal(notesFilterKey, 'all');
    const validIds = myCourses.map(c => c.id);
    let defaultFilter = 'all';
    if (myCourses.length === 1) defaultFilter = myCourses[0].id;
    else if (_hubNotesPreselect && validIds.includes(_hubNotesPreselect)) defaultFilter = _hubNotesPreselect;
    else if (savedFilter && validIds.includes(savedFilter)) defaultFilter = savedFilter;
    else if (myCourses.length) defaultFilter = myCourses[0].id;
    _hubNotesPreselect = null;
    let html = `
        <div style="margin-bottom:16px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <input type="text" id="hub-notes-search" placeholder="🔍 Search notes..." oninput="filterHubNotes()" style="flex:1;min-width:200px;padding:10px 14px;border:1px solid var(--border);border-radius:8px;background:var(--bg-input);color:var(--text);font-size:13px;">
            <select id="hub-notes-filter" onchange="filterHubNotes()" style="padding:10px 14px;border:1px solid var(--border);border-radius:8px;background:var(--bg-input);color:var(--text);font-size:13px;">
                <option value="all">All Courses</option>
                ${myCourses.map(c => `<option value="${esc(c.id)}"${c.id === defaultFilter ? ' selected' : ''}>${esc(c.code)}</option>`).join('')}
            </select>
        </div>
        <div id="hub-notes-list">
    `;
    myCourses.forEach(course => {
        // The full lesson sequence of the course, so the learner always sees
        // the whole flow in order. Only the current step is open; the rest are
        // locked until the step before them is finished.
        const seq = hubDripCourseState(course, data.lessons || []);
        const seqIds = new Set(seq.list.map(l => String(l.id)));
        const extra = myLessons.filter(l => l.courseId === course.id && !seqIds.has(String(l.id)))
            .sort((a, b) => (a.order || 0) - (b.order || 0));
        const courseLessons = seq.list.concat(extra);
        const courseNotes = myNotes.filter(n => n.courseId === course.id);
        const lessonIds = courseLessons.map(l => l.id);
        const totalRead = courseLessons.filter(l => readLessons[l.id]).length;
        const progressPct = courseLessons.length ? Math.round((totalRead / courseLessons.length) * 100) : 0;
        html += `
            <div class="hub-note-course" data-course-id="${esc(course.id)}" style="margin-bottom:20px;">
                <div class="card" style="border-top:3px solid var(--accent);">
                    <div style="display:flex;justify-content:space-between;align-items:start;margin-bottom:12px;flex-wrap:wrap;gap:8px;">
                        <div>
                            <h3 style="color:var(--accent);margin:0 0 4px 0;">${esc(course.code)} — ${esc(course.name)}</h3>
                            <div style="color:var(--text-muted);font-size:12px;">${courseLessons.length} lesson${courseLessons.length !== 1 ? 's' : ''} · ${courseNotes.length} note${courseNotes.length !== 1 ? 's' : ''} · ${totalRead}/${courseLessons.length} read</div>
                        </div>
                        ${courseLessons.length ? `<div style="min-width:140px;">
                            <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px;">Progress: ${progressPct}%</div>
                            <div style="height:6px;background:var(--bg-input);border-radius:3px;overflow:hidden;">
                                <div style="height:100%;background:linear-gradient(90deg,var(--success),var(--accent));width:${progressPct}%;transition:width 0.3s;"></div>
                            </div>
                        </div>` : ''}
                    </div>
                    ${hubDripRoadmap(course, data.lessons || [])}
                    ${courseLessons.length ? `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;">${courseLessons.map(l => {
                        const lessonNote = courseNotes.find(n => n.lessonId === l.id);
                        const generalNotes = courseNotes.filter(n => !n.lessonId);
                        // Shown in the learner's language, with English as the fallback.
                        const content = (lessonNote ? locContent(lessonNote).text : '') || locDesc(l).text || locReference(l).text || '';
                        const readTime = estimateReadTime(content);
                        const isRead = readLessons[l.id];
                        // The server counts every video slot, so the card must agree.
                        const hasVideo = hubLessonVideos(l).length > 0;
        // The server is the authority: if the notes were read (or the lesson is
        // complete), or the video was already watched, this card must never say
        // "Read notes first" again. The device marker alone used to leave
        // watched video lessons looking locked.
        const _cc = (typeof _dripC !== 'undefined' && _dripC) ? _dripC[l.id] : null;
        const hasSurvey = !!hubSurveyConfig(l);
        const surveyDoneCard = hubSurveyDone(_cc);
        const serverRead = !!(_cc && (_cc.readDoneAt || _cc.completedAt));
        const serverWatched = !!(_cc && (
            _cc.videoDoneAt
            || (_cc.videoProgress && Object.keys(_cc.videoProgress).some(k => _cc.videoProgress[k] && _cc.videoProgress[k].doneAt))
            || (Number(_cc.videoDurationSecs) > 0 && Number(_cc.videoSecs) >= Number(_cc.videoDurationSecs) * 0.9)
        ));
        const videoLocked = hasVideo && !isRead && !serverRead && !serverWatched;
        // In-course drip: only the current step (and lessons already finished)
        // can be opened. Everything after it stays locked, so a learner can
        // never jump ahead and pick a later lesson to read or watch.
        const st = seq.states[String(l.id)] || 'free';
        const isCurrent = st === 'current';
        const isDone = st === 'done';
        const isOpen = st === 'free' || isCurrent || isDone;
        const lockTxt = st === 'waiting'
            ? 'Finish the previous step first'
            : (st === 'locked' ? 'Opens after the previous lesson' : '');
                        const badge = isDone
                            ? '<span style="background:rgba(22,163,74,.15);color:var(--success);font-size:9px;font-weight:700;padding:2px 7px;border-radius:4px;white-space:nowrap;">DONE</span>'
                            : (isCurrent ? '<span style="background:var(--accent);color:#fff;font-size:9px;font-weight:700;padding:2px 7px;border-radius:4px;white-space:nowrap;">CONTINUE HERE</span>' : '');
                        // Search finds a note in EITHER language.
                        const searchBlob = [l.title, l.titleSw, l.description, l.descriptionSw, lessonNote && lessonNote.title, lessonNote && lessonNote.titleSw, lessonNote && lessonNote.content, lessonNote && lessonNote.contentSw].filter(Boolean).join(' ').toLowerCase();
                        const lTitle = locTitle(l).text;
                        const lDesc = locDesc(l).text;
                        if (!isOpen) {
                            return `
                            <div class="hub-note-card" data-search="${esc(searchBlob)}" style="border:1px dashed var(--border);border-radius:10px;padding:14px;background:var(--bg-input);opacity:.75;cursor:not-allowed;">
                                <div style="display:flex;justify-content:space-between;align-items:start;gap:8px;margin-bottom:6px;">
                                    <div style="font-weight:600;font-size:14px;line-height:1.3;color:var(--text-muted);">🔒 ${esc(lTitle)}</div>
                                </div>
                                <div style="font-size:11px;color:var(--text-muted);">${lockTxt}</div>
                            </div>
                        `;
                        }
                        return `
                            <div class="hub-note-card" data-search="${esc(searchBlob)}" onclick="viewHubLessonNote('${l.id}','${esc(course.id)}')" style="border:1px solid ${isDone ? 'var(--success)' : (isCurrent ? 'var(--accent)' : 'var(--border)')};${isCurrent ? 'border-left:4px solid var(--accent);' : ''}border-radius:10px;padding:14px;cursor:pointer;transition:all 0.2s;background:var(--bg-card);" onmouseover="this.style.borderColor='var(--accent)';this.style.transform='translateY(-2px)';this.style.boxShadow='0 4px 12px rgba(0,0,0,0.08)';" onmouseout="this.style.borderColor='${isDone ? 'var(--success)' : (isCurrent ? 'var(--accent)' : 'var(--border)')}';this.style.transform='';this.style.boxShadow='';">
                                <div style="display:flex;justify-content:space-between;align-items:start;gap:8px;margin-bottom:6px;">
                                    <div style="font-weight:600;font-size:14px;line-height:1.3;">${isDone ? '✅' : isCurrent ? '▶' : hasSurvey ? '📝' : hasVideo ? '🎬' : '📖'} ${esc(lTitle)}</div>
                                    <div style="display:flex;gap:4px;align-items:center;flex-shrink:0;">${badge}${hasSurvey ? `<span style="background:#f3e8ff;color:#6b21a8;font-size:9px;font-weight:700;padding:2px 7px;border-radius:4px;white-space:nowrap;">${surveyDoneCard ? 'SURVEY ✓' : 'SURVEY'}</span>` : ''}${hasVideo ? '<span style="background:var(--accent);color:#fff;font-size:9px;font-weight:700;padding:2px 7px;border-radius:4px;white-space:nowrap;">VIDEO</span>' : ''}</div>
                                </div>
                                ${lDesc ? `<div style="color:var(--text-muted);font-size:12px;line-height:1.4;margin-bottom:8px;">${esc(lDesc.substring(0, 90))}${lDesc.length > 90 ? '...' : ''}</div>` : ''}
                                <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--text-muted);">
                                    <span>${hasSurvey ? (hasVideo ? '🎬 Video · 📝 Survey' : '📝 Temperament Survey') : (hasVideo ? '🎬 Video lesson' : '⏱ ' + readTime + ' min read')}</span>
                                    ${hasVideo ? (serverWatched ? '<button class="btn btn-outline btn-sm" onclick="event.stopPropagation();viewStudentLesson(\'' + l.id + '\')" style="padding:4px 12px;font-size:11px;font-weight:600;background:var(--bg-input);color:var(--text);border:1px solid var(--border);">▶ Rewatch</button> <span style="color:var(--success);font-size:10px;font-weight:700;">✓ Watched</span>' : (videoLocked ? '<span style="color:var(--text-muted);font-size:10px;">🔒 Read notes first</span>' : '<button class="btn btn-primary btn-sm" onclick="event.stopPropagation();viewStudentLesson(\'' + l.id + '\')" style="padding:4px 12px;font-size:11px;font-weight:600;">▶ Watch Now</button>')) : (hasSurvey ? `<span style="color:${surveyDoneCard ? 'var(--success)' : 'var(--accent)'};font-weight:700;">${surveyDoneCard ? '✓ Results saved' : 'Take survey →'}</span>` : (lessonNote ? '<span style="color:var(--success);">📄 Notes</span>' : '<span>No notes yet</span>'))}
                                </div>
                            </div>
                        `;
                    }).join('')}</div>` : '<div style="color:var(--text-muted);padding:12px;text-align:center;">No lessons published yet.</div>'}
                    ${courseNotes.filter(n => !n.lessonId).length ? `<div class="hub-note-general" style="margin-top:16px;padding-top:12px;border-top:1px solid var(--border);">
                        <h4 style="font-size:12px;color:var(--text-muted);margin-bottom:8px;text-transform:uppercase;letter-spacing:0.5px;">📄 General Notes</h4>
                        ${courseNotes.filter(n => !n.lessonId).map(n => `
                            <div class="hub-note-card event-item" data-search="${esc([n.title, n.titleSw, n.content, n.contentSw].filter(Boolean).join(' ').toLowerCase())}" onclick="viewHubNote('${n.id}')" style="cursor:pointer;padding:10px;border-radius:6px;margin-bottom:4px;" onmouseover="this.style.background='var(--bg-input)'" onmouseout="this.style.background=''">
                                <div style="display:flex;justify-content:space-between;align-items:center;">
                                    <span><b>${esc(locTitle(n).text)}</b></span>
                                    <span style="color:var(--text-muted);font-size:11px;">${formatDate(n.createdAt)}</span>
                                </div>
                            </div>
                        `).join('')}
                    </div>` : ''}
                </div>
            </div>
        `;
    });
    html += '</div>';
    html += '<div id="hub-notes-empty" style="display:none;text-align:center;padding:40px;color:var(--text-muted);">No notes match your search.</div>';
    return html;
}

function renderHubNotesSearch() { filterHubNotes(); }

function filterHubNotes() {
    const q = (document.getElementById('hub-notes-search')?.value || '').toLowerCase();
    const sel = document.getElementById('hub-notes-filter');
    const courseId = sel?.value || 'all';
    const me = _hubGetMe();
    if (sel && me && me.id) safeSetLocal('hub-notes-filter-' + me.id, courseId);
    let visibleCount = 0;
    document.querySelectorAll('.hub-note-course').forEach(courseEl => {
        const matchesCourse = courseId === 'all' || courseEl.dataset.courseId === courseId;
        let courseHasVisible = false;
        courseEl.querySelectorAll('.hub-note-card').forEach(card => {
            const matchesSearch = !q || (card.dataset.search || '').includes(q);
            const show = matchesCourse && matchesSearch;
            card.style.display = show ? '' : 'none';
            if (show) { courseHasVisible = true; visibleCount++; }
        });
        courseEl.querySelectorAll('.hub-note-general').forEach(g => {
            const anyVisible = g.querySelectorAll('.hub-note-card').length && [...g.querySelectorAll('.hub-note-card')].some(c => c.style.display !== 'none');
            g.style.display = anyVisible ? '' : 'none';
        });
        courseEl.style.display = courseHasVisible ? '' : 'none';
    });
    const emptyEl = document.getElementById('hub-notes-empty');
    if (emptyEl) emptyEl.style.display = visibleCount === 0 ? 'block' : 'none';
}

async function viewHubLessonNote(lessonId, courseId, opts) {
    const _silent = !!(opts && opts.silent);
    try {
        const data = await loadStudentHubData();
        let lesson = (data.lessons || []).find(l => String(l.id) === String(lessonId));
        if (!lesson) { try { lesson = await dbGet('lessons', lessonId); } catch {} }
        if (!lesson) { try { const all = await dbGetAll('lessons'); lesson = (all||[]).find(l=>String(l.id)===String(lessonId)); } catch {} }
        let course = (data.courses || []).find(c => String(c.id) === String(courseId));
        if (!course) { try { course = await dbGet('courses', courseId); } catch {} }
        let note = (data.notes || []).find(n => String(n.lessonId) === String(lessonId));
        if (!note) { try { const allN = await dbGetAll('notes'); note = (allN||[]).find(n=>String(n.lessonId)===String(lessonId)); } catch {} }
        // The Hub batch now ships note metadata and lesson metadata without the
        // long bodies. Fetch the one the learner actually opened, then keep the
        // existing fallback chain (note -> lesson description -> reference).
        if (note) {
            try { const fullNote = await dbGet('notes', note.id); if (fullNote) note = fullNote; else { const allN = await dbGetAll('notes'); const alt = (allN || []).find(n => String(n.lessonId) === String(lessonId)); if (alt) note = alt; } } catch { try { const allN = await dbGetAll('notes'); const alt = (allN || []).find(n => String(n.lessonId) === String(lessonId)); if (alt) note = alt; } catch {} }
        }
        if (lesson && !(note && note.content) && lesson.reference === undefined) {
            try { const fullLesson = await dbGet('lessons', lesson.id); if (fullLesson) lesson = fullLesson; } catch {}
        }
        if (!lesson) return showToast('Lesson not found — please refresh and try again (ID: ' + lessonId + ')', { type: 'danger' });
        const __viewer2 = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
        const __isStu = __viewer2.role === 'student';
        const __sid = __viewer2.studentId || __viewer2.username;
        // Course-sequence gate (outer): no lesson access until previous course completed or admin/owner override. Drip-per-lesson still applies within.
        if (__isStu) {
            try {
                const __cid = String(courseId || lesson.courseId || '');
                const access = await hubCourseAccess(_hubGetMe ? _hubGetMe() : (data.students||[]).find(s=>String(s.id)===String(__sid)||String(s.admissionNumber)===String(__sid)), data);
                if (access && access.locked && access.locked.has(__cid)) {
                    const reason = access.reasons && access.reasons[__cid];
                    return showToast(reason==='manual' ? '🔒 This course is locked by an administrator.' : '🔒 Complete the previous course(s) first to unlock this course and its lessons. Ask an admin/owner for a course override if needed.', { type:'warning', duration:6000 });
                }
            } catch(e){}
        }
        const dripMode = __isStu && typeof lessonMode === 'function' && lessonMode(lesson) === 'drip';
        const __visLive = (typeof lessonVisible === 'function' ? lessonVisible(lesson) : lesson.published !== false);
        if (!__visLive) {
            if (__isStu && dripMode && typeof ensureDripUnlocks === 'function') {
                try { await loadDripMaps(__sid); await ensureDripUnlocks(__sid, lesson.courseId); } catch {}
            }
            const __visNow = (typeof lessonVisible === 'function' ? lessonVisible(lesson) : lesson.published !== false);
            if (!__visNow && __isStu) {
                if (dripMode) {
                    let reason = '';
                    try {
                        const course = (data.courses || []).find(c => String(c.id) === String(lesson.courseId));
                        const courseLessons = (data.lessons || []).filter(l => String(l.courseId) === String(lesson.courseId) && lessonMode(l) === 'drip' && l.published !== false).sort((a, b) => (a.order || 0) - (b.order || 0));
                        const idx = courseLessons.findIndex(l => String(l.id) === String(lesson.id));
                        const prevL = idx > 0 ? courseLessons[idx - 1] : null;
                        const prevDone = prevL ? !!((typeof _dripC !== 'undefined' && _dripC && _dripC[prevL.id]) ? (_dripC[prevL.id].completedAt || '') : '') : true;
                        const feeOk = (typeof _hubFeeSnapshotOk === 'function') ? _hubFeeSnapshotOk() !== false : true;
                        const sameUnit = prevL ? hubDripSameUnit(prevL, lesson) : false;
                        if (!feeOk) reason = 'Your weekly fee target is not met yet. Clear the target to unlock this lesson.';
                        else if (!prevDone) reason = prevL ? 'Complete "' + (locTitle(prevL).text || 'the previous part') + '" first' + (sameUnit ? ' — the next part unlocks instantly, no waiting.' : ' (timed reading + 50% quiz).') : 'Finish the previous lesson first (timed reading + 50% quiz).';
                        else {
                            const pace = hubDripPace(course);
                            reason = sameUnit ? 'This is the next part of the same lesson — it unlocks instantly once the previous part is done.' : pace.ms === 0 ? 'Unlocks as soon as the previous lesson is completed.' : 'Allow ' + hubDripPaceLabel(course) + ' between lessons — it unlocks after the previous lesson completes and the pacing gap passes.';
                        }
                    } catch (e) { reason = ''; }
                    return showToast('🔗 This lesson is still locked. ' + (reason || 'Complete the previous lesson, keep fees current, and allow the course pacing gap.'), { type: 'warning', duration: 5000 });
                }
                return showToast('⏳ This lesson opens on ' + (typeof fmtPublishAt === 'function' ? fmtPublishAt(lesson.publishAt) : (lesson.publishAt || '')) + ' — please check back then.', { type: 'warning', duration: 5000 });
            }
        }

        // In-course drip: a lesson that is unlocked but sits BEHIND an
        // unfinished step must not be opened either. The learner works one
        // step at a time - notes -> video -> quiz -> next lesson.
        if (__isStu && dripMode && typeof hubDripCourseState === 'function') {
            try {
                const __course = (data.courses || []).find(c => String(c.id) === String(lesson.courseId));
                if (__course) {
                    const __st = hubDripCourseState(__course, data.lessons || []).states[String(lesson.id)];
                    if (__st === 'waiting') {
                        return showToast('🔒 Finish the earlier steps of this course first — the lessons are worked in order.', { type: 'warning', duration: 5000 });
                    }
                }
            } catch (e) {}
        }

        // Notes, lesson description and reference are shown in the learner's
        // language; English is the fallback when no Swahili copy exists.
        const content = (note ? locContent(note).text : '') || locDesc(lesson).text || locReference(lesson).text || 'No content available for this lesson yet.';
        const swHintHtml = (appLang() === 'sw' && note && locContent(note, 'sw').missing)
            ? '<div style="font-size:11px;color:var(--text-muted);font-style:italic;margin-bottom:8px;">Kiswahili version not available yet — showing English.</div>' : '';
        const readTime = estimateReadTime(content);
        const courseLessons = (data.lessons || []).filter(l => l.courseId === courseId && (typeof lessonVisible === 'function' ? lessonVisible(l) : l.published !== false)).sort((a, b) => (a.order || 0) - (b.order || 0));
        const currentIdx = courseLessons.findIndex(l => l.id === lessonId);
        // Number the lesson against the FULL course sequence (the same order
        // the learner sees in the Notes tab), not just the unlocked ones.
        let seqLabel = '';
        try {
            const _fc = (data.courses || []).find(c => String(c.id) === String(courseId));
            if (_fc && typeof hubDripCourseState === 'function') {
                const seq = hubDripCourseState(_fc, data.lessons || []);
                const si = seq.list.findIndex(l => String(l.id) === String(lessonId));
                if (si >= 0) seqLabel = `📖 Lesson ${si + 1} of ${seq.list.length}`;
            }
        } catch (e) {}
        const prevLesson = currentIdx > 0 ? courseLessons[currentIdx - 1] : null;
        const nextLesson = currentIdx >= 0 && currentIdx < courseLessons.length - 1 ? courseLessons[currentIdx + 1] : null;

        const currentUser = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
        const data2 = await loadStudentHubData();
        const me = (data2.students || []).find(s => s.id === currentUser.studentId || s.id === currentUser.username || s.email === currentUser.username || s.phone === currentUser.username);
        let dripReqSecs = 480, dripStartSecs = 0, dripReadDone = false, dripStateKnown = false;
        try { dripReqSecs = (typeof dripRequiredSecs === 'function') ? dripRequiredSecs(lesson, note) : 480; } catch { dripReqSecs = 480; }
        if (me) {
            // Reading is timed and recorded server-side for EVERY lesson, not only
            // sequenced ones - this is the signal that feeds course coverage.
            if (typeof loadDripMaps === 'function') {
                // Force a fresh read: a cached map could still show reading as
                // unfinished after the student has already finished it.
                try { await loadDripMaps(me.id, true); dripStateKnown = true; } catch (e) { dripStateKnown = false; }
            }
            // Ask the server to re-evaluate THIS lesson so the reading signal (and
            // therefore the video unlock) is authoritative, not cached.
            try {
                if (typeof evalLessonCompletion === 'function' && typeof lessonMode === 'function' && lessonMode(lesson) === 'drip') {
                    const _c = await evalLessonCompletion(me.id, lesson, { silent: true });
                    if (_c) dripStateKnown = true;
                }
            } catch (e) {}
            try {
                const dc = (typeof _dripC !== 'undefined' && _dripC) ? _dripC[lessonId] : null;
                dripStartSecs = (dc && dc.readSecs) || 0;
                dripReadDone = dripStartSecs >= dripReqSecs;
            } catch {}
            // Reading is complete either when the timer is met OR the server
            // already stamped this lesson's notes as read.
            try {
                const _dc2 = (typeof _dripC !== 'undefined' && _dripC) ? _dripC[lessonId] : null;
                if (_dc2 && _dc2.readDoneAt) dripReadDone = true;
            } catch {}
            if (!dripReadDone) {
                // Device-local marker, used only as the pre-existing "read before
                // video" gate for non-sequenced lessons.
                const readKey = 'read-lessons-' + me.id;
                const readLessons = safeGetLocal(readKey, {});
                readLessons[lessonId] = readLessons[lessonId] || Date.now();
                safeSetLocal(readKey, readLessons);
            }
        }

        const plainContent = (typeof noteContentToPlainText === 'function' ? noteContentToPlainText(content) : content);
        const contentHtml = (typeof noteContentToHtml === 'function' ? noteContentToHtml(content) : esc(content));
        const contentEscaped = esc(plainContent);
        const safeContent = contentEscaped.replace(/`/g, '\\`').replace(/\$/g, '\\$').replace(/\\/g, '\\\\');
        // The first video SLOT in the learner's language (English fallback).
        const _hubSlots = hubLessonVideos(lesson);
        const _videoSrcHub = _hubSlots.length ? (_hubSlots[0].url || '') : (lesson.videoUrl || lesson.video || lesson.videoLink || '');
        const _isStudentHub = !!(me && (!currentUser || currentUser.role === 'student' || String(currentUser.studentId || '') === String(me.id)));
        const _comp = (typeof _dripC !== 'undefined' && _dripC && _dripC[lessonId]) ? _dripC[lessonId] : null;
        // Ordered videos: only the first unfinished one gets a player.
        let videoHtml = hubLessonVideosHtml(lesson, _comp, { student: _isStudentHub });
        if (!hubLessonVideos(lesson).length && _videoSrcHub) videoHtml = `<div style="max-width:720px;margin:0 auto 20px;" id="drip-video-slot">${embedVideo(_videoSrcHub, { track: _isStudentHub })}</div>`;
        if (_videoSrcHub && hubLessonVideos(lesson).length && dripMode && !dripReadDone && dripStateKnown) videoHtml = `<div id="drip-video-slot" style="max-width:720px;margin:0 auto 20px;padding:28px 20px;text-align:center;border:1px dashed var(--border);border-radius:10px;background:var(--bg-input);"><div style="font-size:34px;">🔒</div><div style="font-weight:700;margin:6px 0;">Video unlocks after reading</div><div style="font-size:12px;color:var(--text-muted);">Lesson first, then video — keep these notes open for the required reading time.</div></div>`;
        const quizAlertHtml = _isStudentHub && dripMode ? hubLessonQuizAlertHtml(lesson, _comp, data) : '';
        const surveyCfg = hubSurveyConfig(lesson);
        const surveyPanelHtml = surveyCfg ? '<div id="hub-survey-panel" style="margin-top:20px;"></div>' : '';
        // In-course drip: show the lesson's own steps (notes -> videos -> quiz -> survey)
        // so the learner works them in order instead of picking freely.
        const flowHtml = (_isStudentHub && dripMode) ? hubLessonFlowHtml(lesson, _comp, data) : '';
        const html = `
            <div style="max-width:760px;margin:0 auto;">
                ${flowHtml}
                <div style="font-size:11px;color:var(--text-muted);margin-bottom:6px;text-transform:uppercase;letter-spacing:0.5px;">${esc(course?.code || '')} · ${esc(course?.name || '')}</div>
                <h2 style="color:var(--accent);margin:0 0 4px 0;font-size:24px;line-height:1.3;">${esc(locTitle(lesson).text)}</h2>
                <div style="display:flex;gap:12px;font-size:12px;color:var(--text-muted);margin-bottom:20px;flex-wrap:wrap;align-items:center;">
                    ${_videoSrcHub ? '<span style="background:var(--accent);color:#fff;padding:2px 8px;border-radius:4px;font-weight:700;font-size:10px;">🎬 VIDEO</span>' : ''}
                    ${surveyCfg ? '<span style="background:#f3e8ff;color:#6b21a8;padding:2px 8px;border-radius:4px;font-weight:700;font-size:10px;">📝 TEMPERAMENT SURVEY</span>' : ''}
                    <span>⏱ ${readTime} min read</span>
                    ${seqLabel || (currentIdx >= 0 ? `<span>📖 Lesson ${currentIdx + 1} of ${courseLessons.length}</span>` : '')}
                    ${note ? '<span style="color:var(--success);">📄 Study notes attached</span>' : ''}
                    ${_isStudentHub ? `<span id="drip-read-label" style="font-weight:700;color:var(--accent);">${dripReadDone ? '✓ Reading complete' : '📖 Reading time: 0m 0s / ' + Math.ceil(dripReqSecs / 60) + ' min required'}</span>` : ''}
                </div>
                ${_isStudentHub ? `<div style="margin:0 0 16px;"><div style="height:8px;background:var(--bg-input);border-radius:4px;overflow:hidden;"><div id="drip-read-bar" style="height:100%;width:${dripReadDone ? 100 : Math.min(100, Math.round(dripStartSecs / Math.max(1, dripReqSecs) * 100))}%;background:linear-gradient(90deg,var(--success),var(--accent));transition:width 0.5s;"></div></div></div>` : ''}
                ${swHintHtml}
                <div style="font-family:Georgia,'Times New Roman',serif;font-size:16px;line-height:1.85;color:var(--text);white-space:pre-line;padding:0 0 24px 0;border-bottom:1px solid var(--border);">${contentHtml}</div>
                ${videoHtml ? `<div style="margin-top:20px;">${videoHtml}</div>` : ''}
                ${quizAlertHtml ? `<div style="margin-top:16px;">${quizAlertHtml}</div>` : ''}
                ${surveyPanelHtml}
                <div style="display:flex;justify-content:space-between;gap:8px;margin-top:20px;flex-wrap:wrap;">
                    ${prevLesson ? `<button class="btn btn-outline" onclick="closeModal();viewHubLessonNote('${prevLesson.id}','${courseId}')" style="text-align:left;">← <span style="display:block;font-size:11px;opacity:0.7;">Previous</span><span style="font-weight:600;">${esc(locTitle(prevLesson).text)}</span></button>` : '<div></div>'}
                    ${nextLesson ? `<button class="btn btn-primary" onclick="closeModal();viewHubLessonNote('${nextLesson.id}','${courseId}')" style="text-align:right;">→ <span style="display:block;font-size:11px;opacity:0.8;">Next</span><span style="font-weight:600;">${esc(locTitle(nextLesson).text)}</span></button>` : '<div></div>'}
                </div>
            </div>
        `;

        // If this lesson's survey is already open and the learner is answering it,
        // never replace the modal or reset the survey back to its introduction.
        // Any background refresh (reading timer, server sync, etc.) only updates
        // the in-memory progress in that case.
        try {
            const _stActive = window._hubSurvey;
            const _ovActive = document.getElementById('modal-overlay');
            if (_stActive && String(_stActive.lessonId) === String(lessonId) && _stActive.mode === 'take'
                && _ovActive && _ovActive.classList.contains('active') && document.getElementById('hub-survey-panel')) {
                _stActive.comp = _comp || _stActive.comp;
                _stActive.lesson = lesson || _stActive.lesson;
                _stActive.data = data || _stActive.data;
                _stActive.dripMode = !!dripMode;
                return;
            }
        } catch (e) {}

        const noteId = note ? note.id : null;
        // For survey lessons: once reading is done, the green button should launch
        // the survey instead of closing the lesson. This removes the "nothing happens"
        // dead end after finishing the introduction.
        let _modalFooterBtn = '';
        if (surveyCfg && _isStudentHub && dripReadDone && !hubSurveyDone(_comp)) {
            _modalFooterBtn = '<button class="btn btn-success" onclick="hubSurveyStart()" style="width:100%;font-size:16px;padding:14px 22px;background:var(--accent);color:#fff;border:none;border-radius:10px;font-weight:800;box-shadow:0 2px 10px rgba(0,0,0,0.15);">➜ Start Survey →</button>';
        } else if (me && !dripReadDone) {
            _modalFooterBtn = '<button class="btn btn-outline" onclick="closeModal();">Close (reading timer pauses)</button>';
        } else {
            _modalFooterBtn = '<button class="btn btn-success" onclick="closeModal();renderStudentHub();">✓ Marked as Read</button>';
        }
        let _modalShown = false;
        try {
            showModal('📖 ' + locTitle(lesson).text, html, `<button class="btn btn-outline" onclick="hubPrintNote()">🖨 Print</button> <button class="btn btn-outline" onclick="hubCopyNote(\`${safeContent}\`)">📋 Copy</button> ${noteId ? `<button class="btn btn-outline" onclick="downloadNote('${noteId}','pdf')">⬇ PDF</button>` : `<button class="btn btn-outline" onclick="hubDownloadText(\`${safeContent}\`,'${esc(locTitle(lesson).text)}')">⬇ PDF</button>`} ${_modalFooterBtn}`);
            _modalShown = true;
        } catch (modalErr) {
            console.error('viewHubLessonNote showModal error:', modalErr);
            const _ovM = document.getElementById('modal-overlay');
            _modalShown = !!(_ovM && _ovM.classList.contains('active') && document.getElementById('hub-survey-panel'));
        }
        if (!_modalShown) throw new Error('Unable to open the lesson');
        try {
        if (surveyCfg && _isStudentHub) {
            try { await hubSurveyMount(lessonId, courseId, lesson, _comp, dripMode, data); } catch (e) {}
        }
        // Video already visible (not gated behind reading) -> start watch tracking.
        const _refreshHubLesson = () => {
            try {
                const ov = document.getElementById('modal-overlay');
                if (ov && ov.classList.contains('active')) viewHubLessonNote(lessonId, courseId);
            } catch (e) {}
        };
        if (_isStudentHub && !(dripMode && !dripReadDone) && typeof bindLessonVideoTracking === 'function') {
            // Track whichever video is currently open (the first unfinished one).
            const _openVideo = hubVideoStates(lesson, _comp).find(v => v.state === 'open' && v.trackable);
            const _root = _openVideo ? document.querySelector('[data-hub-video-slot="' + _openVideo.id + '"]') : null;
            if (_openVideo && _root) { try { await bindLessonVideoTracking(lessonId, courseId, _root, _openVideo.id, _refreshHubLesson); } catch (e) {} }
        }
        // Drip timed-reading: 5s ticks while this note stays open & visible. Pauses in background.
        try { if (window._dripReadTimer) { clearInterval(window._dripReadTimer); window._dripReadTimer = null; } } catch {}
        if (me && !dripReadDone && typeof dripRecordRead === 'function') {
            let pending = 0, ticks = 0, finished = false;
            const reqS = dripReqSecs, sidH = me.id, lidH = lessonId, startS = dripStartSecs, vSrc = _videoSrcHub;
            window._dripReadTimer = setInterval(async () => {
                try {
                    const ov = document.getElementById('modal-overlay');
                    const bar = document.querySelector('#drip-read-bar');
                    if (!ov || !ov.classList.contains('active') || (!bar && !document.querySelector('#drip-video-slot'))) {
                        if (pending > 0) { const p = pending; pending = 0; try { await dripRecordRead(sidH, { id: lidH, courseId }, p); } catch {} }
                        clearInterval(window._dripReadTimer); window._dripReadTimer = null; return;
                    }
                    if (finished || document.visibilityState !== 'visible') return;
                    pending += 5; ticks++;
                    const cur = startS + ticks * 5;
                    if (bar) {
                        bar.style.width = Math.min(100, Math.round(cur / reqS * 100)) + '%';
                        const lbl = document.querySelector('#drip-read-label');
                        if (lbl) lbl.textContent = cur >= reqS ? '✓ Reading complete' : '📖 Reading time: ' + Math.floor(cur / 60) + 'm ' + (cur % 60) + 's / ' + Math.ceil(reqS / 60) + ' min required';
                    }
                    if (ticks % 6 === 0 && pending > 0) { const p = pending; pending = 0; try { await dripRecordRead(sidH, { id: lidH, courseId }, p); } catch {} }
                    if (cur >= reqS) {
                        finished = true;
                        if (pending > 0) { const p = pending; pending = 0; try { await dripRecordRead(sidH, { id: lidH, courseId }, p); } catch {} }
                        try { const rk = 'read-lessons-' + sidH; const o = safeGetLocal(rk, {}); o[lidH] = Date.now(); safeSetLocal(rk, o); } catch {}
                        if (bar) bar.style.width = '100%';
                        const lbl2 = document.querySelector('#drip-read-label');
                        if (lbl2) lbl2.textContent = '✓ Reading complete';
                        try { clearInterval(window._dripReadTimer); window._dripReadTimer = null; } catch {}
                        showToast('✓ Notes complete — ' + (vSrc ? 'video unlocked! 🎬' : (hubSurveyConfig(lesson) ? 'now take the Temperament Survey! 📝' : 'now take the quiz! 📝')));
                        let ddNow = null, lzNow = null;
                        if (typeof evalLessonCompletion === 'function') { try { ddNow = await loadStudentHubData(); lzNow = (ddNow.lessons || []).find(x => String(x.id) === String(lidH)); if (lzNow) await evalLessonCompletion(sidH, lzNow, { silent: true }); } catch {} }
                        try { if (!ddNow) ddNow = await loadStudentHubData(); if (!lzNow) lzNow = (ddNow.lessons || []).find(x => String(x.id) === String(lidH)); } catch {}
                        const dcNow = (typeof _dripC !== 'undefined' && _dripC) ? (_dripC[lidH] || _comp) : _comp;
                        const liveLesson = lzNow || lesson;
                        const liveSurveyCfg = hubSurveyConfig(liveLesson);
                        // Update the flow strip and survey panel in place. A survey-only
                        // lesson must never re-render/replace the open modal here: that
                        // used to reset the survey back to its introduction and could
                        // surface a false "Error opening note" toast.
                        if (liveSurveyCfg) {
                            try {
                                if (lzNow && dripMode) {
                                    const flowEl = document.getElementById('hub-lesson-flow');
                                    if (flowEl) {
                                        const tmpFlow = document.createElement('div');
                                        tmpFlow.innerHTML = hubLessonFlowHtml(lzNow, dcNow, ddNow || data);
                                        const freshFlow = tmpFlow.querySelector('#hub-lesson-flow');
                                        if (freshFlow) flowEl.replaceWith(freshFlow);
                                    }
                                }
                                const stNow = window._hubSurvey;
                                if (stNow && String(stNow.lessonId) === String(lidH) && document.getElementById('hub-survey-panel')) {
                                    stNow.comp = dcNow || stNow.comp;
                                    stNow.lesson = liveLesson || stNow.lesson;
                                    stNow.data = ddNow || stNow.data || data;
                                    stNow.dripMode = !!dripMode;
                                    if (stNow.mode !== 'take') hubSurveyRender();
                                }
                            } catch (e) {}
                        }
                        const liveQuizzes = ((ddNow && ddNow.quizzes) || (data && data.quizzes) || []).filter(q => q && String(q.lessonId) === String(lidH) && q.published !== false);
                        const liveVideos = (typeof hubLessonVideos === 'function') ? hubLessonVideos(liveLesson) : [];
                        const surveyOnlyLesson = !!(liveSurveyCfg && !liveVideos.length && !liveQuizzes.length);
                        // Auto-advance: on a survey-only lesson, once reading is done, start
                        // the survey automatically instead of asking the learner to find a
                        // Start Survey button.
                        if (surveyOnlyLesson) {
                            const stAuto = window._hubSurvey;
                            if (stAuto && String(stAuto.lessonId) === String(lidH) && stAuto.mode === 'intro') {
                                stAuto.mode = 'take';
                                stAuto.submitting = false;
                                hubSurveyRender();
                            }
                        }
                        // Refresh the lesson so Video 1 / Quiz (when present) is now the open
                        // step below the notes. Survey-only lessons are updated in place above;
                        // never replace the modal while a survey is actively being answered, and
                        // never let a background refresh raise a false "Error opening note".
                        if (!surveyOnlyLesson) {
                            try {
                                const surveyActive = !!(window._hubSurvey && String(window._hubSurvey.lessonId) === String(lidH) && window._hubSurvey.mode === 'take');
                                const ov2 = document.getElementById('modal-overlay');
                                if (ov2 && ov2.classList.contains('active') && !surveyActive) await viewHubLessonNote(lidH, courseId, { silent: true });
                            } catch (e) {}
                        }
                    }
                } catch {}
            }, 5000);
        }
        } catch (setupErr) {
            console.error('viewHubLessonNote setup error:', setupErr);
            // The lesson modal is already on screen. Make sure its survey panel is
            // still mounted so optional video-tracking/timer setup can never block
            // or reset the survey.
            if (surveyCfg && _isStudentHub) {
                try { await hubSurveyMount(lessonId, courseId, lesson, _comp, dripMode, data); } catch (e) {}
            }
        }
    } catch (err) {
        console.error('viewHubLessonNote error:', err);
        if (!_silent) showToast('Error opening note', { type: 'danger' });
    }
}

async function viewHubNote(noteId) {
    try {
        const data = await loadStudentHubData();
        let note = (data.notes || []).find(n => n.id === noteId);
        if (!note) return showToast('Note not found', { type: 'danger' });
        if (note.content === undefined) {
            try { const fullNote = await dbGet('notes', note.id); if (fullNote) note = fullNote; } catch {}
        }
        const course = (data.courses || []).find(c => c.id === note.courseId);
        const nTitle = locTitle(note).text;
        const nContent = locContent(note).text;
        const readTime = estimateReadTime(nContent || '');
        const nPlain = (typeof noteContentToPlainText === 'function' ? noteContentToPlainText(nContent || '') : (nContent || ''));
        const nHtml = (typeof noteContentToHtml === 'function' ? noteContentToHtml(nContent || '') : esc(nContent || ''));
        const safeContent = esc(nPlain).replace(/`/g, '\\`').replace(/\$/g, '\\$').replace(/\\/g, '\\\\');
        const swHintHtml = (appLang() === 'sw' && locContent(note, 'sw').missing)
            ? '<div style="font-size:11px;color:var(--text-muted);font-style:italic;margin-bottom:8px;">Kiswahili version not available yet — showing English.</div>' : '';
        const html = `
            <div style="max-width:760px;margin:0 auto;">
                <div style="font-size:11px;color:var(--text-muted);margin-bottom:6px;text-transform:uppercase;letter-spacing:0.5px;">${esc(course?.code || '')} · ${esc(course?.name || '')}</div>
                <h2 style="color:var(--accent);margin:0 0 4px 0;font-size:24px;line-height:1.3;">${esc(nTitle)}</h2>
                <div style="display:flex;gap:12px;font-size:12px;color:var(--text-muted);margin-bottom:20px;flex-wrap:wrap;">
                    <span>⏱ ${readTime} min read</span>
                    <span>📅 ${formatDate(note.createdAt)}</span>
                </div>
                ${swHintHtml}
                <div style="font-family:Georgia,'Times New Roman',serif;font-size:16px;line-height:1.85;color:var(--text);white-space:pre-line;">${nHtml}</div>
            </div>
        `;
        showModal('📄 ' + nTitle, html, `<button class="btn btn-outline" onclick="hubPrintNote()">🖨 Print</button> <button class="btn btn-outline" onclick="hubCopyNote(\`${safeContent}\`)">📋 Copy</button> <button class="btn btn-outline" onclick="downloadNote('${note.id}','pdf')">⬇ PDF</button>`);
    } catch (err) {
        console.error('viewHubNote error:', err);
        showToast('Error opening note', { type: 'danger' });
    }
}

function hubDownloadText(content, title) {
    const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${title}</title>
<style>body{font-family:'Segoe UI',Arial,sans-serif;margin:40px;color:#1e293b;line-height:1.8;white-space:pre-line;}@media print{body{margin:20px;}}</style></head><body>${content}</body></html>`;
    const w = window.open('', '_blank');
    w.document.write(html);
    w.document.close();
    setTimeout(() => { w.focus(); w.print(); }, 300);
    showToast('Opening PDF print dialog...');
}
function hubPrintNote() {
    const content = document.querySelector('.modal-content, .modal-body, [class*="modal"]');
    window.print();
}

function hubCopyNote(content) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(content).then(() => showToast('📋 Copied to clipboard!')).catch(() => fallbackCopy(content));
    } else {
        fallbackCopy(content);
    }
}

function fallbackCopy(text) {
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        showToast(ok ? '📋 Copied!' : 'Copy failed', { type: ok ? 'success' : 'danger' });
    } catch {
        showToast('Copy not supported', { type: 'danger' });
    }
}

(function rebuildNavWithLatest() {
    function tryRebuild() {
        if (typeof buildNavigation !== 'function') return false;
        const session = sessionStorage.getItem('currentUser');
        if (!session) return false;
        try {
            const user = JSON.parse(session);
            if (user && user.role) {
                buildNavigation(user);
                return true;
            }
        } catch {}
        return false;
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(tryRebuild, 100));
    } else {
        setTimeout(tryRebuild, 100);
    }
    setTimeout(tryRebuild, 500);
    setTimeout(tryRebuild, 1500);
})();

let _hubLastRetakeStatuses = {};
function _hubCheckRetakeAlerts() {
    try {
        const currentUser = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
        const data = studentHubCache;
        if (!data) return;
        const me = (data.students || []).find(s => s.id === currentUser.studentId || s.id === currentUser.username || s.email === currentUser.username || s.phone === currentUser.username);
        if (!me) return;
        const myRequests = (data.retakeRequests || []).filter(r => r.studentId === me.id);
        for (const r of myRequests) {
            const prev = _hubLastRetakeStatuses[r.id];
            if (prev && prev !== 'approved' && r.status === 'approved') {
                showToast('🎉 Your retake request has been APPROVED! A supplementary exam has been scheduled.', { type: 'success', duration: 8000 });
            } else if (prev && prev !== 'rejected' && r.status === 'rejected') {
                showToast('❌ Your retake request was not approved.' + (r.adminNote ? ' Reason: ' + r.adminNote : ''), { type: 'danger', duration: 6000 });
            }
            _hubLastRetakeStatuses[r.id] = r.status;
        }
    } catch {}
}
let _hubSSE = null;
let _hubPollInterval = null;
let _hubTimestampInterval = null;
let _hubLastUpdate = Date.now();
let _hubRenderDebounce = null;
const _hubRelevantStores = ['notes','lessons','courses','enrollments','alumniEnrollments','exams','examRegistrations','quizzes','quizRegistrations','submissions','students','alumni','payments','attendance','grades','retakeRequests','meetings','waivers','events','seating','courseCompletions','lessonCompletions','feeAgreements','studyCenters'];

function _hubIsActive() {
    const el = document.getElementById('screen-student-hub');
    return el && el.classList.contains('active') && !document.hidden;
}

// Targeted, debounced refresh for live updates. Instead of wiping the whole Hub
// cache and re-fetching every store on each event (or every 30 seconds), only
// the store(s) that actually changed are fetched and merged in place.
function _hubQueueStoreRefresh(stores) {
    if (!studentHubCache) {
        if (_hubIsActive()) _hubDebouncedRender();
        return;
    }
    const list = (Array.isArray(stores) ? stores : [stores]).filter(s => _hubRelevantStores.includes(s));
    if (!list.length) return;
    list.forEach(s => _hubRefreshPending.add(s));
    if (_hubRefreshTimer || _hubRefreshInFlight) return;
    _hubRefreshTimer = setTimeout(() => { _hubRefreshTimer = null; _hubRunStoreRefresh(); }, 250);
}
async function _hubRunStoreRefresh() {
    if (_hubRefreshInFlight) { _hubRefreshAgain = true; return; }
    if (!_hubRefreshPending.size) return;
    if (!studentHubCache) {
        _hubRefreshPending.clear();
        if (_hubIsActive()) _hubDebouncedRender();
        return;
    }
    const stores = Array.from(_hubRefreshPending);
    _hubRefreshPending.clear();
    _hubRefreshInFlight = true;
    try {
        const notesFull = stores.includes('notes') && !!studentHubCache._hubNotesFull;
        const batchStores = stores.filter(s => !(s === 'notes' && notesFull));
        const patch = {};
        if (batchStores.length) {
            const batch = await dbGetBatch(batchStores);
            if (batch && typeof batch === 'object') {
                Object.keys(batch).forEach(k => {
                    if ((k === '_hubNotesFull' || batchStores.includes(k)) && batch[k] !== undefined) patch[k] = batch[k];
                });
            }
        }
        if (notesFull) {
            try {
                const fullNotes = await dbGetAll('notes');
                if (Array.isArray(fullNotes)) { patch.notes = fullNotes; patch._hubNotesFull = true; }
            } catch (e) {}
        }
        if (!studentHubCache) return;
        Object.assign(studentHubCache, patch);
        studentHubCache.loadedAt = Date.now();
        if (batchStores.includes('lessons') || batchStores.includes('lessonCompletions')) {
            try { if (typeof buildLessonCoverIndex === 'function') studentHubCache._lessonCoverIdx = buildLessonCoverIndex(studentHubCache.lessons || [], studentHubCache.lessonCompletions || []); } catch (e) {}
        }
        if (batchStores.includes('studyCenters')) {
            try { _hubCenterRegionCache = null; _hubSeedCenterRegions(studentHubCache); } catch (e) {}
        }
        _hubComputedCache = null;
        _hubComputed = null;
        // Avoid persisting full note bodies to localStorage; metadata-only
        // caches stay small and are still saved for fast reopening.
        if (!studentHubCache._hubNotesFull) _hubSaveToLS(studentHubCache);
        _hubRefreshFailures = 0;
        if (_hubIsActive()) _hubDebouncedRender();
        if (_hubIsActive() && stores.includes('retakeRequests')) setTimeout(_hubCheckRetakeAlerts, 100);
    } catch (e) {
        _hubRefreshFailures++;
        if (_hubRefreshFailures < 3) {
            stores.forEach(s => _hubRefreshPending.add(s));
            if (!_hubRefreshTimer) _hubRefreshTimer = setTimeout(() => { _hubRefreshTimer = null; _hubRunStoreRefresh(); }, 1500 * _hubRefreshFailures);
        } else {
            _hubRefreshFailures = 0;
            invalidateStudentHubCache();
            if (_hubIsActive()) _hubDebouncedRender();
        }
    } finally {
        _hubRefreshInFlight = false;
        if (_hubRefreshPending.size && !_hubRefreshTimer) {
            _hubRefreshTimer = setTimeout(() => { _hubRefreshTimer = null; _hubRunStoreRefresh(); }, _hubRefreshAgain ? 50 : 250);
        }
        _hubRefreshAgain = false;
    }
}

function hubVideoPlaying() {
    try {
        const vids = document.querySelectorAll('video, audio');
        for (const v of vids) {
            if (!v.paused && !v.ended && v.currentTime > 0) return true;
        }
    } catch {}
    return false;
}
function _hubDebouncedRender() {
    if (_hubRenderDebounce) clearTimeout(_hubRenderDebounce);
    _hubRenderDebounce = setTimeout(() => {
        if (_hubModalOpen || document.querySelector('.modal, .modal-overlay, [class*="modal"]:not(.hidden)')) {
            return;
        }
        // Never tear down a playing video: data is refreshed in place and the
        // render waits for the pause/ended event.
        if (hubVideoPlaying()) {
            try {
                document.querySelectorAll('video, audio').forEach(v => {
                    if (!v.paused && !v.dataset.hubResume) {
                        v.dataset.hubResume = '1';
                        v.addEventListener('pause', () => { delete v.dataset.hubResume; _hubDebouncedRender(); }, { once: true });
                        v.addEventListener('ended', () => { delete v.dataset.hubResume; _hubDebouncedRender(); }, { once: true });
                    }
                });
            } catch {}
            return;
        }
        if (typeof renderStudentHub === 'function') renderStudentHub();
        _hubRenderDebounce = null;
    }, 400);
}

function _updateHubRefreshButton() {
    const pillText = document.getElementById('hub-live-text');
    const pillDot = document.getElementById('hub-live-dot');
    if (pillText) {
        const secs = Math.floor((Date.now() - _hubLastUpdate) / 1000);
        if (secs < 3) { pillText.textContent = 'Live'; if (pillDot) pillDot.style.background = '#4ade80'; }
        else if (secs < 60) { pillText.textContent = `${secs}s ago`; if (pillDot) pillDot.style.background = '#fbbf24'; }
        else { pillText.textContent = `${Math.floor(secs/60)}m ago`; if (pillDot) pillDot.style.background = '#f87171'; }
    }
}

function _hubHandleDbChange(e) {
    try {
        const { store } = JSON.parse(e.data || '{}');
        if (store === 'settings') {
            // Settings records drive the fee/content gates and announcement.
            // Drop their short-lived caches instead of re-fetching the Hub.
            _hubContentGateCache = null; _hubContentGateAt = 0;
            _hubFeeGateCache = null; _hubFeeGateAt = 0;
            return;
        }
        if (!_hubRelevantStores.includes(store)) return;
        if (studentHubCache) _hubQueueStoreRefresh([store]);
        else if (_hubIsActive()) _hubDebouncedRender();
        if (_hubIsActive()) {
            const labels = {
                grades: '📊 New grade posted',
                retakeRequests: '📋 Retake request updated',
                quizzes: '📋 New quiz available',
                lessons: '📖 New lesson published',
                notes: '📄 New note available',
                courses: '📚 Course updated'
            };
            if (typeof showToast === 'function' && labels[store]) {
                showToast(labels[store], { duration: 2000 });
            }
        }
    } catch (err) {}
}
function _hubBindLiveListeners() {
    if (_hubLiveListenersBound) return;
    _hubLiveListenersBound = true;
    document.addEventListener('visibilitychange', () => {
        if (!_hubIsActive()) return;
        if (document.visibilityState !== 'visible') return;
        const connected = typeof window.netSSEConnected === 'function' && window.netSSEConnected();
        if (connected && studentHubCache) {
            // The live stream kept this tab current while hidden; trust the
            // in-memory cache instead of forcing a full reload on every tab switch.
            studentHubCache.loadedAt = Date.now();
            _hubDebouncedRender();
        } else {
            invalidateStudentHubCache();
            _hubDebouncedRender();
        }
    });
    document.addEventListener('net:sse-open', (ev) => {
        if (!ev || !ev.detail || !ev.detail.reconnected) return;
        // Updates may have been missed while the stream was down: catch up once.
        if (studentHubCache) _hubQueueStoreRefresh(_hubRelevantStores);
        else if (_hubIsActive()) _hubDebouncedRender();
    });
}
function startHubLiveSync() {
    if (_hubSSE) { try { _hubSSE.close(); } catch {} _hubSSE = null; }
    if (_hubPollInterval) { clearInterval(_hubPollInterval); _hubPollInterval = null; }
    if (_hubTimestampInterval) { clearInterval(_hubTimestampInterval); _hubTimestampInterval = null; }

    _hubBindLiveListeners();

    // Polling is only a fallback for environments/browsers where the shared
    // SSE stream is unavailable or temporarily disconnected. When SSE is open
    // the server pushes changes and the reconnect event triggers one catch-up.
    _hubPollInterval = setInterval(() => {
        const connected = typeof window.netSSEConnected === 'function' && window.netSSEConnected();
        if (connected) return;
        if (_hubIsActive()) {
            if (studentHubCache) _hubQueueStoreRefresh(_hubRelevantStores);
            else _hubDebouncedRender();
        } else if (document.visibilityState !== 'hidden') {
            // Even when hub not active, keep cache fresh so next open is instant
            invalidateStudentHubCache();
        }
    }, 60000);

    _hubTimestampInterval = setInterval(_updateHubRefreshButton, 1000);

    try {
        _hubSSE = { close: function () { } };
        if (typeof netSSESubscribe === 'function') {
            netSSEconnect();
            netSSESubscribe('maintenance', (e) => {
                try { if (typeof handleMaintenancePush === 'function') handleMaintenancePush(JSON.parse(e.data || '{}').active); } catch {}
            });
            netSSESubscribe('db-change', _hubHandleDbChange);
        } else {
            const es = new EventSource('/api/events?token=' + encodeURIComponent(storedToken() || ''));
            es.addEventListener('maintenance', (e) => {
                try { if (typeof handleMaintenancePush === 'function') handleMaintenancePush(JSON.parse(e.data || '{}').active); } catch {}
            });
            es.addEventListener('db-change', _hubHandleDbChange);
            es.onerror = () => {
                try {
                    if (es.readyState === 2) setTimeout(startHubLiveSync, 5000);
                } catch (e) {}
            };
            _hubSSE = es;
        }
    } catch (err) {
        console.warn('Student Hub SSE unavailable, using polling only:', err);
    }
}

(function initHubLiveSync() {
    function go() { startHubLiveSync(); try { if (typeof startAnnouncementBanner === 'function') startAnnouncementBanner(); } catch(e){} }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', go);
    } else {
        go();
    }
})();

const _origRenderStudentHub = renderStudentHub;
renderStudentHub = async function() {
    _hubLastUpdate = Date.now();
    await _origRenderStudentHub.apply(this, arguments);
    _updateHubRefreshButton();
    try { if (typeof startAnnouncementBanner === 'function') startAnnouncementBanner(); if (typeof checkAnnouncementBanner === 'function') checkAnnouncementBanner(); } catch(e){}
};

if (typeof showModal === 'function') {
    const _origShowModal = showModal;
    window.showModal = function() { _hubModalOpen = true; return _origShowModal.apply(this, arguments); };
}
if (typeof closeModal === 'function') {
    const _origCloseModal = closeModal;
    window.closeModal = function() { _hubModalOpen = false; return _origCloseModal.apply(this, arguments); };
}


async function renderHubMusic(me, data) {
    const container = document.getElementById('hub-tab-music');
    if (!container) return;
    let regs = [];
    let assigns = [];
    let teachers = [];
    let classes = [];
    try {
        const batch = await (typeof dbGetBatch==='function' ? dbGetBatch(['musicRegistrations','musicAssignments','musicTeachers','musicClasses']) : Promise.resolve({})).catch(()=>({}));
        regs = batch.musicRegistrations || [];
        assigns = batch.musicAssignments || [];
        teachers = batch.musicTeachers || [];
        classes = batch.musicClasses || [];
    } catch(e){}
    const sid = me && (me.id || me.admissionNumber);
    const myRegs = (regs||[]).filter(r => r.studentId === sid || r.studentId === me?.id || r.studentId === me?.admissionNumber);
    const myAssign = (assigns||[]).find(a => ((a.studentId === sid || a.studentId === me?.id || a.studentId === me?.admissionNumber)) && a.active);
    const t = myAssign ? (teachers||[]).find(tt=>tt.id===myAssign.teacherId) : null;
    const cc = myAssign ? (classes||[]).find(cl=>cl.id===myAssign.classId) : null;
    let html = '<div style="margin-bottom:16px;"><h3 style="margin:0 0 8px 0;">🎸 Music Classes</h3><p style="color:var(--text-muted);margin:0;">Music is tied to the Music course. Students can only submit registration requests; Admin/Coordinator approves and designates. By default 1 class/teacher.</p></div>';
    if (myAssign) {
        html += '<div class="card"><div class="card-header"><h4>My Music Assignment</h4></div><div class="card-body"><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;"><div><div style="color:var(--text-muted);font-size:12px;">Status</div><div style="font-weight:600;color:var(--success);">Assigned</div></div><div><div style="color:var(--text-muted);font-size:12px;">Teacher</div><div>'+escapeHtml((t&&t.name)||myAssign.teacherId||'-')+'</div></div><div><div style="color:var(--text-muted);font-size:12px;">Class</div><div>'+escapeHtml((cc&&cc.name)||myAssign.classId||'-')+' '+((cc&&cc.subClass)?'('+cc.subClass+')':'')+'</div></div><div><div style="color:var(--text-muted);font-size:12px;">Assigned</div><div>'+(myAssign.assignedAt?new Date(myAssign.assignedAt).toLocaleDateString():'')+'</div></div></div></div></div>';
    } else if (myRegs.find(r=>r.status==='pending')) {
        html += '<div class="card"><div class="card-body" style="text-align:center;color:var(--text-muted);">Your music registration request is pending approval.</div></div>';
    } else if (myRegs.find(r=>r.status==='approved')) {
        html += '<div class="card"><div class="card-body" style="text-align:center;color:var(--text-muted);">Your registration was approved. Awaiting assignment by Admin/Coordinator.</div></div>';
    } else if (myRegs.find(r=>r.status==='rejected')) {
        html += '<div class="card"><div class="card-body" style="text-align:center;color:var(--danger);">Your registration was rejected.</div></div>';
    } else {
        html += '<div class="card"><div class="card-body" style="text-align:center;"><p style="color:var(--text-muted);margin-bottom:12px;">You have not submitted a music registration request yet.</p><button class="btn btn-primary" onclick="if(typeof submitMusicRegistration===\'function\'){submitMusicRegistration();try{showToast(\'Request submitted\');}catch(e){}setTimeout(()=>{try{if(typeof renderHubMusic===\'function\'){var mm=(typeof _hubGetMe===\'function\')?_hubGetMe():me; renderHubMusic(mm,(typeof _hubData!==\'undefined\')?_hubData:{});}}catch(e){}},900);}">Submit Music Registration Request</button></div></div>';
    }
    html += '<div class="card" style="margin-top:16px;"><div class="card-header"><h4>Music Course</h4></div><div class="card-body"><p style="color:var(--text-muted);">Music is tied to the Music course. Notes are readable like other courses; theory is downloadable where provided.</p></div></div>';
    container.innerHTML = html;
}
