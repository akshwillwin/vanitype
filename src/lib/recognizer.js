// Thin, defensive wrapper around the browser's Web Speech API.
// Every start() of a recognition session can make Chrome ask for the
// microphone again (always, for pages opened from a file), so while the app
// itself is talking we MUTE (keep the session running, ignore what it hears)
// rather than stopping and restarting.
// Chrome stops continuous recognition every ~60 s or after silence, so we
// restart it ourselves; Android Chrome repeats earlier text inside new final
// results, so we strip what we have already seen.
import { spokenWords } from './text.js';

export const SpeechRec = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;
export const speechSupported = !!SpeechRec;

export class Recognizer {
  constructor({ lang = 'en-IN', continuous = true, onFinal, onInterim, onError, onState } = {}) {
    Object.assign(this, { lang, continuous, onFinal, onInterim, onError, onState });
    this.want = false;
    this.paused = false;
    this.active = false;
    this.rec = null;
    this.quickEnds = 0;
    this.muted = false;
    this.boundary = 0;   // results before this index belong to speech heard while muted
    this.resultCount = 0;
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
    const seen = new Set();
    let lastFinal = '';
    const startedAt = Date.now();
    this.resultCount = 0;
    this.boundary = this.muted ? Infinity : 0;

    rec.onstart = () => { this.active = true; this.onState?.('listening'); };
    rec.onspeechstart = () => this.onState?.('speech');
    rec.onresult = (e) => {
      if (this.rec !== rec || this.paused) return;
      this.resultCount = e.results.length;
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const text = r[0]?.transcript || '';
        const ignore = this.muted || i < this.boundary; // our own voice, or speech from before unmute
        if (r.isFinal) {
          if (seen.has(i)) continue;
          seen.add(i);
          if (ignore) continue; // never let our own voice shape the de-duplication below
          let fresh = text.trim();
          const lf = lastFinal.trim().toLowerCase();
          // Android repeats earlier text inside a longer final. Only strip when the
          // new final is strictly longer: saying the same word again is a real repeat.
          if (lf && fresh.length > lf.length && fresh.toLowerCase().startsWith(`${lf} `)) fresh = fresh.slice(lf.length);
          lastFinal = text;
          const words = spokenWords(fresh);
          if (words.length) this.onFinal?.(words, fresh);
        } else if (!ignore) {
          interim += ` ${text}`;
        }
      }
      if (this.muted) return;
      let live = interim.trim();
      const lf = lastFinal.trim().toLowerCase();
      if (lf && live.length > lf.length && live.toLowerCase().startsWith(`${lf} `)) live = live.slice(lf.length); // Android repeats finals in interim too
      this.onInterim?.(spokenWords(live), live.trim());
    };
    rec.onerror = (e) => {
      const code = e.error || 'unknown';
      if (code === 'no-speech' || code === 'aborted') return;
      if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') this.want = false;
      this.onError?.(code);
    };
    rec.onend = () => {
      if (this.rec === rec) { this.active = false; this.rec = null; }
      this.onInterim?.([], '');
      if (!this.want || this.paused) { this.onState?.('idle'); return; }
      // restart, backing off if the service keeps ending immediately
      this.quickEnds = Date.now() - startedAt < 1500 ? this.quickEnds + 1 : 0;
      if (this.quickEnds > 6) { this.want = false; this.onError?.('network'); this.onState?.('idle'); return; }
      setTimeout(() => this._spawn(), 150 + this.quickEnds * 250);
    };

    this.rec = rec;
    try { rec.start(); } catch (err) {
      this.rec = null;
      if (String(err?.name) !== 'InvalidStateError') this.onError?.('start-failed');
    }
  }

  // Keep listening but ignore everything until unmute(); speech that began
  // while muted (the app's own voice) is dropped even if it finalises later.
  mute() {
    this.muted = true;
    this.onInterim?.([], '');
  }

  unmute() {
    if (!this.muted) return;
    this.muted = false;
    this.boundary = this.resultCount;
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
