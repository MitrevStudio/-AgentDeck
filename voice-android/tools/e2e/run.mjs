// The voice app end to end, with nothing real behind it: the desktop's harness
// (../scripts/voice-link-server.cjs), a real WebRTC peer in the place of OpenAI (../peer/peer.cjs), and a phone.
//
//   node tools/e2e/run.mjs                                      the phone is a second Electron: proves the rest
//   node tools/e2e/run.mjs --serial emulator-5580 [--apk PATH] [--grpc PORT]
//                                                               the app on an emulator that is already running
//   node tools/e2e/run.mjs --avd new [--apk PATH]               the same on an emulator made for this run and gone after
//                                                               it; --avd NAME: one of yours, started read-only
//   --only a,b    just these scenarios (start is always run)    --verbose    what everyone says
//   --shots DIR   a picture of the screen where a scenario failed (an emulator only)
//
// The APK has to be the emulator's: gradlew assembleDebug -PvoiceEmulator. By default the newest under app/build.
// AGENTDECK_REPO: another checkout of AgentDeck than the one this is in.
//
// What is heard and said on the emulator goes over its gRPC port (its microphone is fed, its loudspeaker listened to).
// Without one (--serial of an emulator started without -grpc) those checks are skipped, and said to be.
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromiumPhone } from "./phone-chromium.mjs";
import { androidPhone } from "./phone-android.mjs";

const require = createRequire(import.meta.url), here = path.dirname(fileURLToPath(import.meta.url));
const { createPeer } = require("../peer/peer.cjs");
const babble = require("../peer/babble.js");
const { REPO } = require("../peer/rig.cjs");
const { startVoiceServer } = require(path.join(REPO, "scripts/voice-link-server.cjs"));

