// One end of a WebRTC call, as either side: answers an offer (peer.cjs, the part of OpenAI) or makes one
// (e2e/phone-chromium.mjs, the part of the phone). What it says is made here, what it hears is measured here; nothing
// is recorded and nothing is played on this computer. Driven through `peer` by executeJavaScript.
const STEP_MS = 40, KEEP_MS = 180_000;
const SOUND = 0.004; // RMS (0..1) from which it counts as a sound; a muted track is far below, a tone here far above

const ctx = new AudioContext({ sampleRate: 48000, sinkId: { type: "none" } });
const out = ctx.createMediaStreamDestination();
out.channelCount = 1;
const ears = ctx.createAnalyser();
ears.fftSize = 4096;
ears.smoothingTimeConstant = 0;
const echo = ctx.createGain(), echoDelay = ctx.createDelay(1);
echo.gain.value = 0;
echoDelay.delayTime.value = 0.25;
ears.connect(echoDelay).connect(echo).connect(out);

let candidateAt = 0;
let pc = null, channel = null, remote = null, voice = null, micOn = true;
// When things first happened, in ms since 1970. goodbye: the other side closed the call (the state of the connection
// says so only when ICE times out, some seconds later).
const at = {};
const states = []; // { at, ice, connection }
const samples = []; // { at, rms, hz }
const first = name => { at[name] ??= Date.now(); };

// ---------- saying ----------
function silence() {
  if (!voice) return;
  const v = voice;
  voice = null;
  v.gain.gain.cancelScheduledValues(ctx.currentTime);
  v.gain.gain.setTargetAtTime(0, ctx.currentTime, 0.005);
  v.nodes.forEach(n => n.stop(ctx.currentTime + 0.05));
}

// kind: "tone" (a steady sine), "pulse" (the same in beats), "babble" (babble.js), "speech"
// (a voice-like buzz with moving formants, in syllables). ms 0: until the next command.
function say({ kind = "tone", hz = 1000, ms = 0, level = 0.4 } = {}) {
  silence();
  const t = ctx.currentTime, gain = ctx.createGain(), nodes = [];
  gain.gain.value = level;
  gain.connect(out);
  const beats = ctx.createGain();
  beats.connect(gain);
  if (kind === "babble") {
    const wave = babble.make(ctx.sampleRate), buffer = ctx.createBuffer(1, wave.length, ctx.sampleRate), player = ctx.createBufferSource();
    buffer.copyToChannel(wave, 0);
    Object.assign(player, { buffer, loop: true });
    player.connect(beats);
    nodes.push(player);
  } else if (kind === "speech") {
    const cords = ctx.createOscillator();
    cords.type = "sawtooth";
    cords.frequency.value = 130;
    const lilt = ctx.createOscillator(), depth = ctx.createGain();
    lilt.frequency.value = 0.7; depth.gain.value = 18;
    lilt.connect(depth).connect(cords.frequency);
    [[600, 7, 2.2], [1300, 9, 1.4], [2500, 10, 0.8]].forEach(([f, q, g], i) => {
      const formant = ctx.createBiquadFilter(), loud = ctx.createGain(), move = ctx.createOscillator(), by = ctx.createGain();
      formant.type = "bandpass"; formant.frequency.value = f; formant.Q.value = q; loud.gain.value = g;
      move.frequency.value = 1.3 + i * 0.6; by.gain.value = f * 0.25;
      move.connect(by).connect(formant.frequency);
      cords.connect(formant).connect(loud).connect(beats);
      nodes.push(move);
    });
    nodes.push(cords, lilt);
  } else {
    const o = ctx.createOscillator();
    o.frequency.value = hz;
    o.connect(beats);
    nodes.push(o);
  }
  if (kind === "pulse" || kind === "speech") {
    beats.gain.value = 0.5;
    const beat = ctx.createOscillator(), half = ctx.createGain();
    beat.type = "square"; beat.frequency.value = kind === "speech" ? 4 : 3; half.gain.value = 0.5;
    const soft = ctx.createBiquadFilter();
    soft.type = "lowpass"; soft.frequency.value = 40;
    beat.connect(half).connect(soft).connect(beats.gain);
    nodes.push(beat);
  }
  nodes.forEach(n => n.start(t));
  voice = { gain, nodes };
  if (ms > 0) {
    const mine = voice;
    setTimeout(() => { if (voice === mine) silence(); }, ms);
  }
  return Date.now();
}

// ---------- hearing ----------
const wave = new Float32Array(ears.fftSize), spectrum = new Float32Array(ears.frequencyBinCount);
setInterval(() => {
  if (!remote) return;
  ears.getFloatTimeDomainData(wave);
  // The level of the last 20 ms or so, the pitch of the last 85.
  let sum = 0;
  for (let i = wave.length - 1024; i < wave.length; i++) sum += wave[i] * wave[i];
  const rms = Math.sqrt(sum / 1024), now = Date.now();
  let hz = 0;
  if (rms >= SOUND) {
    first("sound");
    ears.getFloatFrequencyData(spectrum);
    let top = 2;
    for (let i = 3; i < spectrum.length - 1; i++) if (spectrum[i] > spectrum[top]) top = i;
    const [a, b, c] = [spectrum[top - 1], spectrum[top], spectrum[top + 1]], bend = a - 2 * b + c;
    hz = (top + (bend ? 0.5 * (a - c) / bend : 0)) * ctx.sampleRate / ears.fftSize;
  }
  samples.push({ at: now, rms, hz });
  while (samples.length && samples[0].at < now - KEEP_MS) samples.shift();
}, STEP_MS);

