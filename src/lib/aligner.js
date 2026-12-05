// The reading engine. Pure logic, no DOM. It lines up recognised words with
// the target passage, one by one, and decides when a student has stumbled.
//
//   interim(words) live (not yet final) words → commits clear matches at once,
//                  so highlighting keeps up word by word, and flags a wrong word
//                  the moment the student has moved past it (red, then the hint)
//   final(words)   final words → reconciles with what interim already committed,
//                  then runs full matching (stumbles, skips) on the rest
//   feed(words)    full matching on a batch of words → events
//   preview(words) interim words → how far ahead to light up provisionally
//   tick(now)      stall / pause detection → event or null
//   skip()         student chose to move on from the hinted word

import { FILLERS, STOPWORDS, homophone, isLatin, numberToWords, phoneticKey, similarity, skeleton } from './text.js';

const LEVELS = {
  lenient: { strong: 0.72, dict: 0.8, hint: 0.62, phon: 0.75 },
  standard: { strong: 0.78, dict: 0.84, hint: 0.68, phon: 0.8 },
  strict: { strong: 0.85, dict: 0.9, hint: 0.78, phon: 0.88 },
};

const SKIP_WORDS = new Set(['skip', 'next', 'pass', 'skipit', 'आगे', 'छोड़ो', 'छोड़ो', 'ಮುಂದೆ', 'அடுத்து', 'পরের']);
const REPEAT_WORDS = new Set(['repeat', 'again', 'replay', 'phirse', 'dobara', 'दोबारा', 'फिर', 'ಮತ್ತೆ', 'மீண்டும்', 'আবার']);

const len = (s) => Array.from(s).length;

export class Aligner {
  constructor(tokens, { strictness = 'standard', now = Date.now() } = {}) {
    this.tokens = tokens;
    this.n = tokens.length;
    this.status = new Array(this.n).fill('pending');
    this.heard = new Array(this.n).fill(null);
    this.cursor = 0;
    this.mode = 'read';
    this.hint = null;
    this.pending = null;
    this.stray = 0;
    this.lastProgress = now;
    this.started = false;
    this.th = LEVELS[strictness] || LEVELS.standard;
    this.log = [];
    this.utt = null; // token range committed from the current live utterance
    this.liveErr = null; // a wrong word seen in the live transcript, not yet confirmed
  }

  get done() { return this.cursor >= this.n; }

  // ── matching primitives ────────────────────────────────────────────────
  strong(tok, w) {
    if (!tok || !w) return false;
    const t = tok.norm;
    if (w === t || tok.alts?.includes(w) || homophone(t, w)) return true;
    if (/^\d+$/.test(t) || /^\d+$/.test(w)) return false;
    const s = similarity(t, w);
    if (!isLatin(t)) {
      if (skeleton(t) === skeleton(w)) return true;
      return s >= (len(t) <= 3 ? 0.66 : this.th.strong - 0.04);
    }
    const L = t.length;
    const pk = phoneticKey(t), pw = phoneticKey(w);
    if (L <= 3) return pk === pw && w.length <= 4;
    // same sound-skeleton AND similar length/spelling (stops "ferti" ≈ "fourth")
    if (pk === pw && Math.abs(w.length - L) <= Math.max(2, Math.round(L * 0.3)) && s >= 0.6) return true;
    const th = tok.isDict ? this.th.dict : this.th.strong;
    if (s >= Math.max(th, L <= 5 ? 0.75 : 0)) return true;
    return L >= 5 && s >= 0.6 && similarity(pk, pw) >= (tok.isDict ? this.th.phon + 0.08 : this.th.phon);
  }

  attempt(tok, w) {
    const t = tok.norm;
    if (!isLatin(t)) return similarity(t, w) >= 0.4 || (len(w) >= 2 && t.startsWith(w.slice(0, 2)));
    if (similarity(t, w) >= 0.45) return true;
    if (similarity(phoneticKey(t), phoneticKey(w)) >= 0.6) return true;
    return t.length >= 6 && w.length >= 3 && t.startsWith(w.slice(0, 3));
  }

  lenient(tok, w) {
    if (this.strong(tok, w)) return true;
    const t = tok.norm;
    if (similarity(t, w) >= this.th.hint) return true;
    if (isLatin(t) && similarity(phoneticKey(t), phoneticKey(w)) >= 0.75) return true;
    return len(w) >= Math.ceil(len(t) * 0.75) && t.startsWith(w);
  }

