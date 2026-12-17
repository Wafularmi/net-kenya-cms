const E = require('./drip-engine');

function makeDb(over = {}) {
  return Object.assign({
    settings: [{ key: 'lessonPacing', value: { default: { value: 0, unit: 'days' } } }],
    students: [{ id: 'S1', name: 'Learner', status: 'active' }],
    alumni: [], courses: [], enrollments: [], lessons: [], notes: [],
    lessonCompletions: [], lessonUnlocks: [], submissions: [], grades: [],
    quizzes: [], exams: [], questionBank: [], payments: [], waivers: [], feeAgreements: []
  }, over);
}
// A course with an instant pace so the chain is not held back by pacing.
function fastCourse(id = 'C1') {
  return { id, name: 'Course', dripDaysBetween: 0 };
}
function lesson(id, order, extra = {}) {
  return Object.assign({ id, courseId: 'C1', order, title: 'Lesson ' + order, releaseMode: 'drip', published: true }, extra);
}
function comp(sid, lid, extra = {}) {
  return Object.assign({ id: 'LC-' + sid + '-' + lid, studentId: sid, lessonId: lid, courseId: 'C1', readSecs: 0, requiredSecs: 0 }, extra);
}
function unlock(sid, lid) {
  return { id: 'LU-' + sid + '-' + lid, studentId: sid, lessonId: lid, courseId: 'C1', unlockedAt: new Date().toISOString(), by: 'drip' };
}

