// The voice app on an emulator, used as a finger uses it: adb taps, the text on the screen, the app's own log of states
// and times (tag VoiceTalk: no names, no words). The app has a debug-only stand-in for a computer (Debug.kt), which is
// switched off here; it has none for pairing. With the emulator's gRPC port the pairing code goes to
// the phone's clipboard and "Paste the code" is pressed; without it "Address and code" is typed. By hand:
//   adb shell input tap <Address and code>, <Address>;  adb shell input text 10.0.2.2:<port>
//   adb shell input tap <Code>;  adb shell input text <six digits>;  adb shell input tap <Pair>
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { emulatorAudio } from "./emulator-audio.mjs";

const APP = "com.mitrevstudio.agentdeck.voice";
const SDK = process.env.ANDROID_HOME || path.join(os.homedir(), "AppData/Local/Android/Sdk");
const exe = process.platform === "win32" ? ".exe" : "";
const ADB = path.join(SDK, "platform-tools", `adb${exe}`), EMULATOR = path.join(SDK, "emulator", `emulator${exe}`);
const OWN_PORT = 5580, OWN_GRPC = 8580; // away from the first emulators' own (5554 and on)
const run = promisify(execFile), wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const FACES = { Ready: "idle", Connecting: "connecting", Listening: "live", Working: "live", "Yes or no?": "live", Muted: "live", Waiting: "standby", "On hold": "held", "On watch": "watch", "Computer not reachable": "live", Reconnecting: "reconnecting", Ending: "ending" };

async function devices() {
  const { stdout } = await run(ADB, ["devices"]);
  return stdout.split("\n").slice(1).map(l => l.trim().split(/\s+/)).filter(l => l[1]);
}

// An AVD that is made for one run, in a folder that goes with it: the user's own stay out of it.
function makeAvd() {
  const images = path.join(SDK, "system-images"), found = [];
  for (const api of fs.readdirSync(images)) for (const kind of fs.readdirSync(path.join(images, api))) if (fs.existsSync(path.join(images, api, kind, "x86_64/system.img"))) found.push({ api, kind, level: parseFloat(api.replace(/^android-/, "")) || 0 });
  const image = found.sort((a, b) => b.level - a.level)[0];
  if (!image) throw new Error("no x86_64 system image in the Android SDK");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-voice-avd-")), dir = path.join(home, "voice.avd");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(home, "voice.ini"), `avd.ini.encoding=UTF-8\npath=${dir}\ntarget=${image.api}\n`);
  fs.writeFileSync(path.join(dir, "config.ini"), Object.entries({
    "AvdId": "voice", "avd.ini.displayname": "voice", "avd.ini.encoding": "UTF-8", "abi.type": "x86_64", "hw.cpu.arch": "x86_64", "hw.cpu.ncore": "4", "hw.ramSize": "2048",
    "image.sysdir.1": ["system-images", image.api, image.kind, "x86_64", ""].join(path.sep), "tag.id": image.kind, "PlayStore.enabled": "false", "disk.dataPartition.size": "4G",
    "hw.lcd.width": "720", "hw.lcd.height": "1280", "hw.lcd.density": "320", "hw.keyboard": "yes", "hw.audioInput": "yes", "hw.audioOutput": "yes", "hw.gpu.enabled": "yes", "hw.mainKeys": "no", "hw.camera.back": "none", "hw.camera.front": "none"
  }).map(l => l.join("=")).join("\n"));
  return home;
}