  // Accent tier for ordinary words: small sound shifts that recognisers turn
  // into neighbouring spellings ("cold" for "called", "plans" for "plants").
  // Tricky vocabulary words are deliberately excluded: those are being taught.
  close(tok, w) {
    if (!tok || !w || tok.isDict) return false;
    const t = tok.norm;
    if (/^\d+$/.test(t) || /^\d+$/.test(w)) return false;
    const s = similarity(t, w);
    if (!isLatin(t)) return len(t) >= 3 && (s >= 0.6 || similarity(skeleton(t), skeleton(w)) >= 0.75);
    if (t.length <= 3) return false;
    if (s >= 0.6) return true;
    return s >= 0.45 && similarity(phoneticKey(t), phoneticKey(w)) >= 0.75;
  }

  // Names (people, places) are never marked wrong for accent: any reasonable
  // attempt passes. Recognisers mangle Indian names far more than readers do.
  nameOk(tok, w) {
    if (!tok?.isName || !w) return false;
    if (this.strong(tok, w) || this.attempt(tok, w)) return true;
    const a = phoneticKey(tok.norm), b = phoneticKey(w);
    return !!a && a[0] === b[0] && Math.abs(len(w) - len(tok.norm)) <= 3;
  }

  // Can the word(s) at ws[i] be accepted for the token at the cursor?
  // Returns { words, tokens } consumed, or null.
  acceptAt(ws, i) {
    const c = this.cursor, t = this.tokens[c], w = ws[i];
    if (!t || !w) return null;
    if (this.strong(t, w)) return { words: 1, tokens: 1, heard: w };
    const extra = this.concatMatch(t, ws, i);
    if (extra) return { words: extra + 1, tokens: 1, heard: ws.slice(i, i + extra + 1).join(' ') };
    const t1 = this.tokens[c + 1];
    if (t1 && this.strong({ ...t, norm: t.norm + t1.norm, isDict: t.isDict || t1.isDict }, w)) return { words: 1, tokens: 2, heard: w };
    if (t.isStop && t1 && this.strong(t1, w)) return { words: 0, tokens: 1, heard: null }; // dropped "the"/"a"
    if (t.isName && (this.nameOk(t, w) || (t1 && ws[i + 1] && this.strong(t1, ws[i + 1])) || (t1 && this.strong(t1, w)))) {
      return t1 && this.strong(t1, w) ? { words: 0, tokens: 1, heard: null } : { words: 1, tokens: 1, heard: w };
    }
    if (this.close(t, w)) return { words: 1, tokens: 1, heard: w };
    return null;
  }

  // Is w a re-reading of one of the few words just before token j? Students
  // often go back a word or two; that is never an error.
  rereadOf(j, w) {
    for (let k = j - 1; k >= Math.max(0, j - 3); k--) if (this.strong(this.tokens[k], w)) return true;
    return false;
  }

  concatMatch(tok, words, i, fn = this.strong.bind(this)) {
    // "photo synthesis" → photosynthesis (recognisers often split long words)
    const max = tok.norm.length >= 10 ? 3 : 2;
    let joined = words[i];
    for (let k = 1; k < max && i + k < words.length; k++) {
      joined += words[i + k];
      if (fn(tok, joined)) return k; // extra words consumed
    }
    return 0;
  }

  // ── state changes ──────────────────────────────────────────────────────
  mark(i, st, heard = null) {
    this.status[i] = st;
    if (heard) this.heard[i] = heard;
  }

  advance(now) {
    this.cursor++;
    this.stray = 0;
    this.lastProgress = now;
    this.started = true;
  }

  stumble(index, reason, heard, now, events) {
    this.utt = null;
    this.liveErr = null;
    this.mode = 'hint';
    this.pending = null;
    this.hint = { index, reason, heard: heard || null, attempts: 0, t0: now };
    if (heard) this.heard[index] = heard;
    this.log.push({ t: now, type: 'stumble', index, reason, heard });
    events.push({ type: 'stumble', index, reason, heard });
  }