const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf(`--${name}`); return i < 0 ? "" : argv[i + 1] || ""; };
const verbose = argv.includes("--verbose"), only = opt("only").split(",").filter(Boolean);
const log = line => { if (verbose) console.log(`     ${line}`); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(what, label, ms = 10_000, every = 50) {
  const end = Date.now() + ms;
  for (;;) { const v = await what(); if (v) return v; if (Date.now() > end) throw new Error(`waited ${ms} ms in vain: ${label}`); await wait(every); }
}
const check = (ok, what) => { if (!ok) throw new Error(what); };

const GREETING = 1440, SILENT = 0.001; // Hz (none of the app's own sounds is near it), RMS
const over = s => !s || s.dropped || s.channel === "closed" || s.state.connection !== "connected"; // for the peer
const near = (hz, want) => Math.abs(hz - want) < 40;

const forEmulator = apk => fs.readFileSync(apk).includes("lib/x86_64/");
function newestApk() {
  const root = path.resolve(here, "../../app/build/outputs"), found = [];
  try { for (const f of fs.readdirSync(root, { recursive: true })) if (f.endsWith("-debug.apk") && !f.includes("androidTest")) found.push(path.join(root, f)); } catch { /* not built */ }
  return found.filter(forEmulator).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || "";
}

async function main() {
  const android = opt("serial") || opt("avd"), apk = opt("apk") || newestApk();
  if (android && !apk) throw new Error("no debug APK for x86_64 under app/build/outputs: gradlew assembleDebug -PvoiceEmulator");
  if (android && !forEmulator(apk)) throw new Error(`${apk} is not for the emulator (x86_64): gradlew assembleDebug -PvoiceEmulator`);
  // Our own copy: a build may be replacing that file by the time the emulator is up.
  const mine = android ? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-voice-apk-")), "app.apk") : "";
  if (mine) {
    fs.copyFileSync(apk, mine);
    console.log(`app: ${apk}, built ${fs.statSync(apk).mtime.toLocaleString("sv")}`);
  }
  const peer = createPeer({ log: l => log(`peer: ${l}`), greet: { kind: "tone", hz: GREETING, level: 0.4 } });
  let server, phone;
  const results = [], notes = [], skip = why => { if (!notes.includes(why)) notes.push(why); };
  const quit = async () => { await phone?.close().catch(e => log(e.message)); await server?.stop(); await peer.close(); if (mine) fs.rmSync(path.dirname(mine), { recursive: true, force: true }); };
  const interrupted = () => { void quit().finally(() => process.exit(130)); };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    await peer.ready;
    server = await startVoiceServer({ address: android ? "10.0.2.2" : "127.0.0.1", answer: peer, speaks: true, settings: { idleTimeoutS: 0 }, onEvent: e => log(JSON.stringify(e)) });
    phone = android ? await androidPhone({ serial: opt("serial"), avd: opt("avd"), apk: mine, grpc: Number(opt("grpc")) || 0, log }) : await chromiumPhone({ log });
    await phone.prepare(server);
    if (!phone.hasEars) skip("what the phone plays was not listened to: no gRPC port");
    if (!phone.hasMouth) skip("the phone's microphone was not fed: only its packets were counted");

    // ---------- what the checks are made of ----------
    let restarted = 0;
    const open = () => server.openai.open().length, state = () => server.state().phone;
    const hears = async (since, ms = 15_000) => {
      if (!phone.hasEars) return 0;
      return until(() => phone.firstHeard(GREETING, since), "the phone hears the peer's tone", ms);
    };
    const reaches = async (ms = 15_000) => {
      if (phone.hasMouth) {
        const end = Date.now() + ms, tried = async () => { const h = (await peer.stats(700)).heard; return h && babble.is(h.hz) && h.sounding > 0.2 && h; };
        for (;;) {
          const h = await until(tried, "", phone.records ? 4000 : ms).catch(() => null);
          if (h) return h;
          if (!phone.records) throw new Error("the microphone does not reach the peer");
          const records = await phone.records();
          if (records === null) { // no telling, and no way to begin a new recording: that it sends has to do
            const before = (await peer.stats()).rtp?.packets || 0;
            await until(async () => (await peer.stats()).rtp?.packets > before + 20, "the phone's packets reach the peer");
            skip("while the link was away the emulator's microphone was silent for a time: only its packets were counted then");
            return {};
          }
          if (records) { // or it has just come back
            const again = await until(tried, "", 4000).catch(() => null);
            if (again) return again;
          }
          if (records && await phone.records()) throw new Error("the phone records sound, and it does not reach the peer");
          if (Date.now() > end) throw new Error("the phone records silence, also after the recording was begun again");
          await phone.restartMicrophone();
          restarted++;
        }
      }
      const before = (await peer.stats()).rtp?.packets || 0;
      return until(async () => (await peer.stats()).rtp?.packets > before + 20, "the phone's packets reach the peer", ms);
    };
    const audioBothWays = async () => {
      await reaches();
      if (phone.hasEars) await until(async () => near((await phone.hears(700)).hz, GREETING), "the phone still hears the peer");
    };
    const quietAtPeer = async label => {
      await wait(500); // what was on its way
      const s = await peer.stats(300);
      if (s.dropped || s.state.connection !== "connected") return s;
      const from = s.rtp.packets;
      await wait(1500);
      const later = await peer.stats(1400);
      check(later.heard.rms < SILENT, `${label}: the peer hears ${later.heard.rms.toFixed(5)}`);
      return { ...later, during: later.rtp.packets - from };
    };
    const nothingArrives = async label => {
      const before = await peer.stats(300);
      await wait(1000);
      const now = await peer.stats(900);
      check(now.state.connection !== "connected" || now.rtp.packets === before.rtp.packets, `${label}: the peer still gets packets`);
    };
    // Nobody speaks to the scripted OpenAI by itself, and a silent conversation becomes a watch: not in the scenarios
    // that are about something else.
    let quiet = false;
    const chatter = setInterval(() => { if (!quiet && state().on && state().state === "live") try { server.command({ do: "heard", text: "Да." }); } catch { /* between two sessions */ } }, 7000);
    chatter.unref();
    const watching = () => server.state().watches.find(w => !w.parked);
    const onWatch = async ms => {
      await until(() => watching() && !state().on, "on watch", ms);
      await until(() => !open(), "nothing is open at OpenAI", 5000);
      await until(async () => over(await peer.stats()), "the peer's connection is closed", 10_000);
      await nothingArrives("on watch");
    };
    // Until the phone hears what the woken conversation says, and is heard. The news takes some 3 s to be seen by the
    // computer and 2 s to be sent: the phone's own part begins with its "woken".
    const wakes = async at => {
      const heard = await hears(at, 40_000);
      await until(() => state().state === "live", "live", 10_000);
      const woken = await until(() => phone.told(at).some(l => l === "woken"), "it says it was woken").then(() => phone.when(/^woken/, at));
      await reaches();
      check(open() === 1, `one session, not ${open()}`);
      return { answerToWakeMs: woken - at, ...(heard ? { wakeToFirstAudioMs: heard - woken } : {}) };
    };
    const inConversation = async () => {
      if (state().on) return;
      await phone.start();
      await until(() => state().state === "live", "live", 25_000);
      await reaches();
    };

    const scenarios = [
      ["start", async () => {
        const at = await phone.start(), heard = await hears(at, 30_000);
        await until(() => state().state === "live", "live", 25_000);
        const s = await until(async () => { const x = await peer.stats(); return x.state?.connection === "connected" && x.channel === "open" && x; }, "connected, with its data channel");
        check(s.calls === 1 && open() === 1, `one call and one session, not ${s.calls} and ${open()}`);
        return { startToOfferMs: s.at.offer - at, startToConnectedMs: s.at.connected - at, ...(heard ? { startToFirstAudioMs: heard - at } : {}), ...(await phone.times?.() || {}), path: s.path };
      }],
      ["mic", async () => {
        await phone.say({ kind: "babble" });
        const h = await reaches();
        if (phone.records) check(await phone.records(), "what the microphone hears is seen on the screen");
        return h.hz ? { peerHearsHz: h.hz, rms: Number(h.rms.toFixed(3)) } : {};
      }],
      ["mute", async () => {
        await inConversation();
        const before = await peer.stats(1000);
        await phone.mute(true);
        const q = await quietAtPeer("muted");
        const beforeRms = before.heard.rms.toFixed(3);
        await phone.mute(false);
        await reaches();
        return { rmsBefore: Number(beforeRms), rmsMuted: Number(q.heard.rms.toFixed(6)), packetsWhileMuted: q.during };
      }],
      ["strangers", async () => { // only a phone
        if (!phone.strangers) return { skipped: true };
        await inConversation();
        const r = await phone.strangers();
        if (!r.headsetMutes || r.appKeyUnmutes || r.appIntentUnmutes || !r.headsetUnmutes) throw new Error(JSON.stringify(r));
        return r;
      }],
      ["standby", async () => {
        await inConversation();
        const { call } = await peer.stats();
        server.command({ do: "standby" });
        await until(async () => state().state === "standby" && ["standby", "unknown"].includes((await phone.status()).phase), "standby on both sides");
        await wait(1500);
        server.command({ do: "resume" });
        await until(async () => state().state === "live" && ["live", "unknown"].includes((await phone.status()).phase), "live again");
        await audioBothWays();
        check((await peer.stats()).call === call, "the same connection");
      }],
      ["loss", async () => {
        await inConversation();
        const before = await peer.stats(), at = Date.now();
        server.command({ do: "loss" });
        await until(async () => (await peer.stats()).call > before.call, "a new offer", 30_000);
        const heard = await hears(Date.now(), 20_000);
        await reaches();
        await until(() => state().state === "live", "live again", 20_000);
        check(open() === 1, `one session, not ${open()}`);
        const old = (await peer.all(300)).find(c => c.call === before.call);
        if (old) await until(async () => over((await peer.all(300)).find(c => c.call === before.call)), "the old connection is closed");
        return heard ? { lossToAudioMs: heard - at } : {};
      }],
      ["path", async () => { // the sound's own way dies, the link stays
        await inConversation();
        const before = await peer.stats(), at = Date.now();
        await peer.command({ do: "drop" });
        await until(async () => (await peer.stats()).call > before.call, "a new offer", 60_000);
        const heard = await hears(Date.now(), 20_000);
        await reaches();
        const noticed = phone.when?.(/^nothing comes/, at);
        return { ...(noticed ? { dropToNoticedMs: noticed - at } : {}), ...(heard ? { dropToAudioMs: heard - at } : {}) };
      }],
      ["blip", async () => { // the link goes for less than 45 s: the sound goes on without it
        await inConversation();
        const { call } = await peer.stats(), sessions = server.openai.sessions.size;
        server.command({ do: "offline" });
        await until(() => state().away, "the computer misses the phone");
        for (let i = 0; i < 5; i++) { await wait(2000); await audioBothWays(); }
        check((await phone.status()).linkLost !== false, "the phone knows");
        server.command({ do: "offline", on: false });
        const at = Date.now();
        await until(() => state().on && !state().away, "resumed", 40_000);
        const back = Date.now() - at;
        await audioBothWays();
        check((await peer.stats()).call === call && server.openai.sessions.size === sessions && open() === 1, "the same connection and session");
        return { awayMs: 10_000, backToResumeMs: back };
      }],
      ["stop", async () => {
        await inConversation();
        await phone.stop();
        await until(() => !open() && !state().on, "ended at the computer and at OpenAI", 5000);
        const at = Date.now();
        await until(async () => over(await peer.stats()), "the peer's connection ends", 10_000);
        const ended = Date.now() - at;
        await nothingArrives("stopped");
        return { computerToPeerEndMs: ended };
      }],
      ["lost", async () => { // the link goes for more than 45 s
        await inConversation();
        const at = Date.now();
        server.command({ do: "offline" });
        await wait(35_000);
        check(open() === 1, "35 s are waited for");
        await audioBothWays();
        await until(() => !open(), "the session is ended", 20_000);
        const ended = Date.now() - at;
        await until(async () => (await phone.status()).phase !== "live", "the phone gives up too", 15_000);
        await nothingArrives("given up");
        server.command({ do: "offline", on: false });
        await until(() => phone.reachable(server), "the link is back", 45_000, 250);
        await inConversation(); // and it can be talked with again
        await phone.stop();
        await until(() => !open(), "ended");
        return { endedAfterMs: ended };
      }]
    ];
    const free = [
      ["heals", async () => { // dead spots of 2 s: nothing is built anew
        await inConversation();
        const before = await peer.stats(), at = Date.now();
        await peer.command({ do: "pause", ms: 2000, times: 4, every: 5000 });
        await wait(3000);
        await audioBothWays();
        check((await peer.stats()).call === before.call, "the same connection");
        check(!phone.told(at).some(l => /nothing comes|audio lost/.test(l)), "nothing was said to be lost");
      }],
      ["watch", async () => { // silence, and it is closed by itself
        await inConversation();
        server.command({ do: "give" });
        quiet = true;
        const at = Date.now();
        await onWatch(60_000);
        const s = server.state().watches[0];
        await until(async () => (await phone.status()).phase === "watch", "the phone says so", 10_000);
        return { silenceToWatchMs: Date.now() - at, awaited: s.awaited };
      }],
      ["wake", async () => { // the screen is off; it tells, hears nobody, and is on watch again
        quiet = true;
        check(watching(), "it is on watch");
        await phone.screen(false);
        await wait(15_000);
        check(!(await phone.locks()).length, `the processor may sleep: ${await phone.locks()}`);
        const calls = (await peer.stats()).calls, at = Date.now();
        server.command({ do: "answer", text: "Всички тестове минават." });
        const facts = await wakes(at), up = Date.now();
        await onWatch(60_000);
        check((await peer.stats()).calls === calls + 1, "one offer");
        check(!server.state().watches[0].news, "the news was told");
        return { ...facts, backToWatchMs: Date.now() - up };
      }],
      ["doze", async () => {
        quiet = true;
        check(watching(), "it is on watch");
        server.command({ do: "work" });
        await until(() => watching()?.awaited === 1, "it waits for the session again", 15_000);
        await phone.screen(false);
        await phone.doze(true);
        const from = Date.now();
        try {
          for (let i = 0; i < 24; i++) { await wait(5000); check(state().on || server.state().phones.some(p => p.online), "the link is up in Doze"); }
          check(await phone.dozing(), "still in Doze");
          check(!phone.told(from).some(l => /link|asking/.test(l)), `the link never went: ${phone.told(from)}`);
          const locks = await phone.locks();
          check(!locks.length, `no processor lock: ${locks}`);
          const at = Date.now();
          server.command({ do: "answer", text: "Готово." });
          const facts = await wakes(at), stillDozing = await phone.dozing();
          await onWatch(60_000);
          return { inDozeS: Math.round((at - from) / 1000), stillDozing, ...facts };
        } finally { await phone.doze(false); }
      }],
      ["gap", async () => { // on watch, asleep, and the news comes while the link is away
        quiet = true;
        check(watching(), "it is on watch");
        server.command({ do: "work" });
        await until(() => watching()?.awaited === 1, "it waits for the session again", 15_000);
        server.command({ do: "offline" });
        await wait(3000);
        server.command({ do: "answer", text: "Готово." });
        await wait(12_000);
        check(!state().on, "nobody could be told");
        const at = Date.now();
        server.command({ do: "offline", on: false });
        const facts = await wakes(at);
        await onWatch(60_000);
        return { backToWakeMs: facts.answerToWakeMs, wakeToFirstAudioMs: facts.wakeToFirstAudioMs };
      }],
      ["local", async () => { // OpenAI refuses the woken start: the phone says it itself, and stays on watch
        quiet = true;
        check(watching(), "it is on watch");
        server.command({ do: "work" });
        await until(() => watching()?.awaited === 1, "it waits for the session again", 15_000);
        server.command({ do: "key", on: false });
        const at = Date.now();
        try {
          server.command({ do: "answer", text: "Готово." });
          await until(() => phone.told(at).includes("told here"), "the phone tells it", 40_000);
          await until(() => watching() && !watching().news, "the computer knows", 10_000);
        } finally { server.command({ do: "key" }); }
        await phone.screen(true);
        check((await phone.status()).phase === "watch", "on watch still");
        check(!open(), "nothing is open");
      }],
      ["over", async () => { // a hold ends it
        await phone.screen(true);
        check(watching(), "it is on watch");
        await phone.stop();
        await until(() => !server.state().watches.length, "the watch is over there", 5000);
        await until(async () => (await phone.status()).phase === "idle", "and here", 5000);
      }]
    ];
    if (phone.watches) scenarios.push(...free); else skip("this phone cannot watch: no watch, no wake");

    for (const [name, run] of scenarios) {
      quiet = false;
      if (only.length && name !== "start" && !only.includes(name) && !(name === "mic" && phone.hasMouth)) continue;
      const t = Date.now();
      try {
        const facts = await run() || {};
        results.push(true);
        console.log(`ok   ${name.padEnd(8)} ${((Date.now() - t) / 1000).toFixed(1).padStart(5)} s  ${Object.keys(facts).length ? JSON.stringify(facts) : ""}`);
      } catch (e) {
        results.push(false);
        console.log(`FAIL ${name.padEnd(8)} ${((Date.now() - t) / 1000).toFixed(1).padStart(5)} s  ${e.message}`);
        console.log(`       peer ${JSON.stringify(await peer.stats(1000).catch(x => x.message))}\n       computer ${JSON.stringify(server.state())}\n       computer's log ${JSON.stringify(server.logs.slice(-4))}\n       phone hears ${JSON.stringify(phone.hasEars ? await phone.hears(1000) : null)}\n       phone ${JSON.stringify(await phone.status().catch(x => x.message))}`);
        if (opt("shots")) await phone.picture?.(path.join(opt("shots"), `${name}.png`)).catch(() => {});
        if (name === "start") break;
        // The next one starts from nothing.
        server.command({ do: "offline", on: false });
        await until(() => phone.reachable(server), "linked", 45_000, 250).catch(() => {});
        await Promise.resolve(phone.stop()).catch(() => {});
        await until(() => !state().on, "ended", 10_000).catch(() => {});
      }
    }
    clearInterval(chatter);
    await Promise.resolve(phone.stop()).catch(() => {});
    if (restarted) skip(`the emulator's microphone went silent ${restarted} time(s) (the app itself recorded nothing); muted and unmuted to begin a new recording`);
  } finally {
    await quit();
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
  }
  const left = server?.openai.open().length || 0;
  if (left) console.log(`FAIL ${left} session(s) left open at OpenAI`);
  for (const n of notes) console.log(`note: ${n}`);
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed (${phone?.name})`);
  return results.length && results.every(Boolean) && !left ? 0 : 1;
}

main().then(code => process.exit(code), e => { console.error(e.stack); process.exit(1); });
