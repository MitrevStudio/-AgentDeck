// Real AgentDeck mesh nodes (src/mesh/links.js of AGENTDECK_REPO) on loopback, driven by the Kotlin tests: one JSON
// command a line on stdin, one answer a line on stdout. Everything it keeps is under the directory given as the first
// argument (a test's temporary one). Ends when stdin does.
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const repo = process.env.AGENTDECK_REPO || require("node:path").resolve(__dirname, "../../../../..");
const root = process.argv[2];
if (!root) throw new Error("a directory is needed");
const { createLinks } = require(path.join(repo, "src/mesh/links.js"));
const pairCode = require(path.join(repo, "src/mesh/pair-code.js"));

const nodes = new Map();
const node = name => { const n = nodes.get(name); if (!n) throw new Error(`no node ${name}`); return n; };
const wait = async f => { for (let i = 0; i < 400; i++) { if (f()) return; await new Promise(r => setTimeout(r, 25)); } throw new Error("condition timeout"); };

function make({ name, relayOnly = false, port = 0 }) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "node.json"), JSON.stringify({ port }));
  const seen = [];
  const links = createLinks({
    dir, defaultName: name, kind: relayOnly ? "host" : "desktop", version: "test", relayOnly, discover: false, listen: "127.0.0.1",
    api: async (method, params, peer) => {
      if (method === "echo") return { node: name, params, peer };
      if (method === "seen") return seen.splice(0);
      if (method === "note") { seen.push(params.n); return seen.length; }
      if (method === "big") return "x".repeat(params.size);
      if (method === "size") return params.text.length;
      if (method === "never") return new Promise(() => {});
      if (method === "fail") throw Object.assign(new Error("a readable reason"), { code: "voiceBusy" });
      // Events around an answer: from, from+1, ... count of them, the answer after half.
      if (method === "burst") {
        const { from, count, pad = 0 } = params, half = from + count / 2;
        for (let i = from; i < half; i++) links.notify(peer.id, "voice", { seq: i, pad: "p".repeat(pad) });
        setImmediate(() => { for (let i = half; i < from + count; i++) links.notify(peer.id, "voice", { seq: i, pad: "p".repeat(pad) }); });
        return half;
      }
      throw Object.assign(new Error(method), { code: "unknownMethod" });
    }
  });
  return links;
}
const inviteOf = (n, extra) => { const x = n.invite(); return { id: x.id, k: pairCode.hexToKey(x.key), c: x.code, n: x.name, ...extra }; };

const COMMANDS = {
  start: async o => {
    const links = make(o);
    const self = await links.start();
    nodes.set(o.name, links);
    return { id: self.id, port: self.port, key: Buffer.from(links.identity().noise.publicKey).toString("hex") };
  },
  stop: ({ name }) => { node(name).stop(); nodes.delete(name); return true; },
  code: ({ name }) => node(name).self().code,
  // Two nodes paired over TLS, as computers are.
  join: async ({ name, to }) => {
    const a = node(name), b = node(to);
    await a.pair("127.0.0.1", b.self().port, b.self().code);
    await wait(() => a.online(b.self().id) && b.online(a.self().id));
    return true;
  },
  // A pairing code for a phone: relay (a node's name, or none) and computers; key: a node whose key is shown for all.
  payload: ({ relay, computers, wrongKey }) => {
    const address = n => ({ a: "127.0.0.1", p: node(n).self().port });
    const swap = wrongKey ? { k: pairCode.hexToKey("ab".repeat(32)) } : {};
    return pairCode.encode({ r: relay ? { ...inviteOf(node(relay)), ...address(relay) } : null,
      n: computers.map(n => ({ ...inviteOf(node(n)), t: "desktop", ...(relay ? {} : address(n)), ...swap })) });
  },
  peers: ({ name }) => node(name).nodes().map(n => ({ id: n.id, name: n.name, kind: n.kind, online: n.status === "online" })),
  forget: ({ name, id }) => node(name).forget(id),
  notify: ({ name, id, event, data }) => { node(name).notify(id, event, data); return true; },
  callPhone: ({ name, id, method }) => node(name).call(id, method).then(() => "answered", e => e.code),
  rename: ({ name, to }) => { node(name).setSelf({ name: to }); return true; }
};

readline.createInterface({ input: process.stdin }).on("line", async line => {
  const { seq, command, ...args } = JSON.parse(line);
  let answer;
  try { answer = { seq, result: await COMMANDS[command](args) }; } catch (e) { answer = { seq, error: `${e.code || ""} ${e.message}` }; }
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}).on("close", () => process.exit(0));
