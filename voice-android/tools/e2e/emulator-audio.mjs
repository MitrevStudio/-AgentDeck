// The microphone and the loudspeaker (and the clipboard) of an Android emulator, over its gRPC port (emulator_controller.proto in the SDK:
// EmulatorController.injectAudio, streamAudio, setClipboard). A few calls of one service, so the frames are written by hand rather than
// with a gRPC library. Nothing is stored: what the phone plays becomes a level and a pitch every 40 ms.
import { createRequire } from "node:module";
import http2 from "node:http2";

const babble = createRequire(import.meta.url)("../peer/babble.js");

const RATE = 16000, SERVICE = "/android.emulation.control.EmulatorController/";
const STEP = RATE * 0.04, SIZE = 1024, KEEP = 180_000, SOUND = 0.004;

const varint = n => { const out = []; let v = BigInt(n); do { const b = Number(v & 127n); v >>= 7n; out.push(v ? b | 128 : b); } while (v); return Buffer.from(out); };
const field = (n, value) => (Buffer.isBuffer(value) ? Buffer.concat([varint(n << 3 | 2), varint(value.length), value]) : Buffer.concat([varint(n << 3), varint(value)]));
const FORMAT = Buffer.concat([field(1, RATE), field(3, 1)]); // mono, signed 16 bit
// The microphone in real time: what nobody records is overwritten. In the other mode the emulator waits for a recorder,
// and one that never comes left the whole phone standing still.
const LIVE = Buffer.concat([FORMAT, field(4, 1)]);
const frame = message => { const head = Buffer.alloc(5); head.writeUInt32BE(message.length, 1); return Buffer.concat([head, message]); };
function read(message) {
  const out = {};
  let i = 0;
  const number = () => { let v = 0n, shift = 0n; for (;;) { const b = message[i++]; v |= BigInt(b & 127) << shift; if (b < 128) return Number(v); shift += 7n; } };
  while (i < message.length) {
    const tag = number(), n = tag >> 3;
    if ((tag & 7) === 0) out[n] = number();
    else if ((tag & 7) === 2) { const len = number(); out[n] = message.subarray(i, i += len); }
    else throw new Error("unexpected field");
  }
  return out;
}

const window = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / SIZE));
function pitch(x) { // the strongest frequency of SIZE samples
  const re = Float64Array.from(x, (v, i) => v * window[i]), im = new Float64Array(SIZE);
  for (let i = 1, j = 0; i < SIZE; i++) { let bit = SIZE >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) [re[i], re[j]] = [re[j], re[i]]; }
  for (let len = 2; len <= SIZE; len *= 2) for (let i = 0; i < SIZE; i += len) for (let k = 0; k < len / 2; k++) {
    const a = -2 * Math.PI * k / len, c = Math.cos(a), s = Math.sin(a), p = i + k, q = p + len / 2;
    const r = re[q] * c - im[q] * s, m = re[q] * s + im[q] * c;
    re[q] = re[p] - r; im[q] = im[p] - m; re[p] += r; im[p] += m;
  }
  const mag = k => Math.log(Math.hypot(re[k], im[k]) + 1e-12);
  let top = 3;
  for (let k = 4; k < SIZE / 2 - 1; k++) if (mag(k) > mag(top)) top = k;
  const [a, b, c] = [mag(top - 1), mag(top), mag(top + 1)], bend = a - 2 * b + c;
  return (top + (bend ? 0.5 * (a - c) / bend : 0)) * RATE / SIZE;
}

