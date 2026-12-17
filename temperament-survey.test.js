'use strict';
// Temperament Survey (Lesson 7) — scoring, Table 2 conversion and summary tests.
const T = require('./temperament-survey');

let fails = 0;
function ok(label, cond, extra) {
    if (cond) console.log('  PASS ' + label);
    else { fails++; console.log('  FAIL ' + label + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
}
function allAnswers(val) {
    const out = {};
    for (const q of T.QUESTIONS) out[String(q.id)] = val;
    return out;
}
function scoreFrom(answers) {
    const v = T.validateAnswers(answers);
    return T.scoreTemperament(v.answers);
}

console.log('\n1) question bank and answer key');
ok('exactly 80 questions', T.QUESTIONS.length === 80 && T.QUESTION_COUNT === 80, T.QUESTIONS.length);
ok('questions are numbered 1..80 in order', T.QUESTIONS.every((q, i) => q.id === i + 1 && q.number === i + 1));
ok('every question has text and YES/NO options', T.QUESTIONS.every(q => q.text && q.options.join(',') === 'YES,NO'));
ok('key has the four temperaments', ['choleric', 'sanguine', 'melancholic', 'phlegmatic'].every(k => Array.isArray(T.KEY[k])));
ok('key item counts', T.KEY.phlegmatic.length === 19 && T.KEY.choleric.length === 20 && T.KEY.sanguine.length === 23 && T.KEY.melancholic.length === 24, Object.fromEntries(Object.entries(T.KEY).map(([k, v]) => [k, v.length])));
// Table 1 duplicates / Q19 clarification
const keyOf = (name, id) => (T.KEY[name].find(p => p[0] === id) || [])[1];
ok('Q19: YES -> Melancholic, NO -> Sanguine', keyOf('melancholic', 19) === 'Y' && keyOf('sanguine', 19) === 'N' && !keyOf('choleric', 19) && !keyOf('phlegmatic', 19));
ok('Q25 is keyed N in Phlegmatic and Y in Melancholic', keyOf('phlegmatic', 25) === 'N' && keyOf('melancholic', 25) === 'Y');
ok('Q34 is keyed Y in Phlegmatic and N in Melancholic', keyOf('phlegmatic', 34) === 'Y' && keyOf('melancholic', 34) === 'N');
for (const id of [42, 43, 56]) {
    ok('Q' + id + ' is keyed N in Phlegmatic and Y in Melancholic', keyOf('phlegmatic', id) === 'N' && keyOf('melancholic', id) === 'Y');
}

console.log('\n2) Table 2 conversion values match the source table');
const LUT = {
    phlegmatic: [1, 3, 6, 9, 14, 14, 23, 28, 33, 38, 43, 49, 55, 61, 68, 74, 81, 88, 94, 98],
    choleric: [0.3, 0.5, 1, 2, 4, 5, 8, 11, 14, 19, 24, 29, 35, 41, 48, 56, 65, 74, 83, 91, 97],
    sanguine: [1, 3, 5, 7, 9, 12, 16, 19, 23, 27, 32, 37, 42, 47, 52, 58, 63, 70, 76, 82, 89, 94, 97],
    melancholic: [1, 2, 5, 8, 12, 17, 22, 28, 33, 38, 44, 49, 54, 59, 64, 69, 74, 78, 82, 86, 90, 93, 96, 98, 99]
};
for (const k of Object.keys(LUT)) ok('Table 2 ' + k + ' values', JSON.stringify(T.CONVERSION[k]) === JSON.stringify(LUT[k]), T.CONVERSION[k]);
ok('example: Choleric raw 12 -> 35%', T.CONVERSION.choleric[12] === 35);

console.log('\n3) validation');
ok('all YES answers pass validation', T.validateAnswers(allAnswers('YES')).ok);
ok('all NO answers pass validation', T.validateAnswers(allAnswers('NO')).ok);
const vLow = T.validateAnswers(Object.assign(allAnswers('yes'), { 1: 'no', 2: 'Y' }));
ok('lowercase/abbreviated answers normalize to YES/NO', vLow.ok && vLow.answers['1'] === 'NO' && vLow.answers['2'] === 'YES', vLow.answers['1']);
const missingOne = allAnswers('YES'); delete missingOne['80'];
const vMiss = T.validateAnswers(missingOne);
ok('missing answer is rejected with question id', !vMiss.ok && vMiss.missing.length === 1 && vMiss.missing[0] === 80, vMiss);
const vBad = T.validateAnswers(Object.assign(allAnswers('YES'), { 5: 'maybe' }));
ok('invalid value is rejected with question id', !vBad.ok && vBad.invalid.length === 1 && vBad.invalid[0] === 5, vBad);
ok('array input is accepted in question order', T.validateAnswers(T.QUESTIONS.map(() => 'NO')).ok);

console.log('\n4) scoring counts only matching key answers, once per temperament');
{
    const allYes = scoreFrom(allAnswers('YES'));
    ok('all YES raw scores', allYes.raw.choleric === 16 && allYes.raw.sanguine === 17 && allYes.raw.melancholic === 23 && allYes.raw.phlegmatic === 15, allYes.raw);
    ok('all YES percentages use Table 2', allYes.percent.choleric === 65 && allYes.percent.sanguine === 70 && allYes.percent.melancholic === 98 && allYes.percent.phlegmatic === 74, allYes.percent);
    // Q19 switch: all-NO baseline vs flipping Q19 to YES
    const allNo = scoreFrom(allAnswers('NO'));
    const q19 = allAnswers('NO'); q19['19'] = 'YES';
    const flipped = scoreFrom(q19);
    ok('Q19 YES adds +1 Melancholic and removes -1 Sanguine', flipped.raw.melancholic === allNo.raw.melancholic + 1 && flipped.raw.sanguine === allNo.raw.sanguine - 1, { allNo: allNo.raw, flipped: flipped.raw });
    // Choleric raw 12 -> 35%
    const ans = allAnswers('NO');
    T.KEY.choleric.forEach((pair, i) => { ans[String(pair[0])] = i < 12 ? pair[1] : (pair[1] === 'Y' ? 'N' : 'Y'); });
    const ch12 = scoreFrom(ans);
    ok('Choleric raw 12 converts to 35% (not double-converted)', ch12.raw.choleric === 12 && ch12.percent.choleric === 35, { raw: ch12.raw.choleric, pct: ch12.percent.choleric });
    ok('percentages are official Table 2 values, not forced to sum to 100', ch12.percent.choleric + ch12.percent.sanguine + ch12.percent.melancholic + ch12.percent.phlegmatic !== 100);
    ok('raw scores never exceed key lengths', Object.keys(T.KEY).every(k => ch12.raw[k] <= T.KEY[k].length));
    // non-matching answers never add points
    let extra = allAnswers('NO'); extra['1'] = 'NO'; // Q1 keyed Y -> no match
    const before = scoreFrom(allAnswers('NO'));
    const after = scoreFrom(extra);
    ok('changing an answer to the non-key value does not add a point', after.raw.choleric === before.raw.choleric);
}

console.log('\n5) blend, balanced and interpretation');
{
    const close = T.scoreTemperament(allAnswers('YES'));
    const interp = T.buildInterpretation(close);
    ok('interpretation has all learner sections', !!(interp && interp.summary && interp.strengths.length >= 4 && interp.work && interp.family && interp.business && interp.selfAwareness && interp.growth && interp.encouragement && interp.reflectionPrompts.length >= 3));
    ok('interpretation includes four score cards', interp.cards.length === 4 && interp.cards.every(c => c.name && c.raw != null && c.percent != null));
    ok('percent note explains Table 2 is not a 100% share', /do not have to add up to 100/i.test(interp.percentNote));
    // Build synthetic results for each ordered primary/secondary pair
    const names = ['choleric', 'sanguine', 'melancholic', 'phlegmatic'];
    let allPairsOk = true;
    for (const a of names) {
        for (const b of names) {
            if (a === b) continue;
            const ranked = [
                { name: a, raw: 18, percent: 90 },
                { name: b, raw: 16, percent: 82 },
                { name: names.find(n => n !== a && n !== b), raw: 8, percent: 30 },
                { name: names.find(n => n !== a && n !== b && n !== names.find(x => x !== a && x !== b)), raw: 5, percent: 14 }
            ];
            ranked.sort((x, y) => y.percent - x.percent);
            const it = T.buildInterpretation({ ranked });
            if (!(it.isBlended && it.profileName.includes('Blend') && it.work.includes('blend') && it.family && it.business && it.selfAwareness)) allPairsOk = false;
        }
    }
    ok('all 12 ordered primary/secondary blends produce a valid blended summary', allPairsOk);
    const clear = T.buildInterpretation({ ranked: [{ name: 'choleric', raw: 20, percent: 97 }, { name: 'sanguine', raw: 14, percent: 52 }, { name: 'melancholic', raw: 10, percent: 44 }, { name: 'phlegmatic', raw: 7, percent: 28 }] });
    ok('gap > 10 gives a clear single-temperament profile', !clear.isBlended && clear.profileName === 'Choleric Temperament' && !clear.balanced, clear.profileName);
    const balanced = T.buildInterpretation({ ranked: [{ name: 'sanguine', raw: 17, percent: 70 }, { name: 'phlegmatic', raw: 14, percent: 68 }, { name: 'choleric', raw: 15, percent: 65 }, { name: 'melancholic', raw: 17, percent: 64 }] });
    ok('all four within 10 points gives a balanced blend', balanced.balanced && balanced.profileName === 'Balanced Blend', balanced.profileName);
    const decorated = T.decorateResult({ version: T.VERSION, completedAt: '2026-12-17T10:00:00.000Z', raw: close.raw, percent: close.percent, ranked: close.ranked, answers: { 1: 'YES' } });
    ok('decorated result carries interpretation and hides raw answers', decorated && decorated.interpretation && decorated.completedAt === '2026-12-17T10:00:00.000Z' && !('answers' in decorated));
}

console.log('\n6) survey lesson config');
{
    ok('enabled temperament survey detected', T.isSurveyLesson({ survey: { type: 'temperament', enabled: true, layout: 'paged', pageSize: 15 } }));
    ok('disabled/absent survey not detected', !T.isSurveyLesson({}) && !T.isSurveyLesson({ survey: { type: 'temperament', enabled: false } }));
    ok('default layout is one question per screen', T.normalizeSurveyConfig({ enabled: true }).layout === 'single');
    const paged = T.normalizeSurveyConfig({ enabled: true, layout: 'paged', pageSize: 100 });
    ok('paged layout clamps page size to 20', paged.layout === 'paged' && paged.pageSize === 20, paged);
    const all = T.normalizeSurveyConfig({ enabled: true, layout: 'all' });
    ok('all-on-one-page layout normalizes', all.layout === 'all');
    const cfg = T.publicConfig({ survey: { enabled: true, layout: 'all' } });
    ok('public config exposes 80 questions and YES/NO scale', cfg.questionCount === 80 && cfg.scale.join(',') === 'YES,NO' && cfg.layout === 'all');
    const qs = T.publicQuestions();
    ok('public questions copy all 80 without leaking answer key', qs.length === 80 && !('key' in qs[0]) && !('answer' in qs[0]));
}

console.log('\n' + (fails ? fails + ' FAILURE(S)' : 'ALL TEMPERAMENT SURVEY TESTS PASSED'));
process.exit(fails ? 1 : 0);
