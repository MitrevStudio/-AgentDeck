// The phone's part played by a second Electron: the real mesh client (web-client.js, Noise over a WebSocket), a real
// peer connection, and the phone's side of docs/DESIGN.md 2 and 5 in short. It proves the peer and the harness without
// an Android; it says nothing of the app.
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const { startRig, REPO } = require("../peer/rig.cjs");
const mesh = name => require(path.join(REPO, "src/mesh", name));
const { WebSocket } = createRequire(path.join(REPO, "package.json"))("ws");
const LINK_LIMIT_MS = 45_000;

export async function chromiumPhone({ log }) {
  const { createWebClient } = mesh("web-client"), pairCode = mesh("pair-code"), noise = mesh("noise");
  const rig = startRig({ log: l => log(`phone page: ${l}`) });
  const client = createWebClient({ WebSocket, keypair: noise.generateKeypair(), name: "Test phone", version: "test" });
  let node = "", cur = null, spoken = null, early = [], last = "";

  const told = c => JSON.stringify([c.ice, c.connection, c.muted]);
  async function tell(c) {
    if (cur !== c || !c.conversation || c.away || c.telling) return;
    c.telling = true;
    try {
      while (cur === c && !c.away && c.told !== told(c)) {
        const now = told(c);
        await client.call(node, "voice.peer", { conversation: c.conversation, request: c.request, ice: c.ice, connection: c.connection, muted: c.muted });
        c.told = now;
      }
    } catch (e) { log(`voice.peer: ${e.code || e.message}`); } finally { c.telling = false; }
  }
  // The page's connection states, looked at often enough.
  const watch = setInterval(async () => {
    const c = cur, page = c?.page;
    if (!page || c.looking) return;
    c.looking = true;
    try {
      const { state } = await page.call("stats", 100);
      if (cur === c && c.page === page && (state.ice !== c.ice || state.connection !== c.connection)) {
        Object.assign(c, { ice: state.ice, connection: state.connection });
        // An audio path that is gone is not waited for until ICE gives up.
        clearTimeout(c.lost);
        if (state.connection === "disconnected") c.lost = setTimeout(() => { if (cur === c && c.page === page && c.connection === "disconnected") { c.connection = c.ice = "failed"; void tell(c); } }, 3000);
      }
    } catch { /* that page has gone */ } finally { c.looking = false; }
    void tell(c);
  }, 50);

  // Closed properly: the page lives a moment longer, so that the goodbye gets out.
  const shut = page => { void page.call("hangUp").catch(() => {}).then(() => new Promise(resolve => setTimeout(resolve, 300))).then(() => page.close()).catch(() => {}); };
  async function open(c) {
    const old = c.page;
    c.page = null;
    if (old) shut(old);
    const page = await rig.open();
    await page.call("mic", !c.muted);
    if (spoken) await page.call("say", spoken);
    Object.assign(c, { page, ice: "new", connection: "new" });
    return page.call("offer");
  }
  async function finish(c, why, tellThem) {
    if (!c || cur !== c) return;
    cur = null;
    last = why;
    clearTimeout(c.limit); clearTimeout(c.lost);
    const { page, conversation } = c;
    if (page) shut(page);
    if (tellThem && conversation) await client.call(node, "voice.stop", { conversation }).catch(() => {});
  }
  function take(c, e) {
    if (e.seq <= c.seq) return;
    c.seq = e.seq;
    if (e.type === "state") {
      c.state = e.state;
      if (e.state === "off" || e.state === "error") void finish(c, e.reason || e.state, false);
    } else if (e.type === "offer-wanted") {
      void (async () => {
        const sdp = await open(c);
        c.request = e.request;
        const answer = await client.call(node, "voice.offer", { conversation: c.conversation, request: e.request, sdp }, { timeout: 30_000 });
        await c.page.call("accept", answer.sdp);
      })().catch(x => log(`new offer: ${x.code || x.message}`));
    }
  }
  client.on("event", e => {
    if (e.name !== "voice") return;
    if (!cur?.conversation) return void early.push(e.data);
    if (e.data.conversation === cur.conversation) take(cur, e.data);
  });
  client.on("link", async ({ up }) => {
    const c = cur;
    if (!c?.conversation) return;
    if (!up) {
      if (c.away) return;
      c.away = true;
      c.limit = setTimeout(() => finish(c, "linkTimeout", false), LINK_LIMIT_MS);
      return void client.retryNow();
    }
    try {
      const r = await client.call(node, "voice.resume", { conversation: c.conversation, seq: c.seq });
      clearTimeout(c.limit);
      Object.assign(c, { away: false, told: "" });
      for (const e of r.events || []) take(c, e);
      if (!r.events) Object.assign(c, { seq: r.state.seq, state: r.state.state });
    } catch (e) { if (e.code === "voiceGone") await finish(c, "gone", false); }
  });

  return {
    name: "chromium", hasEars: true, hasMouth: true, pids: [rig.pid],
    async prepare(server) {
      await rig.ready;
      client.start();
      const paired = await pairCode.pairAll(client, pairCode.decode(server.payload("127.0.0.1")));
      if (!paired.every(p => p.ok)) throw new Error("pairing failed");
      node = paired[0].id;
      while (!client.online(node)) await new Promise(resolve => setTimeout(resolve, 20));
    },
    async start() {
      const at = Date.now(), c = cur = { conversation: "", seq: 0, muted: false, request: 0, state: "connecting", told: "" };
      early = [];
      const r = await client.call(node, "voice.start", { v: 1, sdp: await open(c), muted: false, locale: "bg", output: "speaker" }, { timeout: 30_000 });
      c.conversation = r.conversation;
      for (const e of early.splice(0)) if (e.conversation === c.conversation) take(c, e);
      await c.page.call("accept", r.sdp);
      return at;
    },
    async mute(on) {
      const c = cur;
      c.muted = on;
      await c.page.call("mic", !on);
      await client.call(node, "voice.mute", { conversation: c.conversation, on });
    },
    stop: () => (cur ? finish(cur, "stopped", true) : null),
    async say(spec) { spoken = spec; await cur?.page?.call(...(spec ? ["say", spec] : ["silence"])); },
    // -> { phase, linkLost, ended }
    status: async () => ({ phase: cur ? cur.state : "idle", linkLost: Boolean(cur?.away), ended: last }),
    async hears(ms) { const p = cur?.page; return p ? (await p.call("stats", ms)).heard : { ms, rms: 0, hz: 0, sounding: 0 }; },
    async firstHeard(hz, since) {
      const p = cur?.page;
      return p ? (await p.call("since", since)).find(s => Math.abs(s.hz - hz) < 40)?.at || 0 : 0;
    },
    reachable: async () => client.online(node),
    async close() { clearInterval(watch); await finish(cur, "closed", true); client.stop(); await rig.stop(); }
  };
}
