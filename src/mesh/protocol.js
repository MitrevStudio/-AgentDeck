// What two nodes say to each other over one WebSocket, the same both ways: text frames carry JSON - a request
// { id, method, params }, its answer { id, result } or { id, error: { code, message } }, and an event
// { event, data } nobody answers; binary frames (terminal output and input, frames.js) pass through untouched. A
// request the other side does not answer in time fails with code "timeout"; one sent on a closed link with "closed".
//
// A request or an answer that carries bytes - a piece of a file, of a relay tunnel - goes as one binary frame when
// the peer takes those (its hello says `bytes: 1`): [type:1][id:4 BE][head length:2 BE][head: JSON][the bytes],
// the head being { method, params } or { result }. The receiver finds the bytes as `bytes` (a Uint8Array) in the
// params or in the result - set last, so nothing in the head can stand in for them. To a peer that does not take
// them the same bytes go as base64 text in `data`, as they always did (as text they are a third bigger, and a piece
// of a file inside a tunnel was that twice). What may ask and what is asked are the same either way: a binary
// request goes through onRequest like any other.
const { HostError } = require("../host/errors");

const PROTOCOL = 1;
// What this build of the mesh can do with a peer that can do it too, told in the hello as `level`. PROTOCOL is for
// two nodes that cannot talk at all; this is for two that can, but not about everything: a peer with a lower level
// works, and is listed as `outdated` (links.js, web-client.js nodes()) so that Settings can say "update it for the
// rest". Raise it with a change of that kind, and say here what the level brought.
//   1 (or no level told): everything before levels.
//   2: relay tunnels with flow control and several pieces at once (relay.js); forwarded ports (PORT-FORWARDING.md).
//   3: pair.invite for a paired phone, so that it can add another device itself (links.js manage, MOBILE.md 4.1).
//   4: a phone reaches later the computers its code could not carry: pair.invite { also }, peers.adopt, peers.offers,
//      peers.redeem
//      (grants.js, MOBILE.md 4.2).
// What only changes how two nodes carry the same things is not a level: each says it on its own in its hello and is
// taken at its word - `wide: 1`: its relay tunnels take many pieces at once and bound what they hold (relay.js);
// `bytes: 1`: bytes as bytes (above). A node that says neither is talked to as before, whatever its level.
const LEVEL = 4;
// Whether a peer that said `info` in its hello is behind this build.
const outdated = info => (Number(info?.level) || 1) < LEVEL;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_TEXT = 16 * 1024 * 1024;
// The two frames with bytes (frames.js has 0-5), and how long their JSON head may be.
const ASK_BYTES = 0x10, ANSWER_BYTES = 0x11, HEAD_MAX = 16 * 1024, MAX_ID = 0xffffffff;
const encoder = new TextEncoder(), decoder = new TextDecoder();
const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
// Runs in the phone's WebView too: a Buffer only where there is one.
function toBase64(bytes) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return btoa(s);
}
// -> the frame, or null when it cannot be one (the head too long, an id that is no 32-bit number): sent as text then.
function withBytes(type, id, head, bytes) {
  if (!Number.isInteger(id) || id < 0 || id > MAX_ID) return null;
  const h = encoder.encode(JSON.stringify(head));
  if (h.length > HEAD_MAX) return null;
  const out = new Uint8Array(7 + h.length + bytes.length), v = new DataView(out.buffer);
  out[0] = type;
  v.setUint32(1, id);
  v.setUint16(5, h.length);
  out.set(h, 7);
  out.set(bytes, 7 + h.length);
  return out;
}
// The bulk of a link - the pieces of a file and of a relay tunnel - waits its turn behind everything else: a piece
// goes out only while little of the link is waiting to go, so a keystroke, a terminal's output and every answer pass
// the megabytes of a file under way instead of standing behind them (they are a piece behind at most, the one already
// going). A request by its method; files.read by its answer, which is the piece. relay.close is with relay.data: it
// must not pass the last pieces of its tunnel.
// The bulk is two lines, a file's pieces and the tunnels' pieces, each in its own order and taken in turn: a file
// between two computers does not stand in front of what a tunnel on the same link carries (a phone's link to a
// third computer), nor the other way round.
const BULK_ASKED = new Map([["files.write", "file"], ["relay.data", "tunnel"], ["relay.close", "tunnel"]]);
const BULK_ANSWERED = new Map([["files.read", "file"]]);
// A piece goes while no more than this waits on the link. A link that says when it has emptied (a socket's "drain")
// is asked then; any other is looked at every BULK_POLL_MS, and takes more at once so that the looking is not what
// bounds its speed.
const BULK_LOW = 64 * 1024, BULK_LOW_POLLED = 256 * 1024, BULK_POLL_MS = 5;
// The bulk is never left standing: on a link kept full by something else (a terminal that prints without end) the
// piece in front goes after this long all the same, one such piece in that time - slowly, but before its request's
// time is out (a tunnel's piece that is not answered takes the tunnel with it). Only by something else: while a
// piece of the bulk handed over earlier has not left the link yet, the link is full of the bulk's own and is merely
// slow - pushing more into it would only pile up pieces whose requests then run out of time.
const BULK_PATIENCE_MS = 1000;
// With more than this much of the tunnels' pieces waiting their turn the link is narrower than what is sent on it
// (bulkBusy): a tunnel adds no more pieces until there is room again (bulkRoom; relay.js, web-client.js), so that
// what it carries from then on - a keystroke among it - is not behind megabytes handed over ahead. A file's pieces
// do not count: one of them alone is more than this, and a file under way would hold every tunnel to one piece.
const BULK_BUSY = 160 * 1024;