export async function emulatorAudio({ port, token = "", log = () => {} }) {
  const client = http2.connect(`http://127.0.0.1:${port}`);
  await new Promise((resolve, reject) => { client.once("connect", resolve); client.once("error", reject); });
  client.on("error", e => log(`emulator audio: ${e.message}`));
  const open = method => {
    const s = client.request({ ":method": "POST", ":path": SERVICE + method, "content-type": "application/grpc", te: "trailers", ...(token ? { authorization: `Bearer ${token}` } : {}) });
    const said = h => { if (h["grpc-status"] && h["grpc-status"] !== "0") { s.refused = `${method}: ${h["grpc-status"]} ${decodeURIComponent(h["grpc-message"] || "")}`; log(`emulator audio: ${s.refused}`); } };
    s.on("response", said); s.on("trailers", said); s.on("error", e => log(`emulator audio: ${method}: ${e.message}`));
    return s;
  };

  // ---------- the loudspeaker ----------
  const samples = [];
  let rest = Buffer.alloc(0), pcm = [];
  const ears = open("streamAudio");
  ears.end(frame(FORMAT));
  ears.on("data", d => {
    rest = Buffer.concat([rest, d]);
    while (rest.length >= 5 && rest.length >= 5 + rest.readUInt32BE(1)) {
      const n = rest.readUInt32BE(1), m = read(rest.subarray(5, 5 + n));
      rest = rest.subarray(5 + n);
      const audio = m[3] || Buffer.alloc(0);
      for (let i = 0; i + 1 < audio.length; i += 2) pcm.push(audio.readInt16LE(i) / 32768);
      while (pcm.length >= SIZE) {
        const x = pcm.slice(0, SIZE);
        pcm = pcm.slice(STEP);
        let sum = 0;
        for (let i = SIZE - STEP; i < SIZE; i++) sum += x[i] * x[i];
        const rms = Math.sqrt(sum / STEP);
        // By when it came: the emulator sends a sound as it is played.
        samples.push({ at: Date.now(), rms, hz: rms >= SOUND ? pitch(x) : 0 });
      }
      while (samples.length && samples[0].at < Date.now() - KEEP) samples.shift();
    }
  });

  // ---------- the microphone ----------
  const wave = babble.make(RATE);
  let mouth = null, voice = null, t = 0, due = 0, sent = 0, held = 0, opened = 0, resting = 0;
  const speak = setInterval(() => {
    const now = Date.now();
    if (!mouth || mouth.destroyed || mouth.refused) {
      if (!voice || resting > now) return;
      mouth = open("injectAudio"); opened++; mouth.resume(); due = now; resting = now + 500;
    }
    if (due < now - 120) due = now; // late: what is missed is missed, a burst would run over the emulator's 300 ms
    while (due < now + 80) {
      due += 40;
      const audio = Buffer.alloc(STEP * 2);
      for (let i = 0; i < STEP; i++, t++) {
        const v = !voice ? 0 : voice.kind === "babble" ? wave[t % wave.length] : Math.sin(2 * Math.PI * voice.hz * t / RATE);
        audio.writeInt16LE(Math.round(32000 * (voice?.level ?? 0.4) * v), i * 2);
      }
      if (mouth.writableNeedDrain) { held++; continue; }
      sent++;
      mouth.write(frame(Buffer.concat([field(1, LIVE), field(2, now * 1000), field(3, audio)])));
    }
  }, 20);

  // One message there, nothing of note back.
  const tell = (method, message) => new Promise((resolve, reject) => {
    const s = open(method);
    s.on("close", () => (s.refused || s.rstCode ? reject(new Error(s.refused || `${method}: ${s.rstCode}`)) : resolve()));
    s.resume();
    s.end(frame(message));
  });

  await new Promise(resolve => setTimeout(resolve, 500));
  if (ears.refused) { clearInterval(speak); client.destroy(); throw new Error(ears.refused); }
  return {
    say(spec) { voice = spec; },
    // Pieces of 40 ms sent to the microphone, and not sent because the emulator took no more; its streams so far.
    fed: () => ({ sent, held, opened, voice: voice?.kind || "none" }),
    clipboard: text => tell("setClipboard", field(1, Buffer.from(text))), // the phone's
    hears(ms) {
      const part = samples.filter(s => s.at > Date.now() - ms), loud = part.filter(s => s.hz), bins = new Map();
      for (const s of loud) { const b = Math.round(s.hz / 20); bins.set(b, [...(bins.get(b) || []), s.hz]); }
      const best = [...bins.values()].sort((a, b) => b.length - a.length)[0] || [];
      return { ms, samples: part.length, rms: Math.max(0, ...part.map(s => s.rms)), sounding: loud.length / (part.length || 1), hz: best.length ? Math.round(best.reduce((a, b) => a + b, 0) / best.length) : 0 };
    },
    firstHeard: (hz, since) => samples.find(s => s.at >= since && Math.abs(s.hz - hz) < 40)?.at || 0,
    close() { clearInterval(speak); try { mouth?.end(); } catch { /* gone */ } client.destroy(); }
  };
}