// An emulator of our own: no window, and no sound on this computer. A named AVD is not written to.
export async function boot(name, log) {
  const home = name === "new" ? makeAvd() : "", avd = home ? "voice" : name;
  const there = (await devices()).map(([s]) => s);
  let port = OWN_PORT, grpc = OWN_GRPC;
  while (there.includes(`emulator-${port}`)) { port += 2; grpc += 2; } // somebody else's
  const serial = `emulator-${port}`;
  const child = spawn(EMULATOR, ["-avd", avd, ...(home ? [] : ["-read-only"]), "-no-window", "-no-audio", "-no-snapshot", "-no-boot-anim", "-gpu", "swiftshader_indirect", "-port", String(port), "-grpc", String(grpc), "-grpc-use-token"], { env: { ...process.env, ...(home ? { ANDROID_AVD_HOME: home } : {}) }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let ended = "";
  for (const s of [child.stdout, child.stderr]) readline.createInterface({ input: s }).on("line", l => { if (/ERROR|FATAL|grpc/i.test(l)) log(`emulator: ${l}`); });
  child.once("exit", code => { ended = `the emulator ended (${code})`; });
  child.once("error", e => { ended = e.message; });
  const stop = async () => { await halt(); for (let i = 0; home && i < 40; i++) { try { fs.rmSync(home, { recursive: true, force: true }); return; } catch { await wait(500); } } };
  const halt = async () => {
    if (ended) return;
    await run(ADB, ["-s", serial, "emu", "kill"], { timeout: 10_000 }).catch(() => {});
    for (let i = 0; i < 60 && !ended; i++) await wait(500);
    if (ended) return;
    if (process.platform === "win32") await run("taskkill", ["/PID", String(child.pid), "/T", "/F"]).catch(() => {});
    else child.kill("SIGKILL");
  };
  const end = Date.now() + 300_000;
  for (;;) {
    if (ended) { await stop(); throw new Error(ended); }
    const up = await run(ADB, ["-s", serial, "shell", "getprop", "sys.boot_completed"], { timeout: 20_000 }).then(r => r.stdout.trim() === "1", () => false);
    if (up) {
      // A new phone is busy with itself for a while, and everything measured on it would be of that.
      const sh = (...args) => run(ADB, ["-s", serial, "shell", ...args], { timeout: 60_000 }).then(r => r.stdout, () => "");
      if (home) for (const p of ["com.android.vending", "com.google.android.gms", "com.google.android.googlequicksearchbox"]) await sh("pm", "disable-user", "--user", "0", p);
      const calm = Date.now() + 150_000;
      while (Date.now() < calm) { await wait(3000); if (Number((await sh("cat", "/proc/loadavg")).split(" ")[0] || 99) < 3) break; }
      log(`emulator up; load ${(await sh("cat", "/proc/loadavg")).trim()}`);
      return { serial, stop, pid: child.pid };
    }
    if (Date.now() > end) { await stop(); throw new Error("the emulator did not start in 5 minutes"); }
    await wait(1000);
  }
}

// Where an emulator said it listens (its discovery file), for one that was started by somebody else.
function announced(serial) {
  const dir = path.join(process.env.LOCALAPPDATA || "", "Temp/avd/running");
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".ini")) continue;
      const ini = Object.fromEntries(fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
      if (`emulator-${ini["port.serial"]}` === serial) return { port: Number(ini["grpc.port"]) || 0, token: ini["grpc.token"] || "" };
    }
  } catch { /* another system, or none runs */ }
  return { port: 0, token: "" };
}

