// Live Mode's hidden audio page: the microphone, the peer connection with OpenAI's Live API and the assistant's
// voice. It makes the SDP offer and plays what comes back; the main process posts the offer with the API key and
// talks to the session over its own WebSocket, so this page holds no key and sends no command to the service.
//
// Commands (livemode-page:command), one at a time: devices, start, answer, mute, duck, stop. Out: the offer, the
// levels of both sides about thirty times a second, and the state of the connection.
const api = window.liveModePage;
const out = document.getElementById("out");

// A two-way call, unlike dictation: the assistant's voice from the loudspeakers must not come back as speech.
const CALL = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
const ICE_WAIT_MS = 10_000;
const LEVELS_MS = 33;
const BANDS = 16;

let cur = null;
let queue = Promise.resolve();

const failure = e => ({ name: e?.name || "Error", message: e?.message || String(e) });
// Whether the microphone track is silent at its source now (null: no connection). Every state the page sends says
// it, so main can check that "muted" on the screen is true of the track.
const trackMuted = () => (cur ? cur.mic.getAudioTracks().every(track => !track.enabled) : null);

async function teardown() {
  const c = cur;
  cur = null;
  if (!c) return;
  clearInterval(c.meter);
  for (const node of [c.micSource, c.outSource]) { try { node?.disconnect(); } catch {} }
  try { c.channel?.close(); } catch {}
  try { c.pc.close(); } catch {}
  c.mic.getTracks().forEach(track => { track.onended = null; track.stop(); });
  try { out.pause(); } catch {}
  out.srcObject = null;
  out.muted = false;
  try { await c.ctx.close(); } catch {}
}

async function devices() {
  const all = await navigator.mediaDevices.enumerateDevices();
  return all.filter(d => d.kind === "audioinput").map(d => ({ deviceId: d.deviceId, label: d.label }));
}

async function openMicrophone(deviceId) {
  const audio = { ...CALL };
  if (deviceId) audio.deviceId = { exact: deviceId };
  try { return await navigator.mediaDevices.getUserMedia({ audio }); }
  catch (e) {
    // The saved microphone is gone: the default one is better than no conversation.
    if (!deviceId || deviceId === "default" || !["NotFoundError", "OverconstrainedError"].includes(e?.name)) throw e;
    return navigator.mediaDevices.getUserMedia({ audio: { ...CALL } });
  }
}

// The offer is sent whole (no trickle): the service takes one SDP in one HTTP request.
function gathered(pc) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timer); pc.removeEventListener("icegatheringstatechange", onState); };
    const timer = setTimeout(() => {
      done();
      // Some candidates are enough to try with; none at all is a failure.
      if (/\ba=candidate:/.test(pc.localDescription?.sdp || "")) resolve();
      else reject(new Error("Timed out while gathering ICE candidates"));
    }, ICE_WAIT_MS);
    function onState() {
      if (pc.iceGatheringState !== "complete") return;
      done();
      resolve();
    }
    pc.addEventListener("icegatheringstatechange", onState);
    onState();
  });
}

function analyser(ctx) {
  const node = ctx.createAnalyser();
  node.fftSize = 512;
  node.smoothingTimeConstant = 0.6;
  return node;
}

// → { level 0..1, bands: BANDS numbers 0..1 }. The level is the RMS of the wave, lifted so that speech fills the
// range; the bands cover the voice range (up to about 6 kHz), wider towards the top.
function measure(node, wave, spectrum, sampleRate) {
  node.getByteTimeDomainData(wave);
  let sum = 0;
  for (let i = 0; i < wave.length; i++) { const v = (wave[i] - 128) / 128; sum += v * v; }
  const level = Math.min(1, Math.sqrt(sum / wave.length) * 4);
  node.getByteFrequencyData(spectrum);
  const top = Math.min(spectrum.length, Math.max(BANDS, Math.round(6000 / (sampleRate / 2) * spectrum.length)));
  const bands = [];
  for (let b = 0; b < BANDS; b++) {
    const from = Math.floor(top * (b / BANDS) ** 2), to = Math.max(from + 1, Math.floor(top * ((b + 1) / BANDS) ** 2));
    let total = 0;
    for (let i = from; i < to; i++) total += spectrum[i];
    bands.push(Math.round(total / (to - from) / 255 * 100) / 100);
  }
  return { level: Math.round(level * 1000) / 1000, bands };
}

const SILENT = Object.freeze({ level: 0, bands: new Array(BANDS).fill(0) });