function listen(track) {
  remote = new MediaStream([track]);
  // Chromium decodes a remote track only for an element that plays it: a muted one.
  const sink = document.getElementById("sink");
  sink.srcObject = remote;
  sink.play().catch(e => console.error(`play: ${e.message}`));
  ctx.createMediaStreamSource(remote).connect(ears);
}

// ---------- the call ----------
function make() {
  if (pc) throw new Error("one call per page");
  pc = new RTCPeerConnection();
  const tell = () => {
    const last = states.at(-1);
    if (last?.ice === pc.iceConnectionState && last?.connection === pc.connectionState) return;
    states.push({ at: Date.now(), ice: pc.iceConnectionState, connection: pc.connectionState });
    if (pc.connectionState === "connected") first("connected");
  };
  pc.addEventListener("iceconnectionstatechange", tell);
  pc.addEventListener("connectionstatechange", tell);
  pc.addEventListener("icecandidate", e => { if (e.candidate?.candidate) candidateAt = Date.now(); });
  pc.addEventListener("track", e => { if (e.track.kind === "audio" && !remote) listen(e.track); });
  pc.addEventListener("datachannel", e => watch(e.channel));
}
function watch(ch) { channel = ch; ch.addEventListener("open", () => first("channel")); ch.addEventListener("close", () => first("goodbye")); if (ch.readyState === "open") first("channel"); }

// No STUN server, so the candidates are this computer's own and there within milliseconds; the browser takes a second
// more to call it complete. A short quiet after the last one is the end of them.
async function gathered(ms = 3000, quiet = 80) {
  const end = Date.now() + ms;
  while (pc.iceGatheringState !== "complete" && Date.now() < end) {
    if (candidateAt && Date.now() - candidateAt > quiet) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const track = () => { const t = out.stream.getAudioTracks()[0]; t.enabled = micOn; return t; };

ctx.resume(); // the spare page is warm when its call comes

window.peer = {
  say, silence,
  echo(on) { echo.gain.value = on ? 1 : 0; },
  mic(on) { micOn = Boolean(on); track(); },

  async answer(offer, greet) {
    first("offer");
    make();
    await ctx.resume();
    await pc.setRemoteDescription({ type: "offer", sdp: offer });
    first("remote");
    const t = pc.getTransceivers().find(x => x.receiver.track.kind === "audio");
    if (!t) throw new Error("no audio in the offer");
    t.direction = "sendrecv";
    await t.sender.replaceTrack(track());
    if (greet) say(greet); // from the very first packet
    await pc.setLocalDescription(await pc.createAnswer());
    first("local");
    await gathered();
    first("answer");
    return pc.localDescription.sdp;
  },

  async offer() {
    make();
    await ctx.resume();
    pc.addTrack(track(), out.stream);
    watch(pc.createDataChannel("oai-events"));
    await pc.setLocalDescription(await pc.createOffer());
    await gathered();
    first("offer");
    return pc.localDescription.sdp;
  },
  async accept(sdp) { first("answer"); await pc.setRemoteDescription({ type: "answer", sdp }); },

  hangUp() { silence(); pc?.close(); },

  // window ms back: what was heard in it. hz is the pitch heard longest among the sounding moments.
  async stats(ms = 1000) {
    const now = Date.now(), part = samples.filter(s => s.at > now - ms), loud = part.filter(s => s.hz);
    const bins = new Map();
    for (const s of loud) { const b = Math.round(s.hz / 20); bins.set(b, [...(bins.get(b) || []), s.hz]); }
    const best = [...bins.values()].sort((a, b) => b.length - a.length)[0] || [];
    const r = { now, state: states.at(-1) || { ice: "new", connection: "new" }, states, at, channel: channel?.readyState || "none", echo: echo.gain.value > 0, saying: Boolean(voice), rtp: null, sent: null, path: null,
      heard: { ms, samples: part.length, rms: Math.max(0, ...part.map(s => s.rms)), meanRms: part.reduce((a, s) => a + s.rms, 0) / (part.length || 1), sounding: loud.length / (part.length || 1), hz: best.length ? Math.round(best.reduce((a, b) => a + b, 0) / best.length) : 0 } };
    if (!pc || pc.connectionState === "closed") return r;
    const report = await pc.getStats(), all = [...report.values()];
    const i = all.find(s => s.type === "inbound-rtp" && s.kind === "audio"), o = all.find(s => s.type === "outbound-rtp" && s.kind === "audio");
    if (i) r.rtp = { packets: i.packetsReceived, lost: i.packetsLost, bytes: i.bytesReceived, level: i.audioLevel ?? 0, concealed: i.concealedSamples ?? 0, samples: i.totalSamplesReceived ?? 0, jitterMs: Math.round((i.jitter || 0) * 1000), lastAt: Math.round(i.lastPacketReceivedTimestamp || 0), codec: report.get(i.codecId)?.mimeType || "" };
    if (o) r.sent = { packets: o.packetsSent, bytes: o.bytesSent };
    const pair = report.get(all.find(s => s.type === "transport")?.selectedCandidatePairId);
    if (pair) {
      const l = report.get(pair.localCandidateId), m = report.get(pair.remoteCandidateId);
      r.path = { local: `${l?.address}:${l?.port}`, remote: `${m?.address}:${m?.port}`, remoteType: m?.candidateType, rttMs: Math.round((pair.currentRoundTripTime || 0) * 1000) };
    }
    return r;
  },
  // Every moment since then, for a look at when exactly something was heard.
  since(t) { return samples.filter(s => s.at >= t).map(s => ({ at: s.at, rms: Math.round(s.rms * 1e5) / 1e5, hz: Math.round(s.hz) })); }
};
