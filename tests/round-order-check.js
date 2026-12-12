// Plays training rounds with retest.html's real question-order code (no page,
// no saving) and checks the order rules:
//  - words go in groups of 4; a last group of 1 joins the group before it
//  - within a group: step 1 for every word, then step 2, 3, 4
//  - the same word is never asked twice in a row
//  - a word whose first sentence fails gets one second pass of all four
//    steps, right after its group's first pass; never a third
//  - results follow the old rules: only the sentence step counts
//
// Run from the repo folder with either:
//   node tests/round-order-check.js
//   /System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc tests/round-order-check.js

var src = (typeof require === 'function')
  ? require('fs').readFileSync(require('path').join(__dirname, '..', 'retest.html'), 'utf8')
  : readFile('retest.html');
var out = (typeof print === 'function') ? print : console.log.bind(console);
function between(s, from, to){
  var i = s.indexOf(from), j = s.indexOf(to, i);
  if (i === -1 || j === -1) throw new Error('Could not find ' + from + ' in retest.html');
  return s.slice(i, j);
}
var code = between(src, 'const DATA', '\n};') + '\n};\n' +
  'function shuffleArray(arr){ const a = arr.slice(); for(let i=a.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); const t=a[i]; a[i]=a[j]; a[j]=t; } return a; }\n' +
  'let state = {}; let rendered = 0; let finished = false; let currentUser = null;\n' +
  'var window = { addEventListener: function(){} };\n' +
  'var document = { addEventListener: function(){}, getElementById: function(){ return null; }, querySelector: function(){ return null; }, visibilityState: "visible" };\n' +
  'var StudentSession = { pending: { put: function(){}, get: function(){ return null; }, clear: function(){} }, EXPIRED_MESSAGE: "" };\n' +
  'function authFetch(){ return Promise.reject(new Error("no network in tests")); }\n' +
  'function render(){ rendered++; }\nfunction finishRound(){ finished = true; }\n' +
  between(src, 'function findWordEntry', 'function selectCategoryGroup') +
  '\nreturn { DATA: DATA, getState: function(){ return state; }, setState: function(s){ state = s; }, isFinished: function(){ return finished; }, reset: function(){ finished = false; },' +
  ' startQuiz: startQuiz, advanceStep: advanceStep, handleSentenceOutcome: handleSentenceOutcome, splitIntoGroups: splitIntoGroups,' +
  ' snapshot: progressSnapshot, validSavedState: validSavedState, resumeRound: resumeRound };';
var R = (new Function(code))();

// Plays one round. outcome(word, pass) returns 'pass', 'fail' or 'skip' for the sentence step.
function play(words, outcome, isDemo, stops){
  R.reset();
  R.setState({ phase: 'intro', group: { id: isDemo ? 'demo' : 'g1', category: 'gre', round_number: 1, isDemo: !!isDemo,
    words: words.map(function(w){ return { word: w, status: null }; }) } });
  R.startQuiz();
  var shown = [];
  var resumed = 0, resumedInSecondPass = 0;
  for (var guard = 0; guard < 500 && !R.isFinished(); guard++){
    if (stops && stops.indexOf(guard) !== -1){
      // "Save and exit", then open the round again (as on another device): the
      // saved copy goes through JSON and the same checks as in the page.
      var g = R.getState().group;
      var saved = JSON.parse(JSON.stringify(R.snapshot()));
      R.setState({ phase: 'intro', group: JSON.parse(JSON.stringify(g)) });
      var ok = R.validSavedState(R.getState().group, saved);
      if (!ok) throw new Error('saved progress rejected at question ' + guard);
      R.getState().resume = ok;
      R.resumeRound();
      resumed++;
      if (R.getState().queue[R.getState().qi] && R.getState().queue[R.getState().qi].pass === 2) resumedInSecondPass++;
    }
    var st = R.getState(), item = st.queue[st.qi];
    shown.push({ word: item.word, step: item.step, pass: item.pass, group: item.group, review: item.review });
    if (item.step === 3){
      var o = outcome(item.word, item.pass);
      R.handleSentenceOutcome(o === 'pass' ? 'I always ' + item.word + ' things when the long meeting runs late.' : 'no', o === 'skip');
    } else {
      R.advanceStep();
    }
  }
  return { shown: shown, results: R.getState().results, groups: R.getState().groups, resumed: resumed, resumedInSecondPass: resumedInSecondPass };
}

