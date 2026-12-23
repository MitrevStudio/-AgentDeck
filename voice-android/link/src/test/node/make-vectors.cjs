// Writes src/test/resources/vectors.json from the JS implementation (AGENTDECK_REPO): what the Kotlin port has to
// answer byte for byte. Run by hand: node src/test/node/make-vectors.cjs. Names and addresses are invented.
const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");
const repo = process.env.AGENTDECK_REPO || require("node:path").resolve(__dirname, "../../../../..");
const from = p => require(path.join(repo, p));

// Every random byte of the JS side comes from here, so that it can be written down: SHA-512("vector <n>").
let drawn = [], seq = 0;
const stream = size => { const b = Buffer.concat(Array.from({ length: Math.ceil(size / 64) }, () => nodeCrypto.createHash("sha512").update(`vector ${seq++}`).digest())).subarray(0, size); drawn.push(b.toString("hex")); return b; };
Object.defineProperty(nodeCrypto.webcrypto, "getRandomValues", { value: a => { a.set(stream(a.length)); return a; } });

const { RistrettoPoint, ed25519 } = from("node_modules/@noble/curves/ed25519.js");
const pairProof = from("src/mesh/pair-proof.js"), pairCode = from("src/mesh/pair-code.js"), noise = from("src/mesh/noise.js");
const sha = s => nodeCrypto.createHash("sha256").update(s).digest("hex");
const long = i => nodeCrypto.createHash("sha512").update(`invite ${i}`).digest().subarray(0, 26).reduce((s, b) => s + "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[b & 31], "").match(/.{1,4}/g).join("-");
const le = n => Buffer.from(n.toString(16).padStart(64, "0"), "hex").reverse().toString("hex");

const uniform = Array.from({ length: 64 }, (_, i) => {
  const input = nodeCrypto.createHash("sha512").update(`uniform ${i}`).digest("hex");
  const scalar = BigInt(`0x${sha(`scalar ${i}`)}`) % ed25519.CURVE.n;
  const p = RistrettoPoint.hashToCurve(input);
  return { input, point: p.toHex(), scalar: le(scalar), product: p.multiply(scalar).toHex(), sum: p.add(RistrettoPoint.BASE).toHex() };
});
const decodable = Array.from({ length: 200 }, (_, i) => {
  const b = Buffer.from(sha(`encoding ${i}`), "hex");
  b[0] &= 254; b[31] &= 127;
  let valid = true;
  try { RistrettoPoint.fromHex(b.toString("hex")); } catch { valid = false; }
  return { encoding: b.toString("hex"), valid };
});
const proofs = ["123456", "0000-0000", long(0), " o1L-i ", "код-ß"].map((code, i) => {
  const [initiator, responder, binding] = ["initiator", "responder", "binding"].map(x => sha(`${x} ${i}`));
  drawn = [];
  const a = pairProof.start({ code, initiator, responder, binding, role: "initiator" });
  const b = pairProof.start({ code, initiator, responder, binding, role: "responder" });
  const [ra, rb] = drawn;
  return { code, normalized: pairProof.normCode(code), inviteTag: pairCode.inviteTag(code), initiator, responder, binding,
    initiatorRandom: ra, responderRandom: rb, initiatorShare: a.y, responderShare: b.y, initiatorProof: a.finish(b.y).own, responderProof: b.finish(a.y).own };
});
const entry = (i, n, extra) => ({ id: sha(`node ${i}`), k: pairCode.hexToKey(sha(`key ${i}`)), c: long(i), n, ...extra });
const relay = entry(1, "Harbour relay", { a: "192.0.2.10", p: 7421 });
const payloads = [
  { r: relay, n: [entry(2, "Oak desk", { t: "desktop" }), entry(3, "Работилница", { t: "host" })] },
  { r: null, n: [entry(4, "Pine desk", { t: "desktop", a: "2001:db8::7", p: 65535 })] },
  { r: { ...relay, a: "relay.example.com" }, n: Array.from({ length: 6 }, (_, i) => entry(10 + i, `Desk ${i}`, i % 2 ? { t: "host" } : { t: "desktop", a: "192.0.2.20", p: 7000 + i })) }
].map(p => ({ text: pairCode.encode(p), payload: { r: p.r && { ...p.r, k: pairCode.keyToHex(p.r.k), c: pairProof.normCode(p.r.c) }, n: p.n.map(x => ({ ...x, k: pairCode.keyToHex(x.k), c: pairProof.normCode(x.c) })) } }));
const identities = [0, 1, 2].map(() => { const k = noise.generateKeypair(); const hex = b => Buffer.from(b).toString("hex"); return { privateKey: hex(k.privateKey), publicKey: hex(k.publicKey), id: noise.idOf(k.publicKey) }; });

fs.writeFileSync(path.join(__dirname, "../resources/vectors.json"), `${JSON.stringify({ uniform, decodable, proofs, payloads, identities }, null, 1)}\n`);