export async function androidPhone({ serial, avd, apk, grpc, log }) {
  const own = serial ? null : await boot(avd, log);
  serial ||= own.serial;
  let audio = null, logcat = null;
  const lines = []; // { at, text } of VoiceTalk
  const close = async () => {
    audio?.close();
    logcat?.kill();
    await run(ADB, ["-s", serial, "shell", "am", "force-stop", APP], { timeout: 20_000 }).catch(() => {});
    await own?.stop();
  };
  try {
    const adb = async (...args) => (await run(ADB, ["-s", serial, ...args], { maxBuffer: 16 << 20, timeout: 120_000 })).stdout;
    const sh = (...args) => adb("shell", ...args);
    if (!(await devices()).some(([s, state]) => s === serial && state === "device")) throw new Error(`${serial} is not there`);
    const [w, h] = (await sh("wm", "size")).match(/(\d+)x(\d+)\s*$/).slice(1).map(Number);
    const tap = (x, y) => sh("input", "tap", String(Math.round(x)), String(Math.round(y)));

    const at = grpc ? { port: grpc, token: "" } : announced(serial);
    if (at.port) audio = await emulatorAudio({ ...at, log }).catch(e => { log(`no emulator audio: ${e.message}`); return null; });

    const screen = async () => {
      for (let i = 0; i < 4; i++) {
        const xml = await sh("uiautomator dump /data/local/tmp/ui.xml >/dev/null 2>&1; cat /data/local/tmp/ui.xml; rm -f /data/local/tmp/ui.xml").catch(() => "");
        const nodes = [...xml.matchAll(/<node [^>]*>/g)].map(([n]) => {
          const get = k => (n.match(new RegExp(` ${k}="([^"]*)"`))?.[1] || "").replace(/&#10;/g, "\n").replace(/&amp;/g, "&").replace(/&quot;/g, "\"");
          const b = get("bounds").match(/\d+/g)?.map(Number) || [0, 0, 0, 0];
          return { text: get("text"), desc: get("content-desc"), cls: get("class"), pkg: get("package"), x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2 };
        });
        if (nodes.length) return nodes;
        await wait(400);
      }
      return [];
    };
    const find = async (what, ms = 15_000) => {
      const end = Date.now() + ms;
      for (;;) {
        const nodes = await screen(), n = nodes.find(what);
        if (n) return n;
        if (Date.now() > end) throw new Error(`not on the screen: ${what} (there: ${nodes.map(x => x.text || x.desc).filter(Boolean).join(" | ").slice(0, 300)})`);
        await wait(300);
      }
    };
    const press = async (text, ms) => { const n = await find(x => x.text === text, ms); await tap(n.x, n.y); };
    const said = (re, since) => lines.filter(l => l.at >= since).map(l => l.text.match(re)).find(Boolean);
    const face = async () => {
      const n = (await screen()).find(x => x.desc && x.pkg === APP && x.desc.includes(". "));
      return n?.desc.slice(0, n.desc.indexOf(". ")) || "";
    };
    let started = 0;

    return {
      name: `${own ? `own emulator, AVD ${avd}` : serial}`, hasEars: Boolean(audio), hasMouth: Boolean(audio),
      async prepare(server) {
        log(`installing ${apk}`);
        await adb("install", "-r", "-g", "-t", apk);
        await sh("pm", "clear", APP);
        for (const p of ["RECORD_AUDIO", "POST_NOTIFICATIONS", "CAMERA"]) await sh("pm", "grant", APP, `android.permission.${p}`).catch(() => {});
        for (const k of ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"]) await sh("settings", "put", "global", k, "0");
        // Installing leaves the phone busy; what is measured should not be that.
        for (let i = 0; i < 20; i++) { if (Number((await sh("cat", "/proc/loadavg")).split(" ")[0]) < 3) break; await wait(3000); }
        await sh("input", "keyevent", "KEYCODE_WAKEUP");
        await sh("wm", "dismiss-keyguard").catch(() => {});
        await sh("svc", "power", "stayon", "true").catch(() => {});
        await adb("logcat", "-c").catch(() => {});
        logcat = spawn(ADB, ["-s", serial, "logcat", "-v", "epoch", "-s", "VoiceTalk:V", "VoiceRtc:V", "VoiceLink:V", "Voice:V", "VoiceService:V", "AndroidRuntime:E"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        readline.createInterface({ input: logcat.stdout }).on("line", l => {
          const m = l.match(/^\s*([\d.]+)\s+\d+\s+\d+\s+\w\s+(\w+)\s*:\s(.*)$/);
          if (!m) return;
          if (m[2] !== "AndroidRuntime" || m[3].includes(APP)) log(`app: ${m[2]}: ${m[3]}`);
          if (m[2] === "VoiceTalk") lines.push({ at: Date.now(), text: m[3] });
        });
        await sh("monkey", "-p", APP, "-c", "android.intent.category.LAUNCHER", "1");

        await find(x => x.text === "Paste the code", 60_000);
        if (audio) {
          await audio.clipboard(server.payload("10.0.2.2"));
          await wait(1000);
          await press("Paste the code");
        } else {
          await press("Address and code");
          const type = async (label, text) => {
            const n = await find(x => x.text === label && x.cls !== "android.widget.Button");
            await tap(n.x, n.y);
            await wait(800);
            for (const part of text.match(/.{1,3}/g)) await sh("input", "text", part); // more at once arrives out of order
            await find(x => x.text === text, 5000);
            await sh("input", "keyevent", "KEYCODE_ESCAPE").catch(() => {}); // the keyboard away
            await wait(500);
          };
          await type("Address", `10.0.2.2:${server.port}`);
          await type("Code", server.state().code);
          await press("Pair");
        }
        await find(x => x.desc.startsWith("Ready"), 30_000);
        const end = Date.now() + 20_000;
        while (!server.state().phones.some(p => p.online)) { if (Date.now() > end) throw new Error("paired, but not linked"); await wait(200); }
        await wait(4000); // "Paired with ..." is spoken; the start is measured without it
      },
      async start() {
        if (!/^(Ready|)$/.test(await face()) && !/Tap to/.test((await screen()).map(x => x.desc).join(" "))) throw new Error(`cannot start from "${await face()}"`);
        started = Date.now();
        await tap(w / 2, h / 2);
        return started;
      },
      // The app's own clock, from the tap as it saw it.
      async times() {
        await wait(300);
        const ms = re => Number(said(re, started)?.[1]) || undefined;
        return { appOfferMs: ms(/^offer after (\d+) ms/), appAnswerMs: ms(/^answer after (\d+) ms/), appReadyMs: ms(/^audio after (\d+) ms/) };
      },
      async mute(on) {
        if (((await face()) === "Muted") === on) throw new Error(`the app is ${on ? "already muted" : "not muted"}`);
        await tap(w / 2, h / 2);
        const end = Date.now() + 8000;
        while (((await face()) === "Muted") !== on) if (Date.now() > end) throw new Error(`the app did not ${on ? "mute" : "unmute"}`);
      },
      // A headset's button comes through the system; another app can send the same key, or open the screen. The app's own
      // uid stands for such an app: it is an app's, not the system's. What each did to the microphone.
      async strangers() {
        const muted = async () => { await wait(1500); return (await face()) === "Muted"; };
        const out = {};
        await sh("input", "keyevent", "85"); out.headsetMutes = await muted();
        out.sent = (await sh(`run-as ${APP} cmd media_session dispatch play-pause 2>&1; echo "exit $?"`)).trim().slice(0, 200);
        out.appKeyUnmutes = !(await muted());
        for (const action of [`${APP}.OPEN_AND_TALK`, "android.intent.action.VOICE_COMMAND"]) await sh("am", "start", "-n", `${APP}/.ui.MainActivity`, "-a", action);
        out.appIntentUnmutes = !(await muted());
        await sh("input", "keyevent", "85"); out.headsetUnmutes = !(await muted());
        return out;
      },
      async stop() {
        const f = await face();
        if (f && FACES[f] !== "idle" && FACES[f]) await sh("input", "swipe", String(w >> 1), String(h >> 1), String(w >> 1), String(h >> 1), "1300");
      },
      // Whether the phone itself records anything: the screen has a ring around the disc for what comes from the
      // microphone, before WebRTC has it. An emulator's microphone goes silent by itself now and then, until the next
      // recording begins; this tells that from sound that is lost in the app.
      // null: the screen does not show it now.
      async records() {
        if (!["Listening", "Working", "Waiting"].includes(await face())) return null;
        for (let n = 0; n < 6; n++) {
          const { stdout: raw } = await run(ADB, ["-s", serial, "exec-out", "screencap"], { encoding: "buffer", maxBuffer: 64 << 20 });
          const width = raw.readUInt32LE(0), height = raw.readUInt32LE(4), start = raw.length - width * height * 4;
          let bright = 0;
          for (let y = Math.round(height * 0.08); y < height * 0.68; y += 2) for (let x = 0; x < width; x += 2) {
            const i = start + (y * width + x) * 4, r = raw[i], g = raw[i + 1], b = raw[i + 2];
            if (r > 90 && g > 90 && b - r < 40) bright++;
          }
          if (bright > 60) return true;
        }
        return false;
      },
      watches: true,
      // The screen off as in a pocket (it may lock), and on again.
      async screen(on) {
        await sh("svc", "power", "stayon", on ? "true" : "false");
        let now = "";
        for (let i = 0; i < 5; i++) {
          await sh("input", "keyevent", on ? "KEYCODE_WAKEUP" : "KEYCODE_SLEEP");
          if (on) await sh("wm", "dismiss-keyguard").catch(() => {});
          await wait(1500);
          now = /mWakefulness=(\w+)/.exec(await sh("dumpsys power | grep mWakefulness="))?.[1];
          if ((now === "Awake") === on) return;
        }
        throw new Error(`the screen is ${now}`);
      },
      // Deep Doze, as after an hour on a table; forced, for it never comes by itself on an emulator.
      async doze(on) {
        if (on) {
          await sh("dumpsys", "battery", "unplug");
          await sh("dumpsys", "deviceidle", "force-idle");
        } else {
          await sh("dumpsys", "deviceidle", "unforce");
          await sh("dumpsys", "battery", "reset");
        }
        const deep = (await sh("dumpsys", "deviceidle", "get", "deep")).trim();
        if ((deep === "IDLE") !== on) throw new Error(`Doze is ${deep}`);
      },
      dozing: async () => (await sh("dumpsys", "deviceidle", "get", "deep")).trim() === "IDLE",
      // The processor locks this app holds now.
      locks: async () => (await sh("dumpsys power | grep -E 'PARTIAL_WAKE_LOCK.*AgentDeckVoice' || true")).split("\n").filter(Boolean).map(l => l.trim().slice(0, 90)),
      // What the app itself said since then: states and times.
      when: (re, since) => lines.find(l => l.at >= since && re.test(l.text))?.at || 0,
      told: since => lines.filter(l => l.at >= since).map(l => l.text),
      async restartMicrophone() { await this.mute(true); await this.mute(false); },
      async say(spec) { audio?.say(spec); },
      async status() {
        const f = await face(), ended = lines.findLast(l => l.text.startsWith("ended"))?.text || "";
        return { phase: FACES[f] || (f ? "error" : "unknown"), face: f, linkLost: f === "Computer not reachable", ended, ...(audio ? { fed: audio.fed() } : {}), recording: (await sh("dumpsys audio | grep -E 'session:[0-9]+ -- source' | tail -2")).trim().slice(0, 300) };
      },
      hears: async ms => audio.hears(ms),
      firstHeard: async (hz, since) => audio.firstHeard(hz, since),
      reachable: async server => server.state().phones.some(p => p.online),
      async picture(file) {
        const { stdout } = await run(ADB, ["-s", serial, "exec-out", "screencap", "-p"], { encoding: "buffer", maxBuffer: 32 << 20 });
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, stdout);
      },
      close
    };
  } catch (e) { await close(); throw e; }
}