function check(words, run, outcome){
  var errs = [];
  var s = run.shown;
  for (var i = 1; i < s.length; i++) if (s[i].word === s[i-1].word && words.length > 1) errs.push('repeat at ' + i + ': ' + s[i].word);
  // groups
  var sizes = run.groups.map(function(g){ return g.length; });
  var expectSizes = R.splitIntoGroups(words).map(function(g){ return g.length; });
  if (sizes.join() !== expectSizes.join()) errs.push('group sizes ' + sizes);
  if (words.length > 1 && sizes.some(function(n){ return n < 2 || n > 5; })) errs.push('bad group size ' + sizes);
  // each word: first pass steps 0-3 once each, in order, step-by-step per group
  words.forEach(function(w){
    [1, 2].forEach(function(pass){
      var steps = s.filter(function(x){ return x.word === w && x.pass === pass && !x.review; }).map(function(x){ return x.step; });
      var needs = pass === 1 || outcome(w, 1) !== 'pass';
      var want = needs ? '0,1,2,3' : '';
      if (steps.join() !== want) errs.push(w + ' pass ' + pass + ' steps ' + steps.join());
    });
  });
  // within each group's first pass, steps never go backwards
  run.groups.forEach(function(g, gi){
    var steps = s.filter(function(x){ return x.group === gi && x.pass === 1 && !x.review; }).map(function(x){ return x.step; });
    for (var i = 1; i < steps.length; i++) if (steps[i] < steps[i-1]) errs.push('group ' + (gi+1) + ' steps out of order');
    // second pass comes right after the group's first pass, before the next group
    var idx = s.map(function(x, i){ return x.group === gi ? i : -1; }).filter(function(i){ return i >= 0; });
    if (idx.length && idx[idx.length-1] - idx[0] + 1 !== idx.length) errs.push('group ' + (gi+1) + ' not contiguous');
  });
  // results: old rules
  words.forEach(function(w){
    var o1 = outcome(w, 1), o2 = outcome(w, 2);
    var want = o1 === 'pass' ? 'correct' : (o2 === 'pass' ? 'correct' : (o2 === 'skip' ? 'skipped' : 'missed'));
    if (run.results[w] !== want) errs.push(w + ' result ' + run.results[w] + ' want ' + want);
  });
  return errs;
}

var all = R.DATA.gre.words.map(function(w){ return w[0]; });
var failures = 0, runs = 0;
// 1) random stress: sizes 1-12, random outcomes, many times
for (var n = 1; n <= 12; n++){
  for (var t = 0; t < 400; t++){
    var words = all.slice(0).sort(function(){ return Math.random() - 0.5; }).slice(0, n);
    var o = {}; words.forEach(function(w){ var r = Math.random(); o[w + 1] = r < 0.5 ? 'pass' : (r < 0.75 ? 'fail' : 'skip'); r = Math.random(); o[w + 2] = r < 0.5 ? 'pass' : (r < 0.75 ? 'fail' : 'skip'); });
    var outcome = function(w, p){ return o[w + p]; };
    var errs = check(words, play(words, outcome), outcome);
    runs++;
    if (errs.length){ failures++; if (failures < 5) out('n=' + n + ': ' + errs.join('; ')); }
  }
}
out('Random rounds: ' + runs + ' played (1-12 words), ' + failures + ' broke a rule.');