  // ── main entry: committed (final) words ────────────────────────────────
  feed(rawWords, now = Date.now()) {
    const events = [];
    let words = rawWords.filter((w) => w && !FILLERS.has(w));
    if (!words.length) return events;
    this.lastHeard = now;

    if (this.mode === 'hint') {
      words = this.feedHint(words, now, events);
      if (!words.length || this.mode === 'hint') return events;
    }

    // resolve a mismatch that was left open at the end of the previous batch
    if (this.pending && this.pending.index === this.cursor) {
      const c = this.cursor;
      const w0 = words[0];
      if (this.strong(this.tokens[c + 1], w0)) {
        this.mark(c, 'skipped', this.pending.heard);
        this.pending = null;
        this.advance(now);
      } else if (this.strong(this.tokens[c], w0)) {
        this.pending = null; // self-corrected; normal matching below takes it
      } else {
        this.stumble(c, 'mispronounced', this.pending.heard, now, events);
        return events;
      }
    }
    this.pending = null;

    for (let i = 0; i < words.length; i++) {
      if (this.done) break;
      const c = this.cursor;
      const t = this.tokens[c];
      let w = words[i];

      // digits from the recogniser ("2") against a word in the text ("two")
      if (/^\d+$/.test(w) && !/^\d+$/.test(t.norm) && !homophone(t.norm, w)) {
        words = [...words.slice(0, i), ...numberToWords(w), ...words.slice(i + 1)];
        w = words[i];
      }

      if (this.strong(t, w)) { this.mark(c, 'correct', w); this.advance(now); continue; }

      const extra = this.concatMatch(t, words, i);
      if (extra) { this.mark(c, 'correct', words.slice(i, i + extra + 1).join(' ')); this.advance(now); i += extra; continue; }

      const t1 = this.tokens[c + 1];
      if (t1 && this.strong({ ...t, norm: t.norm + t1.norm, isDict: t.isDict || t1.isDict }, w)) {
        this.mark(c, 'correct', w); this.advance(now); this.mark(c + 1, 'correct', w); this.advance(now); continue;
      }

      // jumped ahead (skipped one or more words)?
      let jumped = -1;
      for (let k = c + 1; k < Math.min(this.n, c + 6); k++) {
        if (!this.strong(this.tokens[k], w)) continue;
        const confirmed = len(w) >= 4 || (i + 1 < words.length && this.strong(this.tokens[k + 1], words[i + 1]));
        if (confirmed) { jumped = k; break; }
      }
      // a fuzzy look-ahead hit ("into" ≈ "and") never beats re-reading a word just read
      if (jumped > 0 && this.tokens[jumped].norm !== w && this.rereadOf(c, w)) jumped = -1;
      if (jumped > 0) {
        for (let j = c; j < jumped; j++) {
          const tj = this.tokens[j];
          this.mark(j, tj.isStop || tj.isName ? 'correct' : 'skipped');
          if (!tj.isStop && !tj.isName) this.log.push({ t: now, type: 'skip', index: j });
          this.advance(now);
        }
        this.mark(jumped, 'correct', w); this.advance(now);
        continue;
      }

      // re-reading the previous word or two: no penalty
      if (this.rereadOf(c, w)) continue;

      if (t.isStop) {
        this.stray++;
        if (this.stray >= 2) { this.mark(c, 'correct'); this.advance(now); i--; } // recogniser dropped "the"/"a"
        continue;
      }

      // names and small accent shifts pass
      const ok = this.acceptAt(words, i);
      if (ok && ok.words > 0) { for (let k = 0; k < ok.tokens; k++) { this.mark(this.cursor, 'correct', ok.heard); this.advance(now); } i += ok.words - 1; continue; }
      if (t.isName) { this.stray++; if (this.stray >= 2) { this.mark(c, 'correct'); this.advance(now); i--; } continue; }

      if (this.attempt(t, w)) {
        if (i + 1 < words.length || t.isDict) { this.stumble(c, 'mispronounced', w, now, events); return events; }
        this.pending = { index: c, heard: w, t: now }; // last word heard: wait a moment for more
        continue;
      }

      // an unrelated word, but the reading carried straight on: most likely the
      // recogniser misheard. Flag it (red underline) without stopping the reader.
      if (!t.isDict && i + 1 < words.length && this.strong(this.tokens[c + 1], words[i + 1])) {
        this.mark(c, 'skipped', w); this.log.push({ t: now, type: 'unclear', index: c, heard: w }); this.advance(now); continue;
      }
      this.stray++;
      if (this.stray >= 2) { this.stumble(c, 'struggling', w, now, events); return events; }
    }

    if (this.done) events.push({ type: 'done' });
    return events;
  }