// muted: the conversation is muted - the track starts disabled, so not a moment of sound leaves before main's mute.
async function start({ id, deviceId, muted = false }) {
  await teardown();
  const mic = await openMicrophone(deviceId);
  for (const track of mic.getAudioTracks()) track.enabled = !muted;
  let c;
  try {
    const pc = new RTCPeerConnection();
    const ctx = new AudioContext();
    c = { pc, mic, ctx, channel: null, micNode: analyser(ctx), outNode: null, micSource: null, outSource: null, meter: null, muted: Boolean(muted), ducked: false };
    cur = c;
    c.micSource = ctx.createMediaStreamSource(mic);
    c.micSource.connect(c.micNode);

    pc.addEventListener("track", event => {
      if (cur !== c || event.track.kind !== "audio") return;
      const stream = new MediaStream([event.track]);
      // Played by the element (the echo canceller hears what the element plays); the analyser only listens in.
      out.srcObject = stream;
      out.play().catch(e => { if (cur === c) api.state({ ice: pc.iceConnectionState, error: failure(e) }); });
      try { c.outSource?.disconnect(); } catch {}
      c.outNode = analyser(ctx);
      c.outSource = ctx.createMediaStreamSource(stream);
      c.outSource.connect(c.outNode);
    });
    for (const track of mic.getAudioTracks()) {
      pc.addTrack(track, mic);
      // Unplugged, or taken away by the system.
      track.onended = () => { if (cur === c) api.state({ ice: pc.iceConnectionState, muted: trackMuted(), error: { name: "MicrophoneEnded", message: "the microphone was disconnected" } }); };
    }
    // The service wants its event channel in the offer. Main has the events on its own socket; this one stays unused.
    c.channel = pc.createDataChannel("oai-events");
    const tell = () => { if (cur === c) api.state({ ice: pc.iceConnectionState, connection: pc.connectionState, muted: trackMuted() }); };
    pc.addEventListener("iceconnectionstatechange", tell);
    pc.addEventListener("connectionstatechange", tell);

    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    if (cur !== c) throw new Error("stopped");
    if (ctx.state !== "running") await ctx.resume().catch(() => {});

    const wave = new Uint8Array(c.micNode.fftSize), spectrum = new Uint8Array(c.micNode.frequencyBinCount);
    c.meter = setInterval(() => {
      if (cur !== c) return;
      const m = c.muted ? SILENT : measure(c.micNode, wave, spectrum, ctx.sampleRate);
      const o = c.outNode && !c.ducked ? measure(c.outNode, wave, spectrum, ctx.sampleRate) : SILENT;
      api.levels({ mic: m.level, out: o.level, micBands: m.bands, outBands: o.bands });
    }, LEVELS_MS);

    const track = mic.getAudioTracks()[0];
    api.offer({ id, sdp: pc.localDescription.sdp, label: track?.label || "", deviceId: track?.getSettings().deviceId || deviceId || "", muted: trackMuted() });
  } catch (e) {
    if (cur === c || !c) { if (c) await teardown(); else mic.getTracks().forEach(track => track.stop()); }
    throw e;
  }
}

async function answer({ sdp }) {
  const c = cur;
  if (!c) throw new Error("no connection to answer");
  await c.pc.setRemoteDescription({ type: "answer", sdp: String(sdp || "") });
}

// The track goes silent at the source: nothing said while muted leaves this computer.
function mute({ on }) {
  if (!cur) return;
  cur.muted = Boolean(on);
  cur.mic.getAudioTracks().forEach(track => { track.enabled = !cur.muted; });
}

// The assistant's voice off here and now: the service has no way to take back speech already on its way.
function duck({ on }) {
  if (!cur) return;
  cur.ducked = Boolean(on);
  out.muted = cur.ducked;
}

const handlers = { devices, start, answer, mute, duck, stop: teardown };

api.onCommand(msg => {
  const { id, cmd } = msg || {};
  queue = queue
    .then(() => {
      if (!Object.hasOwn(handlers, cmd)) throw new Error(`unknown command: ${cmd}`);
      return handlers[cmd](msg);
    })
    .then(value => {
      if (cmd === "devices") api.devices({ id, devices: value });
      else if (cmd !== "start") api.state({ id, ice: cur?.pc.iceConnectionState || "closed", muted: trackMuted() }); // start is answered by the offer
    }, e => api.state({ id, ice: cur?.pc.iceConnectionState || "closed", muted: trackMuted(), error: failure(e) }));
});
