// Thin, defensive wrapper around the browser's Web Speech API.
// Every start() of a recognition session can make Chrome ask for the
// microphone again (always, for pages opened from a file), so while the app
// itself is talking we MUTE (keep the session running, ignore what it hears)
// rather than stopping and restarting.
// Chrome stops continuous recognition every ~60 s or after silence, so we
// restart it ourselves; Android Chrome repeats earlier text inside new final
// results, so we strip what we have already seen.
//
// One utterance, one text. Chrome splits live speech into several results (a
// stable one and an unstable tail) and often finalises the stable part while
// the tail is still changing. If each piece went to the reading engine on its
// own, the tail would be lined up against the wrong words. So the engine gets
// everything not yet handed over as ONE growing interim text, and a final only
// once no result is still live (or the session ends: Chrome never finalises
// what was live when it stops, so we pass that on as final rather than lose it).
import { spokenWords } from './text.js';

export const SpeechRec = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;
export const speechSupported = !!SpeechRec;

// Android repeats earlier text inside a longer result. Only strip when the new
// text is strictly longer: saying the same word again is a real repeat.
function stripRepeat(text, prev) {
  const t = String(text || '').trim();
  const p = String(prev || '').trim().toLowerCase();
  return p && t.length > p.length && t.toLowerCase().startsWith(`${p} `) ? t.slice(p.length).trim() : t;
}

export class Recognizer {
  constructor({ lang = 'en-IN', continuous = true, onFinal, onInterim, onError, onState } = {}) {
    Object.assign(this, { lang, continuous, onFinal, onInterim, onError, onState });
    this.want = false;
    this.paused = false;
    this.active = false;
    this.rec = null;
    this.quickEnds = 0;
    this.muted = false;
    this.from = 0;        // first result not yet handed to onFinal (or heard while muted)
    this.resultCount = 0;
    this.liveText = '';   // what onInterim last reported, still waiting for a final
  }

  start() {
    if (!SpeechRec) { this.onError?.('unsupported'); return; }
    this.want = true;
    this.paused = false;
    this._spawn();
  }

  _spawn() {
    if (this.rec || this.active || !this.want || this.paused) return;
    const rec = new SpeechRec();
    rec.lang = this.lang;
    rec.continuous = this.continuous;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    let lastFinal = ''; // raw text of the last result handed over (Android de-duplication)
    const startedAt = Date.now();
    this.resultCount = 0;
    this.from = 0;
    this.liveText = '';

    rec.onstart = () => { this.active = true; this.onState?.('listening'); };
    rec.onspeechstart = () => this.onState?.('speech');
    rec.onresult = (e) => {
      if (this.rec !== rec || this.paused) return;
      const res = e.results;
      this.resultCount = res.length;
      if (this.from > res.length) this.from = 0; // the browser started a fresh result list
      // Our own voice: everything heard so far is dropped, even if it finalises later.
      if (this.muted) { this.from = res.length; this.liveText = ''; return; }
      // Read from the first result not yet handed over, NOT from e.resultIndex:
      // an earlier result that is still live but unchanged must stay in the text.
      const pieces = [];
      let prev = lastFinal, live = false;
      for (let i = this.from; i < res.length; i++) {
        const raw = res[i][0]?.transcript || '';
        const piece = stripRepeat(raw, prev);
        if (piece) pieces.push(piece);
        prev = raw;
        if (!res[i].isFinal) live = true;
      }
      const text = pieces.join(' ').replace(/\s+/g, ' ').trim();
      if (live) {
        this.liveText = text;
        this.onInterim?.(spokenWords(text), text);
        return;
      }
      // every result is final: hand the whole utterance over at once
      this.from = res.length;
      this.liveText = '';
      if (pieces.length) lastFinal = prev;
      const words = spokenWords(text);
      if (words.length) this.onFinal?.(words, text);
    };
    rec.onerror = (e) => {
      const code = e.error || 'unknown';
      if (code === 'no-speech' || code === 'aborted') return;
      if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') this.want = false;
      this.onError?.(code);
    };
    rec.onend = () => {
      const own = this.rec === rec; // false when we stopped it ourselves
      if (own) { this.active = false; this.rec = null; }
      // The session ended on its own with words still live. Chrome will never
      // finalise them, so pass them on as final instead of losing them.
      const left = own && !this.muted && this.want && !this.paused ? this.liveText : '';
      this.liveText = '';
      const leftWords = spokenWords(left);
      if (leftWords.length) this.onFinal?.(leftWords, left);
      else this.onInterim?.([], '');
      if (!this.want || this.paused) { this.onState?.('idle'); return; }
      // Restart at once so speech does not fall into a gap; back off only if
      // the service keeps ending immediately (offline, service busy).
      this.quickEnds = Date.now() - startedAt < 1500 ? this.quickEnds + 1 : 0;
      if (this.quickEnds > 6) { this.want = false; this.onError?.('network'); this.onState?.('idle'); return; }
      if (this.quickEnds <= 1) this._spawn();
      else setTimeout(() => this._spawn(), this.quickEnds * 250);
    };

    this.rec = rec;
    try { rec.start(); this.startRetries = 0; } catch (err) {
      this.rec = null;
      // The previous session has not let go of the mic yet: try again shortly
      // instead of silently going deaf.
      if (String(err?.name) === 'InvalidStateError') {
        if ((this.startRetries = (this.startRetries || 0) + 1) <= 20) setTimeout(() => this._spawn(), 50);
        return;
      }
      this.onError?.('start-failed');
    }
  }

  // Keep listening but ignore everything until unmute(); speech that began
  // while muted (the app's own voice) is dropped even if it finalises later.
  mute() {
    this.muted = true;
    this.liveText = '';
    this.onInterim?.([], '');
  }

  unmute() {
    if (!this.muted) return;
    this.muted = false;
    this.from = this.resultCount; // a result still live now began while we were talking
    if (!this.active && this.want && !this.paused) this._spawn();
  }

  // stop the session entirely (only when the mic must really be released)
  pause() {
    this.paused = true;
    const r = this.rec;
    this.rec = null;
    this.active = false;
    try { r?.abort(); } catch { /* ignore */ }
    this.onInterim?.([], '');
  }

  resume() {
    if (!this.want) return;
    this.paused = false;
    this._spawn();
  }

  stop() {
    this.want = false;
    this.paused = false;
    this.muted = false;
    const r = this.rec;
    this.rec = null;
    this.active = false;
    try { r?.abort(); } catch { /* ignore */ }
    this.onState?.('idle');
  }
}

export function micErrorMessage(code) {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone access is blocked here. Allow the mic from the address bar (or open the deployed site, since embedded previews block it). Demo Mode still works.';
    case 'audio-capture': return 'No microphone was found. Plug one in or use Demo Mode.';
    case 'network': return "The browser's speech service could not be reached. Voice reading needs an internet connection in Chrome or Edge.";
    case 'language-not-supported': return 'This browser cannot recognise that language yet. Try Chrome on Android or desktop.';
    case 'unsupported': return 'Voice reading needs Chrome or Edge (desktop or Android). Demo Mode works in any browser.';
    default: return `Speech recognition stopped (${code}). Tap the mic to try again.`;
  }
}