  // words spoken while the hint card is open; returns words left for read mode
  feedHint(words, now, events) {
    const h = this.hint;
    const tok = this.tokens[h.index];
    let failed = false;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (SKIP_WORDS.has(w)) { this.skip(now); events.push({ type: 'skipped', index: h.index, byVoice: true }); return []; }
      if (REPEAT_WORDS.has(w) && !this.lenient(tok, w)) { events.push({ type: 'replay' }); continue; }
      const extra = this.lenient(tok, w) ? 0 : this.concatMatch(tok, words, i, this.lenient.bind(this));
      if (this.lenient(tok, w) || extra) {
        this.mark(h.index, 'recovered', words.slice(i, i + extra + 1).join(' '));
        this.cursor = h.index; this.advance(now);
        this.mode = 'read'; this.hint = null;
        this.log.push({ t: now, type: 'recovered', index: tok && this.cursor - 1 });
        events.push({ type: 'recovered', index: this.cursor - 1, attempts: h.attempts });
        if (this.done) events.push({ type: 'done' });
        return words.slice(i + extra + 1);
      }
      // student ignored the card and kept reading
      const t1 = this.tokens[h.index + 1], t2 = this.tokens[h.index + 2];
      if (t1 && this.strong(t1, w) && (!t2 || (i + 1 < words.length && this.strong(t2, words[i + 1])))) {
        this.mark(h.index, 'skipped', h.heard);
        this.cursor = h.index; this.advance(now);
        this.mode = 'read'; this.hint = null;
        events.push({ type: 'moved-on', index: h.index });
        return words.slice(i);
      }
      failed = true;
      h.lastHeard = w;
    }
    if (failed) {
      h.attempts++;
      events.push({ type: 'retry', index: h.index, attempts: h.attempts, heard: h.lastHeard });
    }
    return [];
  }

  skip(now = Date.now()) {
    if (this.mode !== 'hint') return;
    this.utt = null;
    const i = this.hint.index;
    this.mark(i, 'missed');
    this.log.push({ t: now, type: 'missed', index: i });
    this.cursor = i; this.advance(now);
    this.mode = 'read'; this.hint = null;
  }

  // Line up words with tokens [j, end) that are already committed, tolerating
  // recogniser revisions. Returns how many words and tokens were consumed.
  walk(ws, i, j, end) {
    while (i < ws.length && j < end) {
      const t = this.tokens[j];
      // same tolerance that accepted the word in the first place
      if (this.heard[j] === ws[i] || this.strong(t, ws[i]) || this.close(t, ws[i]) || this.nameOk(t, ws[i])) { i++; j++; continue; }
      const extra = this.concatMatch(t, ws, i);
      if (extra) { i += extra + 1; j++; continue; }
      if (this.rereadOf(j, ws[i])) { i++; continue; } // a word re-read: consumes no token
      if (t.isStop) { j++; continue; }
      if (j + 1 < end && this.strong(this.tokens[j + 1], ws[i])) { j++; continue; }
      i++; j++; // the recogniser revised a word we already accepted
    }
    return { i, j };
  }

  interim(rawWords, now = Date.now()) {
    const out = { committed: 0, preview: 0, error: null, events: [] };
    const ws = rawWords.filter((w) => w && !FILLERS.has(w));
    // Live text gone with no final (mic muted, session dropped): that utterance
    // is over. Keeping it would line the next one up against old words.
    if (!ws.length) { this.utt = null; this.liveErr = null; return out; }
    if (this.mode !== 'read' || this.done) { this.liveErr = null; return out; }
    if (!this.utt) this.utt = { start: this.cursor, end: this.cursor };
    if (this.utt.end !== this.cursor) this.utt.end = this.cursor;
    let { i } = this.walk(ws, 0, this.utt.start, this.utt.end);
    const stable = ws.length - 1; // the newest word may still change
    let err = null;
    while (i < stable && !this.done) {
      const c = this.cursor, t = this.tokens[c], w = ws[i];
      const ok = this.acceptAt(ws, i);
      if (ok && i + ok.words - 1 < stable) {
        for (let k = 0; k < ok.tokens; k++) { this.mark(this.cursor, 'correct', ok.heard); this.advance(now); }
        i += ok.words; out.committed += ok.tokens; continue;
      }
      // skipped the expected word and carried on with the next ones?
      const t1 = this.tokens[c + 1], t2 = this.tokens[c + 2];
      if (t1 && this.strong(t1, w) && (!t2 || (ws[i + 1] && this.strong(t2, ws[i + 1])))) {
        if (t.isDict) { this.stumble(c, 'skipped', null, now, out.events); return out; }
        this.mark(c, t.isStop || t.isName ? 'correct' : 'skipped');
        if (!t.isStop && !t.isName) this.log.push({ t: now, type: 'skip', index: c });
        this.advance(now); out.committed++; continue;
      }
      // went back to re-read a word or two: no penalty, the pointer stays
      if (this.rereadOf(c, w)) { i++; continue; }
      // a wrong word at the cursor, and the student has already said more
      err = { index: c, heard: w };
      break;
    }
    this.utt.end = this.cursor;
    if (out.committed) this.pending = null;
    if (err) {
      const newer = ws.length - 1 - i;
      const same = this.liveErr && this.liveErr.index === err.index;
      this.liveErr = { ...err, since: same ? this.liveErr.since : now };
      const tok = this.tokens[err.index];
      if (newer >= 2 || now - this.liveErr.since >= 450) {
        this.stumble(err.index, this.attempt(tok, err.heard) ? 'mispronounced' : 'struggling', err.heard, now, out.events);
        return out;
      }
      out.error = err.index;
      return out;
    }
    this.liveErr = null;
    out.preview = this.preview(ws.slice(i));
    return out;
  }

  final(rawWords, now = Date.now()) {
    const ws = rawWords.filter((w) => w && !FILLERS.has(w));
    let rest = ws;
    if (this.utt && this.mode === 'read') rest = ws.slice(this.walk(ws, 0, this.utt.start, this.utt.end).i);
    this.utt = null;
    this.liveErr = null;
    if (!rest.length) {
      this.lastHeard = now;
      return this.done ? [{ type: 'done' }] : [];
    }
    return this.feed(rest, now);
  }

  // interim words: how many tokens past the cursor can be lit provisionally
  preview(rawWords) {
    if (this.mode !== 'read') return 0;
    const words = rawWords.filter((w) => w && !FILLERS.has(w));
    let c = this.cursor, count = 0;
    for (let i = 0; i < words.length && c < this.n; i++) {
      const t = this.tokens[c];
      if (this.strong(t, words[i])) { c++; count++; continue; }
      const extra = this.concatMatch(t, words, i);
      if (extra) { c++; count++; i += extra; continue; }
      if (t.isStop && this.strong(this.tokens[c + 1], words[i])) { c += 2; count += 2; continue; }
      break;
    }
    return count;
  }

  // called on a timer: open a hint if the student paused on a wrong word or stalled
  tick(now = Date.now(), { stallMs = 6500, interimActive = false } = {}) {
    if (this.mode !== 'read' || this.done) return null;
    const events = [];
    if (this.liveErr && now - this.liveErr.since >= 700) {
      const e = this.liveErr;
      this.stumble(e.index, this.attempt(this.tokens[e.index], e.heard) ? 'mispronounced' : 'struggling', e.heard, now, events);
      return events[0];
    }
    if (this.pending && now - this.pending.t > 1100 && !interimActive) {
      this.stumble(this.pending.index, 'mispronounced', this.pending.heard, now, events);
      return events[0];
    }
    if (!stallMs || !this.started || interimActive) return null;
    const c = this.cursor;
    const prev = this.tokens[c - 1]?.display || '';
    const sentenceBreak = /[.!?।"”]$/.test(prev);
    const wait = sentenceBreak ? stallMs * 1.5 : stallMs;
    if (now - this.lastProgress < wait) return null;
    let idx = c;
    while (idx < this.n - 1 && this.tokens[idx].isStop) idx++; // hint the hard word, not "the"
    for (let j = c; j < idx; j++) { this.mark(j, 'correct'); this.advance(now); }
    this.stumble(idx, 'stalled', null, now, events);
    return events[0];
  }

  stats() {
    const reached = Math.min(this.cursor, this.n);
    const count = (s) => this.status.slice(0, reached).filter((x) => x === s).length;
    const correct = count('correct'), recovered = count('recovered'), skipped = count('skipped'), missed = count('missed');
    const accuracy = reached ? Math.round((correct / reached) * 100) : 0;
    return { reached, total: this.n, correct, recovered, skipped, missed, accuracy, passed: correct + recovered };
  }

  trickyWords() {
    const seen = new Map();
    this.log.forEach((e) => {
      if (e.index == null || e.index >= this.n) return;
      const tok = this.tokens[e.index];
      if (!tok || (tok.isStop && e.type !== 'stumble')) return;
      const prev = seen.get(e.index) || { index: e.index, word: tok.display.replace(/[^\p{L}\p{N}'’]/gu, ''), norm: tok.norm, reasons: new Set(), heard: null };
      if (e.type !== 'recovered') prev.reasons.add(e.type === 'stumble' ? e.reason : e.type);
      if (e.heard) prev.heard = e.heard;
      seen.set(e.index, prev);
    });
    return [...seen.values()].filter((x) => x.reasons.size).map((x) => ({ ...x, reasons: [...x.reasons], outcome: this.status[x.index] }));
  }
}
