import { Aligner } from '../src/lib/aligner.js';
import { tokenize, spokenWords, STOPWORDS, syllabify } from '../src/lib/text.js';
import { DICT } from '../src/data/dictionary.js';
import { PASSAGES } from '../src/data/passages.js';

const NAMES = new Set(['meena','arjun','priya','ambedkar','champaran','kheda','ahmedabad','kerala','india','mohenjodaro']);
const mk = (text) => { const tk = tokenize(text); return tk.map((t, i) => ({ ...t, isStop: STOPWORDS.has(t.norm), isDict: !!DICT[t.norm], alts: DICT[t.norm]?.alt, isName: NAMES.has(t.norm) || (i > 0 && !/[.!?"”]$/.test(tk[i-1].display) && /^[A-Z]/.test(t.display.replace(/^[^A-Za-z]+/, '')) && !DICT[t.norm]) })); };
let fails = 0;
const check = (name, cond, extra='') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : '  ' + extra)); if (!cond) fails++; };

// 1. clean read with recogniser quirks
const P7 = PASSAGES.find(p => p.id === 'c7-photo').text;
let a = new Aligner(mk(P7));
const read = (s) => a.feed(spokenWords(s), Date.now());
read('green plants are the only living things that can make their own food');
read('this process is called photo synthesis');
read('the leaves contain a green pigment called chlorophyl which traps energy from sunlight');
check('split word + spelling variant pass', a.status.slice(0, a.cursor).every(s => s === 'correct'), a.status.slice(0,a.cursor).join(','));
read('tiny pores on leaves known as stomata take in carbon dioxide from the air'); // dropped "the"
check('dropped article tolerated', a.mode === 'read' && a.tokens[a.cursor-1].norm === 'air', a.tokens[a.cursor-1]?.norm);
// 2. mispronounced dictionary word triggers hint
read('at the same time the roots absorb water from the soil and send it up to the leaves using sunlight the plant combines water and carbon dioxide to make');
let ev = read('glue');
check('dict word mispronunciation -> stumble', ev.some(e => e.type === 'stumble') && a.mode === 'hint', JSON.stringify(ev));
ev = read('glucose');
check('repeat after hint -> recovered', ev.some(e => e.type === 'recovered') && a.status[a.cursor-1] === 'recovered', JSON.stringify(ev));
// 3. skipping words
ev = read('a simple sugar oxygen is released into the air as a by product');
check('by-product split ok', a.tokens[a.cursor-1].norm === 'product', a.tokens[a.cursor-1]?.norm);
ev = read('which is why plants matter so much to every breathing creature on earth');
check('finish -> done', ev.some(e => e.type === 'done') && a.done, JSON.stringify(ev));
console.log('  stats', JSON.stringify(a.stats()));

// 4. skipped content words / jump ahead
a = new Aligner(mk(P7));
read('green plants are the only living things that can make');
read('food this process is called photosynthesis'); // skipped "their own"
check('jump ahead: stopword passes, content word skipped', a.status[10] === 'correct' && a.status[11] === 'skipped' && a.status[12] === 'correct', a.status.slice(8,14).join(','));

// 5. indian-english accent variants on ordinary words
a = new Aligner(mk('The wind was very gentle so the kite flew slowly over the village.'));
read('the vind was wery gentle so the kite flew slowly over the willage');
check('v/w accent variants pass', a.done && a.stats().accuracy === 100, JSON.stringify(a.stats()) + ' ' + a.status.join(','));

// 6. digits
a = new Aligner(mk('Every magnet has two poles called the north pole and the south pole.'));
read('every magnet has 2 poles called the north pole and the south pole');
check('digit 2 == two', a.done && a.stats().accuracy === 100, a.status.join(','));

// 7. ordinary-word ASR noise followed by fluent reading does not interrupt
a = new Aligner(mk('Tiny pores on the leaves take in air from outside.'));
ev = read('tiny pours on the leaves take in air from outside');
check('homophone pores/pours ok', a.done, a.status.join(',') + JSON.stringify(ev));
a = new Aligner(mk('The farmer carried heavy baskets to the market every morning.'));
ev = read('the farmer carried hairy baskets to the market every morning');
check('real misread mid-sentence -> stops at it', a.mode === 'hint' && a.hint.index === 3, a.status.join(',') + JSON.stringify(ev));
a = new Aligner(mk('The farmer carried heavy baskets to the market every morning.'));
ev = read('the farmer carried zebra baskets to the market every morning');
check('unrelated word + fluent reading -> red mark, no stop', a.done && a.status[3] === 'skipped', a.status.join(',') + JSON.stringify(ev));

// 8. pause after a wrong ordinary word -> stumble via tick
a = new Aligner(mk('The farmer carried heavy baskets to the market every morning.'));
const t0 = Date.now();
a.feed(spokenWords('the farmer carried hello'), t0);
let e2 = a.tick(t0 + 2000, {});
check('pause after wrong word -> stumble on tick', e2 && e2.type === 'stumble' && e2.index === 3, JSON.stringify(e2));

// 9. stall
a = new Aligner(mk('Plants need sunlight to make glucose in their leaves.'));
a.feed(spokenWords('plants need sunlight to make'), t0);
e2 = a.tick(t0 + 8000, { stallMs: 6500 });
check('stall -> hint on next word', e2 && e2.type === 'stumble' && e2.reason === 'stalled' && a.tokens[e2.index].norm === 'glucose', JSON.stringify(e2));
ev = a.feed(spokenWords('skip'), t0 + 9000);
check('voice "skip" -> missed', a.status[e2.index] === 'missed' && a.mode === 'read', a.status.join(','));

// 10. Hindi passage
const H = PASSAGES.find(p => p.id === 'hi-ped').text;
a = new Aligner(mk(H));
read('पेड़ हमारे सबसे अच्छे दोस्त है वे हमें छाया फल और लकड़ी देते हैं');
check('Hindi read with है/हैं variance', a.mode === 'read' && a.tokens[a.cursor-1].norm === 'हैं' && a.stats().accuracy === 100, a.status.slice(0,a.cursor).join(','));

// 11. partial attempt at long dict word triggers stumble (demo path)
a = new Aligner(mk(P7));
read('green plants are the only living things that can make their own food this process is called');
ev = read('photo');
const ev2 = a.tick(Date.now() + 2500, {});
check('partial "photo" -> stumble', ev.some(e=>e.type==='stumble') || (ev2 && ev2.type==='stumble'), JSON.stringify(ev) + JSON.stringify(ev2));

// 12. preview
a = new Aligner(mk(P7));
check('preview counts interim matches', a.preview(spokenWords('green plants are the only')) === 5);

// 13. tricky words
a = new Aligner(mk(P7));
read('green plants are the only living things that can make their own food this process is called');
read('photosyn'); a.tick(Date.now()+3000); read('photosynthesis');
console.log('  tricky', JSON.stringify(a.trickyWords()));
check('tricky list has photosynthesis', a.trickyWords().some(x => x.norm === 'photosynthesis' && x.outcome === 'recovered'));

console.log('syllabify:', ['curriculum','organisation','beautiful','comprehension','wonderful'].map(syllabify).join(' | '));
// token sanity across library
for (const p of PASSAGES) { const toks = mk(p.text); const bad = toks.filter(t=>!t.norm); if (bad.length) { console.log('bad tokens in', p.id); fails++; } }
console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');

// ── live (interim) commits ────────────────────────────────────────────────
{
  const a2 = new Aligner(mk(P7));
  const r1 = a2.interim(spokenWords('green'));
  const r2 = a2.interim(spokenWords('green plants are'));
  const r3 = a2.interim(spokenWords('green plants are the only living'));
  check('interim commits all but the newest word', a2.cursor === 5 && r3.preview === 1, `cursor=${a2.cursor} preview=${r3.preview} ${JSON.stringify([r1,r2])}`);
  const ev = a2.final(spokenWords('green plants are the only living'));
  check('final reconciles without double counting', a2.cursor === 6 && ev.length === 0 && a2.status.slice(0,6).every(x=>x==='correct'), `cursor=${a2.cursor} ${a2.status.slice(0,8).join(',')}`);
  // recogniser revises "photo synthesis" (interim) -> "photosynthesis" (final)
  a2.interim(spokenWords('things that can make their own food this process is called photo'));
  a2.interim(spokenWords('things that can make their own food this process is called photo synthesis the'));
  const ev2 = a2.final(spokenWords('things that can make their own food this process is called photosynthesis the'));
  check('revision between interim and final handled', a2.tokens[a2.cursor-1].norm === 'the' && a2.mode === 'read' && !ev2.length, `${a2.tokens[a2.cursor-1]?.norm} ${a2.mode} ${JSON.stringify(ev2)}`);
  // a wrong attempt at a dictionary word never commits from interim; final raises the hint
  a2.interim(spokenWords('leaves contain a green'));
  a2.interim(spokenWords('leaves contain a green pigment called chloro'));
  a2.interim(spokenWords('leaves contain a green pigment called chloro fun'));
  check('interim never commits a wrong word', a2.tokens[a2.cursor].norm === 'chlorophyll', a2.tokens[a2.cursor]?.norm);
  const ev3 = a2.final(spokenWords('leaves contain a green pigment called chloro fun'));
  check('final raises the stumble', ev3.some(e => e.type === 'stumble') && a2.mode === 'hint', JSON.stringify(ev3));
  console.log(fails ? `\n${fails} FAILED (with live tests)` : '\nALL LIVE PASS');
}

// ── names, accent tier, live red errors ───────────────────────────────────
{
  let b = new Aligner(mk('Every evening she ran up to the terrace with her brother Arjun. The wind was gentle.'));
  b.feed(spokenWords('every evening she ran up to the terrace with her brother origin the wind was gentle'));
  check('name garbled by recogniser passes', b.done && b.status.every(x => x === 'correct'), b.status.join(','));
  b = new Aligner(mk('He first tested this idea in Champaran, where indigo farmers worked.'));
  b.feed(spokenWords('he first tested this idea in champion where indigo farmers worked'));
  check('place name accent passes', b.done && b.stats().accuracy === 100, b.status.join(','));
  b = new Aligner(mk('This process is called photosynthesis.'));
  b.feed(spokenWords('this process is cold'));
  check('accent tier: "cold" for "called"', b.status[3] === 'correct', b.status.join(','));
  // live: red as soon as the student moves past a wrong word
  b = new Aligner(mk('The farmer carried heavy baskets to the market every morning.'));
  let r = b.interim(spokenWords('the farmer carried hello baskets'), 1000);
  check('live: wrong word turns red immediately', r.error === 3 && !r.events.length && b.cursor === 3, JSON.stringify(r));
  r = b.interim(spokenWords('the farmer carried heavy baskets'), 1100);
  check('live: red clears if the recogniser revises', r.error === null && b.cursor === 4, JSON.stringify(r) + ' ' + b.cursor);
  b = new Aligner(mk('The farmer carried heavy baskets to the market every morning.'));
  b.interim(spokenWords('the farmer carried hello baskets'), 1000);
  r = b.interim(spokenWords('the farmer carried hello baskets to the'), 1200);
  check('live: correction opens after two more words', r.events.some(e => e.type === 'stumble' && e.index === 3) && b.mode === 'hint', JSON.stringify(r));
  b = new Aligner(mk('The farmer carried heavy baskets to the market every morning.'));
  b.interim(spokenWords('the farmer carried hello baskets'), 1000);
  const e2 = b.tick(1800, {});
  check('live: correction opens if the red word stays 0.7s', e2 && e2.type === 'stumble' && e2.index === 3, JSON.stringify(e2));
  b = new Aligner(mk(P7));
  r = b.interim(spokenWords('green plants are the only living things that can make their own food this process is called the leaves contain'), 1000);
  check('live: skipped hard word -> correction', r.events.some(e => e.type === 'stumble' && e.reason === 'skipped') && b.tokens[b.hint.index].norm === 'photosynthesis', JSON.stringify(r.events));
  b = new Aligner(mk(P7));
  r = b.interim(spokenWords('green plants are the only living things that can'), 1000);
  check('live: correct reading commits with no red', r.error === null && b.cursor === 8 && r.preview === 1, JSON.stringify(r) + b.cursor);
  // live: re-reading a word or two is never an error
  b = new Aligner(mk('The farmer carried heavy baskets to the market every morning.'));
  r = b.interim(spokenWords('the farmer carried heavy carried heavy baskets to the market'), 1000);
  check('live: re-read words are not red', r.error === null && !r.events.length && b.cursor === 7 && r.preview === 1, JSON.stringify(r) + ' ' + b.cursor);
  // live: an utterance dropped with no final (mic muted) does not poison the next one
  b = new Aligner(mk('The farmer carried heavy baskets to the market every morning.'));
  b.interim(spokenWords('the farmer carried heavy'), 1000);
  b.interim([], 1100);
  let evs = [];
  ['heavy', 'heavy baskets', 'heavy baskets to', 'heavy baskets to the', 'heavy baskets to the market'].forEach((s, k) => { evs.push(...b.interim(spokenWords(s), 1200 + k * 300).events); });
  check('live: dropped utterance is forgotten', !evs.length && b.cursor === 7, JSON.stringify(evs) + ' ' + b.cursor);
  console.log(fails ?`\n${fails} FAILED (names/accent/live)` : '\nALL NAME/ACCENT/LIVE PASS');
}