let fails = 0;
function ok(label, cond, extra) {
  if (cond) console.log('  PASS  ' + label);
  else { fails++; console.log('  FAIL  ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); }
}

// ---------- 1. chain advances one step at a time ----------
console.log('\n1) chain advances one step at a time');
{
  const db = makeDb({
    courses: [fastCourse()],
    lessons: [lesson('L1', 1), lesson('L2', 2), lesson('L3', 3)],
    notes: [{ id: 'N1', lessonId: 'L1', content: 'Some notes for lesson one' }],
  });
  E.dripSweep(db, 'S1', 'C1');
  ok('first lesson unlocked', db.lessonUnlocks.length === 1 && db.lessonUnlocks[0].lessonId === 'L1', db.lessonUnlocks);

  // Learner reads L1 -> L1 completes, L2 opens
  db.lessonCompletions.push(comp('S1', 'L1', { readSecs: 999, requiredSecs: 15, readDoneAt: new Date().toISOString(), completedAt: new Date().toISOString() }));
  E.dripSweep(db, 'S1', 'C1');
  ok('L2 opens only after L1 is finished', db.lessonUnlocks.some(u => u.lessonId === 'L2') && !db.lessonUnlocks.some(u => u.lessonId === 'L3'), db.lessonUnlocks.map(u => u.lessonId));
}

// ---------- 2. no skipping: a stale unlock must not open a later lesson ----------
console.log('\n2) stale unlock / gap does not let the chain skip ahead');
{
  const db = makeDb({
    courses: [fastCourse()],
    lessons: [lesson('L1', 1), lesson('L2', 2), lesson('L3', 3)],
    notes: [{ id: 'N1', lessonId: 'L1', content: 'notes' }],
    // L2 was unlocked before but never finished (the residue case)
    lessonUnlocks: [unlock('S1', 'L1'), unlock('S1', 'L2')],
    lessonCompletions: [comp('S1', 'L1', { readSecs: 999, requiredSecs: 15, readDoneAt: new Date().toISOString(), completedAt: new Date().toISOString() })],
  });
  E.dripSweep(db, 'S1', 'C1');
  ok('L3 stays locked while L2 is unfinished', !db.lessonUnlocks.some(u => u.lessonId === 'L3'), db.lessonUnlocks.map(u => u.lessonId));

  // now L2 finishes -> L3 opens
  db.lessonCompletions.push(comp('S1', 'L2', { readSecs: 999, requiredSecs: 15, readDoneAt: new Date().toISOString(), completedAt: new Date().toISOString() }));
  E.dripSweep(db, 'S1', 'C1');
  ok('L3 opens once L2 is finished', db.lessonUnlocks.some(u => u.lessonId === 'L3'), db.lessonUnlocks.map(u => u.lessonId));
}

// ---------- 3. lesson media gate (notes -> video -> quiz) ----------
console.log('\n3) lesson quiz waits for notes + video');
{
  const db = makeDb({
    courses: [fastCourse()],
    lessons: [lesson('L1', 1, { videos: [{ id: 'V1', title: 'Video 1', url: 'https://example.com/a.mp4', required: true }] })],
    notes: [{ id: 'N1', lessonId: 'L1', content: 'notes content here' }],
  });
  ok('no completion -> media not done', E.dripLessonMediaDone(db, 'S1', db.lessons[0]) === false);
  db.lessonCompletions.push(comp('S1', 'L1', { readSecs: 999, requiredSecs: 15, readDoneAt: new Date().toISOString() }));
  ok('notes read but video not watched -> still not done', E.dripLessonMediaDone(db, 'S1', db.lessons[0]) === false);
  db.lessonCompletions[0].videoProgress = { V1: { secs: 100, durationSecs: 100, doneAt: new Date().toISOString() } };
  ok('notes + video watched -> done', E.dripLessonMediaDone(db, 'S1', db.lessons[0]) === true);
}

// ---------- 4. a lesson with no content never blocks its quiz ----------
console.log('\n4) empty lesson never blocks');
{
  const db = makeDb({ courses: [{ id: 'C1' }], lessons: [lesson('L1', 1)], notes: [] });
  ok('empty lesson -> media considered done', E.dripLessonMediaDone(db, 'S1', db.lessons[0]) === true);
}

// ---------- 5. course step: only the first unfinished lesson is current ----------
console.log('\n5) course step states');
{
  const db = makeDb({
    courses: [fastCourse()],
    lessons: [lesson('L1', 1), lesson('L2', 2), lesson('L3', 3)],
    lessonUnlocks: [unlock('S1', 'L1'), unlock('S1', 'L2'), unlock('S1', 'L3')],
    lessonCompletions: [
      comp('S1', 'L1', { completedAt: new Date().toISOString() }),
      comp('S1', 'L3', { completedAt: new Date().toISOString() })
    ],
  });
  const st = E.dripCourseStep(db, 'S1', 'C1');
  ok('L1 done', st.states.L1 === 'done', st.states);
  ok('L2 is the current step', st.states.L2 === 'current', st.states);
  ok('current id points at L2', st.currentId === 'L2', st.currentId);
  ok('L3 marked done (completed work is never hidden)', st.states.L3 === 'done', st.states);
}

// ---------- 6. non-drip lessons are never gated ----------
console.log('\n6) immediate lessons are not drip-gated');
{
  const db = makeDb({
    courses: [fastCourse()],
    lessons: [lesson('L1', 1, { releaseMode: 'immediate' }), lesson('L2', 2)],
    notes: [{ id: 'N1', lessonId: 'L1', content: 'notes' }],
  });
  ok('immediate lesson -> media done', E.dripLessonMediaDone(db, 'S1', db.lessons[0]) === true);
}

// ---------- 7. deleted lessons never satisfy the chain ----------
console.log('\n7) orphan completion rows do not open a later lesson');
{
  const db = makeDb({
    courses: [fastCourse()],
    lessons: [lesson('L1', 1), lesson('L2', 2)],
    notes: [{ id: 'N1', lessonId: 'L1', content: 'notes' }],
    lessonUnlocks: [unlock('S1', 'L1'), unlock('S1', 'DELETED')],
    lessonCompletions: [comp('S1', 'DELETED', { completedAt: new Date().toISOString() })],
  });
  E.dripSweep(db, 'S1', 'C1');
  ok('L2 stays locked (the completed lesson no longer exists)', !db.lessonUnlocks.some(u => u.lessonId === 'L2'), db.lessonUnlocks.map(u => u.lessonId));
}

// ---------- 8. full lesson flow: notes -> V1 -> V2 -> quiz -> break -> next lesson ----------
console.log('\n8) full lesson flow ends with quiz, then paced break, then next lesson');
{
  const paceDays = 2;
  const db = makeDb({
    courses: [{ id: 'C1', name: 'Course', dripDaysBetween: paceDays }],
    lessons: [
      lesson('L1', 1, {
        videoUrl: 'https://example.com/video1.mp4',
        videos: [{ id: 'V2', title: 'Video 2', url: 'https://example.com/video2.mp4', required: true, slot: 2 }]
      }),
      lesson('L2', 2)
    ],
    notes: [{ id: 'N1', lessonId: 'L1', content: 'Lesson one notes for the learner to read carefully before anything else.' }],
    quizzes: [{ id: 'Q1', lessonId: 'L1', courseId: 'C1', published: true, passMark: 50 }],
    questionBank: [{ id: 'q1', lessonId: 'L1', answer: 'a' }]
  });
  E.dripSweep(db, 'S1', 'C1');
  ok('only Lesson 1 is open at the start', db.lessonUnlocks.some(u => u.lessonId === 'L1') && !db.lessonUnlocks.some(u => u.lessonId === 'L2'));

  db.lessonCompletions.push(comp('S1', 'L1', { readSecs: 5 }));
  let c = E.dripEvalCompletion(db, 'S1', db.lessons[0]);
  ok('partial reading is not enough for video/quiz', E.dripLessonReadDone(db, 'S1', db.lessons[0]) === false && E.dripLessonMediaDone(db, 'S1', db.lessons[0]) === false);

  c.readSecs = 9999;
  c = E.dripEvalCompletion(db, 'S1', db.lessons[0]);
  let vs = E.dripVideoStates(db.lessons[0], c);
  ok('after notes, Video 1 is open and Video 2 is locked', E.dripLessonReadDone(db, 'S1', db.lessons[0]) && E.dripLessonMediaDone(db, 'S1', db.lessons[0]) === false && vs[0].state === 'open' && vs[1].state === 'locked', vs);

  E.dripRecordVideoProgress(c, 'V1', 100, 100);
  c = E.dripEvalCompletion(db, 'S1', db.lessons[0]);
  vs = E.dripVideoStates(db.lessons[0], c);
  ok('after Video 1, Video 2 is open but quiz still waits', vs[0].state === 'done' && vs[1].state === 'open' && E.dripLessonMediaDone(db, 'S1', db.lessons[0]) === false && !c.completedAt, vs);

  E.dripRecordVideoProgress(c, 'V2', 100, 100);
  c = E.dripEvalCompletion(db, 'S1', db.lessons[0]);
  E.dripSweep(db, 'S1', 'C1');
  ok('after both videos, quiz is next and lesson is not complete without it', E.dripLessonMediaDone(db, 'S1', db.lessons[0]) === true && !c.completedAt && !db.lessonUnlocks.some(u => u.lessonId === 'L2'));

  db.submissions.push({ id: 'SUB1', quizId: 'Q1', studentId: 'S1', score: 40, status: 'fail' });
  c = E.dripEvalCompletion(db, 'S1', db.lessons[0]);
  E.dripSweep(db, 'S1', 'C1');
  ok('failed quiz keeps the lesson open for retry and next lesson locked', !c.completedAt && !db.lessonUnlocks.some(u => u.lessonId === 'L2'));

  db.submissions.push({ id: 'SUB2', quizId: 'Q1', studentId: 'S1', score: 60, status: 'pass' });
  c = E.dripEvalCompletion(db, 'S1', db.lessons[0]);
  ok('passing the quiz completes the lesson', !!c.completedAt, c);

  E.dripSweep(db, 'S1', 'C1');
  const nx = E.dripNextInfo(db, 'S1', 'C1', 'L1');
  ok('next lesson stays locked during the paced break', !db.lessonUnlocks.some(u => u.lessonId === 'L2') && nx.reason === 'pace' && nx.opensAtMs > Date.now() + 86400000, nx);

  const old = new Date(Date.now() - (paceDays + 1) * 86400000).toISOString();
  db.lessonUnlocks.find(u => u.lessonId === 'L1').unlockedAt = old;
  c.completedAt = old;
  E.dripSweep(db, 'S1', 'C1');
  ok('next lesson unlocks only after the break elapses', db.lessonUnlocks.some(u => u.lessonId === 'L2'));
}

// ---------- 9. overlooking a failed quiz still completes the lesson (anchors the break) ----------
console.log('\n9) quiz-overlook completion is stamped before the pacing sweep');
{
  const db = makeDb({
    courses: [{ id: 'C1', name: 'Course', dripDaysBetween: 2 }],
    lessons: [lesson('L1', 1), lesson('L2', 2)],
    notes: [{ id: 'N1', lessonId: 'L1', content: 'Lesson notes to read first.' }],
    quizzes: [{ id: 'Q1', lessonId: 'L1', courseId: 'C1', published: true, passMark: 50 }],
    submissions: [{ id: 'SUB1', quizId: 'Q1', studentId: 'S1', score: 30, status: 'fail' }],
    lessonUnlocks: [unlock('S1', 'L1')],
    lessonCompletions: [comp('S1', 'L1', { readSecs: 9999, requiredSecs: 15, readDoneAt: new Date().toISOString(), videoDoneAt: new Date().toISOString() })]
  });
  const c = db.lessonCompletions[0];
  c.quizSkippedAt = new Date().toISOString();
  const evaled = E.dripEvalCompletion(db, 'S1', db.lessons[0]);
  E.dripSweep(db, 'S1', 'C1');
  ok('overlooked quiz completes the lesson', !!evaled.completedAt && evaled.quizState === 'overlooked', evaled);
  ok('overlooked lesson still obeys the paced break', !db.lessonUnlocks.some(u => u.lessonId === 'L2') && E.dripNextInfo(db, 'S1', 'C1', 'L1').reason === 'pace');
}

// ---------- 10. parts of the same lesson unit open back-to-back ----------
console.log('\n10) same-unit parts unlock instantly; next unit waits for the break');
{
  const db = makeDb({
    courses: [{ id: 'C1', name: 'Course', dripDaysBetween: 2 }],
    lessons: [
      lesson('L1', 1, { title: 'Lesson 1' }),
      lesson('L1V1', 2, { title: 'Lesson 1 - Video 1' }),
      lesson('L2', 3, { title: 'Lesson 2' })
    ],
    notes: [{ id: 'N1', lessonId: 'L1', content: 'Lesson 1 notes' }]
  });
  E.dripSweep(db, 'S1', 'C1');
  db.lessonCompletions.push(comp('S1', 'L1', { readSecs: 9999, requiredSecs: 15, readDoneAt: new Date().toISOString(), completedAt: new Date().toISOString() }));
  E.dripSweep(db, 'S1', 'C1');
  ok('Lesson 1 Video 1 is a same-unit part and opens immediately', db.lessonUnlocks.some(u => u.lessonId === 'L1V1') && !db.lessonUnlocks.some(u => u.lessonId === 'L2'));

  db.lessonCompletions.push(comp('S1', 'L1V1', { readSecs: 9999, requiredSecs: 15, readDoneAt: new Date().toISOString(), completedAt: new Date().toISOString() }));
  E.dripSweep(db, 'S1', 'C1');
  ok('Lesson 2 waits for the paced break after the unit', !db.lessonUnlocks.some(u => u.lessonId === 'L2') && E.dripNextInfo(db, 'S1', 'C1', 'L1V1').reason === 'pace');
}

// ---------- 11. temperament survey is a required lesson step ----------
console.log('\n11) temperament survey lesson completes only after the survey result is saved');
{
  const survey = { type: 'temperament', enabled: true, layout: 'single', pageSize: 10 };
  const db = makeDb({
    courses: [fastCourse()],
    lessons: [lesson('L1', 1, { survey }), lesson('L2', 2)],
    notes: [{ id: 'N1', lessonId: 'L1', content: 'Read this introduction before taking the temperament survey.' }]
  });
  E.dripSweep(db, 'S1', 'C1');
  ok('survey lesson is marked survey-required', E.dripLessonSurveyRequired(db.lessons[0]) === true && E.dripLessonSurveyRequired(db.lessons[1]) === false);
  db.lessonCompletions.push(comp('S1', 'L1', { readSecs: 9999, requiredSecs: 15, readDoneAt: new Date().toISOString() }));
  let c = E.dripEvalCompletion(db, 'S1', db.lessons[0]);
  E.dripSweep(db, 'S1', 'C1');
  ok('reading alone does not complete a survey lesson', !c.completedAt && c.surveyRequired === true && c.surveyState === 'pending', c);
  ok('next lesson stays locked until the survey is submitted', !db.lessonUnlocks.some(u => u.lessonId === 'L2'));

  c.temperamentCompletedAt = new Date().toISOString();
  c.temperamentResult = { primary: 'choleric', raw: { choleric: 12 }, percent: { choleric: 35 }, ranked: [{ name: 'choleric', raw: 12, percent: 35 }] };
  c = E.dripEvalCompletion(db, 'S1', db.lessons[0]);
  ok('saved survey result completes the lesson', !!c.completedAt && c.surveyState === 'done', c);
  E.dripSweep(db, 'S1', 'C1');
  ok('next lesson unlocks after survey completion (instant pace)', db.lessonUnlocks.some(u => u.lessonId === 'L2'));

  // lessons without a survey are untouched
  const db2 = makeDb({ courses: [fastCourse()], lessons: [lesson('L1', 1)], notes: [{ id: 'N1', lessonId: 'L1', content: 'Notes here.' }] });
  db2.lessonCompletions.push(comp('S1', 'L1', { readSecs: 9999, requiredSecs: 15 }));
  const c2 = E.dripEvalCompletion(db2, 'S1', db2.lessons[0]);
  ok('non-survey lesson completes normally with surveyState none', !!c2.completedAt && c2.surveyState === 'none', c2);
}

console.log('\n' + (fails ? fails + ' FAILURE(S)' : 'ALL TESTS PASSED'));
process.exit(fails ? 1 : 0);
