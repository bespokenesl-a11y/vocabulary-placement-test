// Checks retest.html's fill-in-the-blank step against every word in DATA.
// For each word: the example sentence must get exactly one blank, there must
// be four different options, and putting the marked answer back in the blank
// must give the original sentence. Words that fall back (the step is skipped)
// are listed.
//
// Run from the repo folder with either:
//   node tests/fill-blank-check.js
//   /System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc tests/fill-blank-check.js
// (with jsc, run it from the repo folder: it reads retest.html by relative path)

var src = (typeof require === 'function')
  ? require('fs').readFileSync(require('path').join(__dirname, '..', 'retest.html'), 'utf8')
  : readFile('retest.html');
var out = (typeof print === 'function') ? print : console.log.bind(console);

function between(s, from, to){
  var i = s.indexOf(from), j = s.indexOf(to, i);
  if (i === -1 || j === -1) throw new Error('Could not find ' + from + ' in retest.html');
  return s.slice(i, j);
}
var dataSrc = between(src, 'const DATA', '\n};') + '\n};';
var fillSrc = between(src, '// ---- fill in the blank', 'function sentenceHeuristicPasses');
var shuffleSrc = 'function shuffleArray(arr){ const a = arr.slice(); for(let i=a.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); const t=a[i]; a[i]=a[j]; a[j]=t; } return a; }';
var api = (new Function(dataSrc + '\n' + shuffleSrc + '\n' + fillSrc + '\nreturn { DATA: DATA, build: buildFillBlankQuestion };'))();

var total = 0, inflected = 0, fell = [], bad = [];
Object.keys(api.DATA).forEach(function(cat){
  var words = api.DATA[cat].words;
  words.forEach(function(e){
    total++;
    for (var t = 0; t < 25; t++){            // distractors are random: try several times
      var q = api.build(e, words, [e[0]]);
      if (!q){ fell.push(cat + ': ' + e[0]); return; }
      var blanks = q.sentence.split('_____').length - 1;
      var distinct = {}; q.options.forEach(function(o){ distinct[o.toLowerCase()] = 1; });
      var restored = q.sentence.replace('_____', q.options[q.correctIndex]).toLowerCase() === e[3].toLowerCase();
      if (blanks !== 1 || q.correctIndex < 0 || q.options.length !== 4 || Object.keys(distinct).length !== 4 || !restored){
        bad.push(cat + ': ' + e[0] + ' | ' + q.sentence + ' | ' + q.options.join(', ')); return;
      }
    }
    if (api.build(e, words, [e[0]]).options.indexOf(e[0]) === -1) inflected++;
  });
});

out(total + ' words: ' + (total - fell.length - bad.length) + ' OK (' + inflected + ' shown in another form), ' +
    fell.length + ' fall back, ' + bad.length + ' problems');
if (fell.length) out('Fall back (fill-in-the-blank skipped):\n  ' + fell.join('\n  '));
if (bad.length) out('Problems:\n  ' + bad.join('\n  '));
if (bad.length && typeof process !== 'undefined') process.exitCode = 1;