// ws: an open WebSocket (ws package), or what web-link.js makes that behaves like one (a phone's Noise link: text
// arrives as a string, binary as bytes; it runs in the phone's WebView too). onRequest(method, params) -> the result (or throws); onEvent(name, data);
// onBinary(buffer); onClose(code, reason). bytes() -> whether the peer takes bytes as bytes (its hello, above).
function createLink(ws, { onRequest = () => { throw new HostError("unknownMethod"); }, onEvent = () => {}, onBinary = () => {}, onClose = () => {}, bytes: takesBytes = () => false, heartbeatMs = 15000 } = {}) {
  const pending = new Map(); // id -> { resolve, reject, timer }
  let next = 1, closed = false;
  let awaitingPong = false, closeReported = false;
  ws.on("pong", () => { awaitingPong = false; });
  const heartbeat = setInterval(() => {
    if (!isOpen()) return;
    if (awaitingPong) {
      finish(1006, "heartbeat timeout");
      ws.terminate();
      return;
    }
    awaitingPong = true;
    try { ws.ping(); } catch { finish(1006, "heartbeat failed"); ws.terminate(); }
  }, heartbeatMs);
  heartbeat.unref?.();

  const isOpen = () => !closed && ws.readyState === ws.OPEN;
  // What waits on the link itself to go out: a web link through a tunnel tells what it has not handed on yet apart
  // from what is on its way (web-link.js queuedAmount).
  const waitingOut = () => Number(ws.queuedAmount ?? ws.bufferedAmount) || 0;
  // The pieces whose turn has not come, { data: text or a frame, size, at: when it began to wait }, in each line's order.
  const lines = { file: [], tunnel: [] };
  let turn = "tunnel"; // whose turn it is when both wait
  let pushed = 0; // when a piece last went although the link was full
  let tunnelHeld = 0, bulkTimer = null, roomy = []; // roomy: who waits for bulkRoom()
  // handed: all that was handed to the link, in its own count; ownEnd: where in it the last piece of the bulk ends.
  let handed = 0, ownEnd = 0;
  // Counted a little over what the link makes of it (its framing, a web link's encryption): counted under, what
  // others sent after a piece of the bulk would look like that piece still waiting, for as long as they keep sending.
  const sizeOf = data => (typeof data !== "string" ? data.length : typeof Buffer !== "undefined" ? Buffer.byteLength(data) : encoder.encode(data).length);
  const hand = (data, opts) => { const n = sizeOf(data); handed += n + 32 + (n >> 10); if (opts) ws.send(data, opts); else ws.send(data); };
  const waits = () => lines.file.length + lines.tunnel.length;
  // Whether a piece of the bulk handed over earlier still waits on the link.
  const ownWaits = () => handed - waitingOut() < ownEnd;
  const bulkBusy = () => isOpen() && tunnelHeld > BULK_BUSY;
  // Settles once the tunnels' pieces waiting are no longer much, or the link closed.
  const bulkRoom = () => (bulkBusy() ? new Promise(resolve => { roomy.push(resolve); }) : Promise.resolve());
  const tellRoom = () => { if (roomy.length && !bulkBusy()) for (const go of roomy.splice(0)) go(); };
  const drains = typeof ws._socket?.on === "function";
  const low = drains ? BULK_LOW : BULK_LOW_POLLED;
  const dropBulk = () => { lines.file.length = 0; lines.tunnel.length = 0; tunnelHeld = 0; };
  function pumpBulk() {
    clearTimeout(bulkTimer);
    bulkTimer = null;
    if (!isOpen()) { dropBulk(); tellRoom(); return; }
    while (waits()) {
      const name = !lines.file.length ? "tunnel" : !lines.tunnel.length ? "file" : turn, line = lines[name];
      const now = Date.now();
      if (waitingOut() > low) {
        if (ownWaits() || now - Math.max(line[0].at, pushed) < BULK_PATIENCE_MS) break;
        pushed = now;
      }
      const { data, size } = line.shift();
      if (name === "tunnel") tunnelHeld -= size;
      turn = name === "file" ? "tunnel" : "file";
      hand(data);
      ownEnd = handed;
    }
    tellRoom();
    // Looked at again in any case: a socket that never filled says nothing of having emptied.
    if (waits()) { bulkTimer = setTimeout(pumpBulk, drains ? 50 : BULK_POLL_MS); bulkTimer.unref?.(); }
  }
  if (drains) ws._socket.on("drain", () => { if (waits()) pumpBulk(); });
  // data: a text, or a frame with bytes. line: "file" | "tunnel" for a piece of the bulk, else nothing.
  function post(data, line) {
    if (!isOpen()) return;
    if (!line) return hand(data);
    if (!waits() && waitingOut() <= low) { hand(data); ownEnd = handed; return; }
    lines[line].push({ data, size: data.length, at: Date.now() });
    if (line === "tunnel") tunnelHeld += data.length;
    if (!bulkTimer) pumpBulk();
  }
  const send = (obj, line = "") => post(JSON.stringify(obj), line);
  // What carries bytes: as a frame to a peer that takes them, else as text with the bytes in `data`.
  function sendWithBytes(type, id, head, bytes, line) {
    const frame = takesBytes() ? withBytes(type, id, head, bytes) : null;
    if (frame) return post(frame, line);
    const data = toBase64(bytes);
    send(type === ASK_BYTES ? { id, method: head.method, params: { ...head.params, data } } : { id, result: { ...head.result, data } }, line);
  }
  async function answer(m) {
    try {
      const result = await onRequest(String(m.method), m.params ?? {});
      if (isObj(result) && result.bytes instanceof Uint8Array) {
        const { bytes, ...rest } = result;
        sendWithBytes(ANSWER_BYTES, m.id, { result: rest }, bytes, BULK_ANSWERED.get(m.method));
      } else send({ id: m.id, result: result === undefined ? null : result }, BULK_ANSWERED.get(m.method));
    } catch (e) {
      send({ id: m.id, error: { code: e?.code || "error", message: e?.message || String(e) } });
    }
  }
  ws.on("message", (data, isBinary) => {
    if (closed) return;
    if (isBinary) {
      if (data[0] !== ASK_BYTES && data[0] !== ANSWER_BYTES) return void onBinary(data);
      // No bigger than a text may be (a link that was dialled takes whatever length its socket does).
      if (data.length > MAX_TEXT) return void ws.close(1009, "too big");
      withBytesIn(data);
      return;
    }
    if (data.length > MAX_TEXT) {
      ws.close(1009, "too big");
      return;
    }
    let m;
    try { m = JSON.parse(typeof data === "string" ? data : data.toString("utf8")); } catch { return; }
    if (!m || typeof m !== "object") return;
    if (m.event !== undefined) onEvent(String(m.event), m.data);
    else if (m.method !== undefined) answer(m);
    else if (pending.has(m.id)) settle(m);
  });
  function settle(m) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.error) p.reject(Object.assign(new Error(m.error.message || m.error.code), { code: m.error.code || "error" }));
    else p.resolve(m.result);
  }
  // A frame with bytes (above). One that is not whole, or whose head is no head, is dropped as a text that is no
  // JSON is: nobody waits for it by an id that can be trusted.
  function withBytesIn(frame) {
    if (!(frame instanceof Uint8Array) || frame.length < 7) return;
    const v = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const id = v.getUint32(1), n = v.getUint16(5);
    if (n > HEAD_MAX || 7 + n > frame.length) return;
    let head;
    try { head = JSON.parse(decoder.decode(frame.subarray(7, 7 + n))); } catch { return; }
    if (!isObj(head)) return;
    const bytes = frame.subarray(7 + n);
    if (frame[0] === ASK_BYTES) {
      if (typeof head.method === "string") answer({ id, method: head.method, params: { ...(isObj(head.params) ? head.params : {}), bytes } });
    } else if (pending.has(id)) settle({ id, result: { ...(isObj(head.result) ? head.result : {}), bytes } });
  }
  function settleAll(code) {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error("the link closed"), { code }));
    }
    pending.clear();
  }
  function finish(code, reason) {
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(bulkTimer);
    dropBulk();
    tellRoom();
    settleAll("closed");
    if (!closeReported) { closeReported = true; onClose(code, reason?.toString() || ""); }
  }
  ws.on("close", finish);
  ws.on("error", () => {}); // "close" follows

  // bytes: a Uint8Array the request carries (the other side finds it as params.bytes, or - a peer from before
  // that - as base64 in params.data).
  function call(method, params = {}, { timeout = DEFAULT_TIMEOUT_MS, bytes = null } = {}) {
    if (!isOpen()) return Promise.reject(Object.assign(new Error("the link is closed"), { code: "closed" }));
    const id = next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error(`${method} did not answer in time`), { code: "timeout" }));
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      if (bytes) sendWithBytes(ASK_BYTES, id, { method, params }, bytes, BULK_ASKED.get(method));
      else send({ id, method, params }, BULK_ASKED.get(method));
    });
  }
  const notify = (event, data) => send({ event, data });
  function sendBinary(buffer) {
    if (isOpen()) hand(buffer, { binary: true });
  }
  function close(code = 1000, reason = "") {
    finish(code, reason);
    try { ws.close(code, reason); } catch {}
  }
  // How many bytes wait to go out on this link (the WebSocket's bufferedAmount; a web link's, web-link.js), 0 when it
  // cannot say: what a sender of much output looks at before sending more (mesh/serve.js). Without the bulk whose
  // turn has not come: a terminal's output passes that, and is not held back for it.
  const buffered = () => (isOpen() && Number(ws.bufferedAmount)) || 0;

  return { call, notify, sendBinary, close, isOpen, buffered, bulkBusy, bulkRoom, ws };
}

module.exports = { createLink, PROTOCOL, LEVEL, outdated };