// 1b) stop and resume at random points: same order, same results
var resumeRuns = 0, resumeFails = 0, resumes = 0, resumesInSecondPass = 0;
for (var t2 = 0; t2 < 600; t2++){
  var n2 = 2 + (t2 % 11);
  var words2 = all.slice(0).sort(function(){ return Math.random() - 0.5; }).slice(0, n2);
  var o2 = {}; words2.forEach(function(w){ var r = Math.random(); o2[w + 1] = r < 0.5 ? 'pass' : (r < 0.75 ? 'fail' : 'skip'); r = Math.random(); o2[w + 2] = r < 0.5 ? 'pass' : (r < 0.75 ? 'fail' : 'skip'); });
  var outcome2 = function(w, p){ return o2[w + p]; };
  var stops = []; for (var k = 0; k < 3; k++) stops.push(1 + Math.floor(Math.random() * (n2 * 7)));   // past the first pass too
  var run2;
  try { run2 = play(words2, outcome2, false, stops); } catch(e){ resumeFails++; if (resumeFails < 5) out('resume: ' + e.message); continue; }
  resumes += run2.resumed; resumesInSecondPass += run2.resumedInSecondPass;
  var errs2 = check(words2, run2, outcome2);
  resumeRuns++;
  if (errs2.length){ resumeFails++; if (resumeFails < 5) out('resume n=' + n2 + ': ' + errs2.join('; ')); }
}
out('Stop-and-resume rounds: ' + resumeRuns + ' played (2-12 words), ' + resumes + ' stops (' + resumesInSecondPass + ' during a second pass), ' + resumeFails + ' broke a rule or changed a result.');

// 2) the example rounds, printed as tables
var examples = [
  // fail: { word index: [first sentence, second sentence] }
  { n: 3,  fail: { 1: ['fail', 'pass'] } },
  { n: 4,  fail: { 0: ['fail', 'pass'], 2: ['skip', 'skip'] } },
  { n: 5,  fail: { 3: ['fail', 'pass'] } },
  { n: 8,  fail: { 1: ['fail', 'fail'], 6: ['skip', 'pass'] } },
  { n: 9,  fail: { 0: ['fail', 'pass'], 4: ['fail', 'fail'], 8: ['skip', 'pass'] } },
  { n: 10, fail: { 2: ['fail', 'pass'], 9: ['fail', 'pass'] } }
];
var stepName = ['Synonym', 'Definition', 'Fill blank', 'Sentence'];
examples.forEach(function(ex){
  var words = all.slice(0, ex.n);
  var fails = {}; Object.keys(ex.fail).forEach(function(i){ fails[words[i]] = ex.fail[i]; });
  var outcome = function(w, p){ return fails[w] ? fails[w][p - 1] : 'pass'; };
  var run = play(words, outcome);
  var errs = check(words, run, outcome);
  out('\n### ' + ex.n + ' words, groups ' + run.groups.map(function(g){ return g.length; }).join(' + ') +
      '; sentences not passed first time: ' + (Object.keys(fails).map(function(w){ return w + ' (' + fails[w][0] + ', then ' + fails[w][1] + ')'; }).join(', ') || 'none') +
      ' — ' + (errs.length ? 'PROBLEMS: ' + errs.join('; ') : 'all rules OK'));
  out('| # | Group | Pass | Step | Word |');
  out('|---|---|---|---|---|');
  run.shown.forEach(function(x, i){
    out('| ' + (i+1) + ' | ' + (x.group+1) + ' | ' + (x.review ? 'review' : x.pass === 2 ? '2nd' : '1st') + ' | ' + stepName[x.step] + ' | ' + x.word + ' |');
  });
  out('Results: ' + words.map(function(w){ return w + '=' + run.results[w]; }).join(', '));
});

// 3) demo rounds use the same order
var demoErrs = check(all.slice(0, 6), play(all.slice(0, 6), function(){ return 'pass'; }, true), function(){ return 'pass'; });
out('\nDemo round (6 words): ' + (demoErrs.length ? demoErrs.join('; ') : 'same order rules OK'));
if ((failures || resumeFails) && typeof process !== 'undefined') process.exitCode = 1;
