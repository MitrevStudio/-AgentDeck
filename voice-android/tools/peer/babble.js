// What the phone's microphone hears in a test: twelve seconds of "syllables" of uneven length and with uneven gaps,
// each on one of five pitches. A phone suppresses noise, and a steady tone - also one in even beats - is noise to it:
// it is let through at first and gone some seconds later. This stays, as speech does, and its pitches can be told from
// any other sound of a test. Always the same. Used by page.js and by e2e/emulator-audio.mjs.
(() => {
  const PITCHES = [500, 700, 900, 1200, 1500], SECONDS = 12;
  function make(rate) {
    const out = new Float32Array(rate * SECONDS);
    let seed = 7;
    const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
    for (let t = 0, last = -1; ;) {
      let k = Math.floor(random() * PITCHES.length);
      if (k === last) k = (k + 1) % PITCHES.length;
      last = k;
      const long = 0.12 + 0.16 * random(), loud = 0.6 + 0.4 * random(), from = Math.round(t * rate), n = Math.round(long * rate);
      if (from + n > out.length) return out;
      for (let i = 0; i < n; i++) out[from + i] = loud * Math.min(1, i / (0.015 * rate), (n - i) / (0.03 * rate)) * Math.sin(2 * Math.PI * PITCHES[k] * i / rate);
      t += long + 0.06 + 0.25 * random();
    }
  }
  const babble = { PITCHES, make, is: hz => PITCHES.some(p => Math.abs(p - hz) < 40) };
  if (typeof module === "object") module.exports = babble; else globalThis.babble = babble;
})();
